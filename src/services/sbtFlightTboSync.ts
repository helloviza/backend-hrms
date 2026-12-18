// apps/backend/src/services/sbtFlightTboSync.ts
//
// SBT flight bookings cancelled OUTSIDE Plumbox — on the TBO portal, or by the
// passenger with the airline — must never be refunded twice. TBO offers no push
// / webhook for status changes (its air API documents none), so we read TBO
// GetBookingDetails (read-only) and act on what it shows:
//
//   • Cancel guard (routes/sbt.flights.ts POST /bookings/:id/cancel): before our
//     SendChangeRequest. Already cancelled at TBO → no change request, nothing
//     credited, the booking is marked cancelled (source EXTERNAL), the customer
//     sees "Already cancelled with the airline", ops get an email. A passenger or
//     leg already cancelled → the rest is not cancelled online (ops handle it).
//   • Sync (jobs/sbt-flight-tbo-sync.ts): every 4 h for flights in the next 30
//     days, daily for later ones, once just after departure. GetBookingDetails
//     only — never a change / cancel call. Backs off on TBO errors.
//   • Refund: never on detection. Each cancelled booking / passenger / leg gets
//     one refund record (models/SBTFlightRefund.ts, unique) AWAITING_SUPPLIER —
//     "Refund pending airline confirmation". It is credited once, when TBO's
//     refund to us is confirmed: GetChangeRequestStatus completed with a
//     RefundedAmount (when TBO's reply names the change request), or ops record
//     the amount TBO refunded us (POST …/admin/flight-refunds/:id/confirm). Same
//     rule as our own cancellations (services/sbtFlightCancel.ts): TBO's refund
//     on cost basis, the Plumtrips service fee kept. Card-paid → ops email with
//     the amount, as now.
//   • A booking cancelled through Plumbox (it has a cancellation) is left to its
//     own settlement: the sync never records or credits anything for it.
//
// What TBO says (UNIVERSAL_AIR_API_v10.md; TBO FlightFAQ "Meanings of Ticket
// Status": Cancelled = 12) and what real production replies show (checked in
// CloudWatch 2026-12-13, ticketed LCC and GDS bookings, none cancelled yet):
//   FlightItinerary.Status = 5 on every ticketed booking (the FAQ calls 5
//     "InProgress", so that table is not this field's meaning); TicketStatus
//     absent; InvoiceStatus 1 / 3; CancellationCharges null;
//     PenaltyCharges = { ReissueCharge: "", CancellationCharge: "" } (strings);
//   Passenger[].Ticket.Status = "OK" (keys TicketId, TicketNumber, IssueDate,
//     ValidatingAirline, Remarks, ServiceFeeDisplayType, Status,
//     ConjunctionNumber, TicketType);
//   Segments[].Status = "HK", FlightStatus = "Confirmed", TripIndicator 1.
// No cancelled reply has been seen yet, so any value other than those is
// logged ("[TboFlightSync] unfamiliar TBO status", status fields only) for
// the first real case to be checked. GetBookingDetails carries no refunded
// amount (GetChangeRequestStatus does).
import SBTBooking from "../models/SBTBooking.js";
import SBTFlightRefund from "../models/SBTFlightRefund.js";
import ManualBooking from "../models/ManualBooking.js";
import SBTPayment from "../models/SBTPayment.js";
import { sbtLogger } from "../utils/logger.js";
import { getBookingDetails, getChangeRequestStatus } from "./tbo.flight.service.js";
import { supplierOnBookingFilter, supplierOnFor } from "./flightSuppliers/settings.js";
import {
  hoursBeforeDeparture, itineraryOf, plumtripsCancellationFee, serviceFeeOf, withStatusReply,
  SERVICE_FEE_LABEL, type TicketSettlement,
} from "./sbtFlightCancel.js";
import {
  alertOpsFor, invoiceLine, linkedManualBooking, manualPayoutLines, payRefund, refundsDecidedElsewhere,
} from "./sbtFlightRefundLedger.js";

type AnyObj = Record<string, any>;

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown): number | undefined => (v == null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));

export const ALREADY_CANCELLED_TEXT = "Already cancelled with the airline";
export const PARTLY_CANCELLED_TEXT =
  "Part of this booking is already cancelled with the airline, so the rest cannot be cancelled online. Plumtrips support will contact you.";
export const REFUND_PENDING_TEXT = "Refund pending airline confirmation";

/* ───────────────────────── reading TBO's reply ───────────────────────── */

/** TBO FlightFAQ "Meanings of Ticket Status": Cancelled = 12. */
export const TBO_STATUS_CANCELLED = 12;
/** Airline segment status codes for a cancelled / unable segment. */
const SEGMENT_CANCELLED_CODES = new Set(["XX", "HX", "UN", "NO"]);
const cancelledText = (v: unknown) => /cancel|void|refund/i.test(String(v ?? ""));

