// apps/backend/src/services/emailOutbox.ts
//
// Approval-flow emails are never fire-and-forget. Every message is written to
// EmailOutbox and tried at once; the caller learns whether that first try was
// delivered to SMTP. A failed try is retried by jobs/email-outbox-worker.ts:
//
//   try 1 at once → try 2 after 2 minutes → try 3 after 10 more minutes
//
// After the last failed try the row is FAILED: logged as an error, listed for
// staff (GET /api/approvals/admin/email-failures) and alerted to the ops desk
// (DESK_EMAIL). The alert itself is sent once and never alerts again.
//
// "Notified" is recorded only after a real send: callers pass the history row
// as `onSent` and it is pushed onto the request when (and only when) a try
// succeeds; `onFailed` is pushed when the row finally fails.
import EmailOutbox from "../models/EmailOutbox.js";
import ApprovalRequest from "../models/ApprovalRequest.js";
import { sendMail, fromHeaderFor, type MailKind, type MailAttachment, type SmtpOverride } from "../utils/mailer.js";
import { cstepNotificationsEnabled, resolveCstepTransport } from "./cstepMailTransport.js";
import logger from "../utils/logger.js";
import { DESK_EMAIL } from "./actorNames.js";
import { buildSendFailureAlertHtml } from "./approvalEmails/templates.js";
import { customerSenderFor } from "./approvalWorkflow/sender.js";
import { recordRequestEmail } from "./requestEmailLog.js";
import { recordBookingEmail, redactEmails } from "./bookingEmails/log.js";

type AnyObj = Record<string, any>;

/** S3 bytes, loaded lazily: utils/s3Upload reads config/env on import. */
let s3Module: Promise<typeof import("../utils/s3Upload.js")> | null = null;
async function s3Bytes(key: string): Promise<Buffer> {
  // One import for every attachment (they are fetched in parallel).
  const { getObjectBuffer } = await (s3Module ||= import("../utils/s3Upload.js"));
  return getObjectBuffer(key);
}

/** A file's size in S3 (HeadObject), for the booking-email size guard. */
async function s3Size(key: string): Promise<number> {
  const { headObjectSize } = await (s3Module ||= import("../utils/s3Upload.js"));
  return headObjectSize(key);
}

/**
 * Recipient domains and a count, never addresses (logs carry no PII):
 * "a@x.com", "b@x.com" → { domains: ["x.com"], recipients: 2 }.
 */
export function recipientDomainsOf(...lists: unknown[]): { domains: string[]; recipients: number } {
  const all = lists.flat(2).map((v) => String(v ?? "").trim()).filter(Boolean);
  const domains = [...new Set(all.map((a) => (a.split("@")[1] || "").toLowerCase()).filter(Boolean))].sort();
  return { domains, recipients: all.length };
}

const mb = (n: number) => String(Number((n / 1048576).toFixed(1)));
/** "Attachments too large (12.3 MB of 10 MB)" — the message the desk sees. */
export function attachmentsTooLargeMessage(bytes: number, max: number): string {
  return `Attachments too large (${mb(bytes)} MB of ${mb(max)} MB)`;
}

/** Booking emails' attachment cap (BOOKING_EMAIL_MAX_BYTES, default 10 MB), read per call. */
export function bookingEmailMaxBytes(): number {
  const n = Number(process.env.BOOKING_EMAIL_MAX_BYTES);
  return Number.isFinite(n) && n > 0 ? n : 10 * 1024 * 1024;
}

/**
 * enqueueEmail refused the message before anything was written or sent
 * (code ATTACHMENTS_TOO_LARGE). The only error enqueueEmail throws.
 */
export class OutboxRefusedError extends Error {
  status = 413;
  constructor(public code: "ATTACHMENTS_TOO_LARGE", message: string, public detail: Record<string, unknown> = {}) {
    super(message);
  }
}

/** Total attachment bytes: a known `size`, an in-memory `content`, else S3 HeadObject / the file on disk. */
export async function attachmentBytes(list: Array<MailAttachment & { s3Key?: string; size?: number }> | undefined): Promise<number> {
  if (!list?.length) return 0;
  const sizes = await Promise.all(
    list.map(async (a) => {
      if (typeof a.size === "number" && a.size >= 0) return a.size;
      if (Buffer.isBuffer(a.content)) return a.content.length;
      if (typeof a.content === "string") return Buffer.byteLength(a.content);
      if (a.s3Key) return s3Size(a.s3Key);
      if (a.path) {
        const { stat } = await import("node:fs/promises");
        return (await stat(a.path)).size;
      }
      return 0;
    }),
  );
  return sizes.reduce((s, n) => s + n, 0);
}

