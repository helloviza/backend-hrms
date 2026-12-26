// apps/backend/src/services/bookingEmails/send.ts
//
// sendBookingEmail — one booking ticket / voucher email, end to end
// (docs/audits/booking-emails-plan.md §7.2, §7.4, §7.5). Called by the desk's
// "Send ticket/voucher" (Manual Bookings, trigger MANUAL) and the SBT resend
// (trigger RESEND); the confirmation sweeper (P1d) will call it with AUTO.
// previewBookingEmail shows the desk exactly what a send would do.
//
//   1. load the booking (+ every leg of a flight trip);
//   2. gates — AUTO: the company's settings on and the product on, never a
//      TEST booking; a hotel not yet reconciled is NOT_READY (nothing logged,
//      so the sweeper can come back);
//   3. recipients (planBookingEmail): the company's settings (recipients.ts),
//      or what the desk typed (validated, ≤ 20) — the BCC is never editable.
//      A TEST booking's desk send goes to the sender only, no CC / BCC,
//      "[TEST]" subject; a demo booking's to the demo user only. A desk send
//      ignores the company's "enabled" switch (that is for AUTO only) but its
//      CC list is still the pre-fill. Desk sends are rate-limited (deskSend.ts);
//   4. CLAIM: the BookingEmailLog row is inserted before anything is sent.
//      For AUTO the unique { groupKey, trigger } index makes it exactly-once —
//      a second caller gets DUPLICATE and sends nothing;
//   5. documents (documents.ts) — a render / store failure ends the send
//      FAILED, never an email without its file;
//   6. the email (template.ts), queued through the outbox with BCC, the desk
//      mailbox as reply-to, S3 attachments and the log row's id — the outbox
//      moves the row on (PENDING → SENT / FAILED / SKIPPED). Attachments over
//      the cap: SKIPPED, ATTACHMENTS_TOO_LARGE, nothing sent.
import mongoose from "mongoose";
import SBTBooking from "../../models/SBTBooking.js";
import SBTHotelBooking from "../../models/SBTHotelBooking.js";
import ManualBooking from "../../models/ManualBooking.js";
import BookingEmailLog, { type BookingEmailKind, type BookingEmailTrigger } from "../../models/BookingEmailLog.js";
import { isTestBooking } from "@plumtrips/shared/voucher-templates/testBanner";
import { isHotelVoucherReconciled } from "@plumtrips/shared/voucher-templates/sbtHotelVoucherParams";
import { enqueueEmail, OutboxRefusedError } from "../emailOutbox.js";
import { DESK_MAILBOX } from "../approvalEmails/layout.js";
import { getCompanySettings } from "../../utils/companySettings.js";
import { resolveRecipients, normaliseRecipients } from "./recipients.js";
import { cleanEmail } from "./hotelGuests.js";
import { documentsFor, checkManualDocuments, linkedSbtOf, generatedFilename, BookingEmailError, type DocumentFile, type LinkedSbt } from "./documents.js";
import { assertDeskSendAllowed, deskFingerprint } from "./deskSend.js";
import User from "../../models/User.js";
import { MAX_RECIPIENTS, type ResolvedRecipients, type DroppedRecipient } from "./recipients.js";
import { flightEmailViewOf, hotelEmailViewOf, manualEmailViewOf, renderBookingEmail, bookingEmailHeroUrl, shownOfferIds, type BookingEmailView, type PromoSlot } from "./template.js";
import { activeEmailPromos } from "../voucherOffers.js";
import { emailPromoTypeOf, type EmailPromo } from "@plumtrips/shared/voucher-templates/voucherOffer";
import { redactEmails } from "./log.js";
import logger from "../../utils/logger.js";
import { activeAirlineContacts } from "../../models/AirlineContact.js";
import Customer from "../../models/Customer.js";

type AnyObj = Record<string, any>;

