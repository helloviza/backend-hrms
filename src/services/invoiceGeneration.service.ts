// Invoice-generation service.
//
// Single callable home for the logic that previously lived inline (and
// duplicated) inside POST /api/admin/invoices/generate and
// POST /api/admin/invoices/bulk-generate. The two HTTP routes are now thin
// wrappers that parse/validate their input and call createInvoiceFromBookings.
//
// Two output shapes:
//   format: 'COMBINED'  → ONE invoice for all bookingIds   (the old /generate path)
//   format: 'SEPARATE'  → ONE invoice per booking          (the old /bulk-generate loop)
//
// Reuses the existing leaf helpers (buildLineItemsForBooking,
// buildCombinedLineItems, resolveGstWithBypass, calculateGSTAmounts,
// getCompanySettings, resolveCustomerState, buildAddressStr) — GST/line math is
// NOT reimplemented here.
//
// Canonical behavior is the richer /generate path: SEPARATE invoices now also
// honour gstTypeOverride and the workspace-address fallback, and use the
// ex-GST subtotal formula. See infra/audit/auto-invoice-refactor.md for the
// reviewed behavioral deltas this causes for the /bulk-generate path.

import mongoose from "mongoose";
import Invoice from "../models/Invoice.js";
import ManualBooking from "../models/ManualBooking.js";
import { flushMirrorResync } from "../utils/mirrorResyncHooks.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import Customer from "../models/Customer.js";
import { getCompanySettings } from "../models/CompanySettings.js";
import { buildLineItemsForBooking, buildCombinedLineItems } from "../utils/invoiceLineItems.js";
import { allInclusiveRefusal, ALL_INCLUSIVE_NOT_ALLOWED, parseInvoiceLayout, type InvoiceLayout } from "../utils/invoiceLayout.js";
import { resolveCustomerState, buildAddressStr } from "../utils/invoiceClient.js";
import { detectGSTType, calculateGSTAmounts, GST_STATE_CODES, UNION_TERRITORIES, type GSTType } from "../utils/gstDetection.js";
import { resolveSellerGstProfile, SellerGstinNotFoundError } from "../utils/sellerGstResolver.js";
import { triggerTaskAutomation } from "./taskAutomation.js";
import { snapshotPartnerShareSafe } from "./partnerRevenue.js";
import { partnerBookingIds } from "./partnerLeadBooking.js";
import InvoiceNumberReservation from "../models/InvoiceNumberReservation.js";
import { consumeReservation, releaseReservation, reuseRefusal, ReissueError } from "./invoiceReissue.js";
import {
  hasMixedBillTo, sharedBillTo, applyBillToClient, MIXED_BILL_TO, MIXED_BILL_TO_MESSAGE,
  needsTravellerBillTo, TRAVELLER_BILL_TO_REQUIRED, TRAVELLER_BILL_TO_REQUIRED_MESSAGE,
} from "./invoiceBillTo.js";

/* ── Error type so route wrappers can reproduce the exact HTTP responses ── */

export class InvoiceGenerationError extends Error {
  httpStatus: number;
  body: any;
  constructor(httpStatus: number, body: any) {
    super(body?.message || body?.error || "Invoice generation failed");
    this.name = "InvoiceGenerationError";
    this.httpStatus = httpStatus;
    this.body = body;
  }
}

/* ── Customer._id → CustomerWorkspace resolution (centralized) ──────────────
 * ManualBooking.workspaceId stores a Customer._id; Invoice.workspaceId stores
 * the CustomerWorkspace._id (falling back to the Customer._id when no workspace
 * exists). This is the single forward-conversion helper; it returns both the
 * resolved invoice workspaceId AND the workspace doc (the doc is needed for the
 * address fallback). Replaces the inline conversions previously at
 * routes/invoices.ts (/generate and /bulk-generate).
 */
export async function resolveInvoiceWorkspace(
  customerId: string | mongoose.Types.ObjectId,
): Promise<{ invoiceWorkspaceId: any; workspace: any }> {
  const workspace = await CustomerWorkspace.findOne({ customerId: String(customerId) }).lean();
  return { invoiceWorkspaceId: (workspace as any)?._id ?? customerId, workspace: workspace ?? null };
}

export interface GstResolution {
  ok: boolean;
  gstType?: GSTType;
  detection?: {
    gstType: GSTType;
    supplierState: string;
    customerState: string;
    supplierStateCode: string;
    customerStateCode: string;
    placeOfSupply: string;
    canCalculate: true;
    bypassed: boolean;
    bypassReason?: string;
  };
  bypassed?: boolean;
  reason?: string;
  missingField?: string;
}

