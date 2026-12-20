// Hotel Book attempts whose outcome is unknown — a timeout, no reply, or a
// crash after TBO was called. Fail safe: never refunded and never written off
// on a guess. Only TBO's own booking record settles them.
//
//   markHotelBookUncertain   the booking stays PENDING with bookOutcome
//                            UNCERTAIN; its TBO check is due in 2 minutes
//                            (jobs/deferred-status-check.ts runs it).
//   checkTboForHotelBooking  GetBookingDetail by BookingId, else by the Book's
//                            TraceId (the 3rd "!TB!" part of its BookingCode):
//                              CONFIRMED  TBO has the booking
//                              FAILED     TBO's own word: BookFailed / price
//                                         re-verify, or "no booking" for it
//                              UNKNOWN    anything else (no reply, an error,
//                                         a wording we have not seen, a
//                                         cancelled booking, another reference)
//   settleUncertainHotelBooking
//                            CONFIRMED → the booking is filled from TBO and its
//                            checkout completed; FAILED → FAILED and its checkout
//                            refunded (services/sbtFulfil.ts); UNKNOWN →
//                            unchanged, Ops alerted once.
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import { getBookingDetail } from "./tbo.hotel.service.js";
import { parseTBODate } from "../lib/tbo-date.js";
import { sbtLogger } from "../utils/logger.js";
import { sendMail } from "../utils/mailer.js";
import { DESK_EMAIL } from "./actorNames.js";

type AnyObj = Record<string, any>;

/** TBO asks for ≥120 s between Book and GetBookingDetail (cert Item 31). */
export const UNCERTAIN_FIRST_CHECK_MS = 2 * 60 * 1000;
/** Later deferred checks while TBO cannot say. */
export const UNCERTAIN_RECHECK_MS = 5 * 60 * 1000;
/** TBO's "no booking" (words, no record) is trusted only this long after the Book. */
export const NO_BOOKING_TRUST_AFTER_MS = 30 * 60 * 1000;

/** The TraceId a TBO hotel BookingCode carries ("<hotel>!TB!<n>!TB!<TraceId>!TB!…"). */
export function tboTraceIdOf(bookingCode: unknown): string {
  const parts = String(bookingCode ?? "").split("!TB!");
  const t = (parts[2] || "").trim();
  return /^[0-9a-f-]{16,}$/i.test(t) ? t : "";
}

/** A TBO reply that says, in words, that there is no booking for the lookup. */
const NO_BOOKING_RE = /\b(no\s+booking|booking\s+(?:is\s+)?not\s+found|booking\s+does\s+not\s+exist|no\s+record|record\s+not\s+found)\b/i;

export type TboCheck =
  | { outcome: "CONFIRMED"; vouchered: boolean; detail: AnyObj; reason: string }
  | { outcome: "FAILED"; detail?: AnyObj; reason: string }
  | { outcome: "UNKNOWN"; reason: string };

/** Mark a pre-persisted booking's Book outcome unknown (idempotent). */
export async function markHotelBookUncertain(
  clientReferenceId: string,
  reason: string,
  extra: { bookingId?: number | string } = {},
): Promise<void> {
  if (!clientReferenceId) return;
  const now = new Date();
  try {
    await SBTHotelBooking.updateOne(
      { clientReferenceId, status: "PENDING" },
      { $set: {
        bookOutcome: "UNCERTAIN",
        uncertainReason: String(reason).slice(0, 300),
        ...(extra.bookingId && Number(extra.bookingId) > 0 ? { bookingId: String(extra.bookingId) } : {}),
        pendingStatusCheckAt: new Date(now.getTime() + UNCERTAIN_FIRST_CHECK_MS),
        statusCheckDone: false,
      }, $min: { uncertainSince: now } },
    );
    sbtLogger.error("[HOTEL-UNCERTAIN] Book outcome unknown — kept for a TBO check, never refunded blind", {
      clientReferenceId, reason, bookingId: extra.bookingId ?? null,
    });
  } catch (err: any) {
    sbtLogger.error("[HOTEL-UNCERTAIN] could not flag the booking", { clientReferenceId, err: err?.message });
  }
}