export const BOOKING_EMAIL_EVENTS: Record<BookingEmailKind, string> = {
  SBT_FLIGHT: "booking_ticket_sent",
  SBT_HOTEL: "booking_voucher_sent",
  MANUAL: "booking_documents_sent",
};

export type SendBookingEmailInput = {
  kind: BookingEmailKind;
  bookingId: string;
  trigger: BookingEmailTrigger;
  /** The unit an AUTO email is sent once for (the checkout row id). Default: the trip / booking. */
  groupKey?: string;
  /** Desk sends only: the TO / CC the sender confirmed (cleaned and capped here). */
  to?: string[];
  cc?: string[];
  /** MANUAL: the Manual Booking files to attach. */
  attachmentIds?: string[];
  /** MANUAL: also attach the mirrored SBT booking's e-ticket / voucher, rendered now. */
  generate?: boolean;
  /** SBT_FLIGHT: the legs to put in the email (one checkout = one email, every leg). */
  legIds?: string[];
  /** Who is sending; null / absent = the system. */
  actor?: { userId?: string; name?: string; email?: string } | null;
  /** P2: the offer slots to show; absent → the offers live now (/admin/sbt/offers); [] → none. */
  promos?: Array<PromoSlot | null>;
  now?: Date;
};

export type SendBookingEmailResult = {
  status: "SENT" | "PENDING" | "FAILED" | "SKIPPED" | "DUPLICATE" | "NOT_READY";
  logId?: string;
  outboxId?: string;
  code?: string;
  error?: string;
  to?: string[];
  cc?: string[];
};

const oid = (v: unknown) => (mongoose.Types.ObjectId.isValid(String(v ?? "")) ? new mongoose.Types.ObjectId(String(v)) : null);
const frontendOrigin = () => (process.env.FRONTEND_ORIGIN || "https://hrms.plumtrips.com").replace(/\/+$/, "");

/** The booking and, for a flight, every leg of its trip (multi-city / round trip). */
async function loadBooking(kind: BookingEmailKind, bookingId: string, legIds?: string[]): Promise<{ booking: AnyObj; legs: AnyObj[] }> {
  const id = oid(bookingId);
  if (!id) throw new BookingEmailError("NOT_FOUND", "Booking not found", 404);
  const Model: any = kind === "SBT_FLIGHT" ? SBTBooking : kind === "SBT_HOTEL" ? SBTHotelBooking : ManualBooking;
  const booking = (await Model.findById(id).lean()) as AnyObj | null;
  if (!booking) throw new BookingEmailError("NOT_FOUND", "Booking not found", 404);
  // A checkout's own legs (the sweeper): exactly those, whatever their grouping fields say.
  const ids = (legIds || []).map(oid).filter(Boolean);
  if (kind === "SBT_FLIGHT" && ids.length) {
    const legs = (await SBTBooking.find({ _id: { $in: ids } }).lean()) as AnyObj[];
    return { booking, legs: legs.length ? legs : [booking] };
  }
  if (kind === "SBT_FLIGHT" && booking.multiCityGroupId) {
    const legs = (await SBTBooking.find({ multiCityGroupId: booking.multiCityGroupId, userId: booking.userId }).lean()) as AnyObj[];
    return { booking, legs: legs.length ? legs : [booking] };
  }
  return { booking, legs: [booking] };
}

function defaultGroupKey(kind: BookingEmailKind, booking: AnyObj): string {
  if (kind === "SBT_FLIGHT" && booking.multiCityGroupId) return `trip:${booking.multiCityGroupId}`;
  return `${kind}:${String(booking._id)}`;
}

function viewOf(kind: BookingEmailKind, booking: AnyObj, legs: AnyObj[]): BookingEmailView {
  const opts = { frontendOrigin: frontendOrigin() };
  if (kind === "SBT_FLIGHT") return flightEmailViewOf(legs, opts);
  if (kind === "SBT_HOTEL") return hotelEmailViewOf(booking, opts);
  return manualEmailViewOf(booking, opts);
}