export function resolveGstWithBypass(input: {
  gstBypass: boolean;
  gstBypassReason: string;
  supplierState: string;
  customerState: string;
  customerCountry: string;
}): GstResolution {
  if (input.gstBypass) {
    // Reuses gstDetection's UNION_TERRITORIES — UTs without their own
    // legislature only (Delhi/Puducherry/J&K levy SGST, not UTGST; see
    // gstDetection.ts). One source of truth for this classification.
    const gstType: GSTType = UNION_TERRITORIES.has(input.supplierState)
      ? "CGST_UTGST"
      : "CGST_SGST";
    const customerState = input.customerState || "";
    const placeOfSupply = customerState.trim() ? customerState.trim() : input.supplierState;
    return {
      ok: true,
      gstType,
      detection: {
        gstType,
        supplierState: input.supplierState,
        customerState,
        supplierStateCode: GST_STATE_CODES[input.supplierState] || "",
        customerStateCode: customerState ? GST_STATE_CODES[customerState] || "" : "",
        placeOfSupply,
        canCalculate: true,
        bypassed: true,
        bypassReason: input.gstBypassReason,
      },
      bypassed: true,
    };
  }

  const detection = detectGSTType({
    supplierState: input.supplierState,
    customerState: input.customerState,
    customerCountry: input.customerCountry,
  });
  if (!detection.canCalculate) {
    return {
      ok: false,
      reason: detection.reason || "GST detection failed",
      missingField: detection.reason?.includes("state") ? "state" : "unknown",
    };
  }
  return {
    ok: true,
    gstType: detection.gstType,
    detection: {
      gstType: detection.gstType,
      supplierState: detection.supplierState,
      customerState: detection.customerState,
      supplierStateCode: detection.supplierStateCode,
      customerStateCode: detection.customerStateCode,
      placeOfSupply: detection.placeOfSupply,
      canCalculate: true,
      bypassed: false,
    },
    bypassed: false,
  };
}

/* ── Service options ───────────────────────────────────────────────────── */

export interface CreateInvoiceOpts {
  format: "COMBINED" | "SEPARATE";
  // Line presentation for the single-invoice (COMBINED) format: 'SEPARATE'
  // itemises every booking, 'COMBINED' merges per category. Totals are
  // identical either way. Ignored for format 'SEPARATE'. Default 'SEPARATE'.
  lineItemStyle?: "COMBINED" | "SEPARATE";
  // PDF layout, stored on the invoice (utils/invoiceLayout.ts). ALL_INCLUSIVE
  // must come with lineItemStyle 'SEPARATE' (it renders from those lines) and
  // is refused unless the client's gstStatus is REGISTERED or UNREGISTERED. Absent = not
  // stored, rendered as before (D2C), unless invoiceLayoutFromClientDefault.
  // For format 'SEPARATE' (one invoice per booking) COMBINED gives each
  // invoice the per-category lines.
  invoiceLayout?: InvoiceLayout;
  // /bulk-generate: no invoiceLayout sent → the client's Business Profiles
  // "Default invoice layout" (Separate when unset), under the same rules.
  invoiceLayoutFromClientDefault?: boolean;
  billingPeriod?: string;
  invoiceDate?: Date | string;
  dueDate?: Date | string;
  notes?: string;
  terms?: string;
  showInclusiveTaxNote?: boolean;
  gstTypeOverride?: GSTType;
  gstOverrideReason?: string;
  gstBypass?: boolean;
  gstBypassReason?: string;
  // Per-invoice seller-registration override (multi-GSTIN). Must match an
  // active gstProfiles entry — resolveSellerGstProfile throws otherwise.
  // Selection order: this override → per-client default (later step) → the
  // global isDefault profile → flat-field synthesis (registry not seeded).
  sellerGstin?: string;
  // Per-invoice place-of-supply override — the operator's chosen client GST
  // state at the generation popup. Absent = auto-resolve via
  // Customer.gstRegisteredState fallback chain (today's behaviour, unchanged).
  customerStateOverride?: string;
  /**
   * BILL-TO OVERRIDE — replaces the client block only, and only when present.
   *
   * ── WHY THIS EXISTS ────────────────────────────────────────────────
   * clientDetails is built entirely from the Customer row that owns the
   * booking (buildInvoiceContext). That is right for B2B, where the tenant
   * IS the buyer. It is wrong for D2C: every consumer case is owned by ONE
   * house Customer row for tenancy purposes, so without this seam every
   * consumer receipt would be addressed to "Helloviza D2C" rather than to
   * the person who paid. See services/d2cInvoicing.ts, the only caller.
   *
   * ── WHAT IT DELIBERATELY CANNOT DO ─────────────────────────────────
   * `state` is NOT overridable, and its absence from this type is the
   * enforcement. clientDetails.state is a RENDERING of the resolved GST
   * detection (ctx.detection.customerState) — the same value that produced
   * placeOfSupply, clientState and the CGST/SGST-vs-IGST split. Letting a
   * caller rewrite it would let an invoice display a bill-to state that
   * contradicts the tax it charges. The knob for place of supply is
   * customerStateOverride above, which runs BEFORE detection and therefore
   * moves the tax with it; this one runs after, and moves nothing.
   *
   * Amounts, line items, the issuer/seller block and invoice numbering are
   * all resolved independently of clientDetails and are untouched by this.
   *
   * ABSENT (the case for every existing caller) = zero behavioural change.
   */
  clientDetailsOverride?: {
    companyName?: string;
    gstin?: string;
    billingAddress?: string;
    addressLine1?: string;
    addressLine2?: string;
    city?: string;
    country?: string;
    pincode?: string;
    contactPerson?: string;
    email?: string;
  };
  /**
   * RESERVED invoice number (services/invoiceReissue.ts) — the operator's
   * decision for a reservation the bookings hold (decision D5):
   *   REUSE   — the invoice is created with the reserved number (the Counter
   *             is not touched) and the reservation is CONSUMED in the same
   *             transaction. For format 'SEPARATE', `bookingId` names the one
   *             booking whose invoice takes it (decision D4).
   *   RELEASE — the reservation is released with `releaseReason`, then the
   *             invoice(s) take fresh numbers.
   *   KEEP    — fresh numbers; the reservation stays RESERVED.
   * The routes refuse a generate whose bookings hold a reservation without
   * one of these. Absent = no reservation involved (every other caller).
   */
  reservation?: {
    action: "REUSE" | "KEEP" | "RELEASE";
    reservationId: string;
    bookingId?: string;
    releaseReason?: string;
  };
  createdBy: string;
  isDemoUser?: boolean;
  // Explicit tenant scope for non-HTTP callers (e.g. the auto-invoice
  // scheduler). Reserved seam — accepted but intentionally unused for now;
  // tenant-scope enforcement is a separate later phase.
  workspaceScope?: mongoose.Types.ObjectId | null;
}

