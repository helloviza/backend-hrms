import express from "express";
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import multer from "multer";
import XLSX from "xlsx";
import { DeleteObjectCommand } from "@aws-sdk/client-s3";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/requirePermission.js";
import { sendBookingEmail, previewBookingEmail } from "../services/bookingEmails/send.js";
import {
  deskActorOf,
  sendResultResponse,
  sendErrorResponse,
  bookingEmailLogView,
  requestDocumentsNote,
  emailsSwitchedOff,
  istStamp,
  EMAILS_OFF_MESSAGE,
} from "../services/bookingEmails/deskSend.js";
import { MAX_RECIPIENTS } from "../services/bookingEmails/recipients.js";
import { bookingEmailMaxBytes } from "../services/emailOutbox.js";
import { WEBSITE_FORM as ENQUIRY_WEBSITE_FORM } from "../services/manualBookingEnquirySummary.js";
import { triggerTaskAutomation } from "../services/taskAutomation.js";
import ManualBooking, {
  ATTACHMENT_REQUIRED_TYPES,
  ATTACHMENT_TYPES,
  isAttachmentType,
  isNewModelLineItems,
  MANUAL_BOOKING_TYPES,
  ALL_SUB_STATUSES,
  CUSTOMER_DOCUMENT_TYPES,
} from "../models/ManualBooking.js";
import { lockedPricingChanges, PRICE_LOCKED_CODE, PriceLockedError } from "../utils/sbtLinkLock.js";
import { findSbtPnrMatches, duplicateResponse, SBT_PNR_DUPLICATE } from "../services/sbtPnrGuard.js";
import { ensureLinkedManualBooking, sbtLinkPricing } from "../services/sbtManualLink.js";
import SBTBooking from "../models/SBTBooking.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import Customer from "../models/Customer.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import Invoice from "../models/Invoice.js";
import User from "../models/User.js";
import { buildSearchFilter, applyInvoiceFilter, applyPartnerFilter, applyReservedNumberFilter, partnerFilterOptions } from "./manualBookings.filters.js";
import { HOUSE_WORKSPACE_ID } from "../utils/bookingAccess.js";
import { canAccessBooking, isHouseCallerContext, bookingAccessContext, bookingAccessBaseContext, bookingScopeClause, bookingVisibility } from "../utils/bookingAccess.js";
import { buildTeamSummary, parseGroupBy, resolveSummaryRange, filterRowsByPerson, summaryWorkbook } from "../services/manualBookingTeamSummary.js";
import { assignableUsers, assigneeChangeError, userDisplayName } from "../services/assignableUsers.js";
import { buildEnquirySummary, parseEnquiryGroupBy, parseEnquirySource, enquiryWorkbook } from "../services/manualBookingEnquirySummary.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { uploadBufferToS3 } from "../utils/s3Upload.js";
import { presignGetObject } from "../utils/s3Presign.js";
import { s3 } from "../config/aws.js";
import { env } from "../config/env.js";
import { resolveActorFromRequest } from "../services/location.service.js";
import { maskTailId, isMaskedIdentityValue } from "../utils/piiMask.js";
import { resolveIdentityViewer, recordIdentityAccess, MASKED_IDENTITY_CODE, MASKED_IDENTITY_MESSAGE } from "../services/identityPiiAccess.js";
import ExtractedDocument from "../models/ExtractedDocument.js";
import {
  enqueueExtraction,
  extractDocument,
  isExtractableMime,
  MAX_EXTRACTABLE_BYTES,
  refreshBookingMirrorSafely,
} from "../services/documentExtraction.service.js";
import { buildFlightAutofill } from "../services/flightAutofill.js";
import { buildHotelAutofill } from "../services/hotelAutofill.js";
import { bookingTripType, bookingLegRoute, bookingLegDetail } from "../utils/bookingLegs.js";
import type { VoucherType } from "../types/index.js";
import { userNames, nameOrUnknown, personName, hydrateActorName } from "../services/actorNames.js";
import ApprovalRequest from "../models/ApprovalRequest.js";
import { syncRequestFromManualBooking } from "../services/bookingDocuments.js";
import { bookingsByRequest, requestBookingSummaries, requestBookingSummary } from "../services/requestBookings.js";
import { isPartnerLeadCase } from "../services/partnerLeadCase.js";
import { partnerCaseForBooking, recordPartnerBookingStatus } from "../services/partnerLeadBooking.js";
import { isNcLead, ncLeadRequiredErrors } from "../utils/ncLead.js";
import { departTimeGateErrors } from "../utils/departTimeGate.js";
import { HOTEL_TYPES, SUPPLIER_NAME_REQUIRED, GIVEN_BY_REQUIRED, CHECKOUT_REQUIRED, statusGatedRequiredErrors } from "../utils/bookingStatusGate.js";
import { countedBookingMatch, countedStatusClause, countsInMetrics } from "../utils/bookingMetrics.js";
import { cancelLinksAfterBookingCancelled } from "../services/paymentRequests.js";
import { itemKeyOf } from "../services/requestItems.js";
import { clientLockFor, pricingLockFor, sbtStaffBooked } from "../services/manualBookingClientLock.js";
import { BillToError, billToLockFor, billToPrefill, billingModeForCustomer, clearBookingBillTo, setBookingBillTo } from "../services/manualBookingBillTo.js";
import { requirePlatformStaff } from "../middleware/requirePlatformAdmin.js";

/** Who cancelled a booking's payment links (services/paymentRequests.ts). */
const paymentLinkActor = (req: any) => ({ id: String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? ""), email: req.user?.email });

const router = express.Router();
const xlsxUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// Ticket/voucher attachment uploads — see infra/audit/
// manual-bookings-voucher-upload-audit.md. Same memoryStorage-then-S3 pattern
// as xlsxUpload above and HR Policies/Vouchers elsewhere in the codebase.
const ATTACHMENT_ALLOWED_MIME = ["application/pdf", "image/png", "image/jpeg", "image/webp"];
const attachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ATTACHMENT_ALLOWED_MIME.includes(file.mimetype)) return cb(null, true);
    cb(new Error("Only PDF, PNG, JPEG, or WEBP files are allowed."));
  },
});

// PlumTrips House Customer._id — see scripts/seed-intake-system-identities.ts
// and routes/intake.travel.ts. Intake-created bookings carry this workspaceId
// and createdBy=SYSTEM_INTAKE_USER_ID, so the createdBy-scoped filter below
// would otherwise hide them from every non-ALL-scope triage staffer.
const HOUSE_CUSTOMER_ID = "6a4e0d2ea90c293c9e129f48";

/* Enum value lists for the multi-select filters. status/source/assignmentStatus
 * have no exported constant on the model (unlike MANUAL_BOOKING_TYPES and
 * ALL_SUB_STATUSES), so they are restated here against the schema's own enum
 * arrays in models/ManualBooking.ts. Note `DONE` is deliberately absent from
 * BOOKING_STATUSES — it was an option in the UI dropdown that the schema never
 * accepted, so it always returned zero rows. */

router.use(requireAuth);
// The access token carries no name: writes name the person who clicked.
router.use(hydrateActorName);

/* ── Helpers ────────────────────────────────────────────────────── */

// Builds the caller-side context canAccessBooking() checks a record against —
// see utils/bookingAccess.ts for the predicate and infra/audit/
// manual-bookings-access-verification.md for why each field is needed.
// Async since 2026-11-16: scope TEAM resolves the caller's reporting tree
// (utils/bookingAccess.ts → bookingAccessContext). One shared visibility rule
// for the list, export, summary and every single-booking route.
const bookingAccessContextFromReq = bookingAccessContext;

// Best-guess document type for the extractor, from the booking's own service
// type. Only a starting hint — extractDocument() overrides it with the model's
// detected_type when the two disagree, so an attachment that doesn't match its
// booking's type (a hotel voucher filed on a flight booking) still extracts
// correctly.
function bookingTypeToVoucherHint(bookingType?: string): VoucherType {
  return bookingType === "HOTEL" || bookingType === "DUMMY_HOTEL" ? "hotel" : "flight";
}

/**
 * applyBookingReadGates — THE access gates every ManualBooking read must carry.
 *
 * Extracted from the list handler, which was the only caller that had them.
 * GET /export ran buildSearchFilter + applyInvoiceFilter and then queried with
 * NO tenant gate, NO own-scope gate and NO isActive clause — so a caller who
 * could not see another tenant's bookings in the list could still download
 * them (with cost and margin columns) by hitting the export URL with the same
 * query string. Both callers now share this one copy.
 *
 * Mutates `filter` in place, matching applyInvoiceFilter's convention directly
 * above. Call it AFTER buildSearchFilter (it has to lift the $or that free-text
 * search may have installed) and before/after applyInvoiceFilter indifferently
 * — that one only writes the sibling scalars `invoiceId` / `_id`.
 *
 * THREE GATES, in the order the list applied them:
 *
 *  1. TENANT — bypassed ONLY for SuperAdmin and HOUSE staff, who genuinely
 *     manage every tenant. Explicitly NOT bypassed for permissionScope "ALL":
 *     ALL is an access breadth within a tenant, not a cross-tenant licence,
 *     and treating it as one is exactly the hole just closed on the invoices
 *     routes (where every live holder of the grant had scope ALL). Probes both
 *     id-spaces because ManualBooking.workspaceId is a Customer._id while
 *     req.workspaceObjectId is a CustomerWorkspace._id. Fails CLOSED.
 *
 *  2. SCOPE — the shared visibility rule (utils/bookingAccess.ts
 *     bookingScopeClause): ALL / HOUSE-WORKSPACE everything; TEAM the
 *     caller's reporting tree; OWN their own rows; plus the HOUSE intake
 *     triage carve-out. Booking-workflow specific; no invoice analogue.
 *
 *  3. SOFT DELETE — deleted rows hidden unless a SUPERADMIN asks for them.
 *
 * isDemo is NOT here: buildSearchFilter already sets `isDemo: {$ne: true}`
 * unconditionally, and both callers run it, so demo rows were already excluded
 * from the export. Keeping it there rather than duplicating it here preserves
 * the single copy.
 *
 * TRAP: clauses are PUSHED onto $and, never assigned over it, and the lifted
 * $or is re-added as an $and entry rather than left as a sibling — a later
 * `filter.$or = …` or `filter.$and = […]` anywhere downstream would silently
 * drop every gate above.
 */
export async function applyBookingReadGates(req: any, filter: Record<string, any>): Promise<void> {
  const accessCtx = await bookingAccessContextFromReq(req);

  const andClauses: any[] = [];
  if (filter.$or) {
    // buildSearchFilter may already own $or (free-text search) — AND it in
    // alongside whatever gets added below instead of clobbering it.
    andClauses.push({ $or: filter.$or });
    delete filter.$or;
  }

  // 1. Tenant gate (infra/audit/manual-bookings-access-verification.md).
  if (!accessCtx.isSuperAdmin && !isHouseCallerContext(accessCtx)) {
    const tenantOr: any[] = [];
    if (accessCtx.customerId && mongoose.Types.ObjectId.isValid(accessCtx.customerId)) {
      tenantOr.push({ workspaceId: new mongoose.Types.ObjectId(accessCtx.customerId) });
    }
    if (accessCtx.workspaceObjectId) {
      tenantOr.push({ workspaceId: accessCtx.workspaceObjectId });
    }
    // No resolvable tenant identity for a non-HOUSE caller — fail closed
    // rather than skip the gate.
    andClauses.push(tenantOr.length ? { $or: tenantOr } : { _id: { $in: [] } });
  }

  // 2. Scope gate — THE shared visibility rule (utils/bookingAccess.ts
  //    bookingVisibility): ALL / HOUSE WORKSPACE see everything; TEAM sees
  //    rows created by or assigned to the caller's reporting tree; OWN the
  //    caller's own; TEAM and OWN keep the HOUSE intake triage carve-out.
  //    canAccessBooking (single-booking routes) derives from the same rule.
  const scopeClause = bookingScopeClause(accessCtx);
  if (scopeClause) andClauses.push(scopeClause);

  if (andClauses.length) {
    filter.$and = [...(filter.$and || []), ...andClauses];
  }

  // 3. Soft delete — hide deleted rows unless SuperAdmin explicitly asks.
  const callerIsSuperAdmin = Array.isArray(req.user?.roles) && req.user.roles.includes("SUPERADMIN");
  if (req.query?.showDeleted === "true" && callerIsSuperAdmin) {
    filter.isActive = false;
  } else {
    filter.isActive = { $ne: false };
  }
}

/**
 * The list's (already gated) filter narrowed to the rows that count in the
 * stat strip and the export TOTALS row: the caller's status filter, else
 * CONFIRMED + INVOICED; and never a soft-deleted row, whatever showDeleted
 * did to the list filter. Demo is already in the filter (buildSearchFilter).
 */
export function statsFilter(filter: Record<string, any>): Record<string, any> {
  return { ...filter, isActive: { $ne: false }, ...countedStatusClause(filter.status) };
}

export function invoicePendingDays(b: any): number {
  if (!b.invoiceRaisedDate) return 0;
  if (b.status === "PAID" || b.status === "CANCELLED") return 0;
  return Math.floor(
    (Date.now() - new Date(b.invoiceRaisedDate).getTime()) / (1000 * 60 * 60 * 24),
  );
}

/* ── Required-field validation ───────────────────────────────────────
 * Mirrors the ManualBookingForm front-end rules so bookings created
 * outside the form (API, imports) can't bypass them. Booking-type matrix:
 *   - supplierName : required for every type  ┐ STATUS-GATED for the form-
 *   - givenBy      : required for every type  │ driven create/update API:
 *   - returnDate   : required for HOTEL/      │ optional at PENDING / WIP /
 *                    DUMMY_HOTEL (check-out)  ┘ CANCELLED, required INTO CONFIRMED —
 *                    see utils/bookingStatusGate.ts (2026-11-16)
 *   - City         : required for HOTEL/DUMMY_HOTEL (sector OR itinerary.destination)
 *   - attachments  : >=1 for ATTACHMENT_REQUIRED_TYPES, CREATE only, and only
 *                    when the payload carries the array (see the rule itself)
 * The base validators below still LIST every rule; statusGatedRequiredErrors
 * then drops or adds the gated three by status. Import paths (Excel /import,
 * SBT import) carry no givenBy and SBT flights carry no return date, so
 * imports enforce the reduced set (supplier + city), unchanged and ungated.
 */

function hotelCityPresent(b: any): boolean {
  return Boolean(
    String(b?.sector ?? "").trim() ||
    String(b?.itinerary?.destination ?? "").trim(),
  );
}

// Full rule set — used by the form-driven CREATE API only (updates go through
// validateBookingRequiredForUpdate below).
function validateBookingRequired(b: any): string[] {
  const errors: string[] = [];
  const type = String(b?.type ?? "").toUpperCase();
  if (!String(b?.supplierName ?? "").trim()) errors.push(SUPPLIER_NAME_REQUIRED);
  if (!String(b?.givenBy ?? "").trim()) errors.push(GIVEN_BY_REQUIRED);
  if (HOTEL_TYPES.includes(type)) {
    if (!hotelCityPresent(b)) errors.push("City is required for hotel bookings");
    if (!b?.returnDate) errors.push(CHECKOUT_REQUIRED);
  }
  // No attachment rule here any more. attachments[] is never part of a
  // create/update body (see rejectClientAttachments), so a payload-shaped
  // check could only ever be dead code. The Flight/Hotel document rule is
  // enforced as a STATUS gate instead — see attachmentGateError below.
  return errors;
}

/* ── Body whitelists — what a create/update may set ──────────────────
 *
 * POST / and PUT /:id used to spread/assign req.body straight onto the
 * document. Two things were wrong with that: any schema path was writable
 * (workspaceId, bookedBy, createdBy, bookingRef, isDemo, invoiceId …), and —
 * the one that mattered — attachments[] was writable, so a caller could
 * write an entry with any s3Key it liked and then have /:id/attachments/
 * :attId/url presign it. Every object in the shared bucket was one PUT away.
 *
 * Now the body is PICKED, not spread. Anything not listed is dropped
 * (server-owned fields are simply never read), with two loud exceptions
 * that 400 instead — see rejectClientAttachments / the status checks in the
 * handlers — because a client sending them is a client bug worth surfacing,
 * not a value to quietly ignore.
 */
/**
 * A Book Now booking's service (§25 F): empty, or one of the linked request's
 * service keys (services/requestItems.ts; old requests: "i<n>").
 */
function sourceItemKeyError(request: any, raw: any): { error: string; code: string } | null {
  const key = String(raw ?? "").trim();
  if (!key) return null;
  const keys = (Array.isArray(request?.cartItems) ? request.cartItems : []).map((it: any, i: number) => itemKeyOf(it, i));
  return keys.includes(key) ? null : { error: "That service is not on this request", code: "ITEM_NOT_ON_REQUEST" };
}

const CREATE_BODY_FIELDS = [
  "workspaceId",
  "bookingDate", "travelDate", "returnDate", "reqDate",
  "givenBy", "sector", "priceBenefits",
  "type", "status", "subStatus", "source", "sourceBookingId", "sourceItemKey",
  "itinerary", "passengers", "lineItems", "pricing",
  "supplierName", "supplierPNR", "notes",
  "assignPerson", "assignPersonName",
] as const;

// Update: everything above EXCEPT workspaceId (a booking never changes
// tenant — the sanctioned path for a wrong client is cancel as
// WRONG_CUSTOMER and re-create) and source (import-from-sbt writes SBT
// sources directly on the model; letting a PUT flip a manual booking to
// "SBT" would both skip the mirror sync and dodge the attachment gate).
const UPDATE_BODY_FIELDS = CREATE_BODY_FIELDS.filter(
  (f) => f !== "workspaceId" && f !== "source",
);

// Only the INPUT half of pricing — every derived figure (diff, gstAmount,
// grandTotal, profitMargin …) is recomputed by the pre-save hook regardless.
const PRICING_INPUT_FIELDS = [
  "actualPrice", "quotedPrice", "supplierCost", "sellingPrice",
  "gstMode", "gstPercent", "currency",
] as const;
const PASSENGER_INPUT_FIELDS = ["name", "email", "phone", "panNo", "passportNo", "type"] as const;

// Sources a client may claim on create. SBT / SBT_AUTO rows are written by
// the import-from-sbt handler and the SBT auto-mirror, never by this body.
const CLIENT_CREATABLE_SOURCES = ["MANUAL", "ADMIN_QUEUE"];

// A booking linked to an SBT booking is cancelled in SBT (the supplier
// cancellation), never by an edit or the cancel button here (spec §3.3).
export const SBT_LINKED_CANCEL_MESSAGE =
  "This booking was made online in SBT — cancel it in SBT. The cancellation and refund are noted on this booking automatically.";

// Statuses a client may set. INVOICED is written by the invoice flow only
// (routes/invoices.ts) — and PUT already refuses to touch an INVOICED row.
const CLIENT_SETTABLE_STATUSES = ["PENDING", "WIP", "CONFIRMED", "CANCELLED"];

function pickFields<T extends readonly string[]>(src: any, fields: T): Record<string, any> {
  const out: Record<string, any> = {};
  if (!src || typeof src !== "object") return out;
  for (const f of fields) {
    if (Object.prototype.hasOwnProperty.call(src, f)) out[f] = src[f];
  }
  return out;
}

/** Which price inputs an edit changes (old alias names resolved, the model's
 *  GST defaults applied). The edit form always re-sends the stored figures,
 *  so an unchanged value is not a change. */
function priceInputChanges(beforeP: any, afterP: any, afterLineItems?: any[]): Array<"actualPrice" | "quotedPrice" | "gstMode" | "gstPercent"> {
  const b = beforeP || {};
  const a = afterP || {};
  const money = (x: unknown, y: unknown) => Math.abs((Number(x) || 0) - (Number(y) || 0)) > 0.005;
  // Two-rate line items (Group Booking): the model prices from the rows, so
  // compare the roll-up it will store (same rounding as the pre-save hook,
  // models/ManualBooking.ts isNewModelLineItems branch), not the sent figure.
  let aActual = a.actualPrice ?? a.supplierCost;
  let aQuoted = a.quotedPrice ?? a.sellingPrice;
  const rows = Array.isArray(afterLineItems) ? afterLineItems : [];
  if (rows.length > 0 && rows.every((li: any) => li?.quotedRate != null)) {
    let ra = 0;
    let rq = 0;
    for (const li of rows) {
      const q = Number(li.quantity) || 0;
      ra += parseFloat((q * (Number(li.actualRate) || 0)).toFixed(2));
      rq += parseFloat((q * (Number(li.quotedRate) || 0)).toFixed(2));
    }
    aActual = parseFloat(ra.toFixed(2));
    aQuoted = parseFloat(rq.toFixed(2));
  }
  const out: Array<"actualPrice" | "quotedPrice" | "gstMode" | "gstPercent"> = [];
  if (money(aActual, b.actualPrice ?? b.supplierCost)) out.push("actualPrice");
  if (money(aQuoted, b.quotedPrice ?? b.sellingPrice)) out.push("quotedPrice");
  if ((a.gstMode ?? "ON_MARKUP") !== (b.gstMode ?? "ON_MARKUP")) out.push("gstMode");
  if (Number(a.gstPercent ?? 18) !== Number(b.gstPercent ?? 18)) out.push("gstPercent");
  return out;
}