/** Wait after try N fails (index 0 = after try 1). The array length + 1 is the try count. */
export const RETRY_DELAYS_MS = [2 * 60_000, 10 * 60_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** A claimed row whose process died mid-send is picked up again after this. */
const LOCK_MS = 5 * 60_000;

export const SEND_FAILURE_ALERT_EVENT = "email_send_failed_alert";

export type OutboxMessage = {
  event: string;
  kind?: MailKind;
  /** Sender for this one email; empty = the mailer's usual FROM for `kind`. */
  from?: string;
  to: string[];
  cc?: string[];
  /** Blind copies; never shown to the other recipients. */
  bcc?: string[];
  replyTo?: string;
  subject: string;
  html: string;
  /** Plain-text alternative; set = the message goes out multipart (text + HTML). */
  text?: string;
  /**
   * `s3Key`: a file in S3 (booking documents), fetched on every try so retries
   * re-read it. `size` (bytes, optional): saves a HeadObject in the booking
   * size guard; not stored.
   */
  attachments?: Array<MailAttachment & { s3Key?: string; size?: number }>;
  requestId?: any;
  proposalId?: any;
  caseCode?: string;
  customerName?: string;
  onSent?: AnyObj | null;
  onFailed?: AnyObj | null;
  /** "CSTEP" sends via `workspaceId`'s CSTEP mailbox (services/cstepMailTransport.ts). Default "DEFAULT". */
  transport?: "DEFAULT" | "CSTEP";
  workspaceId?: any;
  /** Who caused it (approval workflow sender mode ACTOR); never staff. */
  actorName?: string;
  actorEmail?: string;
  /**
   * A booking ticket / voucher email (services/bookingEmails): its booking.
   * Set = attachments are size-checked first (OutboxRefusedError) and every
   * try is written to BookingEmailLog.
   */
  subjectKind?: "SBT_FLIGHT" | "SBT_HOTEL" | "MANUAL";
  subjectId?: any;
  /** The BookingEmailLog row (pre-created by sendBookingEmail) that every try updates. */
  bookingEmailLogId?: any;
};

export type OutboxResult = { ok: boolean; id: string; status: "SENT" | "PENDING" | "FAILED"; error?: string };

async function pushHistory(requestId: any, row: AnyObj | null | undefined, extra: AnyObj = {}) {
  if (!requestId || !row) return;
  try {
    await ApprovalRequest.updateOne({ _id: requestId }, { $push: { history: { ...row, ...extra, at: new Date() } } }).exec();
  } catch (err: any) {
    logger.error("[EmailOutbox] history update failed", { requestId: String(requestId), error: err?.message });
  }
}

/** Outbox attachments as the mailer takes them: S3 files become bytes. */
async function mailAttachments(list: AnyObj[] | undefined) {
  if (!list?.length) return undefined;
  return Promise.all(
    list.map(async (a: AnyObj) =>
      a.s3Key
        ? { filename: a.filename, content: await s3Bytes(a.s3Key), contentType: a.contentType || undefined }
        : { filename: a.filename, path: a.path, contentType: a.contentType || undefined },
    ),
  );
}

/**
 * A CSTEP row goes out over that workspace's own mailbox, resolved now (so a
 * retry uses the current settings), or not at all. `terminal`: no retry can
 * help — CSTEP mail is switched off or the workspace has no usable sender —
 * so the row fails at once rather than waiting out the backoff.
 */
async function cstepRoute(row: AnyObj): Promise<{ ok: true; smtp: SmtpOverride; from: string; replyTo: string } | { ok: false; error: string }> {
  if (!cstepNotificationsEnabled()) return { ok: false, error: "CSTEP_NOTIFICATIONS_ENABLED is off" };
  const t = await resolveCstepTransport(row.workspaceId);
  if (t.ok === false) return { ok: false, error: t.reason };
  return { ok: true, smtp: t.smtp, from: t.from, replyTo: t.replyTo };
}

/** The From header for the log; never fails a send (a mailer without the helper, e.g. a test stub, gives the override or ""). */
function fromHeaderSafe(kind: any, from?: string): string {
  try {
    return fromHeaderFor(kind, from);
  } catch {
    return from || "";
  }
}

/** What a try went out with: the From header and reply-to (for services/requestEmailLog.ts). */
type Sent = {
  ok: boolean;
  error: string;
  terminal?: boolean;
  fromHeader?: string;
  replyTo?: string;
  /** The mailer did not send (DISABLE_EMAILS / no SMTP outside production) but said ok. */
  skipped?: boolean;
};

async function trySend(row: AnyObj): Promise<Sent> {
  let fromHeader = "";
  let replyTo = "";
  try {
    const to: string[] = row.to || [];
    let route: { smtp?: SmtpOverride; from?: string; replyTo?: string } = {};
    let senderReplyTo = "";
    if (row.transport === "CSTEP") {
      const c = await cstepRoute(row);
      if (c.ok === false) return { ok: false, error: c.error, terminal: true };
      route = c;
    } else {
      // Approval workflow email level A, resolved now so a retry uses the current setting.
      const s = await customerSenderFor(row).catch(() => null);
      if (s?.from) route.from = s.from;
      if (s?.replyTo) senderReplyTo = s.replyTo;
    }
    fromHeader = fromHeaderSafe(row.kind, route.from || row.from || undefined);
    replyTo = (route.smtp ? route.replyTo : senderReplyTo || row.replyTo) || "";
    // An unreadable S3 file fails this try (and is retried), never sends without it.
    const attachments = await mailAttachments(row.attachments);
    const r: any = await sendMail({
      kind: row.kind,
      template: `outbox.${String(row.event || "unknown")}`,
      from: route.from || row.from || undefined,
      to: to.length === 1 ? to[0] : to,
      cc: row.cc?.length ? row.cc : undefined,
      bcc: row.bcc?.length ? row.bcc : undefined,
      replyTo: replyTo || undefined,
      subject: row.subject,
      html: row.html,
      text: row.text || undefined,
      attachments,
      smtp: route.smtp,
    });
    // utils/mailer.ts reports SMTP errors as { ok: false } rather than throwing.
    if (r && r.ok === false) return { ok: false, error: String(r.error || "send failed"), fromHeader, replyTo };
    return { ok: true, error: "", fromHeader, replyTo, ...(r?.skipped === true ? { skipped: true } : {}) };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err || "send failed"), fromHeader, replyTo };
  }
}