/** Ask TBO what became of this booking. Never throws. */
export async function checkTboForHotelBooking(doc: AnyObj): Promise<TboCheck> {
  const bookingId = Number(doc?.bookingId) || 0;
  const traceId = String(doc?.bookTraceId || "");
  const lookup = bookingId > 0
    ? { mode: "bookingId" as const, bookingId }
    : traceId ? { mode: "traceId" as const, traceId } : null;
  if (!lookup) return { outcome: "UNKNOWN", reason: "no TBO BookingId or TraceId to look it up by" };

  let detail: AnyObj;
  try {
    detail = await getBookingDetail([lookup], { timeoutMs: 20_000 });
  } catch (err: any) {
    const msg = String(err?.message || err);
    // getBookingDetail prefixes network / timeout errors (and a reply with no
    // message) with "mode=…"; TBO's own ErrorMessage comes through bare.
    const tboText = msg.replace(/^GetBookingDetail failed all lookup modes\. Errors:\s*/, "");
    if (!/mode=/.test(tboText) && NO_BOOKING_RE.test(tboText)) {
      return { outcome: "FAILED", reason: `TBO: ${tboText}`.slice(0, 300) };
    }
    return { outcome: "UNKNOWN", reason: `TBO lookup by ${lookup.mode} gave no answer: ${tboText}`.slice(0, 300) };
  }
  if (!detail || typeof detail !== "object") return { outcome: "UNKNOWN", reason: "empty GetBookingDetail reply" };

  // The record must be ours: TBO's ClientReferenceId, when it sends one, must match.
  const theirRef = String(detail.ClientReferenceId ?? detail.ClientReferenceNo ?? "");
  if (theirRef && doc?.clientReferenceId && theirRef !== String(doc.clientReferenceId)) {
    return { outcome: "UNKNOWN", reason: `TBO's booking for this ${lookup.mode} carries another reference` };
  }

  const statusStr = String(detail.HotelBookingStatus || detail.BookingStatus || "").toLowerCase();
  const statusNum = Number(detail.Status ?? -1);
  const tboBookingId = Number(detail.BookingId) || bookingId;
  if (detail.VoucherStatus === true || statusStr === "vouchered" || statusStr === "confirmed" || statusNum === 1) {
    if (!tboBookingId) return { outcome: "UNKNOWN", reason: "TBO shows a confirmed booking without a BookingId" };
    const vouchered = detail.VoucherStatus === true || statusStr === "vouchered";
    return { outcome: "CONFIRMED", vouchered, detail, reason: `${detail.HotelBookingStatus || "Confirmed"} (BookingId ${tboBookingId})` };
  }
  if (statusStr === "bookfailed" || statusStr === "failed" || statusNum === 0 || statusNum === 3) {
    return { outcome: "FAILED", detail, reason: `TBO status ${detail.HotelBookingStatus || statusNum}` };
  }
  return { outcome: "UNKNOWN", reason: `TBO status "${detail.HotelBookingStatus || statusNum}" is not a settled booking outcome` };
}

async function alertOpsOnce(doc: AnyObj, lines: string[]): Promise<void> {
  const claimed = await SBTHotelBooking.updateOne(
    { _id: doc._id, uncertainAlertedAt: { $exists: false } },
    { $set: { uncertainAlertedAt: new Date() } },
  );
  if (claimed.modifiedCount !== 1) return;
  try {
    await sendMail({
      template: "sbt.hotel.uncertain-alert",
      to: DESK_EMAIL,
      subject: "[SBT] Hotel booking outcome still unknown — check TBO",
      kind: "NOTIFICATIONS",
      html: `<p>${lines.map((l) => String(l).replace(/[<>&]/g, "")).join("<br/>")}</p>
        <p style="color:#64748b;font-size:12px">Booking ${String(doc._id)} · client ref ${String(doc.clientReferenceId || "")}
        · workspace ${String(doc.workspaceId || "")}</p>`,
    });
  } catch (err: any) {
    sbtLogger.error("[HOTEL-UNCERTAIN] ops alert email failed", { bookingDocId: String(doc._id), err: err?.message });
  }
}

export interface SettleResult {
  outcome: "CONFIRMED" | "FAILED" | "UNKNOWN" | "SKIPPED";
  reason: string;
  checkout?: "TICKETED" | "REFUNDED" | "NOT_FOUND";
}

/**
 * Settle a PENDING booking whose Book outcome is unknown from TBO's record.
 * `alertIfUnknown`: email the Travel Desk (once per booking) when TBO cannot say.
 */