const ALLOWED_OVERRIDES: GSTType[] = ["CGST_SGST", "CGST_UTGST", "IGST", "EXPORT", "NONE"];

interface InvoiceContext {
  invoiceWorkspaceId: any;
  clientDetails: any;
  issuerDetails: any;
  detection: any;
  resolvedGstType: GSTType;
  bypassGstType: GSTType | undefined;
  useOverride: boolean;
  issuerState: string;
  clientState: string;
}

/** Build the per-batch client/issuer/GST context once (all bookings in a call
 *  share one workspace, so this is resolved a single time). Mirrors the old
 *  /generate block including the workspace-address fallback. */
export function buildInvoiceContext(
  customer: any,
  workspace: any,
  companySettings: any,
  invoiceWorkspaceId: any,
  opts: CreateInvoiceOpts,
): InvoiceContext {
  const cust = (customer || {}) as any;
  const custAddr: any = cust.address ?? {};
  // Workspace address fallback for customers with no structured address
  const addrFallback: any = (!custAddr.street && !custAddr.city)
    ? ((workspace as any)?.address ?? {})
    : {};

  const { state: customerStateRaw, country: customerCountry } = resolveCustomerState(cust);
  const effectiveState = customerStateRaw || addrFallback.state || "";
  const effectiveCountry = customerCountry || addrFallback.country || "India";

  // Place-of-supply override from the generation popup — when absent, this is
  // exactly effectiveState (today's auto-resolved behaviour, unchanged).
  const resolvedCustomerState = (opts.customerStateOverride || "").trim() || effectiveState;

  // Multi-GST: resolve which of Peachmint's registrations this invoice is
  // issued under. override → customer default → global default →
  // flat-field synthesis. The chosen profile's state feeds detectGSTType
  // below in place of the flat supplierState — detectGSTType itself is
  // untouched.
  let sellerProfile;
  try {
    sellerProfile = resolveSellerGstProfile({
      overrideGstin: opts.sellerGstin,
      customerDefaultGstin: cust.defaultSellerGstin,
      companySettings,
    });
  } catch (err) {
    if (err instanceof SellerGstinNotFoundError) {
      throw new InvoiceGenerationError(400, {
        error: "SELLER_GSTIN_NOT_FOUND",
        message: err.message,
      });
    }
    throw err;
  }
  const issuerState = sellerProfile.state;

  const resolution = resolveGstWithBypass({
    gstBypass: opts.gstBypass === true,
    gstBypassReason: (opts.gstBypassReason || "").trim(),
    supplierState: issuerState,
    customerState: resolvedCustomerState,
    customerCountry: effectiveCountry,
  });
  if (!resolution.ok) {
    throw new InvoiceGenerationError(400, {
      error: "GST_DETECTION_FAILED",
      message: resolution.reason,
      customerId: cust._id,
      missingField: resolution.missingField,
      hint: "Update customer profile with state before generating invoice",
    });
  }
  const detection = resolution.detection;

  const useOverride = Boolean(opts.gstTypeOverride && ALLOWED_OVERRIDES.includes(opts.gstTypeOverride));
  if (useOverride && !opts.gstOverrideReason) {
    throw new InvoiceGenerationError(400, {
      error: "gstOverrideReason is required when using gstTypeOverride",
    });
  }
  const resolvedGstType: GSTType = useOverride ? opts.gstTypeOverride! : (resolution.gstType as GSTType);

  const custAddrLine1 = custAddr.street  || addrFallback.line1   || "";
  const custAddrLine2 = custAddr.street2 || addrFallback.line2   || "";
  const custCity      = custAddr.city    || addrFallback.city    || "";
  const custCountry   = custAddr.country || addrFallback.country || "India";
  const custPincode   = custAddr.pincode  || addrFallback.pincode || "";

  const clientDetails = {
    companyName:    cust.legalName || cust.companyName || cust.name || "",
    // An UNREGISTERED (B2C) client's invoice carries no GSTIN even if an old
    // one is still on file — the line reads "Unregistered (B2C)". Tax is
    // untouched: it was already decided above from state alone.
    gstin:          cust.gstStatus === "UNREGISTERED" ? "" : (cust.gstNumber || cust.gstin || ""),
    billingAddress: cust.registeredAddress || cust.billingAddress ||
      buildAddressStr({ addressLine1: custAddrLine1, addressLine2: custAddrLine2, city: custCity, state: detection.customerState, country: custCountry, pincode: custPincode }),
    addressLine1:   custAddrLine1,
    addressLine2:   custAddrLine2,
    city:           custCity,
    country:        custCountry,
    pincode:        custPincode,
    contactPerson:  cust.contacts?.primaryContact || cust.contacts?.keyContacts?.[0]?.name || "",
    email:          cust.contacts?.officialEmail || cust.email || "",
    state:          detection.customerState,
  };

  const issuerDetails = {
    companyName:  sellerProfile.legalName || companySettings.companyName || process.env.COMPANY_NAME,
    gstin:        sellerProfile.gstin,
    address:      companySettings.address     || process.env.COMPANY_ADDRESS,
    addressLine1: sellerProfile.addressLine1,
    addressLine2: sellerProfile.addressLine2,
    city:         sellerProfile.city,
    country:      sellerProfile.country,
    pincode:      sellerProfile.pincode,
    email:        companySettings.email       || process.env.COMPANY_EMAIL,
    phone:        companySettings.phone       || process.env.COMPANY_PHONE,
    website:      companySettings.website     || process.env.COMPANY_WEBSITE,
    state:        issuerState,
  };

  return {
    invoiceWorkspaceId,
    clientDetails,
    issuerDetails,
    detection,
    resolvedGstType,
    bypassGstType: resolution.gstType as GSTType | undefined,
    useOverride,
    issuerState,
    clientState: detection.customerState,
  };
}

