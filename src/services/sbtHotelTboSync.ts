// apps/backend/src/services/sbtHotelTboSync.ts
//
// SBT hotel bookings vs TBO — the hotel version of services/sbtFlightTboSync.ts.
// A hotel booking cancelled OUTSIDE Plumbox (TBO portal, or with the hotel) must
// never be refunded twice, and no hotel refund is credited before TBO's refund
// to us is confirmed. TBO's hotel API documents no push / webhook (Universal
// Hotel API guide: GetBookingDetail "is also used to retrieve the booking
// status"), so we read GetBookingDetail (read-only) and act on what it shows:
//
//   • Cancel guard (routes/sbt.hotels.ts POST /bookings/:id/cancel): before our
//     SendChangeRequest. Already cancelled at TBO → no change request, nothing
//     credited, the booking is marked CANCELLED (source EXTERNAL), the customer
//     sees "Already cancelled with the hotel", ops get an email. A room already
//     cancelled → the rest is not cancelled online (ops handle it). TBO error →
//     the Cancel goes ahead (the refund still waits for TBO's confirmed figure).
//   • Sync (jobs/sbt-hotel-tbo-sync.ts, kill switch SBT_HOTEL_TBO_SYNC_ENABLED):
//     every 4 h for stays in the next 30 days, daily for later ones, once just
//     after check-in. GetBookingDetail only. Backs off on TBO errors.
//   • Refund: one record per booking / room (models/SBTHotelRefund.ts, unique),
//     AWAITING_SUPPLIER — "Refund pending hotel confirmation". Credited once,
//     when TBO's refund to us is confirmed: GetChangeRequestStatus Processed
//     WITH a refunded amount, or ops record the amount TBO refunded us (Admin →
//     Booking Refunds). TBO's refund on cost basis, the Plumtrips service fee
//     kept, never more than this unit's part of paid − service fee. The TBO
//     cancellation tiers (services/sbtHotelRefund.ts hotelCancelNow) give the
//     figure ops check against. Business wallet → credited; card → ops email.
//   • Our own Cancel (Plumbox) follows the same record: CANCELLED when TBO has
//     processed it, refunded only on TBO's confirmed figure (recordPlumboxHotelCancel).
//
// What real production replies show (CloudWatch, Nov–Dec 2026, status fields only):
//   GetBookingDetailResult: live booking Status 1, HotelBookingStatus
//     "Confirmed", BookingStatus 2, VoucherStatus true (false before voucher);
//     cancelled booking Status 6, HotelBookingStatus "Cancelled", BookingStatus
//     3, VoucherStatus false. Rooms[].RoomStatus 0 on both (RoomIndex 1…).
//   HotelChangeRequestResult / HotelChangeRequestStatusResult: ChangeRequestStatus
//     3 (Processed), CancellationChargeBreakUp null, TotalServiceCharge 0,
//     B2B2BStatus false — and NO RefundedAmount / CancellationCharge.
// No room-level cancellation has been seen: a room counts as cancelled only
// when its own status says so in words (RoomStatus "Cancelled", IsCancelled
// true). Any other value is logged ("[TboHotelSync] unfamiliar TBO status",
// status fields only) for the first real case to be checked.
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import SBTHotelRefund from "../models/SBTHotelRefund.js";
import SBTPayment from "../models/SBTPayment.js";
import ManualBooking from "../models/ManualBooking.js";
import { sbtLogger } from "../utils/logger.js";
import { getBookingDetail, getHotelChangeRequestStatus } from "./tbo.hotel.service.js";
import { plumtripsCancellationFee, serviceFeeOf } from "./sbtFlightCancel.js";
import { alertOpsFor, invoiceLine, linkedManualBooking, manualPayoutLines, payRefund } from "./sbtFlightRefundLedger.js";
import { hotelCancelNow, type HotelCancelNow } from "./sbtHotelRefund.js";

type AnyObj = Record<string, any>;

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number | undefined => (v == null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));

export const ALREADY_CANCELLED_TEXT = "Already cancelled with the hotel";
export const PARTLY_CANCELLED_TEXT =
  "Part of this booking is already cancelled with the hotel, so the rest cannot be cancelled online. Plumtrips support will contact you.";
export const REFUND_PENDING_TEXT = "Refund pending hotel confirmation";

/* ───────────────────────── reading TBO's reply ───────────────────────── */

/** GetBookingDetail Status: 0 BookFailed, 1 Confirmed, 3 VerifyPrice, 6 Cancelled. */
export const TBO_HOTEL_STATUS_CANCELLED = 6;
const cancelledText = (v: unknown) => typeof v === "string" && /cancel/i.test(v);

export interface TboRoomRead { roomIndex: number; label: string; cancelled: boolean }
export interface TboHotelRead {
  readable: boolean;
  error?: string;
  state: "NONE" | "PARTIAL" | "FULL";
  bookingStatus?: number;
  statusText?: string;
  rooms: TboRoomRead[];
}

const resultOf = (reply: unknown): AnyObj | undefined => {
  const r = reply as AnyObj;
  return (r?.GetBookingDetailResult ?? r?.BookResult ?? r) as AnyObj | undefined;
};
const roomsOf = (r: AnyObj | undefined): AnyObj[] => {
  const rooms = Array.isArray(r?.Rooms) ? r!.Rooms : Array.isArray(r?.HotelRoomsDetails) ? r!.HotelRoomsDetails : [];
  return (rooms as unknown[]).filter((x): x is AnyObj => !!x && typeof x === "object");
};