export async function settleUncertainHotelBooking(
  bookingDocId: string,
  opts: { via: string; alertIfUnknown?: boolean },
): Promise<SettleResult> {
  const doc = (await SBTHotelBooking.findById(bookingDocId).lean()) as AnyObj | null;
  if (!doc || doc.status !== "PENDING") return { outcome: "SKIPPED", reason: "not a PENDING booking" };
  if (doc.isTest === true || doc.isDemo === true) return { outcome: "SKIPPED", reason: "test / demo booking" };

  let check = await checkTboForHotelBooking(doc);
  const now = new Date();
  // A "no booking" reply (words only, no record) right after a timeout may be
  // TBO's record lagging: it closes the booking only once it is 30 min old.
  const since = new Date(doc.uncertainSince || doc.createdAt || now).getTime();
  if (check.outcome === "FAILED" && !check.detail && now.getTime() - since < NO_BOOKING_TRUST_AFTER_MS) {
    check = { outcome: "UNKNOWN", reason: `${check.reason} — re-checked once the booking is 30 min old` };
  }
  await SBTHotelBooking.updateOne({ _id: doc._id }, {
    $set: { uncertainLastCheckAt: now, uncertainLastResult: `${check.outcome}: ${check.reason}`.slice(0, 300) },
    $inc: { uncertainChecks: 1 },
  });
  const clientRef = String(doc.clientReferenceId || "");

  if (check.outcome === "CONFIRMED") {
    const d = check.detail;
    const tboBookingId = String(Number(d.BookingId) || Number(doc.bookingId) || "");
    const updated = await SBTHotelBooking.findOneAndUpdate(
      { _id: doc._id, status: "PENDING" },
      { $set: {
        bookOutcome: "CONFIRMED_BY_TBO",
        bookingId: tboBookingId,
        ...(d.ConfirmationNo ? { confirmationNo: String(d.ConfirmationNo) } : {}),
        ...(d.BookingRefNo ? { bookingRefNo: String(d.BookingRefNo) } : {}),
        ...(d.TBOReferenceNo ? { tboReferenceNo: String(d.TBOReferenceNo) } : {}),
        ...(d.TraceId ? { traceId: String(d.TraceId) } : {}),
        ...(d.InvoiceNo ? { invoiceNumber: String(d.InvoiceNo) } : {}),
        // Vouchered → CONFIRMED; confirmed but voucher not issued yet → PENDING /
        // voucher PENDING (the orphan sweep finishes it, as for a Book reply).
        status: check.vouchered ? "CONFIRMED" : "PENDING",
        isHeld: false,
        isVouchered: check.vouchered,
        voucherStatus: check.vouchered ? "GENERATED" : "PENDING",
        bookingDetailRaw: d,
        bookingDetailFetched: true,
        bookingDetailFetchedAt: now,
        ...(d.LastCancellationDate ? { lastCancellationDate: parseTBODate(d.LastCancellationDate) } : {}),
        ...(d.LastVoucherDate ? { lastVoucherDate: parseTBODate(d.LastVoucherDate) } : {}),
        // The regular deferred check backfills guests / room text later.
        pendingStatusCheckAt: new Date(now.getTime() + UNCERTAIN_FIRST_CHECK_MS),
        statusCheckDone: false,
        statusCheckAttempts: 0,
      } },
      { new: true },
    ).lean();
    if (!updated) return { outcome: "SKIPPED", reason: "booking changed meanwhile" };
    sbtLogger.warn("[HOTEL-UNCERTAIN] settled CONFIRMED from TBO", { bookingDocId, tboBookingId, via: opts.via });
    const checkout = await (await import("./sbtFulfil.js")).settleUncertainHotelCheckout(clientRef, "CONFIRMED", {
      reason: check.reason,
      hotel: {
        bookingId: tboBookingId,
        confirmationNo: String(d.ConfirmationNo || ""),
        bookingRefNo: String(d.BookingRefNo || ""),
        isHeld: false,
        lastVoucherDate: d.LastVoucherDate ?? null,
        priceChangedDuringBook: false,
        priceChangeAmount: 0,
        clientReferenceId: clientRef,
      },
    });
    return { outcome: "CONFIRMED", reason: check.reason, checkout };
  }

  if (check.outcome === "FAILED") {
    const updated = await SBTHotelBooking.findOneAndUpdate(
      { _id: doc._id, status: "PENDING" },
      { $set: {
        status: "FAILED",
        bookOutcome: "FAILED_BY_TBO",
        failureReason: `TBO confirms no booking — ${check.reason}`.slice(0, 300),
        ...(check.detail ? { bookingDetailRaw: check.detail, bookingDetailFetched: true, bookingDetailFetchedAt: now } : {}),
        statusCheckDone: true,
        pendingStatusCheckAt: null,
      } },
      { new: true },
    ).lean();
    if (!updated) return { outcome: "SKIPPED", reason: "booking changed meanwhile" };
    sbtLogger.warn("[HOTEL-UNCERTAIN] settled FAILED from TBO", { bookingDocId, reason: check.reason, via: opts.via });
    const checkout = await (await import("./sbtFulfil.js")).settleUncertainHotelCheckout(clientRef, "FAILED", { reason: check.reason });
    return { outcome: "FAILED", reason: check.reason, checkout };
  }

  // UNKNOWN: unchanged — never refunded, never written off.
  await SBTHotelBooking.updateOne(
    { _id: doc._id, status: "PENDING" },
    { $set: { bookOutcome: "UNCERTAIN" }, $min: { uncertainSince: now } },
  );
  sbtLogger.warn("[HOTEL-UNCERTAIN] TBO could not settle it — stays with Ops", { bookingDocId, reason: check.reason, via: opts.via });
  if (opts.alertIfUnknown) {
    await alertOpsOnce(doc, [
      "A hotel Book attempt has no known outcome and TBO's booking record does not settle it.",
      "Nothing has been refunded or written off. Check the booking in the TBO portal by the client reference, then confirm or refund it.",
      `Last check: ${check.reason}`,
    ]);
  }
  return { outcome: "UNKNOWN", reason: check.reason };
}
