/* ── SBT hotel refund status — three states, from TBO only ─────────────────────
   true  — TBO said the rate is refundable (IsRefundable true, or its cancellation
           tiers allow cancelling for less than the full price);
   false — TBO said it is non-refundable (IsRefundable false, or every tier
           charges 100%);
   null  — TBO said neither. Never shown as refundable or as non-refundable.

   New bookings: /book stamps the value read from the PreBook room (via the
   server quote) and marks it refundableFromTbo. Older bookings stored the
   browser's guess (unknown was saved as refundable), so for them the value is
   worked out from the TBO data they already hold — no data change.
   ────────────────────────────────────────────────────────────────────────── */

import { cancelPoliciesRefundable, type CancelPolicy } from "@plumtrips/shared/voucher-templates/cancellationPolicy";

type AnyObj = Record<string, any>;

/** TBO's policy tiers as our CancelPolicy shape: GetBookingDetail names the charge "Charge". */
function asCancelPolicies(list: unknown): CancelPolicy[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p): p is AnyObj => !!p && typeof p === "object")
    .map((p) => ({
      ...p,
      CancellationCharge: p.CancellationCharge ?? p.Charge,
    })) as CancelPolicy[];
}

/** One TBO room (PreBook Rooms[] / GetBookingDetail HotelRoomsDetails[] or Rooms[]): its own word first, then its tiers. */
export function tboRoomRefundable(room: AnyObj | null | undefined): boolean | null {
  if (!room || typeof room !== "object") return null;
  if (typeof room.IsRefundable === "boolean") return room.IsRefundable;
  return cancelPoliciesRefundable(asCancelPolicies(room.CancelPolicies ?? room.CancellationPolicies));
}

function detailRooms(detail: unknown): AnyObj[] {
  if (!detail || typeof detail !== "object") return [];
  const d = detail as AnyObj;
  const rooms = Array.isArray(d.HotelRoomsDetails) ? d.HotelRoomsDetails : Array.isArray(d.Rooms) ? d.Rooms : [];
  return rooms.filter((r: unknown) => !!r && typeof r === "object");
}

/** Several rooms: all must agree; any disagreement or gap is unknown. */
function agree(values: Array<boolean | null>): boolean | null {
  if (values.length === 0 || values.some((v) => v === null)) return null;
  return values.every((v) => v === values[0]) ? values[0] : null;
}

/**
 * The refund status of a saved SBT hotel booking.
 *  1. Saved since this fix (refundableFromTbo): the stored value, null stays null.
 *  2. Older: TBO's GetBookingDetail rooms, then the TBO cancellation tiers stamped
 *     on the booking from the PreBook quote. The stored isRefundable of an older
 *     booking is not used — it was the browser's guess.
 */
export function hotelBookingRefundable(doc: AnyObj | null | undefined): boolean | null {
  if (!doc) return null;
  if (doc.refundableFromTbo === true) {
    return typeof doc.isRefundable === "boolean" ? doc.isRefundable : null;
  }
  const rooms = detailRooms(doc.bookingDetailRaw);
  if (rooms.length > 0) {
    const fromDetail = agree(rooms.map(tboRoomRefundable));
    if (fromDetail !== null) return fromDetail;
  }
  return cancelPoliciesRefundable(asCancelPolicies(doc.cancelPolicies));
}

/* ── What cancelling NOW costs — the cancel preview and the date-change dialog ── */

/** A TBO tier date ("DD-MM-YYYY[ HH:mm:ss]") is India time; read it as such whatever the server's zone. */
export function tboIstDate(input: unknown): Date | null {
  if (typeof input !== "string" || !input.trim()) return null;
  const m = input.trim().match(/^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const [, dd, mm, yyyy, hh = "00", mi = "00", ss = "00"] = m;
    const t = Date.UTC(+yyyy, +mm - 1, +dd, +hh, +mi, +ss) - 330 * 60 * 1000;
    return Number.isFinite(t) ? new Date(t) : null;
  }
  const d = new Date(input);
  return isNaN(d.getTime()) ? null : d;
}