async function attempt(row: AnyObj, now = new Date()): Promise<OutboxResult> {
  const id = String(row._id);
  const attempts = Number(row.attempts || 0) + 1;
  const max = Number(row.maxAttempts || MAX_ATTEMPTS);
  const { ok, error, terminal, fromHeader = "", replyTo = "", skipped } = await trySend(row);

  if (ok) {
    const sentAt = new Date();
    await EmailOutbox.updateOne(
      { _id: row._id },
      { $set: { status: "SENT", attempts, sentAt, lockedUntil: null, lastError: "" } },
    ).exec();
    await recordRequestEmail(row, { status: "SENT", attempts, fromHeader, replyTo, sentAt });
    await recordBookingEmail(row, { status: "SENT", attempts, sentAt, skipped });
    await pushHistory(row.requestId, row.onSent);
    return { ok: true, id, status: "SENT" };
  }

  if (attempts >= max || terminal) {
    const failedAt = new Date();
    await EmailOutbox.updateOne(
      { _id: row._id },
      { $set: { status: "FAILED", attempts, failedAt, lockedUntil: null, lastError: error } },
    ).exec();
    await recordRequestEmail(row, { status: "FAILED", attempts, fromHeader, replyTo, failedAt, lastError: error });
    await recordBookingEmail(row, { status: "FAILED", attempts, failedAt, lastError: error });
    logger.error("[EmailOutbox] permanently failed", { id, event: row.event, ...recipientDomainsOf(row.to, row.cc, row.bcc), attempts, error: redactEmails(error) });
    await pushHistory(row.requestId, row.onFailed, { comment: `${row.onFailed?.comment || "Email failed"} (${error})` });
    if (shouldAlertDesk(row)) await alertDesk({ ...row, attempts, lastError: error });
    return { ok: false, id, status: "FAILED", error };
  }

  const wait = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
  await EmailOutbox.updateOne(
    { _id: row._id },
    { $set: { status: "PENDING", attempts, nextAttemptAt: new Date(now.getTime() + wait), lockedUntil: null, lastError: error } },
  ).exec();
  await recordRequestEmail(row, { status: "PENDING", attempts, fromHeader, replyTo, lastError: error });
  await recordBookingEmail(row, { status: "PENDING", attempts, lastError: error });
  logger.warn("[EmailOutbox] send failed, will retry", { id, event: row.event, attempts, error });
  return { ok: false, id, status: "PENDING", error };
}

