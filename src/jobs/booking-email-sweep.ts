// apps/backend/src/jobs/booking-email-sweep.ts
//
// Automatic ticket / voucher emails (docs/audits/booking-emails-plan.md §7.3, P1d).
// Every minute. Does nothing while BOOKING_EMAILS_KILL=1 or the global switch
// (CompanySettings.bookingEmailsAuto) is off.
//
// Picks SBTPayment rows: TICKETED, not TEST, not a reissue, completedAt ≥ the
// switch's `since`, never claimed (ticketEmail.claimedAt absent), due
// (ticketEmail.nextCheckAt absent or past). At most 20 a tick, oldest first.
//
//   flights  one checkout = one email: every leg the row booked (bookingDocIds),
//            one PDF. A Bonton checkout arrives here when the Bonton sync moves
//            it SUPPLIER_PENDING → TICKETED.
//   hotels   only once reconciled (statusCheckDone, or older than the grace —
//            isHotelVoucherReconciled, the rule the voucher itself uses); a
//            HELD booking only once vouchered. A held booking's own checkout and
//            its voucher checkout both reach here: the first sends, the other
//            is closed ALREADY_SENT (one email per hotel booking).
//   not ready → ticketEmail.nextCheckAt (unclaimed, looked at again later).
//   ready    → claim atomically (ticketEmail.claimedAt), then sendBookingEmail
//            (AUTO_CONFIRMED, groupKey = the payment row id) — the BookingEmailLog
//            unique index on {groupKey, AUTO_CONFIRMED} is the second guard.
//            Company off / product off / no recipients / demo → SKIPPED with the
//            reason in the log (never silent); the claim stays, so it is not
//            retried. A failed render or send is FAILED in the log and is NOT
//            re-claimed: the desk resends.
import cron from "node-cron";
import mongoose from "mongoose";
import SBTPayment from "../models/SBTPayment.js";
import SBTBooking from "../models/SBTBooking.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import BookingEmailLog from "../models/BookingEmailLog.js";
import { isHotelVoucherReconciled } from "@plumtrips/shared/voucher-templates/sbtHotelVoucherParams";
import { autoSendLive } from "../services/bookingEmails/autoSwitch.js";
import { sendBookingEmail } from "../services/bookingEmails/send.js";
import logger from "../utils/logger.js";

type AnyObj = Record<string, any>;

export const SWEEP_BATCH = 20;
/** Hotel not reconciled yet: look again in a minute. */
const RECHECK_RECONCILE_MS = 60_000;
/** Held hotel: look again in 10 minutes (it may stay held for days). */
const RECHECK_HELD_MS = 10 * 60_000;
/** Booking rows not saved yet (legacy, non-checkout rows): look again in 2 minutes… */
const RECHECK_NO_BOOKING_MS = 2 * 60_000;
/** …and give up after 30 minutes without a booking row. */
const NO_BOOKING_GIVE_UP_MS = 30 * 60_000;

const DEAD = new Set(["CANCELLED", "FAILED", "EXPIRED", "CLOSED", "ORPHAN_CLEANED", "CANCEL_PENDING"]);

export type SweepOutcome = { paymentId: string; outcome: string; status?: string; code?: string; logId?: string };
export type SweepSummary = { ran: boolean; why?: string; picked: number; results: SweepOutcome[] };

const oids = (ids: unknown[]) =>
  ids.map((x) => String(x ?? "")).filter((x) => mongoose.Types.ObjectId.isValid(x)).map((x) => new mongoose.Types.ObjectId(x));

/** The booking rows a checkout made (legacy rows without bookingDocIds: by TBO booking id). */
async function bookingsOf(row: AnyObj): Promise<AnyObj[]> {
  const Model: any = row.product === "HOTEL" ? SBTHotelBooking : SBTBooking;
  const ids = oids([...(row.bookingDocIds || []), ...(row.product === "HOTEL" && row.heldBookingId ? [row.heldBookingId] : [])]);
  if (ids.length) return (await Model.find({ _id: { $in: ids } }).lean()) as AnyObj[];
  if (row.tboBookingId) {
    return (await Model.find({ bookingId: String(row.tboBookingId), userId: row.userId }).lean()) as AnyObj[];
  }
  return [];
}