function pickBookingBody(body: any, mode: "create" | "update"): Record<string, any> {
  const picked = pickFields(body, mode === "create" ? CREATE_BODY_FIELDS : UPDATE_BODY_FIELDS);
  if (picked.pricing && typeof picked.pricing === "object") {
    picked.pricing = pickFields(picked.pricing, PRICING_INPUT_FIELDS);
  }
  if (Array.isArray(picked.passengers)) {
    picked.passengers = picked.passengers.map((p: any) => pickFields(p, PASSENGER_INPUT_FIELDS));
  }
  return picked;
}

/**
 * attachments[] is managed ONLY by POST /:id/attachments, where the server
 * writes the s3Key itself. A create/update body that carries `attachments`
 * (or an s3Key anywhere in it) is refused outright — not stripped — so a
 * smuggling attempt is a visible 400, never a silent no-op.
 */
function rejectClientAttachments(body: any): string | null {
  if (!body || typeof body !== "object") return null;
  if (Object.prototype.hasOwnProperty.call(body, "attachments")) {
    return "attachments are managed via POST /:id/attachments and cannot be set on the booking body";
  }
  const seen = new Set<any>();
  const walk = (v: any): boolean => {
    if (!v || typeof v !== "object" || seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) return v.some(walk);
    if (Object.prototype.hasOwnProperty.call(v, "s3Key")) return true;
    return Object.values(v).some(walk);
  };
  return walk(body) ? "s3Key cannot be supplied by the client" : null;
}

/* ── Mandatory-attachment STATUS gate (Flight Service + Hotel Type) ────
 *
 * The rule: a flight/hotel booking is not really a booking without its
 * ticket/voucher. The reality: create and upload are separate requests
 * (files can only be POSTed once an id exists), so "must have an attachment"
 * cannot be checked at create time — every legitimate create has zero.
 *
 * So the gate is on the STATUS, not on existence: the row may exist, may be
 * edited, may sit at PENDING or WIP indefinitely, but it may not ENTER a
 * final status (CONFIRMED / INVOICED) while attachments[] is empty. The
 * form creates as PENDING, uploads, then PUTs the requested status — and if
 * an upload fails the row simply stays PENDING until someone attaches a
 * file on the edit screen and marks it Done. That is the manual fallback,
 * and it needs no special casing.
 *
 * Scope, deliberately narrow:
 *   - ENTERING only. A row that was ALREADY final-and-gated before this
 *     write (legacy CONFIRMED flights predating the rule) is not re-policed
 *     on an unrelated edit — same Option-B stance as the field rules.
 *   - Non-SBT sources only. import-from-sbt writes CONFIRMED flight/hotel
 *     rows whose document lives in the SBT system, not here.
 *   - This route only, not the pre-save hook: cancel/restore/attachment
 *     saves and the sync jobs all call save() and must never trip it.
 *
 * A Book Now booking (linked to an approval request: source ADMIN_QUEUE +
 * sourceBookingId) is held to more: its file is what the customer receives,
 * so it may enter Done only with a TICKET or VOUCHER on record — an internal
 * or legacy "other" file does not count — and, once Done, its last ticket /
 * voucher can be neither deleted nor retyped away (DELETE / PATCH below).
 * Plain manual bookings keep the any-file rule above, unchanged.
 */
const FINAL_BOOKING_STATUSES = ["CONFIRMED", "INVOICED"];
const ATTACHMENT_EXEMPT_SOURCES = ["SBT", "SBT_AUTO"];

function isAttachmentGated(b: { type?: string; status?: string; source?: string } | null | undefined): boolean {
  if (!b) return false;
  return (
    ATTACHMENT_REQUIRED_TYPES.includes(String(b.type ?? "").toUpperCase() as any) &&
    FINAL_BOOKING_STATUSES.includes(String(b.status ?? "").toUpperCase()) &&
    !ATTACHMENT_EXEMPT_SOURCES.includes(String(b.source ?? "MANUAL").toUpperCase())
  );
}

const ATTACHMENT_GATE_MESSAGE =
  "At least one attachment (ticket/voucher) is required before a flight or hotel booking can be marked Done";
const LINKED_GATE_MESSAGE =
  "This booking is for a request: a Ticket or Voucher file is needed before it can be marked Done (internal and other files don't count — set the file's type)";
const LAST_CUSTOMER_FILE_MESSAGE =
  "This is the last Ticket/Voucher on a Done booking for a request — the customer would lose it. Upload the replacement first, or move the booking back to Pending.";

/** A Book Now booking: made for an approval request. */
function isRequestBooking(b: any): boolean {
  return String(b?.source ?? "").toUpperCase() === "ADMIN_QUEUE" && !!String(b?.sourceBookingId ?? "").trim();
}
const isTicketOrVoucher = (a: any) => ["ticket", "voucher"].includes(String(a?.type ?? "").toLowerCase());
const ticketVoucherCount = (b: any) => (Array.isArray(b?.attachments) ? b.attachments.filter(isTicketOrVoucher).length : 0);

/** Returns the 400 message when `after` would ENTER the gated state without a file, else null. */
function attachmentGateError(before: any, after: any): string | null {
  if (!isAttachmentGated(after)) return null;
  if (isAttachmentGated(before)) return null; // already there — not our edit to police
  if (isRequestBooking(after)) return ticketVoucherCount(after) > 0 ? null : LINKED_GATE_MESSAGE;
  const count = Array.isArray(after?.attachments) ? after.attachments.length : 0;
  return count > 0 ? null : ATTACHMENT_GATE_MESSAGE;
}

/** 409 message when removing / retyping `attachment` would leave a Done request booking without its ticket / voucher. */
function lastCustomerFileError(booking: any, attachment: any, nextType: string | null): string | null {
  if (!isAttachmentGated(booking) || !isRequestBooking(booking) || !isTicketOrVoucher(attachment)) return null;
  if (nextType && isTicketOrVoucher({ type: nextType })) return null;
  return ticketVoucherCount(booking) <= 1 ? LAST_CUSTOMER_FILE_MESSAGE : null;
}

// Reduced rule set for import paths — supplier + hotel-city only.
function validateImportRequired(b: any): string[] {
  const errors: string[] = [];
  const type = String(b?.type ?? "").toUpperCase();
  if (!String(b?.supplierName ?? "").trim()) errors.push("supplierName is required");
  if (HOTEL_TYPES.includes(type) && !hotelCityPresent(b)) errors.push("city is required for hotel bookings");
  return errors;
}

// Update rule set (Option B) — enforce a required field ONLY if it was already
// present in the pre-update document. This means an edit may not blank out a
// previously-filled required field, but a legacy/incomplete booking that never
// had the field stays editable (no forced backfill). `merged` is the document
// after req.body is applied; `before` is a snapshot taken beforehand.
function validateBookingRequiredForUpdate(merged: any, before: any): string[] {
  const errors: string[] = [];
  const type = String(merged?.type ?? "").toUpperCase();

  if (String(before?.supplierName ?? "").trim() && !String(merged?.supplierName ?? "").trim())
    errors.push(SUPPLIER_NAME_REQUIRED);

  if (String(before?.givenBy ?? "").trim() && !String(merged?.givenBy ?? "").trim())
    errors.push(GIVEN_BY_REQUIRED);

  if (HOTEL_TYPES.includes(type)) {
    if (hotelCityPresent(before) && !hotelCityPresent(merged))
      errors.push("City is required for hotel bookings");
    if (before?.returnDate && !merged?.returnDate)
      errors.push(CHECKOUT_REQUIRED);
  }

  return errors;
}

function fmtDateDMY(d: Date | string | null | undefined): string {
  if (!d) return "";
  const dt = new Date(d as string);
  if (isNaN(dt.getTime())) return "";
  const dd = String(dt.getDate()).padStart(2, "0");
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${dt.getFullYear()}`;
}

function csvRow(values: (string | number | undefined | null)[]) {
  return (
    values
      .map((v) => {
        const s = v == null ? "" : String(v);
        return s.includes(",") || s.includes('"') || s.includes("\n")
          ? `"${s.replace(/"/g, '""')}"`
          : s;
      })
      .join(",") + "\n"
  );
}

const BOOKING_COLUMNS = [
  "Sr. No",
  "Booking Date",
  "Ref No.",
  "Business Name",
  "Invoice Date",
  "Invoice Number",
  "Partner",
  "Req Date",
  "Pax Name",
  "Traveler ID",
  "Booked By",
  "Given By",
  "Type",
  "Sector",
  "Travel Date",
  "Arrival Date",
  "Quoted Price",
  "Actual Price",
  "Diff",
  "GST",
  "Base Price",
  "Grand Total",
  "Status",
  "Sub Status",
  "Price Benefits",
  // Was "Request Process TAT": the value is travel date − request date
  // (= booking lead time), not a turnaround (Phase B additions, 2026-11-18).
  "Lead Time",
  "Invoice Raised Date",
  "Invoice Status",
  "Invoice Pending Days",
  "Booking Week",
  "Booking Month",
  // Per-type detail columns (appended — see infra/audit/manual-bookings-export-fields-audit.md).
  // Sourced from the uniform ManualBooking.itinerary sub-schema + top-level supplierPNR.
  // Blank when not applicable to the row's booking type.
  "Flight / Train No",
  "Airline",
  "Train Class",
  "Hotel Name",
  "Room Type",
  "Nights",
  "Rooms",
  "Service Description",
  "Supplier PNR / Booking ID",
  // Group Booking (Holidays/Events/Group Booking) line-item table — see
  // infra/audit/events-line-items-audit.md. Flattened into ONE cell (not
  // exploded into extra rows) so Sr. No / Traveler ID / the MONEY_COLS
  // per-row-is-one-booking totals below all stay correct; blank for every
  // other type. Format: "1. Item — Qty N x Rate R (GST G%) = Amount".
  "Line Items",
  // Transfer/Cab and Visa detail columns — appended at the end (not inserted
  // among the cols above) to keep every existing column position stable for
  // anyone's downstream sheets. Blank when not applicable to the row's type.
  "Pickup Location",
  "Drop Location",
  "Vehicle Type",
  "Visa Country",
  "Visa Type",
  // Multi-leg flights (Step 4) — appended at the END, same reason as above.
  // Sector / Flight No / Airline keep the flat (outbound, leg-0) values they
  // always carried; these three add the whole trip. Blank for non-flight
  // and legacy (no legs[]) rows. "Legs" is ONE cell per booking, never a
  // row per leg — the money columns and the XLSX TOTALS row stay
  // one-row-per-booking (utils/bookingLegs.ts).
  "Trip Type",
  "Route (all legs)",
  "Legs",
];

// Money column indices (1-based): Quoted=17, Actual=18, Diff=19, GST=20, Base=21, Grand=22
// (shifted +2 by the "Booking Date" (pos 2) and "Ref No." (pos 3) columns)
const MONEY_COLS = [17, 18, 19, 20, 21, 22];

// Mask passport/PAN to last-4 for the admin list view — full plaintext stays
// available on the single-booking detail read (staff need it to service the
// booking) and to SUPERADMIN, but the list/export surface should never hand
// out full numbers to every manualBookings:READ holder. maskTailId itself
// lives in utils/piiMask.ts, shared with TravellerProfile's export route.
function maskPassengerPII(passengers: any[] | undefined): any[] | undefined {
  if (!Array.isArray(passengers)) return passengers;
  return passengers.map((p: any) => ({
    ...p,
    panNo: maskTailId(p?.panNo),
    passportNo: maskTailId(p?.passportNo),
  }));
}

/* ── Passenger passport / PAN: masked unless released (2026-12-24) ────
 *
 * The detail read (and so the edit form) shows them masked unless the
 * caller holds travellerIdentityPII (or is SUPERADMIN) — then in full, with
 * an IdentityAccessLog row. Anyone else with access to the booking opens
 * them with the audited POST /:id/identity-reveal ("Show").
 *
 * A save may send the masks back untouched: restoreMaskedPassengers puts the
 * stored value back where the mask is exactly the stored value's mask (same
 * passenger index, else same name). Any other mask is refused — a mask is
 * never stored, and never silently dropped.
 * ─────────────────────────────────────────────────────────────────────── */
const PASSENGER_ID_FIELDS = ["passportNo", "panNo"] as const;

function passengerIdentityFields(passengers: any[] | undefined): string[] {
  const out = new Set<string>();
  for (const p of passengers ?? []) for (const f of PASSENGER_ID_FIELDS) if (p?.[f]) out.add(f);
  return [...out];
}

export function restoreMaskedPassengers(incoming: any[] | undefined, stored: any[] | undefined): { passengers?: any[]; refused: string[] } {
  if (!Array.isArray(incoming)) return { passengers: incoming, refused: [] };
  const prior = Array.isArray(stored) ? stored : [];
  const refused: string[] = [];
  const passengers = incoming.map((p: any, i: number) => {
    const next = { ...p };
    for (const f of PASSENGER_ID_FIELDS) {
      const v = next[f];
      if (!isMaskedIdentityValue(v)) continue;
      const matches = (s: any) => {
        const real = String(s?.[f] ?? "");
        return !!real && !isMaskedIdentityValue(real) && maskTailId(real) === v;
      };
      const byIndex = matches(prior[i]) ? prior[i] : null;
      const name = String(next?.name ?? "").trim().toLowerCase();
      const byName = byIndex || (name ? prior.find((s: any) => String(s?.name ?? "").trim().toLowerCase() === name && matches(s)) : null);
      if (byName) next[f] = String(byName[f]);
      else refused.push(`passengers[${i}].${f}`);
    }
    return next;
  });
  return { passengers, refused };
}

/** Passengers with passport / PAN masked unless the viewer may see them (logged). */
async function releasePassengerIdentity(req: any, booking: any, surface: string): Promise<{ passengers: any[] | undefined; withheld: boolean }> {
  const fields = passengerIdentityFields(booking?.passengers);
  if (!fields.length) return { passengers: booking?.passengers, withheld: false };
  const viewer = await resolveIdentityViewer(req, { member: null });
  if (viewer.staffIdentityPii) {
    const logged = await recordIdentityAccess(viewer, [{
      basis: viewer.isSuperAdmin ? "SUPERADMIN" : "STAFF_IDENTITY_PII",
      subjectType: "MANUAL_BOOKING",
      subjectId: String(booking._id),
      workspaceId: booking.workspaceId?._id ?? booking.workspaceId ?? null,
      surface,
      fields,
      contextId: String(booking._id),
    }]);
    if (logged) return { passengers: booking.passengers, withheld: false };
  }
  return { passengers: maskPassengerPII(booking.passengers), withheld: true };
}

/** A saved booking for the response, its passenger identity released or masked like GET /:id. */
async function bookingForResponse(req: any, booking: any, surface: string) {
  const plain = typeof booking?.toObject === "function" ? booking.toObject() : booking;
  const identity = await releasePassengerIdentity(req, plain, surface);
  return { ...plain, passengers: identity.passengers };
}

/* ── Internal-money masking ───────────────────────────────────────────
 *
 * WHAT: our cost and our margin. These are Plumtrips' own commercial
 * numbers, not the customer's — the customer's number is what they pay
 * (quotedPrice / grandTotal / gstAmount), and that still ships to everyone.
 *
 * WHY IT IS DONE HERE AND NOT WITH .select() OR A HIDDEN COLUMN: a
 * projection is easy to widen by accident on the next edit, and column
 * visibility is browser state the caller controls outright. Stripping the
 * keys off the outgoing object — exactly how maskPassengerPII already works
 * — means the field is absent from the JSON no matter what the caller asks
 * for. Absent, not zeroed: a 0 is indistinguishable from a real 0 margin.
 *
 * PREDICATE: the tenant gate's own test, verbatim — SuperAdmin, or a HOUSE
 * caller (applyBookingReadGates step 1 uses
 * `!isSuperAdmin && !isHouseCallerContext` to decide who may see other
 * tenants' rows at all). NOTE this is deliberately STRICTER than
 * `permissionScope === "ALL"`: a tenant admin can hold ALL scope within
 * their own workspace (the seeded admin@northwind.local is exactly that)
 * and they are a CUSTOMER — our cost is none of their business. Scope
 * answers "which rows", this answers "which fields", and they are not the
 * same question.
 */
const WITHHELD_PRICING_FIELDS = [
  "supplierCost",
  // actualPrice is supplierCost's twin — the export's "Actual Price" column
  // is literally `actualPrice ?? supplierCost`. Withholding one and not the
  // other would leave the cost on the wire under its other name.
  "actualPrice",
  "markupAmount",
  "profitMargin",
  "basePrice",   // rendered as "Base Profit" in the admin table
  "diff",        // quoted − actual, i.e. the margin by subtraction
] as const;

/**
 * Traveller billing: a bill-to set by Plumtrips staff (source STAFF — a
 * traveller's name and address) and its change history are staff-only. A
 * client caller keeps a bill-to its own booker chose at SBT checkout.
 */
export function stripStaffBillTo<T extends Record<string, any>>(b: T): T {
  const out: any = { ...b };
  delete out.billToHistory;
  if (out.billTo?.source === "STAFF") delete out.billTo;
  return out;
}

export function canSeeBookingInternals(req: any): boolean {
  const ctx = bookingAccessBaseContext(req);
  return Boolean(ctx.isSuperAdmin) || isHouseCallerContext(ctx);
}

/**
 * Returns a copy of the booking with every internal-money field removed —
 * from `pricing` AND from the per-line `lineItems[].actualRate`, which is the
 * same cost expressed one row down and would otherwise walk straight past a
 * pricing-only mask.
 */
export function maskBookingInternals<T extends Record<string, any>>(b: T): T {
  const out: any = { ...b };

  if (out.pricing && typeof out.pricing === "object") {
    const pricing = { ...out.pricing };
    for (const f of WITHHELD_PRICING_FIELDS) delete pricing[f];
    out.pricing = pricing;
  }

  if (Array.isArray(out.lineItems)) {
    out.lineItems = out.lineItems.map((li: any) =>
      li && typeof li === "object" && "actualRate" in li
        ? (({ actualRate, ...rest }) => rest)(li)
        : li,
    );
  }

  return out as T;
}

// One flat cell per booking — see the "Line Items" column comment above.
//
// `includeCost` DEFAULTS TO FALSE, and that default is the safety property:
// this function is shared with the CUSTOMER-facing /api/my-bookings export
// (routes/myBookings.ts), which reads real ManualBooking documents — so the
// two-rate branch below used to print our supplier rate ("cost ₹…") into a
// customer's own downloaded spreadsheet. Only the staff export opts in.
export function formatLineItems(b: any, includeCost = false): string {
  const items: any[] = Array.isArray(b.lineItems) ? b.lineItems : [];
  if (!items.length) return "";
  // Legacy (pre two-rate) bookings keep their original single-rate rendering.
  if (!isNewModelLineItems(items)) {
    return items
      .map((li) => `${li.sNo}. ${li.itemDescription} — Qty ${li.quantity} x ₹${li.rate} (GST ${li.gstPct}%) = ₹${li.amount}`)
      .join(" | ");
  }

  // The supplier rate is shown ONLY when the caller has opted in — i.e. the
  // privileged staff export, whose sheet already carries an "Actual Price"
  // column. The customer-facing invoice never prints it
  // (utils/invoiceLineItems.ts), and neither does the customer export.
  return items
    .map((li) => {
      const cost = includeCost ? `cost ₹${li.actualRate ?? 0}, ` : "";
      return `${li.sNo}. ${li.itemDescription} — Qty ${li.quantity} x ₹${li.quotedRate}` +
        ` (${cost}GST ₹${li.gstAmount ?? 0}) = ₹${li.amount}`;
    })
    .join(" | ");
}