/** Overlay a bill-to override onto an already-built context's clientDetails.
 *  Only keys the caller actually supplied with a non-empty value are replaced,
 *  so a partial override (say, just companyName + email) keeps the rest of the
 *  resolved block rather than blanking it. `state` is not a key of the
 *  override type — see CreateInvoiceOpts.clientDetailsOverride for why. */
function applyClientDetailsOverride(ctx: InvoiceContext, override: NonNullable<CreateInvoiceOpts["clientDetailsOverride"]>): InvoiceContext {
  const patch: Record<string, string> = {};
  for (const [key, value] of Object.entries(override)) {
    if (typeof value === "string" && value.trim() !== "") patch[key] = value.trim();
  }
  if (!Object.keys(patch).length) return ctx;
  return { ...ctx, clientDetails: { ...ctx.clientDetails, ...patch } };
}

/* ── Atomic booking claim ─────────────────────────────────────────────────
 * Two concurrent requests used to be able to invoice the same booking: both
 * read it as not-yet-invoiced, both created a (numbered) invoice, and the
 * unconditional booking update ran last-writer-wins. Now the booking claim
 * and the invoice write run in ONE transaction: a conditional updateMany
 * moves only rows still un-invoiced, the caller checks every row moved, and
 * any shortfall (or any later failure) aborts the lot — no duplicate
 * invoice, and no booking left "invoiced" against an invoice that was never
 * written. Needs a replica set: Atlas in prod; scripts/dev-mongo.mjs runs a
 * single-node one locally. */

/** Inside `session`'s transaction, claims `bookings` for `invoiceId`. True
 *  when every one was claimed; on false the caller must abort. */
export async function claimBookingsForInvoice(
  bookings: any[],
  invoiceId: mongoose.Types.ObjectId,
  session: mongoose.ClientSession,
): Promise<boolean> {
  const ids = bookings.map((b: any) => b._id);
  const claim = await ManualBooking.updateMany(
    { _id: { $in: ids }, status: { $ne: "INVOICED" }, invoiceId: null },
    { $set: { status: "INVOICED", invoiceId, invoiceRaisedDate: new Date() } },
    { session },
  );
  return claim.modifiedCount === ids.length;
}

/** Create ONE invoice from the given bookings. Used for both COMBINED (all
 *  bookings, line presentation per lineItemStyle) and SEPARATE (a single
 *  booking). Returns the freshly-refetched raw invoice doc (includes the
 *  lineItems written via the raw collection update) — identical to the shape
 *  the old /generate route returned. */