/**
 * Writes the email to the outbox and tries it once, now. Resolves after that
 * first try; never throws for a mail problem. A booking email (subjectKind
 * set) whose attachments exceed bookingEmailMaxBytes() is refused first —
 * OutboxRefusedError, nothing written, nothing sent.
 */
export async function enqueueEmail(msg: OutboxMessage, opts: { maxAttempts?: number } = {}): Promise<OutboxResult> {
  const now = new Date();
  const maxAttempts = opts.maxAttempts || MAX_ATTEMPTS;
  if (msg.subjectKind) {
    const bytes = await attachmentBytes(msg.attachments);
    const max = bookingEmailMaxBytes();
    if (bytes > max) {
      throw new OutboxRefusedError(
        "ATTACHMENTS_TOO_LARGE",
        attachmentsTooLargeMessage(bytes, max),
        { bytes, max },
      );
    }
  }
  const fields = {
    event: msg.event,
    kind: msg.kind || "DEFAULT",
    from: msg.from || "",
    to: msg.to,
    cc: msg.cc || [],
    bcc: msg.bcc || [],
    replyTo: msg.replyTo || "",
    subject: msg.subject,
    html: msg.html,
    text: msg.text || "",
    attachments: (msg.attachments || []).map((a) => ({ filename: a.filename || "", path: a.path || "", s3Key: a.s3Key || "", contentType: a.contentType || "" })),
    maxAttempts,
    requestId: msg.requestId || null,
    proposalId: msg.proposalId || null,
    caseCode: msg.caseCode || "",
    customerName: msg.customerName || "",
    onSent: msg.onSent || null,
    onFailed: msg.onFailed || null,
    transport: msg.transport || "DEFAULT",
    workspaceId: msg.workspaceId || null,
    actorName: msg.actorName || "",
    actorEmail: msg.actorEmail || "",
    subjectKind: msg.subjectKind || "",
    subjectId: msg.subjectId || null,
    bookingEmailLogId: msg.bookingEmailLogId || null,
  };

  // Try 1 happens before the row is written, so the row is written once with
  // its outcome (SENT, or PENDING for the worker) rather than twice.
  const first = await trySend(fields);
  const sentWith = { fromHeader: first.fromHeader || "", replyTo: first.replyTo || "" };
  if (first.ok) {
    const row: any = await EmailOutbox.create({ ...fields, status: "SENT", attempts: 1, sentAt: new Date() });
    await recordRequestEmail(row, { status: "SENT", attempts: 1, ...sentWith, sentAt: row.sentAt });
    await recordBookingEmail(row, { status: "SENT", attempts: 1, sentAt: row.sentAt, skipped: first.skipped });
    await pushHistory(msg.requestId, msg.onSent);
    return { ok: true, id: String(row._id), status: "SENT" };
  }
  if (maxAttempts <= 1 || first.terminal) {
    const row: any = await EmailOutbox.create({ ...fields, status: "FAILED", attempts: 1, failedAt: new Date(), lastError: first.error });
    await recordRequestEmail(row, { status: "FAILED", attempts: 1, ...sentWith, failedAt: row.failedAt, lastError: first.error });
    await recordBookingEmail(row, { status: "FAILED", attempts: 1, failedAt: row.failedAt, lastError: first.error });
    logger.error("[EmailOutbox] permanently failed", { id: String(row._id), event: msg.event, ...recipientDomainsOf(msg.to, msg.cc, msg.bcc), attempts: 1, error: redactEmails(first.error) });
    await pushHistory(msg.requestId, msg.onFailed, { comment: `${msg.onFailed?.comment || "Email failed"} (${first.error})` });
    if (shouldAlertDesk(fields)) await alertDesk({ ...fields, _id: row._id, attempts: 1, lastError: first.error });
    return { ok: false, id: String(row._id), status: "FAILED", error: first.error };
  }
  const row: any = await EmailOutbox.create({
    ...fields,
    status: "PENDING",
    attempts: 1,
    lastError: first.error,
    nextAttemptAt: new Date(now.getTime() + RETRY_DELAYS_MS[0]),
  });
  await recordRequestEmail(row, { status: "PENDING", attempts: 1, ...sentWith, lastError: first.error });
  await recordBookingEmail(row, { status: "PENDING", attempts: 1, lastError: first.error });
  logger.warn("[EmailOutbox] send failed, will retry", { id: String(row._id), event: msg.event, attempts: 1, error: first.error });
  return { ok: false, id: String(row._id), status: "PENDING", error: first.error };
}