/** A GetBookingDetail reply → what TBO shows cancelled (pure). */
export function readHotelTboStatus(reply: unknown): TboHotelRead {
  const r = resultOf(reply);
  if (!r || typeof r !== "object" || Number(r.ResponseStatus) !== 1) {
    return { readable: false, error: String(r?.Error?.ErrorMessage || "TBO did not return the booking"), state: "NONE", rooms: [] };
  }
  const bookingStatus = num(r.Status);
  const statusText = typeof r.HotelBookingStatus === "string" ? r.HotelBookingStatus : undefined;
  const rooms: TboRoomRead[] = roomsOf(r).map((x, i) => {
    const roomIndex = num(x.RoomIndex) ?? i + 1;
    return {
      roomIndex, label: `Room ${roomIndex}`,
      cancelled: cancelledText(x.RoomStatus) || x.IsCancelled === true || cancelledText(x.Status) || cancelledText(x.BookingStatus),
    };
  });
  if (bookingStatus == null && !statusText && !rooms.length) {
    return { readable: false, error: "TBO's reply has no booking status", state: "NONE", rooms };
  }
  const full = bookingStatus === TBO_HOTEL_STATUS_CANCELLED || cancelledText(statusText)
    || (rooms.length > 0 && rooms.every((x) => x.cancelled));
  const partial = !full && rooms.some((x) => x.cancelled);
  return { readable: true, state: full ? "FULL" : partial ? "PARTIAL" : "NONE", bookingStatus, statusText, rooms };
}

/** Status values seen on real replies (see the header). */
const KNOWN_STATUS = new Set([1, TBO_HOTEL_STATUS_CANCELLED]);
const KNOWN_STATUS_TEXT = new Set(["confirmed", "cancelled"]);
const KNOWN_BOOKING_STATUS = new Set([2, 3]);

/** The reply's status fields when any is one we have not seen on a real reply — else null. Never names. */
export function unfamiliarHotelStatus(reply: unknown): Record<string, unknown> | null {
  const r = resultOf(reply);
  if (Number(r?.ResponseStatus) !== 1) return null;
  const rooms = roomsOf(r);
  const roomStatus = rooms.map((x) => x.RoomStatus);
  const odd = (r?.Status != null && !KNOWN_STATUS.has(Number(r.Status)))
    || (r?.HotelBookingStatus != null && !KNOWN_STATUS_TEXT.has(String(r.HotelBookingStatus).toLowerCase()))
    || (r?.BookingStatus != null && !KNOWN_BOOKING_STATUS.has(Number(r.BookingStatus)))
    || roomStatus.some((s) => s != null && s !== 0)
    || rooms.some((x) => x.IsCancelled != null);
  if (!odd) return null;
  return {
    Status: r?.Status, HotelBookingStatus: r?.HotelBookingStatus, BookingStatus: r?.BookingStatus,
    VoucherStatus: r?.VoucherStatus, NoOfRooms: r?.NoOfRooms, roomStatus,
  };
}

export interface HotelCancelUnit { unitKey: string; kind: "BOOKING" | "ROOM"; label: string; roomIndex?: number }

/** What gets a refund record: the whole booking, or each cancelled room. */
export function hotelCancelUnits(read: TboHotelRead): HotelCancelUnit[] {
  if (read.state === "FULL") return [{ unitKey: "ALL", kind: "BOOKING", label: "Whole booking" }];
  if (read.state !== "PARTIAL") return [];
  return read.rooms.filter((x) => x.cancelled)
    .map((x) => ({ unitKey: `r:${x.roomIndex}`, kind: "ROOM" as const, label: x.label, roomIndex: x.roomIndex }));
}

/* ───────────────────────── recording what TBO shows ───────────────────────── */

export type DetectedVia = "SYNC" | "CANCEL_GUARD";

/** What the TBO tiers said cancelling would cost when it was cancelled — for ops to check TBO's figure against. */
function tierLine(doc: AnyObj, at: Date): string {
  const t: HotelCancelNow = hotelCancelNow(doc, at);
  if (t.status === "unknown") return "TBO cancellation tiers: no tier covers that time — as per hotel policy.";
  if (t.status === "non-refundable") return "TBO cancellation tiers: non-refundable rate.";
  return `TBO cancellation tiers at that time: ${t.policyApplied} (charge ₹${t.cancellationCharge} of ₹${t.totalFare} paid).`;
}

/**
 * Record what TBO shows cancelled on a booking Plumbox did not cancel: one
 * refund record per unit (AWAITING_SUPPLIER — nothing credited), the booking
 * marked CANCELLED (whole booking) or partly cancelled, the linked Manual
 * Booking updated (CANCELLED through the model's hooks, or a note for a room),
 * ops emailed once per newly found unit. Idempotent.
 */