const isDuplicateKey = (err: any) => err?.code === 11000 || /E11000/.test(String(err?.message || ""));

/** Inserts the log row (the claim). null = an AUTO email for this group was already claimed. */
async function claim(fields: AnyObj): Promise<AnyObj | null> {
  try {
    return (await BookingEmailLog.create(fields)).toObject();
  } catch (err: any) {
    if (isDuplicateKey(err) && fields.trigger === "AUTO_CONFIRMED") return null;
    throw err;
  }
}

/** An email offer as a template slot. */
export function promoSlotOf(p: EmailPromo | null): PromoSlot | null {
  return p ? { id: p.id, slot: p.slot, headline: p.headline, text: p.body, imageUrl: p.imageUrl, linkUrl: p.linkUrl, linkLabel: p.ctaLabel } : null;
}

/** The slots to render: the caller's, else the offers live at `now` for this email (flights / hotels only). */
export async function promosFor(view: BookingEmailView, given: Array<PromoSlot | null> | undefined, now: Date): Promise<Array<PromoSlot | null>> {
  if (given) return given;
  const type = emailPromoTypeOf(view.kind);
  if (!type) return [];
  return (await activeEmailPromos(type, now)).map(promoSlotOf);
}

async function settle(logId: unknown, set: AnyObj): Promise<void> {
  await BookingEmailLog.updateOne({ _id: logId }, { $set: set }).exec();
}

export type BookingEmailPlan = {
  kind: BookingEmailKind;
  booking: AnyObj;
  legs: AnyObj[];
  /** MANUAL: the SBT booking it mirrors (null when none). */
  linked: LinkedSbt | null;
  groupKey: string;
  test: boolean;
  demo: boolean;
  resolved: ResolvedRecipients;
  to: string[];
  cc: string[];
  bcc: string[];
  dropped: DroppedRecipient[];
  warnings: string[];
};

/** Typed addresses: every one valid, ≤ MAX_RECIPIENTS in all — refused, never trimmed silently. */
function checkTyped(to: unknown, cc: unknown): void {
  const all: string[] = [];
  for (const [label, list] of [["To", to], ["CC", cc]] as const) {
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new BookingEmailError("NO_RECIPIENTS", `${label} must be a list of email addresses`, 400);
    for (const raw of list) {
      const shown = String(raw ?? "").trim();
      if (!shown) continue;
      const e = cleanEmail(shown);
      if (!e) throw new BookingEmailError("NO_RECIPIENTS", `${label}: "${shown}" is not a valid email address`, 400);
      if (!all.includes(e)) all.push(e);
    }
  }
  if (all.length > MAX_RECIPIENTS) {
    throw new BookingEmailError("NO_RECIPIENTS", `At most ${MAX_RECIPIENTS} recipients (To + CC); this has ${all.length}.`, 400);
  }
}

/** The demo user a demo booking may be emailed to (the one who made it). */
async function demoUserEmail(kind: BookingEmailKind, booking: AnyObj, linked: LinkedSbt | null): Promise<string> {
  const id = kind === "MANUAL" ? (linked?.booking?.userId ?? booking.createdBy) : booking.userId;
  const u = oid(id) ? ((await User.findById(oid(id)).select("email").lean()) as AnyObj | null) : null;
  return cleanEmail(u?.email);
}