async function createOneInvoice(
  bookingsForInvoice: any[],
  ctx: InvoiceContext,
  opts: CreateInvoiceOpts,
  useCombinedLineItems: boolean,
  resolvedInvoiceDate: Date,
  companySettings: any,
  reuse?: { reservationId: mongoose.Types.ObjectId; number: string; archivedInvoiceId: mongoose.Types.ObjectId },
): Promise<any> {
  // companySettings is the one CompanySettings load of this generation call:
  // the builders read only its sacCodes to stamp each line's SAC (a label —
  // amounts/GST below are unchanged).
  const lineItems: any[] = useCombinedLineItems
    ? buildCombinedLineItems(bookingsForInvoice as any[], companySettings)
    : bookingsForInvoice.flatMap((b: any) => buildLineItemsForBooking(b, companySettings));

  // Per-row Amount = Rate × Qty + GST, so Σ amount across rows equals grandTotal.
  // Subtotal is back-extracted as (Σ amount − Σ GST). pricing-based grandTotal
  // remains the source of truth and serves as a defensive cross-check.
  const totalAmount = lineItems.reduce((s, li) => s + (li.amount ?? 0), 0);
  const totalGST = lineItems.reduce((s, li) => s + (li.igst ?? 0), 0);
  const subtotal = parseFloat((totalAmount - totalGST).toFixed(2));
  let grandTotal = 0;
  for (const b of bookingsForInvoice as any[]) {
    // Group Booking with an explicit lineItems[] table: pricing.grandTotal is
    // ALWAYS the authoritative Σ line-amount total (ManualBooking.ts pre-save
    // hook) regardless of gstMode — gstMode is a stale/irrelevant leftover
    // field for these bookings, not the "quotedPrice already includes GST"
    // signal the branch below assumes. See infra/audit/
    // events-line-items-audit.md.
    if (Array.isArray(b.lineItems) && b.lineItems.length > 0) {
      grandTotal += b.pricing?.grandTotal ?? 0;
      continue;
    }
    const gstMode = b.pricing?.gstMode || "ON_MARKUP";
    if (gstMode === "ON_MARKUP") {
      grandTotal += b.pricing?.quotedPrice ?? 0;
    } else {
      grandTotal += b.pricing?.grandTotal ?? ((b.pricing?.quotedPrice ?? 0) + (b.pricing?.gstAmount ?? 0));
    }
  }
  grandTotal = parseFloat(grandTotal.toFixed(2));

  // Sanity: Σ amount should equal pricing.grandTotal under the per-row contract.
  const reconciledFromAmounts = parseFloat(totalAmount.toFixed(2));
  if (Math.abs(reconciledFromAmounts - grandTotal) > 1) {
    const bookingRefs = (bookingsForInvoice as any[]).map((b: any) => b.bookingRef).join(",");
    console.warn(
      `[invoice ${bookingRefs}] reconciliation drift: ` +
      `Σ amount=${reconciledFromAmounts} vs pricing.grandTotal=${grandTotal}`,
    );
  }

  const rawTotalGST = parseFloat(totalGST.toFixed(2));
  const gstAmounts = calculateGSTAmounts(rawTotalGST, ctx.resolvedGstType);

  // Claim + invoice in one transaction. The claim runs first, so a lost race
  // aborts before the invoice's number is drawn (the counter in
  // Invoice.ts's pre-save hook is outside the transaction).
  const invoiceId = new mongoose.Types.ObjectId();
  let invoice: any;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      if (!(await claimBookingsForInvoice(bookingsForInvoice, invoiceId, session))) {
        throw new InvoiceGenerationError(409, {
          error: "One or more bookings were invoiced by another request. Refresh and try again.",
          code: "BOOKINGS_ALREADY_INVOICED",
          refs: bookingsForInvoice.map((b: any) => b.bookingRef),
        });
      }

      // Reserved number: consumed in THIS transaction, so the invoice and the
      // reservation commit or roll back together. A concurrent generate that
      // consumed it first makes this one a write conflict → withTransaction
      // retries → the reservation is no longer RESERVED → 409.
      if (reuse && !(await consumeReservation(reuse.reservationId, invoiceId, opts.createdBy, session))) {
        throw new InvoiceGenerationError(409, {
          error: `${reuse.number} has already been reused or released. Generate again to take a fresh number.`,
          code: "RESERVATION_ALREADY_USED",
          number: reuse.number,
        });
      }

      [invoice] = await Invoice.create([{
        _id: invoiceId,
        // Preset → Invoice.ts's pre-save hook skips the Counter entirely.
        ...(reuse ? {
          invoiceNo: reuse.number,
          editHistory: [{
            editedAt: new Date(),
            editedBy: opts.createdBy,
            fieldsChanged: ["invoiceNo"],
            oldValues: {},
            newValues: {
              invoiceNo: reuse.number,
              reusedFromArchivedInvoiceId: reuse.archivedInvoiceId,
              reservationId: reuse.reservationId,
            },
          }],
        } : {}),
        workspaceId: ctx.invoiceWorkspaceId,
        billingPeriod: opts.billingPeriod,
        bookingIds: bookingsForInvoice.map((b: any) => b._id),
        subtotal: parseFloat(subtotal.toFixed(2)),
        totalGST: rawTotalGST,
        grandTotal,
        supplyType: ctx.resolvedGstType,
        cgstAmount: gstAmounts.cgst,
        sgstAmount: gstAmounts.sgst,
        utgstAmount: gstAmounts.utgst,
        igstAmount: gstAmounts.igst,
        gstTypeAutoDetected: ctx.detection.gstType,
        gstTypeOverridden: ctx.useOverride ? true : false,
        gstOverrideReason: ctx.useOverride ? opts.gstOverrideReason : undefined,
        gstOverrideBy: ctx.useOverride ? opts.createdBy : undefined,
        gstBypass: opts.gstBypass === true,
        gstBypassType: opts.gstBypass === true ? (ctx.bypassGstType as "CGST_SGST" | "CGST_UTGST") : null,
        gstBypassReason: opts.gstBypass === true ? (opts.gstBypassReason || "").trim() : "",
        placeOfSupply: ctx.detection.placeOfSupply,
        issuerState: ctx.issuerState,
        clientState: ctx.clientState,
        issuerDetails: ctx.issuerDetails,
        clientDetails: ctx.clientDetails,
        terms: opts.terms,
        notes: opts.notes,
        showInclusiveTaxNote: opts.showInclusiveTaxNote === true,
        ...(opts.invoiceLayout ? { invoiceLayout: opts.invoiceLayout } : {}),
        invoiceDate: resolvedInvoiceDate,
        dueDate: opts.dueDate ? new Date(opts.dueDate) : undefined,
        createdBy: opts.createdBy,
      } as any], { session });

      // Store lineItems bypassing mongoose validation (lineItems schema is Mixed).
      await Invoice.collection.updateOne({ _id: invoiceId }, { $set: { lineItems } }, { session });
    });
  } finally {
    await flushMirrorResync(session); // TravelBooking rows for the bookings this transaction moved
    await session.endSession();
  }

  const completeInvoice = await Invoice.collection.findOne({ _id: invoice._id });

  // Freeze the partner revenue share (no-op unless the client is an enabled
  // partner). AFTER the claim's transaction has committed, never inside it —
  // a snapshot failure must not roll back an invoice.
  await snapshotPartnerShareSafe(bookingsForInvoice.map((b: any) => b._id), "invoice.generate");

  // Task automation hook (fire-and-forget).
  triggerTaskAutomation("invoice.created", {
    workspaceId: String(ctx.invoiceWorkspaceId),
    entityType: "INVOICE",
    entityId: invoice._id,
    entityRef: invoice.invoiceNo,
    ownerId: opts.createdBy,
    variables: {
      invoiceNo: invoice.invoiceNo,
      customerName: ctx.clientDetails.companyName || "",
    },
    // Made out to a person (traveller billing / SBT "My name"): it goes to
    // them, not to the client company.
    ...(ctx.clientDetails?.billToKind === "INDIVIDUAL"
      ? { titleOverride: "Send invoice {{invoiceNo}} to traveller" }
      : {}),
  }).catch(() => {});

  return completeInvoice;
}