export interface TboTicketRead { ticketId?: number; paxIndex: number; label: string; cancelled: boolean; changeRequestId?: number }
export interface TboLegRead { key: string; label: string; cancelled: boolean; statuses: string[] }
export interface TboStatusRead {
  readable: boolean;
  error?: string;
  state: "NONE" | "PARTIAL" | "FULL";
  bookingStatus?: number;
  tickets: TboTicketRead[];
  legs: TboLegRead[];
  supplierCharge?: number;
}

const airportOf = (x: AnyObj | undefined) => String(x?.Airport?.AirportCode ?? x?.AirportCode ?? x?.Code ?? "").toUpperCase();

/** A GetBookingDetails reply → what TBO shows cancelled (pure). */
export function readTboStatus(reply: unknown): TboStatusRead {
  const empty = { state: "NONE" as const, tickets: [], legs: [] };
  const r = ((reply as AnyObj)?.Response ?? reply) as AnyObj;
  if (!r || typeof r !== "object" || Number(r.ResponseStatus) !== 1) {
    return { ...empty, readable: false, error: String(r?.Error?.ErrorMessage || "TBO did not return the booking") };
  }
  const fi = itineraryOf(reply as AnyObj);
  const pax = Array.isArray(fi?.Passenger) ? (fi.Passenger as AnyObj[]) : [];
  const segs = (Array.isArray(fi?.Segments) ? (fi.Segments as unknown[]).flat(2) : []).filter((x): x is AnyObj => !!x && typeof x === "object");
  const bookingStatus = num(fi?.Status) ?? num(fi?.TicketStatus);
  if (!pax.length && !segs.length && bookingStatus == null) {
    return { ...empty, readable: false, error: "TBO's reply has no itinerary" };
  }

  const tickets: TboTicketRead[] = [];
  pax.forEach((p, i) => {
    const t = (p?.Ticket ?? (Array.isArray(p?.Tickets) ? p.Tickets[0] : undefined)) as AnyObj | undefined;
    if (!t) return; // no ticket issued for this passenger: nothing to read
    const name = [p?.FirstName, p?.LastName].filter(Boolean).join(" ");
    tickets.push({
      ticketId: num(t.TicketId),
      paxIndex: i,
      label: `Passenger ${i + 1}${name ? ` (${name})` : ""}`,
      cancelled: cancelledText(t.Status) || Number(t.Status) === TBO_STATUS_CANCELLED,
      changeRequestId: num(t.ChangeRequestId ?? p?.ChangeRequestId),
    });
  });

  // Legs: segments grouped by TripIndicator (1 outbound, 2 return), else one
  // leg per segment. A leg with any cancelled segment cannot be flown.
  const groups = new Map<string, AnyObj[]>();
  segs.forEach((s, i) => {
    const k = num(s.TripIndicator) != null ? `trip${s.TripIndicator}` : `seg${i}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  });
  const legs: TboLegRead[] = [...groups.values()].map((g) => {
    const route = `${airportOf(g[0]?.Origin)}-${airportOf(g[g.length - 1]?.Destination)}`;
    const statuses = g.map((s) => String(s.Status ?? s.FlightStatus ?? "").trim());
    return {
      key: route, label: route, statuses,
      cancelled: g.some((s) => SEGMENT_CANCELLED_CODES.has(String(s.Status ?? "").trim().toUpperCase()) || cancelledText(s.FlightStatus)),
    };
  });

  const charge = num(fi?.PenaltyCharges?.CancellationCharge) ?? num(fi?.Penalty?.CancellationCharge);
  const full = bookingStatus === TBO_STATUS_CANCELLED
    || (tickets.length > 0 && tickets.every((t) => t.cancelled))
    || (legs.length > 0 && legs.every((l) => l.cancelled));
  const partial = !full && (tickets.some((t) => t.cancelled) || legs.some((l) => l.cancelled));
  return {
    readable: true, state: full ? "FULL" : partial ? "PARTIAL" : "NONE", bookingStatus, tickets, legs,
    ...(charge != null && charge >= 0 ? { supplierCharge: charge } : {}),
  };
}

export interface CancelUnit {
  unitKey: string; kind: "BOOKING" | "PASSENGER" | "SEGMENT"; label: string;
  ticketId?: number; paxIndex?: number; segment?: string; changeRequestIds: number[];
}

/** Status values seen on real ticketed replies (see the header). */
const KNOWN_BOOKING_STATUS = new Set([5, TBO_STATUS_CANCELLED]);
const KNOWN_TICKET_STATUS = new Set(["OK"]);
const KNOWN_SEGMENT_STATUS = new Set(["HK"]);

/** The reply's status fields when any is one we have not seen on a real reply — else null. Never names. */
export function unfamiliarStatus(reply: unknown): Record<string, unknown> | null {
  const r = ((reply as AnyObj)?.Response ?? reply) as AnyObj;
  if (Number(r?.ResponseStatus) !== 1) return null;
  const fi = itineraryOf(reply as AnyObj);
  const pax = Array.isArray(fi?.Passenger) ? (fi.Passenger as AnyObj[]) : [];
  const segs = (Array.isArray(fi?.Segments) ? (fi.Segments as unknown[]).flat(2) : []).filter((x): x is AnyObj => !!x && typeof x === "object");
  const tickets = pax.map((p) => String(p?.Ticket?.Status ?? ""));
  const segStatus = segs.map((s) => String(s?.Status ?? ""));
  const odd = (fi?.Status != null && !KNOWN_BOOKING_STATUS.has(Number(fi.Status)))
    || fi?.TicketStatus != null
    || tickets.some((t) => t && !KNOWN_TICKET_STATUS.has(t))
    || segStatus.some((t) => t && !KNOWN_SEGMENT_STATUS.has(t))
    || fi?.CancellationCharges != null;
  if (!odd) return null;
  return {
    Status: fi?.Status, TicketStatus: fi?.TicketStatus, InvoiceStatus: fi?.InvoiceStatus,
    tickets, segments: segs.map((s) => `${s?.Status ?? ""}/${s?.FlightStatus ?? ""}`),
    PenaltyCharges: fi?.PenaltyCharges, CancellationChargesType: fi?.CancellationCharges == null ? null : Array.isArray(fi.CancellationCharges) ? "array" : typeof fi.CancellationCharges,
  };
}

/** What gets a refund record: the whole booking, or each cancelled passenger / leg. */
export function cancelUnits(read: TboStatusRead): CancelUnit[] {
  if (read.state === "FULL") {
    return [{
      unitKey: "ALL", kind: "BOOKING", label: "Whole booking",
      changeRequestIds: read.tickets.map((t) => t.changeRequestId).filter((n): n is number => !!n && n > 0),
    }];
  }
  if (read.state !== "PARTIAL") return [];
  const units: CancelUnit[] = [];
  for (const t of read.tickets.filter((x) => x.cancelled)) {
    units.push({
      unitKey: t.ticketId ? `t:${t.ticketId}` : `p:${t.paxIndex}`, kind: "PASSENGER", label: t.label,
      ...(t.ticketId ? { ticketId: t.ticketId } : {}), paxIndex: t.paxIndex,
      changeRequestIds: t.changeRequestId ? [t.changeRequestId] : [],
    });
  }
  for (const l of read.legs.filter((x) => x.cancelled)) {
    units.push({ unitKey: `s:${l.key}`, kind: "SEGMENT", label: `Leg ${l.label}`, segment: l.key, changeRequestIds: [] });
  }
  return units;
}

/* ───────────────────────── recording what TBO shows ───────────────────────── */

export type DetectedVia = "SYNC" | "CANCEL_GUARD";

/**
 * Record what TBO shows cancelled on a booking Plumbox did not cancel: one
 * refund record per unit (AWAITING_SUPPLIER — nothing credited), the booking
 * marked cancelled (whole booking) or partly cancelled, the linked Manual
 * Booking noted, ops emailed once per newly found unit. Idempotent: a unit seen
 * again is left as it is.
 */
export async function applyTboRead(
  doc: AnyObj, read: TboStatusRead, via: DetectedVia, now: Date = new Date(),
): Promise<{ applied: boolean; newUnits: CancelUnit[]; skipped?: string }> {
  if (read.state === "NONE") return { applied: false, newUnits: [] };
  if (doc.cancellation && doc.cancellation.source !== "EXTERNAL") {
    // Cancelled through Plumbox: its own settlement (sbtFlightCancel) pays it.
    return { applied: false, newUnits: [], skipped: "PLUMBOX_CANCELLATION" };
  }
  const units = cancelUnits(read);
  const newUnits: CancelUnit[] = [];
  for (const u of units) {
    try {
      await SBTFlightRefund.create({
        bookingDocId: doc._id, unitKey: u.unitKey, kind: u.kind, source: "EXTERNAL", status: "AWAITING_SUPPLIER",
        detectedVia: via, detectedAt: now, label: u.label,
        ...(u.ticketId ? { ticketId: u.ticketId } : {}), ...(u.paxIndex != null ? { paxIndex: u.paxIndex } : {}),
        ...(u.segment ? { segment: u.segment } : {}),
        ...(u.changeRequestIds.length ? { changeRequestIds: u.changeRequestIds } : {}),
        ...(u.kind === "BOOKING" && read.supplierCharge != null ? { supplierCharge: read.supplierCharge } : {}),
      });
      newUnits.push(u);
    } catch (err: any) {
      if (err?.code !== 11000) throw err; // seen before: one record per unit
    }
  }

  if (read.state === "FULL") {
    // A query write: the TravelBooking mirror and the linked Manual Booking hear
    // about the CANCELLED status through the model's hooks (sbtManualLink).
    await SBTBooking.updateOne(
      { _id: doc._id, status: { $ne: "CANCELLED" }, cancellation: { $exists: false } },
      { $set: {
        status: "CANCELLED", cancelledAt: now,
        cancellation: {
          source: "EXTERNAL", refundStatus: "AWAITING_SUPPLIER", detectedAt: now, tickets: [],
          ...(read.supplierCharge != null ? { supplierCharge: read.supplierCharge } : {}),
          note: `Cancelled outside Plumbox (TBO / airline), found by ${via === "CANCEL_GUARD" ? "the Cancel check" : "the TBO status sync"}`,
        },
        "tboSync.done": true,
      } },
    );
  } else if (newUnits.length) {
    const fresh = (await SBTBooking.findById(doc._id).select("externalCancellation").lean()) as AnyObj | null;
    const had: AnyObj[] = fresh?.externalCancellation?.units ?? [];
    const merged = [...had];
    for (const u of newUnits) {
      if (!merged.some((m) => m.unitKey === u.unitKey) && u.kind !== "BOOKING") {
        merged.push({ unitKey: u.unitKey, kind: u.kind, label: u.label, refundStatus: "AWAITING_SUPPLIER" });
      }
    }
    await SBTBooking.updateOne({ _id: doc._id }, { $set: {
      externalCancellation: {
        state: "PARTIAL", detectedAt: fresh?.externalCancellation?.detectedAt ?? now, lastChangedAt: now, units: merged,
      },
    } });
    const mb = await linkedManualBooking(doc);
    if (mb) {
      const line = `${now.toISOString().slice(0, 10)} · Partly cancelled with the airline outside Plumbox: ${newUnits.map((u) => u.label).join(", ")}. Refund pending airline confirmation. Status and price not changed; Finance to review.`;
      await ManualBooking.updateOne({ _id: mb._id }, { $set: { notes: [String(mb.notes || "").trim(), line].filter(Boolean).join("\n") } });
    }
  }

  if (newUnits.length) {
    const mb = await linkedManualBooking(doc);
    const records = (await SBTFlightRefund.find({ bookingDocId: doc._id, unitKey: { $in: newUnits.map((u) => u.unitKey) } })
      .select("_id unitKey").lean()) as AnyObj[];
    const followsTbo = newUnits.some((u) => u.changeRequestIds.length > 0);
    await alertOpsFor(doc, read.state === "FULL"
      ? "Flight cancelled OUTSIDE Plumbox — refund on hold"
      : "Flight partly cancelled OUTSIDE Plumbox — refund on hold", [
      `What changed: ${read.state === "FULL" ? "the whole booking" : newUnits.map((u) => u.label).join(", ")} shows cancelled in TBO, not by a Plumbox cancellation (found by ${via === "CANCEL_GUARD" ? "the check before a Plumbox Cancel" : "the TBO status sync"}).`,
      `TBO status ${read.bookingStatus ?? "—"}${read.supplierCharge != null ? ` · TBO cancellation charge ₹${read.supplierCharge}` : ""}.`,
      `Refund: NOT credited. ${followsTbo
        ? "Plumbox follows TBO's change request and refunds once TBO completes it."
        : "When TBO refunds us, record TBO's refunded amount: POST /api/sbt/flights/admin/flight-refunds/<id>/confirm."} Paid by ${doc.paymentMode === "official" ? "business wallet" : "card / gateway"}.`,
      `Refund record(s): ${records.map((r) => `${r.unitKey} → ${String(r._id)}`).join(", ")}.`,
      invoiceLine(mb),
    ]);
    sbtLogger.warn("[TboFlightSync] cancelled outside Plumbox", {
      bookingId: doc._id, pnr: doc.pnr, state: read.state, units: newUnits.map((u) => u.unitKey), via,
    });
  }
  return { applied: true, newUnits };
}

/* ───────────────────────── TBO reads ───────────────────────── */

export type DetailsFn = (tboBookingId: string, timeoutMs: number) => Promise<unknown>;
const detailsFromTbo: DetailsFn = (id, timeoutMs) => getBookingDetails({ bookingId: id, timeoutMs });

function logUnfamiliar(doc: AnyObj, reply: unknown): unknown {
  const odd = unfamiliarStatus(reply);
  if (odd) sbtLogger.warn("[TboFlightSync] unfamiliar TBO status", { bookingDocId: String(doc?._id), tboBookingId: String(doc?.bookingId), ...odd });
  return reply;
}

function canAskTbo(doc: AnyObj): boolean {
  const id = Number(doc?.bookingId);
  return Number.isFinite(id) && id > 0 && doc?.ticketingStatus === "TICKETED" && doc?.provider !== "BONTON"
    && doc?.isDemo !== true && doc?.isTest !== true && doc?.testSimulated !== true;
}

export type GuardResult =
  | { proceed: true; checked: boolean; note?: string }
  | { proceed: false; state: "FULL" | "PARTIAL"; message: string };

/**
 * Before a Plumbox Cancel sends TBO a change request: is it cancelled there
 * already? Unreadable / TBO error → the Cancel goes ahead (TBO refuses a
 * change request on a cancelled ticket, and nothing is credited without TBO's
 * settled refund); logged.
 */
export async function tboCancelGuard(doc: AnyObj, opts: { details?: DetailsFn; now?: Date } = {}): Promise<GuardResult> {
  if (doc?.externalCancellation?.state === "PARTIAL") {
    return { proceed: false, state: "PARTIAL", message: PARTLY_CANCELLED_TEXT };
  }
  if (!canAskTbo(doc)) return { proceed: true, checked: false, note: "not a TBO-ticketed booking" };
  const details = opts.details ?? detailsFromTbo;
  let read: TboStatusRead;
  try {
    read = readTboStatus(logUnfamiliar(doc, await details(String(doc.bookingId), Number(process.env.SBT_TBO_GUARD_TIMEOUT_MS || 10000))));
  } catch (err: any) {
    sbtLogger.warn("[CancelFlight] TBO status check failed — cancelling as usual", { bookingId: doc._id, error: err?.message });
    return { proceed: true, checked: false, note: err?.message };
  }
  if (!read.readable) {
    sbtLogger.warn("[CancelFlight] TBO status unreadable — cancelling as usual", { bookingId: doc._id, error: read.error });
    return { proceed: true, checked: false, note: read.error };
  }
  if (read.state === "NONE") return { proceed: true, checked: true };
  await applyTboRead(doc, read, "CANCEL_GUARD", opts.now ?? new Date());
  return read.state === "FULL"
    ? { proceed: false, state: "FULL", message: ALREADY_CANCELLED_TEXT }
    : { proceed: false, state: "PARTIAL", message: PARTLY_CANCELLED_TEXT };
}

/* ───────────────────────── schedule ───────────────────────── */

const H = 3_600_000;
export const SYNC_NEAR_MS = 4 * H; // flights in the next 30 days
export const SYNC_FAR_MS = 24 * H; // later flights
export const AFTER_DEPARTURE_MS = 2 * H; // the one check just after departure
export const NEAR_WINDOW_H = 30 * 24;
export const LOOKBACK_DAYS = 3; // departed longer ago: not synced

/** Hours to departure: the airport-zone reading, else the stored time as IST. */
function hoursToDeparture(doc: AnyObj, now: Date): number | null {
  const h = hoursBeforeDeparture(doc?.departureTime, doc?.origin, now);
  if (h != null) return h;
  const s = String(doc?.departureTime ?? "");
  const t = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s}+05:30`);
  return Number.isFinite(t) ? (t - now.getTime()) / H : null;
}

/** When to look again after a successful check (done = that was the post-departure check). */
export function nextSync(hours: number | null, now: Date): { nextCheckAt?: Date; done: boolean } {
  if (hours == null) return { nextCheckAt: new Date(now.getTime() + SYNC_FAR_MS), done: false };
  if (hours <= 0) return { done: true };
  if (hours > NEAR_WINDOW_H) return { nextCheckAt: new Date(now.getTime() + SYNC_FAR_MS), done: false };
  const afterDeparture = now.getTime() + hours * H + AFTER_DEPARTURE_MS;
  return { nextCheckAt: new Date(Math.min(now.getTime() + SYNC_NEAR_MS, afterDeparture)), done: false };
}

/** Back-off after a TBO error: 30 min, 1 h, 2 h … at most a day. */
export function backoffMs(errorCount: number): number {
  return Math.min(30 * 60_000 * 2 ** Math.max(0, errorCount - 1), 24 * H);
}

/** One booking: read TBO, record what it shows, schedule the next look. */
export async function syncFlightBooking(
  doc: AnyObj, opts: { details?: DetailsFn; now?: Date } = {},
): Promise<"NONE" | "PARTIAL" | "FULL" | "ERROR" | "SKIPPED"> {
  const now = opts.now ?? new Date();
  if (!canAskTbo(doc) || doc.cancellation) return "SKIPPED";
  const details = opts.details ?? detailsFromTbo;
  let read: TboStatusRead;
  try {
    read = readTboStatus(logUnfamiliar(doc, await details(String(doc.bookingId), Number(process.env.SBT_TBO_SYNC_TIMEOUT_MS || 20000))));
  } catch (err: any) {
    read = { readable: false, error: String(err?.message || err), state: "NONE", tickets: [], legs: [] };
  }
  if (!read.readable) {
    const errorCount = (Number(doc.tboSync?.errorCount) || 0) + 1;
    await SBTBooking.updateOne({ _id: doc._id }, { $set: {
      "tboSync.lastCheckedAt": now, "tboSync.errorCount": errorCount, "tboSync.lastError": String(read.error || "").slice(0, 300),
      "tboSync.lastState": "UNREADABLE", "tboSync.nextCheckAt": new Date(now.getTime() + backoffMs(errorCount)),
    } });
    sbtLogger.warn("[TboFlightSync] GetBookingDetails failed — backing off", { bookingId: doc._id, errorCount, error: read.error });
    return "ERROR";
  }
  await applyTboRead(doc, read, "SYNC", now);
  const next = read.state === "FULL" ? { done: true } : nextSync(hoursToDeparture(doc, now), now);
  await SBTBooking.updateOne({ _id: doc._id }, { $set: {
    "tboSync.lastCheckedAt": now, "tboSync.errorCount": 0, "tboSync.lastState": read.state,
    "tboSync.done": next.done, ...(next.nextCheckAt ? { "tboSync.nextCheckAt": next.nextCheckAt } : {}),
  }, $unset: { "tboSync.lastError": 1 } });
  return read.state;
}

/** IST wall clock, as SBT stores departure times ("YYYY-MM-DDTHH:mm:ss"). */
const istIso = (d: Date) => new Date(d.getTime() + 5.5 * H).toISOString().slice(0, 19);

/**
 * The sync run: ticketed TBO bookings not cancelled through Plumbox, due for a
 * look, departing no longer than LOOKBACK_DAYS ago. One call at a time with a
 * gap; stops after a run of TBO errors (TBO is down — try next run).
 */
export async function runTboStatusSync(opts: {
  now?: Date; limit?: number; gapMs?: number; details?: DetailsFn; maxConsecutiveErrors?: number;
} = {}): Promise<Record<string, number>> {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? Number(process.env.SBT_TBO_SYNC_BATCH || 25);
  const gapMs = opts.gapMs ?? Number(process.env.SBT_TBO_SYNC_GAP_MS || 1500);
  const maxErr = opts.maxConsecutiveErrors ?? 3;
  const docs = (await SBTBooking.find({
    status: "CONFIRMED", ticketingStatus: "TICKETED",
    bookingId: { $nin: [null, "", "0"] },
    isDemo: { $ne: true }, isTest: { $ne: true }, testSimulated: { $ne: true },
    // TBO bookings only: a Bonton booking syncs through Bonton's retrieve
    // (services/bonton/bontonSync.ts) — its ids mean nothing to TBO.
    provider: { $ne: "BONTON" },
    // Only workspaces that have TBO on (services/flightSuppliers/).
    ...(await supplierOnBookingFilter("TBO")),
    cancellation: { $exists: false },
    "tboSync.done": { $ne: true },
    departureTime: { $gte: istIso(new Date(now.getTime() - LOOKBACK_DAYS * 24 * H)) },
    $or: [{ "tboSync.nextCheckAt": { $lte: now } }, { "tboSync.nextCheckAt": { $exists: false } }],
  }).sort({ "tboSync.nextCheckAt": 1 }).limit(limit).lean()) as AnyObj[];
  const tally: Record<string, number> = {};
  let errorsInARow = 0;
  for (let i = 0; i < docs.length; i++) {
    if (i > 0 && gapMs > 0) await new Promise((r) => setTimeout(r, gapMs));
    const s = await syncFlightBooking(docs[i], { details: opts.details, now });
    tally[s] = (tally[s] || 0) + 1;
    errorsInARow = s === "ERROR" ? errorsInARow + 1 : 0;
    if (errorsInARow >= maxErr) {
      sbtLogger.warn("[TboFlightSync] TBO keeps failing — stopping this run", { errorsInARow });
      tally.STOPPED = 1;
      break;
    }
  }
  return tally;
}

/* ───────────────────────── refund once TBO's refund is confirmed ───────────────────────── */

/** A passenger's share of the fare: their TBO fare (base + tax) over everyone's, else equal. */
export function passengerShare(doc: AnyObj, paxIndex: number | undefined): number {
  const pax = Array.isArray(doc?.passengers) ? (doc.passengers as AnyObj[]) : [];
  if (!pax.length) return 1;
  const fares = pax.map((p) => (Number(p?.fare?.BaseFare) || 0) + (Number(p?.fare?.Tax) || 0));
  const total = fares.reduce((s, f) => s + f, 0);
  if (paxIndex != null && paxIndex >= 0 && paxIndex < pax.length && fares.every((f) => f > 0) && total > 0) {
    return fares[paxIndex] / total;
  }
  return 1 / pax.length;
}

export interface ConfirmFigures { supplierRefunded: number; supplierCharge?: number; creditNoteNo?: string; opsNote?: string }

export interface RefundCalc {
  paid: number; serviceFee: number; plumtripsFee: number;
  unitCap: number; otherRefunds: number; cap: number;
  supplierRefunded: number; refundDue: number;
  payoutMode: "WALLET" | "MANUAL";
}

/** Business-wallet bookings are credited; anything else is paid by hand (as creditCancelledBooking decides). */
export async function expectedPayoutMode(doc: AnyObj): Promise<"WALLET" | "MANUAL"> {
  const row = (await SBTPayment.findOne({
    product: "FLIGHT",
    $or: [{ bookingDocIds: String(doc._id) }, ...(doc.bookingId ? [{ tboBookingId: String(doc.bookingId) }] : [])],
  }).sort({ createdAt: -1 }).select("mode").lean()) as AnyObj | null;
  return row?.mode === "OFFICIAL" ? "WALLET" : "MANUAL";
}

/**
 * The customer's refund for one cancelled unit, given what TBO refunded us:
 * TBO's refund less any Plumtrips fee, never more than this unit's part of
 * paid − service fee, nor what is left after the booking's other refunds.
 * The Ops screen's preview and the confirmation both use this.
 */
export async function externalRefundCalc(rec: AnyObj, doc: AnyObj, supplierRefunded: number): Promise<RefundCalc> {
  const paid = Number(doc.totalFare) || 0;
  const serviceFee = serviceFeeOf(doc);
  const fee = plumtripsCancellationFee(doc);
  const base = Math.max(0, paid - serviceFee - fee);
  const unitCap = round2(rec.kind === "PASSENGER" ? base * passengerShare(doc, rec.paxIndex) : base);
  const otherRefunds = await refundsDecidedElsewhere(doc._id, rec.unitKey);
  const cap = round2(Math.max(0, Math.min(unitCap, base - otherRefunds)));
  const refundDue = round2(Math.max(0, Math.min(supplierRefunded - fee, cap)));
  return {
    paid, serviceFee, plumtripsFee: fee, unitCap, otherRefunds, cap,
    supplierRefunded: round2(supplierRefunded), refundDue, payoutMode: await expectedPayoutMode(doc),
  };
}

/**
 * TBO's refund to us for one cancelled unit is confirmed: work out the
 * customer's refund (TBO's refund on cost basis, less any Plumtrips fee, never
 * more than this unit's part of paid − service fee nor what is left after the
 * booking's other refunds) and give it back once. The record is claimed first
 * (AWAITING_SUPPLIER → NEEDS_OPS while paying), so two confirmations cannot
 * both pay; a crash mid-way leaves it with ops, never paid twice.
 */
export async function confirmExternalRefund(
  refundId: unknown, figures: ConfirmFigures, by: "TBO_STATUS" | "OPS", actorUserId?: string, actor?: { name?: string },
): Promise<{ ok: boolean; status?: string; refundDue?: number; credited?: number; reason?: string }> {
  const supplierRefunded = Number(figures.supplierRefunded);
  if (!Number.isFinite(supplierRefunded) || supplierRefunded < 0) return { ok: false, reason: "supplierRefunded must be a number ≥ 0" };
  const rec = (await SBTFlightRefund.findOneAndUpdate(
    { _id: refundId, source: "EXTERNAL", status: "AWAITING_SUPPLIER" },
    { $set: { status: "NEEDS_OPS", note: "paying out" } },
    { new: true },
  ).lean()) as AnyObj | null;
  if (!rec) return { ok: false, reason: "not awaiting a refund confirmation (already settled, or not an outside cancellation)" };
  const doc = (await SBTBooking.findById(rec.bookingDocId).lean()) as AnyObj | null;
  if (!doc) {
    await SBTFlightRefund.updateOne({ _id: rec._id }, { $set: { note: "booking not found" } });
    return { ok: false, reason: "booking not found" };
  }

  const calc = await externalRefundCalc(rec, doc, supplierRefunded);
  const { paid, serviceFee, plumtripsFee: fee, refundDue } = calc;
  const prior = calc.otherRefunds;
  const now = new Date();
  const figs = {
    supplierRefunded: round2(supplierRefunded), refundDue, confirmedBy: by, confirmedAt: now,
    ...(actorUserId ? { confirmedByUserId: actorUserId } : {}),
    ...(actor?.name ? { confirmedByName: actor.name } : {}),
    ...(figures.opsNote ? { opsNote: String(figures.opsNote).slice(0, 500) } : {}),
    ...(figures.supplierCharge != null && Number.isFinite(Number(figures.supplierCharge)) ? { supplierCharge: round2(Number(figures.supplierCharge)) } : {}),
    ...(figures.creditNoteNo ? { creditNoteNo: String(figures.creditNoteNo) } : {}),
  };
  await SBTFlightRefund.updateOne({ _id: rec._id }, { $set: figs });

  let payoutMode: "WALLET" | "MANUAL" = "MANUAL";
  let credited = 0;
  try {
    ({ payoutMode, credited } = await payRefund(doc, rec.unitKey, refundDue, actorUserId));
  } catch (err: any) {
    sbtLogger.error("[TboFlightSync] wallet credit failed — needs ops", { bookingId: doc._id, unitKey: rec.unitKey, refundDue, error: err?.message });
    await SBTFlightRefund.updateOne({ _id: rec._id }, { $set: { note: "wallet credit failed" } });
    await alertOpsFor(doc, "Outside cancellation — wallet credit FAILED", [`${rec.label || rec.unitKey}: refund due ₹${refundDue}. Credit it by hand.`]);
    return { ok: false, status: "NEEDS_OPS", refundDue, reason: "wallet credit failed" };
  }
  const status = refundDue > 0 ? (payoutMode === "WALLET" ? "CREDITED" : "MANUAL_DUE") : "NO_REFUND";
  await SBTFlightRefund.updateOne({ _id: rec._id }, { $set: { status, credited, payoutMode }, $unset: { note: 1 } });

  // What the customer sees.
  if (rec.unitKey === "ALL" && doc.cancellation?.source === "EXTERNAL") {
    await SBTBooking.updateOne({ _id: doc._id }, { $set: {
      "cancellation.refundStatus": "SETTLED", "cancellation.settledAt": now,
      "cancellation.supplierRefunded": round2(supplierRefunded),
      ...(figs.supplierCharge != null ? { "cancellation.supplierCharge": figs.supplierCharge } : {}),
      "cancellation.plumtripsFee": fee, "cancellation.serviceFee": serviceFee, "cancellation.farePaid": paid,
      "cancellation.airlineCharge": round2(Math.max(0, paid - serviceFee - fee - prior - refundDue)),
      "cancellation.refundDue": refundDue, "cancellation.credited": credited, "cancellation.payoutMode": payoutMode,
      cancellationCharge: round2(paid - refundDue), refundedAmount: refundDue,
    } });
  } else if (rec.unitKey !== "ALL") {
    await SBTBooking.updateOne(
      { _id: doc._id },
      { $set: { "externalCancellation.units.$[u].refundStatus": status, "externalCancellation.units.$[u].refundDue": refundDue } },
      { arrayFilters: [{ "u.unitKey": rec.unitKey }] },
    );
  }

  if (status === "MANUAL_DUE") {
    await alertOpsFor(doc, `Outside cancellation — refund ₹${refundDue} to pay by hand`,
      manualPayoutLines({ refundDue, supplierRefunded, serviceFee, label: rec.label }));
  }
  sbtLogger.info("[TboFlightSync] outside cancellation refunded", {
    bookingId: doc._id, unitKey: rec.unitKey, by, supplierRefunded, refundDue, credited, payoutMode,
  });
  return { ok: true, status, refundDue, credited };
}

const CR_COMPLETED = 4;
const CR_REJECTED = 5;

/**
 * Outside cancellations whose TBO change request we know (TBO's reply named
 * it): ask GetChangeRequestStatus (read-only); once every request is completed
 * with a RefundedAmount, refund from TBO's figure. Run by the 15-minute
 * cancellation sweep.
 */
export async function followExternalRefunds(
  opts: { limit?: number; statusFn?: (changeRequestId: number) => Promise<AnyObj> } = {},
): Promise<Record<string, number>> {
  const statusFn = opts.statusFn ?? ((id: number) => getChangeRequestStatus({ ChangeRequestId: id }));
  const recs = (await SBTFlightRefund.find({
    source: "EXTERNAL", status: "AWAITING_SUPPLIER", "changeRequestIds.0": { $exists: true },
  }).sort({ updatedAt: 1 }).limit(opts.limit ?? 25).lean()) as AnyObj[];
  const tally: Record<string, number> = {};
  for (const rec of recs) {
    // TBO off for the booking's workspace: not asked; to the back of the queue.
    const owner = (await SBTBooking.findById(rec.bookingDocId).select("workspaceId").lean()) as AnyObj | null;
    if (!(await supplierOnFor("TBO", owner?.workspaceId))) {
      await SBTFlightRefund.updateOne({ _id: rec._id }, { $set: { updatedAt: new Date() } });
      tally.SUPPLIER_OFF = (tally.SUPPLIER_OFF || 0) + 1;
      continue;
    }
    const answers: TicketSettlement[] = [];
    for (const id of rec.changeRequestIds as number[]) {
      try {
        answers.push(withStatusReply({ changeRequestId: id }, await statusFn(id)));
      } catch (err: any) {
        sbtLogger.warn("[TboFlightSync] GetChangeRequestStatus failed", { refundId: rec._id, changeRequestId: id, error: err?.message });
        answers.push({ changeRequestId: id });
      }
    }
    if (answers.some((a) => a.changeRequestStatus === CR_REJECTED)) {
      const moved = await SBTFlightRefund.updateOne({ _id: rec._id, status: "AWAITING_SUPPLIER" }, { $set: { status: "NEEDS_OPS", note: "TBO rejected the change request" } });
      if (moved.modifiedCount) {
        const doc = (await SBTBooking.findById(rec.bookingDocId).lean()) as AnyObj | null;
        if (doc) await alertOpsFor(doc, "Outside cancellation — TBO change request REJECTED", [`${rec.label || rec.unitKey}: nothing refunded. Check with TBO.`]);
      }
      tally.REJECTED = (tally.REJECTED || 0) + 1;
      continue;
    }
    if (answers.length && answers.every((a) => a.changeRequestStatus === CR_COMPLETED && a.refundedAmount != null)) {
      const r = await confirmExternalRefund(rec._id, {
        supplierRefunded: answers.reduce((s, a) => s + (Number(a.refundedAmount) || 0), 0),
        supplierCharge: answers.reduce((s, a) => s + (Number(a.cancellationCharge) || 0), 0),
        creditNoteNo: answers.map((a) => a.creditNoteNo).filter(Boolean).join(", ") || undefined,
      }, "TBO_STATUS");
      tally[r.status || "FAILED"] = (tally[r.status || "FAILED"] || 0) + 1;
      continue;
    }
    await SBTFlightRefund.updateOne({ _id: rec._id }, { $set: { updatedAt: new Date() } });
    tally.PENDING = (tally.PENDING || 0) + 1;
  }
  return tally;
}

export { SERVICE_FEE_LABEL };