/** Who a send goes to, and why — shared by the preview and the send. */
export async function planBookingEmail(input: SendBookingEmailInput): Promise<BookingEmailPlan> {
  const { kind, trigger } = input;
  const auto = trigger === "AUTO_CONFIRMED";
  const { booking, legs } = await loadBooking(kind, input.bookingId, input.legIds);
  const linked = kind === "MANUAL" ? await linkedSbtOf(booking) : null;
  const test = legs.some((l) => isTestBooking(l)) || !!linked?.legs.some((l) => isTestBooking(l));
  const demo = legs.some((l) => l?.isDemo === true) || linked?.booking?.isDemo === true;
  const resolved = await resolveRecipients(kind, booking, legs);
  const warnings: string[] = [];

  let to: string[];
  let cc: string[];
  let bcc: string[];
  let dropped: DroppedRecipient[] = resolved.dropped;
  if (test) {
    // A TEST booking: the person sending only, no copies.
    const me = cleanEmail(input.actor?.email);
    to = me ? [me] : [];
    cc = [];
    bcc = [];
    dropped = [];
    warnings.push("TEST booking: this email goes only to you, with no copies, and the subject starts with [TEST].");
  } else if (demo) {
    const u = await demoUserEmail(kind, booking, linked);
    to = u ? [u] : [];
    cc = [];
    bcc = [];
    dropped = [];
    warnings.push("Demo booking: this email goes only to the demo user, with no copies.");
  } else if (!auto && (input.to !== undefined || input.cc !== undefined)) {
    checkTyped(input.to, input.cc);
    const n = normaliseRecipients({ to: input.to ?? resolved.to, cc: input.cc ?? resolved.cc, bcc: resolved.bcc });
    ({ to, cc, bcc, dropped } = n);
  } else {
    ({ to, cc, bcc } = resolved);
  }
  if (!auto && !resolved.settings.enabled && !test && !demo) {
    warnings.push("Automatic ticket & voucher emails are off for this company. A send from here still goes.");
  }
  if (!to.length) warnings.push(test ? "Your login has no email address to send the TEST email to." : "There is nobody in To yet.");
  return { kind, booking, legs, linked, groupKey: input.groupKey || defaultGroupKey(kind, booking), test, demo, resolved, to, cc, bcc, dropped, warnings };
}

/**
 * The company's Relationship Manager: Customer.accountTeam.accountManager
 * (name / email / phone as saved; a saved userId fills a missing name or
 * email from the User). None, or a lookup failure → null (no RM line).
 */
export async function relationshipManagerOf(customerId: unknown): Promise<{ name: string; email: string; phone: string } | null> {
  const id = oid(customerId);
  if (!id) return null;
  try {
    const c = (await Customer.findById(id).select("accountTeam.accountManager").lean()) as AnyObj | null;
    const am: AnyObj = c?.accountTeam?.accountManager || {};
    let name = String(am.name || "").trim();
    let email = String(am.email || "").trim();
    const phone = String(am.phone || "").trim();
    const uid = oid(am.userId);
    if (uid && (!name || !email)) {
      const u = (await User.findById(uid).select("firstName lastName name email").lean()) as AnyObj | null;
      if (u) {
        name ||= String(u.name || [u.firstName, u.lastName].filter(Boolean).join(" ") || "").trim();
        email ||= String(u.email || "").trim();
      }
    }
    return name ? { name, email, phone } : null;
  } catch {
    return null;
  }
}

function concierge(desk: Awaited<ReturnType<typeof getCompanySettings>>) {
  return { email: desk.supportEmail, phone: desk.supportPhone, whatsapp: desk.supportWhatsapp };
}

/** The file names a send would attach (nothing rendered). */
function documentNames(plan: BookingEmailPlan, attachmentIds: string[] | undefined, generate: boolean | undefined): string[] {
  if (plan.kind !== "MANUAL") return [generatedFilename({ kind: plan.kind, booking: plan.booking, legs: plan.legs })];
  const files: AnyObj[] = Array.isArray(plan.booking.attachments) ? plan.booking.attachments : [];
  const ids = new Set((attachmentIds || []).map(String));
  const names = files.filter((f) => ids.has(String(f?._id))).map((f) => String(f.originalFilename || "document"));
  if (generate && plan.linked) names.push(generatedFilename(plan.linked));
  return names;
}

