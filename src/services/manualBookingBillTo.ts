// apps/backend/src/services/manualBookingBillTo.ts
//
// Traveller billing (docs/audits/traveller-billing-audit.md §7): Plumtrips
// staff set WHO a Manual Booking is invoiced to.
//
//   TRAVELLER  a person — name, state, address (+ optional GSTIN, which then
//              decides the state). Written as the existing bill-to snapshot
//              (models/billToSchema.ts, kind INDIVIDUAL, source STAFF), so
//              invoicing uses the code SBT "My name" already uses: the
//              person's block, no company GSTIN, place of supply = their
//              state, and the invoice stays on the company's workspace (the
//              partner's revenue share keeps counting it).
//   COMPANY    the booking's client, exactly as before. Stored as kind COMPANY,
//              source STAFF, no registration — invoiceBillTo.ts treats that as
//              "no bill-to" (isCompanyDefaultBillTo); it only records the
//              choice, so a TRAVELLER-mode workspace lets the booking through.
//
// Refused once a live invoice covers the booking, while a payment link for it
// is open/paid, and over a bill-to the booker chose at SBT checkout. Every
// change appends a ManualBooking.billToHistory row. Callers are platform
// staff only (the route); a client company never writes this.
import mongoose from "mongoose";
import ManualBooking from "../models/ManualBooking.js";
import Customer from "../models/Customer.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import PaymentRequest from "../models/PaymentRequest.js";
import ApprovalRequest from "../models/ApprovalRequest.js";
import type { BillTo } from "../models/billToSchema.js";
import { liveInvoiceFor } from "./manualBookingClientLock.js";
import { validatePersonBillTo, type InvoiceToRefusal } from "./sbtInvoiceTo.js";
import { resolveCustomerState } from "../utils/invoiceClient.js";

type AnyObj = Record<string, any>;

export type BillToLockReason = "INVOICED" | "PAYMENT_LINKS" | "SBT_CHECKOUT";

export class BillToError extends Error {
  constructor(public status: number, public code: string, message: string, public extra: AnyObj = {}) {
    super(message);
  }
}

const LOCK_MESSAGES: Record<BillToLockReason, string> = {
  INVOICED: "Bill-to can't be changed: an invoice has been generated for this booking. Cancel the invoice (or cancel it for reissue) first.",
  PAYMENT_LINKS: "Bill-to can't be changed while a payment link for this booking is open or paid. Cancel the link first.",
  SBT_CHECKOUT: "Bill-to was chosen by the booker at SBT checkout and can't be changed here.",
};

export type BillToLock = { locked: false } | { locked: true; reason: BillToLockReason; message: string; invoiceNo?: string };

/** Why this booking's bill-to can't change, or { locked: false }. */
export async function billToLockFor(booking: AnyObj): Promise<BillToLock> {
  const inv = await liveInvoiceFor(booking);
  if (inv) return { locked: true, reason: "INVOICED", message: LOCK_MESSAGES.INVOICED, ...(inv.invoiceNo ? { invoiceNo: inv.invoiceNo } : {}) };
  if (booking?._id) {
    const links = await PaymentRequest.countDocuments({ bookingIds: booking._id, status: { $ne: "CANCELLED" } });
    if (links) return { locked: true, reason: "PAYMENT_LINKS", message: LOCK_MESSAGES.PAYMENT_LINKS };
  }
  if (booking?.billTo?.source === "SBT_CHECKOUT") return { locked: true, reason: "SBT_CHECKOUT", message: LOCK_MESSAGES.SBT_CHECKOUT };
  return { locked: false };
}

/** The booking's client's billing mode (absent = COMPANY). */
export async function billingModeForCustomer(customerId: unknown): Promise<"COMPANY" | "TRAVELLER"> {
  const id = String(customerId ?? "");
  if (!mongoose.isValidObjectId(id)) return "COMPANY";
  const ws: any = await CustomerWorkspace.findOne({ customerId: id }).select("billingMode").lean();
  return ws?.billingMode === "TRAVELLER" ? "TRAVELLER" : "COMPANY";
}

/** The "bill the company" marker for this booking's client. */
async function companyMarker(customerId: unknown): Promise<BillTo> {
  const id = String(customerId ?? "");
  const c: any = mongoose.isValidObjectId(id)
    ? await Customer.findById(id).select("legalName companyName name gstRegisteredState address gstNumber gstin").lean()
    : null;
  return {
    kind: "COMPANY",
    registrationId: null,
    gstin: null,
    state: (c && resolveCustomerState(c).state) || "Not on file",
    legalName: String(c?.legalName || c?.companyName || c?.name || "Company").trim() || "Company",
    source: "STAFF",
    at: new Date(),
  };
}

export interface BillToActor { id: string; name: string }

