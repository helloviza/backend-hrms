// apps/backend/src/services/sbtRefundExpected.ts
//
// Admin → Booking Refunds: what TBO is EXPECTED to refund us for a cancelled
// booking / room / passenger, on our cost basis. The Ops screen pre-fills the
// "amount TBO refunded us" field with it, labelled "expected — check against
// TBO credit note"; Ops change it to what TBO actually refunded. It is never
// used to pay anyone by itself (the customer is refunded from the amount Ops
// confirm — services/sbtHotelTboSync.ts, services/sbtFlightTboSync.ts).
//
//   Hotels: the booking's TBO cancellation tier at the cancel time
//     (services/sbtHotelRefund.ts hotelCancelNow, tier dates read as IST),
//     applied to our net cost (netAmount). Non-refundable → 0. No tier covering
//     that time, or no net → no figure. A room: its equal share.
//   Flights: only where the stored fare rule gives a figure
//     (services/sbtFlightCancel.ts flightCancelPreview, fare-rule band at the
//     cancel time + GST) — never a live TBO call from here. A passenger: their
//     share of the fare. A leg, or no figure in the rule → no figure.
import { flightCancelPreview, plumtripsCancellationFee, serviceFeeOf } from "./sbtFlightCancel.js";
import { hotelCancelNow } from "./sbtHotelRefund.js";

type AnyObj = Record<string, any>;

const round2 = (n: number) => Math.round(n * 100) / 100;

export const EXPECTED_LABEL = "expected — check against TBO credit note";

export interface ExpectedRefund {
  /** TBO's expected refund to us (cost basis), or null when there is no figure. */
  amount: number | null;
  /** How it was worked out, for Ops. */
  basis: string;
}

/** When it was cancelled: the booking's cancel time, else when the refund record found it. */
function cancelTime(rec: AnyObj, doc: AnyObj): Date {
  const t = doc?.cancelledAt ?? doc?.cancellation?.detectedAt ?? rec?.detectedAt;
  const d = t ? new Date(t) : new Date();
  return Number.isFinite(d.getTime()) ? d : new Date();
}

/** Hotels: the TBO tier at the cancel time, on our net cost. */
export function hotelExpectedRefund(rec: AnyObj, doc: AnyObj): ExpectedRefund {
  const net = Number(doc?.netAmount);
  if (!(Number.isFinite(net) && net > 0)) return { amount: null, basis: "No net cost on the booking." };
  const at = cancelTime(rec, doc);
  const t = hotelCancelNow({ ...doc, totalFare: net }, at);
  if (t.refundAmount == null) return { amount: null, basis: "No TBO cancellation tier covers the cancel time." };
  const share = rec?.kind === "ROOM" ? 1 / Math.max(1, Number(doc?.rooms) || 1) : 1;
  return {
    amount: round2(t.refundAmount * share),
    basis: `TBO tier at cancel time: ${t.policyApplied}, on net ₹${round2(net)}${share < 1 ? `, room share 1/${Math.round(1 / share)}` : ""}.`,
  };
}

/** A passenger's share of the fare (as services/sbtFlightTboSync.ts passengerShare). */
function passengerShare(doc: AnyObj, paxIndex: number | undefined): number {
  const pax = Array.isArray(doc?.passengers) ? (doc.passengers as AnyObj[]) : [];
  if (!pax.length) return 1;
  const fares = pax.map((p) => (Number(p?.fare?.BaseFare) || 0) + (Number(p?.fare?.Tax) || 0));
  const total = fares.reduce((s, f) => s + f, 0);
  if (paxIndex != null && paxIndex >= 0 && paxIndex < pax.length && fares.every((f) => f > 0) && total > 0) return fares[paxIndex] / total;
  return 1 / pax.length;
}

/** Flights: the stored fare rule's figure at the cancel time, when it gives one. */
export async function flightExpectedRefund(rec: AnyObj, doc: AnyObj): Promise<ExpectedRefund> {
  if (rec?.kind === "SEGMENT") return { amount: null, basis: "One leg: the fare rule gives no per-leg figure." };
  const at = cancelTime(rec, doc);
  // liveCharges / bookingDetails null: stored fare rules only, no TBO call.
  const p = await flightCancelPreview(doc, { now: at, liveCharges: null, bookingDetails: null });
  if (p.chargeSource !== "FARE_RULES" || p.refundAmount == null) {
    return { amount: null, basis: "The stored fare rule gives no figure for the cancel time." };
  }
  // The preview's refund is paid − service fee − Plumtrips fee − airline charge;
  // TBO refunds us that plus the Plumtrips fee (cost basis).
  const share = rec?.kind === "PASSENGER" ? passengerShare(doc, rec.paxIndex) : 1;
  const whole = p.refundAmount + plumtripsCancellationFee(doc);
  return {
    amount: round2(Math.max(0, whole) * share),
    basis: `Fare rule at cancel time: airline charge ₹${p.cancellationCharge} incl. GST, on net ₹${round2((Number(doc?.totalFare) || 0) - serviceFeeOf(doc))}${share < 1 ? `, passenger share ${Math.round(share * 100)}%` : ""}.`,
  };
}
