// apps/backend/src/services/bookingEmails/deskSend.ts
//
// Limits on desk sends and resends (docs/audits/booking-emails-plan.md §7.4):
//   - at most DESK_SENDS_PER_HOUR (5) sends per booking per rolling hour;
//   - the same email (same TO + CC + files) to the same booking again within
//     DESK_COOLDOWN_MS (60 s) is refused TOO_SOON — a double click, a second tab.
// Both are counted from BookingEmailLog (the permanent log), so they hold
// across server instances. Automatic sends are never limited here.
import crypto from "node:crypto";
import BookingEmailLog, { type BookingEmailKind } from "../../models/BookingEmailLog.js";
import { BookingEmailError } from "./documents.js";
import type { Response } from "express";
import mongoose from "mongoose";
import ApprovalRequest from "../../models/ApprovalRequest.js";
import RequestEmailLog from "../../models/RequestEmailLog.js";
import { actorName } from "../actorNames.js";
import type { SendBookingEmailResult } from "./send.js";


type AnyObj = Record<string, any>;

export const DESK_SENDS_PER_HOUR = 5;
export const DESK_COOLDOWN_MS = 60_000;
const HOUR_MS = 3_600_000;

const sorted = (list: string[]) => [...new Set(list.map((x) => String(x).trim().toLowerCase()).filter(Boolean))].sort();