type Plan =
  | { act: "WAIT"; inMs: number; reason: string }
  | { act: "CLOSE"; reason: string }
  | { act: "SEND"; kind: "SBT_FLIGHT" | "SBT_HOTEL"; bookingId: string; legIds: string[] };

async function planFor(row: AnyObj, now: Date): Promise<Plan> {
  const docs = await bookingsOf(row);
  if (!docs.length) {
    const age = now.getTime() - new Date(row.completedAt || row.updatedAt || now).getTime();
    return age > NO_BOOKING_GIVE_UP_MS ? { act: "CLOSE", reason: "NO_BOOKING" } : { act: "WAIT", inMs: RECHECK_NO_BOOKING_MS, reason: "NO_BOOKING_YET" };
  }
  const live = docs.filter((d) => !DEAD.has(String(d.status || "").toUpperCase()));
  if (!live.length) return { act: "CLOSE", reason: "CANCELLED" };

  if (row.product === "HOTEL") {
    const h = live[0];
    const vouchered = h.isVouchered === true || String(h.voucherStatus || "").toUpperCase() === "GENERATED";
    const held = String(h.status || "").toUpperCase() === "HELD" || (h.isHeld === true && !vouchered);
    if (held) return { act: "WAIT", inMs: RECHECK_HELD_MS, reason: "HELD" };
    if (!isHotelVoucherReconciled(h, now)) return { act: "WAIT", inMs: RECHECK_RECONCILE_MS, reason: "NOT_RECONCILED" };
    // One email per hotel booking: a hold's own checkout and its voucher checkout.
    const already = await BookingEmailLog.exists({ bookingKind: "SBT_HOTEL", bookingId: h._id, trigger: "AUTO_CONFIRMED" });
    if (already) return { act: "CLOSE", reason: "ALREADY_SENT" };
    return { act: "SEND", kind: "SBT_HOTEL", bookingId: String(h._id), legIds: [] };
  }

  const ordered = [...live].sort((a, b) => (Number(a.legIndex) || 0) - (Number(b.legIndex) || 0));
  return { act: "SEND", kind: "SBT_FLIGHT", bookingId: String(ordered[0]._id), legIds: ordered.map((d) => String(d._id)) };
}

const UNCLAIMED = { "ticketEmail.claimedAt": { $exists: false } };