export type BookingEmailPreview = {
  to: string[];
  cc: string[];
  bccCount: number;
  dropped: DroppedRecipient[];
  subject: string;
  html: string;
  warnings: string[];
  isTest: boolean;
  isDemo: boolean;
  /** The /admin/sbt/offers ids the email shows. */
  offerIds: string[];
  /** The company's automatic-send switch (informational for a desk send). */
  autoEnabled: boolean;
  linked: { kind: LinkedSbt["kind"]; bookingId: string } | null;
};

/** What a desk send would do — recipients, subject and the email itself — without sending. */
export async function previewBookingEmail(input: SendBookingEmailInput): Promise<BookingEmailPreview> {
  const plan = await planBookingEmail(input);
  const view = viewOf(plan.kind, plan.booking, plan.legs);
  if (plan.test) view.isTest = true;
  const promos = await promosFor(view, input.promos, input.now ?? new Date());
  const mail = renderBookingEmail(view, {
    sentTo: plan.to,
    cc: plan.cc,
    concierge: concierge(await getCompanySettings()),
    documents: documentNames(plan, input.attachmentIds, input.generate),
    heroUrl: bookingEmailHeroUrl(view.kind),
    promos,
    airlineContacts: view.kind === "flight" ? await activeAirlineContacts() : [],
    relationshipManager: await relationshipManagerOf(plan.resolved.customerId),
    now: input.now ?? new Date(),
  });
  return {
    to: plan.to,
    cc: plan.cc,
    bccCount: plan.bcc.length,
    dropped: plan.dropped,
    subject: mail.subject,
    html: mail.html,
    warnings: plan.warnings,
    isTest: plan.test,
    isDemo: plan.demo,
    offerIds: shownOfferIds(promos),
    autoEnabled: plan.resolved.settings.enabled,
    linked: plan.linked ? { kind: plan.linked.kind, bookingId: String(plan.linked.booking._id) } : null,
  };
}