function istLabel(d: Date, withTime: boolean): string {
  return d.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit", hour12: false } : {}),
  });
}

const isPercent = (t: unknown) => t === "Percentage" || t === "Percent" || t === 2 || t === "2";

export const HOTEL_CANCEL_UNKNOWN_TEXT = "Cancellation as per hotel policy; exact refund confirmed after cancellation";

export interface HotelCancelNow {
  /** free: a TBO free tier covers now · charge: a TBO tier charges now ·
   *  non-refundable: TBO said so · unknown: no TBO tier covers now. */
  status: "free" | "charge" | "non-refundable" | "unknown";
  isFreeCancel: boolean;
  /** null when unknown — never a guessed figure. */
  cancellationCharge: number | null;
  refundAmount: number | null;
  /** null for a fixed-amount tier or when unknown. */
  chargePercent: number | null;
  /** End of the free window (ISO), when TBO's next tier dates it. */
  freeUntil: string | null;
  policyApplied: string;
  totalFare: number;
}

/**
 * The cancellation terms that apply at `now`, from the booking's TBO tiers and
 * its refund status (hotelBookingRefundable — the same rule as the voucher).
 * "Free" only when a free tier's window covers now.
 */
export function hotelCancelNow(doc: AnyObj, now: Date = new Date()): HotelCancelNow {
  const totalFare = Number(doc?.totalFare) || 0;
  const unknown: HotelCancelNow = {
    status: "unknown", isFreeCancel: false, cancellationCharge: null, refundAmount: null,
    chargePercent: null, freeUntil: null, policyApplied: HOTEL_CANCEL_UNKNOWN_TEXT, totalFare,
  };
  if (hotelBookingRefundable(doc) === false) {
    return {
      status: "non-refundable", isFreeCancel: false, cancellationCharge: totalFare, refundAmount: 0,
      chargePercent: 100, freeUntil: null, policyApplied: "Non-refundable — no refund on cancellation", totalFare,
    };
  }
  const tiers = asCancelPolicies(doc?.cancelPolicies)
    .map((p) => ({ p, from: tboIstDate(p.FromDate), charge: Number(p.CancellationCharge) }))
    .filter((t): t is { p: CancelPolicy; from: Date; charge: number } =>
      t.from !== null && hasCharge(t.p) && Number.isFinite(t.charge))
    .sort((a, b) => a.from.getTime() - b.from.getTime());
  let idx = -1;
  for (let i = 0; i < tiers.length; i++) if (tiers[i].from.getTime() <= now.getTime()) idx = i;
  if (idx < 0) return unknown;
  const cur = tiers[idx];
  const next = tiers[idx + 1];

  if (cur.charge === 0) {
    const until = next ? new Date(next.from.getTime() - 1000) : null;
    return {
      status: "free", isFreeCancel: true, cancellationCharge: 0, refundAmount: totalFare, chargePercent: 0,
      freeUntil: until ? until.toISOString() : null,
      policyApplied: until ? `Free cancellation until ${istLabel(until, true)} — no charges apply` : "Free cancellation — no charges apply",
      totalFare,
    };
  }
  if (isPercent(cur.p.ChargeType)) {
    const pct = Math.min(100, cur.charge);
    const charge = Math.round((pct / 100) * totalFare);
    return {
      status: "charge", isFreeCancel: false, cancellationCharge: charge, refundAmount: Math.max(0, totalFare - charge),
      chargePercent: pct, freeUntil: null,
      policyApplied: `${pct}% cancellation charge applies from ${istLabel(cur.from, false)}`, totalFare,
    };
  }
  const charge = Math.min(totalFare, cur.charge);
  return {
    status: "charge", isFreeCancel: false, cancellationCharge: charge, refundAmount: Math.max(0, totalFare - charge),
    chargePercent: null, freeUntil: null,
    policyApplied: `Fixed charge of ₹${cur.charge.toLocaleString("en-IN")} applies from ${istLabel(cur.from, false)}`, totalFare,
  };
}

function hasCharge(p: CancelPolicy): boolean {
  return p.CancellationCharge !== undefined && p.CancellationCharge !== null && p.CancellationCharge !== "";
}