async function loadForChange(bookingId: string): Promise<AnyObj> {
  if (!mongoose.isValidObjectId(bookingId)) throw new BillToError(404, "NOT_FOUND", "Booking not found");
  const b: any = await ManualBooking.findById(bookingId)
    .select("_id bookingRef workspaceId status invoiceId billTo isActive")
    .lean();
  if (!b || b.isActive === false) throw new BillToError(404, "NOT_FOUND", "Booking not found");
  const lock = await billToLockFor(b);
  if (lock.locked) throw new BillToError(409, "BILL_TO_LOCKED", lock.message, { reason: lock.reason, ...(lock.invoiceNo ? { invoiceNo: lock.invoiceNo } : {}) });
  return b;
}

/** Conditional write: never over a booking that got invoiced meanwhile. */
async function writeChange(b: AnyObj, update: AnyObj): Promise<void> {
  const r = await ManualBooking.updateOne(
    { _id: b._id, invoiceId: null, status: { $ne: "INVOICED" } },
    update,
  );
  if (!r.modifiedCount) {
    throw new BillToError(409, "BILL_TO_CONFLICT", "The booking changed meanwhile (it may have been invoiced) — reload and try again.");
  }
}

const historyRow = (b: AnyObj, actor: BillToActor, action: "SET" | "CLEAR", to: BillTo | null) => ({
  at: new Date(),
  by: new mongoose.Types.ObjectId(actor.id),
  byName: actor.name || undefined,
  action,
  fromKind: b.billTo?.kind ?? null,
  fromName: b.billTo?.legalName ?? null,
  toKind: to?.kind ?? null,
  toName: to?.legalName ?? null,
  toState: to?.state ?? null,
});

/**
 * Set the bill-to. Body: { kind: "TRAVELLER", name, state, address: {line1,
 * line2, city, pincode}, email?, gstin? } or { kind: "COMPANY" }.
 */
export async function setBookingBillTo(bookingId: string, input: unknown, actor: BillToActor): Promise<BillTo> {
  if (!mongoose.isValidObjectId(actor.id)) throw new BillToError(403, "FORBIDDEN", "Plumtrips staff access required");
  const body = (input && typeof input === "object" ? input : {}) as AnyObj;
  const kind = String(body.kind || "").toUpperCase();
  if (kind !== "TRAVELLER" && kind !== "INDIVIDUAL" && kind !== "COMPANY") {
    throw new BillToError(400, "BILL_TO_INVALID", "Choose who to bill: Traveller or Company");
  }
  const b = await loadForChange(bookingId);
  let billTo: BillTo;
  if (kind === "COMPANY") {
    billTo = await companyMarker(b.workspaceId);
  } else {
    const v = validatePersonBillTo(body, "STAFF");
    // (Casts: this project's tsconfig doesn't narrow the `ok` literal.)
    if (!v.ok) {
      const r = v as InvoiceToRefusal;
      throw new BillToError(r.status, "BILL_TO_INVALID", r.error);
    }
    billTo = (v as { ok: true; billTo: BillTo }).billTo;
  }
  await writeChange(b, { $set: { billTo }, $push: { billToHistory: historyRow(b, actor, "SET", billTo) } });
  return billTo;
}

/** Remove the bill-to (the workspace's billing mode decides again). */
export async function clearBookingBillTo(bookingId: string, actor: BillToActor): Promise<void> {
  if (!mongoose.isValidObjectId(actor.id)) throw new BillToError(403, "FORBIDDEN", "Plumtrips staff access required");
  const b = await loadForChange(bookingId);
  if (!b.billTo) return;
  await writeChange(b, { $unset: { billTo: "" }, $push: { billToHistory: historyRow(b, actor, "CLEAR", null) } });
}

/**
 * What the Bill-to panel prefills for TRAVELLER, staff only: the partner
 * case's student contact, else the lead passenger. Never an address (the
 * booking has none) — staff enter it.
 */
export async function billToPrefill(booking: AnyObj): Promise<{ name: string; email: string; phone: string }> {
  const lead = (booking?.passengers || [])[0] || {};
  const leadName = String(lead.name || [lead.firstName, lead.lastName].filter(Boolean).join(" ") || "").trim();
  let contact: AnyObj | null = null;
  const caseId = booking?.source === "ADMIN_QUEUE" ? String(booking?.sourceBookingId ?? "") : "";
  if (mongoose.isValidObjectId(caseId)) {
    const c: any = await ApprovalRequest.findById(caseId).select("customerId meta.partnerLead.contact").lean();
    // Only the booking's own client's case (same rule as partnerCaseForBooking).
    if (c && String(c.customerId ?? "") === String(booking?.workspaceId?._id ?? booking?.workspaceId ?? "")) {
      contact = c?.meta?.partnerLead?.contact ?? null;
    }
  }
  return {
    name: String(contact?.name || leadName || "").trim(),
    email: String(contact?.email || lead.email || "").trim(),
    phone: String(contact?.phone || lead.phone || "").trim(),
  };
}
