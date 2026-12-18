// Bonton bookings vs Bonton — the same design as the TBO status sync
// (services/sbtFlightTboSync.ts), reading Bonton's retrieve / amendment
// retrieval only (never a book, cancel or accept):
//
//   1. PENDING bookings (async book not yet confirmed at checkout):
//        confirmed → ticketed (PNR, ticket numbers); the checkout row
//                    TICKETED once none of its bookings is pending
//        failed    → that booking's share is refunded once; booking FAILED
//        cancelled / still unknown after 24 h → ops alerted (never refunded blind)
//   2. Cancellations in progress (amendment REQUESTED / ACCEPTED): read the
//      amendment; a quote is stored for the customer, a completed accepted
//      cancellation is settled once on Bonton's refund (bontonCancel.ts).
//   3. Ticketed bookings: Bonton showing the booking cancelled without a
//      Plumbox cancellation → recorded as cancelled outside Plumbox, refund on
//      hold for ops (the TBO sync's applyTboRead, unchanged).
//
// Runs only while SBT_BONTON_ENABLED is on and Bonton is configured, and only
// for workspaces that have Bonton on (services/flightSuppliers/); a booking of
// a switched-off workspace waits until it is on again. A test or demo booking
// is never read from Bonton.
import SBTBooking from "../../models/SBTBooking.js";
import SBTPayment from "../../models/SBTPayment.js";
import { sbtLogger } from "../../utils/logger.js";
import { refundPaymentRow } from "../sbtPaymentGate.js";
import { alertOps, markCheckoutRequestBooked } from "../sbtFulfil.js";
import { applyTboRead, nextSync, backoffMs, LOOKBACK_DAYS } from "../sbtFlightTboSync.js";
import { hoursBeforeDeparture } from "../sbtFlightCancel.js";
import { bontonRetrieve } from "./bontonClient.js";
import { bookingStateOf } from "./bontonErrors.js";
import { refreshAmendment } from "./bontonCancel.js";
import { bontonMasterOn, bontonConfigured } from "./bontonSwitch.js";
import { supplierOnBookingFilter } from "../flightSuppliers/settings.js";

type AnyObj = Record<string, any>;
const H = 3_600_000;
const PENDING_ALERT_MS = 24 * H;
const AMENDMENT_STALE_MS = 7 * 24 * H;

/** Next look at a pending booking: 2, 4, 8 … minutes, at most 30. */
export const pendingBackoffMs = (checks: number) => Math.min(2 * 60_000 * 2 ** Math.max(0, checks), 30 * 60_000);

const realBooking = { isTest: { $ne: true }, testSimulated: { $ne: true }, isDemo: { $ne: true } };

async function rowOf(doc: AnyObj): Promise<AnyObj | null> {
  return (await SBTPayment.findOne({ bookingDocIds: String(doc._id) }).lean()) as AnyObj | null;
}

/** The checkout row moves on once none of its bookings is pending. */
async function settleRowIfDone(row: AnyObj | null) {
  if (!row || row.status !== "SUPPLIER_PENDING") return;
  const ids: string[] = (row.bookingDocIds || []).map(String);
  const docs = (await SBTBooking.find({ _id: { $in: ids } }).select("ticketingStatus").lean()) as AnyObj[];
  if (docs.some((d) => d.ticketingStatus === "PENDING")) return;
  const anyTicketed = docs.some((d) => d.ticketingStatus === "TICKETED");
  const moved = await SBTPayment.updateOne({ _id: row._id, status: "SUPPLIER_PENDING" }, { $set: {
    status: anyTicketed ? "TICKETED" : "REFUNDED", completedAt: new Date(),
  } });
  if (moved.modifiedCount === 1 && anyTicketed) {
    await markCheckoutRequestBooked("FLIGHT", ids.filter((id) => docs.find((d) => String(d._id) === id)?.ticketingStatus === "TICKETED"), row.workspaceId);
  }
}