export async function applyHotelTboRead(
  doc: AnyObj, read: TboHotelRead, via: DetectedVia, now: Date = new Date(),
): Promise<{ applied: boolean; newUnits: HotelCancelUnit[]; skipped?: string }> {
  if (read.state === "NONE") return { applied: false, newUnits: [] };
  if ((doc.cancellation && doc.cancellation.source !== "EXTERNAL") || doc.status === "CANCEL_PENDING" || doc.changeRequestId) {
    // Cancelled through Plumbox: its own settlement (recordPlumboxHotelCancel) pays it.
    return { applied: false, newUnits: [], skipped: "PLUMBOX_CANCELLATION" };
  }
  const newUnits: HotelCancelUnit[] = [];
  for (const u of hotelCancelUnits(read)) {
    try {
      await SBTHotelRefund.create({
        bookingDocId: doc._id, unitKey: u.unitKey, kind: u.kind, source: "EXTERNAL", status: "AWAITING_SUPPLIER",
        detectedVia: via, detectedAt: now, label: u.label, ...(u.roomIndex != null ? { roomIndex: u.roomIndex } : {}),
      });
      newUnits.push(u);
    } catch (err: any) {
      if (err?.code !== 11000) throw err; // seen before: one record per unit
    }
  }

  if (read.state === "FULL") {
    // A query write: the TravelBooking mirror and the linked Manual Booking hear
    // about CANCELLED through the model's hooks (sbtManualLink) — My bookings too.
    await SBTHotelBooking.updateOne(
      { _id: doc._id, status: { $nin: ["CANCELLED", "CANCEL_PENDING"] }, cancellation: { $exists: false } },
      { $set: {
        status: "CANCELLED", cancelledAt: now,
        cancellation: {
          source: "EXTERNAL", refundStatus: "AWAITING_SUPPLIER", detectedAt: now,
          note: `Cancelled outside Plumbox (TBO / hotel), found by ${via === "CANCEL_GUARD" ? "the Cancel check" : "the TBO status sync"}`,
        },
        "tboSync.done": true,
      } },
    );
  } else if (newUnits.length) {
    const fresh = (await SBTHotelBooking.findById(doc._id).select("externalCancellation").lean()) as AnyObj | null;
    const merged: AnyObj[] = [...(fresh?.externalCancellation?.units ?? [])];
    for (const u of newUnits) {
      if (!merged.some((m) => m.unitKey === u.unitKey)) {
        merged.push({ unitKey: u.unitKey, kind: u.kind, label: u.label, refundStatus: "AWAITING_SUPPLIER" });
      }
    }
    await SBTHotelBooking.updateOne({ _id: doc._id }, { $set: {
      externalCancellation: { state: "PARTIAL", detectedAt: fresh?.externalCancellation?.detectedAt ?? now, lastChangedAt: now, units: merged },
    } });
    const mb = await linkedManualBooking(doc);
    if (mb) {
      const line = `${now.toISOString().slice(0, 10)} · Partly cancelled with the hotel outside Plumbox: ${newUnits.map((u) => u.label).join(", ")}. Refund pending hotel confirmation. Status and price not changed; Finance to review.`;
      await ManualBooking.updateOne({ _id: mb._id }, { $set: { notes: [String(mb.notes || "").trim(), line].filter(Boolean).join("\n") } });
    }
  }

  if (newUnits.length) {
    const mb = await linkedManualBooking(doc);
    const records = (await SBTHotelRefund.find({ bookingDocId: doc._id, unitKey: { $in: newUnits.map((u) => u.unitKey) } })
      .select("_id unitKey").lean()) as AnyObj[];
    await alertOpsFor(doc, read.state === "FULL"
      ? "Hotel cancelled OUTSIDE Plumbox — refund on hold"
      : "Hotel partly cancelled OUTSIDE Plumbox — refund on hold", [
      `What changed: ${read.state === "FULL" ? "the whole booking" : newUnits.map((u) => u.label).join(", ")} shows cancelled in TBO, not by a Plumbox cancellation (found by ${via === "CANCEL_GUARD" ? "the check before a Plumbox Cancel" : "the TBO status sync"}).`,
      `TBO status ${read.bookingStatus ?? "—"} (${read.statusText || "—"}). ${tierLine(doc, now)}`,
      `Refund: NOT credited. When TBO refunds us, record TBO's refunded amount in Admin → Booking Refunds (hotel). Paid by ${doc.paymentMode === "official" ? "business wallet" : "card / gateway"}.`,
      `Refund record(s): ${records.map((r) => `${r.unitKey} → ${String(r._id)}`).join(", ")}.`,
      invoiceLine(mb),
    ], "HOTEL");
    sbtLogger.warn("[TboHotelSync] cancelled outside Plumbox", {
      bookingId: doc._id, tboBookingId: doc.bookingId, state: read.state, units: newUnits.map((u) => u.unitKey), via,
    });
  }
  return { applied: true, newUnits };
}

/* ───────────────────────── TBO reads ───────────────────────── */

export type HotelDetailsFn = (tboBookingId: string, timeoutMs: number) => Promise<unknown>;
const detailsFromTbo: HotelDetailsFn = (id, timeoutMs) =>
  getBookingDetail([{ mode: "bookingId", bookingId: Number(id) }], { timeoutMs });

function logUnfamiliar(doc: AnyObj, reply: unknown): unknown {
  const odd = unfamiliarHotelStatus(reply);
  if (odd) sbtLogger.warn("[TboHotelSync] unfamiliar TBO status", { bookingDocId: String(doc?._id), tboBookingId: String(doc?.bookingId), ...odd });
  return reply;
}

function canAskTbo(doc: AnyObj): boolean {
  const id = Number(doc?.bookingId);
  return Number.isFinite(id) && id > 0
    && doc?.isDemo !== true && doc?.isTest !== true && doc?.testSimulated !== true;
}

export type GuardResult =
  | { proceed: true; checked: boolean; note?: string }
  | { proceed: false; state: "FULL" | "PARTIAL"; message: string };

