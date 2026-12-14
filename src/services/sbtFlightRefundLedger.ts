// apps/backend/src/services/sbtFlightRefundLedger.ts
//
// Shared by both ways an SBT flight cancellation is refunded — our own Cancel
// (services/sbtFlightCancel.ts) and a cancellation made outside Plumbox that the
// TBO status sync finds (services/sbtFlightTboSync.ts). The ops email, the
// payout and the linked Manual Booking lookup also serve hotels
// (services/sbtHotelTboSync.ts, product "HOTEL"):
//   • the ops email;
//   • how much of the booking is still refundable once other passengers / legs
//     have had their refund decided (never more than paid − service fee in all);
//   • giving a refund back exactly once (business-wallet credit, one ledger key
//     per booking / passenger / leg — models/SBTFlightRefund.ts holds the record).
// Imports nothing from either service, so neither depends on the other.
import SBTPayment from "../models/SBTPayment.js";
import SBTFlightRefund from "../models/SBTFlightRefund.js";
import ManualBooking from "../models/ManualBooking.js";
import { sbtLogger } from "../utils/logger.js";
import { creditCancelledBooking } from "./sbtPaymentGate.js";

type AnyObj = Record<string, any>;

const round2 = (n: number) => Math.round(n * 100) / 100;

type Product = "FLIGHT" | "HOTEL";

/** The Manual Booking linked to an SBT booking (flight or hotel), or null. */
export async function linkedManualBooking(doc: AnyObj): Promise<AnyObj | null> {
  try {
    return (doc.manualBookingId
      ? await ManualBooking.findOne({ _id: doc.manualBookingId }).lean()
      : await ManualBooking.findOne({ "sbtLink.bookingId": doc._id }).lean()) as AnyObj | null;
  } catch {
    return null;
  }
}

/** The invoice / credit-note hint for an ops email. */
export function invoiceLine(mb: AnyObj | null): string {
  if (!mb) return "Invoice: no linked Manual Booking.";
  return mb.status === "INVOICED"
    ? `Invoice: Manual Booking ${mb.bookingRef} is INVOICED — a credit note may be needed.`
    : `Invoice: Manual Booking ${mb.bookingRef} is ${mb.status} (not invoiced yet).`;
}

/** Ops email (services/sbtFulfil.ts alertOps), from the booking's payment row when there is one. */
export async function alertOpsFor(doc: AnyObj, subject: string, lines: string[], product: Product = "FLIGHT"): Promise<void> {
  try {
    const row = (await SBTPayment.findOne({
      product,
      $or: [{ bookingDocIds: String(doc._id) }, ...(doc.bookingId ? [{ tboBookingId: String(doc.bookingId) }] : [])],
    }).sort({ createdAt: -1 }).lean()) as AnyObj | null;
    const { alertOps } = await import("./sbtFulfil.js");
    await alertOps(row ?? {
      _id: doc._id, product, mode: doc.paymentMode === "official" ? "OFFICIAL" : "UNKNOWN",
      amount: doc.totalFare, workspaceId: doc.workspaceId, userId: doc.userId, isTest: doc.isTest === true,
    }, subject, [product === "HOTEL"
      ? `Hotel ${doc.hotelName || "—"} · confirmation ${doc.confirmationNo || "—"} · booking ${String(doc._id)} · TBO BookingId ${doc.bookingId || "—"}`
      : `PNR ${doc.pnr || "—"} · booking ${String(doc._id)} · TBO BookingId ${doc.bookingId || "—"}`, ...lines]);
  } catch (err: any) {
    sbtLogger.error("[CancelFlight] ops alert failed", { bookingId: doc?._id, error: err?.message });
  }
}

/** Σ refund already decided on the booking's OTHER refund records (any record
 *  that has a refundDue — credited, paid by hand, nothing due, or stuck with ops). */
export async function refundsDecidedElsewhere(bookingDocId: unknown, exceptUnitKey: string): Promise<number> {
  const rows = (await SBTFlightRefund.find({
    bookingDocId, unitKey: { $ne: exceptUnitKey }, refundDue: { $ne: null },
  }).select("refundDue").lean()) as AnyObj[];
  return round2(rows.reduce((s, r) => s + (Number(r.refundDue) || 0), 0));
}

/**
 * Give a refund back once. A business-wallet booking is credited (ledger key
 * per booking / unit, so a repeat call credits nothing); any other booking is
 * a manual payout — the caller emails ops the amount. Throws if the wallet
 * credit itself fails (the caller marks NEEDS_OPS).
 */
export async function payRefund(
  doc: AnyObj, unitKey: string, refundDue: number, actorUserId?: string, product: Product = "FLIGHT",
): Promise<{ payoutMode: "WALLET" | "MANUAL"; credited: number }> {
  if (!(refundDue > 0) || !doc?.workspaceId) return { payoutMode: "MANUAL", credited: 0 };
  const r = await creditCancelledBooking(product, doc, actorUserId, { maxAmount: refundDue, unitKey });
  return r.paymentRowId ? { payoutMode: "WALLET", credited: r.credited } : { payoutMode: "MANUAL", credited: 0 };
}

/** A card-paid / non-wallet refund: what ops must pay by hand. */
export function manualPayoutLines(a: { refundDue: number; supplierRefunded: number; serviceFee: number; label?: string }): string[] {
  return [
    `Refund to the customer${a.label ? ` (${a.label})` : ""}: ₹${round2(a.refundDue)} (TBO refunded us ₹${round2(a.supplierRefunded)}; Plumtrips service fee ₹${round2(a.serviceFee)} kept).`,
    "No automatic gateway refund was made — refund it from the payment gateway.",
  ];
}