/** One pending booking: confirm it, refund it, or look again later. */
export async function syncPendingBooking(doc: AnyObj, now = new Date()): Promise<"CONFIRMED" | "FAILED" | "PENDING" | "ERROR" | "OPS"> {
  const code = String(doc.bonton?.bookingCode || "");
  const checks = (Number(doc.bonton?.sync?.errorCount) || 0);
  let booking: AnyObj | null;
  try {
    booking = await bontonRetrieve(code);
  } catch (err: any) {
    await SBTBooking.updateOne({ _id: doc._id }, { $set: {
      "bonton.sync.lastCheckedAt": now, "bonton.sync.errorCount": checks + 1,
      "bonton.sync.lastError": String(err?.message || err).slice(0, 300), "bonton.sync.nextCheckAt": new Date(now.getTime() + pendingBackoffMs(checks + 1)),
    } });
    return "ERROR";
  }
  const state = bookingStateOf(booking);
  const status = String(booking?.status || "");
  if (state === "CONFIRMED") {
    const pnr = String(booking?.pnr || booking?.gdsPnr || "");
    const tickets = (Array.isArray(booking?.trv) ? booking!.trv : []).map((t: AnyObj) => String(t?.tno || "")).filter(Boolean);
    const claimed = await SBTBooking.updateOne({ _id: doc._id, ticketingStatus: "PENDING" }, { $set: {
      pnr, ticketId: tickets.join(","), status: "CONFIRMED", ticketingStatus: "TICKETED",
      ...(booking?.brn ? { bookingId: String(booking.brn) } : {}),
      "bonton.status": status, "bonton.statusReadAt": now, "bonton.sync.lastCheckedAt": now, "bonton.sync.errorCount": 0,
      "bonton.sync.nextCheckAt": nextSync(hoursBeforeDeparture(doc.departureTime, doc.origin, now), now).nextCheckAt ?? null,
      "raw.FlightItinerary.PNR": pnr,
    }, $unset: { "bonton.pendingSince": 1, "bonton.sync.lastError": 1 } });
    if (claimed.modifiedCount === 1) {
      sbtLogger.info("[bonton-sync] pending booking confirmed", { bookingId: String(doc._id) });
      await settleRowIfDone(await rowOf(doc));
    }
    return "CONFIRMED";
  }
  if (state === "FAILED") {
    const claimed = await SBTBooking.findOneAndUpdate({ _id: doc._id, ticketingStatus: "PENDING" }, { $set: {
      status: "FAILED", ticketingStatus: "FAILED", "bonton.status": status, "bonton.statusReadAt": now, "bonton.sync.done": true,
    } }, { new: true }).lean() as AnyObj | null;
    if (!claimed) return "FAILED";
    const row = await rowOf(doc);
    const amount = Math.round((Number(doc.totalFare) || 0) * 100);
    const r = row ? await refundPaymentRow(row, amount, "SUPPLIER_FAILED") : { ok: false, error: "no checkout row" };
    if (row) {
      await alertOps(row, r.ok ? `Bonton booking failed after payment — refunded ₹${amount / 100}` : "Bonton booking failed — refund FAILED, needs action", [
        `Bonton did not confirm the booking (status "${status}").`,
        r.ok ? "The booking's share was refunded automatically." : `Automatic refund failed: ${(r as AnyObj).error}. Refund ₹${amount / 100} by hand.`,
      ]);
      if (!r.ok) await SBTPayment.updateOne({ _id: row._id }, { $set: { status: "NEEDS_OPS", failureCode: "REFUND_FAILED" } });
      else await settleRowIfDone(row);
    }
    return "FAILED";
  }
  // Still pending / cancelled / unfamiliar: look again; tell ops once after 24 h (or at once if cancelled).
  const since = new Date(doc.bonton?.pendingSince || doc.bookedAt || now).getTime();
  const needsOps = state === "CANCELLED" || now.getTime() - since > PENDING_ALERT_MS;
  await SBTBooking.updateOne({ _id: doc._id }, { $set: {
    "bonton.status": status, "bonton.statusReadAt": now, "bonton.sync.lastCheckedAt": now,
    "bonton.sync.errorCount": checks + 1, "bonton.sync.nextCheckAt": new Date(now.getTime() + pendingBackoffMs(checks + 1)),
  } });
  if (needsOps && !doc.bonton?.sync?.lastError?.startsWith("OPS:")) {
    await SBTBooking.updateOne({ _id: doc._id }, { $set: { "bonton.sync.lastError": `OPS: ${state} — ${status}`.slice(0, 300) } });
    const row = await rowOf(doc);
    if (row) {
      await SBTPayment.updateOne({ _id: row._id, status: "SUPPLIER_PENDING" }, { $set: { status: "NEEDS_OPS", failureCode: "SUPPLIER_UNCERTAIN" } });
      await alertOps(row, "Bonton booking not confirmed — needs action", [
        state === "CANCELLED" ? "Bonton shows this new booking as cancelled." : "Bonton has not confirmed this booking for over 24 hours.",
        `Bonton status: "${status || "—"}". Check the booking with Bonton before any refund.`,
      ]);
    }
    return "OPS";
  }
  return "PENDING";
}