/**
 * Before a Plumbox Cancel sends TBO a change request: is it cancelled there
 * already? Unreadable / TBO error → the Cancel goes ahead (nothing is credited
 * without TBO's confirmed refund either way); logged.
 */
export async function tboHotelCancelGuard(doc: AnyObj, opts: { details?: HotelDetailsFn; now?: Date } = {}): Promise<GuardResult> {
  if (doc?.externalCancellation?.state === "PARTIAL") {
    return { proceed: false, state: "PARTIAL", message: PARTLY_CANCELLED_TEXT };
  }
  // Paid bookings only: releasing an unpaid hold refunds nothing.
  if (doc?.status !== "CONFIRMED") return { proceed: true, checked: false, note: "not a confirmed booking" };
  if (!canAskTbo(doc)) return { proceed: true, checked: false, note: "not a TBO booking" };
  const details = opts.details ?? detailsFromTbo;
  let read: TboHotelRead;
  try {
    read = readHotelTboStatus(logUnfamiliar(doc, await details(String(doc.bookingId), Number(process.env.SBT_TBO_GUARD_TIMEOUT_MS || 10000))));
  } catch (err: any) {
    sbtLogger.warn("[CancelHotel] TBO status check failed — cancelling as usual", { bookingId: doc._id, error: err?.message });
    return { proceed: true, checked: false, note: err?.message };
  }
  if (!read.readable) {
    sbtLogger.warn("[CancelHotel] TBO status unreadable — cancelling as usual", { bookingId: doc._id, error: read.error });
    return { proceed: true, checked: false, note: read.error };
  }
  if (read.state === "NONE") return { proceed: true, checked: true };
  await applyHotelTboRead(doc, read, "CANCEL_GUARD", opts.now ?? new Date());
  return read.state === "FULL"
    ? { proceed: false, state: "FULL", message: ALREADY_CANCELLED_TEXT }
    : { proceed: false, state: "PARTIAL", message: PARTLY_CANCELLED_TEXT };
}

/* ───────────────────────── schedule (same as flights) ───────────────────────── */

const H = 3_600_000;
export const SYNC_NEAR_MS = 4 * H; // stays in the next 30 days
export const SYNC_FAR_MS = 24 * H; // later stays
export const AFTER_CHECKIN_MS = 2 * H; // the one check just after check-in
export const NEAR_WINDOW_H = 30 * 24;
export const LOOKBACK_DAYS = 3; // checked in longer ago: not synced