// `redacted` blanks the three internal-money cells rather than letting them
// fall through to their `?? 0` defaults: a 0 in "Actual Price" next to a real
// "Quoted Price" reads as 100% margin, which is a worse answer than an empty
// cell. The row shape (and therefore the column count and the XLSX totals
// row) is identical either way.
/**
 * The client as shown in the list and the export. A booking still on the
 * HOUSE customer for a "Client not registered yet" enquiry reads
 * "<house name> · <prospect company>"; once moved to the real client, just
 * the client (the prospect name stays on the booking for reference).
 */
export function clientLabel(name: string, b: any): string {
  const prospect = String(b?.prospectCompanyName ?? "").trim();
  const ws = String(b?.workspaceId?._id ?? b?.workspaceId ?? "");
  if (!prospect || ws !== HOUSE_CUSTOMER_ID) return name;
  return `${name || "Plumtrips (House)"} · ${prospect}`;
}

function bookingToRow(
  b: any,
  srNo: number,
  wsNameMap: Record<string, string> = {},
  tidMap: Record<string, string> = {},
  redacted = false,
): (string | number | undefined)[] {
  const wsName = clientLabel(
    wsNameMap[String(b.workspaceId?._id ?? b.workspaceId ?? "")] ||
      b.workspaceId?.name || b.workspaceId?.companyName || String(b.workspaceId ?? ""),
    b,
  );
  const invoiceDocDate    = fmtDateDMY(b.invoiceId?.invoiceDate);  // Invoice document's issued date
  const invoiceRaisedDate = fmtDateDMY(b.invoiceRaisedDate);       // booking-level raised date
  const invNo   = b.invoiceId?.invoiceNo ?? "";
  const invStatus = b.invoiceId?.status ?? "";
  const sector  =
    b.sector ||
    (b.itinerary?.origin && b.itinerary?.destination
      ? `${b.itinerary.origin}-${b.itinerary.destination}`
      : b.itinerary?.hotelName || "");
  const paxNames = (b.passengers || []).map((p: any) => p.name).join(" | ");
  const tat = b.requestProcessTAT ? `${b.requestProcessTAT} days` : "";
  const wid = b.workspaceId?.toString() ?? "";
  const firstPaxEmail = String(b.passengers?.[0]?.email || "").toLowerCase();
  const travelerId = firstPaxEmail ? (tidMap[`${wid}:${firstPaxEmail}`] || "") : "";

  return [
    srNo,
    fmtDateDMY(b.bookingDate),
    b.bookingRef ?? "",
    wsName,
    invoiceDocDate,
    invNo,
    b.supplierName ?? "",
    fmtDateDMY(b.reqDate),
    paxNames,
    travelerId,
    // "Booked By": the profile name (services/actorNames.ts), not the email.
    b.bookedBy ? nameOrUnknown(personName(b.bookedBy), b.bookedBy.email) : "",
    b.givenBy ?? "",
    b.type ?? "",
    sector,
    fmtDateDMY(b.travelDate),
    fmtDateDMY(b.returnDate),
    b.pricing?.quotedPrice ?? b.pricing?.sellingPrice ?? 0,
    redacted ? "" : (b.pricing?.actualPrice ?? b.pricing?.supplierCost ?? 0),
    redacted ? "" : (b.pricing?.diff ?? b.pricing?.markupAmount ?? 0),
    b.pricing?.gstAmount ?? 0,
    redacted ? "" : (b.pricing?.basePrice ?? 0),
    b.pricing?.grandTotal ?? b.pricing?.quotedPrice ?? 0,
    b.status ?? "",
    b.subStatus ?? "",
    b.priceBenefits ?? "",
    tat,
    invoiceRaisedDate,
    invStatus,
    invoicePendingDays(b),
    b.bookingWeek ? `Week ${b.bookingWeek}` : "",
    b.bookingMonth ?? "",
    b.itinerary?.flightNo ?? "",
    b.itinerary?.airline ?? "",
    b.itinerary?.trainClass ?? "",
    b.itinerary?.hotelName ?? "",
    b.itinerary?.roomType ?? "",
    b.itinerary?.nights ?? "",
    b.itinerary?.roomCount ?? "",
    b.itinerary?.description ?? "",
    b.supplierPNR ?? "",
    formatLineItems(b, !redacted),
    b.itinerary?.pickupLocation ?? "",
    b.itinerary?.dropLocation ?? "",
    b.itinerary?.vehicleType ?? "",
    b.itinerary?.visaCountry ?? "",
    b.itinerary?.visaType ?? "",
    bookingTripType(b),
    bookingLegRoute(b),
    bookingLegDetail(b),
  ];
}

/* ── Where the booking was authored from ─────────────────────────── */

// PHASE 2 PILOT — this is the FIRST and, for now, the ONLY consumer of the
// location service (Phase 1 shipped dark). Kept local to this route rather
// than promoted into the service: one consumer does not make a shared helper,
// and the timeout below is a decision about BOOKINGS specifically. When a
// second consumer arrives, that is the moment to move it.
//
// A geo lookup must never cost us a booking. Two ways that could happen and
// the two guards for each:
//   throwing  → the whole thing is wrapped; any error degrades to a stamp.
//   hanging   → resolveActorFromRequest awaits a database open, which on a
//               cold start can mean provisioning a 70 MB download. Bounded
//               here so the worst case is a booking with an honest
//               "resolver_timeout" stamp, not a request sat waiting on geo.
const LOCATION_RESOLVE_TIMEOUT_MS = 1500;