/** A ticketed Bonton booking: has Bonton cancelled it outside Plumbox? */
export async function syncTicketedBooking(doc: AnyObj, now = new Date()): Promise<"NONE" | "FULL" | "ERROR"> {
  let booking: AnyObj | null;
  try {
    booking = await bontonRetrieve(String(doc.bonton?.bookingCode || ""));
  } catch (err: any) {
    const errorCount = (Number(doc.bonton?.sync?.errorCount) || 0) + 1;
    await SBTBooking.updateOne({ _id: doc._id }, { $set: {
      "bonton.sync.lastCheckedAt": now, "bonton.sync.errorCount": errorCount, "bonton.sync.lastError": String(err?.message || err).slice(0, 300),
      "bonton.sync.nextCheckAt": new Date(now.getTime() + backoffMs(errorCount)),
    } });
    return "ERROR";
  }
  const cancelled = bookingStateOf(booking) === "CANCELLED";
  if (cancelled && !doc.cancellation) {
    // Recorded like a TBO booking cancelled outside Plumbox: refund on hold for ops.
    await applyTboRead(doc, { readable: true, state: "FULL", tickets: [], legs: [] }, "SYNC", now);
  }
  const next = cancelled ? { done: true } : nextSync(hoursBeforeDeparture(doc.departureTime, doc.origin, now), now);
  await SBTBooking.updateOne({ _id: doc._id }, { $set: {
    "bonton.status": String(booking?.status || ""), "bonton.statusReadAt": now,
    "bonton.sync.lastCheckedAt": now, "bonton.sync.errorCount": 0, "bonton.sync.done": next.done,
    ...(next.nextCheckAt ? { "bonton.sync.nextCheckAt": next.nextCheckAt } : {}),
  }, $unset: { "bonton.sync.lastError": 1 } });
  return cancelled ? "FULL" : "NONE";
}

/** The run. At most `limit` Bonton reads, one at a time. */
export async function runBontonSync(opts: { now?: Date; limit?: number } = {}): Promise<Record<string, number>> {
  if (!bontonMasterOn() || !bontonConfigured()) return {};
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? Number(process.env.SBT_BONTON_SYNC_BATCH || 40);
  const out: Record<string, number> = {};
  const count = (k: string) => { out[k] = (out[k] || 0) + 1; };
  let budget = limit;
  const onHere = await supplierOnBookingFilter("BONTON");

  const pending = (await SBTBooking.find({
    provider: "BONTON", ticketingStatus: "PENDING", ...realBooking, ...onHere,
    $or: [{ "bonton.sync.nextCheckAt": { $lte: now } }, { "bonton.sync.nextCheckAt": { $exists: false } }],
  }).sort({ "bonton.sync.nextCheckAt": 1 }).limit(budget).lean()) as AnyObj[];
  for (const d of pending) { count(`pending:${await syncPendingBooking(d, now)}`); budget--; }

  if (budget > 0) {
    const amending = (await SBTBooking.find({
      provider: "BONTON", ...realBooking, ...onHere, "bonton.amendment.state": { $in: ["REQUESTED", "ACCEPTED"] },
    }).limit(budget).lean()) as AnyObj[];
    for (const d of amending) {
      const a = d.bonton?.amendment || {};
      const startedAt = new Date(a.acceptedAt || a.requestedAt || now).getTime();
      if (now.getTime() - startedAt > AMENDMENT_STALE_MS) {
        await SBTBooking.updateOne({ _id: d._id }, { $set: { "bonton.amendment.state": "NEEDS_OPS", "bonton.amendment.note": "no answer from Bonton in 7 days" } });
        sbtLogger.error("[bonton-sync] amendment stale — needs ops", { bookingId: String(d._id), state: a.state });
        count("amendment:STALE");
        continue;
      }
      const after = await refreshAmendment(d);
      count(`amendment:${after?.bonton?.amendment?.state || "?"}`);
      budget--;
    }
  }

  if (budget > 0) {
    const lookback = new Date(now.getTime() + 5.5 * H - LOOKBACK_DAYS * 24 * H).toISOString().slice(0, 19);
    const ticketed = (await SBTBooking.find({
      provider: "BONTON", ticketingStatus: "TICKETED", status: { $ne: "CANCELLED" }, cancellation: { $exists: false },
      ...realBooking, ...onHere, "bonton.sync.done": { $ne: true }, departureTime: { $gte: lookback },
      $or: [{ "bonton.sync.nextCheckAt": { $lte: now } }, { "bonton.sync.nextCheckAt": { $exists: false } }],
    }).sort({ "bonton.sync.nextCheckAt": 1 }).limit(budget).lean()) as AnyObj[];
    for (const d of ticketed) count(`ticketed:${await syncTicketedBooking(d, now)}`);
  }
  return out;
}