/** Hours to check-in (14:00 India time on the check-in date). */
export function hoursToCheckIn(doc: AnyObj, now: Date): number | null {
  const d = String(doc?.checkIn ?? "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
  const t = Date.parse(`${d}T14:00:00+05:30`);
  return Number.isFinite(t) ? (t - now.getTime()) / H : null;
}

/** When to look again after a successful check (done = that was the post-check-in check). */
export function nextHotelSync(hours: number | null, now: Date): { nextCheckAt?: Date; done: boolean } {
  if (hours == null) return { nextCheckAt: new Date(now.getTime() + SYNC_FAR_MS), done: false };
  if (hours <= 0) return { done: true };
  if (hours > NEAR_WINDOW_H) return { nextCheckAt: new Date(now.getTime() + SYNC_FAR_MS), done: false };
  const afterCheckIn = now.getTime() + hours * H + AFTER_CHECKIN_MS;
  return { nextCheckAt: new Date(Math.min(now.getTime() + SYNC_NEAR_MS, afterCheckIn)), done: false };
}

/** Back-off after a TBO error: 30 min, 1 h, 2 h … at most a day. */
export function backoffMs(errorCount: number): number {
  return Math.min(30 * 60_000 * 2 ** Math.max(0, errorCount - 1), 24 * H);
}

/** One booking: read TBO, record what it shows, schedule the next look. */
export async function syncHotelBooking(
  doc: AnyObj, opts: { details?: HotelDetailsFn; now?: Date } = {},
): Promise<"NONE" | "PARTIAL" | "FULL" | "ERROR" | "SKIPPED"> {
  const now = opts.now ?? new Date();
  if (!canAskTbo(doc) || doc.cancellation || doc.status !== "CONFIRMED") return "SKIPPED";
  const details = opts.details ?? detailsFromTbo;
  let read: TboHotelRead;
  try {
    read = readHotelTboStatus(logUnfamiliar(doc, await details(String(doc.bookingId), Number(process.env.SBT_HOTEL_TBO_SYNC_TIMEOUT_MS || 20000))));
  } catch (err: any) {
    read = { readable: false, error: String(err?.message || err), state: "NONE", rooms: [] };
  }
  if (!read.readable) {
    const errorCount = (Number(doc.tboSync?.errorCount) || 0) + 1;
    await SBTHotelBooking.updateOne({ _id: doc._id }, { $set: {
      "tboSync.lastCheckedAt": now, "tboSync.errorCount": errorCount, "tboSync.lastError": String(read.error || "").slice(0, 300),
      "tboSync.lastState": "UNREADABLE", "tboSync.nextCheckAt": new Date(now.getTime() + backoffMs(errorCount)),
    } });
    sbtLogger.warn("[TboHotelSync] GetBookingDetail failed — backing off", { bookingId: doc._id, errorCount, error: read.error });
    return "ERROR";
  }
  await applyHotelTboRead(doc, read, "SYNC", now);
  const next = read.state === "FULL" ? { done: true } : nextHotelSync(hoursToCheckIn(doc, now), now);
  await SBTHotelBooking.updateOne({ _id: doc._id }, { $set: {
    "tboSync.lastCheckedAt": now, "tboSync.errorCount": 0, "tboSync.lastState": read.state,
    "tboSync.done": next.done, ...(next.nextCheckAt ? { "tboSync.nextCheckAt": next.nextCheckAt } : {}),
  }, $unset: { "tboSync.lastError": 1 } });
  return read.state;
}

/** India date "YYYY-MM-DD" (check-in dates are stored as such). */
const istDay = (d: Date) => new Date(d.getTime() + 5.5 * H).toISOString().slice(0, 10);

/**
 * The sync run: confirmed TBO hotel bookings not cancelled through Plumbox,
 * due for a look, checking in no longer than LOOKBACK_DAYS ago. One call at a
 * time with a gap; stops after a run of TBO errors (TBO is down — next run).
 */
export async function runHotelTboStatusSync(opts: {
  now?: Date; limit?: number; gapMs?: number; details?: HotelDetailsFn; maxConsecutiveErrors?: number;
} = {}): Promise<Record<string, number>> {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? Number(process.env.SBT_HOTEL_TBO_SYNC_BATCH || 25);
  const gapMs = opts.gapMs ?? Number(process.env.SBT_HOTEL_TBO_SYNC_GAP_MS || 1500);
  const maxErr = opts.maxConsecutiveErrors ?? 3;
  const docs = (await SBTHotelBooking.find({
    status: "CONFIRMED",
    bookingId: { $nin: [null, "", "0"] },
    isDemo: { $ne: true }, isTest: { $ne: true }, testSimulated: { $ne: true },
    cancellation: { $exists: false },
    "tboSync.done": { $ne: true },
    checkIn: { $gte: istDay(new Date(now.getTime() - LOOKBACK_DAYS * 24 * H)) },
    $or: [{ "tboSync.nextCheckAt": { $lte: now } }, { "tboSync.nextCheckAt": { $exists: false } }],
  }).sort({ "tboSync.nextCheckAt": 1 }).limit(limit).lean()) as AnyObj[];
  const tally: Record<string, number> = {};
  let errorsInARow = 0;
  for (let i = 0; i < docs.length; i++) {
    if (i > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
    const s = await syncHotelBooking(docs[i], { details: opts.details, now });
    tally[s] = (tally[s] || 0) + 1;
    errorsInARow = s === "ERROR" ? errorsInARow + 1 : 0;
    if (errorsInARow >= maxErr) {
      sbtLogger.warn("[TboHotelSync] TBO keeps failing — stopping this run", { errorsInARow });
      tally.STOPPED = 1;
      break;
    }
  }
  return tally;
}

/* ───────────────────────── refund once TBO's refund is confirmed ───────────────────────── */

export interface ConfirmFigures { supplierRefunded: number; supplierCharge?: number; creditNoteNo?: string; opsNote?: string }

export interface HotelRefundCalc {
  paid: number; serviceFee: number; plumtripsFee: number;
  unitCap: number; otherRefunds: number; cap: number;
  supplierRefunded: number; refundDue: number;
  payoutMode: "WALLET" | "MANUAL";
  /** What TBO's cancellation tiers said at the time it was cancelled (a check, not the refund). */
  tiers: { status: HotelCancelNow["status"]; cancellationCharge: number | null; refundAmount: number | null; policyApplied: string };
}

/** Σ refund already decided on the booking's OTHER refund records. */
async function hotelRefundsDecidedElsewhere(bookingDocId: unknown, exceptUnitKey: string): Promise<number> {
  const rows = (await SBTHotelRefund.find({
    bookingDocId, unitKey: { $ne: exceptUnitKey }, refundDue: { $ne: null },
  }).select("refundDue").lean()) as AnyObj[];
  return round2(rows.reduce((s, r) => s + (Number(r.refundDue) || 0), 0));
}

/** Business-wallet bookings are credited; anything else is paid by hand. */
async function expectedPayoutMode(doc: AnyObj): Promise<"WALLET" | "MANUAL"> {
  const row = (await SBTPayment.findOne({
    product: "HOTEL",
    $or: [{ bookingDocIds: String(doc._id) }, { heldBookingId: String(doc._id) }, ...(doc.bookingId ? [{ tboBookingId: String(doc.bookingId) }] : [])],
  }).sort({ createdAt: -1 }).select("mode").lean()) as AnyObj | null;
  return row?.mode === "OFFICIAL" ? "WALLET" : "MANUAL";
}

/** A room's share of the booking: equal per room (TBO prices the stay per booking). */
const roomShare = (doc: AnyObj) => 1 / Math.max(1, Number(doc?.rooms) || 1);

/**
 * The customer's refund for one cancelled unit, given what TBO refunded us:
 * TBO's refund less any Plumtrips fee, never more than this unit's part of
 * paid − service fee, nor what is left after the booking's other refunds.
 * The Ops screen's preview and the confirmation both use this.
 */
export async function hotelRefundCalc(rec: AnyObj, doc: AnyObj, supplierRefunded: number): Promise<HotelRefundCalc> {
  const paid = Number(doc.totalFare) || 0;
  const serviceFee = serviceFeeOf(doc);
  const fee = plumtripsCancellationFee(doc);
  const base = Math.max(0, paid - serviceFee - fee);
  const unitCap = round2(rec.kind === "ROOM" ? base * roomShare(doc) : base);
  const otherRefunds = await hotelRefundsDecidedElsewhere(doc._id, rec.unitKey);
  const cap = round2(Math.max(0, Math.min(unitCap, base - otherRefunds)));
  const refundDue = round2(Math.max(0, Math.min(supplierRefunded - fee, cap)));
  const t = hotelCancelNow(doc, rec.detectedAt ? new Date(rec.detectedAt) : new Date());
  return {
    paid, serviceFee, plumtripsFee: fee, unitCap, otherRefunds, cap,
    supplierRefunded: round2(supplierRefunded), refundDue, payoutMode: await expectedPayoutMode(doc),
    tiers: { status: t.status, cancellationCharge: t.cancellationCharge, refundAmount: t.refundAmount, policyApplied: t.policyApplied },
  };
}

/**
 * TBO's refund to us for one cancelled booking / room is confirmed: give the
 * customer their refund once. The record is claimed first (AWAITING_SUPPLIER →
 * NEEDS_OPS while paying), so two confirmations cannot both pay; a crash mid-way
 * leaves it with ops, never paid twice. The wallet credit has its own once-only
 * ledger key per booking / room as well (creditCancelledBooking).
 */
export async function confirmHotelRefund(
  refundId: unknown, figures: ConfirmFigures, by: "TBO_STATUS" | "OPS", actorUserId?: string, actor?: { name?: string },
): Promise<{ ok: boolean; status?: string; refundDue?: number; credited?: number; reason?: string }> {
  const supplierRefunded = Number(figures.supplierRefunded);
  if (!Number.isFinite(supplierRefunded) || supplierRefunded < 0) return { ok: false, reason: "supplierRefunded must be a number ≥ 0" };
  const rec = (await SBTHotelRefund.findOneAndUpdate(
    { _id: refundId, status: "AWAITING_SUPPLIER" },
    { $set: { status: "NEEDS_OPS", note: "paying out" } },
    { new: true },
  ).lean()) as AnyObj | null;
  if (!rec) return { ok: false, reason: "not awaiting a refund confirmation (already settled)" };
  const doc = (await SBTHotelBooking.findById(rec.bookingDocId).lean()) as AnyObj | null;
  if (!doc) {
    await SBTHotelRefund.updateOne({ _id: rec._id }, { $set: { note: "booking not found" } });
    return { ok: false, reason: "booking not found" };
  }

  const calc = await hotelRefundCalc(rec, doc, supplierRefunded);
  const { paid, serviceFee, plumtripsFee: fee, refundDue } = calc;
  const now = new Date();
  const figs = {
    supplierRefunded: round2(supplierRefunded), refundDue, confirmedBy: by, confirmedAt: now,
    ...(actorUserId ? { confirmedByUserId: actorUserId } : {}),
    ...(actor?.name ? { confirmedByName: actor.name } : {}),
    ...(figures.opsNote ? { opsNote: String(figures.opsNote).slice(0, 500) } : {}),
    ...(figures.supplierCharge != null && Number.isFinite(Number(figures.supplierCharge)) ? { supplierCharge: round2(Number(figures.supplierCharge)) } : {}),
    ...(figures.creditNoteNo ? { creditNoteNo: String(figures.creditNoteNo) } : {}),
  };
  await SBTHotelRefund.updateOne({ _id: rec._id }, { $set: figs });

  let payoutMode: "WALLET" | "MANUAL" = "MANUAL";
  let credited = 0;
  try {
    ({ payoutMode, credited } = await payRefund(doc, rec.unitKey, refundDue, actorUserId, "HOTEL"));
  } catch (err: any) {
    sbtLogger.error("[TboHotelSync] wallet credit failed — needs ops", { bookingId: doc._id, unitKey: rec.unitKey, refundDue, error: err?.message });
    await SBTHotelRefund.updateOne({ _id: rec._id }, { $set: { note: "wallet credit failed" } });
    await alertOpsFor(doc, "Hotel cancellation — wallet credit FAILED", [`${rec.label || rec.unitKey}: refund due ₹${refundDue}. Credit it by hand.`], "HOTEL");
    return { ok: false, status: "NEEDS_OPS", refundDue, reason: "wallet credit failed" };
  }
  const status = refundDue > 0 ? (payoutMode === "WALLET" ? "CREDITED" : "MANUAL_DUE") : "NO_REFUND";
  await SBTHotelRefund.updateOne({ _id: rec._id }, { $set: { status, credited, payoutMode }, $unset: { note: 1 } });

  // What the customer sees (My bookings) and the linked Manual Booking (hooks).
  if (rec.unitKey === "ALL") {
    await SBTHotelBooking.updateOne({ _id: doc._id }, { $set: {
      "cancellation.refundStatus": "SETTLED", "cancellation.settledAt": now,
      "cancellation.serviceFee": serviceFee, "cancellation.plumtripsFee": fee, "cancellation.farePaid": paid,
      "cancellation.refundDue": refundDue, "cancellation.credited": credited, "cancellation.payoutMode": payoutMode,
      cancellationCharge: round2(paid - refundDue), refundedAmount: refundDue,
    } });
  } else {
    await SBTHotelBooking.updateOne(
      { _id: doc._id },
      { $set: { "externalCancellation.units.$[u].refundStatus": status, "externalCancellation.units.$[u].refundDue": refundDue } },
      { arrayFilters: [{ "u.unitKey": rec.unitKey }] },
    );
  }

  if (status === "MANUAL_DUE") {
    await alertOpsFor(doc, `Hotel cancellation — refund ₹${refundDue} to pay by hand`,
      manualPayoutLines({ refundDue, supplierRefunded, serviceFee, label: rec.label }), "HOTEL");
  }
  sbtLogger.info("[TboHotelSync] hotel cancellation refunded", {
    bookingId: doc._id, unitKey: rec.unitKey, source: rec.source, by, supplierRefunded, refundDue, credited, payoutMode,
  });
  return { ok: true, status, refundDue, credited };
}

/* ───────────────────────── our own Cancel (Plumbox) ───────────────────────── */

/** TBO's stated refund on a change-request reply, or undefined when it states none (real replies don't). */
export function statedRefund(reply: AnyObj | null | undefined): number | undefined {
  return num(reply?.RefundedAmount ?? reply?.RefundAmount);
}

export const CR_PROCESSED = 3;
/** How long a refund record waiting on a change request is followed with TBO. */
export const FOLLOW_DAYS = 7;
/** TBO error replies (e.g. ErrorCode 2 "Invalid Request Id") before a CANCEL_PENDING booking is no longer asked about. */
export const FOLLOW_MAX_ERRORS = 3;

/** TBO's error on a GetChangeRequestStatus reply, or null. */
function tboReplyError(reply: AnyObj): string | null {
  const code = Number(reply?.Error?.ErrorCode);
  if (Number.isFinite(code) && code > 0) return `${code} ${String(reply?.Error?.ErrorMessage || "").slice(0, 120)}`.trim();
  return null;
}
export const CR_REJECTED = 4;

/**
 * TBO has processed our own SendChangeRequest (ChangeRequestStatus 3): the
 * booking is CANCELLED and gets one refund record (source PLUMBOX). Credited
 * at once only if TBO's reply states the refunded amount; otherwise it waits
 * for ops to record what TBO refunded us (Admin → Booking Refunds), as for a
 * cancellation made outside Plumbox. Safe to call more than once.
 */
export async function recordPlumboxHotelCancel(
  bookingDocId: unknown, reply: AnyObj | null | undefined, now: Date = new Date(),
): Promise<{ recorded: boolean; refund?: Awaited<ReturnType<typeof confirmHotelRefund>> }> {
  const doc = (await SBTHotelBooking.findById(bookingDocId).lean()) as AnyObj | null;
  if (!doc) return { recorded: false };
  const refunded = statedRefund(reply);
  const charge = num(reply?.CancellationCharge);
  await SBTHotelBooking.updateOne({ _id: doc._id, cancellation: { $exists: false } }, { $set: {
    status: "CANCELLED", cancelledAt: doc.cancelledAt ?? now,
    cancellation: {
      source: "PLUMBOX", refundStatus: "AWAITING_SUPPLIER", detectedAt: now,
      ...(doc.changeRequestId ? { changeRequestId: String(doc.changeRequestId) } : {}),
    },
    "tboSync.done": true,
    ...(charge != null ? { cancellationCharge: charge } : {}),
  } });
  // A booking marked CANCELLED earlier by another path keeps its cancelledAt.
  await SBTHotelBooking.updateOne({ _id: doc._id, status: { $ne: "CANCELLED" } }, { $set: { status: "CANCELLED", cancelledAt: now } });

  let rec: AnyObj | null = null;
  try {
    rec = (await SBTHotelRefund.create({
      bookingDocId: doc._id, unitKey: "ALL", kind: "BOOKING", source: "PLUMBOX", status: "AWAITING_SUPPLIER",
      detectedVia: "PLUMBOX_CANCEL", detectedAt: now, label: "Whole booking",
      ...(doc.changeRequestId ? { changeRequestId: String(doc.changeRequestId) } : {}),
    })).toObject() as AnyObj;
  } catch (err: any) {
    if (err?.code !== 11000) throw err;
    return { recorded: false }; // already recorded (a repeat, or the sync found it first)
  }
  if (refunded != null) {
    const refund = await confirmHotelRefund(rec._id, { supplierRefunded: refunded, ...(charge != null ? { supplierCharge: charge } : {}) }, "TBO_STATUS");
    return { recorded: true, refund };
  }
  const mb = await linkedManualBooking(doc);
  await alertOpsFor(doc, "Hotel cancelled in Plumbox — confirm TBO's refund", [
    `TBO processed our cancellation (change request ${doc.changeRequestId || "—"}) but stated no refunded amount.`,
    tierLine(doc, now),
    `Refund: NOT credited yet. Record what TBO refunded us in Admin → Booking Refunds (hotel); the customer is refunded once, service fee kept. Paid by ${doc.paymentMode === "official" ? "business wallet" : "card / gateway"}.`,
    `Refund record: ${String(rec._id)}.`,
    invoiceLine(mb),
  ], "HOTEL");
  return { recorded: true };
}

/**
 * Follow TBO for hotel cancellations that are not settled (read-only
 * GetChangeRequestStatus): our cancels still CANCEL_PENDING after the 25 s
 * poll, and refund records waiting on a change request. Processed with a
 * stated refund → refunded; Processed without → left for ops; Rejected →
 * the booking back to CONFIRMED / the record to ops.
 */
export async function followHotelCancellations(
  opts: { limit?: number; statusFn?: (changeRequestId: string) => Promise<AnyObj> } = {},
): Promise<Record<string, number>> {
  const statusFn = opts.statusFn ?? ((id: string) => getHotelChangeRequestStatus(id, { timeoutMs: 20000 }));
  const limit = opts.limit ?? 25;
  const tally: Record<string, number> = {};
  const bump = (k: string) => { tally[k] = (tally[k] || 0) + 1; };

  // 1. Our cancels that TBO had not finished when the background poll gave up.
  const pending = (await SBTHotelBooking.find({
    // CANCEL_PENDING only: a booking CANCELLED before refund records existed
    // (2026-12-14) was settled the old way and must not be picked up again.
    status: "CANCEL_PENDING", changeRequestId: { $nin: [null, ""] }, cancellation: { $exists: false },
    isDemo: { $ne: true }, testSimulated: { $ne: true }, "cancelFollow.stoppedAt": { $exists: false },
    updatedAt: { $lte: new Date(Date.now() - 2 * 60_000) },
  }).sort({ updatedAt: 1 }).limit(limit).lean()) as AnyObj[];
  for (const doc of pending) {
    let reply: AnyObj;
    try {
      reply = await statusFn(String(doc.changeRequestId));
    } catch (err: any) {
      sbtLogger.warn("[TboHotelSync] GetChangeRequestStatus failed", { bookingId: doc._id, error: err?.message });
      bump("ERROR");
      continue;
    }
    // TBO does not know the change request (first run 2026-12-14: 10 old
    // CANCEL_PENDING bookings, all ErrorCode 2 "Invalid Request Id"): stop
    // asking after FOLLOW_MAX_ERRORS replies; the booking stays CANCEL_PENDING.
    const tboErr = tboReplyError(reply);
    if (tboErr) {
      const errors = (Number(doc.cancelFollow?.errors) || 0) + 1;
      const stop = errors >= FOLLOW_MAX_ERRORS;
      await SBTHotelBooking.updateOne({ _id: doc._id }, { $set: {
        "cancelFollow.errors": errors, "cancelFollow.lastError": tboErr, "cancelFollow.lastErrorAt": new Date(),
        ...(stop ? { "cancelFollow.stoppedAt": new Date() } : {}),
      } });
      if (stop) {
        sbtLogger.warn("[TboHotelSync] change request unknown at TBO — follow-up stopped, booking left CANCEL_PENDING", {
          bookingId: doc._id, changeRequestId: doc.changeRequestId, error: tboErr,
        });
      }
      bump(stop ? "STOPPED" : "TBO_ERROR");
      continue;
    }
    const s = Number(reply?.ChangeRequestStatus);
    if (s === CR_PROCESSED) {
      await recordPlumboxHotelCancel(doc._id, reply);
      bump("CANCELLED");
    } else if (s === CR_REJECTED) {
      const moved = await SBTHotelBooking.updateOne({ _id: doc._id, status: "CANCEL_PENDING" }, { $set: { status: "CONFIRMED" } });
      if (moved.modifiedCount) {
        await alertOpsFor(doc, "Hotel cancellation REJECTED by TBO", ["The booking is back to CONFIRMED. Check with TBO / the hotel."], "HOTEL");
      }
      bump("REJECTED");
    } else {
      await SBTHotelBooking.updateOne({ _id: doc._id }, { $set: { updatedAt: new Date() } });
      bump("PENDING");
    }
  }

  // 2. Refund records whose change request TBO may yet settle with an amount
  //    (asked for a week; after that the record simply waits for ops).
  const recs = (await SBTHotelRefund.find({
    status: "AWAITING_SUPPLIER", changeRequestId: { $nin: [null, ""] },
    detectedAt: { $gte: new Date(Date.now() - FOLLOW_DAYS * 24 * H) },
  })
    .sort({ updatedAt: 1 }).limit(limit).lean()) as AnyObj[];
  for (const rec of recs) {
    let reply: AnyObj;
    try {
      reply = await statusFn(String(rec.changeRequestId));
    } catch (err: any) {
      sbtLogger.warn("[TboHotelSync] GetChangeRequestStatus failed", { refundId: rec._id, error: err?.message });
      bump("ERROR");
      continue;
    }
    if (tboReplyError(reply)) {
      // Asked again next run; the record is only followed for FOLLOW_DAYS.
      await SBTHotelRefund.updateOne({ _id: rec._id }, { $set: { updatedAt: new Date() } });
      bump("TBO_ERROR");
      continue;
    }
    const s = Number(reply?.ChangeRequestStatus);
    const refunded = statedRefund(reply);
    if (s === CR_PROCESSED && refunded != null) {
      const r = await confirmHotelRefund(rec._id, {
        supplierRefunded: refunded, ...(num(reply?.CancellationCharge) != null ? { supplierCharge: num(reply?.CancellationCharge) } : {}),
      }, "TBO_STATUS");
      bump(r.status || "FAILED");
    } else if (s === CR_REJECTED) {
      const moved = await SBTHotelRefund.updateOne({ _id: rec._id, status: "AWAITING_SUPPLIER" }, { $set: { status: "NEEDS_OPS", note: "TBO rejected the change request" } });
      if (moved.modifiedCount) {
        const doc = (await SBTHotelBooking.findById(rec.bookingDocId).lean()) as AnyObj | null;
        if (doc) await alertOpsFor(doc, "Hotel cancellation — TBO change request REJECTED", [`${rec.label || rec.unitKey}: nothing refunded. Check with TBO.`], "HOTEL");
      }
      bump("REJECTED");
    } else {
      await SBTHotelRefund.updateOne({ _id: rec._id }, { $set: { updatedAt: new Date() } });
      bump(s === CR_PROCESSED ? "AWAITING_OPS" : "PENDING");
    }
  }
  return tally;
}
