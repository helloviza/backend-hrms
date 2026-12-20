/* ── Manual Booking: may the Client (workspaceId) still change? ────────────
 * 2026-12-19. Before this, a saved booking's client never changed (PUT /:id
 * dropped workspaceId; the only way out was cancel-as-Wrong-Customer and
 * re-create, plus POST /:id/move-client off House). Now the client stays
 * editable until something has been issued against it. It is LOCKED when ANY
 * of these holds:
 *
 *  - INVOICED       a live invoice covers the booking: booking.invoiceId names
 *                   an Invoice whose status is not CANCELLED, or the booking is
 *                   still status INVOICED. Every way an invoice stops being
 *                   live (cancel, remove-from-invoice, cancel-for-reissue)
 *                   sets the booking back to CONFIRMED with invoiceId null in
 *                   the same write (routes/invoices.ts, services/invoiceReissue.ts),
 *                   so both readings agree; checking both is belt and braces.
 *                   There is no proforma for manual bookings, and a DRAFT
 *                   invoice already claims the booking, so it counts as live.
 *  - SBT_LINKED     linked to an SBT booking the CLIENT made (sbtLink.bookerKind
 *                   "CLIENT"): its client is that SBT workspace's company.
 *                   Since 2026-12-19 NOT for one Plumtrips staff booked
 *                   ("HOUSE_STAFF"): those land on the House customer because
 *                   the SBT flow has no "booked for" yet, and Ops set the real
 *                   client here. No bookerKind (older rows): locked only when
 *                   the booking's client is not the House customer.
 *                   Checked BEFORE sourceBookingId: on an SBT-linked booking
 *                   that field holds the SBT booking's id, not a request.
 *  - LINKED_REQUEST booked for an approval request (sourceBookingId on a
 *                   booking with no SBT link), incl. partner lead cases: the
 *                   client is the request's company.
 *  - PAYMENT_LINKS  a payment link for it that is not cancelled (open, partly
 *                   paid or paid): it was raised on the old client.
 *  - HOUSE_ONLY     the caller isn't Plumtrips staff or a SuperAdmin.
 *
 * GET /:id returns the result as `clientLock` (the form shows the field as
 * read-only); PUT /:id refuses a changed workspaceId with the same answer.
 */
import mongoose from "mongoose";
import Invoice from "../models/Invoice.js";
import PaymentRequest from "../models/PaymentRequest.js";
import { HOUSE_CUSTOMER_ID } from "../utils/bookingAccess.js";

export type ClientLockReason = "INVOICED" | "LINKED_REQUEST" | "SBT_LINKED" | "PAYMENT_LINKS" | "HOUSE_ONLY";

export type ClientLock =
  | { locked: false }
  | { locked: true; reason: ClientLockReason; message: string; invoiceNo?: string };

const MESSAGES: Record<ClientLockReason, string> = {
  INVOICED: "The client can't be changed: an invoice has been generated for this booking. Cancel the invoice (or cancel it for reissue) first.",
  LINKED_REQUEST: "The client can't be changed: this booking was made for an approval request, so the client is the request's company.",
  SBT_LINKED: "The client can't be changed: this booking is linked to an SBT booking the client made, so its client comes from SBT.",
  PAYMENT_LINKS: "The client can't be changed while a payment link for this booking is open or paid. Cancel the link first.",
  HOUSE_ONLY: "Only Plumtrips staff can change a booking's client.",
};

const locked = (reason: ClientLockReason, extra: { invoiceNo?: string } = {}): ClientLock => ({
  locked: true,
  reason,
  message: MESSAGES[reason],
  ...extra,
});

/** The live invoice covering this booking, or null. `invoiceId` may be a raw
 *  id or a populated { _id, invoiceNo, status }. */
export async function liveInvoiceFor(booking: any): Promise<{ invoiceNo?: string } | null> {
  const ref = booking?.invoiceId;
  if (ref) {
    const inv: any =
      ref && typeof ref === "object" && "status" in ref
        ? ref
        : mongoose.isValidObjectId(String(ref?._id ?? ref))
          ? await Invoice.findById(String(ref?._id ?? ref)).select("invoiceNo status").lean()
          : null;
    if (inv && String(inv.status).toUpperCase() !== "CANCELLED") return { invoiceNo: inv.invoiceNo };
  }
  if (String(booking?.status) === "INVOICED") return {};
  return null;
}

/** Does an SBT link fix this booking's client? CLIENT-booked: yes. Booked by
 *  Plumtrips staff: no (Ops set the real customer). bookerKind missing or
 *  unknown: only when the client is already a real customer, not House. */
export function sbtLinkLocksClient(booking: any): boolean {
  const kind = booking?.sbtLink?.bookerKind;
  if (kind === "CLIENT") return true;
  if (kind === "HOUSE_STAFF") return false;
  const ws = booking?.workspaceId;
  return String(ws?._id ?? ws ?? "") !== HOUSE_CUSTOMER_ID;
}