async function resolveBookedFromCity(req: any) {
  // Every failure lands as data with a distinct reason — "the resolver broke"
  // must stay distinguishable from "we looked and the database had nothing"
  // (geo_db_unavailable / ip_not_in_db), because they need different fixes.
  const degraded = (reason: string) => ({
    city: null,
    rawCity: null,
    source: "unresolved" as const,
    confidence: 0,
    reason,
    resolvedAt: new Date(),
  });

  let timer: NodeJS.Timeout | undefined;
  try {
    // resolveActorFromRequest also upserts the actor's ActorLocation row —
    // one call, one resolution, both records.
    const outcome = await Promise.race([
      resolveActorFromRequest(req),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), LOCATION_RESOLVE_TIMEOUT_MS);
      }),
    ]);
    if (!outcome) return degraded("resolver_timeout");

    const loc = outcome.location;
    return {
      city: loc.city,
      rawCity: loc.rawCity,
      source: loc.source,
      confidence: loc.confidence,
      reason: loc.reason,
      resolvedAt: new Date(),
    };
  } catch (err: any) {
    // The service contract says this can't happen. If it ever does, the
    // booking still goes through and the row says so.
    console.warn("[ManualBookings] location resolve failed (booking proceeds):", err?.message);
    return degraded("resolver_error");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ── CRUD ────────────────────────────────────────────────────────── */

// POST /api/admin/manual-bookings
//
// CREATE/ATTACH SEQUENCING: attachments[] is EMPTY for every booking at this
// point, always. Files can only be posted to /:id/attachments, which needs
// an id, so the id has to exist first. ManualBookingForm.tsx stages the
// files in the browser, calls this route (as PENDING when files are staged),
// uploads them one-per-request in the same Save click, then PUTs the status
// the user actually asked for. The Flight/Hotel document rule is therefore
// a STATUS gate (attachmentGateError above): this route refuses to create a
// gated type directly in a final status, because nothing can be attached
// yet — and PUT refuses the transition until something is.
//
// POST /api/admin/manual-bookings/enquiry — the same create, for a walk-in /
// phone ENQUIRY logged by staff (ManualBookingForm mode="enquiry", page
// /admin/manual-bookings/log-enquiry). Identical validation and tenant gate,
// plus: always PENDING with no sub status, always a plain MANUAL booking (no
// Book Now link). The lead passenger's phone and email are OPTIONAL
// (2026-11-16 follow-up). The row is tagged metadata.channel =
// "ADMIN_ENQUIRY" HERE, by the route the request came in on — never from the
// body: `metadata` is not in CREATE_BODY_FIELDS, so no client can set or
// spoof the tag on either route.
export const ADMIN_ENQUIRY_CHANNEL = "ADMIN_ENQUIRY";
export const ENQUIRY_LEAD_NAME_REQUIRED = "Lead passenger name is required";
//
// "Client not registered yet": body.clientNotRegistered === true saves the
// enquiry under the HOUSE customer and REQUIRES body.prospectCompanyName,
// stored on the booking. prospectCompanyName is read HERE only — it is in
// neither CREATE_BODY_FIELDS nor UPDATE_BODY_FIELDS, so POST / and PUT /:id
// can never write it. Moving the booking to the real client later is
// POST /:id/move-client.
export const PROSPECT_COMPANY_REQUIRED = "Company name is required when the client is not registered yet";
export const PROSPECT_COMPANY_MAX = 200;

router.post("/", requirePermission("manualBookings", "WRITE"), (req: any, res: any) => createBooking(req, res, false));
router.post("/enquiry", requirePermission("manualBookings", "WRITE"), (req: any, res: any) => createBooking(req, res, true));

/**
 * Duplicate PNR guard (spec §3.4) for create / PUT. `refusal` = the 409 body
 * to send; `ack` = the record to store when the operator saved anyway
 * (body.acknowledgeSbtDuplicate === true). Neither = no match.
 */
async function sbtDuplicateCheck(
  req: any,
  pnr: unknown,
  travelDate: unknown,
  excludeBookingId?: unknown,
): Promise<{ refusal?: ReturnType<typeof duplicateResponse>; ack?: Record<string, unknown> }> {
  if (!String(pnr ?? "").trim()) return {};
  const matches = await findSbtPnrMatches(pnr, { travelDate, excludeBookingId });
  if (!matches.length) return {};
  if (req.body?.acknowledgeSbtDuplicate !== true) return { refusal: duplicateResponse(matches) };
  return {
    ack: {
      at: new Date(),
      by: req.user?._id,
      byName: req.user?.name || req.user?.email || undefined,
      matches,
    },
  };
}

async function createBooking(req: any, res: any, enquiry: boolean) {
  try {
    const attErr = rejectClientAttachments(req.body);
    if (attErr) return res.status(400).json({ error: attErr });

    const body = pickBookingBody(req.body, "create");
    {
      const { refused } = restoreMaskedPassengers(body.passengers, []);
      if (refused.length) return res.status(400).json({ error: MASKED_IDENTITY_MESSAGE, code: MASKED_IDENTITY_CODE, fields: refused });
    }
    let prospectCompanyName: string | undefined;

    if (enquiry) {
      const asked = String(body.status || "PENDING").toUpperCase();
      if (asked !== "PENDING") {
        return res.status(400).json({ error: "An enquiry is always logged as Pending", code: "ENQUIRY_STATUS" });
      }
      if (String(body.source || "MANUAL").toUpperCase() !== "MANUAL" || String(body.sourceBookingId ?? "").trim()) {
        return res.status(400).json({ error: "An enquiry can't be linked to a request — use Book Now for that", code: "ENQUIRY_SOURCE" });
      }
      body.status = "PENDING";
      body.subStatus = "";
      body.source = "MANUAL";
      delete body.sourceBookingId;
      // Phone / email are optional; the lead passenger's NAME is not (the
      // shared validator doesn't check it, and the model accepts "  ").
      const lead = Array.isArray(body.passengers) ? body.passengers[0] : null;
      if (!String(lead?.name ?? "").trim()) {
        return res.status(400).json({ error: ENQUIRY_LEAD_NAME_REQUIRED, details: [ENQUIRY_LEAD_NAME_REQUIRED] });
      }
      if (req.body?.clientNotRegistered === true) {
        const company = String(req.body?.prospectCompanyName ?? "").trim();
        if (!company) {
          return res.status(400).json({ error: PROSPECT_COMPANY_REQUIRED, details: [PROSPECT_COMPANY_REQUIRED], code: "PROSPECT_COMPANY_REQUIRED" });
        }
        if (company.length > PROSPECT_COMPANY_MAX) {
          return res.status(400).json({ error: `Company name is too long (max ${PROSPECT_COMPANY_MAX})`, code: "PROSPECT_COMPANY_TOO_LONG" });
        }
        if (body.workspaceId && String(body.workspaceId) !== HOUSE_CUSTOMER_ID) {
          return res.status(400).json({ error: "A client that isn't registered yet is saved under Plumtrips (House)", code: "PROSPECT_NOT_HOUSE" });
        }
        body.workspaceId = HOUSE_CUSTOMER_ID;
        prospectCompanyName = company;
      }
    }

    // Assign Person must be Manual Bookings staff (services/assignableUsers.ts).
    const assigneeErr = await assigneeChangeError(body.assignPerson);
    if (assigneeErr) return res.status(400).json({ error: assigneeErr, code: "ASSIGNEE_NOT_ALLOWED" });

    // TENANT GATE ON CREATE — the same predicate every read/update runs,
    // applied to the booking-to-be. A caller may only create for a customer
    // whose existing bookings they could open: HOUSE staff and SuperAdmin
    // for anyone, everyone else only their own tenant (either id-space).
    // Modelled as "the caller is this row's creator", so scope is moot — the
    // tenant check is what decides.
    if (!body.workspaceId || !mongoose.isValidObjectId(body.workspaceId)) {
      return res.status(400).json({ error: "workspaceId is required" });
    }
    const accessCtx = await bookingAccessContextFromReq(req);
    const prospective = {
      workspaceId: String(body.workspaceId),
      createdBy: accessCtx.callerId,
      assignPerson: undefined,
      assignmentStatus: undefined,
    };
    if (!canAccessBooking(accessCtx, prospective, "WRITE")) {
      return res.status(403).json({ success: false, message: "Not found" });
    }

    const source = String(body.source || "MANUAL").toUpperCase();
    if (!CLIENT_CREATABLE_SOURCES.includes(source)) {
      return res.status(400).json({ error: `source must be one of: ${CLIENT_CREATABLE_SOURCES.join(", ")}` });
    }
    const status = String(body.status || "PENDING").toUpperCase();
    if (!CLIENT_SETTABLE_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${CLIENT_SETTABLE_STATUSES.join(", ")}` });
    }

    // Book Now: the request this booking is for (checked below).
    const linkedRid = source === "ADMIN_QUEUE" && body.sourceBookingId ? String(body.sourceBookingId) : "";
    const linked: any = linkedRid && mongoose.isValidObjectId(linkedRid)
      ? await ApprovalRequest.findById(linkedRid).select("customerId meta.source stage adminState cartItems.itemKey cartItems.type project").lean()
      : null;
    // A partner lead case's booking (writes case history rows below).
    const isPartnerBooking = !!linked && isPartnerLeadCase(linked) && String(linked.customerId || "") === String(body.workspaceId);

    // A Not Contactable lead needs only the basics (utils/ncLead.ts); every
    // other status gets the full rule set with supplier / given by / hotel
    // check-out gated on status — optional at Pending / WIP, required at
    // Confirmed (utils/bookingStatusGate.ts; every booking, not only partner).
    // Flights also need each leg's departure time (or "Unknown") on the move
    // into Done — utils/departTimeGate.ts (Travel Spend Phase B).
    const vErrors = isNcLead(status, body.subStatus)
      ? ncLeadRequiredErrors({ ...body, status })
      : [
          ...statusGatedRequiredErrors(validateBookingRequired(body), { ...body, status }),
          ...departTimeGateErrors({ ...body, status }),
        ];
    if (vErrors.length) {
      return res.status(400).json({ error: vErrors.join("; "), details: vErrors });
    }

    // Book Now: a booking for an approval request is for THAT request's
    // customer — the Client is locked to it, and an unknown request is refused
    // rather than silently booked unlinked.
    if (linkedRid) {
      if (!linked) return res.status(400).json({ error: "The approval request for this booking was not found", code: "REQUEST_NOT_FOUND" });
      if (String(linked.customerId || "") !== String(body.workspaceId)) {
        return res.status(400).json({ error: "The client must be the request's company", code: "CLIENT_MISMATCH" });
      }
      // Which requested service this booking covers (§25 F): one of the request's own.
      const itemErr = sourceItemKeyError(linked, body.sourceItemKey);
      if (itemErr) return res.status(400).json(itemErr);
      // One booking per request, unless another one is asked for on purpose
      // ("+ Add another booking": additional: true) — a second Book Now click
      // opens the existing booking instead (409 names it). A booked request
      // takes a new booking only on purpose too.
      if (req.body?.additional !== true) {
        const existing = await requestBookingSummaries(linkedRid);
        const booked = String(linked.stage || "").toUpperCase() === "COMPLETED" || String(linked.adminState || "") === "done";
        if (existing.length || booked) {
          return res.status(409).json({
            error: existing.length
              ? "This request already has a booking — open it, or add another booking on purpose."
              : "This request is already booked — add another booking on purpose to continue.",
            code: "BOOKING_EXISTS",
            bookings: existing,
          });
        }
      }
    }

    // No row exists yet, so attachments[] is [] by construction — a gated
    // type asking to be born CONFIRMED is refused here, before any write.
    const gateErr = attachmentGateError(null, { ...body, source, status, attachments: [] });
    if (gateErr) return res.status(400).json({ error: gateErr, code: "ATTACHMENT_REQUIRED" });

    // Duplicate guard (spec §3.4): the PNR is already an SBT booking.
    const dup = await sbtDuplicateCheck(req, body.supplierPNR, body.travelDate);
    if (dup.refusal) return res.status(409).json(dup.refusal);

    const bookedFromCity = await resolveBookedFromCity(req);

    const booking = await ManualBooking.create({
      ...body,
      source,
      status,
      bookedBy: req.user._id,
      sourceBookingId: body.sourceBookingId || undefined,
      createdBy: String(req.user._id || req.user.id || req.user.sub),
      createdByEmail: req.user.email,
      // Demo Platform — booking authored under impersonation
      isDemo: req.user?.isDemoUser === true,
      createdByDemoUser: req.user?.isDemoUser === true,
      // AFTER the spread on purpose: this is derived from the connection, and
      // a client-supplied bookedFromCity must never be able to win.
      bookedFromCity,
      // Set by the route, never by the body (metadata isn't whitelisted).
      ...(enquiry ? { metadata: { channel: ADMIN_ENQUIRY_CHANNEL, loggedAt: new Date() } } : {}),
      // Enquiry route only (see PROSPECT_COMPANY_REQUIRED above).
      ...(prospectCompanyName ? { prospectCompanyName } : {}),
      ...(dup.ack ? { duplicateAck: dup.ack } : {}),
      // Book Now: the request's workspace project (cstep-config-audit §8), for
      // spend by project — from the request, never the body.
      ...(linked?.project?.projectId
        ? { project: { projectId: linked.project.projectId, code: linked.project.code || "", name: linked.project.name || "" } }
        : {}),
    });

    // Task automation hook for pending bookings
    if ((booking as any).status === "PENDING" && (booking as any).workspaceId) {
      triggerTaskAutomation("booking.created_pending", {
        workspaceId: String((booking as any).workspaceId),
        entityType: "BOOKING",
        entityId: booking._id as any,
        entityRef: (booking as any).bookingRef,
        ownerId: req.user._id,
        variables: { bookingRef: (booking as any).bookingRef || "" },
      }).catch(() => {});
    }

    // Book Now: the linked request moves to "Booking in progress" (or Booked).
    const requestSync = await syncRequestFromManualBooking(booking, req.user);
    if (isPartnerBooking) await recordPartnerBookingStatus(booking, null, req.user);

    res.status(201).json({ ok: true, booking, requestSync });
  } catch (err: any) {
    console.error(enquiry ? "[ManualBookings POST /enquiry]" : "[ManualBookings POST]", err.message);
    res.status(500).json({ error: err.message });
  }
}

// GET /api/admin/manual-bookings/by-request/:requestId — the live Book Now
// bookings of one approval request (summary: id, ref, type, status), oldest
// first; the booking form opened from the queue offers "Open existing
// booking" from it. Only bookings the caller may open are listed.
router.get("/by-request/:requestId", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const rid = String(req.params.requestId || "");
    if (!mongoose.isValidObjectId(rid)) return res.status(400).json({ error: "Invalid request id" });
    const rows = (await bookingsByRequest([rid], "workspaceId createdBy assignPerson assignmentStatus")).get(rid) || [];
    const ctx = await bookingAccessContextFromReq(req);
    res.json({ ok: true, bookings: rows.filter((b) => canAccessBooking(ctx, b, "READ")).map(requestBookingSummary) });
  } catch (err: any) {
    console.error("[ManualBookings by-request]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/manual-bookings/partner-options — the "More filters"
// Partner list: every workspace with a partner link, so a new partner shows
// up as soon as its first link is made.
router.get("/partner-options", requirePermission("manualBookings", "READ"), async (_req: any, res: any) => {
  try {
    res.json({ ok: true, partners: await partnerFilterOptions() });
  } catch (err: any) {
    console.error("[ManualBookings partner-options]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/manual-bookings
router.get("/", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(200, parseInt(req.query.limit) || 25);
    const filter = buildSearchFilter(req.query, req.user);

    // Tenant + own-scope + soft-delete gates — shared verbatim with GET /export
    // (see applyBookingReadGates above), which previously had none of them.
    await applyBookingReadGates(req, filter);

    // Bug 3 fix: resolve invoice number to booking invoiceId
    if (req.query.invoiceNo) await applyInvoiceFilter(filter, req.query.invoiceNo);
    // Partner (More filters): that partner's partner-lead bookings only.
    if (req.query.partner) await applyPartnerFilter(filter, req.query.partner);
    // Reserved invoice number (the /admin/invoices "reserved" chip links here).
    if (req.query.reservedNumber === "1") await applyReservedNumberFilter(filter);

    const [docs, total, statsAgg] = await Promise.all([
      ManualBooking.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("bookedBy", "name email")
        .populate("workspaceId", "name companyName")
        .populate("invoiceId", "invoiceNo status")
        // Assignee display name for the list's "Assigned to" column. The
        // denormalised ManualBooking.assignPersonName is declared on the model
        // and read by GET /assignees, but NOTHING in this codebase ever writes
        // it — it is null on every row — so the column has to resolve the name
        // through the ref. Projected to `name` ALONE and nothing else: this
        // list is reachable by any manualBookings:READ holder, so a broader
        // projection here would hand out staff email addresses (and, on a User
        // doc, far worse) to callers who were only asking who owns a booking.
        .populate("assignPerson", "name")
        .lean(),
      ManualBooking.countDocuments(filter),
      // Bug 4 fix: aggregate over the full filtered set, not just the current page.
      // Six-metric financial summary — identical formulas to /admin/reports so both
      // pages show the same numbers for the same dataset. grandTotal is always the
      // full GST-inclusive client payment (see ManualBooking pre-save hook), so
      // netSales = grandTotal − gstAmount = sell-ex-GST in both GST modes.
      //
      // The stat strip counts by the shared rule (utils/bookingMetrics.ts):
      // CONFIRMED + INVOICED unless the status filter is set, and never a
      // deleted row — even with Show Deleted on (the list still shows them).
      ManualBooking.aggregate([
        { $match: statsFilter(filter) },
        { $group: {
          _id: null,
          bookingCount:    { $sum: 1 },
          grossSales:      { $sum: { $ifNull: [ "$pricing.grandTotal",
                             { $ifNull: [ "$pricing.totalWithGST", "$pricing.quotedPrice" ] } ] } },
          gstPayable:      { $sum: "$pricing.gstAmount" },
          netProfit:       { $sum: "$pricing.basePrice" },
          // Confirmed, not yet invoiced.
          pendingInvoices: { $sum: { $cond: [{ $eq: ["$status", "CONFIRMED"] }, 1, 0] } },
        }},
      ]),
    ]);

    const aggStats = statsAgg[0] ?? { bookingCount: 0, grossSales: 0, gstPayable: 0, netProfit: 0, pendingInvoices: 0 };
    const grossSales = aggStats.grossSales ?? 0;
    const gstPayable = aggStats.gstPayable ?? 0;
    const netProfit  = aggStats.netProfit  ?? 0;
    const netSales   = grossSales - gstPayable;
    const avgMargin  = netSales > 0 ? parseFloat(((netProfit / netSales) * 100).toFixed(2)) : 0;

    // Resolve client names from Customer collection
    // (ManualBooking.workspaceId stores Customer._id, not CustomerWorkspace._id)
    const wsIds = [...new Set(
      docs.map((b: any) => String(b.workspaceId?._id ?? b.workspaceId ?? "")).filter(Boolean), // populated → its _id
    )];
    const customers = await Promise.all(
      wsIds.map((id) =>
        Customer.findById(id).select("legalName name companyName").lean().catch(() => null),
      ),
    );
    const clientNameMap: Record<string, string> = {};
    customers.filter(Boolean).forEach((c: any) => {
      clientNameMap[c._id.toString()] = c.legalName || c.name || c.companyName || "";
    });

    // Re-derived here purely for the PII-masking decision below. It used to
    // be a by-product of the gate assembly that now lives in
    // applyBookingReadGates; this response-shaping concern is separate from
    // access filtering, so it names its own dependency rather than relying on
    // a variable left behind by the gates.
    const accessCtx = await bookingAccessContextFromReq(req);
    const seeInternals = canSeeBookingInternals(req);

    // "Created by" as a profile name (never an id; the email only as a hover):
    // one user lookup for the page (services/actorNames.ts).
    const creatorNames = await userNames(docs.flatMap((b: any) => [b.createdBy, b.createdByEmail]));

    const enriched = docs.map((b: any) => {
      const row = {
        ...b,
        clientName: clientLabel(clientNameMap[String(b.workspaceId?._id ?? b.workspaceId ?? "")] || "", b),
        createdByName: nameOrUnknown(
          creatorNames.get(String(b.createdBy || "")),
          creatorNames.get(String(b.createdByEmail || "").toLowerCase()),
          b.createdByEmail,
        ),
        invoicePendingDays: invoicePendingDays(b),
        // panNo/passportNo masked to last-4 unless the caller is SUPERADMIN —
        // this list is reachable by any manualBookings:READ holder, not just
        // the staff actually servicing the booking (see docs/audits/
        // traveller-profiles-scoping.md §4.2).
        // Masked for everyone, SUPERADMIN included (2026-12-24): the full
        // values open per booking, logged (GET /:id, POST /:id/identity-reveal).
        passengers: maskPassengerPII(b.passengers),
      };
      // Cost/margin stripped for anyone outside HOUSE — see the mask's own
      // doc comment. Done last so it also covers anything spread in above.
      return seeInternals ? row : stripStaffBillTo(maskBookingInternals(row));
    });

    res.json({
      ok: true,
      docs: enriched,
      total,
      page,
      pages: Math.ceil(total / limit),
      stats: {
        grossSales,
        netSales,
        gstPayable,
        // netProfit is Σ pricing.basePrice and avgMargin is derived from it —
        // the same internal numbers the row mask strips, re-exposed in
        // aggregate. Masking the rows and leaving these would hand over the
        // margin for the whole filtered set in one field.
        netProfit: seeInternals ? netProfit : 0,
        bookingCount:    aggStats.bookingCount ?? 0,
        avgMargin: seeInternals ? avgMargin : 0,
        pendingInvoices: aggStats.pendingInvoices,
      },
    });
  } catch (err: any) {
    console.error("[ManualBookings GET list]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/manual-bookings/export
router.get("/export", requirePermission("manualBookings", "FULL"), async (req: any, res: any) => {
  try {
    const filter = buildSearchFilter(req.query, req.user);
    // LEAK 2: this handler used to stop here. Same three gates as the list —
    // without them, anything hidden from the list was still downloadable from
    // the export, cost and margin columns included.
    await applyBookingReadGates(req, filter);
    if (req.query.invoiceNo) await applyInvoiceFilter(filter, req.query.invoiceNo);
    if (req.query.partner) await applyPartnerFilter(filter, req.query.partner);
    const format = req.query.format === "xlsx" ? "xlsx" : "csv";
    const docs = await ManualBooking.find(filter)
      .sort({ createdAt: -1 })
      .populate("bookedBy", "firstName lastName name email")
      .populate("workspaceId", "name companyName")
      .populate("invoiceId", "invoiceNo status invoiceDate")
      .lean();

    // Build workspace name map via Customer (has legalName / companyName / name)
    const wsIds = [...new Set(
      docs.map((b: any) => String(b.workspaceId?._id ?? b.workspaceId ?? "")).filter(Boolean), // populated → its _id
    )];
    const customers = await Promise.all(
      wsIds.map((id) => Customer.findById(id).lean().catch(() => null)),
    );
    const wsNameMap: Record<string, string> = {};
    customers.filter(Boolean).forEach((c: any) => {
      wsNameMap[c._id.toString()] = c.legalName || c.companyName || c.name || "";
    });

    // Build travelerIdMap: "workspaceId:email" → travelerId
    const tidEntries: Array<{ customerId: string; email: string }> = [];
    for (const b of docs) {
      const wid = (b as any).workspaceId?.toString() ?? "";
      for (const p of ((b as any).passengers || [])) {
        if (p.email && wid) tidEntries.push({ customerId: wid, email: String(p.email).toLowerCase() });
      }
    }
    const tidMap: Record<string, string> = {};
    if (tidEntries.length > 0) {
      const memberDocs = await CustomerMember.find({
        $or: tidEntries.map((e) => ({ customerId: e.customerId, email: e.email })),
      })
        .select("customerId email travelerId")
        .lean();
      for (const m of memberDocs) {
        const key = `${(m as any).customerId}:${String((m as any).email).toLowerCase()}`;
        tidMap[key] = String((m as any).travelerId || "");
      }
    }

    // Same predicate, same strip as the list handler — the export is just
    // another read of the same rows, and before the gates landed it was the
    // easier of the two to walk off with.
    const seeInternals = canSeeBookingInternals(req);
    const redacted = !seeInternals;

    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", 'attachment; filename="bookings-export.csv"');

      res.write(csvRow(BOOKING_COLUMNS));
      docs.forEach((b, idx) => {
        res.write(csvRow(bookingToRow(b, idx + 1, wsNameMap, tidMap, redacted)));
      });
      res.end();
      return;
    }

    // XLSX
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Bookings");

    // Freeze header row
    sheet.views = [{ state: "frozen", ySplit: 1 }];

    const headerRow = sheet.addRow(BOOKING_COLUMNS);
    headerRow.font = { bold: true };
    headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8EAF0" } };

    // Column widths (49 cols: Booking Date at pos 2, Ref No. at pos 3, Traveler ID after Pax Name;
    // cols 32-40 are the appended per-type detail columns; col 41 is Line Items;
    // cols 42-46 are the Transfer/Cab + Visa detail columns appended after that;
    // cols 47-49 are Trip Type / Route (all legs) / Legs)
    const colWidths = [7, 14, 16, 22, 14, 18, 16, 12, 28, 14, 22, 16, 10, 18, 14, 14, 14, 14, 12, 10, 12, 14, 12, 22, 25, 20, 14, 14, 16, 12, 16, 16, 16, 12, 24, 18, 9, 8, 30, 22, 40, 20, 20, 16, 16, 16, 12, 24, 60];
    colWidths.forEach((width, i) => {
      sheet.getColumn(i + 1).width = width;
    });

    // Money columns number format
    MONEY_COLS.forEach((ci) => {
      sheet.getColumn(ci).numFmt = "#,##0.00";
    });

    const totals: Record<number, number> = {};
    MONEY_COLS.forEach((ci) => { totals[ci] = 0; });

    // Every row is listed; only the rows that count (utils/bookingMetrics.ts)
    // are totalled — same rule as the list's stat strip.
    const statusFiltered = filter.status !== undefined;
    docs.forEach((b, idx) => {
      const row = bookingToRow(b, idx + 1, wsNameMap, tidMap, redacted);
      sheet.addRow(row);
      if (!countsInMetrics(b, statusFiltered)) return;
      MONEY_COLS.forEach((ci) => {
        totals[ci] = (totals[ci] || 0) + (Number(row[ci - 1]) || 0);
      });
    });

    // Totals row
    const totalsRow: (string | number)[] = BOOKING_COLUMNS.map(() => "");
    totalsRow[0] = "TOTALS";
    MONEY_COLS.forEach((ci) => { totalsRow[ci - 1] = totals[ci]; });
    const tRow = sheet.addRow(totalsRow);
    tRow.font = { bold: true };
    tRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF3CD" } };

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader("Content-Disposition", 'attachment; filename="bookings-export.xlsx"');

    await workbook.xlsx.write(res);
    res.end();
  } catch (err: any) {
    console.error("[ManualBookings EXPORT]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── SBT Queue = the link repair view (spec §3.1, P1) ─────────────── */

// GET /api/admin/manual-bookings/sbt-queue
//
// Confirmed SBT flights and hotels with NO linked Manual Booking: the ones
// automatic linking has not (yet) covered — switched off, a link failure, or
// made before the switch went on. Linked bookings (sbtLink, or an old import
// row: source SBT + sourceBookingId) are left out. Each row carries the last
// link error and attempt count when there were any. Test and demo bookings
// never appear; cancelled / pending / held ones are not sales and can't be
// linked (POST /import-from-sbt refuses them).
router.get("/sbt-queue", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const live = { status: "CONFIRMED", isDemo: { $ne: true }, isTest: { $ne: true } };
    const [flights, hotels] = await Promise.all([
      SBTBooking.find(live).sort({ createdAt: -1 }).limit(500).lean(),
      SBTHotelBooking.find(live).sort({ createdAt: -1 }).limit(500).lean(),
    ]);

    const allIds = [...flights, ...hotels].map((b: any) => b._id);
    const linkedRows: any[] = allIds.length
      ? await ManualBooking.find({
          $or: [
            { "sbtLink.bookingId": { $in: allIds } },
            { sourceBookingId: { $in: allIds }, source: { $in: ["SBT", "SBT_AUTO"] } },
          ],
        }).select("sbtLink.bookingId sourceBookingId").lean()
      : [];
    const linked = new Set(linkedRows.map((m) => String(m.sbtLink?.bookingId ?? m.sourceBookingId)));
    const open = (b: any) => !linked.has(String(b._id));
    const openFlights = (flights as any[]).filter(open);
    const openHotels = (hotels as any[]).filter(open);

    // CustomerWorkspace → Customer, for the client name and Customer._id. The
    // HOUSE workspace's client is the house customer (services/sbtManualLink.ts
    // clientFor): its CustomerWorkspace.customerId names another Customer.
    const cwsIds = [...openFlights, ...openHotels].map((b: any) => b.workspaceId).filter(Boolean);
    const cwsDocs: any[] = await CustomerWorkspace.find({ _id: { $in: cwsIds } }).select("customerId name companyName").lean();
    const cwsMap = new Map(cwsDocs.map((c) => [String(c._id), String(c._id) === HOUSE_WORKSPACE_ID ? { ...c, customerId: HOUSE_CUSTOMER_ID } : c]));
    const customerIds = [...cwsMap.values()].map((c: any) => c.customerId).filter((id: any) => id && mongoose.Types.ObjectId.isValid(String(id)));
    const customerDocs: any[] = await Customer.find({ _id: { $in: customerIds } }).select("legalName name companyName").lean();
    const customerMap = new Map(customerDocs.map((c) => [String(c._id), c.legalName || c.name || c.companyName || ""]));

    const client = (b: any) => {
      const cws: any = cwsMap.get(String(b.workspaceId));
      const customerId = cws?.customerId ? String(cws.customerId) : "";
      return {
        workspaceId: customerId || String(b.workspaceId || ""),
        clientName: (customerId && customerMap.get(customerId)) || cws?.companyName || cws?.name || "",
      };
    };
    const linkState = (b: any) => ({
      alreadyImported: false,
      linkError: b.manualLinkError || null,
      linkAttempts: Number(b.manualLinkAttempts) || 0,
      linkAttemptAt: b.manualLinkAttemptAt || null,
    });

    const items = [
      ...openFlights.map((b: any) => ({
        _id: String(b._id),
        sourceType: "SBT",
        bookingType: "FLIGHT",
        bookingRef: b.pnr || b.bookingId || "",
        route: `${b.origin?.city || ""} → ${b.destination?.city || ""}`,
        passengerName: `${b.passengers?.[0]?.firstName || ""} ${b.passengers?.[0]?.lastName || ""}`.trim(),
        travelDate: b.departureTime || "",
        quotedPrice: b.totalFare || b.displayAmount || 0,
        status: b.status,
        ...client(b),
        ...linkState(b),
      })),
      ...openHotels.map((b: any) => ({
        _id: String(b._id),
        sourceType: "SBT",
        bookingType: "HOTEL",
        bookingRef: b.confirmationNo || b.bookingRefNo || b.bookingId || "",
        route: b.hotelName || b.cityName || "",
        passengerName: `${b.guests?.[0]?.FirstName || ""} ${b.guests?.[0]?.LastName || ""}`.trim(),
        travelDate: b.checkIn || "",
        quotedPrice: b.totalFare || b.displayAmount || 0,
        status: b.status,
        ...client(b),
        ...linkState(b),
      })),
    ].sort((a, b) => new Date(b.travelDate).getTime() - new Date(a.travelDate).getTime());

    res.json({ items, total: items.length });
  } catch (err: any) {
    console.error("[ManualBookings sbt-queue]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/manual-bookings/pnr-check?pnr=&travelDate=&bookingId=
// The form's inline duplicate warning (spec §3.4) — the same matches the
// create / PUT guard would refuse with. bookingId = the booking being edited.
router.get("/pnr-check", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const matches = await findSbtPnrMatches(req.query.pnr, {
      travelDate: req.query.travelDate,
      excludeBookingId: req.query.bookingId,
    });
    res.json({ ok: true, matches, code: matches.length ? SBT_PNR_DUPLICATE : null });
  } catch (err: any) {
    console.error("[ManualBookings pnr-check]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Markup Analysis ──────────────────────────────────────────────── */

// POST /api/admin/manual-bookings/markup-analysis
router.post("/markup-analysis", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const { workspaceId, clientId, type, route, actualPrice, quotedPrice } = req.body as {
      workspaceId: string; clientId?: string; type: string;
      route?: string; actualPrice: number; quotedPrice: number;
    };

    const INSUFFICIENT: any = {
      verdict: "INSUFFICIENT_DATA", currentMarkupPct: 0, median: null,
      p25: null, p75: null, sampleSize: 0, confidence: 0,
      comparisonScope: "none",
      message: "Insufficient historical data to evaluate this markup.",
    };

    if (!workspaceId || !type || !(actualPrice > 0)) return res.json(INSUFFICIENT);

    const currentMarkupPct = parseFloat((((quotedPrice - actualPrice) / actualPrice) * 100).toFixed(2));

    const docs = await ManualBooking.aggregate([
      {
        $match: {
          workspaceId: new mongoose.Types.ObjectId(workspaceId),
          type,
          "pricing.actualPrice": { $gt: 0 },
          // CONFIRMED + INVOICED, not deleted, demo side (utils/bookingMetrics.ts).
          ...countedBookingMatch(req.user),
        },
      },
      {
        $project: {
          workspaceId: 1,
          origin: "$itinerary.origin",
          destination: "$itinerary.destination",
          hotelName: "$itinerary.hotelName",
          actualPrice: "$pricing.actualPrice",
          quotedPrice: "$pricing.quotedPrice",
        },
      },
    ]);

    function docRoute(origin: string, dest: string, hotelName: string): string {
      if (type === "FLIGHT") {
        const o = (origin || "").trim().toUpperCase();
        const d = (dest || "").trim().toUpperCase();
        return o && d ? `${o}-${d}` : "";
      }
      if (type === "HOTEL") return (dest || hotelName || "").trim() || "—";
      return "";
    }

    const enriched = docs.map((d: any) => ({
      wsId: d.workspaceId?.toString(),
      computedRoute: docRoute(d.origin || "", d.destination || "", d.hotelName || ""),
      markupPct: parseFloat((((d.quotedPrice - d.actualPrice) / d.actualPrice) * 100).toFixed(2)),
    }));

    const MIN = 10;
    const incomingRoute = (route || "").trim();
    const effectiveClientId = (clientId || workspaceId).toString();

    type ScopeKey = "client_route_type" | "route_type" | "type" | "none";
    let samples: number[] = [];
    let scope: ScopeKey = "none";

    if (incomingRoute) {
      const tierA = enriched.filter((d: any) => d.wsId === effectiveClientId && d.computedRoute === incomingRoute);
      if (tierA.length >= MIN) { samples = tierA.map((d: any) => d.markupPct); scope = "client_route_type"; }

      if (!samples.length) {
        const tierB = enriched.filter((d: any) => d.computedRoute === incomingRoute);
        if (tierB.length >= MIN) { samples = tierB.map((d: any) => d.markupPct); scope = "route_type"; }
      }
    }

    if (!samples.length && enriched.length >= MIN) {
      samples = enriched.map((d: any) => d.markupPct);
      scope = "type";
    }

    if (!samples.length) {
      return res.json({ ...INSUFFICIENT, currentMarkupPct, sampleSize: enriched.length });
    }

    const sorted = [...samples].sort((a, b) => a - b);
    const n = sorted.length;
    function pct(p: number): number {
      const idx = (p / 100) * (n - 1);
      const lo = Math.floor(idx), hi = Math.ceil(idx);
      if (lo === hi) return parseFloat(sorted[lo].toFixed(2));
      return parseFloat((sorted[lo] + (idx - lo) * (sorted[hi] - sorted[lo])).toFixed(2));
    }

    const p25 = pct(25), median = pct(50), p75 = pct(75);
    const sampleSize = n;
    const confidence = Math.min(95, 50 + sampleSize * 5);

    let verdict: "NORMAL" | "HIGH" | "LOW";
    if (currentMarkupPct < p25) verdict = "LOW";
    else if (currentMarkupPct > p75) verdict = "HIGH";
    else verdict = "NORMAL";

    const message =
      verdict === "HIGH" ? "Markup is higher than typical (above the 75th percentile of past bookings)."
      : verdict === "LOW" ? "Markup is lower than typical (below the 25th percentile of past bookings)."
      : scope === "client_route_type" ? "Markup is within the normal range for this client and route."
      : scope === "route_type" ? "Markup is within the normal range for this route."
      : "Markup is within the normal range for this service type.";

    res.json({ verdict, currentMarkupPct, median, p25, p75, sampleSize, confidence, comparisonScope: scope, message });
  } catch (err: any) {
    console.error("[ManualBookings markup-analysis]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Excel Import Template ────────────────────────────────────────── */

// GET /api/admin/manual-bookings/import-template
router.get("/import-template", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Bookings");
    ws.views = [{ state: "frozen", ySplit: 1 }];

    const headers = [
      "type", "clientName", "clientGSTIN", "source", "bookingDate",
      "travelDate", "returnDate",
      "origin", "destination", "flightNo", "airline", "trainClass",
      "hotelName", "roomType", "roomCount", "description",
      "passengerName", "passengerType",
      "phone", "pan",
      "actualPrice", "quotedPrice", "gstMode", "gstPercent",
      "supplierName", "supplierPNR", "notes",
    ];

    const hRow = ws.addRow(headers);
    hRow.font = { bold: true };
    hRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE8EAF0" } };

    ws.addRow([
      "FLIGHT", "Acme Corp", "", "MANUAL", "01-04-2025",
      "10-04-2025", "",
      "DEL", "BOM", "6E123", "IndiGo", "",
      "", "", "", "",
      "Nandurka Ravi Kumar // Arun Joseph", "ADULT",
      "9999999999 // 8888888888", "ABCDE1234F // FGHIJ5678K",
      "8000", "9500", "ON_MARKUP", "18",
      "IndiGo", "ABCDEF", "Sample notes",
    ]);

    [14, 24, 20, 12, 14, 14, 14, 8, 8, 10, 14, 10, 20, 14, 10, 22, 22, 12, 16, 14, 12, 12, 12, 12, 18, 14, 28]
      .forEach((w, i) => { ws.getColumn(i + 1).width = w; });

    const instr = wb.addWorksheet("Instructions");
    instr.addRow(["Field", "Required", "Notes"]);
    ([
      ["type", "YES", "FLIGHT, HOTEL, VISA, TRANSFER, OTHER, CAB, FOREX, ESIM, HOLIDAYS, EVENTS, DUMMY_FLIGHT, DUMMY_HOTEL, TRAIN, FLIGHT_RESCHEDULE, TROPHY, GIFT, STATIONERY"],
      ["clientName", "YES (or clientGSTIN)", "Must match an existing client's company or legal name"],
      ["clientGSTIN", "YES (or clientName)", "Alternative client lookup by GST number"],
      ["source", "NO", "MANUAL (default), SBT, ADMIN_QUEUE"],
      ["bookingDate", "NO", "DD-MM-YYYY. Defaults to today."],
      ["travelDate", "YES", "DD-MM-YYYY"],
      ["returnDate", "NO", "DD-MM-YYYY. For hotels: check-out date."],
      ["origin", "FLIGHT only", "IATA code or city, e.g. DEL"],
      ["destination", "FLIGHT/HOTEL", "IATA code or city, e.g. BOM"],
      ["flightNo", "NO", "e.g. 6E123"],
      ["airline", "NO", "e.g. IndiGo"],
      ["trainClass", "NO", "For TRAIN type only. Examples: 1AC, 2AC, 3AC, SL, CC, EC"],
      ["hotelName", "HOTEL only", "Full hotel name"],
      ["roomType", "NO", "e.g. Deluxe Double"],
      ["roomCount", "NO", "HOTEL/DUMMY_HOTEL only — number of rooms. Defaults to 1 if blank."],
      ["description", "NO", "For non-flight/hotel types"],
      ["passengerName", "YES", "Full name. For multiple passengers, separate with ' // ' (e.g. 'John Doe // Jane Smith'). Email auto-resolved from CustomerMember records if name matches; otherwise stored with name only."],
      ["passengerType", "NO", "ADULT (default), CHILD, or INFANT. Single value applies to all passengers in the row."],
      ["phone", "NO", "Optional. For multiple passengers, use ' // ' separator matching passenger order. Empty slots OK (e.g. '9999 //  // 8888'). Stored as last 10 digits."],
      ["pan", "NO", "Optional. Parallel ' // ' format like phone. Stored uppercase. No format validation."],
      ["actualPrice", "YES", "Supplier cost in INR. Must be >= 0."],
      ["quotedPrice", "YES", "Price charged to client. Must be > 0."],
      ["gstMode", "NO", "ON_MARKUP (default) or ON_FULL"],
      ["gstPercent", "NO", "0, 5, 12, or 18. Default: 18"],
      ["supplierName", "NO", "e.g. IndiGo, TBO"],
      ["supplierPNR", "NO", "PNR or confirmation number"],
      ["notes", "NO", "Internal notes"],
    ] as string[][]).forEach((r) => instr.addRow(r));
    instr.getColumn(1).width = 18;
    instr.getColumn(2).width = 22;
    instr.getColumn(3).width = 70;
    instr.getRow(1).font = { bold: true };

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="manual-bookings-template.xlsx"');
    await wb.xlsx.write(res);
    res.end();
  } catch (err: any) {
    console.error("[ManualBookings import-template]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Excel Import ─────────────────────────────────────────────────── */

const IMPORT_VALID_TYPES = [
  "FLIGHT", "HOTEL", "VISA", "TRANSFER", "OTHER",
  "CAB", "FOREX", "ESIM", "HOLIDAYS", "EVENTS", "DUMMY_FLIGHT", "DUMMY_HOTEL", "TRAIN",
  "FLIGHT_RESCHEDULE", "TROPHY", "GIFT", "STATIONERY",
  "US_VISA_EARLY_APPOINTMENT_FEE",
];
const IMPORT_VALID_SOURCES = ["MANUAL", "SBT", "ADMIN_QUEUE", "SBT_AUTO"];
const IMPORT_VALID_PAX   = ["ADULT", "CHILD", "INFANT"];
const IMPORT_VALID_GST   = ["ON_FULL", "ON_MARKUP"];

function parseDateDMY(val: any): Date | null {
  if (!val) return null;
  if (val instanceof Date) return isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  const m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (m) {
    const d = new Date(`${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T00:00:00.000Z`);
    return isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

// POST /api/admin/manual-bookings/import
router.post("/import", requirePermission("manualBookings", "WRITE"), xlsxUpload.single("file"), async (req: any, res: any) => {
  try {
    const dryRun = req.query.dryRun !== "false";

    if (!req.file) return res.status(400).json({ error: "No file uploaded" });

    const wb = XLSX.read(req.file.buffer, { type: "buffer", cellDates: true });
    const sheetName = wb.SheetNames[0];
    if (!sheetName) return res.status(400).json({ error: "Empty workbook" });

    const sheet = wb.Sheets[sheetName];
    const rows: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false });

    if (rows.length < 2) {
      return res.json(dryRun
        ? { rows: [], summary: { valid: 0, invalid: 0 } }
        : { inserted: 0, skipped: 0, errors: [] });
    }

    const rawHeaders = (rows[0] as any[]).map((h: any) => String(h ?? "").trim().toLowerCase().replace(/\s+/g, ""));
    const COLS: Record<string, number> = {};
    [
      "type", "clientname", "clientgstin", "source", "bookingdate",
      "traveldate", "returndate", "origin", "destination", "flightno", "airline", "trainclass",
      "hotelname", "roomtype", "roomcount", "description", "passengername", "passengertype",
      "phone", "pan",
      "actualprice", "quotedprice", "gstmode", "gstpercent",
      "suppliername", "supplierpnr", "notes", "ackduplicate",
    ].forEach((h) => { COLS[h] = rawHeaders.indexOf(h); });

    function cell(row: any[], key: string): string {
      const idx = COLS[key];
      if (idx === undefined || idx === -1) return "";
      return String(row[idx] ?? "").trim();
    }

    const trimStr = (v: any): string | undefined => {
      if (v == null) return undefined;
      const s = String(v).trim();
      return s.length === 0 ? undefined : s;
    };

    const normalizeRoute = (v: any): string | undefined => {
      const s = trimStr(v);
      if (!s || !s.includes("-")) return s;
      return s.split("-").map((p) => p.trim()).filter(Boolean).join("-");
    };

    // Pre-resolve all client names / GSTINs mentioned in the file
    const nameLookup = new Set<string>();
    const gstinLookup = new Set<string>();
    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] as any[];
      if (!r.some(Boolean)) continue;
      const n = cell(r, "clientname");
      if (n) nameLookup.add(n.trim().replace(/\s+/g, " ").toLowerCase());
      const g = cell(r, "clientgstin"); if (g) gstinLookup.add(g.toUpperCase());
    }

    const clientMap: Record<string, string> = {};
    if (nameLookup.size) {
      const byName = await Customer.find({
        legalNameNormalized: { $in: [...nameLookup] },
      }).select("_id legalNameNormalized").lean() as any[];
      byName.forEach((c: any) => {
        if (c.legalNameNormalized) clientMap[c.legalNameNormalized] = c._id.toString();
      });
    }
    if (gstinLookup.size) {
      const byGst = await Customer.find({ gstNumber: { $in: [...gstinLookup] } })
        .select("_id gstNumber").lean() as any[];
      byGst.forEach((c: any) => {
        if (c.gstNumber) clientMap[c.gstNumber.toUpperCase()] = c._id.toString();
      });
    }

    type RowErr = { field: string; error: string };
    type RowResult = { rowNumber: number; valid: boolean; data?: any; errors?: RowErr[]; warnings?: RowErr[]; code?: string };
    const results: RowResult[] = [];

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i] as any[];
      if (!r.some((v) => v !== null && v !== undefined && String(v).trim() !== "")) continue;

      const rowNumber = i + 1;
      const errs: RowErr[] = [];

      const type = (trimStr(cell(r, "type")) ?? "").toUpperCase();
      if (!type) errs.push({ field: "type", error: "required" });
      else if (!IMPORT_VALID_TYPES.includes(type)) errs.push({ field: "type", error: `"${type}" is not a valid type` });

      const travelDate = parseDateDMY(COLS["traveldate"] !== -1 ? r[COLS["traveldate"]] : "");
      if (!travelDate) errs.push({ field: "travelDate", error: "required, use DD-MM-YYYY" });

      const bookingDate = parseDateDMY(COLS["bookingdate"] !== -1 ? r[COLS["bookingdate"]] : "") || new Date();
      const returnDate  = parseDateDMY(COLS["returndate"]  !== -1 ? r[COLS["returndate"]]  : "") || undefined;

      const actualPrice = parseFloat(cell(r, "actualprice").replace(/,/g, ""));
      const quotedPrice = parseFloat(cell(r, "quotedprice").replace(/,/g, ""));

      if (!cell(r, "actualprice") || isNaN(actualPrice)) errs.push({ field: "actualPrice", error: "required, must be a number" });
      else if (actualPrice < 0) errs.push({ field: "actualPrice", error: "must be >= 0" });

      if (!cell(r, "quotedprice") || isNaN(quotedPrice)) errs.push({ field: "quotedPrice", error: "required, must be a number" });
      else if (quotedPrice <= 0) errs.push({ field: "quotedPrice", error: "must be > 0" });

      const passengerRaw = cell(r, "passengername");
      const rawNames = passengerRaw.split(/\s*\/\/\s*/).map((n) => n.trim()).filter((n) => n.length > 0);
      if (rawNames.length === 0) errs.push({ field: "passengerName", error: "required, at least 1 passenger" });
      for (const pName of rawNames) {
        if (pName.length > 60) errs.push({ field: "passengerName", error: `Passenger '${pName}' name exceeds 60 characters` });
      }

      const phoneRaw = cell(r, "phone");
      const phoneSlots = phoneRaw ? phoneRaw.split(/\s*\/\/\s*/).map((s) => s.trim()) : [];
      if (phoneSlots.length > rawNames.length) errs.push({ field: "phone", error: "more values than passenger names" });

      const panRaw = cell(r, "pan");
      const panSlots = panRaw ? panRaw.split(/\s*\/\/\s*/).map((s) => s.trim()) : [];
      if (panSlots.length > rawNames.length) errs.push({ field: "pan", error: "more values than passenger names" });

      const passengerType = cell(r, "passengertype").toUpperCase() || "ADULT";
      if (!IMPORT_VALID_PAX.includes(passengerType)) errs.push({ field: "passengerType", error: `must be ADULT, CHILD, or INFANT` });

      const gstMode = (trimStr(cell(r, "gstmode")) ?? "ON_MARKUP").toUpperCase();
      if (!IMPORT_VALID_GST.includes(gstMode)) errs.push({ field: "gstMode", error: "must be ON_MARKUP or ON_FULL" });

      const gstPercent = parseFloat(cell(r, "gstpercent") || "18");

      // Required-field mirror (imports enforce supplier + hotel-city only).
      if (!trimStr(cell(r, "suppliername"))) errs.push({ field: "supplierName", error: "required" });
      if (HOTEL_TYPES.includes(type) && !cell(r, "destination").trim())
        errs.push({ field: "destination", error: "city/destination is required for HOTEL bookings" });

      const clientName  = cell(r, "clientname");
      const clientGstin = cell(r, "clientgstin").toUpperCase();
      const resolvedWs  =
        (clientGstin && clientMap[clientGstin]) ||
        (clientName && clientMap[clientName.trim().replace(/\s+/g, " ").toLowerCase()]) || "";

      if (!resolvedWs) {
        const ref = clientName || clientGstin;
        errs.push({ field: "clientName", error: ref ? `client "${ref}" not found` : "clientName or clientGSTIN required" });
      }

      const sourceRaw = cell(r, "source").toUpperCase();
      const source = IMPORT_VALID_SOURCES.includes(sourceRaw) ? sourceRaw : "MANUAL";

      if (errs.length) { results.push({ rowNumber, valid: false, errors: errs }); continue; }

      const paxType = (IMPORT_VALID_PAX.includes(passengerType) ? passengerType : "ADULT") as "ADULT" | "CHILD" | "INFANT";
      const passengers: any[] = [];
      for (let pi = 0; pi < rawNames.length; pi++) {
        const pName = rawNames[pi];
        const pax: any = { name: pName, type: paxType };

        const phoneVal = phoneSlots[pi] ?? "";
        if (phoneVal) {
          const digits = phoneVal.replace(/\D/g, "");
          if (digits) pax.phone = digits.length >= 10 ? digits.slice(-10) : digits;
        }

        const panVal = panSlots[pi] ?? "";
        if (panVal) pax.panNo = panVal.toUpperCase();

        if (resolvedWs) {
          try {
            const escapedName = pName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const member: any = await CustomerMember.findOne({
              customerId: resolvedWs,
              name: { $regex: `^${escapedName}$`, $options: "i" },
            }).select("email travelerId").lean();
            if (member) {
              if (member.email) pax.email = member.email;
              if (member.travelerId) pax.travelerId = member.travelerId;
            }
          } catch {
            // fall back to name-only on lookup failure
          }
        }
        passengers.push(pax);
      }

      results.push({
        rowNumber,
        valid: true,
        data: {
          workspaceId: resolvedWs,
          type,
          source,
          bookingDate,
          travelDate,
          returnDate,
          itinerary: {
            origin:      normalizeRoute(cell(r, "origin")),
            destination: normalizeRoute(cell(r, "destination")),
            flightNo:    trimStr(cell(r, "flightno")),
            airline:     trimStr(cell(r, "airline")),
            trainClass:  type === "TRAIN" ? trimStr(cell(r, "trainclass")) : undefined,
            hotelName:   trimStr(cell(r, "hotelname")),
            roomType:    trimStr(cell(r, "roomtype")),
            roomCount:   Math.max(1, parseInt(cell(r, "roomcount") || "1") || 1),
            description: trimStr(cell(r, "description")),
          },
          passengers,
          pricing: {
            actualPrice, quotedPrice,
            gstMode: IMPORT_VALID_GST.includes(gstMode) ? gstMode : "ON_MARKUP",
            gstPercent: isNaN(gstPercent) ? 18 : gstPercent,
            currency: "INR",
          },
          supplierName: trimStr(cell(r, "suppliername")),
          supplierPNR:  trimStr(cell(r, "supplierpnr")),
          notes:        trimStr(cell(r, "notes")),
          bookedBy:     req.user._id,
          status:       "PENDING",
          // Demo Platform — bulk-imported under impersonation
          isDemo: req.user?.isDemoUser === true,
          createdByDemoUser: req.user?.isDemoUser === true,
        },
      });
    }

    // Duplicate guard (spec §3.4): a row whose PNR is already an SBT booking is
    // skipped unless its ackDuplicate column says YES.
    for (const row of results) {
      if (!row.valid || !row.data?.supplierPNR) continue;
      const matches = await findSbtPnrMatches(row.data.supplierPNR, { travelDate: row.data.travelDate });
      if (!matches.length) continue;
      const src = rows[row.rowNumber - 1] as any[];
      const ack = String(cell(src || [], "ackduplicate")).trim().toUpperCase() === "YES";
      const what = matches.map((m) => `${m.kind === "HOTEL" ? "hotel" : "flight"} ${m.pnr}${m.linkedBookingRef ? ` (${m.linkedBookingRef})` : ""}`).join(", ");
      if (ack) {
        row.warnings = [...(row.warnings || []), { field: "supplierPNR", error: `PNR matches SBT booking ${what} — imported anyway (ackDuplicate = YES)` }];
        row.data.duplicateAck = { at: new Date(), by: req.user?._id, byName: req.user?.name || req.user?.email, matches };
      } else {
        row.valid = false;
        row.errors = [...(row.errors || []), { field: "supplierPNR", error: `PNR matches SBT booking ${what} — the trip would count twice. Set ackDuplicate = YES to import it anyway.` }];
        row.code = SBT_PNR_DUPLICATE;
      }
    }

    const validRows = results.filter((r) => r.valid);

    if (dryRun) {
      return res.json({ rows: results, summary: { valid: validRows.length, invalid: results.length - validRows.length } });
    }

    const insertResults: PromiseSettledResult<any>[] = [];
    for (const row of validRows) {
      try {
        const booking = await ManualBooking.create(row.data);
        insertResults.push({ status: "fulfilled", value: booking });
      } catch (err: any) {
        insertResults.push({ status: "rejected", reason: err });
      }
    }
    const inserted = insertResults.filter((r) => r.status === "fulfilled").length;
    const skipped  = insertResults.filter((r) => r.status === "rejected").length;
    const commitErrors = insertResults
      .map((r, i) => r.status === "rejected" ? { rowNumber: validRows[i].rowNumber, error: (r as PromiseRejectedResult).reason?.message } : null)
      .filter(Boolean);

    res.json({ inserted, skipped, errors: commitErrors });
  } catch (err: any) {
    console.error("[ManualBookings import]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/admin/manual-bookings/creators
// GET /api/admin/manual-bookings/assignable-users[?include=<userId>]
// Every Assign Person picker (/new, edit, Log Enquiry, Save & log another).
// The assignable staff (services/assignableUsers.ts), sorted by name. With
// ?include=<id> (a booking's CURRENT assignee) that person is appended with
// noAccess: true when they are not assignable, so the edit page can still
// show who holds the booking — the picker never offers them for a new pick.
// HOUSE staff only (staff names are not a tenant's business).
router.get("/assignable-users", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const ctx = bookingAccessBaseContext(req);
    if (!ctx.isSuperAdmin && !isHouseCallerContext(ctx)) {
      return res.status(403).json({ error: "Plumtrips staff only", code: "HOUSE_ONLY" });
    }
    const users: Array<{ _id: string; name: string; email: string; noAccess?: boolean }> = await assignableUsers();
    const include = String(req.query.include ?? "").trim();
    if (include && mongoose.isValidObjectId(include) && !users.some((u) => u._id === include)) {
      const name = await userDisplayName(include);
      if (name) users.push({ _id: include, name, email: "", noAccess: true });
    }
    res.json({ ok: true, users });
  } catch (err: any) {
    console.error("[ManualBookings assignable-users]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Returns the distinct set of staff users who have created at least one booking
// GET /api/admin/manual-bookings/assignees
// Distinct assignPerson values, for the "Assigned to" filter dropdown. Same
// shape and same rationale as /creators below: an exact-match id dropdown
// instead of a free-text box keeps the query on the indexed assignPerson path.
//
// 2026-11-17: the options are the ASSIGNABLE staff (services/
// assignableUsers.ts — Manual Bookings access per /admin/access, plus
// SUPERADMINs), followed by anyone who still holds bookings but is no longer
// assignable, flagged noAccess so old assignments stay filterable.
// Labels: ONE batched User lookup (name only); the stored name is the fallback.
router.get("/assignees", requirePermission("manualBookings", "READ"), async (_req: any, res: any) => {
  try {
    const [list, raw] = await Promise.all([
      assignableUsers(),
      ManualBooking.aggregate([
        { $match: { assignPerson: { $ne: null }, isDemo: { $ne: true } } },
        { $group: { _id: "$assignPerson", name: { $last: "$assignPersonName" } } },
      ]),
    ]);
    const known = new Set(list.map((u) => u._id));
    const extra = raw.filter((a: any) => !known.has(String(a._id)));
    const users: any[] = extra.length ? await User.find({ _id: { $in: extra.map((a: any) => a._id) } }).select("name").lean() : [];
    const nameOf = new Map(users.map((u) => [String(u._id), String(u.name || "")]));
    const assignees = [
      ...list.map((u) => ({ _id: u._id, name: u.name })),
      ...extra
        .map((a: any) => ({ _id: String(a._id), name: nameOf.get(String(a._id)) || String(a.name || ""), noAccess: true }))
        .sort((a: any, b: any) => a.name.localeCompare(b.name)),
    ];
    res.json({ ok: true, assignees });
  } catch (err: any) {
    console.error("[ManualBookings assignees]", err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get("/creators", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const raw = await ManualBooking.aggregate([
      { $match: { createdBy: { $exists: true, $nin: [null, ""] }, isDemo: { $ne: true } } },
      { $group: { _id: "$createdBy", email: { $first: "$createdByEmail" } } },
      { $match: { _id: { $nin: [null, ""] } } },
      // Attempt to join to User for display name; createdBy is stored as String(ObjectId)
      { $addFields: {
        createdByObjId: {
          $cond: {
            if: { $regexMatch: { input: { $ifNull: ["$_id", ""] }, regex: "^[0-9a-fA-F]{24}$" } },
            then: { $toObjectId: "$_id" },
            else: null,
          },
        },
      }},
      { $lookup: {
        from: "users",
        localField: "createdByObjId",
        foreignField: "_id",
        as: "user",
      }},
      { $unwind: { path: "$user", preserveNullAndEmptyArrays: true } },
      { $project: {
        _id: 1,
        name:  { $ifNull: ["$user.name",  ""] },
        email: { $ifNull: ["$user.email", "$email", ""] },
      }},
      { $sort: { email: 1 } },
    ]);
    res.json({ ok: true, creators: raw });
  } catch (err: any) {
    console.error("[ManualBookings creators]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Team Summary (2026-11-16) ─────────────────────────────────────────
 * GET /summary         — cards, status donut, top-5, daily trend, per-person table
 * GET /summary/export  — the table as XLSX, same filters + person search
 *
 * Maths and rules: services/manualBookingTeamSummary.ts. ACCESS: the list's
 * own gates (applyBookingReadGates = tenant + THE visibility rule + soft
 * delete), so every count opens a list that shows exactly those cases; plus
 * HOUSE staff only (the page is HouseOnly; staff names are not a tenant's
 * business). Only the summary's own filters (type / client / source) are
 * forwarded to the list filter builder — the date range is applied per bucket.
 */
export async function teamSummaryForRequest(req: any) {
  const q: Record<string, any> = {};
  for (const k of ["type", "workspaceId", "source", "prospect"]) if (req.query[k]) q[k] = req.query[k];
  const base = buildSearchFilter(q, req.user);
  await applyBookingReadGates(req, base);
  const ctx = await bookingAccessContextFromReq(req);
  const visibility = bookingVisibility(ctx);
  const summary = await buildTeamSummary({
    base,
    groupBy: parseGroupBy(req.query.groupBy),
    range: resolveSummaryRange(req.query),
    people: visibility.all ? null : visibility.people,
    // OWN = "only their own row"; TEAM and wide scopes keep the Unassigned row.
    includeUnassigned: visibility.all || ctx.permissionScope === "TEAM",
  });
  return { summary, everyone: visibility.all };
}

function summaryHouseOnly(req: any, res: any): boolean {
  const ctx = bookingAccessBaseContext(req);
  if (ctx.isSuperAdmin || isHouseCallerContext(ctx)) return true;
  res.status(403).json({ error: "The team summary is for Plumtrips staff only.", code: "HOUSE_ONLY" });
  return false;
}

router.get("/summary", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    if (!summaryHouseOnly(req, res)) return;
    const { summary, everyone } = await teamSummaryForRequest(req);
    res.json({ ok: true, ...summary, scope: { everyone } });
  } catch (err: any) {
    console.error("[ManualBookings summary]", err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get("/summary/export", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    if (!summaryHouseOnly(req, res)) return;
    const { summary } = await teamSummaryForRequest(req);
    const rows = filterRowsByPerson(summary.rows, req.query.person);
    let client = "";
    if (req.query.workspaceId && mongoose.Types.ObjectId.isValid(String(req.query.workspaceId))) {
      const c: any = await Customer.findById(req.query.workspaceId).select("legalName name companyName").lean();
      client = c?.legalName || c?.name || c?.companyName || String(req.query.workspaceId);
    }
    const filtersLine = [
      `Filters: type ${req.query.type || "all"}`,
      `client ${req.query.prospect === "1" ? "Client not registered yet" : client || "all"}`,
      `source ${req.query.source || "all"}`,
      req.query.person ? `person "${String(req.query.person)}"` : "",
    ].filter(Boolean).join(" · ");
    const buf = await summaryWorkbook(summary, rows, filtersLine);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="manual-bookings-team-summary-${summary.range.from}_${summary.range.to}.xlsx"`);
    res.send(buf);
  } catch (err: any) {
    console.error("[ManualBookings summary export]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Team Summary → Enquiries tab (2026-11-17) ──────────────────────────
 * GET /enquiry-summary[?groupBy=assignee|logger&enquirySource=all|admin|website
 *   &dateFrom&dateTo&type&workspaceId&source&prospect]   (+ /enquiry-summary/export)
 * Rules: services/manualBookingEnquirySummary.ts. Same gates, HOUSE-only rule
 * and scope handling as the team summary above.
 */
async function enquirySummaryForRequest(req: any) {
  const q: Record<string, any> = {};
  for (const k of ["type", "workspaceId", "source", "prospect"]) if (req.query[k]) q[k] = req.query[k];
  const base = buildSearchFilter(q, req.user);
  await applyBookingReadGates(req, base);
  const ctx = await bookingAccessContextFromReq(req);
  const visibility = bookingVisibility(ctx);
  const summary = await buildEnquirySummary({
    base,
    groupBy: parseEnquiryGroupBy(req.query.groupBy),
    source: parseEnquirySource(req.query.enquirySource),
    range: resolveSummaryRange(req.query),
    people: visibility.all ? null : visibility.people,
    includeUnassigned: visibility.all || ctx.permissionScope === "TEAM",
  });
  return { summary, everyone: visibility.all };
}

router.get("/enquiry-summary", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    if (!summaryHouseOnly(req, res)) return;
    const { summary, everyone } = await enquirySummaryForRequest(req);
    res.json({ ok: true, ...summary, scope: { everyone } });
  } catch (err: any) {
    console.error("[ManualBookings enquiry summary]", err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get("/enquiry-summary/export", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    if (!summaryHouseOnly(req, res)) return;
    const { summary } = await enquirySummaryForRequest(req);
    const needle = String(req.query.person ?? "").trim().toLowerCase();
    const rows = needle ? summary.rows.filter((r) => r.name.toLowerCase().includes(needle) || r.role.toLowerCase().includes(needle)) : summary.rows;
    const filtersLine = [
      `Filters: type ${req.query.type || "all"}`,
      `client ${req.query.prospect === "1" ? "Client not registered yet" : req.query.workspaceId || "all"}`,
      `booking source ${req.query.source || "all"}`,
      req.query.person ? `person "${String(req.query.person)}"` : "",
    ].filter(Boolean).join(" · ");
    const buf = await enquiryWorkbook(summary, rows, filtersLine);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="manual-bookings-enquiries-${summary.range.from}_${summary.range.to}.xlsx"`);
    res.send(buf);
  } catch (err: any) {
    console.error("[ManualBookings enquiry summary export]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Extraction PREVIEW for a staged file (create form) ──────────────
 *
 * POST /api/admin/manual-bookings/extract-preview   (multipart, field "file")
 *
 * The create form stages its attachments client-side and only uploads them
 * once the booking exists (see the sequencing note on POST /). The normal
 * extraction is queued on that upload and run later by the sweep worker —
 * far too late to fill the form the operator is looking at now. This route
 * is the synchronous twin, same shape as /api/expenses/upload for Spendbox:
 * read the bytes, run the extractor INLINE, hand back the form-shaped fill.
 *
 * Deliberately stateless: NOTHING is written — not to S3, not to
 * ExtractedDocument. The file is still uploaded on Save through
 * POST /:id/attachments exactly as before, and the worker extracts it again
 * for the review table (one repeat model call per flight ticket, accepted
 * for now to keep the request path free of any side effect a cancelled form
 * would have to undo).
 *
 * NEVER BLOCKS: an unreadable document, a non-flight document, an oversize
 * file — all return 200 with `extracted:false` (+ a reason) so the form
 * simply stays manual. Only a missing/invalid file or the multer allowlist
 * is a 4xx, and only a broken server is a 500.
 *
 * Returns BOTH `flight` and `hotel` fills, exactly one of them non-null
 * (whichever the model detected). The form branches on docType. An "other"
 * document has neither and the form stays manual.
 */
router.post(
  "/extract-preview",
  requirePermission("manualBookings", "READ"),
  attachmentUpload.single("file"),
  async (req: any, res: any) => {
    try {
      const file = req.file;
      if (!file || !file.buffer) {
        return res.status(400).json({ error: "File is required" });
      }
      if (!isExtractableMime(file.mimetype)) {
        return res.json({ ok: true, extracted: false, extractionError: "Not an extractable file type" });
      }
      if (file.buffer.length > MAX_EXTRACTABLE_BYTES) {
        return res.json({
          ok: true,
          extracted: false,
          extractionError: `File is ${(file.buffer.length / 1048576).toFixed(1)} MB; reading is capped at ${(
            MAX_EXTRACTABLE_BYTES / 1048576
          ).toFixed(0)} MB. Fill the details manually.`,
        });
      }

      let result;
      try {
        result = await extractDocument({ buffer: file.buffer, mimeType: file.mimetype, typeHint: "flight" });
      } catch (exErr: any) {
        console.warn("[ManualBookings extract-preview] extraction failed", exErr?.message);
        return res.json({
          ok: true,
          extracted: false,
          extractionError: "We couldn't read this document automatically. Fill the details manually.",
        });
      }

      const flight = result.docType === "flight" ? buildFlightAutofill(result.voucher) : null;
      const hotel = result.docType === "hotel" ? buildHotelAutofill(result.voucher) : null;

      res.json({
        ok: true,
        extracted: true,
        docType: result.docType,
        modelUsed: result.modelUsed,
        flight,
        hotel,
      });
    } catch (err: any) {
      console.error("[ManualBookings extract-preview]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

// GET /api/admin/manual-bookings/:id
router.get("/:id", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const booking: any = await ManualBooking.findById(req.params.id)
      .populate("bookedBy", "name email")
      .populate("workspaceId", "name companyName legalName")
      .populate("invoiceId", "invoiceNo status")
      .lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "READ")) {
      return res.status(403).json({ success: false, message: "Not found" });
    }

    // Passport / PAN: masked unless released (see releasePassengerIdentity).
    // The edit form PUTs the masks back untouched; restoreMaskedPassengers
    // puts the stored values back, so nothing real is overwritten.
    const identity = await releasePassengerIdentity(req, booking, "GET /api/admin/manual-bookings/:id");
    // A partner lead booking: the form relaxes supplier / given-by while
    // Pending / WIP (services/partnerLeadBooking.ts). Absent for every other booking.
    // (Raw ids: the populate above can leave workspaceId null.)
    const partnerCase = booking.source === "ADMIN_QUEUE"
      ? await partnerCaseForBooking(await ManualBooking.findById(booking._id).select("workspaceId source sourceBookingId").lean())
      : null;
    // Client field: the display name (never blank in the form, locked or not)
    // and whether it may still change (services/manualBookingClientLock.ts).
    const ws: any = booking.workspaceId && typeof booking.workspaceId === "object" ? booking.workspaceId : null;
    const clientName = String(ws?.legalName || ws?.companyName || ws?.name || "");
    const clientLock = await clientLockFor(booking, canSeeBookingInternals(req));
    // Price inputs: their own lock (invoice / payment link / SBT price), not the client's.
    const pricingLock = await pricingLockFor(booking);
    // Bill-to panel (traveller billing): staff only — the lock, the client's
    // billing mode and the traveller prefill (the partner case's contact).
    const staff = canSeeBookingInternals(req);
    const rawCustomerId = ws?._id ?? booking.workspaceId;
    const billToExtras = staff
      ? {
          billToLock: await billToLockFor(booking),
          billingMode: await billingModeForCustomer(rawCustomerId),
          billToPrefill: await billToPrefill({ ...booking, workspaceId: rawCustomerId }),
        }
      : {};
    const shown = staff ? booking : stripStaffBillTo(booking);
    res.json({
      ok: true,
      booking: { ...shown, passengers: identity.passengers, invoicePendingDays: invoicePendingDays(booking), clientName, clientLock, pricingLock, ...billToExtras },
      identityWithheld: identity.withheld,
      ...(partnerCase ? { partnerLead: true } : {}),
    });
  } catch (err: any) {
    console.error("[ManualBookings GET one]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/manual-bookings/:id/identity-reveal — "Show": the full
// passenger passport / PAN numbers for a caller who may open the booking but
// is shown them masked. One IdentityAccessLog row first; if it can't be
// written, nothing is returned.
router.post("/:id/identity-reveal", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const booking: any = await ManualBooking.findById(req.params.id).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "READ")) {
      return res.status(403).json({ success: false, message: "Not found" });
    }
    const fields = passengerIdentityFields(booking.passengers);
    const viewer = await resolveIdentityViewer(req, { member: null });
    const logged = fields.length
      ? await recordIdentityAccess(viewer, [{
          basis: "AUDITED_REVEAL",
          subjectType: "MANUAL_BOOKING",
          subjectId: String(booking._id),
          workspaceId: booking.workspaceId ?? null,
          surface: "POST /api/admin/manual-bookings/:id/identity-reveal",
          fields,
          contextId: String(booking._id),
        }])
      : true;
    if (!logged) return res.status(500).json({ error: "Could not record this access, so the values are not shown. Try again." });
    res.set("Cache-Control", "no-store");
    res.json({
      ok: true,
      passengers: (booking.passengers ?? []).map((p: any, index: number) => ({ index, passportNo: p?.passportNo || null, panNo: p?.panNo || null })),
    });
  } catch (err: any) {
    console.error("[ManualBookings identity-reveal]", err.message);
    res.status(500).json({ error: "Failed to show the passenger details" });
  }
});

// PUT /api/admin/manual-bookings/:id
router.put("/:id", requirePermission("manualBookings", "WRITE"), async (req: any, res: any) => {
  try {
    const booking = await ManualBooking.findById(req.params.id);
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
      return res.status(403).json({ success: false, message: "Not found" });
    }

    if (booking.status === "INVOICED") {
      return res.status(400).json({ message: "Cannot edit an invoiced booking" });
    }

    const attErr = rejectClientAttachments(req.body);
    if (attErr) return res.status(400).json({ error: attErr });

    // Whitelisted, never assigned wholesale — workspaceId, source, bookedBy,
    // createdBy, bookingRef, attachments, invoiceId … are not on the list
    // and so cannot be reached from here (see UPDATE_BODY_FIELDS). The one
    // exception, workspaceId (the Client), is handled on its own just below.
    const body = pickBookingBody(req.body, "update");
    if (Array.isArray(body.passengers)) {
      const { passengers, refused } = restoreMaskedPassengers(body.passengers, (booking as any).passengers);
      if (refused.length) return res.status(400).json({ error: MASKED_IDENTITY_MESSAGE, code: MASKED_IDENTITY_CODE, fields: refused });
      body.passengers = passengers;
    }
    if (body.status != null) {
      const status = String(body.status).toUpperCase();
      if (!CLIENT_SETTABLE_STATUSES.includes(status)) {
        return res.status(400).json({ error: `status must be one of: ${CLIENT_SETTABLE_STATUSES.join(", ")}` });
      }
      body.status = status;
    }

    // Assign Person: a NEW or CHANGED value must be Manual Bookings staff; an
    // unchanged one is fine (old bookings stay editable after access changes).
    if (Object.prototype.hasOwnProperty.call(body, "assignPerson")) {
      const err = await assigneeChangeError(body.assignPerson, booking.assignPerson);
      if (err) return res.status(400).json({ error: err, code: "ASSIGNEE_NOT_ALLOWED" });
    }

    // The case a booking was made for is fixed at create: an edit can't
    // re-point it at another request (another company's, or another case).
    if (
      Object.prototype.hasOwnProperty.call(body, "sourceBookingId") &&
      String(body.sourceBookingId ?? "") !== String(booking.sourceBookingId ?? "")
    ) {
      return res.status(400).json({ error: "A booking's request can't be changed after it is created", code: "LINKED_CASE_LOCKED" });
    }
    // Re-pointing a booking at another service of the SAME request is allowed (a booking made for the wrong service).
    if (Object.prototype.hasOwnProperty.call(body, "sourceItemKey") && String(body.sourceItemKey ?? "") !== String((booking as any).sourceItemKey ?? "")) {
      const linkedReq: any = booking.sourceBookingId
        ? await ApprovalRequest.findById(booking.sourceBookingId).select("cartItems.itemKey cartItems.type").lean()
        : null;
      const itemErr = linkedReq ? sourceItemKeyError(linkedReq, body.sourceItemKey) : { error: "Only a booking made for an approval request names a service", code: "ITEM_NOT_ON_REQUEST" };
      if (itemErr) return res.status(400).json(itemErr);
    }
    // Client change (2026-12-19): allowed until something is issued against
    // the booking (services/manualBookingClientLock.ts — live invoice, linked
    // request / SBT booking, open or paid payment link), by HOUSE staff only,
    // to an ACTIVE registered client. An unchanged workspaceId (the form
    // always sends it) is not a change. From a non-staff (tenant) caller it is
    // dropped unread, exactly as before — a booking never moves tenant from
    // the client side (manualBookings.hardening.test.ts). Applied
    // conditionally just before save, so an invoice raised meanwhile wins (409).
    let clientMove: any = null;
    const wantWs = req.body?.workspaceId == null ? "" : String(req.body.workspaceId);
    if (canSeeBookingInternals(req) && wantWs && wantWs !== String(booking.workspaceId ?? "")) {
      const lock = await clientLockFor(booking, true);
      if (lock.locked) {
        return res.status(400).json({ error: lock.message, code: "CLIENT_LOCKED", reason: lock.reason });
      }
      if (!mongoose.isValidObjectId(wantWs) || wantWs === HOUSE_CUSTOMER_ID) {
        return res.status(400).json({ error: "Pick a registered client.", code: "TARGET_INVALID" });
      }
      const [toClient, fromClient]: any[] = await Promise.all([
        Customer.findById(wantWs).select("legalName name companyName status").lean(),
        booking.workspaceId ? Customer.findById(booking.workspaceId).select("legalName name companyName").lean() : null,
      ]);
      if (!toClient || String(toClient.status || "ACTIVE").toUpperCase() !== "ACTIVE") {
        return res.status(400).json({ error: "That client doesn't exist (or isn't active).", code: "TARGET_NOT_FOUND" });
      }
      clientMove = {
        at: new Date(),
        by: new mongoose.Types.ObjectId(bookingAccessBaseContext(req).callerId),
        byName: personName(req.user) || String(req.user?.email || ""),
        from: booking.workspaceId,
        fromName: String(fromClient?.legalName || fromClient?.companyName || fromClient?.name || ""),
        to: new mongoose.Types.ObjectId(wantWs),
        toName: String(toClient.legalName || toClient.companyName || toClient.name || ""),
        ...((booking as any).prospectCompanyName ? { prospectCompanyName: (booking as any).prospectCompanyName } : {}),
      };
    }

    const partnerCase = await partnerCaseForBooking(booking);

    // Linked SBT booking (spec §3.3): its cancellation comes from SBT, never
    // from an edit here.
    if ((booking as any).sbtLink && body.status === "CANCELLED" && booking.status !== "CANCELLED") {
      return res.status(400).json({ error: SBT_LINKED_CANCEL_MESSAGE, code: "SBT_LINKED_CANCEL" });
    }

    // Snapshot the pre-update document so we can tell which required fields
    // were already present (Option B: enforce only those — don't force legacy
    // bookings to backfill fields they never had).
    const before = booking.toObject();
    Object.assign(booking, body);

    // Pricing lock (2026-12-20, services/manualBookingClientLock.ts
    // pricingLockFor): a changed price input is refused while it is locked —
    // a live invoice or an open/paid payment link locks all of them; the SBT
    // price lock all of them, except the actual and quoted prices on a booking
    // staff made in SBT. Approval-request and tenant bookings are not locked by this.
    const priceChanged = priceInputChanges(before.pricing, (booking as any).pricing, (booking as any).lineItems);
    if (priceChanged.length) {
      const pl = await pricingLockFor(before);
      const refused = priceChanged.filter((f) =>
        f === "actualPrice" ? pl.actualPrice : f === "quotedPrice" ? pl.quotedPrice : pl.gst,
      );
      if (refused.length) {
        return res.status(400).json({ error: pl.message, code: PRICE_LOCKED_CODE, reason: pl.reason, fields: refused });
      }
      // Staff-booked SBT: the actual and/or quoted price moved. Each change is
      // recorded with the lock (pricingLocked.actualPrice / .quotedPrice keep
      // the original SBT figures, never overwritten here).
      if ((booking as any).pricingLocked && sbtStaffBooked(before)) {
        const by = personName(req.user) || String(req.user?.email || bookingAccessBaseContext(req).callerId || "unknown");
        const at = new Date();
        const entries: any[] = [];
        if (priceChanged.includes("actualPrice")) {
          entries.push({
            at, by,
            action: "ACTUAL_EDIT",
            reason: "Actual inventory price changed on a booking Plumtrips staff made in SBT",
            before: { actualPrice: Number(before.pricing?.actualPrice ?? before.pricing?.supplierCost ?? 0) },
            after: { actualPrice: Number((booking as any).pricing?.actualPrice ?? (booking as any).pricing?.supplierCost ?? 0) },
          });
        }
        if (priceChanged.includes("quotedPrice")) {
          entries.push({
            at, by,
            action: "QUOTED_EDIT",
            reason: "Client quoted price changed on a booking Plumtrips staff made in SBT",
            before: { quotedPrice: Number(before.pricing?.quotedPrice ?? before.pricing?.sellingPrice ?? 0) },
            after: { quotedPrice: Number((booking as any).pricing?.quotedPrice ?? (booking as any).pricing?.sellingPrice ?? 0) },
          });
        }
        if (entries.length) {
          booking.set("pricingLocked.history", [...((booking as any).pricingLocked.history ?? []), ...entries]);
        }
      }
    }

    // Price lock (spec §3.3): the edit may not move a locked figure. The model
    // refuses it too (pre-save); this is the readable answer.
    const lockedChanged = lockedPricingChanges(booking);
    if (lockedChanged.length) {
      return res.status(400).json({ error: new PriceLockedError(lockedChanged).message, code: PRICE_LOCKED_CODE, fields: lockedChanged });
    }

    // Duplicate guard (spec §3.4) — only when the PNR changes.
    const pnrChanged = String(before.supplierPNR ?? "").trim().toUpperCase() !== String(booking.supplierPNR ?? "").trim().toUpperCase();
    if (pnrChanged) {
      const dup = await sbtDuplicateCheck(req, booking.supplierPNR, booking.travelDate, booking._id);
      if (dup.refusal) return res.status(409).json(dup.refusal);
      if (dup.ack) (booking as any).duplicateAck = dup.ack;
    }

    // Not Contactable lead: the basics only. Moving OFF an NC sub status: the
    // full create rules, not Option B — an NC lead was allowed to skip fields
    // that Option B would then never ask for again (utils/ncLead.ts).
    // Either way supplier / given by / hotel check-out are then gated on
    // status: dropped at Pending / WIP / Cancelled, demanded on the move INTO
    // Confirmed even when Option B would not ask (a row born without them —
    // public intake, an admin enquiry — must not reach Done without them),
    // and Option B again on a row that was already Confirmed. utils/bookingStatusGate.ts.
    const vErrors = isNcLead(booking.status, booking.subStatus)
      ? ncLeadRequiredErrors(booking)
      : [
          ...statusGatedRequiredErrors(
            isNcLead(before.status, before.subStatus) ? validateBookingRequired(booking) : validateBookingRequiredForUpdate(booking, before),
            booking,
            before.status,
          ),
          ...departTimeGateErrors(booking, before.status),
        ];
    if (vErrors.length) {
      return res.status(400).json({ error: vErrors.join("; "), details: vErrors });
    }

    // Flight/Hotel may not ENTER Done without a file on record. `booking`
    // here is the merged document, whose attachments[] is whatever the
    // upload route has actually written — the client cannot influence it.
    const gateErr = attachmentGateError(before, booking);
    if (gateErr) return res.status(400).json({ error: gateErr, code: "ATTACHMENT_REQUIRED" });

    if (clientMove) {
      // Only while it is still un-invoiced and on the client we read.
      const moved = await ManualBooking.updateOne(
        { _id: booking._id, workspaceId: before.workspaceId, invoiceId: null, status: { $ne: "INVOICED" } },
        { $set: { workspaceId: clientMove.to }, $push: { clientMoves: clientMove } },
      );
      if (!moved.modifiedCount) {
        return res.status(409).json({ error: "The booking changed meanwhile (an invoice may have been raised) — reload and try again.", code: "CLIENT_CONFLICT" });
      }
      booking.workspaceId = clientMove.to;
    }

    await booking.save();
    // Saved Done → the linked request is Booked (documents + email); Pending /
    // WIP → it stays "Booking in progress". services/bookingDocuments.ts.
    const requestSync = await syncRequestFromManualBooking(booking, req.user);
    if (partnerCase) await recordPartnerBookingStatus(booking, { status: before.status, subStatus: before.subStatus }, req.user);
    // Cancelled by edit → cancel its open payment links (never throws).
    const paymentLinks = before.status !== "CANCELLED" && booking.status === "CANCELLED"
      ? await cancelLinksAfterBookingCancelled(booking._id, paymentLinkActor(req))
      : null;
    res.json({ ok: true, booking: await bookingForResponse(req, booking, "PUT /api/admin/manual-bookings/:id"), requestSync, paymentLinks });
  } catch (err: any) {
    if (err?.code === PRICE_LOCKED_CODE) {
      return res.status(400).json({ error: err.message, code: PRICE_LOCKED_CODE, fields: err.fields });
    }
    console.error("[ManualBookings PUT]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /:id/move-client (2026-11-16) ─────────────────────────────────
 * A booking logged under the HOUSE customer (e.g. "Client not registered
 * yet") moves to the real client once that client exists. Since 2026-12-19
 * PUT /:id can also change the client (any status, until a live invoice /
 * linked request / SBT link / payment link — services/manualBookingClientLock.ts);
 * this route keeps its own narrower rules for the House panel.
 *
 * ALL must hold, else the move is refused:
 *  - caller: HOUSE staff (or SuperAdmin) with manualBookings WRITE, who can
 *    see this booking under the shared visibility rule (canAccessBooking);
 *  - booking: on the HOUSE customer, status PENDING or WIP;
 *  - target: an existing, ACTIVE Customer that is not HOUSE.
 * The update is CONDITIONAL on the booking still being HOUSE + PENDING/WIP,
 * so a concurrent status change can't slip a Done booking through.
 * Recorded in booking.clientMoves (who, when, from → to, prospect company);
 * prospectCompanyName is kept for reference.
 */
const MOVABLE_STATUSES = ["PENDING", "WIP"];
router.post("/:id/move-client", requirePermission("manualBookings", "WRITE"), async (req: any, res: any) => {
  try {
    const baseCtx = bookingAccessBaseContext(req);
    if (!baseCtx.isSuperAdmin && !isHouseCallerContext(baseCtx)) {
      return res.status(403).json({ error: "Only Plumtrips staff can move a booking to a client.", code: "HOUSE_ONLY" });
    }
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Booking not found" });
    const booking: any = await ManualBooking.findById(req.params.id)
      .select("workspaceId createdBy assignPerson assignmentStatus status bookingRef prospectCompanyName isActive")
      .lean();
    if (!booking || booking.isActive === false) return res.status(404).json({ error: "Booking not found" });
    if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
      return res.status(403).json({ success: false, message: "Not found" });
    }
    if (String(booking.workspaceId) !== HOUSE_CUSTOMER_ID) {
      return res.status(400).json({ error: "Only a booking under Plumtrips (House) can be moved to a client.", code: "NOT_HOUSE" });
    }
    if (!MOVABLE_STATUSES.includes(String(booking.status))) {
      return res.status(400).json({ error: "Only a Pending or WIP booking can be moved to a client.", code: "MOVE_STATUS" });
    }
    const target = String(req.body?.workspaceId ?? "");
    if (!mongoose.isValidObjectId(target) || target === HOUSE_CUSTOMER_ID) {
      return res.status(400).json({ error: "Pick the client to move this booking to.", code: "TARGET_INVALID" });
    }
    const client: any = await Customer.findById(target).select("legalName name companyName status").lean();
    if (!client || String(client.status || "ACTIVE").toUpperCase() !== "ACTIVE") {
      return res.status(400).json({ error: "That client doesn't exist (or isn't active).", code: "TARGET_NOT_FOUND" });
    }
    const toName = String(client.legalName || client.companyName || client.name || "");
    const move = {
      at: new Date(),
      by: new mongoose.Types.ObjectId(baseCtx.callerId),
      byName: personName(req.user) || String(req.user?.email || ""),
      from: new mongoose.Types.ObjectId(HOUSE_CUSTOMER_ID),
      to: new mongoose.Types.ObjectId(target),
      toName,
      ...(booking.prospectCompanyName ? { prospectCompanyName: booking.prospectCompanyName } : {}),
    };
    const r = await ManualBooking.updateOne(
      { _id: booking._id, workspaceId: new mongoose.Types.ObjectId(HOUSE_CUSTOMER_ID), status: { $in: MOVABLE_STATUSES } },
      { $set: { workspaceId: move.to }, $push: { clientMoves: move } },
    );
    if (!r.modifiedCount) {
      return res.status(409).json({ error: "The booking changed meanwhile — reload and try again.", code: "MOVE_CONFLICT" });
    }
    res.json({ ok: true, bookingId: String(booking._id), bookingRef: booking.bookingRef, workspaceId: target, clientName: toName, move });
  } catch (err: any) {
    console.error("[ManualBookings move-client]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// PUT / DELETE /api/admin/manual-bookings/:id/bill-to — who the booking is
// invoiced to (traveller billing, services/manualBookingBillTo.ts). Plumtrips
// staff only: a client company (incl. a partner's own leader) never sets or
// clears a traveller's billing identity.
async function billToRoute(req: any, res: any, clear: boolean) {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Booking not found" });
    const booking: any = await ManualBooking.findById(req.params.id)
      .select("workspaceId createdBy assignPerson assignmentStatus status bookingRef isActive")
      .lean();
    if (!booking || booking.isActive === false) return res.status(404).json({ error: "Booking not found" });
    if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
      return res.status(403).json({ success: false, message: "Not found" });
    }
    const actor = {
      id: String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? ""),
      name: personName(req.user) || String(req.user?.email || ""),
    };
    if (clear) {
      await clearBookingBillTo(String(booking._id), actor);
      return res.json({ ok: true, bookingId: String(booking._id), billTo: null });
    }
    const billTo = await setBookingBillTo(String(booking._id), req.body, actor);
    res.json({ ok: true, bookingId: String(booking._id), billTo });
  } catch (err: any) {
    if (err instanceof BillToError) return res.status(err.status).json({ error: err.message, code: err.code, ...err.extra });
    console.error("[ManualBookings bill-to]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to save the bill-to" });
  }
}
router.put("/:id/bill-to", requirePlatformStaff, requirePermission("manualBookings", "WRITE"), (req: any, res: any) => billToRoute(req, res, false));
router.delete("/:id/bill-to", requirePlatformStaff, requirePermission("manualBookings", "WRITE"), (req: any, res: any) => billToRoute(req, res, true));

// POST /api/admin/manual-bookings/:id/cancel
router.post("/:id/cancel",requirePermission("manualBookings", "FULL"), async (req: any, res: any) => {
  try {
    const VALID_REASONS = ["DUPLICATE_ENTRY", "WRONG_CUSTOMER", "CUSTOMER_CANCELLED", "WRONG_DETAILS", "OTHER"];
    const { reason, reasonNote } = req.body || {};

    if (!reason || !VALID_REASONS.includes(reason)) {
      return res.status(400).json({ error: "Valid reason is required", validReasons: VALID_REASONS });
    }
    if (reason === "OTHER" && !String(reasonNote || "").trim()) {
      return res.status(400).json({ error: "reasonNote is required when reason is OTHER" });
    }

    const booking: any = await ManualBooking.findById(req.params.id);
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
      return res.status(403).json({ success: false, message: "Not found" });
    }

    if (booking.status === "CANCELLED") return res.status(400).json({ error: "Already cancelled" });
    if (booking.isActive === false) return res.status(400).json({ error: "Cannot cancel a deleted booking" });
    if (booking.sbtLink) return res.status(400).json({ error: SBT_LINKED_CANCEL_MESSAGE, code: "SBT_LINKED_CANCEL" });

    const invoiceCount = await Invoice.countDocuments({
      bookingIds: booking._id,
      status: { $ne: "CANCELLED" },
    });
    if (invoiceCount > 0) {
      return res.status(409).json({
        error: "INVOICE_EXISTS",
        message: "Invoice already generated for this booking. Cancellation not allowed. Reverse the invoice first.",
        invoiceCount,
      });
    }

    const prev = { status: booking.status, subStatus: booking.subStatus };
    booking.status = "CANCELLED";
    booking.cancelledAt = new Date();
    booking.cancelledBy = req.user._id;
    booking.cancellationReason = reason;
    booking.cancellationNote = reasonNote ? String(reasonNote).trim() : undefined;
    await booking.save();
    await recordPartnerBookingStatus(booking, prev, req.user); // partner lead bookings only
    const paymentLinks = await cancelLinksAfterBookingCancelled(booking._id, paymentLinkActor(req)); // never throws

    res.json({ ok: true, booking: await bookingForResponse(req, booking, "POST /api/admin/manual-bookings/:id/cancel"), paymentLinks });
  } catch (err: any) {
    console.error("[ManualBookings CANCEL]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/admin/manual-bookings/:id  (soft delete — SuperAdmin only)
router.delete("/:id", requirePermission("manualBookings", "FULL"), async (req: any, res: any) => {
  try {
    const isSuperAdmin = Array.isArray(req.user.roles) && req.user.roles.includes("SUPERADMIN");
    if (!isSuperAdmin) {
      return res.status(403).json({ error: "Only SuperAdmin can delete bookings" });
    }

    const VALID_REASONS = ["DUPLICATE_ENTRY", "WRONG_CUSTOMER", "CUSTOMER_CANCELLED", "WRONG_DETAILS", "OTHER"];
    const { reason, reasonNote } = req.body || {};

    if (!reason || !VALID_REASONS.includes(reason)) {
      return res.status(400).json({ error: "Valid reason is required", validReasons: VALID_REASONS });
    }
    if (reason === "OTHER" && !String(reasonNote || "").trim()) {
      return res.status(400).json({ error: "reasonNote is required when reason is OTHER" });
    }

    const booking: any = await ManualBooking.findById(req.params.id);
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // Defense-in-depth — isSuperAdmin already gates entry above, so this is
    // always a no-op today (canAccessBooking short-circuits true for
    // ctx.isSuperAdmin), but keeps this route consistent with the others if
    // the SuperAdmin-only requirement above is ever relaxed.
    if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
      return res.status(403).json({ success: false, message: "Not found" });
    }

    if (booking.isActive === false) return res.status(400).json({ error: "Already deleted" });

    const invoiceCount = await Invoice.countDocuments({
      bookingIds: booking._id,
      status: { $ne: "CANCELLED" },
    });
    if (invoiceCount > 0) {
      return res.status(409).json({
        error: "INVOICE_EXISTS",
        message: "Invoice already generated for this booking. Deletion not allowed. Reverse the invoice first.",
        invoiceCount,
      });
    }

    booking.isActive = false;
    booking.deletedAt = new Date();
    booking.deletedBy = req.user._id;
    booking.deletionReason = reason;
    booking.deletionNote = reasonNote ? String(reasonNote).trim() : undefined;
    await booking.save();

    res.json({ ok: true, success: true });
  } catch (err: any) {
    console.error("[ManualBookings DELETE]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/manual-bookings/:id/restore  (SuperAdmin only)
router.post("/:id/restore", requirePermission("manualBookings", "FULL"), async (req: any, res: any) => {
  try {
    const isSuperAdmin = Array.isArray(req.user.roles) && req.user.roles.includes("SUPERADMIN");
    if (!isSuperAdmin) {
      return res.status(403).json({ error: "Only SuperAdmin can restore bookings" });
    }

    const booking: any = await ManualBooking.findOne({ _id: req.params.id, isActive: false });
    if (!booking) return res.status(404).json({ error: "Deleted booking not found" });

    booking.isActive = true;
    booking.deletedAt = undefined;
    booking.deletedBy = undefined;
    booking.deletionReason = undefined;
    booking.deletionNote = undefined;
    await booking.save();

    res.json({ ok: true, booking: await bookingForResponse(req, booking, "POST /api/admin/manual-bookings/:id/restore") });
  } catch (err: any) {
    console.error("[ManualBookings RESTORE]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Attachments (ticket/voucher/internal/other) ────────────────────
 * infra/audit/manual-bookings-voucher-upload-audit.md. Every route below
 * uses the SAME two-tier gate: requirePermission() as the coarse module
 * check (matches whatever level view/upload/delete needs), then
 * canAccessBooking() as the per-record check — not the raw requirePermission-
 * only gate the old (pre-fix) PUT /:id used. 403 on deny, same as GET/PUT/:id.
 * ──────────────────────────────────────────────────────────────────── */

// POST /api/admin/manual-bookings/:id/attachments
router.post(
  "/:id/attachments",
  requirePermission("manualBookings", "READ"),
  attachmentUpload.single("file"),
  async (req: any, res: any) => {
    try {
      const booking: any = await ManualBooking.findById(req.params.id);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "READ")) {
        return res.status(403).json({ success: false, message: "Not found" });
      }

      const file = req.file;
      if (!file || !file.buffer) {
        return res.status(400).json({ error: "File is required" });
      }

      const type = String(req.body?.type || "").toLowerCase();
      if (!isAttachmentType(type)) {
        return res.status(400).json({ error: `type must be one of: ${ATTACHMENT_TYPES.join(", ")}` });
      }

      const uploaderId = String(req.user._id || req.user.id || req.user.sub);
      const uploaded = await uploadBufferToS3({
        buffer: file.buffer,
        mime: file.mimetype,
        originalName: file.originalname,
        customerId: String(booking.workspaceId),
        createdBy: uploaderId,
        keyPrefix: `bookings/attachments/${booking._id}`,
      });

      booking.attachments.push({
        type,
        originalFilename: file.originalname,
        s3Key: uploaded.key,
        size: file.size,
        mimeType: file.mimetype,
        uploadedBy: req.user._id,
        uploadedAt: new Date(),
      });
      await booking.save();

      const created = booking.attachments[booking.attachments.length - 1];
      // A booked request's documents follow its booking (a replaced ticket).
      await syncRequestFromManualBooking(booking, req.user);
      res.status(201).json({ ok: true, attachment: created });

      // Queue AI extraction for PDFs/images. Deliberately AFTER the response
      // and not awaited: the request path must stay a pure upload, and this is
      // one small indexed insert whose outcome the client has no use for. The
      // extractor itself is never called here — the sweep worker owns that.
      // enqueueExtraction() no-ops on non-extractable types and is idempotent
      // on the S3 key, so a retry can never double-queue a file.
      enqueueExtraction({
        sourceModule: "manualBookings",
        sourceId: booking._id,
        bookingId: booking._id,
        workspaceId: booking.workspaceId,
        attachmentId: created?._id,
        attachmentRef: uploaded.key,
        originalFilename: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        typeHint: bookingTypeToVoucherHint(booking.type),
      }).catch((e: any) =>
        console.error("[ManualBookings ATTACHMENTS enqueue extraction]", e?.message),
      );
    } catch (err: any) {
      console.error("[ManualBookings ATTACHMENTS upload]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

// ─── Send ticket / voucher email (docs/audits/booking-emails-plan.md §7.4) ──
// manualBookings WRITE + canAccessBooking WRITE; never an enquiry. The desk
// picks TO / CC (pre-filled from the company's settings) and the customer
// files; BCC is the global list, never shown or editable. Rate-limited.

/** The booking a ticket email is for, or the HTTP refusal (null = answered). */
async function ticketEmailBooking(req: any, res: any): Promise<any | null> {
  if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) {
    res.status(404).json({ error: "Booking not found" });
    return null;
  }
  const booking: any = await ManualBooking.findById(req.params.id).lean();
  if (!booking) {
    res.status(404).json({ error: "Booking not found" });
    return null;
  }
  if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
    res.status(403).json({ success: false, message: "Not found" });
    return null;
  }
  const channel = String(booking?.metadata?.channel || "");
  if (channel === ADMIN_ENQUIRY_CHANNEL || channel === ENQUIRY_WEBSITE_FORM) {
    res.status(409).json({ ok: false, code: "ENQUIRY", error: "An enquiry has no ticket or voucher to email." });
    return null;
  }
  return booking;
}

const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map((x) => String(x ?? "")) : undefined);

// GET /api/admin/manual-bookings/:id/ticket-email/preview
router.get(
  "/:id/ticket-email/preview",
  requirePermission("manualBookings", "WRITE"),
  async (req: any, res: any) => {
    try {
      const booking = await ticketEmailBooking(req, res);
      if (!booking) return;
      const files = (booking.attachments || []).filter((a: any) => CUSTOMER_DOCUMENT_TYPES.has(String(a?.type)));
      const actor = await deskActorOf(req);
      const ids = strList(req.query.attachmentIds) ?? (typeof req.query.attachmentIds === "string" && req.query.attachmentIds
        ? String(req.query.attachmentIds).split(",")
        : files.map((a: any) => String(a._id)));
      const generate = String(req.query.generate || "") === "1" || String(req.query.generate || "") === "true";
      // TO / CC as the desk has them now (the preview's "sent to" line follows the chips).
      const listParam = (v: unknown) => (typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : undefined);
      const to = listParam(req.query.to);
      const cc = listParam(req.query.cc);
      const typed = to !== undefined || cc !== undefined ? { to: to ?? [], cc: cc ?? [] } : {};
      const p = await previewBookingEmail({ kind: "MANUAL", bookingId: booking._id, trigger: "MANUAL", attachmentIds: ids, generate, actor, ...typed });
      const note = await requestDocumentsNote(booking);
      const warnings = [...p.warnings];
      if (emailsSwitchedOff()) warnings.unshift(EMAILS_OFF_MESSAGE);
      res.json({
        ok: true,
        to: p.to,
        cc: p.cc,
        bccCount: p.bccCount,
        dropped: p.dropped,
        attachments: files.map((a: any) => ({ id: String(a._id), name: a.originalFilename, type: a.type, size: Number(a.size || 0) })),
        canGenerate: !!p.linked,
        generateKind: p.linked?.kind || null,
        subject: p.subject,
        html: p.html,
        warnings,
        isTest: p.isTest,
        isDemo: p.isDemo,
        emailsOff: emailsSwitchedOff(),
        maxBytes: bookingEmailMaxBytes(),
        maxRecipients: MAX_RECIPIENTS,
        requestNote: note
          ? { emailedAt: note.emailedAt, emailedAtText: istStamp(note.emailedAt), attachmentIds: note.attachmentIds }
          : null,
      });
    } catch (err: any) {
      sendErrorResponse(res, err, "MB ticket-email preview");
    }
  },
);

// POST /api/admin/manual-bookings/:id/ticket-email { to[], cc[], attachmentIds[], generate? }
router.post(
  "/:id/ticket-email",
  requirePermission("manualBookings", "WRITE"),
  async (req: any, res: any) => {
    try {
      const booking = await ticketEmailBooking(req, res);
      if (!booking) return;
      const body = req.body || {};
      const r = await sendBookingEmail({
        kind: "MANUAL",
        bookingId: booking._id,
        trigger: "MANUAL",
        to: strList(body.to) ?? [],
        cc: strList(body.cc) ?? [],
        attachmentIds: strList(body.attachmentIds) ?? [],
        generate: body.generate === true,
        actor: await deskActorOf(req),
      });
      sendResultResponse(res, r);
    } catch (err: any) {
      sendErrorResponse(res, err, "MB ticket-email send");
    }
  },
);

// GET /api/admin/manual-bookings/:id/ticket-emails — this booking's email log
router.get(
  "/:id/ticket-emails",
  requirePermission("manualBookings", "WRITE"),
  async (req: any, res: any) => {
    try {
      const booking = await ticketEmailBooking(req, res);
      if (!booking) return;
      const subjects: Array<{ kind: "MANUAL" | "SBT_FLIGHT" | "SBT_HOTEL"; bookingId: unknown }> = [{ kind: "MANUAL", bookingId: booking._id }];
      // A mirrored SBT booking's own emails (auto / resend) belong to this list too.
      if (booking.sbtLink?.bookingId) {
        subjects.push({ kind: booking.sbtLink.model === "SBTHotelBooking" ? "SBT_HOTEL" : "SBT_FLIGHT", bookingId: booking.sbtLink.bookingId });
      }
      res.json({
        ok: true,
        emailsOff: emailsSwitchedOff(),
        canGenerate: !!booking.sbtLink?.bookingId,
        customerDocuments: (booking.attachments || []).filter((a: any) => CUSTOMER_DOCUMENT_TYPES.has(String(a?.type))).length,
        logs: await bookingEmailLogView(subjects, { staff: true }),
      });
    } catch (err: any) {
      sendErrorResponse(res, err, "MB ticket-email log");
    }
  },
);

// GET /api/admin/manual-bookings/:id/attachments
router.get(
  "/:id/attachments",
  requirePermission("manualBookings", "READ"),
  async (req: any, res: any) => {
    try {
      const booking: any = await ManualBooking.findById(req.params.id)
        .select("workspaceId createdBy assignPerson assignmentStatus attachments")
        .lean();
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "READ")) {
        return res.status(403).json({ success: false, message: "Not found" });
      }

      res.json({ ok: true, attachments: booking.attachments || [] });
    } catch (err: any) {
      console.error("[ManualBookings ATTACHMENTS list]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

// GET /api/admin/manual-bookings/:id/attachments/:attId/url
router.get(
  "/:id/attachments/:attId/url",
  requirePermission("manualBookings", "READ"),
  async (req: any, res: any) => {
    try {
      const booking: any = await ManualBooking.findById(req.params.id)
        .select("workspaceId createdBy assignPerson assignmentStatus attachments")
        .lean();
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "READ")) {
        return res.status(403).json({ success: false, message: "Not found" });
      }

      const attachment = (booking.attachments || []).find(
        (a: any) => String(a._id) === req.params.attId,
      );
      if (!attachment) return res.status(404).json({ error: "Attachment not found" });

      // ?view=1 — same route, same access check, same short TTL as Download;
      // only the presign call differs (see s3Presign.ts).
      const view = req.query.view === "1" || req.query.view === "true";
      const url = await presignGetObject({
        bucket: env.S3_BUCKET,
        key: attachment.s3Key,
        filename: attachment.originalFilename,
        expiresInSeconds: env.PRESIGN_TTL,
        view,
        contentType: attachment.mimeType,
      });

      res.json({ ok: true, url, expiresIn: env.PRESIGN_TTL });
    } catch (err: any) {
      console.error("[ManualBookings ATTACHMENTS url]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

// PATCH /api/admin/manual-bookings/:id/attachments/:attId — change the type
// (Ticket / Voucher / Internal / Other). Recorded on the attachment
// (typeChanges: who, when). A linked request's document list follows through
// the same sync as an upload: a booked request only gets its list refreshed,
// never a second "booking done" email.
router.patch(
  "/:id/attachments/:attId",
  requirePermission("manualBookings", "WRITE"),
  async (req: any, res: any) => {
    try {
      const type = String(req.body?.type || "").toLowerCase();
      if (!isAttachmentType(type)) {
        return res.status(400).json({ error: `type must be one of: ${ATTACHMENT_TYPES.join(", ")}` });
      }

      const booking: any = await ManualBooking.findById(req.params.id);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
        return res.status(403).json({ success: false, message: "Not found" });
      }

      const attachment = booking.attachments.id(req.params.attId);
      if (!attachment) return res.status(404).json({ error: "Attachment not found" });

      if (attachment.type === type) return res.json({ ok: true, attachment, requestSync: "none" });

      const lastFile = lastCustomerFileError(booking, attachment, type);
      if (lastFile) return res.status(409).json({ error: lastFile, code: "ATTACHMENT_REQUIRED" });

      const changes = Array.isArray(attachment.typeChanges) ? attachment.typeChanges : [];
      attachment.typeChanges = [
        ...changes,
        { from: attachment.type, to: type, by: req.user._id || req.user.sub, byName: personName(req.user), at: new Date() },
      ];
      attachment.type = type;
      await booking.save();
      const requestSync = await syncRequestFromManualBooking(booking, req.user);

      res.json({ ok: true, attachment, requestSync });
    } catch (err: any) {
      console.error("[ManualBookings ATTACHMENTS type]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

// DELETE /api/admin/manual-bookings/:id/attachments/:attId
router.delete(
  "/:id/attachments/:attId",
  requirePermission("manualBookings", "WRITE"),
  async (req: any, res: any) => {
    try {
      const booking: any = await ManualBooking.findById(req.params.id);
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
        return res.status(403).json({ success: false, message: "Not found" });
      }

      const attachment = booking.attachments.id(req.params.attId);
      if (!attachment) return res.status(404).json({ error: "Attachment not found" });

      // The other half of the status gate: a Done flight/hotel booking may
      // not be stripped of its last document either. Move it back to
      // Pending/WIP first, or upload the replacement before removing this.
      if (isAttachmentGated(booking) && booking.attachments.length <= 1) {
        return res.status(409).json({
          error: "This is the only attachment on a Done flight/hotel booking. Upload a replacement first, or move the booking back to Pending.",
          code: "ATTACHMENT_REQUIRED",
        });
      }
      const lastFile = lastCustomerFileError(booking, attachment, null);
      if (lastFile) return res.status(409).json({ error: lastFile, code: "ATTACHMENT_REQUIRED" });

      // No shared delete helper exists in utils/s3Upload.ts — inline
      // DeleteObjectCommand, same pattern as workspace.branding.ts / users.ts.
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: attachment.s3Key }));
      } catch (s3Err: any) {
        console.warn("[ManualBookings ATTACHMENTS delete] S3 object delete failed (continuing)", s3Err?.message);
      }

      attachment.deleteOne();
      await booking.save();
      await syncRequestFromManualBooking(booking, req.user);

      res.json({ ok: true });
    } catch (err: any) {
      console.error("[ManualBookings ATTACHMENTS delete]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

/* ── Extracted documents (AI ticket extraction) ─────────────────────
 * Read/review surface over the ExtractedDocument master table for one
 * booking. Same two-tier gate as the attachment routes above:
 * requirePermission() for the module, then canAccessBooking() per record —
 * and every query is additionally pinned to the booking's own workspaceId so
 * a row can never be read or written across tenants.
 *
 * Extraction itself is not triggered from here; the sweep worker owns it
 * (workers/documentExtractionWorker.ts). Review is not a gate: rows are
 * stored and served whatever `verified` says.
 * ──────────────────────────────────────────────────────────────────── */

// GET /api/admin/manual-bookings/:id/extracted-documents
router.get(
  "/:id/extracted-documents",
  requirePermission("manualBookings", "READ"),
  async (req: any, res: any) => {
    try {
      const booking: any = await ManualBooking.findById(req.params.id)
        .select("workspaceId createdBy assignPerson assignmentStatus type")
        .lean();
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "READ")) {
        return res.status(403).json({ success: false, message: "Not found" });
      }

      const docs = await ExtractedDocument.find({
        bookingId: booking._id,
        workspaceId: booking.workspaceId,
      })
        // extractedJson is the full voucher and can be large; the review table
        // renders flightRows, so keep it off the list payload.
        .select("-extractedJson")
        .sort({ createdAt: 1 })
        .lean();

      res.json({ ok: true, documents: docs });
    } catch (err: any) {
      console.error("[ManualBookings EXTRACTED list]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

// PATCH /api/admin/manual-bookings/:id/extracted-documents/:docId
// Inline review edits: corrected flightRows and/or the verified flag.
router.patch(
  "/:id/extracted-documents/:docId",
  requirePermission("manualBookings", "WRITE"),
  async (req: any, res: any) => {
    try {
      const booking: any = await ManualBooking.findById(req.params.id)
        .select("workspaceId createdBy assignPerson assignmentStatus")
        .lean();
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
        return res.status(403).json({ success: false, message: "Not found" });
      }

      const doc: any = await ExtractedDocument.findOne({
        _id: req.params.docId,
        bookingId: booking._id,
        workspaceId: booking.workspaceId,
      });
      if (!doc) return res.status(404).json({ error: "Extracted document not found" });

      // Only these two are writable. extractedJson stays exactly as the
      // extractor produced it — it is the audit trail of what the model
      // actually said, and operator corrections belong in flightRows.
      if (Array.isArray(req.body?.flightRows)) {
        doc.flightRows = req.body.flightRows.map((r: any, i: number) => ({
          ...r,
          passengerIndex: Number.isFinite(r?.passengerIndex) ? r.passengerIndex : i,
          segmentIndex: Number.isFinite(r?.segmentIndex) ? r.segmentIndex : 0,
        }));
      }

      if (typeof req.body?.verified === "boolean") {
        doc.verified = req.body.verified;
        doc.verifiedBy = req.body.verified ? req.user._id : undefined;
        doc.verifiedAt = req.body.verified ? new Date() : undefined;
      }

      await doc.save();
      // Corrected rows feed Travel Spend's ticket fallback (departure time,
      // cabin) — refresh the booking's mirror row. Never fails the request.
      if (Array.isArray(req.body?.flightRows)) await refreshBookingMirrorSafely(doc);
      res.json({ ok: true, document: doc.toObject() });
    } catch (err: any) {
      console.error("[ManualBookings EXTRACTED patch]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

// POST /api/admin/manual-bookings/:id/extracted-documents/:docId/retry
// Put a failed row back in the queue with a fresh attempt budget. The worker
// picks it up on its next sweep; nothing runs inline here.
router.post(
  "/:id/extracted-documents/:docId/retry",
  requirePermission("manualBookings", "WRITE"),
  async (req: any, res: any) => {
    try {
      const booking: any = await ManualBooking.findById(req.params.id)
        .select("workspaceId createdBy assignPerson assignmentStatus")
        .lean();
      if (!booking) return res.status(404).json({ error: "Booking not found" });

      if (!canAccessBooking(await bookingAccessContextFromReq(req), booking, "WRITE")) {
        return res.status(403).json({ success: false, message: "Not found" });
      }

      const doc: any = await ExtractedDocument.findOne({
        _id: req.params.docId,
        bookingId: booking._id,
        workspaceId: booking.workspaceId,
      });
      if (!doc) return res.status(404).json({ error: "Extracted document not found" });

      // `skipped` is terminal by design (the file is too large to ever send),
      // so retrying it would just re-park it every sweep.
      if (doc.status !== "failed") {
        return res.status(409).json({ error: `Only failed documents can be retried (this one is ${doc.status}).` });
      }

      doc.status = "pending";
      doc.attempts = 0;
      doc.claimedAt = null;
      // Clear any backoff left over from the failure run, so a human-triggered
      // retry is picked up by the next sweep rather than waiting one out.
      doc.nextAttemptAt = new Date();
      doc.error = undefined;
      await doc.save();

      res.json({ ok: true, document: doc.toObject() });
    } catch (err: any) {
      console.error("[ManualBookings EXTRACTED retry]", err.message);
      res.status(500).json({ error: err.message });
    }
  },
);

/* ── Import from SBT = link now (spec §3.1, P1) ──────────────────── */

/**
 * Invoice pricing for an SBT booking — kept for callers of the old import
 * helper; the figures are services/sbtManualLink.ts sbtLinkPricing's: cost =
 * paid − the recorded margin (add-ons at cost), quoted = the charge; without a
 * margin record, cost = the supplier net (+ extras).
 */
export function sbtImportPricing(sbtDoc: any) {
  const { actualPrice, quotedPrice } = sbtLinkPricing(sbtDoc);
  return { actualPrice, quotedPrice, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR" };
}

// POST /api/admin/manual-bookings/import-from-sbt
//
// Staff "link this one now" from the repair view. The SAME service as the
// automatic link (services/sbtManualLink.ts), so the mapping, the price lock
// and the idempotency are identical — two staff (or staff and the hook)
// importing at once get one booking (unique index on sbtLink.bookingId).
// Works with the automatic switch off. Refuses test, cancelled and
// not-yet-confirmed bookings. Response shape unchanged.
router.post("/import-from-sbt", requirePermission("manualBookings", "FULL"), async (req: any, res: any) => {
  try {
    const { bookingIds } = req.body as { bookingIds: string[] };
    if (!Array.isArray(bookingIds) || !bookingIds.length) {
      return res.status(400).json({ error: "bookingIds array is required" });
    }

    let imported = 0;
    let skipped = 0;
    let failed = 0;
    const details: { bookingId: string; status: string; bookingRef?: string; error?: string }[] = [];
    const fail = (bookingId: string, error: string) => {
      failed++;
      details.push({ bookingId, status: "failed", error });
    };

    for (const bookingId of bookingIds) {
      if (!mongoose.isValidObjectId(bookingId)) { fail(String(bookingId), "source booking not found"); continue; }
      let model: "SBTBooking" | "SBTHotelBooking" = "SBTBooking";
      let sbtDoc: any = await SBTBooking.findById(bookingId).lean();
      if (!sbtDoc) {
        sbtDoc = await SBTHotelBooking.findById(bookingId).lean();
        model = "SBTHotelBooking";
      }
      if (!sbtDoc) { fail(bookingId, "source booking not found"); continue; }
      // Internal test bookings are never imported (and so never invoiced).
      if (sbtDoc.isTest === true) { fail(bookingId, "test booking — not imported"); continue; }
      // A cancelled SBT booking is not a sale.
      const st = String(sbtDoc.status || "").toUpperCase();
      if (st === "CANCELLED" || st === "CANCEL_PENDING") { fail(bookingId, "cancelled booking — not imported"); continue; }

      const r = await ensureLinkedManualBooking(model, sbtDoc, { via: "IMPORT", actor: { _id: req.user?._id, email: req.user?.email } });
      if (r.status === "created") {
        imported++;
        details.push({ bookingId, status: "imported", bookingRef: r.booking.bookingRef });
      } else if (r.status === "exists") {
        skipped++;
        details.push({ bookingId, status: "skipped", bookingRef: r.booking.bookingRef });
      } else if (r.status === "skipped") {
        fail(bookingId, r.reason === "NOT_CONFIRMED" ? "not confirmed yet — not imported" : "not imported");
      } else {
        fail(bookingId, r.error);
      }
    }

    res.json({ ok: true, imported, skipped, failed, details });
  } catch (err: any) {
    console.error("[ManualBookings import-from-sbt]", err.message);
    res.status(500).json({ error: err.message });
  }
});

export default router;