export async function sendBookingEmail(input: SendBookingEmailInput): Promise<SendBookingEmailResult> {
  const { kind, trigger } = input;
  const auto = trigger === "AUTO_CONFIRMED";
  const now = input.now ?? new Date();
  const plan = await planBookingEmail(input);
  const { booking, legs, groupKey, test, resolved } = plan;
  const sentBy = input.actor?.userId || input.actor?.name
    ? { userId: oid(input.actor?.userId), name: String(input.actor?.name || input.actor?.email || "Staff") }
    : { userId: null, name: "System" };
  const base = { bookingKind: kind, bookingId: booking._id, groupKey, trigger, sentBy };

  // A hotel voucher may not exist before reconciliation: not ready, nothing claimed.
  if (kind === "SBT_HOTEL" && !isHotelVoucherReconciled(booking, now)) {
    return { status: "NOT_READY", code: "NOT_RECONCILED", error: "The booking is still being confirmed with the hotel. Try again in a few minutes." };
  }
  // MANUAL: check the chosen files before anything is claimed (a bad pick is the sender's error).
  if (kind === "MANUAL") await checkManualDocuments({ booking, attachmentIds: input.attachmentIds, generate: input.generate, now });

  const company = { workspaceId: oid(resolved.workspaceId), customerId: resolved.customerId };

  const skip = async (reason: string, message: string): Promise<SendBookingEmailResult> => {
    const row = await claim({ ...base, ...company, status: "SKIPPED", skipReason: reason });
    if (!row) return { status: "DUPLICATE", code: "ALREADY_SENT" };
    return { status: "SKIPPED", code: reason, error: message, logId: String(row._id) };
  };

  // Gates for automatic sends. A desk send ignores the company switch.
  if (auto) {
    if (test) return skip("TEST_BOOKING", "A TEST booking is never emailed automatically.");
    if (plan.demo) return skip("DEMO_BOOKING", "A demo booking is never emailed automatically.");
    if (!resolved.settings.enabled) return skip("SETTINGS_OFF", "Ticket & voucher emails are off for this company.");
    const product = kind === "SBT_HOTEL" ? "hotel" : "flight";
    if (kind !== "MANUAL" && !resolved.settings.products[product]) return skip("PRODUCT_OFF", `${product} emails are off for this company.`);
  }

  const { to, cc, bcc } = plan;
  if (!to.length) return skip("NO_RECIPIENTS", "There is nobody to send this email to.");

  // Desk sends: the hourly cap and the same-email cooldown (429), before any row.
  let fingerprint = "";
  if (!auto) {
    const files = kind === "MANUAL" ? [...(input.attachmentIds || []).map(String), ...(input.generate ? ["generated"] : [])] : ["generated"];
    fingerprint = deskFingerprint(to, cc, files);
    await assertDeskSendAllowed({ kind, bookingId: booking._id, fingerprint, now });
  }

  // Claim.
  const row = await claim({ ...base, ...company, to, cc, bccCount: bcc.length, status: "PENDING", fingerprint });
  if (!row) return { status: "DUPLICATE", code: "ALREADY_SENT" };
  const logId = row._id;

  // Documents: no file, no email.
  let files: DocumentFile[];
  try {
    files = await documentsFor({ kind, booking, legs, attachmentIds: input.attachmentIds, generate: input.generate, sendId: logId, now });
  } catch (err: any) {
    const code = err instanceof BookingEmailError ? err.code : "RENDER_FAILED";
    const message = redactEmails(String(err?.message || err)).slice(0, 500);
    await settle(logId, { status: "FAILED", failedAt: new Date(), lastError: `${code}: ${message}` });
    logger.error("[booking-emails] documents failed — not sent", { logId: String(logId), kind, code, error: message });
    return { status: "FAILED", code, error: message, logId: String(logId) };
  }
  const attachments = files.map(({ contentType: _ct, ...a }) => a);

  // The email.
  const view = viewOf(kind, booking, legs);
  if (test) view.isTest = true;
  const promos = await promosFor(view, input.promos, now);
  const mail = renderBookingEmail(view, {
    sentTo: to,
    cc,
    concierge: concierge(await getCompanySettings()),
    documents: files.map((f) => f.filename),
    heroUrl: bookingEmailHeroUrl(view.kind),
    promos,
    airlineContacts: view.kind === "flight" ? await activeAirlineContacts() : [],
    relationshipManager: await relationshipManagerOf(resolved.customerId),
    now,
  });
  await settle(logId, { subject: mail.subject, attachments, offerIds: shownOfferIds(promos) });

  try {
    const r = await enqueueEmail({
      event: BOOKING_EMAIL_EVENTS[kind],
      kind: "CONFIRMATIONS",
      to,
      cc,
      bcc,
      replyTo: DESK_MAILBOX,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      attachments: files.map((f) => ({ filename: f.filename, s3Key: f.s3Key, contentType: f.contentType || undefined, size: f.size })),
      caseCode: view.bookingRef,
      workspaceId: company.workspaceId || undefined,
      subjectKind: kind,
      subjectId: booking._id,
      bookingEmailLogId: logId,
    });
    const fresh = (await BookingEmailLog.findById(logId).select("status skipReason").lean()) as AnyObj | null;
    const status = (fresh?.status as SendBookingEmailResult["status"]) || r.status;
    return {
      status,
      outboxId: r.id,
      logId: String(logId),
      to,
      cc,
      ...(status === "SKIPPED" && fresh?.skipReason ? { code: String(fresh.skipReason) } : {}),
      ...(r.error ? { error: redactEmails(r.error) } : {}),
    };
  } catch (err: any) {
    if (err instanceof OutboxRefusedError) {
      await settle(logId, { status: "SKIPPED", skipReason: err.code, lastError: err.message });
      return { status: "SKIPPED", code: err.code, error: err.message, logId: String(logId) };
    }
    throw err;
  }
}