/** One string for "this email to these people with these files". */
export function deskFingerprint(to: string[], cc: string[], files: string[]): string {
  const raw = JSON.stringify({ to: sorted(to), cc: sorted(cc), files: sorted(files) });
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

const istTime = (d: Date) =>
  d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" });

/** Throws TOO_SOON / RATE_LIMITED (HTTP 429) when this desk send must wait. */
export async function assertDeskSendAllowed(args: {
  kind: BookingEmailKind;
  bookingId: unknown;
  fingerprint: string;
  now?: Date;
}): Promise<void> {
  const now = args.now ?? new Date();
  const base = { bookingKind: args.kind, bookingId: args.bookingId, trigger: { $in: ["MANUAL", "RESEND"] } };

  const same = (await BookingEmailLog.findOne({
    ...base,
    fingerprint: args.fingerprint,
    createdAt: { $gt: new Date(now.getTime() - DESK_COOLDOWN_MS) },
  })
    .sort({ createdAt: -1 })
    .select("createdAt")
    .lean()) as { createdAt: Date } | null;
  if (same) {
    const wait = Math.max(1, Math.ceil((new Date(same.createdAt).getTime() + DESK_COOLDOWN_MS - now.getTime()) / 1000));
    throw new BookingEmailError(
      "TOO_SOON",
      `This email was just sent to the same people. Wait ${wait} second${wait === 1 ? "" : "s"} before sending it again.`,
      429,
    );
  }

  const recent = (await BookingEmailLog.find({ ...base, createdAt: { $gt: new Date(now.getTime() - HOUR_MS) } })
    .sort({ createdAt: 1 })
    .select("createdAt")
    .lean()) as Array<{ createdAt: Date }>;
  if (recent.length >= DESK_SENDS_PER_HOUR) {
    const freeAt = new Date(new Date(recent[recent.length - DESK_SENDS_PER_HOUR].createdAt).getTime() + HOUR_MS);
    throw new BookingEmailError(
      "RATE_LIMITED",
      `This booking was emailed ${DESK_SENDS_PER_HOUR} times in the last hour. You can send again after ${istTime(freeAt)} IST.`,
      429,
    );
  }
}

/* ── Shared by the Manual Booking and SBT routes ─────────────────────── */


export const EMAILS_OFF_MESSAGE = "Emails are switched off on this server";

/** DISABLE_EMAILS as the mailer reads it. */
export function emailsSwitchedOff(): boolean {
  const s = String(process.env.DISABLE_EMAILS ?? "").trim().toLowerCase();
  return ["1", "true", "yes", "y", "on"].includes(s);
}

/** The person sending, for sentBy and a TEST booking's To. */
export async function deskActorOf(req: any): Promise<{ userId: string; name: string; email: string }> {
  const u = req.user || {};
  const email = String(u.email || "").trim().toLowerCase();
  const name = (await actorName(u).catch(() => "")) || email || "Staff";
  return { userId: String(u._id || u.id || u.sub || ""), name, email };
}

/** A send's outcome as HTTP: status code + a body the UI can show as is. */
export function sendResultResponse(res: Response, r: SendBookingEmailResult) {
  const body = { ok: r.status === "SENT" || r.status === "PENDING", status: r.status, code: r.code, logId: r.logId, to: r.to, cc: r.cc };
  switch (r.status) {
    case "SENT":
      return res.json({ ...body, message: `Sent to ${(r.to || []).length + (r.cc || []).length} recipient(s).` });
    case "PENDING":
      return res.json({ ...body, message: "Queued — it will be retried automatically." });
    case "SKIPPED":
      if (r.code === "MAILER_SKIPPED") return res.json({ ...body, message: EMAILS_OFF_MESSAGE });
      if (r.code === "ATTACHMENTS_TOO_LARGE") return res.status(413).json({ ...body, error: r.error, message: r.error });
      return res.status(409).json({ ...body, error: r.error, message: r.error });
    case "NOT_READY":
      return res.status(409).json({ ...body, error: r.error, message: r.error });
    case "FAILED":
      return res.status(502).json({ ...body, error: r.error, message: `Not sent: ${r.error || "the email could not be prepared"}` });
    default:
      return res.status(409).json({ ...body, error: r.error || "Already sent", message: r.error || "Already sent" });
  }
}

/** A thrown error from a desk send as HTTP (BookingEmailError carries its status). */
export function sendErrorResponse(res: Response, err: unknown, where: string) {
  if (err instanceof BookingEmailError) {
    return res.status(err.status).json({ ok: false, code: err.code, error: err.message, message: err.message });
  }
  console.error(`[booking-emails] ${where}:`, (err as any)?.message || err);
  return res.status(500).json({ ok: false, error: "Could not send the email. Please try again.", message: "Could not send the email. Please try again." });
}

/** The booking's email log, newest first. Staff also see the error text. */
export async function bookingEmailLogView(subjects: Array<{ kind: BookingEmailKind; bookingId: unknown }>, opts: { staff: boolean }) {
  const or = subjects
    .filter((s) => mongoose.Types.ObjectId.isValid(String(s.bookingId ?? "")))
    .map((s) => ({ bookingKind: s.kind, bookingId: new mongoose.Types.ObjectId(String(s.bookingId)) }));
  if (!or.length) return [];
  const rows = (await BookingEmailLog.find({ $or: or }).sort({ createdAt: -1 }).limit(100).lean()) as AnyObj[];
  return rows.map((r) => ({
    id: String(r._id),
    kind: r.bookingKind,
    trigger: r.trigger,
    status: r.status,
    skipReason: r.skipReason || "",
    to: r.to || [],
    cc: r.cc || [],
    bccCount: r.bccCount || 0,
    subject: r.subject || "",
    attachments: (r.attachments || []).map((a: AnyObj) => ({ name: a.filename, size: a.size || 0, source: a.source })),
    sentBy: r.sentBy?.name || "System",
    createdAt: r.createdAt,
    sentAt: r.sentAt || null,
    ...(opts.staff ? { error: r.lastError || "" } : {}),
  }));
}

const DOCUMENT_EVENTS = ["booking_done", "documents_ready"];

/**
 * A request-linked Manual Booking (Book Now: source ADMIN_QUEUE, sourceBookingId
 * = the request): which of its files the request already emailed the requester
 * (meta.documentsEmailed) and when (the request's email log). Informational.
 */
export async function requestDocumentsNote(mb: AnyObj): Promise<{ requestId: string; emailedAt: Date | null; attachmentIds: string[] } | null> {
  const requestId = String(mb?.sourceBookingId ?? "");
  if (String(mb?.source) !== "ADMIN_QUEUE" || !mongoose.Types.ObjectId.isValid(requestId)) return null;
  const ar = (await ApprovalRequest.findById(requestId).select("meta.documentsEmailed").lean()) as AnyObj | null;
  const emailed: string[] = Array.isArray(ar?.meta?.documentsEmailed) ? ar!.meta.documentsEmailed.map(String) : [];
  const mine = new Set((mb.attachments || []).map((a: AnyObj) => String(a?._id)));
  const attachmentIds = emailed.filter((id) => mine.has(id));
  if (!attachmentIds.length) return null;
  const last = (await RequestEmailLog.findOne({ requestId, event: { $in: DOCUMENT_EVENTS }, status: "SENT" })
    .sort({ sentAt: -1 })
    .select("sentAt")
    .lean()) as AnyObj | null;
  return { requestId, emailedAt: last?.sentAt ?? null, attachmentIds };
}

/** "26 Dec 2026, 14:05 IST" */
export function istStamp(d: Date | string | null | undefined): string {
  if (!d) return "";
  const t = new Date(d);
  if (Number.isNaN(t.getTime())) return "";
  return `${t.toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata" })} IST`;
}