/** Validates opts.reservation against the bookings and the resolved issuer,
 *  and carries out RELEASE. Returns what createOneInvoice needs for REUSE,
 *  or null. Every check here is repeated server-side whatever the popup
 *  showed (decision D1: issuer GSTIN + the number's own period). */
async function resolveReservationDecision(
  bookings: any[],
  ctx: InvoiceContext,
  opts: CreateInvoiceOpts,
  invoiceDate: Date,
  companySettings: any,
): Promise<{ reservationId: mongoose.Types.ObjectId; number: string; archivedInvoiceId: mongoose.Types.ObjectId; bookingId?: string } | null> {
  const decision = opts.reservation;
  if (!decision || decision.action === "KEEP") return null;
  if (!mongoose.Types.ObjectId.isValid(String(decision.reservationId))) {
    throw new InvoiceGenerationError(400, { error: "reservationId is invalid", code: "RESERVATION_NOT_FOUND" });
  }
  const reservation: any = await InvoiceNumberReservation.findById(decision.reservationId).lean();
  const held = new Set<string>((reservation?.bookingIds ?? []).map(String));
  if (!reservation || !bookings.some((b) => held.has(String(b._id)))) {
    throw new InvoiceGenerationError(404, { error: "Reservation not found for these bookings", code: "RESERVATION_NOT_FOUND" });
  }
  if (reservation.status !== "RESERVED") {
    throw new InvoiceGenerationError(409, {
      error: `${reservation.number} is no longer reserved (${reservation.status}). Generate again to take a fresh number.`,
      code: "RESERVATION_ALREADY_USED",
      number: reservation.number,
    });
  }

  if (decision.action === "RELEASE") {
    await releaseReservation({
      reservationId: String(reservation._id),
      reason: decision.releaseReason,
      actor: { id: String(opts.createdBy) },
      tenantGate: null,
    }).catch((err: any) => {
      if (err instanceof ReissueError) throw new InvoiceGenerationError(err.httpStatus, { error: err.message, code: err.code });
      throw err;
    });
    return null;
  }

  // REUSE
  let bookingId: string | undefined;
  if (opts.format === "COMBINED") {
    const outside = bookings.filter((b) => !held.has(String(b._id)));
    if (outside.length) {
      throw new InvoiceGenerationError(400, {
        error: `${reservation.number} is reserved for other bookings; ${outside.map((b) => b.bookingRef).join(", ")} ${outside.length === 1 ? "is" : "are"} not among them. Invoice those separately to reuse the number.`,
        code: "RESERVATION_BOOKINGS_MISMATCH",
      });
    }
  } else {
    bookingId = String(decision.bookingId ?? "");
    const chosen = bookings.find((b) => String(b._id) === bookingId);
    if (!chosen || !held.has(bookingId)) {
      throw new InvoiceGenerationError(400, {
        error: `Pick which booking's invoice takes ${reservation.number}; it must be one of the bookings the number is reserved for.`,
        code: "RESERVATION_BOOKING_REQUIRED",
      });
    }
    if (chosen.invoiceId || chosen.status === "INVOICED" || chosen.status === "CANCELLED") {
      throw new InvoiceGenerationError(400, {
        error: `${chosen.bookingRef} cannot be invoiced (${chosen.invoiceId ? "already invoiced" : chosen.status}), so it cannot take ${reservation.number}.`,
        code: "RESERVATION_BOOKING_INELIGIBLE",
      });
    }
  }

  const refusal = reuseRefusal(reservation, ctx.issuerDetails?.gstin ?? "", invoiceDate, companySettings);
  if (refusal) throw new InvoiceGenerationError(400, { error: refusal.message, code: refusal.code });

  return { reservationId: reservation._id, number: reservation.number, archivedInvoiceId: reservation.archivedInvoiceId, bookingId };
}