async function handle(row: AnyObj, now: Date): Promise<SweepOutcome> {
  const paymentId = String(row._id);
  const plan = await planFor(row, now);
  if (plan.act === "WAIT") {
    await SBTPayment.updateOne({ _id: row._id, ...UNCLAIMED }, {
      $set: { "ticketEmail.nextCheckAt": new Date(now.getTime() + plan.inMs), "ticketEmail.status": "WAITING", "ticketEmail.reason": plan.reason },
    });
    return { paymentId, outcome: "WAIT", code: plan.reason };
  }

  // Claim — the first worker wins; a parallel tick (another instance) gets null.
  const claimed = await SBTPayment.findOneAndUpdate(
    { _id: row._id, ...UNCLAIMED },
    { $set: { "ticketEmail.claimedAt": now, "ticketEmail.status": "CLAIMED" }, $unset: { "ticketEmail.nextCheckAt": 1 } },
    { new: true },
  ).lean();
  if (!claimed) return { paymentId, outcome: "LOST_CLAIM" };

  if (plan.act === "CLOSE") {
    await SBTPayment.updateOne({ _id: row._id }, { $set: { "ticketEmail.status": "SKIPPED", "ticketEmail.reason": plan.reason, "ticketEmail.doneAt": new Date() } });
    logger.info("[booking-email-sweep] closed without an email", { paymentId, reason: plan.reason });
    return { paymentId, outcome: "CLOSED", code: plan.reason };
  }

  try {
    const r = await sendBookingEmail({ kind: plan.kind, bookingId: plan.bookingId, legIds: plan.legIds, trigger: "AUTO_CONFIRMED", groupKey: paymentId, now });
    if (r.status === "NOT_READY") {
      // Raced the reconcile rule: unclaim and look again (nothing was logged or sent).
      await SBTPayment.updateOne({ _id: row._id }, {
        $unset: { "ticketEmail.claimedAt": 1 },
        $set: { "ticketEmail.nextCheckAt": new Date(now.getTime() + RECHECK_RECONCILE_MS), "ticketEmail.status": "WAITING", "ticketEmail.reason": r.code || "NOT_READY" },
      });
      return { paymentId, outcome: "WAIT", code: r.code };
    }
    await SBTPayment.updateOne({ _id: row._id }, {
      $set: { "ticketEmail.status": r.status, "ticketEmail.reason": r.code || "", "ticketEmail.logId": r.logId || "", "ticketEmail.doneAt": new Date() },
    });
    if (r.status === "FAILED") logger.error("[booking-email-sweep] send failed — desk can resend", { paymentId, code: r.code, logId: r.logId });
    return { paymentId, outcome: "SENT_OR_LOGGED", status: r.status, code: r.code, logId: r.logId };
  } catch (err: any) {
    // A thrown error (booking vanished, bad data): recorded on the row, not retried.
    await SBTPayment.updateOne({ _id: row._id }, {
      $set: { "ticketEmail.status": "ERROR", "ticketEmail.reason": String(err?.code || err?.message || err).slice(0, 200), "ticketEmail.doneAt": new Date() },
    });
    logger.error("[booking-email-sweep] send threw — desk can resend", { paymentId, error: err?.message });
    return { paymentId, outcome: "ERROR", code: err?.code };
  }
}

/** One tick. Exported for tests and the QC run. */
export async function runBookingEmailSweep(opts: { now?: Date; limit?: number } = {}): Promise<SweepSummary> {
  const live = await autoSendLive();
  if (!live.live) return { ran: false, why: live.why, picked: 0, results: [] };
  const now = opts.now ?? new Date();
  const rows = (await SBTPayment.find({
    status: "TICKETED",
    isTest: { $ne: true },
    reissueOfBookingId: { $exists: false },
    completedAt: { $gte: live.auto.since },
    ...UNCLAIMED,
    $or: [{ "ticketEmail.nextCheckAt": { $exists: false } }, { "ticketEmail.nextCheckAt": { $lte: now } }],
  })
    .sort({ completedAt: 1 })
    .limit(opts.limit ?? SWEEP_BATCH)
    .lean()) as AnyObj[];
  const results: SweepOutcome[] = [];
  for (const row of rows) {
    try {
      results.push(await handle(row, now));
    } catch (err: any) {
      logger.error("[booking-email-sweep] row failed", { paymentId: String(row._id), error: err?.message });
      results.push({ paymentId: String(row._id), outcome: "ERROR" });
    }
  }
  const sent = results.filter((r) => r.status === "SENT" || r.status === "PENDING").length;
  if (results.length) logger.info("[booking-email-sweep] tick", { picked: rows.length, sent, results: results.map((r) => `${r.paymentId}:${r.outcome}:${r.status || r.code || ""}`) });
  return { ran: true, picked: rows.length, results };
}

let running = false;

export async function runBookingEmailSweepSafely(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await runBookingEmailSweep();
  } catch (err: any) {
    logger.error("[booking-email-sweep] run failed", { error: err?.message });
  } finally {
    running = false;
  }
}

export function startBookingEmailSweepCron(): void {
  cron.schedule("* * * * *", () => { void runBookingEmailSweepSafely(); });
  logger.info("[booking-email-sweep] Cron scheduled — every minute (no-op while the switch is off or BOOKING_EMAILS_KILL=1)");
}