/** Why this booking's client can't change, or { locked: false }.
 *  `canChangeClient` = the caller is HOUSE staff or a SuperAdmin. */
export async function clientLockFor(booking: any, canChangeClient: boolean): Promise<ClientLock> {
  const inv = await liveInvoiceFor(booking);
  if (inv) return locked("INVOICED", inv.invoiceNo ? { invoiceNo: inv.invoiceNo } : {});
  if (booking?.sbtLink) {
    if (sbtLinkLocksClient(booking)) return locked("SBT_LINKED");
  } else if (booking?.sourceBookingId) {
    return locked("LINKED_REQUEST");
  }
  if (booking?._id) {
    const links = await PaymentRequest.countDocuments({ bookingIds: booking._id, status: { $ne: "CANCELLED" } });
    if (links) return locked("PAYMENT_LINKS");
  }
  if (!canChangeClient) return locked("HOUSE_ONLY");
  return { locked: false };
}

/* ── May the booking's PRICES still change? (2026-12-20) ────────────────────
 * Its own reason set, built from the same blocks as clientLockFor but NOT the
 * client rules: a booking made for an approval request (LINKED_REQUEST) and a
 * non-staff caller (HOUSE_ONLY) keep editable prices. Checked in this order:
 *
 *  - INVOICED       a live invoice covers it (liveInvoiceFor): every price
 *                   input locked. Reopens when the invoice is cancelled or
 *                   cancelled for reissue (invoiceId null, status CONFIRMED).
 *  - PAYMENT_LINKS  a payment link that is not cancelled: every input locked
 *                   (the link was raised on the current amount).
 *  - SBT_PRICE      SBT price lock (pricingLocked) on a booking the CLIENT made
 *                   in SBT, or an older link with no bookerKind: every input
 *                   locked, as before.
 *  - SBT_ACTUAL     SBT price lock on a booking Plumtrips staff made in SBT
 *                   (bookerKind HOUSE_STAFF): the actual inventory price and
 *                   the client quoted price are both editable (2026-12-20,
 *                   widened from quoted only); GST mode / % stay as shown.
 *                   utils/sbtLinkLock.ts lockedPricingChanges skips both;
 *                   pricingLocked.actualPrice / .quotedPrice keep the original
 *                   SBT figures; PUT records each change in
 *                   pricingLocked.history (ACTUAL_EDIT / QUOTED_EDIT).
 *
 * GET /:id returns it as `pricingLock` (the form's price inputs follow it);
 * PUT /:id refuses a change to a locked input with PRICE_LOCKED.
 */
export type PricingLockReason = "INVOICED" | "PAYMENT_LINKS" | "SBT_PRICE" | "SBT_ACTUAL";

export type PricingLock = {
  /** true = that input is read-only. `gst` covers gstMode and gstPercent. */
  actualPrice: boolean;
  quotedPrice: boolean;
  gst: boolean;
  reason?: PricingLockReason;
  message?: string;
  invoiceNo?: string;
};

const PRICING_MESSAGES: Record<PricingLockReason, string> = {
  INVOICED: "The price can't be changed: an invoice has been generated for this booking. Cancel the invoice (or cancel it for reissue) first.",
  PAYMENT_LINKS: "The price can't be changed while a payment link for this booking is open or paid. Cancel the link first.",
  SBT_PRICE: "This booking's price comes from SBT (booked online by the client) and can't be changed here.",
  SBT_ACTUAL: "Booked in SBT by Plumtrips staff: the actual and client quoted prices can be changed (each change is recorded, the SBT charge is kept). GST stays as shown.",
};

const allLocked = (reason: PricingLockReason, extra: { invoiceNo?: string } = {}): PricingLock => ({
  actualPrice: true, quotedPrice: true, gst: true, reason, message: PRICING_MESSAGES[reason], ...extra,
});

/** Staff booked it in SBT: only then are the actual and quoted prices outside the SBT price lock. */
export function sbtStaffBooked(booking: any): boolean {
  return booking?.sbtLink?.bookerKind === "HOUSE_STAFF";
}

/** Which price inputs of this booking are locked, and why. */
export async function pricingLockFor(booking: any): Promise<PricingLock> {
  const inv = await liveInvoiceFor(booking);
  if (inv) return allLocked("INVOICED", inv.invoiceNo ? { invoiceNo: inv.invoiceNo } : {});
  if (booking?._id) {
    const links = await PaymentRequest.countDocuments({ bookingIds: booking._id, status: { $ne: "CANCELLED" } });
    if (links) return allLocked("PAYMENT_LINKS");
  }
  if (booking?.pricingLocked) {
    if (sbtStaffBooked(booking)) {
      return { actualPrice: false, quotedPrice: false, gst: true, reason: "SBT_ACTUAL", message: PRICING_MESSAGES.SBT_ACTUAL };
    }
    return allLocked("SBT_PRICE");
  }
  return { actualPrice: false, quotedPrice: false, gst: false };
}