/**
 * Generate invoice(s) from a set of manual bookings.
 *
 * COMBINED → one invoice for all bookingIds (rejects the whole call if any
 *            booking is already invoiced).
 * SEPARATE → one invoice per eligible booking; bookings that are already
 *            invoiced / cancelled (or fail mid-create) are skipped, and the
 *            created invoices are returned. Callers that need a per-booking
 *            failure breakdown derive it from the returned set vs the input.
 *
 * Throws InvoiceGenerationError (with httpStatus + body) for batch-level
 * failures so HTTP wrappers can reproduce today's exact responses.
 */
export async function createInvoiceFromBookings(
  bookingIds: string[],
  opts: CreateInvoiceOpts,
): Promise<any[]> {
  if (!Array.isArray(bookingIds) || !bookingIds.length) {
    throw new InvoiceGenerationError(400, { error: "bookingIds array is required" });
  }

  const resolvedInvoiceDate = opts.invoiceDate ? new Date(opts.invoiceDate) : new Date();

  // Demo Platform: demo callers invoice only demo bookings; real callers protected.
  const demoClause = opts.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } };
  const bookings = await ManualBooking.find({
    _id: { $in: bookingIds.map((id) => new mongoose.Types.ObjectId(id)) },
    ...demoClause,
  }).lean();

  if (bookings.length !== bookingIds.length) {
    throw new InvoiceGenerationError(400, { error: "One or more booking IDs not found" });
  }

  // All must belong to the same workspace (Customer._id on the booking).
  const wsIds = [...new Set((bookings as any[]).map((b: any) => b.workspaceId.toString()))];
  if (wsIds.length > 1) {
    throw new InvoiceGenerationError(400, { error: "All bookings must belong to the same workspace" });
  }
  const wsId = wsIds[0].toString();

  // Partner lead bookings are invoiced only once Confirmed (services/partnerLeadBooking.ts):
  // COMBINED refuses the batch, SEPARATE skips them. Keyed on the booking's
  // case being a PARTNER_LINK case; no other booking is affected.
  const partnerIds = await partnerBookingIds(bookings as any[]);
  const partnerNotConfirmed = (b: any) => partnerIds.has(String(b._id)) && b.status !== "CONFIRMED";
  // One invoice, one bill-to (spec §3.7, D-9): a COMBINED invoice can't mix
  // bookings invoiced to different parties. Checked before anything is written.
  if (opts.format === "COMBINED" && hasMixedBillTo(bookings as any[])) {
    throw new InvoiceGenerationError(409, {
      error: MIXED_BILL_TO,
      code: MIXED_BILL_TO,
      message: MIXED_BILL_TO_MESSAGE,
      refs: (bookings as any[]).map((b: any) => b.bookingRef),
    });
  }

  if (opts.format === "COMBINED") {
    const notConfirmed = (bookings as any[]).filter(partnerNotConfirmed);
    if (notConfirmed.length) {
      throw new InvoiceGenerationError(400, {
        error: `${notConfirmed.length} partner lead booking(s) are not Confirmed yet`,
        code: "PARTNER_BOOKING_NOT_CONFIRMED",
        refs: notConfirmed.map((b: any) => b.bookingRef),
      });
    }
  }

  // Read-only, and needed by the traveller-billing guard below; nothing has
  // been written yet.
  const { invoiceWorkspaceId, workspace } = await resolveInvoiceWorkspace(wsId);

  // Traveller billing (CustomerWorkspace.billingMode TRAVELLER): a booking with
  // no bill-to set by staff is never invoiced to the company by default.
  // COMBINED refuses the batch; SEPARATE skips it (the route reports it).
  // Workspaces without the mode (every existing client) never reach this.
  const missingBillTo = (b: any) => needsTravellerBillTo(workspace as any, b);
  if (opts.format === "COMBINED") {
    const missing = (bookings as any[]).filter(missingBillTo);
    if (missing.length) {
      throw new InvoiceGenerationError(400, {
        error: TRAVELLER_BILL_TO_REQUIRED,
        code: TRAVELLER_BILL_TO_REQUIRED,
        message: TRAVELLER_BILL_TO_REQUIRED_MESSAGE,
        refs: missing.map((b: any) => b.bookingRef),
      });
    }
  }

  const customer = await Customer.findById(wsId).lean();

  if (!opts.invoiceLayout && opts.invoiceLayoutFromClientDefault) {
    opts = { ...opts, invoiceLayout: parseInvoiceLayout((customer as any)?.defaultInvoiceLayout) ?? "SEPARATE" };
  }

  // All-inclusive needs a set GST status (Registered or Unregistered). Checked before anything is written
  // or any reservation released.
  if (opts.invoiceLayout === "ALL_INCLUSIVE") {
    const refusal = allInclusiveRefusal((customer as any)?.gstStatus);
    if (refusal) {
      throw new InvoiceGenerationError(400, { error: ALL_INCLUSIVE_NOT_ALLOWED, message: refusal });
    }
    if (opts.lineItemStyle === "COMBINED") {
      throw new InvoiceGenerationError(400, { error: "ALL_INCLUSIVE_NEEDS_SEPARATE_LINES", message: "The All-inclusive layout is built from Separate line items." });
    }
  }

  const companySettings = await getCompanySettings();

  let ctx = buildInvoiceContext(customer, workspace, companySettings, invoiceWorkspaceId, opts);

  // Bill-to override — client block only, and only when a caller asked for
  // one. Every existing caller passes nothing and skips this entirely.
  if (opts.clientDetailsOverride) {
    ctx = applyClientDetailsOverride(ctx, opts.clientDetailsOverride);
  }

  // A booking's own bill-to snapshot (SBT checkout, spec §3.7) decides its
  // invoice's party and place of supply — over the popup's state override.
  // Bookings without one use the context above, unchanged.
  const ctxFor = (bs: any[]): InvoiceContext => {
    const billTo = sharedBillTo(bs);
    if (!billTo) return ctx;
    const withState = buildInvoiceContext(customer, workspace, companySettings, invoiceWorkspaceId, {
      ...opts, customerStateOverride: String(billTo.state || ""),
    });
    return applyBillToClient(withState, billTo);
  };

  if (opts.format === "COMBINED") {
    // None already invoiced (whole-batch reject — preserves /generate behavior).
    const alreadyInvoiced = (bookings as any[]).filter((b: any) => b.status === "INVOICED");
    if (alreadyInvoiced.length) {
      throw new InvoiceGenerationError(400, {
        error: `${alreadyInvoiced.length} booking(s) are already invoiced`,
        refs: alreadyInvoiced.map((b: any) => b.bookingRef),
      });
    }
    const reuse = await resolveReservationDecision(bookings as any[], ctx, opts, resolvedInvoiceDate, companySettings);
    const useCombinedLineItems = opts.lineItemStyle === "COMBINED";
    const invoice = await createOneInvoice(bookings as any[], ctxFor(bookings as any[]), opts, useCombinedLineItems, resolvedInvoiceDate, companySettings, reuse?.number ? reuse : undefined);
    return [invoice];
  }

  // SEPARATE — one invoice per eligible booking, sequential to keep invoice
  // numbers in booking order. Ineligible/failed bookings are skipped; the
  // caller derives the failure list from the returned set. The booking that
  // takes a reserved number goes first and its failure is NOT swallowed: a
  // lost reuse must reach the operator, never silently become "skipped".
  const reuse = await resolveReservationDecision(bookings as any[], ctx, opts, resolvedInvoiceDate, companySettings);
  const created: any[] = [];
  const ordered = reuse?.bookingId
    ? [...(bookings as any[])].sort((a, b) => Number(String(b._id) === reuse.bookingId) - Number(String(a._id) === reuse.bookingId))
    : (bookings as any[]);
  for (const booking of ordered) {
    if (booking.invoiceId || booking.status === "INVOICED" || booking.status === "CANCELLED" || partnerNotConfirmed(booking) || missingBillTo(booking)) {
      continue;
    }
    const takesReserved = !!reuse?.bookingId && String(booking._id) === reuse.bookingId;
    try {
      const invoice = await createOneInvoice([booking], ctxFor([booking]), opts, opts.invoiceLayout === "COMBINED", resolvedInvoiceDate, companySettings, takesReserved ? reuse ?? undefined : undefined);
      created.push(invoice);
    } catch (err: any) {
      if (takesReserved) throw err;
      console.error(`[createInvoiceFromBookings] booking ${booking.bookingRef}:`, err?.message);
      // Skip — surfaced to the caller as a non-generated booking.
    }
  }
  return created;
}