/**
 * Not for an alert (never alerts about itself) and not for CSTEP mail: that
 * is a client's own mail on its own server, so its failures stay on the
 * outbox row (GET /approvals/admin/email-failures) rather than going to the
 * Plumtrips desk over Plumtrips' mailer.
 */
function shouldAlertDesk(row: AnyObj): boolean {
  return row.event !== SEND_FAILURE_ALERT_EVENT && row.transport !== "CSTEP";
}

/** The ops desk hears about a permanent failure (one try, never re-alerted). */
async function alertDesk(row: AnyObj) {
  try {
    await enqueueEmail(
      {
        event: SEND_FAILURE_ALERT_EVENT,
        kind: "NOTIFICATIONS",
        to: [DESK_EMAIL],
        subject: `Email not delivered — ${row.caseCode || "approval flow"} — ${row.subject}`,
        html: buildSendFailureAlertHtml({
          event: String(row.event || ""),
          subject: String(row.subject || ""),
          to: row.to || [],
          cc: row.cc || [],
          attempts: Number(row.attempts || 0),
          error: String(row.lastError || ""),
          caseCode: String(row.caseCode || ""),
          customerName: String(row.customerName || ""),
          requestId: row.requestId ? String(row.requestId) : "",
        }),
        requestId: row.requestId,
        caseCode: row.caseCode,
        customerName: row.customerName,
      },
      { maxAttempts: 1 },
    );
    await EmailOutbox.updateOne({ _id: row._id }, { $set: { alertedAt: new Date() } }).exec();
  } catch (err: any) {
    logger.error("[EmailOutbox] desk alert failed", { id: String(row._id), error: err?.message });
  }
}

/**
 * One worker pass: every row due for a retry (and any row stuck mid-send past
 * its lock) is claimed — so two instances never send the same row — and tried.
 */
export async function processOutbox(now = new Date(), limit = 50): Promise<{ tried: number; sent: number; failed: number }> {
  let tried = 0;
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < limit; i++) {
    const row: any = await EmailOutbox.findOneAndUpdate(
      {
        $or: [
          { status: "PENDING", nextAttemptAt: { $lte: now } },
          { status: "SENDING", lockedUntil: { $lt: now } },
        ],
      },
      { $set: { status: "SENDING", lockedUntil: new Date(now.getTime() + LOCK_MS) } },
      { sort: { nextAttemptAt: 1 }, new: true },
    )
      .lean()
      .exec();
    if (!row) break;
    tried++;
    const r = await attempt(row, now);
    if (r.status === "SENT") sent++;
    if (r.status === "FAILED") failed++;
  }
  return { tried, sent, failed };
}

/** Staff list: permanently failed emails, newest first. No bodies. */
export async function listEmailFailures(limit = 100) {
  const rows: any[] = await EmailOutbox.find({ status: "FAILED" })
    .select("event to cc subject attempts lastError failedAt createdAt requestId caseCode customerName alertedAt")
    .sort({ failedAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 500))
    .lean()
    .exec();
  return rows.map((r) => ({
    id: String(r._id),
    event: r.event,
    to: r.to || [],
    cc: r.cc || [],
    subject: r.subject,
    attempts: r.attempts,
    lastError: r.lastError,
    failedAt: r.failedAt,
    createdAt: r.createdAt,
    requestId: r.requestId ? String(r.requestId) : "",
    caseCode: r.caseCode || "",
    customerName: r.customerName || "",
    alerted: Boolean(r.alertedAt),
  }));
}
