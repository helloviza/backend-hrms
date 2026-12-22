import express from "express";
import type { Response } from "express";
import ExcelJS from "exceljs";
import archiver from "archiver";
import mongoose from "mongoose";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { GetObjectCommand } from "@aws-sdk/client-s3";
import { requireAuth } from "../middleware/auth.js";
import { requireBillingStaff } from "../middleware/requireBillingStaff.js";
import { requirePlatformStaff } from "../middleware/requirePlatformAdmin.js";
import { requirePermission, requireAnyPermission } from "../middleware/requirePermission.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import { requireInvoiceAccess } from "../middleware/requireInvoiceAccess.js";
import Invoice from "../models/Invoice.js";
import {
  assertInvoiceTransition, InvoiceTransitionError, type InvoiceTransitionRoute,
} from "../utils/invoiceLifecycle.js";
// Loyalty: one non-throwing, non-awaited call after each committed invoice
// write; the reconciler derives points from the invoice's current state.
import { loyaltyTouch } from "../services/loyalty.js";

/** Runs the invoice state machine; on refusal answers 400 with its message and
 *  returns true so the caller can `return`. Non-lifecycle errors propagate. */
function refuseTransition(
  res: Response,
  from: string,
  to: string,
  opts: { via: InvoiceTransitionRoute; reason?: string | null },
): boolean {
  try {
    assertInvoiceTransition(from, to, opts);
    return false;
  } catch (e) {
    if (e instanceof InvoiceTransitionError) {
      res.status(e.httpStatus).json({ error: e.message });
      return true;
    }
    throw e;
  }
}

/* ── Workspace router (no requireAdmin — separate mount) ──────────── */
// Mounted at: /api/invoices/workspace
// Accessible to WORKSPACE_LEADER, TENANT_ADMIN, CUSTOMER with a valid workspace

export const workspaceRouter = express.Router();

workspaceRouter.use(requireAuth);
workspaceRouter.use(requireWorkspace);

// The billing access rule lives in middleware/requireInvoiceAccess.ts (shared
// with routes/myRewards.ts).
workspaceRouter.use(requireInvoiceAccess);

/**
 * The caller's own invoices. Invoice.workspaceId holds the CustomerWorkspace._id,
 * or the Customer._id when the client had no workspace at generation
 * (resolveInvoiceWorkspace in services/invoiceGeneration.service.ts). Both ids
 * come from the workspace requireWorkspace resolved for THIS caller
 * (CustomerWorkspace.customerId is unique, so it names this company only) —
 * never from the request. Unlike invoiceTenantClause there is no HOUSE
 * "unrestricted" case: the portal only ever shows the caller's own company.
 */
function ownWorkspaceInvoiceClause(req: any): Record<string, any> {
  const ids = [...new Set([req.workspaceObjectId, req.workspace?.customerId].map((v) => String(v ?? "")))]
    .filter((v) => /^[a-f0-9]{24}$/i.test(v))
    .map((v) => new mongoose.Types.ObjectId(v));
  return ids.length ? { workspaceId: { $in: ids }, ...NOT_BILLED_TO_PERSON } : { _id: { $in: [] } };
}

/**
 * Traveller billing (docs/audits/traveller-billing-audit.md §3, decision D2):
 * an invoice made out to a PERSON (clientDetails.billToKind INDIVIDUAL — a
 * traveller billed on a partner's booking, or SBT "My name") keeps the
 * company's workspaceId, so the partner's revenue share counts it, but it is
 * not the company's dues and carries the person's details. Every company-facing
 * read (portal list, PDF, declare-payment, credit notes, My Space overview)
 * leaves it out. `$ne` also matches the field being absent, i.e. every
 * existing invoice.
 */
export const NOT_BILLED_TO_PERSON = { "clientDetails.billToKind": { $ne: "INDIVIDUAL" } } as const;

// GET /api/invoices/workspace/mine
workspaceRouter.get("/mine", async (req: any, res: any) => {
  try {
    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 20);

    const filter: Record<string, any> = ownWorkspaceInvoiceClause(req);

    if (req.query.status) filter.status = req.query.status;

    if (req.query.dateFrom || req.query.dateTo) {
      filter.generatedAt = {};
      if (req.query.dateFrom) filter.generatedAt.$gte = new Date(req.query.dateFrom);
      if (req.query.dateTo)   filter.generatedAt.$lte = new Date(req.query.dateTo);
    }

    if (req.query.search) {
      filter.invoiceNo = { $regex: req.query.search, $options: "i" };
    }

    const [invoices, total] = await Promise.all([
      Invoice.find(filter)
        .sort({ generatedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Invoice.countDocuments(filter),
    ]);

    res.json({ ok: true, invoices, total, page, totalPages: Math.ceil(total / limit) });
  } catch (err: any) {
    console.error("[Invoices workspace/mine]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/invoices/workspace/:id/pdf
// Workspace-scoped PDF generation — no requireAdmin needed.
// Invoice must belong to req.workspaceObjectId.
workspaceRouter.post("/:id/pdf", async (req: any, res: any) => {
  try {
    const invoice = await Invoice.collection.findOne({
      _id: new mongoose.Types.ObjectId(req.params.id),
      ...ownWorkspaceInvoiceClause(req),
    });
    if (!invoice) return res.status(404).json({ error: "Invoice not found" });

    const enrichedClient = await enrichClientDetails(invoice);
    // A settled invoice must not print an amount due — the top boxes read
    // BALANCE DUE "Paid" / DUE DATE "NA" (utils/invoiceHeaderDisplay.ts;
    // CANCELLED follows from the status). PAID only: PAYMENT_DECLARED is the
    // customer's own claim awaiting finance (see declare-payment below), and
    // printing it as paid would let the payer settle their own invoice.
    // Unlike the D2C receipt, a B2B invoice KEEPS its bank block.
    const pdfBuffer = await generateInvoicePdf(
      { ...invoice, clientDetails: enrichedClient } as any,
      undefined,
      { paid: invoice.status === "PAID" },
    );

    const s3 = new S3Client({
      region: env.AWS_REGION,
      credentials:
        env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
          ? { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY }
          : undefined,
    });

    const key    = `invoices/${invoice.invoiceNo}.pdf`;
    const bucket = env.S3_BUCKET;

    await s3.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: pdfBuffer, ContentType: "application/pdf" }));

    const pdfUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: bucket, Key: key, ResponseContentDisposition: `inline; filename="${invoice.invoiceNo}.pdf"` }),
      { expiresIn: 3600 },
    );

    await Invoice.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(req.params.id), ...ownWorkspaceInvoiceClause(req) },
      { $set: { pdfUrl } },
    );

    res.json({ ok: true, pdfUrl });
  } catch (err: any) {
    console.error("[Invoices workspace/pdf]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/invoices/workspace/:id/declare-payment
// Customer-only transition: SENT -> PAYMENT_DECLARED, nothing else. This is
// a CLAIM ("I've paid"), not a receipt — finance still confirms it into PAID
// via the existing staff PUT /admin/invoices/:id/status route (unchanged;
// its only guards are "no re-marking CANCELLED" and "no DRAFT->PAID", so
// PAYMENT_DECLARED->PAID already works there with zero code change).
// Workspace-scoped (invoice must belong to req.workspaceObjectId, same as
// the /pdf route above) and gated by requireInvoiceAccess (applied to the
// whole workspaceRouter above) — canViewBilling or WorkspaceLeader, same as
// viewing the list. A customer can never set DRAFT/CANCELLED/PAID directly,
// and can never move a DRAFT, PAYMENT_DECLARED, PAID, or CANCELLED invoice
// through this route — only a SENT one.
workspaceRouter.put("/:id/declare-payment", async (req: any, res: any) => {
  try {
    const invoice: any = await Invoice.findOne({
      _id: req.params.id,
      ...ownWorkspaceInvoiceClause(req),
    });
    if (!invoice) return res.status(404).json({ error: "Invoice not found" });

    if (invoice.status !== "SENT") {
      return res.status(400).json({
        error: `Only a SENT invoice can be marked as paid (current status: ${invoice.status}).`,
      });
    }
    if (refuseTransition(res, invoice.status, "PAYMENT_DECLARED", { via: "declare-payment" })) return;

    const now = new Date();
    const oldValues = { status: "SENT" };
    const newValues: Record<string, unknown> = { status: "PAYMENT_DECLARED", paymentDeclaredAt: now };

    invoice.status = "PAYMENT_DECLARED";
    invoice.paymentDeclaredAt = now;
    invoice.paymentDeclaredBy = req.user._id;
    invoice.editedAt = now;
    invoice.editedBy = req.user._id;
    if (!invoice.editHistory) invoice.editHistory = [];
    invoice.editHistory.push({
      editedAt: now,
      editedBy: req.user._id,
      fieldsChanged: ["status"],
      oldValues,
      newValues,
      source: "customer_portal",
    });

    await invoice.save();
    loyaltyTouch({ invoiceId: invoice._id });
    res.json({ ok: true, invoice });
  } catch (err: any) {
    console.error("[Invoices workspace/declare-payment]", err.message);
    res.status(500).json({ error: err.message });
  }
});

import ManualBooking from "../models/ManualBooking.js";
import { flushMirrorResync } from "../utils/mirrorResyncHooks.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import Customer from "../models/Customer.js";
import CreditNote from "../models/CreditNote.js";
import { generateInvoicePdf, prefetchInvoiceAssets } from "../utils/invoicePdf.js";
import { REGISTER_GST_COLUMNS, registerGstCells } from "../utils/invoiceRegister.js";
import { getCompanySettings } from "../models/CompanySettings.js";
import { cleanSac } from "../utils/sacCodes.js";
import { buildLineItemsForBooking, buildCombinedLineItems } from "../utils/invoiceLineItems.js";
import { detectGSTType, calculateGSTAmounts, type GSTType } from "../utils/gstDetection.js";
import { env } from "../config/env.js";
import { resolveCustomerState, buildAddressStr } from "../utils/invoiceClient.js";
import {
  buildInvoiceContext, createInvoiceFromBookings, InvoiceGenerationError, claimBookingsForInvoice, resolveInvoiceWorkspace,
} from "../services/invoiceGeneration.service.js";
import { snapshotPartnerShareSafe, clearPartnerShareSafe } from "../services/partnerRevenue.js";
import { resolveSellerGstProfile, SellerGstinNotFoundError } from "../utils/sellerGstResolver.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { isHouseCallerContext } from "../utils/bookingAccess.js";
import { parseISTStart, parseISTEnd, istDateString, billingPeriodIST } from "../utils/dateIST.js";
import User from "../models/User.js";
import { buildInvoiceQueryFilter } from "./invoices.filters.js";
import { partnerBookingIds } from "../services/partnerLeadBooking.js";
import { normalizeGstStatus } from "../utils/customerGst.js";
import { allInclusiveRefusal, ALL_INCLUSIVE_NOT_ALLOWED, parseInvoiceLayout, type InvoiceLayout } from "../utils/invoiceLayout.js";import { cancelLinksAfterSubjectCancelled } from "../services/paymentRequests.js";
import {
  billingOwnUserId, bookingCreatorClause, ownInvoiceClause, invoiceOwnedBy, bookingRefsNotCreatedBy,
} from "../utils/billingOwnScope.js";
import {
  archiveInvoice, archivePreview, releaseReservation, reservationsForBookings, reuseRefusal, ReissueError,
  retryArchiveSideEffects,
} from "../services/invoiceReissue.js";
import ArchivedInvoice from "../models/ArchivedInvoice.js";
import InvoiceNumberReservation from "../models/InvoiceNumberReservation.js";
import { UserPermission } from "../models/UserPermission.js";
import { storeInvoicePdf, presignArchivedInvoicePdf } from "../utils/invoicePdfStore.js";
import { reservedIndexAvailable, RESERVED_INDEX_UNAVAILABLE_MESSAGE } from "../bootstrap/ensureInvoiceReissueIndexes.js";
import {
  hasMixedBillTo, MIXED_BILL_TO, MIXED_BILL_TO_MESSAGE,
  needsTravellerBillTo, TRAVELLER_BILL_TO_REQUIRED, TRAVELLER_BILL_TO_REQUIRED_MESSAGE,
} from "../services/invoiceBillTo.js";


/** Today's IST calendar date as YYYY-MM-DD, for the "settled today" stat.
 *  The server may run in any timezone (App Runner is UTC), so "today" has to
 *  be asked of Asia/Kolkata explicitly rather than taken from the local clock —
 *  otherwise between 00:00 and 05:30 IST it reports yesterday. */
function todayIST(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

const router = express.Router();

router.use(requireAuth);
// Staff door only; the per-route requirePermission grant decides access.
router.use(requireBillingStaff);
// A customer company's admin (requireBillingStaff still admits one through
// requireAdmin) is READ-ONLY here, on its own workspace's invoices: every
// write — generate / bulk-generate (the Plumtrips invoice series), edit,
// status, cancel, reverts, bulk marks, PDF — is Plumtrips staff only.
//
// READ_ONLY_POSTS are reads, not writes: the POST twins of GET /reservations
// and GET /reservations/check. They take the booking id list in the body
// because the prod WAF (AWSManagedRulesCommonRuleSet → SizeRestrictions_
// QUERYSTRING) refuses a query string over 2,048 bytes — about 74 booking ids
// — with a bare 403 that has no CORS headers ("Failed to fetch", 2026-11-30).
// They keep the GETs' gate exactly, so they skip this write gate like a GET.
const READ_ONLY_POSTS = new Set(["/reservations/list", "/reservations/check"]);
router.use((req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD") return next();
  if (req.method === "POST" && READ_ONLY_POSTS.has(req.path)) return next();
  return requirePlatformStaff(req, res, next);
});

/* ── Admin read-path scoping ──────────────────────────────────────────
 *
 * THE TENANT GATE FOR EVERY ADMIN INVOICE READ. Before this existed, the
 * admin list/export/bulk-pdf/activity/insight handlers each built their own
 * `filter` starting from `{}` and never consulted the caller's workspace at
 * all — requirePermission("invoices","READ") ATTACHES req.permissionScope but
 * does no filtering of its own, and requireWorkspace only proves that *a*
 * workspace resolved, not that the rows belong to it. Any invoices:READ holder
 * could therefore read every invoice of every tenant.
 *
 * That was not theoretical: routes/saas.signup.ts (mounted PUBLIC at /api/saas,
 * no requireAuth) provisions every self-service signup with
 * invoices: { access: "FULL", scope: "ALL" }. Three of the six live holders of
 * that grant are such self-signed-up tenant admins, not Plumtrips staff.
 *
 * CONSEQUENCE FOR THIS GATE'S DESIGN: the bypass must NOT key off
 * permissionScope === "ALL". All six holders carry scope ALL, so that test
 * would preserve the leak exactly. It keys off SuperAdmin / HOUSE only —
 * the same rule the bookings list uses (routes/manualBookings.ts ~552-596),
 * where ALL-scope relaxes only the booking-workflow own-scope sub-tier and
 * never the tenant gate itself.
 *
 * DELIBERATELY NOT PORTED from that route: its createdBy / PENDING_TO_ASSIGN /
 * assignPerson carve-outs. Those encode booking triage workflow and have no
 * invoice equivalent — an invoice has no assignee and no intake queue. The
 * required behaviour here is plain workspace-level isolation.
 *
 * Scope OWN (2026-10-07) is a SEPARATE gate on top of this one — see
 * invoiceOwnGate / invoiceInCallerScope below and utils/billingOwnScope.ts.
 */

/**
 * The caller's own tenant as a query clause, or null for "no restriction".
 *
 * Null (unrestricted) for exactly two callers, matching the bookings gate:
 * a genuine platform SUPERADMIN, and HOUSE staff — both manage all tenants.
 *
 * ID-SPACE: Invoice.workspaceId is declared ref:"CustomerWorkspace", but the
 * collection demonstrably holds a MIX of CustomerWorkspace._id and Customer._id
 * in that one field — which is why the caller-supplied workspaceId filter has
 * always had to query both spaces. The gate therefore probes both too; matching
 * only the declared space would silently hide a tenant's own legacy invoices
 * from them.
 *
 * FAIL CLOSED: a caller whose tenant resolves in NEITHER space gets
 * `_id: {$in: []}` — an empty result — never an absent clause. An absent clause
 * is what "return everything" looks like, and is the precise shape of the bug
 * being fixed.
 *
 * Credit notes use this SAME rule (routes/creditNotes.ts): a credit note's
 * workspaceId is copied verbatim from its invoice, so it lives in the same
 * mixed id-space.
 */
export function invoiceTenantClause(req: any): Record<string, any> | null {
  if (isSuperAdmin(req)) return null;

  const ctx = {
    callerId: String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? ""),
    customerId: req.workspace?.customerId ?? null,
    workspaceObjectId: req.workspaceObjectId,
    permissionScope: req.permissionScope,
    isSuperAdmin: false,
  };
  if (isHouseCallerContext(ctx)) return null;

  const tenantOr: any[] = [];
  // CustomerWorkspace._id space — the declared ref, so the common case.
  if (ctx.workspaceObjectId && mongoose.Types.ObjectId.isValid(String(ctx.workspaceObjectId))) {
    tenantOr.push({ workspaceId: new mongoose.Types.ObjectId(String(ctx.workspaceObjectId)) });
  }
  // Customer._id space — legacy rows written before the ref settled.
  if (ctx.customerId && mongoose.Types.ObjectId.isValid(String(ctx.customerId))) {
    tenantOr.push({ workspaceId: new mongoose.Types.ObjectId(String(ctx.customerId)) });
  }

  return tenantOr.length ? { $or: tenantOr } : { _id: { $in: [] } };
}

/**
 * Scope OWN (Plumtrips staff, utils/billingOwnScope.ts): only invoices that
 * carry a booking the caller created, or that the caller generated. Null —
 * no restriction — for scope ALL / WORKSPACE / TEAM, Super Admin and
 * non-Plumtrips callers. Applied ON TOP of the tenant gate, never instead.
 */
async function invoiceOwnGate(req: any): Promise<Record<string, any> | null> {
  const me = billingOwnUserId(req);
  return me ? ownInvoiceClause(me) : null;
}

/**
 * The tenant gate + the OWN gate, ready to AND onto an arbitrary base query.
 *
 * For the read paths that aren't filter-driven (/activity, /insight) and so
 * have no use for buildInvoiceReadFilter's status/date/search handling, but
 * must still be confined to the caller's tenant (and, for OWN, to their own
 * invoices). Pushes onto `$and`; never reassigns it.
 */
export async function invoiceReadScope(req: any): Promise<(base?: Record<string, any>) => Record<string, any>> {
  const gates = [invoiceTenantClause(req), invoicePersonGate(req), await invoiceOwnGate(req)].filter(Boolean) as Record<string, any>[];
  return (base: Record<string, any> = {}) =>
    gates.length ? { ...base, $and: [...(base.$and ?? []), ...gates] } : base;
}

/**
 * The tenant gate for ONE already-loaded invoice — the by-id routes (detail,
 * PDF, edit, cancel, status, reverts, add/eligible bookings) and the bulk mark
 * routes. Same rule as invoiceTenantClause, evaluated on the document: true
 * for Super Admin / HOUSE staff, otherwise the invoice's workspaceId must be
 * the caller's workspace in either id-space. Fails closed. Callers answer an
 * out-of-scope invoice exactly like a missing one (404 / "not found"), so a
 * tenant cannot even learn that another workspace's id exists.
 */
function invoiceInTenantScope(req: any, invoice: any): boolean {
  const gate = invoiceTenantClause(req);
  if (!gate) return true;
  // Made out to a person (traveller billing): never the tenant's (NOT_BILLED_TO_PERSON).
  if (invoice?.clientDetails?.billToKind === "INDIVIDUAL") return false;
  const allowed = (gate.$or ?? []).map((c: any) => String(c.workspaceId));
  return allowed.includes(String(invoice?.workspaceId ?? ""));
}

/**
 * Traveller billing: a caller confined to one tenant (invoiceTenantClause not
 * null) never sees an invoice made out to a person, even on its own
 * workspace. Null — no restriction — for Super Admin and Plumtrips staff, who
 * see and work them like any other. Kept apart from invoiceTenantClause, which
 * is also matched against bookings and reservations.
 */
export function invoicePersonGate(req: any): Record<string, any> | null {
  return invoiceTenantClause(req) ? { ...NOT_BILLED_TO_PERSON } : null;
}

/**
 * Every by-id route's gate: the tenant gate, then — for scope OWN — the
 * invoice must carry a booking the caller created or have been generated by
 * them. Out of scope answers exactly like a missing invoice (404 / "not found").
 */
export async function invoiceInCallerScope(req: any, invoice: any): Promise<boolean> {
  if (!invoiceInTenantScope(req, invoice)) return false;
  const me = billingOwnUserId(req);
  return me ? invoiceOwnedBy(me, invoice) : true;
}

/**
 * Scope OWN: the refs of any of these bookings the caller did NOT create
 * (empty when OWN does not apply). Generation, add-bookings and the PATCH
 * add path refuse the whole request when this is non-empty.
 */
async function bookingsNotTheirs(req: any, bookingIds: unknown[]): Promise<string[]> {
  const me = billingOwnUserId(req);
  return me ? bookingRefsNotCreatedBy(me, bookingIds) : [];
}

const notYourBookingsBody = (refs: string[]) => ({
  error: `You can only invoice bookings you created. Booked by someone else: ${refs.join(", ")}`,
  code: "NOT_YOUR_BOOKINGS",
  refs,
});

/**
 * Generation guard: true when any of these bookings belongs to a workspace
 * outside the caller's scope (ManualBooking.workspaceId shares the invoice
 * id-spaces, so the same clause applies). Unknown / malformed ids are left to
 * the generation service, which reports them as it always has.
 */
async function bookingsOutsideTenantScope(req: any, bookingIds: unknown[]): Promise<boolean> {
  const gate = invoiceTenantClause(req);
  if (!gate) return false;
  const ids = [...new Set(bookingIds.map(String))]
    .filter((id) => mongoose.Types.ObjectId.isValid(id))
    .map((id) => new mongoose.Types.ObjectId(id));
  if (!ids.length) return false;
  const [all, inScope] = await Promise.all([
    ManualBooking.countDocuments({ _id: { $in: ids } }),
    ManualBooking.countDocuments({ _id: { $in: ids }, $and: [gate] }),
  ]);
  return inScope < all;
}


/**
 * THE single filter builder for the admin invoice read paths that take
 * user-supplied filters: GET /, GET /export, GET /bulk-pdf. One copy of the
 * scope logic, not three.
 *
 * Clause placement is load-bearing. The tenant gate and the caller-supplied
 * workspaceId narrowing BOTH constrain `workspaceId`, so both go into `$and`
 * as separate entries. Writing them as two sibling `filter.workspaceId = …`
 * assignments would have the second silently overwrite the first — and since
 * the narrowing is the one a caller controls, that ordering would let a tenant
 * user pass ?workspaceId=<someone else's> and erase their own gate.
 *
 * The narrowing stays a NARROWING filter: ANDed with the gate, so staff can
 * focus one client while a tenant caller can never widen past their own.
 */
async function buildInvoiceReadFilter(req: any): Promise<Record<string, any>> {
  // Caller-supplied narrowing first (routes/invoices.filters.ts — no access
  // logic in there at all), then THIS file's gate ANDed on top. Two files, and
  // the security half is the half that stayed here.
  const filter = await buildInvoiceQueryFilter(req.query ?? {});

  const gate = invoiceTenantClause(req);
  // Append, never reassign — reassigning $and is how the gate gets dropped.
  if (gate) filter.$and = [...(filter.$and ?? []), gate];
  const person = invoicePersonGate(req);
  if (person) filter.$and = [...(filter.$and ?? []), person];
  const own = await invoiceOwnGate(req);
  if (own) filter.$and = [...(filter.$and ?? []), own];

  return filter;
}

/* ── GST helpers ─────────────────────────────────────────────────── */
// resolveCustomerState + buildAddressStr now live in utils/invoiceClient.ts
// (shared with the invoice-generation service). Imported above.

// Merges stored clientDetails snapshot with live Customer/Workspace data.
// Snapshot wins for any non-empty field (preserves audit trail).
// Live data fills gaps — handles old invoices where some fields were not
// snapshotted, and the Molnlycke-pattern where address only exists on CWS.
// EXCEPT the GSTIN: an issued invoice shows the GSTIN it was raised with, never
// whatever the customer record says today (a blank stays blank). gstStatus is
// the company's current GST status, for the "Unregistered (B2C)" line and the
// staff-only flags — it never alters the stored invoice.
export async function enrichClientDetails(invoice: any): Promise<any> {
  const snap = invoice.clientDetails ?? {};
  const wsIdStr = invoice.workspaceId?.toString();

  let liveCustomer: any = null;
  let cwsAddrRaw: any = {};

  if (wsIdStr) {
    // invoice.workspaceId is CustomerWorkspace._id in new invoices
    const cws = await CustomerWorkspace.findById(wsIdStr).lean() as any;
    if (cws?.customerId) {
      liveCustomer = await Customer.findById(cws.customerId).lean();
      cwsAddrRaw = cws.address ?? {};
    } else {
      // Legacy: workspaceId stored as Customer._id directly
      liveCustomer = await Customer.findById(wsIdStr).lean();
      if (liveCustomer) {
        const linkedCws = await CustomerWorkspace.findOne({
          customerId: (liveCustomer as any)._id.toString(),
        }).lean() as any;
        cwsAddrRaw = linkedCws?.address ?? {};
      }
    }
  }

  const custAddr: any = (liveCustomer as any)?.address ?? {};
  // Only fall back to workspace address when Customer has no structured address
  const addrSrc: any = (!custAddr.street && !custAddr.city) ? cwsAddrRaw : {};

  // A bill-to snapshot (an SBT booking invoiced to a chosen GSTIN or a person,
  // services/invoiceBillTo.ts) is the whole client block: nothing is filled
  // from the company's live record, and a person with no GSTIN is B2C.
  if (snap.billToKind === "COMPANY" || snap.billToKind === "INDIVIDUAL") {
    const liveStatus = normalizeGstStatus((liveCustomer as any)?.gstStatus);
    return {
      companyName:    snap.companyName    || "",
      gstin:          snap.gstin          || "",
      gstStatus:      snap.billToKind === "INDIVIDUAL" ? (snap.gstin ? "REGISTERED" : "UNREGISTERED") : (snap.gstin ? "REGISTERED" : liveStatus),
      state:          snap.state          || "",
      addressLine1:   snap.addressLine1   || "",
      addressLine2:   snap.addressLine2   || "",
      city:           snap.city           || "",
      pincode:        snap.pincode        || "",
      country:        snap.country        || "India",
      email:          snap.email          || "",
      contactPerson:  snap.contactPerson  || "",
      billingAddress: snap.billingAddress || "",
      billToKind:     snap.billToKind,
      ...(snap.billToRegistrationId ? { billToRegistrationId: snap.billToRegistrationId } : {}),
    };
  }

  const merged: any = {
    companyName:    snap.companyName    || (liveCustomer as any)?.legalName    || (liveCustomer as any)?.companyName || (liveCustomer as any)?.name || "",
    gstin:          snap.gstin          || "",
    gstStatus:      normalizeGstStatus((liveCustomer as any)?.gstStatus),
    state:          snap.state          || (liveCustomer as any)?.gstRegisteredState || custAddr.state || addrSrc.state  || "",
    addressLine1:   snap.addressLine1   || custAddr.street  || addrSrc.line1   || "",
    addressLine2:   snap.addressLine2   || custAddr.street2 || addrSrc.line2   || "",
    city:           snap.city           || custAddr.city    || addrSrc.city    || "",
    pincode:        snap.pincode        || custAddr.pincode  || addrSrc.pincode || "",
    country:        snap.country        || custAddr.country || addrSrc.country || "India",
    email:          snap.email          || (liveCustomer as any)?.contacts?.officialEmail || (liveCustomer as any)?.email || "",
    contactPerson:  snap.contactPerson  || "",
    billingAddress: snap.billingAddress || (liveCustomer as any)?.registeredAddress || "",
  };

  // Build billingAddress from structured fields when still empty (Loom Solar pattern:
  // has address.street but no registeredAddress)
  if (!merged.billingAddress && (merged.addressLine1 || merged.city)) {
    merged.billingAddress = buildAddressStr({
      addressLine1: merged.addressLine1,
      addressLine2: merged.addressLine2,
      city:         merged.city,
      state:        merged.state,
      country:      merged.country,
      pincode:      merged.pincode,
    });
  }

  return merged;
}

/* ── GST Preview ─────────────────────────────────────────────────── */

// GET /api/admin/invoices/gst-preview?customerId=X
/**
 * The client a preview may read: Generate's own lookup (findById on the booking's
 * Customer._id), behind the same tenant rule as every invoice read. A malformed
 * id, a missing client and another tenant's client all answer the same way, so a
 * tenant cannot learn that an id exists.
 */
async function previewCustomer(req: any, customerId: string): Promise<any | null> {
  if (!mongoose.Types.ObjectId.isValid(customerId)) return null;
  const customer: any = await Customer.findById(customerId).lean();
  if (!customer) return null;
  const gate = invoiceTenantClause(req);
  if (!gate) return customer;
  const allowed = (gate.$or ?? []).map((c: any) => String(c.workspaceId));
  return allowed.includes(String(customer._id)) || allowed.includes(String(customer.workspaceId ?? ""))
    ? customer
    : null;
}

// GET /api/admin/invoices/gst-preview?customerId=&sellerGstin=&customerStateOverride=&gstBypass=true
//
// Runs Generate's own resolution (buildInvoiceContext) on the same inputs, so the
// popup's banner shows what Generate will do. Nothing is written.
router.get("/gst-preview", requireWorkspace, requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    const { customerId, sellerGstin, customerStateOverride, gstBypass } = req.query as {
      customerId?: string;
      sellerGstin?: string;
      customerStateOverride?: string;
      gstBypass?: string;
    };
    if (!customerId) return res.status(400).json({ error: "customerId is required" });

    const [customer, companySettings] = await Promise.all([
      previewCustomer(req, String(customerId)),
      getCompanySettings(),
    ]);

    // The seller is reported even when the client's tax can't be worked out, so
    // the popup can show the registration Generate will use.
    let sellerProfile;
    try {
      sellerProfile = resolveSellerGstProfile({
        overrideGstin: sellerGstin || undefined,
        customerDefaultGstin: customer?.defaultSellerGstin,
        companySettings,
      });
    } catch (err: any) {
      if (err instanceof SellerGstinNotFoundError) {
        return res.status(400).json({ error: "SELLER_GSTIN_NOT_FOUND", message: err.message });
      }
      throw err;
    }

    const activeGstProfiles = ((companySettings.gstProfiles || []) as any[])
      .filter((p) => p.active)
      .map((p) => ({ gstin: p.gstin, state: p.state, stateCode: p.stateCode, legalName: p.legalName, isDefault: p.isDefault }));

    const unresolved = {
      ok: true,
      supplierState: sellerProfile.state,
      supplierGstin: sellerProfile.gstin,
      supplierStateCode: sellerProfile.stateCode,
      activeGstProfiles,
      placeOfSupply: null,
      detectedGstType: null,
      customerStateCode: null,
      canCalculate: false,
    };

    if (!customer) {
      return res.json({
        ...unresolved,
        customerFound: false,
        customerState: null,
        reason: "Customer not found in this workspace scope",
      });
    }

    // The popup's layout choice: All-inclusive is offered only to a B2C client,
    // preselected from the client's Business Profiles default.
    const layoutInfo = {
      customerGstStatus: normalizeGstStatus(customer.gstStatus),
      defaultInvoiceLayout: customer.defaultInvoiceLayout || "SEPARATE",
    };

    const { invoiceWorkspaceId, workspace } = await resolveInvoiceWorkspace(customer._id);
    try {
      const ctx = buildInvoiceContext(customer, workspace, companySettings, invoiceWorkspaceId, {
        // Required by the options type; the context does not read them.
        format: "COMBINED",
        createdBy: "",
        sellerGstin: sellerGstin || undefined,
        customerStateOverride: customerStateOverride || undefined,
        gstBypass: gstBypass === "true",
      });
      return res.json({
        ok: true,
        customerFound: true,
        ...layoutInfo,
        supplierState: ctx.detection.supplierState,
        supplierGstin: ctx.issuerDetails.gstin,
        customerState: ctx.detection.customerState,
        placeOfSupply: ctx.detection.placeOfSupply,
        detectedGstType: ctx.resolvedGstType,
        supplierStateCode: ctx.detection.supplierStateCode,
        customerStateCode: ctx.detection.customerStateCode,
        canCalculate: true,
        reason: null,
        activeGstProfiles,
      });
    } catch (err: any) {
      if (err instanceof InvoiceGenerationError && err.body?.error === "GST_DETECTION_FAILED") {
        return res.json({
          ...unresolved,
          customerFound: true,
          ...layoutInfo,
          customerState: customerStateOverride || resolveCustomerState(customer).state || null,
          reason: err.body.message ?? null,
          missingField: err.body.missingField ?? null,
        });
      }
      throw err;
    }
  } catch (err: any) {
    console.error("[Invoices gst-preview]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Helpers ─────────────────────────────────────────────────────── */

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

const INVOICE_COLUMNS = [
  "Invoice No",
  "Billing Period",
  "Client",
  "Client GSTIN",
  "Client Address",
  "Our GSTIN",
  "Bookings Count",
  "Subtotal",
  "Total GST",
  "Grand Total",
  "Status",
  "Generated At",
  "Due Date",
  "Paid At",
  "Terms",
  "Notes",
  // GST columns (utils/invoiceRegister.ts) — stored fields, any layout.
  ...REGISTER_GST_COLUMNS,
];

function invoiceToRow(inv: any): (string | number | undefined)[] {
  return [
    inv.invoiceNo,
    inv.billingPeriod,
    inv.clientDetails?.companyName,
    inv.clientDetails?.gstin || "",
    inv.clientDetails?.billingAddress || "",
    inv.issuerDetails?.gstin || "",
    inv.bookingIds?.length ?? 0,
    inv.subtotal ?? 0,
    inv.totalGST ?? 0,
    inv.grandTotal ?? 0,
    inv.status,
    inv.generatedAt ? new Date(inv.generatedAt).toLocaleDateString("en-IN") : "",
    inv.dueDate ? new Date(inv.dueDate).toLocaleDateString("en-IN") : "",
    inv.paidAt ? new Date(inv.paidAt).toLocaleDateString("en-IN") : "",
    inv.terms || "Due on Receipt",
    inv.notes || "",
    ...registerGstCells(inv),
  ];
}

// GST bypass resolution (BYPASS_UT_LIST / resolveGstWithBypass) now lives in
// services/invoiceGeneration.service.ts alongside the generation logic.

/* ── Billing document settings (read-only) ───────────────────────────
 * GET /api/admin/invoices/document-settings
 *
 * The company fields the invoice / credit-note screens render — letterhead,
 * logo, bank block — and the active seller GST registrations the Generate
 * Invoice modal offers. /admin/company-settings is the full, editable record
 * behind requireAdmin + the companySettings grant, so an invoices /
 * creditnotes grantee without either got "Admin access required" there; the
 * screens fall back to this lookup when that call is refused. Read-only, only
 * these fields; the company-settings route and its gates are unchanged. */
const DOCUMENT_SETTING_FIELDS = [
  "companyName", "logoUrl", "address", "addressLine1", "addressLine2", "city", "state",
  "supplierState", "pincode", "country", "gstin", "email", "website",
  "bankName", "bankAccountHolder", "bankAccountNumber", "bankIfsc",
] as const;

// Plumtrips' own bank / GST / seller settings: Plumtrips staff only (written
// via /api/admin/company-settings, which is requirePlatformAdmin).
router.get("/document-settings", requirePlatformStaff, requireAnyPermission(["invoices", "creditnotes"], "READ"), async (_req: any, res: any) => {
  try {
    const cs: any = await getCompanySettings();
    const settings: Record<string, unknown> = {};
    for (const f of DOCUMENT_SETTING_FIELDS) if (cs?.[f] !== undefined) settings[f] = cs[f];
    settings.gstProfiles = (cs?.gstProfiles ?? []).filter((p: any) => p?.active);
    res.json({ ok: true, settings });
  } catch (err: any) {
    console.error("[Invoices document-settings]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Generate Invoice ───────────────────────────────────────────── */

// POST /api/admin/invoices/generate
router.post("/generate", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const {
      bookingIds,
      billingPeriod,
      dueDate,
      notes,
      terms,
      showInclusiveTaxNote,
      invoiceDate,
      gstTypeOverride,
      gstOverrideReason,
      sellerGstin,
      customerStateOverride,
    } = req.body as {
      bookingIds: string[];
      billingPeriod?: string;
      dueDate?: string;
      notes?: string;
      terms?: string;
      showInclusiveTaxNote?: boolean;
      invoiceDate?: string;
      gstTypeOverride?: GSTType;
      gstOverrideReason?: string;
      sellerGstin?: string;
      customerStateOverride?: string;
    };

    // Line-item presentation: SEPARATE (default — each booking itemised) or
    // COMBINED (one COST + Transaction Fees line per category). Totals are
    // identical between formats; only presentation differs. This is a SINGLE
    // invoice either way (service format 'COMBINED'); `lineItemStyle` carries
    // the presentation choice.
    // ALL_INCLUSIVE (Registered or Unregistered clients — the service refuses NOT_SET) is
    // the SEPARATE lines with a different PDF; see utils/invoiceLayout.ts.
    const invoiceLayout: InvoiceLayout =
      req.body?.invoiceFormat === "COMBINED" ? "COMBINED"
        : req.body?.invoiceFormat === "ALL_INCLUSIVE" ? "ALL_INCLUSIVE"
          : "SEPARATE";
    const lineItemStyle: "SEPARATE" | "COMBINED" = invoiceLayout === "COMBINED" ? "COMBINED" : "SEPARATE";

    // GST bypass payload (separate from gstTypeOverride — distinct audit trail)
    const gstBypass = req.body?.gstBypass === true;
    const gstBypassReason = (req.body?.gstBypassReason || "").trim();
    if (gstBypass && !gstBypassReason) {
      return res.status(400).json({
        error: "BYPASS_REASON_REQUIRED",
        message: "gstBypassReason is required when gstBypass is true",
      });
    }

    if (!Array.isArray(bookingIds) || !bookingIds.length) {
      return res.status(400).json({ error: "bookingIds array is required" });
    }

    // A tenant caller may only invoice its own workspace's bookings.
    if (await bookingsOutsideTenantScope(req, bookingIds)) {
      return res.status(404).json({ error: "One or more booking IDs not found" });
    }
    // Scope OWN: only bookings the caller created.
    const notTheirs = await bookingsNotTheirs(req, bookingIds);
    if (notTheirs.length) return res.status(403).json(notYourBookingsBody(notTheirs));

    // Reserved invoice numbers: the operator must decide (decision D5).
    const reservation = await reservationDecisionGate(req, res, bookingIds);
    if (reservation === false) return;

    // Resolve invoiceDate — no restrictions, default to the IST day if omitted
    const resolvedInvoiceDate = new Date(invoiceDate || todayIST());
    resolvedInvoiceDate.setHours(0, 0, 0, 0);

    const created = await createInvoiceFromBookings(bookingIds, {
      reservation: reservation ?? undefined,
      format: "COMBINED",
      lineItemStyle,
      invoiceLayout,
      // What the popup shows; blank falls back to the invoice date's month.
      billingPeriod: String(billingPeriod ?? "").trim() || billingPeriodIST(resolvedInvoiceDate),
      invoiceDate: resolvedInvoiceDate,
      dueDate: dueDate ? new Date(dueDate) : undefined,
      notes,
      terms,
      showInclusiveTaxNote,
      gstTypeOverride,
      gstOverrideReason,
      gstBypass,
      gstBypassReason,
      sellerGstin: sellerGstin || undefined,
      customerStateOverride: customerStateOverride || undefined,
      createdBy: req.user._id,
      isDemoUser: req.user?.isDemoUser === true,
      workspaceScope: req.workspaceObjectId ?? null,
    });
    for (const inv of created) loyaltyTouch({ invoiceId: (inv as any)._id });

    const reissued = reservation?.action === "REUSE" ? await renderReissuedPdf(created[0]) : null;
    res.status(201).json({ ok: true, invoice: created[0], ...(reissued ? { reissued } : {}) });
  } catch (err: any) {
    if (err instanceof InvoiceGenerationError) {
      return res.status(err.httpStatus).json(err.body);
    }
    console.error("[Invoices generate]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Bulk Generate (one invoice per booking) ────────────────────── */

// POST /api/admin/invoices/bulk-generate
router.post("/bulk-generate", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const {
      bookingIds,
      invoiceDate,
      dueDate,
      notes,
      gstTypeOverride,
      gstOverrideReason,
      sellerGstin,
      customerStateOverride,
    } = req.body as {
      bookingIds: string[];
      invoiceDate?: string;
      dueDate?: string;
      notes?: string;
      gstApplied?: boolean;
      gstTypeOverride?: GSTType;
      gstOverrideReason?: string;
      sellerGstin?: string;
      customerStateOverride?: string;
    };

    if (!Array.isArray(bookingIds) || !bookingIds.length) {
      return res.status(400).json({ error: "bookingIds array is required" });
    }

    // Layout for every invoice in the batch. Not sent → the client's Default
    // invoice layout (the service resolves it; All-inclusive under the same
    // rule as /generate).
    const sentLayout = req.body?.invoiceFormat;
    const invoiceLayout = sentLayout === undefined || sentLayout === null || sentLayout === ""
      ? undefined
      : parseInvoiceLayout(sentLayout);
    if (invoiceLayout === null) {
      return res.status(400).json({ error: "INVOICE_LAYOUT_INVALID", message: "Invoice layout must be Separate, Combined or All-inclusive." });
    }

    // A tenant caller may only invoice its own workspace's bookings — the whole
    // batch is refused, nothing is generated.
    if (await bookingsOutsideTenantScope(req, bookingIds)) {
      return res.status(404).json({ error: "One or more booking IDs not found" });
    }
    // Scope OWN: only bookings the caller created — the whole batch is refused.
    const notTheirs = await bookingsNotTheirs(req, bookingIds);
    if (notTheirs.length) return res.status(403).json(notYourBookingsBody(notTheirs));

    // GST bypass payload — applies to all invoices in the batch.
    const gstBypass = req.body?.gstBypass === true;
    const gstBypassReason = (req.body?.gstBypassReason || "").trim();
    if (gstBypass && !gstBypassReason) {
      return res.status(400).json({
        error: "BYPASS_REASON_REQUIRED",
        message: "gstBypassReason is required when gstBypass is true",
      });
    }

    const reservation = await reservationDecisionGate(req, res, bookingIds);
    if (reservation === false) return;

    const resolvedInvoiceDate = new Date(invoiceDate || todayIST());
    resolvedInvoiceDate.setHours(0, 0, 0, 0);

    const resolvedDueDate = dueDate
      ? new Date(dueDate)
      : new Date(resolvedInvoiceDate.getTime() + 7 * 24 * 60 * 60 * 1000);

    // Auto-compute billing period from invoice date (e.g. "April 2026")
    const billingPeriod = billingPeriodIST(resolvedInvoiceDate);

    const isDemoUser = req.user?.isDemoUser === true;

    // SEPARATE → one invoice per booking. The service skips ineligible bookings
    // (already invoiced / cancelled) and returns the created invoices.
    const created = await createInvoiceFromBookings(bookingIds, {
      reservation: reservation ?? undefined,
      format: "SEPARATE",
      invoiceLayout,
      invoiceLayoutFromClientDefault: true,
      billingPeriod,
      invoiceDate: resolvedInvoiceDate,
      dueDate: resolvedDueDate,
      notes: notes || undefined,
      gstTypeOverride,
      gstOverrideReason,
      gstBypass,
      gstBypassReason,
      sellerGstin: sellerGstin || undefined,
      customerStateOverride: customerStateOverride || undefined,
      createdBy: req.user._id,
      isDemoUser,
      workspaceScope: req.workspaceObjectId ?? null,
    });
    for (const inv of created) loyaltyTouch({ invoiceId: (inv as any)._id });

    const generated = created.map((inv: any) => ({
      bookingId: String(inv.bookingIds?.[0]),
      invoiceId: String(inv._id),
      invoiceNo: inv.invoiceNo,
    }));

    // Derive the per-booking failure breakdown (preserving the existing response
    // shape) from the bookings that did NOT produce an invoice.
    const generatedBookingIds = new Set(
      created.flatMap((inv: any) => (inv.bookingIds || []).map((id: any) => String(id))),
    );
    const remainingIds = bookingIds.filter((id) => !generatedBookingIds.has(String(id)));

    let failed: { bookingId: string; bookingRef: string; error: string; code?: string }[] = [];
    if (remainingIds.length) {
      const demoClause = isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } };
      const skipped = await ManualBooking.find({
        _id: { $in: remainingIds.map((id) => new mongoose.Types.ObjectId(id)) },
        ...demoClause,
      }).select("_id bookingRef status invoiceId workspaceId billTo").lean();
      const byId = new Map(skipped.map((b: any) => [String(b._id), b]));
      // Traveller billing: the skipped booking's workspace mode (one read per client).
      const skippedCustomerIds = [...new Set(skipped.map((b: any) => String(b.workspaceId)))];
      const modeRows: any[] = skippedCustomerIds.length
        ? await CustomerWorkspace.find({ customerId: { $in: skippedCustomerIds } }).select("customerId billingMode").lean()
        : [];
      const wsByCustomer = new Map(modeRows.map((w: any) => [String(w.customerId), w]));
      failed = remainingIds.map((id) => {
        const b: any = byId.get(String(id));
        const noBillTo = !!b && needsTravellerBillTo(wsByCustomer.get(String(b.workspaceId)), b);
        const error = !b
          ? "Booking not found"
          : b.invoiceId
          ? "Already invoiced"
          : b.status === "INVOICED"
          ? "Status is already INVOICED"
          : b.status === "CANCELLED"
          ? "Booking is CANCELLED"
          : noBillTo
          ? "Bill-to not set: this client's invoices are made out to the traveller"
          : "Generation skipped";
        return {
          bookingId: String(id), bookingRef: b?.bookingRef ?? "", error,
          ...(noBillTo && !b.invoiceId && !["INVOICED", "CANCELLED"].includes(b.status) ? { code: TRAVELLER_BILL_TO_REQUIRED } : {}),
        };
      });
    }

    let reissued = null;
    if (reservation?.action === "REUSE") {
      const inv = created.find((i: any) => (i.bookingIds || []).map(String).includes(String(reservation.bookingId)));
      if (inv) reissued = await renderReissuedPdf(inv);
    }
    res.status(201).json({ ok: true, generated, failed, ...(reissued ? { reissued } : {}) });
  } catch (err: any) {
    if (err instanceof InvoiceGenerationError) {
      return res.status(err.httpStatus).json(err.body);
    }
    console.error("[Invoices bulk-generate]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── List ─────────────────────────────────────────────────────────── */

// GET /api/admin/invoices
router.get("/", requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(200, parseInt(req.query.limit) || 20);
    const filter = await buildInvoiceReadFilter(req);

    // Stats aggregate over the FULL filtered set, not the current page.
    // Mirrors the bookings list (routes/manualBookings.ts): same `filter`
    // object feeds find + countDocuments + aggregate, so the cards, the row
    // count and the rows can never describe different sets.
    //
    // Before this, the four cards were summed client-side from `docs` — i.e.
    // from 25 rows — so "Total Receivables" changed as you paged. OUTSTANDING
    // counts DRAFT + SENT + PAYMENT_DECLARED: a customer's payment claim is
    // not finance-confirmed receipt (see Invoice.ts's status doc comment).
    const [docs, total, statsAgg] = await Promise.all([
      Invoice.find(filter).sort({ generatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Invoice.countDocuments(filter),
      Invoice.aggregate([
        { $match: filter },
        { $group: {
          _id: null,
          // A cancelled invoice is not receivable, whatever the list filter.
          totalReceivables: { $sum: { $cond: [
            { $eq: ["$status", "CANCELLED"] }, 0, { $ifNull: ["$grandTotal", 0] },
          ] } },
          outstanding: { $sum: { $cond: [
            { $in: ["$status", ["DRAFT", "SENT", "PAYMENT_DECLARED"]] },
            { $ifNull: ["$grandTotal", 0] },
            0,
          ] } },
          pendingCount: { $sum: { $cond: [
            { $in: ["$status", ["DRAFT", "SENT", "PAYMENT_DECLARED"]] }, 1, 0,
          ] } },
          overdueCount: { $sum: { $cond: [
            { $and: [
              { $in: ["$status", ["SENT", "PAYMENT_DECLARED"]] },
              { $ne: ["$dueDate", null] },
              { $lt: ["$dueDate", new Date()] },
            ] }, 1, 0,
          ] } },
          settledToday: { $sum: { $cond: [
            { $and: [
              { $eq: ["$status", "PAID"] },
              { $gte: ["$paidAt", parseISTStart(todayIST())] },
              { $lte: ["$paidAt", parseISTEnd(todayIST())] },
            ] },
            { $ifNull: ["$grandTotal", 0] },
            0,
          ] } },
        } },
      ]),
    ]);

    const s = statsAgg[0] ?? {};
    res.json({
      ok: true, docs, total, page, pages: Math.ceil(total / limit),
      stats: {
        totalReceivables: s.totalReceivables ?? 0,
        outstanding:      s.outstanding      ?? 0,
        settledToday:     s.settledToday     ?? 0,
        pendingCount:     s.pendingCount     ?? 0,
        overdueCount:     s.overdueCount     ?? 0,
      },
    });
  } catch (err: any) {
    console.error("[Invoices GET list]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Export ───────────────────────────────────────────────────────── */

// GET /api/admin/invoices/export
router.get("/export", requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    const filter = await buildInvoiceReadFilter(req);

    const format = req.query.format === "xlsx" ? "xlsx" : "csv";
    const docs = await Invoice.find(filter).sort({ generatedAt: -1 }).lean();

    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", 'attachment; filename="invoices-export.csv"');
      res.write(csvRow(INVOICE_COLUMNS));
      for (const inv of docs) res.write(csvRow(invoiceToRow(inv)));
      res.end();
      return;
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Invoices");

    const headerRow = sheet.addRow(INVOICE_COLUMNS);
    headerRow.font = { bold: true };

    const colWidths = [18, 15, 25, 20, 30, 20, 14, 14, 12, 14, 12, 15, 14, 14, 18, 25,
      // GST columns: Taxable, Pass-through, CGST, SGST, UTGST, IGST, Supply Type, Place of Supply, Client GSTIN, Layout
      14, 18, 12, 12, 12, 12, 13, 20, 22, 14];
    colWidths.forEach((w, i) => { sheet.getColumn(i + 1).width = w; });

    // Monetary columns: Subtotal=8, Total GST=9, Grand Total=10
    [8, 9, 10].forEach((ci) => { sheet.getColumn(ci).numFmt = "#,##0.00"; });
    // Taxable Value, Pass-through, CGST, SGST, UTGST, IGST = columns 17-22.
    [17, 18, 19, 20, 21, 22].forEach((ci) => { sheet.getColumn(ci).numFmt = "#,##0.00"; });

    for (const inv of docs) sheet.addRow(invoiceToRow(inv));

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader("Content-Disposition", 'attachment; filename="invoices-export.xlsx"');

    await workbook.xlsx.write(res);
    res.end();
  } catch (err: any) {
    console.error("[Invoices EXPORT]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Bulk PDF (zip) ───────────────────────────────────────────────── */

// GET /api/admin/invoices/bulk-pdf
// Streams a zip of FRESHLY re-rendered PDFs for every invoice matching the
// current filter (same selection as the export handler above). Each PDF is
// rendered in-process from current DB state — the stored pdfUrl/S3 object is
// never read — so the zip can never ship a stale document. Hard-capped at 250
// invoices to stay within the App Runner synchronous request window. Must be
// registered before the GET "/:id" route so the literal path is matched.
router.get("/bulk-pdf", requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    // Same builder as the list and export handlers — including the tenant gate.
    const filter = await buildInvoiceReadFilter(req);

    const invoices = await Invoice.find(filter).sort({ generatedAt: -1 }).lean();

    if (invoices.length === 0) {
      return res.status(404).json({ error: "No invoices match the current filter" });
    }
    if (invoices.length > 250) {
      return res.status(413).json({
        error: `Too many invoices (${invoices.length}). Narrow the filter (client + date range) to 250 or fewer.`,
      });
    }

    // Hoist the per-render network cost: company settings + logo fetched ONCE,
    // then injected into every render so no invoice refetches them.
    const prefetch = await prefetchInvoiceAssets();

    // Filename: invoices-<clientNameOrAll>-<yyyymmdd>.zip
    let clientLabel = "all";
    if (req.query.workspaceId) {
      clientLabel = "client";
      const cust = await Customer
        .findById(req.query.workspaceId)
        .select("legalName companyName name")
        .lean() as any;
      const nm = cust?.legalName || cust?.companyName || cust?.name;
      if (nm) {
        const slug = String(nm).replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
        if (slug) clientLabel = slug;
      }
    }
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
    const zipName = `invoices-${clientLabel}-${ymd}.zip`;

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${zipName}"`);

    const archive = archiver("zip", { zlib: { level: 9 } });
    archive.on("error", (err: any) => {
      console.error("[Invoices bulk-pdf] archive error:", err.message);
      if (!res.headersSent) res.status(500).json({ error: "Failed to build zip" });
      else res.destroy(err);
    });
    archive.pipe(res);

    for (const inv of invoices) {
      const enrichedClient = await enrichClientDetails(inv);
      // Same settled-vs-due relabel as the single-invoice routes, decided per
      // invoice — a filtered zip mixes PAID and SENT rows freely.
      const buf = await generateInvoicePdf(
        { ...inv, clientDetails: enrichedClient } as any,
        prefetch,
        { paid: inv.status === "PAID" },
      );
      archive.append(buf, { name: `${inv.invoiceNo}.pdf` });
    }

    await archive.finalize();
  } catch (err: any) {
    console.error("[Invoices bulk-pdf]", err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.destroy(err);
  }
});

/* ── Add Bookings to Invoice ──────────────────────────────────────── */

// POST /api/admin/invoices/:id/add-bookings
router.post("/:id/add-bookings", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  const session = await mongoose.startSession();
  try {
    const { bookingIds } = req.body as { bookingIds: string[] };

    if (!Array.isArray(bookingIds) || !bookingIds.length) {
      return res.status(400).json({ error: "bookingIds array is required" });
    }

    const invoice = mongoose.Types.ObjectId.isValid(req.params.id)
      ? await Invoice.collection.findOne({ _id: new mongoose.Types.ObjectId(req.params.id) })
      : null;
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });

    // DRAFT only. A SENT invoice is an issued document — adding bookings would
    // change its value after the client has it; revert it to DRAFT first
    // (POST /:id/revert-to-draft, reason required), then add.
    if (invoice.status !== "DRAFT") {
      return res.status(400).json({
        error: invoice.status === "SENT"
          ? "Bookings can only be added to a DRAFT invoice. Revert this invoice to DRAFT first (POST /api/admin/invoices/:id/revert-to-draft, reason required)."
          : `Bookings can only be added to a DRAFT invoice (this one is ${invoice.status}).`,
      });
    }

    const notTheirs = await bookingsNotTheirs(req, bookingIds);
    if (notTheirs.length) return res.status(403).json(notYourBookingsBody(notTheirs));

    // Fetch new bookings — Demo Platform: demo admins isolated to demo bookings.
    const demoClauseAdd = req.user?.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } };
    const newBookings = await ManualBooking.find({
      _id: { $in: bookingIds.map((id) => new mongoose.Types.ObjectId(id)) },
      ...demoClauseAdd,
    }).lean();

    if (newBookings.length !== bookingIds.length) {
      return res.status(400).json({ error: "One or more booking IDs not found" });
    }

    // All must belong to the invoice's client. ManualBooking.workspaceId is a
    // Customer._id; Invoice.workspaceId is normally the CustomerWorkspace._id
    // (Customer._id fallback) — resolve both forms, exactly as PATCH does.
    const customerIds = await invoiceCustomerIds(invoice, null);
    const badWs = (newBookings as any[]).filter((b) => !customerIds.has(String(b.workspaceId)));
    if (badWs.length) {
      return res.status(400).json({
        error: "All bookings must belong to the same workspace as the invoice",
        refs: badWs.map((b: any) => b.bookingRef),
      });
    }

    // None already INVOICED
    const alreadyInvoiced = (newBookings as any[]).filter((b) => b.status === "INVOICED" || b.invoiceId);
    if (alreadyInvoiced.length) {
      return res.status(400).json({
        error: `${alreadyInvoiced.length} booking(s) are already invoiced`,
        refs: alreadyInvoiced.map((b: any) => b.bookingRef),
      });
    }

    // Traveller billing: in a TRAVELLER-mode workspace a booking needs a bill-to
    // set by staff before it is invoiced (same rule as generate).
    const addWs: any = await CustomerWorkspace.findOne({ customerId: String((newBookings as any[])[0].workspaceId) })
      .select("billingMode").lean();
    const missingBillTo = (newBookings as any[]).filter((b) => needsTravellerBillTo(addWs, b));
    if (missingBillTo.length) {
      return res.status(400).json({
        error: TRAVELLER_BILL_TO_REQUIRED,
        code: TRAVELLER_BILL_TO_REQUIRED,
        message: TRAVELLER_BILL_TO_REQUIRED_MESSAGE,
        refs: missingBillTo.map((b: any) => b.bookingRef),
      });
    }

    // One invoice, one bill-to (spec §3.7, D-9): the added bookings must be
    // invoiced to the same party as the ones already on the invoice.
    const onInvoice = (await ManualBooking.find({ _id: { $in: (invoice.bookingIds || []) } }).select("bookingRef billTo").lean()) as any[];
    if (hasMixedBillTo([...onInvoice, ...(newBookings as any[])])) {
      return res.status(409).json({
        error: MIXED_BILL_TO,
        code: MIXED_BILL_TO,
        message: MIXED_BILL_TO_MESSAGE,
        refs: (newBookings as any[]).map((b: any) => b.bookingRef),
      });
    }

    // Partner lead bookings only once Confirmed (services/partnerLeadBooking.ts).
    const partnerIds = await partnerBookingIds(newBookings as any[]);
    const notConfirmed = (newBookings as any[]).filter((b) => partnerIds.has(String(b._id)) && b.status !== "CONFIRMED");
    if (notConfirmed.length) {
      return res.status(400).json({
        error: `${notConfirmed.length} partner lead booking(s) are not Confirmed yet`,
        code: "PARTNER_BOOKING_NOT_CONFIRMED",
        refs: notConfirmed.map((b: any) => b.bookingRef),
      });
    }

    // Build new line items (same two-row pattern as /generate). One settings
    // read for the request: the builders stamp each line's SAC from it.
    const sacSettings = await getCompanySettings();
    const newLineItems: any[] = [];
    for (const b of newBookings as any[]) {
      newLineItems.push(...buildLineItemsForBooking(b, sacSettings).map(sanitizeLineItem));
    }

    // Authoritative totals re-derived from the resulting lines — the same
    // formula PATCH /:id uses: grandTotal = Σ amount (GST-inclusive),
    // totalGST = Σ igst, subtotal = grandTotal − totalGST, GST split rebuilt.
    const workingLines = [...((invoice.lineItems ?? []) as any[]).map((li: any) => sanitizeLineItem(li)), ...newLineItems];
    const totalAmount = parseFloat(workingLines.reduce((s, li) => s + (li.amount ?? 0), 0).toFixed(2));
    const totalGST = parseFloat(workingLines.reduce((s, li) => s + (li.igst ?? 0), 0).toFixed(2));
    const subtotal = parseFloat((totalAmount - totalGST).toFixed(2));
    const grandTotal = totalAmount;
    const gstAmounts = calculateGSTAmounts(totalGST, invoice.supplyType as GSTType);

    const invoiceObjectId = new mongoose.Types.ObjectId(req.params.id);
    const addedIds = (newBookings as any[]).map((b) => b._id);
    const now = new Date();

    // Claim + invoice write in ONE transaction: only rows not yet invoiced are
    // claimed, and the invoice is written only onto the exact DRAFT we read
    // (same bookings, same last edit), so neither a concurrent generate/add
    // nor a concurrent edit is lost. Any shortfall aborts both writes.
    await session.withTransaction(async () => {
      if (!(await claimBookingsForInvoice(newBookings as any[], invoiceObjectId, session))) {
        throw new HttpError(409, "One or more bookings were invoiced by another request. Refresh and try again.");
      }

      const updated = await Invoice.collection.updateOne(
        {
          _id: invoiceObjectId,
          status: "DRAFT",
          bookingIds: invoice.bookingIds ?? [],
          editedAt: invoice.editedAt ?? null,
        },
        {
          $set: {
            lineItems: workingLines,
            bookingIds: [...(invoice.bookingIds ?? []), ...addedIds],
            subtotal,
            totalGST,
            grandTotal,
            cgstAmount: gstAmounts.cgst,
            sgstAmount: gstAmounts.sgst,
            utgstAmount: gstAmounts.utgst,
            igstAmount: gstAmounts.igst,
            editedAt: now,
            editedBy: req.user?._id,
          },
          $push: {
            editHistory: {
              editedAt: now,
              editedBy: req.user?._id,
              fieldsChanged: ["bookingsAdded", "totals"],
              oldValues: { totals: { subtotal: invoice.subtotal, totalGST: invoice.totalGST, grandTotal: invoice.grandTotal } },
              newValues: {
                bookingsAdded: (newBookings as any[]).map((b) => b.bookingRef),
                totals: { subtotal, totalGST, grandTotal },
              },
            },
          },
        } as any,
        { session },
      );
      if (updated.matchedCount !== 1) {
        throw new HttpError(409, "The invoice changed while you were adding bookings (or is no longer a DRAFT). Refresh and try again.");
      }
    });
    await flushMirrorResync(session); // mirror rows current before the response

    loyaltyTouch({ invoiceId: invoiceObjectId });
    // Partner revenue share for the claimed bookings — after the commit, never inside it.
    await snapshotPartnerShareSafe(addedIds, "invoice.add-bookings");
    const updatedInvoice = await Invoice.collection.findOne({ _id: invoiceObjectId });

    res.json({ ok: true, invoice: updatedInvoice });
  } catch (err: any) {
    if (err instanceof HttpError) return res.status(err.httpStatus).json({ error: err.message });
    console.error("[Invoices add-bookings]", err.message);
    res.status(500).json({ error: err.message });
  } finally {
    await flushMirrorResync(session); // TravelBooking rows for the bookings this transaction moved
    session.endSession();
  }
});

/* ── Activity ─────────────────────────────────────────────────────── */

function timeAgo(date: Date): string {
  const diffMs    = Date.now() - new Date(date).getTime();
  const diffMins  = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays  = Math.floor(diffMs / 86400000);
  if (diffMins  < 60) return `${diffMins} minutes ago`;
  if (diffHours < 24) return `${diffHours} hours ago`;
  if (diffDays  === 1) return "Yesterday";
  return `${diffDays} days ago`;
}

// GET /api/admin/invoices/activity
router.get("/activity", requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    // Was Invoice.find({}) with the request ignored entirely (`_req`), so the
    // "recent activity" feed showed the last 10 invoices platform-wide —
    // invoice numbers and client names from every tenant.
    const scope = await invoiceReadScope(req);
    const invoices = await Invoice.find(scope())
      .sort({ updatedAt: -1 })
      .limit(10)
      .lean();

    const result = invoices.map((inv: any) => {
      let action: string;
      let label: string;
      if (inv.paidAt) {
        action = "paid";
        label  = `Invoice #${inv.invoiceNo} paid`;
      } else if (inv.paymentDeclaredAt) {
        // Checked before sentAt — a PAYMENT_DECLARED invoice still has an
        // (older) sentAt from when it was first sent, which would otherwise
        // stale-label it as just "sent".
        action = "payment_declared";
        label  = `Invoice #${inv.invoiceNo} marked paid by customer, awaiting confirmation`;
      } else if (inv.sentAt) {
        action = "sent";
        label  = `Invoice #${inv.invoiceNo} sent`;
      } else if (inv.status === "CANCELLED") {
        action = "cancelled";
        label  = `Invoice #${inv.invoiceNo} cancelled`;
      } else {
        action = "generated";
        label  = `Invoice #${inv.invoiceNo} generated`;
      }

      return {
        invoiceId:  (inv._id as any).toString(),
        invoiceNo:  inv.invoiceNo,
        action,
        label,
        clientName: inv.clientDetails?.companyName || "",
        timeAgo:    timeAgo(inv.updatedAt as Date),
        timestamp:  inv.updatedAt,
        status:     inv.status,
      };
    });

    res.json(result);
  } catch (err: any) {
    console.error("[Invoices activity]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Insight ──────────────────────────────────────────────────────── */

// GET /api/admin/invoices/insight
router.get("/insight", requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    const now            = new Date();
    const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    // Every arm below was previously unscoped (the handler took `_req`), so the
    // outstanding-receivables figure summed every tenant's unpaid invoices.
    const scoped = await invoiceReadScope(req);
    const [totalThisMonth, paidThisMonth, paidWithin15, outstandingAgg] =
      await Promise.all([
        Invoice.countDocuments(scoped({
          generatedAt: { $gte: thisMonthStart },
          status: { $ne: "CANCELLED" },
        })),
        Invoice.countDocuments(scoped({
          generatedAt: { $gte: thisMonthStart },
          status: "PAID",
        })),
        Invoice.countDocuments(scoped({
          generatedAt: { $gte: thisMonthStart },
          status: "PAID",
          $expr: {
            $lte: [
              { $subtract: ["$paidAt", "$generatedAt"] },
              15 * 24 * 60 * 60 * 1000,
            ],
          },
        })),
        // PAYMENT_DECLARED is still outstanding — it's a customer claim, not
        // finance-confirmed receipt (see Invoice.ts's status doc comment).
        // Omitting it here would make this figure silently shrink the
        // moment invoices start entering that state, before any money is
        // actually confirmed received.
        Invoice.aggregate([
          { $match: scoped({
            status: { $in: ["DRAFT", "SENT", "PAYMENT_DECLARED"] },
          }) },
          { $group: { _id: null, total: { $sum: "$grandTotal" } } },
        ]),
      ]);

    const outstandingAmount = outstandingAgg[0]?.total ?? 0;
    const clearanceRate = totalThisMonth > 0
      ? Math.round((paidThisMonth / totalThisMonth) * 100)
      : 0;
    const within15Rate = paidThisMonth > 0
      ? Math.round((paidWithin15 / paidThisMonth) * 100)
      : 0;

    let insight: string;
    if (totalThisMonth === 0) {
      insight = "No invoices generated this month yet.";
    } else if (clearanceRate === 100) {
      insight = "All invoices for this month have been cleared.";
    } else if (within15Rate > 0) {
      insight = `${within15Rate}% of invoices this month were cleared within 15 days of issuance.`;
    } else {
      insight = `${clearanceRate}% of invoices this month have been cleared. ${totalThisMonth - paidThisMonth} pending.`;
    }

    res.json({
      totalThisMonth,
      paidThisMonth,
      clearanceRate,
      within15Rate,
      insight,
      outstandingAmount,
    });
  } catch (err: any) {
    console.error("[Invoices insight]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Cancel for reissue / Delete invoice / reserved numbers ──────────
 * services/invoiceReissue.ts; audit + decisions in
 * docs/audits/invoice-reissue-audit.md.
 *
 * Grants (decision D9): `invoices` WRITE plus a per-person key —
 * invoiceReissue (cancel for reissue, release a reservation) or
 * invoiceDelete. NONE in every level template. A platform SuperAdmin passes
 * through isSuperAdmin; a tenant admin's synthesised full access in
 * /permissions/my-access is never consulted here, and every write on this
 * router is Plumtrips staff only anyway (requirePlatformStaff above).
 */

/** True when the caller holds `key` at any level above NONE. */
async function holdsGrant(req: any, key: string): Promise<boolean> {
  if (isSuperAdmin(req)) return true;
  const userId = String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? "");
  if (!userId) return false;
  const perm: any = await UserPermission.findOne({ userId }).lean();
  const access = perm?.modules?.[key]?.access;
  return !!access && access !== "NONE";
}

function requireGrant(key: "invoiceReissue" | "invoiceDelete") {
  return async (req: any, res: any, next: any) => {
    try {
      if (await holdsGrant(req, key)) return next();
      return res.status(403).json({ success: false, message: "Module access not granted", module: key, required: "READ" });
    } catch (err: any) {
      return res.status(500).json({ error: err.message });
    }
  };
}

function sendReissueError(res: any, err: any, tag: string) {
  if (err instanceof ReissueError) {
    return res.status(err.httpStatus).json({ error: err.message, code: err.code, ...(err.extra ?? {}) });
  }
  console.error(`[Invoices ${tag}]`, err?.message);
  return res.status(500).json({ error: err?.message || "Failed" });
}

function reservationSummary(r: any) {
  return {
    _id: String(r._id),
    number: r.number,
    status: r.status,
    issuerGstin: r.issuerGstin,
    seriesPrefix: r.seriesPrefix,
    cadence: r.cadence,
    period: r.period,
    counterKey: r.counterKey,
    workspaceId: String(r.workspaceId),
    bookingIds: (r.bookingIds ?? []).map(String),
    archivedInvoiceId: String(r.archivedInvoiceId),
    archivedInvoiceDate: r.archivedInvoiceDate ?? null,
    createdAt: r.createdAt,
    createdBy: r.createdBy ? String(r.createdBy) : null,
    consumedAt: r.consumedAt ?? null,
    consumedBy: r.consumedBy ? String(r.consumedBy) : null,
    consumedInvoiceId: r.consumedInvoiceId ? String(r.consumedInvoiceId) : null,
    releasedAt: r.releasedAt ?? null,
    releasedBy: r.releasedBy ? String(r.releasedBy) : null,
    releaseReason: r.releaseReason ?? null,
  };
}

type ReservationDecision = NonNullable<Parameters<typeof createInvoiceFromBookings>[1]["reservation"]>;

/**
 * Generate-side gate (decision D5): when the bookings hold a RESERVED number
 * the request must carry the operator's decision for THAT reservation —
 * REUSE, KEEP or RELEASE (with reason). Never silent. Returns the decision,
 * null when no reservation is involved, or false after answering.
 */
async function reservationDecisionGate(req: any, res: any, bookingIds: string[]): Promise<ReservationDecision | null | false> {
  const held = await reservationsForBookings(bookingIds, invoiceTenantClause(req));
  const raw = req.body?.reservation;
  const decision: ReservationDecision | null = raw && typeof raw === "object"
    ? {
        action: raw.action,
        reservationId: String(raw.reservationId ?? ""),
        bookingId: raw.bookingId ? String(raw.bookingId) : undefined,
        releaseReason: raw.releaseReason ? String(raw.releaseReason) : undefined,
      }
    : null;
  if (decision && !["REUSE", "KEEP", "RELEASE"].includes(decision.action)) {
    res.status(400).json({ error: "reservation.action must be REUSE, KEEP or RELEASE", code: "RESERVATION_ACTION_INVALID" });
    return false;
  }
  if (!held.length) {
    if (decision) {
      res.status(409).json({ error: "These bookings no longer hold a reserved number. Generate again.", code: "RESERVATION_ALREADY_USED" });
      return false;
    }
    return null;
  }
  if (held.length > 1) {
    res.status(409).json({
      error: `The selected bookings hold different reserved numbers (${held.map((r: any) => r.number).join(", ")}). Generate each group separately.`,
      code: "RESERVATION_CONFLICT",
      reservations: held.map(reservationSummary),
    });
    return false;
  }
  const r = held[0];
  if (!decision || decision.reservationId !== String(r._id)) {
    res.status(409).json({
      error: `These bookings hold the reserved number ${r.number}. Choose: reuse it, keep it reserved, or release it.`,
      code: "RESERVATION_DECISION_REQUIRED",
      reservation: reservationSummary(r),
    });
    return false;
  }
  if (decision.action === "REUSE" && !(await reservedIndexAvailable())) {
    res.status(503).json({ error: RESERVED_INDEX_UNAVAILABLE_MESSAGE, code: "RESERVATION_INDEX_MISSING" });
    return false;
  }
  if (decision.action === "RELEASE" && !(await holdsGrant(req, "invoiceReissue"))) {
    res.status(403).json({ success: false, message: "Module access not granted", module: "invoiceReissue", required: "READ" });
    return false;
  }
  return decision;
}

/** After a reissue commits: render the PDF fresh under the reused number
 *  (the archived PDF was already copied away). Never throws — the invoice
 *  exists either way and the PDF can be regenerated from the list. */
async function renderReissuedPdf(inv: any): Promise<{ invoiceNo: string; pdfUrl?: string; pdfError?: string }> {
  const invoiceNo = String(inv?.invoiceNo ?? "");
  try {
    const raw: any = await Invoice.collection.findOne({ _id: new mongoose.Types.ObjectId(String(inv._id)) });
    if (!raw) return { invoiceNo, pdfError: "Invoice not found after create" };
    const enrichedClient = await enrichClientDetails(raw);
    const pdf = await generateInvoicePdf({ ...raw, clientDetails: enrichedClient } as any, undefined, { paid: raw.status === "PAID" });
    const pdfUrl = await storeInvoicePdf(invoiceNo, pdf);
    await Invoice.collection.updateOne({ _id: raw._id }, { $set: { pdfUrl } });
    return { invoiceNo, pdfUrl };
  } catch (err: any) {
    console.error("[Invoices reissue pdf]", err?.message);
    return { invoiceNo, pdfError: err?.message || "PDF generation failed" };
  }
}

const actorOf = (req: any) => ({ id: String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? ""), email: req.user?.email });

/** Booking ids from a query string ("a,b") or a JSON body (["a","b"] or "a,b"). */
const idList = (raw: unknown) =>
  (Array.isArray(raw) ? raw.map((s) => String(s ?? "")) : String(raw ?? "").split(","))
    .map((s) => s.trim())
    .filter((s) => mongoose.Types.ObjectId.isValid(s));

/** The reservation reads' inputs: the GET's query string or the POST's body. */
type ReservationQuery = { bookingIds?: unknown; sellerGstin?: unknown; invoiceDate?: unknown };

// GET  /api/admin/invoices/reservations?bookingIds=a,b
// POST /api/admin/invoices/reservations/list  { bookingIds: [...] }
// RESERVED numbers only — the booking-list badges and the /admin/invoices
// count chip. The POST is the same read with the ids in the body (see
// READ_ONLY_POSTS: the WAF refuses long query strings).
router.get("/reservations", requirePermission("invoices", "READ"), (req: any, res: any) =>
  listReservationsRoute(req, res, req.query));
router.post("/reservations/list", requirePermission("invoices", "READ"), (req: any, res: any) =>
  listReservationsRoute(req, res, req.body ?? {}));

async function listReservationsRoute(req: any, res: any, q: ReservationQuery) {
  try {
    const gate = invoiceTenantClause(req);
    const filter: Record<string, any> = { status: "RESERVED" };
    const ids = idList(q.bookingIds);
    if (ids.length) filter.bookingIds = { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) };
    if (gate) filter.$and = [gate];
    const rows = await InvoiceNumberReservation.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    res.json({ ok: true, reservations: rows.map(reservationSummary), count: rows.length });
  } catch (err: any) {
    sendReissueError(res, err, "reservations");
  }
}

// GET  /api/admin/invoices/reservations/check?bookingIds=a,b&sellerGstin=&invoiceDate=YYYY-MM-DD
// POST /api/admin/invoices/reservations/check  { bookingIds: [...], sellerGstin?, invoiceDate? }
// The generate popup: which reserved number these bookings hold, and whether
// it may be reused under the seller GSTIN + invoice date chosen (decision D1).
// The generate call re-checks all of it server-side. The POST is the same read
// with the ids in the body (see READ_ONLY_POSTS); the GET stays for clients
// already loaded.
router.get("/reservations/check", requirePermission("invoices", "READ"), (req: any, res: any) =>
  checkReservationsRoute(req, res, req.query));
router.post("/reservations/check", requirePermission("invoices", "READ"), (req: any, res: any) =>
  checkReservationsRoute(req, res, req.body ?? {}));

async function checkReservationsRoute(req: any, res: any, q: ReservationQuery) {
  try {
    const ids = idList(q.bookingIds);
    if (!ids.length) return res.json({ ok: true, reservations: [] });
    if (await bookingsOutsideTenantScope(req, ids)) return res.status(404).json({ error: "One or more booking IDs not found" });

    const held = await reservationsForBookings(ids, invoiceTenantClause(req));
    if (!held.length) return res.json({ ok: true, reservations: [] });

    const first: any = await ManualBooking.findById(ids[0]).select("workspaceId").lean();
    const customer: any = first ? await Customer.findById(first.workspaceId).select("defaultSellerGstin").lean() : null;
    const companySettings = await getCompanySettings();
    let issuerGstin = "";
    let issuerError: string | null = null;
    try {
      issuerGstin = resolveSellerGstProfile({
        overrideGstin: String(q.sellerGstin || "") || undefined,
        customerDefaultGstin: customer?.defaultSellerGstin,
        companySettings,
      }).gstin;
    } catch (err: any) {
      issuerError = err?.message || "Seller GSTIN could not be resolved";
    }
    const dateStr = String(q.invoiceDate || "");
    const invoiceDate = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? new Date(`${dateStr}T00:00:00Z`) : null;
    const indexAvailable = await reservedIndexAvailable();

    const reservations = held.map((r: any) => {
      const heldIds = new Set((r.bookingIds ?? []).map(String));
      const coversAll = ids.every((id) => heldIds.has(id));
      const refusal = !indexAvailable
        ? { code: "RESERVATION_INDEX_MISSING", message: RESERVED_INDEX_UNAVAILABLE_MESSAGE }
        : issuerError
        ? { code: "SELLER_GSTIN_NOT_FOUND", message: issuerError }
        : invoiceDate ? reuseRefusal(r, issuerGstin, invoiceDate, companySettings) : null;
      return {
        ...reservationSummary(r),
        coversAll,
        reuseOffered: !refusal,
        why: refusal?.message ?? null,
        whyCode: refusal?.code ?? null,
        suggestedInvoiceDate: r.archivedInvoiceDate ? istDateString(new Date(r.archivedInvoiceDate)) : null,
      };
    });
    res.json({ ok: true, issuerGstin, reservations });
  } catch (err: any) {
    sendReissueError(res, err, "reservations/check");
  }
}

// POST /api/admin/invoices/reservations/:id/release  { reason }
router.post("/reservations/:id/release", requireGrant("invoiceReissue"), requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const released = await releaseReservation({
      reservationId: req.params.id,
      reason: req.body?.reason,
      actor: actorOf(req),
      tenantGate: invoiceTenantClause(req),
    });
    res.json({ ok: true, reservation: reservationSummary(released) });
  } catch (err: any) {
    sendReissueError(res, err, "reservation release");
  }
});

// GET /api/admin/invoices/reissue-history — platform SuperAdmin only.
router.get("/reissue-history", async (req: any, res: any) => {
  try {
    if (!isSuperAdmin(req)) return res.status(403).json({ error: "Super Admin only" });
    const limit = Math.min(500, parseInt(req.query.limit) || 200);
    const [archived, reservations] = await Promise.all([
      ArchivedInvoice.find({}, { snapshot: 0 }).sort({ archivedAt: -1 }).limit(limit).lean(),
      InvoiceNumberReservation.find({}).sort({ createdAt: -1 }).limit(limit).lean(),
    ]);
    const userIds = new Set<string>();
    for (const a of archived as any[]) if (a.archivedBy) userIds.add(String(a.archivedBy));
    for (const r of reservations as any[]) for (const k of ["createdBy", "consumedBy", "releasedBy"]) if (r[k]) userIds.add(String(r[k]));
    const reissuedIds = (archived as any[]).map((a) => a.reissuedAsInvoiceId).filter(Boolean);
    const bookingIds = new Set<string>();
    for (const a of archived as any[]) for (const b of a.bookingIds ?? []) bookingIds.add(String(b));
    const [users, reissuedInvoices, bookings] = await Promise.all([
      User.find({ _id: { $in: [...userIds].map((id) => new mongoose.Types.ObjectId(id)) } }, { email: 1, name: 1 }).lean(),
      Invoice.find({ _id: { $in: reissuedIds } }, { invoiceNo: 1, status: 1 }).lean(),
      ManualBooking.find({ _id: { $in: [...bookingIds].map((id) => new mongoose.Types.ObjectId(id)) } }, { bookingRef: 1 }).lean(),
    ]);
    const who = new Map((users as any[]).map((u) => [String(u._id), u.email || u.name || String(u._id)]));
    const inv = new Map((reissuedInvoices as any[]).map((i) => [String(i._id), i]));
    const ref = new Map((bookings as any[]).map((b) => [String(b._id), b.bookingRef]));
    res.json({
      ok: true,
      archived: (archived as any[]).map((a) => ({
        _id: String(a._id),
        invoiceId: String(a.invoiceId),
        invoiceNo: a.invoiceNo,
        mode: a.mode,
        status: a.status,
        reason: a.reason,
        invoiceDate: a.invoiceDate ?? null,
        grandTotal: a.grandTotal ?? 0,
        clientName: a.clientName,
        issuerGstin: a.issuerGstin,
        bookingRefs: (a.bookingIds ?? []).map((b: any) => ref.get(String(b)) ?? String(b)),
        archivedAt: a.archivedAt,
        archivedBy: a.archivedByEmail || who.get(String(a.archivedBy)) || String(a.archivedBy),
        hasPdf: !!a.pdfArchiveKey,
        reservationId: a.reservationId ? String(a.reservationId) : null,
        reissuedAsInvoiceId: a.reissuedAsInvoiceId ? String(a.reissuedAsInvoiceId) : null,
        reissuedAsInvoiceNo: a.reissuedAsInvoiceId ? inv.get(String(a.reissuedAsInvoiceId))?.invoiceNo ?? null : null,
        reissuedAt: a.reissuedAt ?? null,
        sideEffectFailures: (a.sideEffectFailures ?? []).map((f: any) => ({ step: f.step, label: f.label, error: f.error, at: f.at })),
      })),
      reservations: (reservations as any[]).map((r) => ({
        ...reservationSummary(r),
        createdByLabel: r.createdBy ? who.get(String(r.createdBy)) ?? null : null,
        consumedByLabel: r.consumedBy ? who.get(String(r.consumedBy)) ?? null : null,
        releasedByLabel: r.releasedBy ? who.get(String(r.releasedBy)) ?? null : null,
      })),
    });
  } catch (err: any) {
    sendReissueError(res, err, "reissue-history");
  }
});

// POST /api/admin/invoices/archived/:id/retry-side-effects — re-runs the
// post-archive steps that failed (platform SuperAdmin only).
router.post("/archived/:id/retry-side-effects", async (req: any, res: any) => {
  try {
    if (!isSuperAdmin(req)) return res.status(403).json({ error: "Super Admin only" });
    const failures = await retryArchiveSideEffects(req.params.id, actorOf(req));
    res.json({ ok: true, sideEffectFailures: failures });
  } catch (err: any) {
    sendReissueError(res, err, "retry-side-effects");
  }
});

// GET /api/admin/invoices/archived/:id/pdf — the PDF copied away at archive
// time (platform SuperAdmin only, like the history tab).
router.get("/archived/:id/pdf", async (req: any, res: any) => {
  try {
    if (!isSuperAdmin(req)) return res.status(403).json({ error: "Super Admin only" });
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ error: "Not found" });
    const a: any = await ArchivedInvoice.findById(req.params.id, { pdfArchiveKey: 1, invoiceNo: 1 }).lean();
    if (!a?.pdfArchiveKey) return res.status(404).json({ error: "No archived PDF for this invoice" });
    res.json({ ok: true, pdfUrl: await presignArchivedInvoicePdf(a.pdfArchiveKey, a.invoiceNo) });
  } catch (err: any) {
    sendReissueError(res, err, "archived pdf");
  }
});

// GET /api/admin/invoices/:id/archive-preview?mode=REISSUE|DELETE
// The confirm modal: summary, blockers, warnings.
router.get(
  "/:id/archive-preview",
  // GETs skip the router-level platform-staff gate; this one is staff-only like the actions it previews.
  requirePlatformStaff,
  (req: any, res: any, next: any) => requireGrant(req.query.mode === "DELETE" ? "invoiceDelete" : "invoiceReissue")(req, res, next),
  requirePermission("invoices", "WRITE"),
  async (req: any, res: any) => {
    try {
      const mode = req.query.mode === "DELETE" ? "DELETE" : "REISSUE";
      const invoice = mongoose.Types.ObjectId.isValid(req.params.id)
        ? await Invoice.collection.findOne({ _id: new mongoose.Types.ObjectId(req.params.id) })
        : null;
      if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });
      res.json({ ok: true, ...(await archivePreview(invoice, mode)), reservationIndexAvailable: await reservedIndexAvailable() });
    } catch (err: any) {
      sendReissueError(res, err, "archive-preview");
    }
  },
);

function archiveRoute(mode: "REISSUE" | "DELETE") {
  return async (req: any, res: any) => {
    try {
      const result = await archiveInvoice({
        invoiceId: req.params.id,
        mode,
        reason: req.body?.reason,
        confirmText: req.body?.confirmText,
        actor: actorOf(req),
        inScope: (inv) => invoiceInCallerScope(req, inv),
      });
      res.json({ ok: true, ...result });
    } catch (err: any) {
      sendReissueError(res, err, mode === "REISSUE" ? "cancel-for-reissue" : "delete");
    }
  };
}

// POST /api/admin/invoices/:id/cancel-for-reissue  { reason, confirmText }
router.post("/:id/cancel-for-reissue", requireGrant("invoiceReissue"), requirePermission("invoices", "WRITE"), archiveRoute("REISSUE"));

// POST /api/admin/invoices/:id/delete  { reason, confirmText }
router.post("/:id/delete", requireGrant("invoiceDelete"), requirePermission("invoices", "WRITE"), archiveRoute("DELETE"));

/* ── Cancel Invoice ───────────────────────────────────────────────── */

// POST /api/admin/invoices/:id/cancel
router.post("/:id/cancel", requirePermission("invoices", "FULL"), async (req: any, res: any) => {
  try {
    const { reason, reasonNote } = req.body as { reason?: string; reasonNote?: string };

    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: "Cancellation reason is required" });
    }

    const invoice = await Invoice.findById(req.params.id);
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });

    if (invoice.status === "CANCELLED") {
      return res.status(400).json({ error: "Invoice is already cancelled" });
    }

    if (invoice.status === "PAID") {
      return res.status(400).json({
        error: "Cannot cancel a paid invoice. Use credit note flow instead.",
      });
    }

    if (refuseTransition(res, invoice.status, "CANCELLED", { via: "cancel", reason })) return;

    // An invoice that already carries an ISSUED credit note has been partly
    // (or wholly) reversed on the books; cancelling it too would reverse it
    // twice. The rest of the value goes through a credit note as well.
    if (await issuedCreditNoteCount(invoice._id)) {
      return res.status(400).json({
        error: "This invoice has an issued credit note, so cancelling it would reverse it twice. Raise a full credit note instead (or a credit note for the remaining amount).",
      });
    }

    invoice.status = "CANCELLED";
    (invoice as any).cancelledAt = new Date();
    (invoice as any).cancelledBy = req.user._id;
    (invoice as any).cancellationReason = String(reason).trim();
    if (reasonNote && String(reasonNote).trim()) {
      (invoice as any).cancellationNote = String(reasonNote).trim();
    }
    await invoice.save();

    // Unlink bookings so they can be re-invoiced
    if (invoice.bookingIds?.length) {
      await ManualBooking.updateMany(
        { _id: { $in: invoice.bookingIds } },
        { $set: { status: "CONFIRMED", invoiceId: null, invoiceRaisedDate: null } },
      );
      await clearPartnerShareSafe(invoice.bookingIds, "invoice.cancel");
    }
    loyaltyTouch({ invoiceId: invoice._id });
    // Its open payment links go with it (never throws, never blocks).
    const paymentLinks = await cancelLinksAfterSubjectCancelled("INVOICE", invoice._id, { id: String(req.user?._id ?? req.user?.id ?? ""), email: req.user?.email });

    const updated = await Invoice.findById(req.params.id).lean();
    res.json({ ok: true, invoice: updated, paymentLinks });
  } catch (err: any) {
    console.error("[Invoices cancel]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/** ISSUED credit notes raised against an invoice. */
function issuedCreditNoteCount(invoiceId: unknown): Promise<number> {
  return CreditNote.countDocuments({ originalInvoiceId: invoiceId, status: "ISSUED" });
}

/* ── Edit Draft Invoice ───────────────────────────────────────────── */

// Typed error so we can throw inside the transaction and map to a status code.
class HttpError extends Error {
  constructor(public httpStatus: number, message: string) {
    super(message);
  }
}

// Coerce a (possibly client-sent) line item to the stored shape. `amount` is a
// legitimate line field (scope allows editing rate/amount) but is sanitised to
// a number; the invoice TOTALS are always re-derived server-side from the lines
// — client-sent subtotal/totalGST/grandTotal are never read.
export function sanitizeLineItem(li: any): any {
  const qtyN = Number(li?.qty);
  const rateN = Number(li?.rate);
  const igstN = Number(li?.igst);
  const qty = Number.isFinite(qtyN) ? qtyN : 1;
  const rate = Number.isFinite(rateN) ? rateN : 0;
  const igst = Number.isFinite(igstN) ? igstN : 0;
  let amount = Number(li?.amount);
  if (!Number.isFinite(amount)) amount = rate * qty + igst;
  return {
    bookingRef: String(li?.bookingRef ?? ""),
    rowType: li?.rowType === "SERVICE_FEE" ? "SERVICE_FEE" : "COST",
    description: String(li?.description ?? "").slice(0, 300),
    subDescription: String(li?.subDescription ?? "").slice(0, 500),
    qty: parseFloat(qty.toFixed(2)),
    rate: parseFloat(rate.toFixed(2)),
    igst: parseFloat(igst.toFixed(2)),
    amount: parseFloat(amount.toFixed(2)),
    passengerNames: Array.isArray(li?.passengerNames) ? li.passengerNames.map((s: any) => String(s)) : [],
    travelDate: li?.travelDate ? new Date(li.travelDate) : undefined,
    type: String(li?.type ?? ""),
    // SAC label (utils/sacCodes.ts): kept through add-bookings and edits;
    // anything that is not a valid code becomes "".
    sac: cleanSac(li?.sac),
  };
}

// Compact line shape for the audit trail (avoids bloating editHistory).
function compactLine(li: any) {
  return { bookingRef: li.bookingRef, description: li.description, qty: li.qty, rate: li.rate, igst: li.igst, amount: li.amount };
}

// The set of Customer._id values that count as "the same client" as this
// invoice. Invoice.workspaceId is normally a CustomerWorkspace._id (resolved at
// generation), but falls back to the Customer._id when no workspace exists, so
// we accept both. ManualBooking.workspaceId always stores the Customer._id.
async function invoiceCustomerIds(invoice: any, session: any): Promise<Set<string>> {
  const ids = new Set<string>([String(invoice.workspaceId)]);
  try {
    const ws: any = await CustomerWorkspace.findById(invoice.workspaceId).session(session).lean();
    if (ws?.customerId) ids.add(String(ws.customerId));
  } catch {
    /* invoice.workspaceId may itself be a Customer._id (fallback) — already added */
  }
  return ids;
}

// PATCH /api/admin/invoices/:id  — DRAFT-only edit of fields, line items, and
// add/remove bookings. Booking state re-sync + invoice mutation run in ONE
// transaction (no half-applied state). Totals are re-derived from the lines.
router.patch("/:id", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  const session = await mongoose.startSession();
  try {
    const {
      dueDate, notes, supplyType, gstOverrideReason,
      lineItems, bookingsToAdd, bookingsToRemove,
    } = req.body as {
      dueDate?: string;
      notes?: string;
      supplyType?: GSTType;
      gstOverrideReason?: string;
      lineItems?: any[];
      bookingsToAdd?: string[];
      bookingsToRemove?: string[];
    };

    const allowedSupplyTypes: GSTType[] = ["CGST_SGST", "CGST_UTGST", "IGST", "EXPORT", "NONE"];
    if (supplyType && !allowedSupplyTypes.includes(supplyType)) {
      return res.status(400).json({ error: "Invalid supplyType" });
    }

    const addIds = Array.isArray(bookingsToAdd) ? [...new Set(bookingsToAdd.map(String).filter(Boolean))] : [];
    const removeIds = Array.isArray(bookingsToRemove) ? [...new Set(bookingsToRemove.map(String).filter(Boolean))] : [];
    const hasLineEdit = Array.isArray(lineItems);
    const hasStructuralEdit = hasLineEdit || addIds.length > 0 || removeIds.length > 0;

    let responseInvoice: any = null;
    // Bookings this edit invoiced / un-invoiced — their partner share is
    // snapshotted / cleared AFTER the commit, never inside the transaction.
    let partnerAdded: unknown[] = [];
    let partnerRemoved: unknown[] = [];

    await session.withTransaction(async () => {
      partnerAdded = [];
      partnerRemoved = [];
      const invoice = await Invoice.findById(req.params.id).session(session);
      if (!invoice || !(await invoiceInCallerScope(req, invoice))) throw new HttpError(404, "Invoice not found");
      if (invoice.status !== "DRAFT") {
        throw new HttpError(400, "Cannot edit non-draft invoice. Use cancel + reissue.");
      }

      const oldValues: Record<string, unknown> = {};
      const newValues: Record<string, unknown> = {};
      const fieldsChanged: string[] = [];

      // ── Simple fields ───────────────────────────────────────────────
      if (dueDate !== undefined) {
        const newDate = dueDate ? new Date(dueDate) : undefined;
        // Compare IST days, the day the Edit Invoice drawer shows.
        const oldStr = invoice.dueDate ? istDateString(new Date(invoice.dueDate)) : "";
        const newStr = newDate ? istDateString(newDate) : "";
        if (oldStr !== newStr) {
          // Only a change is checked, so an old bad due date doesn't block other edits.
          // A legacy draft with no stored invoice date hydrates to "now": nothing to compare.
          if (newDate && !invoice.$isDefault("invoiceDate") && newStr < istDateString(new Date(invoice.invoiceDate))) {
            const shown = new Date(invoice.invoiceDate).toLocaleDateString("en-IN", {
              day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata",
            });
            throw new HttpError(400, `Due date can't be before the invoice date (${shown}).`);
          }
          oldValues.dueDate = invoice.dueDate ?? null;
          newValues.dueDate = newDate ?? null;
          fieldsChanged.push("dueDate");
          invoice.dueDate = newDate;
        }
      }

      if (notes !== undefined) {
        const trimmed = notes.slice(0, 1000);
        if (trimmed !== (invoice.notes ?? "")) {
          oldValues.notes = invoice.notes ?? "";
          newValues.notes = trimmed;
          fieldsChanged.push("notes");
          invoice.notes = trimmed;
        }
      }

      // ── Structural: remove/add bookings + edited line items ─────────
      if (hasStructuralEdit) {
        const beforeTotals = { subtotal: invoice.subtotal, totalGST: invoice.totalGST, grandTotal: invoice.grandTotal };
        const beforeLines = (invoice.lineItems ?? []).map(compactLine);

        // Working line set: the client's full desired array for CURRENT bookings
        // (edits + manual add/remove of lines), or the stored lines if none sent.
        // Added-booking lines are NOT expected here — they're built server-side.
        let workingLines: any[] = hasLineEdit
          ? (lineItems as any[]).map(sanitizeLineItem)
          : (invoice.lineItems ?? []).map((li: any) => sanitizeLineItem(li));

        let bookingIds = (invoice.bookingIds ?? []).map((x: any) => String(x));

        // REMOVE bookings → strip their lines, pull from bookingIds, un-invoice
        if (removeIds.length) {
          const onInvoice = new Set(bookingIds);
          const notOn = removeIds.filter((id) => !onInvoice.has(id));
          if (notOn.length) throw new HttpError(400, `Booking(s) not on this invoice: ${notOn.join(", ")}`);

          // Demo Platform — defensive: scope removal lookup to caller's demo realm.
          const demoClausePatchRemove = req.user?.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } };
          const toRemove = await ManualBooking.find({
            _id: { $in: removeIds.map((id) => new mongoose.Types.ObjectId(id)) },
            ...demoClausePatchRemove,
          }).session(session);

          const removedRefs = (toRemove as any[]).map((b) => b.bookingRef);

          // Integrity guard: a booking sharing a COMBINED (multi-ref) line can't be
          // cleanly subtracted — un-invoicing it while its cost stays in the merged
          // line would double-bill. Block it; the user edits that line first.
          const mergedConflict = workingLines.find(
            (li) =>
              typeof li.bookingRef === "string" &&
              li.bookingRef.includes(",") &&
              li.bookingRef.split(",").map((r: string) => r.trim()).some((r: string) => removedRefs.includes(r)),
          );
          if (mergedConflict) {
            throw new HttpError(
              400,
              `Cannot remove a booking that is part of a combined line item ("${mergedConflict.description}"). Edit or remove that line manually first.`,
            );
          }

          // Safety net: strip any line whose ref exactly matches a removed booking
          // (the client usually already removed them).
          workingLines = workingLines.filter((li) => !removedRefs.includes(li.bookingRef));
          bookingIds = bookingIds.filter((id) => !removeIds.includes(id));

          // Revert to CONFIRMED (the canonical pre-invoice state, same as the
          // cancel-invoice flow) so the booking is available to invoice again.
          await ManualBooking.updateMany(
            { _id: { $in: (toRemove as any[]).map((b) => b._id) } },
            { $set: { status: "CONFIRMED", invoiceId: null, invoiceRaisedDate: null } },
            { session },
          );
          partnerRemoved = (toRemove as any[]).map((b) => b._id);

          fieldsChanged.push("bookingsRemoved");
          newValues.bookingsRemoved = removedRefs;
        }

        // ADD bookings → validate eligibility, build lines, mark INVOICED
        if (addIds.length) {
          // Demo Platform — demo admins add demo bookings only; real admins protected.
          const demoClausePatchAdd = req.user?.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } };
          const toAdd = await ManualBooking.find({
            _id: { $in: addIds.map((id) => new mongoose.Types.ObjectId(id)) },
            ...demoClausePatchAdd,
          }).session(session);

          if (toAdd.length !== addIds.length) throw new HttpError(400, "One or more booking IDs not found");

          const notTheirs = await bookingsNotTheirs(req, addIds);
          if (notTheirs.length) throw new HttpError(403, notYourBookingsBody(notTheirs).error);

          const customerIds = await invoiceCustomerIds(invoice, session);
          const badWs = (toAdd as any[]).filter((b) => !customerIds.has(String(b.workspaceId)));
          if (badWs.length) {
            throw new HttpError(400, `Booking(s) belong to a different client: ${badWs.map((b: any) => b.bookingRef).join(", ")}`);
          }

          const onInvoice = new Set(bookingIds);
          const already = (toAdd as any[]).filter((b) => onInvoice.has(String(b._id)));
          if (already.length) {
            throw new HttpError(400, `Booking(s) already on this invoice: ${already.map((b: any) => b.bookingRef).join(", ")}`);
          }

          // Must be CONFIRMED, exactly matching GET /:id/eligible-bookings'
          // own filter — not just "reject INVOICED/CANCELLED", which used
          // to leave WIP/PENDING bookings addable here even though the
          // picker UI would never offer them. That gap became live once
          // visa work-start bookings started existing in WIP for weeks
          // before their outcome (services/visaBillingSync.ts, Phase 9e).
          const ineligible = (toAdd as any[]).filter(
            (b) =>
              b.status !== "CONFIRMED" ||
              b.isActive === false ||
              (b.invoiceId && String(b.invoiceId) !== String(invoice._id)),
          );
          if (ineligible.length) {
            throw new HttpError(400, `Booking(s) not eligible (must be CONFIRMED, not yet invoiced): ${ineligible.map((b: any) => b.bookingRef).join(", ")}`);
          }

          const sacSettings = await getCompanySettings(); // one read, stamps each new line's SAC
          for (const b of toAdd as any[]) {
            workingLines.push(...buildLineItemsForBooking(b, sacSettings).map(sanitizeLineItem));
          }
          bookingIds = [...bookingIds, ...(toAdd as any[]).map((b) => String(b._id))];

          await ManualBooking.updateMany(
            { _id: { $in: (toAdd as any[]).map((b) => b._id) } },
            { $set: { status: "INVOICED", invoiceId: invoice._id, invoiceRaisedDate: new Date() } },
            { session },
          );
          partnerAdded = (toAdd as any[]).map((b) => b._id);

          fieldsChanged.push("bookingsAdded");
          newValues.bookingsAdded = (toAdd as any[]).map((b) => b.bookingRef);
        }

        // Empty guard — block emptying the invoice (cancel it instead).
        if (workingLines.length === 0 || bookingIds.length === 0) {
          throw new HttpError(400, "An invoice must keep at least one booking and one line item. Cancel the invoice instead of emptying it.");
        }

        // Authoritative totals derived from the resulting lines.
        const totalAmount = parseFloat(workingLines.reduce((s, li) => s + (li.amount ?? 0), 0).toFixed(2));
        const totalGST = parseFloat(workingLines.reduce((s, li) => s + (li.igst ?? 0), 0).toFixed(2));
        const subtotal = parseFloat((totalAmount - totalGST).toFixed(2));
        const grandTotal = totalAmount;

        invoice.lineItems = workingLines as any;
        invoice.markModified("lineItems");
        invoice.bookingIds = bookingIds.map((id) => new mongoose.Types.ObjectId(id)) as any;
        invoice.subtotal = subtotal;
        invoice.totalGST = totalGST;
        invoice.grandTotal = grandTotal;

        if (hasLineEdit) {
          fieldsChanged.push("lineItems");
          oldValues.lineItems = beforeLines;
          newValues.lineItems = workingLines.map(compactLine);
        }
        fieldsChanged.push("totals");
        oldValues.totals = beforeTotals;
        newValues.totals = { subtotal, totalGST, grandTotal };
      }

      // ── supplyType change (audit + override flags) ──────────────────
      let supplyTypeChanged = false;
      if (supplyType && supplyType !== invoice.supplyType) {
        const isAutoDetected = supplyType === (invoice.gstTypeAutoDetected as GSTType | undefined);
        if (!isAutoDetected && !gstOverrideReason?.trim()) {
          throw new HttpError(400, "gstOverrideReason is required when changing GST type");
        }
        oldValues.supplyType = invoice.supplyType;
        newValues.supplyType = supplyType;
        if (!isAutoDetected && gstOverrideReason?.trim()) newValues.gstOverrideReason = gstOverrideReason.trim();
        fieldsChanged.push("supplyType");

        invoice.supplyType = supplyType;
        if (isAutoDetected) {
          invoice.gstTypeOverridden = false;
          invoice.gstOverrideReason = undefined;
          (invoice as any).gstOverrideBy = undefined;
        } else {
          invoice.gstTypeOverridden = true;
          invoice.gstOverrideReason = gstOverrideReason!.trim();
          invoice.gstOverrideBy = req.user._id;
        }
        supplyTypeChanged = true;
      }

      // Recompute the GST split whenever totalGST OR supplyType changed.
      if (hasStructuralEdit || supplyTypeChanged) {
        const gstAmounts = calculateGSTAmounts(invoice.totalGST, invoice.supplyType as GSTType);
        invoice.cgstAmount = gstAmounts.cgst;
        invoice.sgstAmount = gstAmounts.sgst;
        invoice.utgstAmount = gstAmounts.utgst;
        invoice.igstAmount = gstAmounts.igst;
      }

      if (!fieldsChanged.length) {
        responseInvoice = invoice.toObject();
        return;
      }

      const now = new Date();
      const iv = invoice as any;
      iv.editedAt = now;
      iv.editedBy = req.user._id;
      if (!iv.editHistory) iv.editHistory = [];
      iv.editHistory.push({ editedAt: now, editedBy: req.user._id, fieldsChanged, oldValues, newValues });

      await invoice.save({ session });
      responseInvoice = invoice.toObject();
    });
    await flushMirrorResync(session); // mirror rows current before the response
    if (responseInvoice) loyaltyTouch({ invoiceId: responseInvoice._id });

    if (partnerRemoved.length) await clearPartnerShareSafe(partnerRemoved, "invoice.edit.remove");
    if (partnerAdded.length) await snapshotPartnerShareSafe(partnerAdded, "invoice.edit.add");

    res.json({ ok: true, invoice: responseInvoice });
  } catch (err: any) {
    if (err instanceof HttpError) {
      return res.status(err.httpStatus).json({ error: err.message });
    }
    console.error("[Invoices PATCH]", err.message);
    res.status(500).json({ error: err.message });
  } finally {
    await flushMirrorResync(session); // TravelBooking rows for the bookings this transaction moved
    session.endSession();
  }
});

// GET /api/admin/invoices/:id/eligible-bookings
// Bookings that can be added to / are currently on this DRAFT invoice. Resolves
// the invoice's client (Customer) so the frontend doesn't need the
// workspace↔customer mapping. `eligible` = CONFIRMED, active, not-yet-invoiced.
router.get("/:id/eligible-bookings", requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    const invoice = await Invoice.findById(req.params.id).lean();
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });

    const customerIds = await invoiceCustomerIds(invoice, null);
    const currentIds = ((invoice as any).bookingIds ?? []).map((x: any) => String(x));

    // Demo Platform — eligible/current scoped to caller's demo realm.
    const demoClauseEligible = req.user?.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } };

    const current = await ManualBooking.find({
      _id: { $in: currentIds.map((id: string) => new mongoose.Types.ObjectId(id)) },
      ...demoClauseEligible,
    })
      .sort({ travelDate: 1 })
      .lean();

    const eligible = await ManualBooking.find({
      workspaceId: { $in: [...customerIds].map((id) => new mongoose.Types.ObjectId(id)) },
      status: "CONFIRMED",
      isActive: { $ne: false },
      invoiceId: null, // matches both null and missing
      _id: { $nin: currentIds.map((id: string) => new mongoose.Types.ObjectId(id)) },
      ...demoClauseEligible,
      // Scope OWN: offer only bookings the caller created.
      ...(billingOwnUserId(req) ? bookingCreatorClause(billingOwnUserId(req)!) : {}),
    })
      .sort({ travelDate: 1 })
      .limit(200)
      .lean();

    res.json({ ok: true, current, eligible });
  } catch (err: any) {
    console.error("[Invoices eligible-bookings]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Credit Notes against this invoice ────────────────────────────── */

// GET /api/admin/invoices/:id/credit-notes
// Powers the "Credit Notes against this invoice" panel in InvoicePreview.tsx.
// Basic info only, newest first, no pagination (an invoice has few CNs).
router.get("/:id/credit-notes", requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Invalid invoice id" });
    }
    // Scope OWN: the invoice itself must be theirs, or the panel is a 404.
    if (billingOwnUserId(req)) {
      const inv = await Invoice.findById(req.params.id).lean();
      if (!inv || !(await invoiceInCallerScope(req, inv))) return res.status(404).json({ error: "Invoice not found" });
    }
    // Same tenant gate as every credit-note read: a tenant caller only ever
    // sees credit notes of its own workspace, whatever invoice id it passes.
    const gate = invoiceTenantClause(req);
    const creditNotes = await CreditNote.find({ originalInvoiceId: req.params.id, ...(gate ? { $and: [gate] } : {}) })
      .select("creditNoteNo status grandTotal reasonText issuedAt createdAt isDemo")
      .sort({ createdAt: -1 })
      .lean();
    res.json({ ok: true, creditNotes });
  } catch (err: any) {
    console.error("[Invoices credit-notes]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Single ───────────────────────────────────────────────────────── */

// GET /api/admin/invoices/:id
router.get("/:id", requirePermission("invoices", "READ"), async (req: any, res: any) => {
  try {
    const invoice = await Invoice.findById(req.params.id).lean();
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });
    const enrichedClient = await enrichClientDetails(invoice);
    res.json({ ok: true, invoice: { ...invoice, clientDetails: enrichedClient } });
  } catch (err: any) {
    console.error("[Invoices GET one]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Update Status ────────────────────────────────────────────────── */

// PUT /api/admin/invoices/:id/status
// Single-invoice FORWARD mark only: DRAFT->SENT, and SENT|PAYMENT_DECLARED->PAID
// (finance confirming receipt, incl. a customer's portal claim). Every other
// move is refused by the state machine (utils/invoiceLifecycle.ts) with the
// route that owns it: cancelling -> /:id/cancel, SENT->DRAFT ->
// /:id/revert-to-draft, PAID->SENT -> /:id/revert-to-sent (each needs a
// reason), SENT->PAYMENT_DECLARED -> the customer's own declare-payment.
// sentAt/paidAt accept an explicit date (no silent auto-stamp); paymentRef is
// recorded in the editHistory entry.
router.put("/:id/status", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const { status, sentAt, paidAt, paymentRef } = req.body as {
      status: "SENT" | "PAID";
      sentAt?: string;
      paidAt?: string;
      paymentRef?: string;
    };

    const invoice = await Invoice.findById(req.params.id);
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });

    const prev = invoice.status;

    if (refuseTransition(res, prev, String(status ?? ""), { via: "status" })) return;

    const now = new Date();
    const oldValues: Record<string, unknown> = { status: prev };
    const newValues: Record<string, unknown> = { status };

    invoice.status = status;
    if (status === "SENT") {
      invoice.sentAt = sentAt ? new Date(sentAt) : now;
      newValues.sentAt = invoice.sentAt;
    }
    if (status === "PAID") {
      invoice.paidAt = paidAt ? new Date(paidAt) : now;
      newValues.paidAt = invoice.paidAt;
    }
    if (paymentRef && String(paymentRef).trim()) {
      newValues.paymentRef = String(paymentRef).trim();
    }

    const iv = invoice as any;
    iv.editedAt = now;
    iv.editedBy = req.user._id;
    if (!iv.editHistory) iv.editHistory = [];
    iv.editHistory.push({ editedAt: now, editedBy: req.user._id, fieldsChanged: ["status"], oldValues, newValues });

    await invoice.save();
    loyaltyTouch({ invoiceId: invoice._id });
    res.json({ ok: true, invoice });
  } catch (err: any) {
    console.error("[Invoices PUT status]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Bulk status marking + single revert ──────────────────────────── */

const BULK_MARK_CAP = 200;

// POST /api/admin/invoices/bulk-mark-sent
// Forward-marks DRAFT invoices to SENT in a best-effort batch. The frontend has
// already filtered+selected, so we trust the explicit ids (no list-filter
// re-derivation) but validate each invoice's lifecycle. Each save is single-doc
// atomic; one failure does not fail the batch. Returns { updated, skipped, blocked }.
// PAYMENT_DECLARED rows are skipped, never pushed back to SENT: rejecting a
// customer's payment claim is POST /:id/revert-to-sent, which needs a reason.
router.post("/bulk-mark-sent", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const { ids, sentAt, paymentRef } = req.body as { ids?: string[]; sentAt?: string; paymentRef?: string };
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: "ids must be a non-empty array" });
    }
    if (ids.length > BULK_MARK_CAP) {
      return res.status(413).json({ error: `Too many invoices (${ids.length}). Select ${BULK_MARK_CAP} or fewer.` });
    }

    const updated: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    const blocked: Array<{ id: string; reason: string }> = [];

    // Out-of-scope ids read exactly like missing ones and are never touched.
    const loaded = await Invoice.find({ _id: { $in: ids } });
    const inScope = await Promise.all(loaded.map((i) => invoiceInCallerScope(req, i)));
    const invoices = loaded.filter((_i, n) => inScope[n]);
    const found = new Set(invoices.map((i) => String(i._id)));
    for (const id of ids) if (!found.has(String(id))) blocked.push({ id, reason: "not found" });

    const ref = paymentRef && String(paymentRef).trim() ? String(paymentRef).trim() : "";

    for (const invoice of invoices) {
      const id = String(invoice._id);
      try {
        if (invoice.status === "CANCELLED") { skipped.push({ id, reason: "cancelled" }); continue; }
        if (invoice.status === "SENT")      { skipped.push({ id, reason: "already sent" }); continue; }
        if (invoice.status === "PAYMENT_DECLARED") {
          skipped.push({ id, reason: "customer has declared payment; confirm it (Mark as Paid) or reject it (revert to SENT, reason required)" });
          continue;
        }
        if (invoice.status === "PAID")      { blocked.push({ id, reason: "already paid; cannot revert via bulk" }); continue; }
        try {
          assertInvoiceTransition(invoice.status, "SENT", { via: "bulk-mark-sent" });
        } catch (e: any) {
          if (!(e instanceof InvoiceTransitionError)) throw e;
          blocked.push({ id, reason: e.message });
          continue;
        }

        const now = new Date();
        const prev = invoice.status;
        invoice.status = "SENT";
        invoice.sentAt = sentAt ? new Date(sentAt) : now;
        const newValues: Record<string, unknown> = { status: "SENT", sentAt: invoice.sentAt };
        if (ref) newValues.paymentRef = ref;
        const iv = invoice as any;
        iv.editedAt = now;
        iv.editedBy = req.user._id;
        if (!iv.editHistory) iv.editHistory = [];
        iv.editHistory.push({ editedAt: now, editedBy: req.user._id, fieldsChanged: ["status"], oldValues: { status: prev }, newValues });
        await invoice.save();
        updated.push(id);
      } catch (e: any) {
        blocked.push({ id, reason: `error: ${e?.message || "save failed"}` });
      }
    }

    for (const id of updated) loyaltyTouch({ invoiceId: id });
    res.json({ updated, skipped, blocked });
  } catch (err: any) {
    console.error("[Invoices bulk-mark-sent]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/invoices/bulk-mark-paid  (SENT -> PAID only; DRAFT is blocked)
router.post("/bulk-mark-paid", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const { ids, paidAt, paymentRef } = req.body as { ids?: string[]; paidAt?: string; paymentRef?: string };
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: "ids must be a non-empty array" });
    }
    if (ids.length > BULK_MARK_CAP) {
      return res.status(413).json({ error: `Too many invoices (${ids.length}). Select ${BULK_MARK_CAP} or fewer.` });
    }
    if (!paidAt || !String(paidAt).trim()) {
      return res.status(400).json({ error: "paidAt is required" });
    }

    const updated: string[] = [];
    const skipped: Array<{ id: string; reason: string }> = [];
    const blocked: Array<{ id: string; reason: string }> = [];

    // Out-of-scope ids read exactly like missing ones and are never touched.
    const loaded = await Invoice.find({ _id: { $in: ids } });
    const inScope = await Promise.all(loaded.map((i) => invoiceInCallerScope(req, i)));
    const invoices = loaded.filter((_i, n) => inScope[n]);
    const found = new Set(invoices.map((i) => String(i._id)));
    for (const id of ids) if (!found.has(String(id))) blocked.push({ id, reason: "not found" });

    const ref = paymentRef && String(paymentRef).trim() ? String(paymentRef).trim() : "";

    for (const invoice of invoices) {
      const id = String(invoice._id);
      try {
        if (invoice.status === "CANCELLED") { skipped.push({ id, reason: "cancelled" }); continue; }
        if (invoice.status === "PAID")      { skipped.push({ id, reason: "already paid" }); continue; }
        if (invoice.status === "DRAFT")     { blocked.push({ id, reason: "lifecycle violation: mark as SENT first" }); continue; }
        try {
          assertInvoiceTransition(invoice.status, "PAID", { via: "bulk-mark-paid" });
        } catch (e: any) {
          if (!(e instanceof InvoiceTransitionError)) throw e;
          blocked.push({ id, reason: e.message });
          continue;
        }

        const now = new Date();
        const prev = invoice.status;
        invoice.status = "PAID";
        invoice.paidAt = new Date(paidAt);
        const newValues: Record<string, unknown> = { status: "PAID", paidAt: invoice.paidAt };
        if (ref) newValues.paymentRef = ref;
        const iv = invoice as any;
        iv.editedAt = now;
        iv.editedBy = req.user._id;
        if (!iv.editHistory) iv.editHistory = [];
        iv.editHistory.push({ editedAt: now, editedBy: req.user._id, fieldsChanged: ["status"], oldValues: { status: prev }, newValues });
        await invoice.save();
        updated.push(id);
      } catch (e: any) {
        blocked.push({ id, reason: `error: ${e?.message || "save failed"}` });
      }
    }

    for (const id of updated) loyaltyTouch({ invoiceId: id });
    res.json({ updated, skipped, blocked });
  } catch (err: any) {
    console.error("[Invoices bulk-mark-paid]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/invoices/:id/revert-to-sent  (PAID -> SENT, or
// PAYMENT_DECLARED -> SENT — staff rejecting a customer's payment claim
// that never arrived — reason required either way)
router.post("/:id/revert-to-sent", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const { reason } = req.body as { reason?: string };
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: "Reason is required" });
    }
    const invoice: any = await Invoice.findById(req.params.id);
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });
    if (invoice.status !== "PAID" && invoice.status !== "PAYMENT_DECLARED") {
      return res.status(400).json({ error: "Only PAID or PAYMENT_DECLARED invoices can be reverted to SENT." });
    }
    if (refuseTransition(res, invoice.status, "SENT", { via: "revert-to-sent", reason })) return;

    const now = new Date();
    const prevStatus = invoice.status;
    const oldValues: Record<string, unknown> = { status: prevStatus };

    if (prevStatus === "PAID") {
      oldValues.paidAt = invoice.paidAt;
      invoice.paidAt = undefined;
    } else {
      // PAYMENT_DECLARED -> SENT: this is a REJECTION of the customer's
      // claim (it never arrived), not a cancellation of the invoice itself
      // — the invoice goes back to awaiting payment, same as any other SENT
      // invoice. Clear both declaration fields so the invoice doesn't carry
      // a stale "customer once claimed this" marker.
      oldValues.paymentDeclaredAt = invoice.paymentDeclaredAt;
      oldValues.paymentDeclaredBy = invoice.paymentDeclaredBy;
      invoice.paymentDeclaredAt = undefined;
      invoice.paymentDeclaredBy = undefined;
    }

    invoice.status = "SENT";
    const iv = invoice as any;
    iv.editedAt = now;
    iv.editedBy = req.user._id;
    if (!iv.editHistory) iv.editHistory = [];
    iv.editHistory.push({
      editedAt: now, editedBy: req.user._id, fieldsChanged: ["status"],
      oldValues, newValues: { status: "SENT", reason: String(reason).trim() },
    });
    await invoice.save();
    loyaltyTouch({ invoiceId: invoice._id });
    res.json({ ok: true, invoice });
  } catch (err: any) {
    console.error("[Invoices revert-to-sent]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/invoices/:id/revert-to-draft  (SENT -> DRAFT, reason required)
router.post("/:id/revert-to-draft", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const { reason } = req.body as { reason?: string };
    if (!reason || !String(reason).trim()) {
      return res.status(400).json({ error: "Reason is required" });
    }
    const invoice = await Invoice.findById(req.params.id);
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });
    if (invoice.status !== "SENT") {
      return res.status(400).json({ error: "Only SENT invoices can be reverted to DRAFT." });
    }
    if (refuseTransition(res, invoice.status, "DRAFT", { via: "revert-to-draft", reason })) return;
    // A DRAFT is editable; an invoice already reversed in part by an ISSUED
    // credit note must not be re-opened and re-priced underneath that note.
    if (await issuedCreditNoteCount(invoice._id)) {
      return res.status(400).json({
        error: "This invoice has an issued credit note and cannot be reverted to DRAFT. Correct it with a further credit note instead.",
      });
    }

    const now = new Date();
    const oldSentAt = invoice.sentAt;
    invoice.status = "DRAFT";
    invoice.sentAt = undefined;
    const iv = invoice as any;
    iv.editedAt = now;
    iv.editedBy = req.user._id;
    if (!iv.editHistory) iv.editHistory = [];
    iv.editHistory.push({
      editedAt: now, editedBy: req.user._id, fieldsChanged: ["status"],
      oldValues: { status: "SENT", sentAt: oldSentAt }, newValues: { status: "DRAFT", reason: String(reason).trim() },
    });
    await invoice.save();
    loyaltyTouch({ invoiceId: invoice._id });
    res.json({ ok: true, invoice });
  } catch (err: any) {
    console.error("[Invoices revert-to-draft]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Change layout ────────────────────────────────────────────── */

// POST /api/admin/invoices/:id/layout  { layout, confirmSent? }
// Staff "Change layout": Separate / Combined / All-inclusive. Presentation
// only: invoice number, subtotal, GST and its split, grand total and every
// other stored figure stay as they are. Separate ↔ All-inclusive keeps the
// stored lines (both render from the Separate lines). To or from Combined,
// the lines are rebuilt from the invoice's bookings in the other style, and
// only when the stored lines are still exactly what generation wrote (same
// refs, rows, amounts and GST) and the rebuilt lines sum to the same amounts;
// an invoice whose lines were edited is refused (409 LAYOUT_LINES_EDITED).
// DRAFT: allowed. SENT: needs confirmSent (the client may already have the
// old PDF). Any other status: refused. Logged in editHistory, and the stored
// PDF is rendered again.
class LayoutChangeError extends Error {
  constructor(public httpStatus: number, public body: Record<string, unknown>) {
    super(String(body.message ?? body.error));
  }
}

const lineStyleOf = (l: InvoiceLayout): "SEPARATE" | "COMBINED" => (l === "COMBINED" ? "COMBINED" : "SEPARATE");
const cents = (v: unknown) => Math.round((Number(v) || 0) * 100);
const linesFingerprint = (lines: any[]) =>
  JSON.stringify((lines || []).map((l) => [String(l?.bookingRef ?? ""), String(l?.rowType ?? ""), cents(l?.amount), cents(l?.igst)]));
const linesSums = (lines: any[]) => ({
  amount: (lines || []).reduce((s, l) => s + cents(l?.amount), 0),
  gst: (lines || []).reduce((s, l) => s + cents(l?.igst), 0),
});

// Layout changes are refused for any invoice GENERATED before this instant
// (17 Nov 2026 00:00 IST, when stored layouts went live). The generated
// timestamp, not invoiceDate: a reissued invoice can carry an older date.
export const LAYOUT_CHANGE_CUTOFF = new Date("2026-11-16T18:30:00.000Z");
export const LAYOUT_CHANGE_CUTOFF_LABEL = "17 Nov 2026";

const generatedAtOf = (inv: any): Date | null => {
  const d = inv?.generatedAt ?? inv?.createdAt;
  const t = d ? new Date(d) : null;
  return t && !isNaN(t.getTime()) ? t : null;
};

/**
 * One invoice's layout change, in its own transaction. Returns null when the
 * invoice already has that layout (nothing written), else what changed.
 * Throws LayoutChangeError for every refusal. The PDF is the caller's job.
 */
async function applyLayoutChange(
  req: any,
  invoiceId: mongoose.Types.ObjectId,
  target: InvoiceLayout,
  confirmSent: boolean,
): Promise<{ from: InvoiceLayout; invoiceNo: string } | null> {
  const session = await mongoose.startSession();
  let changed: { from: InvoiceLayout; invoiceNo: string } | null = null;
  try {
    await session.withTransaction(async () => {
      changed = null;
      const raw: any = await Invoice.collection.findOne({ _id: invoiceId }, { session });
      if (!raw || !(await invoiceInCallerScope(req, raw))) throw new LayoutChangeError(404, { error: "Invoice not found" });

      const generatedAt = generatedAtOf(raw);
      if (!generatedAt || generatedAt < LAYOUT_CHANGE_CUTOFF) {
        throw new LayoutChangeError(400, {
          error: "GENERATED_BEFORE_CUTOFF",
          message: `Generated before ${LAYOUT_CHANGE_CUTOFF_LABEL}`,
        });
      }
      if (raw.status !== "DRAFT" && raw.status !== "SENT") {
        throw new LayoutChangeError(400, {
          error: "LAYOUT_CHANGE_NOT_ALLOWED",
          message: `The layout can be changed on a Draft or Sent invoice only (this one is ${raw.status}).`,
        });
      }
      if (target === "ALL_INCLUSIVE") {
        const ids = [...(await invoiceCustomerIds(raw, session))].filter((id) => mongoose.Types.ObjectId.isValid(id));
        const customer: any = await Customer.findOne({ _id: { $in: ids } }).select("gstStatus").session(session).lean();
        const refusal = allInclusiveRefusal(customer?.gstStatus);
        if (refusal) throw new LayoutChangeError(400, { error: ALL_INCLUSIVE_NOT_ALLOWED, message: refusal });
      }

      const storedLines: any[] = Array.isArray(raw.lineItems) ? raw.lineItems : [];
      const bookingIds = (raw.bookingIds || []).map(String);
      const found: any[] = bookingIds.length
        ? await ManualBooking.find({ _id: { $in: bookingIds } }).session(session).lean()
        : [];
      const byId = new Map(found.map((b: any) => [String(b._id), b]));
      const bookings = bookingIds.map((id: string) => byId.get(id)).filter(Boolean);
      // Rebuilt lines are stored when the line style changes, so they carry the
      // current SAC codes (one settings read; linesFingerprint ignores sac).
      const sacSettings = await getCompanySettings();
      const rebuild = (style: "SEPARATE" | "COMBINED") =>
        bookings.length !== bookingIds.length || !bookings.length
          ? null
          : style === "COMBINED" ? buildCombinedLineItems(bookings, sacSettings) : bookings.flatMap((b: any) => buildLineItemsForBooking(b, sacSettings));
      const rebuilt = { SEPARATE: rebuild("SEPARATE"), COMBINED: rebuild("COMBINED") };
      const storedFp = linesFingerprint(storedLines);

      // No stored layout (bulk invoices before this fix): Combined when the
      // lines are exactly the Combined build (and not also the Separate one).
      const from: InvoiceLayout = parseInvoiceLayout(raw.invoiceLayout)
        ?? (rebuilt.COMBINED && storedFp === linesFingerprint(rebuilt.COMBINED)
            && !(rebuilt.SEPARATE && storedFp === linesFingerprint(rebuilt.SEPARATE)) ? "COMBINED" : "SEPARATE");
      if (from === target) return;
      if (raw.status === "SENT" && !confirmSent) {
        throw new LayoutChangeError(409, {
          error: "CONFIRM_SENT_REQUIRED",
          message: "This invoice has been sent. The client may already have the old PDF.",
        });
      }

      let newLines: any[] | null = null;
      if (lineStyleOf(from) !== lineStyleOf(target)) {
        const current = rebuilt[lineStyleOf(from)];
        const next = rebuilt[lineStyleOf(target)];
        const editedRefusal = new LayoutChangeError(409, {
          error: "LAYOUT_LINES_EDITED",
          message: `This invoice's lines no longer match its bookings (edited after it was generated), so they can't be regrouped as ${target === "COMBINED" ? "Combined" : "Separate"} without changing figures. Use Separate or All-inclusive, or cancel and reissue.`,
        });
        if (!current || !next || storedFp !== linesFingerprint(current)) throw editedRefusal;
        const a = linesSums(storedLines), b = linesSums(next);
        if (a.amount !== b.amount || a.gst !== b.gst) throw editedRefusal;
        newLines = next;
      }

      const now = new Date();
      const editedBy = mongoose.Types.ObjectId.isValid(String(req.user?._id)) ? new mongoose.Types.ObjectId(String(req.user._id)) : req.user?._id;
      const newValues: Record<string, unknown> = { invoiceLayout: target };
      const oldValues: Record<string, unknown> = { invoiceLayout: raw.invoiceLayout ?? null };
      if (raw.status === "SENT") newValues.sentInvoiceConfirmed = true;
      if (newLines) {
        oldValues.lineItems = storedLines.map(compactLine);
        newValues.lineItems = newLines.map(compactLine);
      }
      const upd = await Invoice.collection.updateOne(
        { _id: invoiceId, status: raw.status, invoiceLayout: raw.invoiceLayout ?? null },
        {
          $set: { invoiceLayout: target, editedAt: now, editedBy, ...(newLines ? { lineItems: newLines } : {}) },
          $push: { editHistory: { editedAt: now, editedBy, fieldsChanged: newLines ? ["invoiceLayout", "lineItems"] : ["invoiceLayout"], oldValues, newValues } } as any,
        },
        { session },
      );
      if (upd.matchedCount !== 1) {
        throw new LayoutChangeError(409, { error: "INVOICE_CHANGED", message: "The invoice changed while this was saving. Reload and try again." });
      }
      changed = { from, invoiceNo: raw.invoiceNo };
    });
  } finally {
    session.endSession();
  }
  return changed;
}

router.post("/:id/layout", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  const target = parseInvoiceLayout(req.body?.layout);
  if (!target) {
    return res.status(400).json({ error: "INVOICE_LAYOUT_INVALID", message: "Layout must be Separate, Combined or All-inclusive." });
  }
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ error: "Invoice not found" });
  const invoiceId = new mongoose.Types.ObjectId(req.params.id);
  try {
    const done = await applyLayoutChange(req, invoiceId, target, req.body?.confirmSent === true);
    if (!done) {
      const invoice = await Invoice.collection.findOne({ _id: invoiceId });
      return res.json({ ok: true, unchanged: true, invoice });
    }
    // The stored PDF follows the new layout (never throws; Download renders it again on failure).
    const pdf = await renderReissuedPdf({ _id: invoiceId, invoiceNo: done.invoiceNo });
    const invoice = await Invoice.collection.findOne({ _id: invoiceId });
    res.json({ ok: true, from: done.from, invoice, ...(pdf.pdfError ? { pdfError: pdf.pdfError } : { pdfUrl: pdf.pdfUrl }) });
  } catch (err: any) {
    if (err instanceof LayoutChangeError) return res.status(err.httpStatus).json(err.body);
    console.error("[Invoices change layout]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/invoices/bulk-layout  { invoiceIds, layout, confirmSent? }
// The single action applied to each invoice in turn, same rules. Selected
// SENT invoices need ONE confirmSent for the whole batch: without it the
// request is refused (409, nothing changed) with the SENT numbers. Each row
// ends up changed / skipped (a rule refused it, or already in that layout) /
// failed (unexpected error); each change is its own transaction, logged in
// that invoice's editHistory, and its stored PDF is rendered again.
const BULK_LAYOUT_MAX = 500;
const LAYOUT_LABEL: Record<InvoiceLayout, string> = { SEPARATE: "Separate", COMBINED: "Combined", ALL_INCLUSIVE: "All-inclusive" };
router.post("/bulk-layout", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const target = parseInvoiceLayout(req.body?.layout);
    if (!target) {
      return res.status(400).json({ error: "INVOICE_LAYOUT_INVALID", message: "Layout must be Separate, Combined or All-inclusive." });
    }
    const ids: string[] = Array.isArray(req.body?.invoiceIds)
      ? [...new Set<string>(req.body.invoiceIds.map(String))].filter((s) => mongoose.Types.ObjectId.isValid(s))
      : [];
    if (!ids.length) return res.status(400).json({ error: "invoiceIds array is required" });
    if (ids.length > BULK_LAYOUT_MAX) return res.status(400).json({ error: `At most ${BULK_LAYOUT_MAX} invoices at a time.` });
    const confirmSent = req.body?.confirmSent === true;

    const rows: any[] = await Invoice.collection
      .find({ _id: { $in: ids.map((s) => new mongoose.Types.ObjectId(s)) } }, { projection: { lineItems: 0, editHistory: 0 } })
      .toArray();
    const visible = new Map<string, any>();
    for (const r of rows) if (await invoiceInCallerScope(req, r)) visible.set(String(r._id), r);

    // One combined confirm for every SENT invoice the change would touch.
    const sent = [...visible.values()].filter((r) => {
      const g = generatedAtOf(r);
      return r.status === "SENT" && g && g >= LAYOUT_CHANGE_CUTOFF && parseInvoiceLayout(r.invoiceLayout) !== target;
    });
    if (sent.length && !confirmSent) {
      return res.status(409).json({
        error: "CONFIRM_SENT_REQUIRED",
        message: `${sent.length} of the selected invoices ${sent.length === 1 ? "has" : "have"} been sent. The client may already have the old PDF.`,
        sentCount: sent.length,
        sentInvoiceNos: sent.map((r) => r.invoiceNo),
      });
    }

    const changed: { invoiceId: string; invoiceNo: string; from: InvoiceLayout; pdfError?: string }[] = [];
    const skipped: { invoiceId: string; invoiceNo: string; code: string; reason: string }[] = [];
    const failed: { invoiceId: string; invoiceNo: string; error: string }[] = [];

    for (const id of ids) {
      const row = visible.get(id);
      const invoiceNo = String(row?.invoiceNo ?? "");
      if (!row) { skipped.push({ invoiceId: id, invoiceNo, code: "NOT_FOUND", reason: "Invoice not found" }); continue; }
      try {
        const done = await applyLayoutChange(req, new mongoose.Types.ObjectId(id), target, confirmSent);
        if (!done) { skipped.push({ invoiceId: id, invoiceNo, code: "ALREADY", reason: `Already ${LAYOUT_LABEL[target]}` }); continue; }
        const pdf = await renderReissuedPdf({ _id: id, invoiceNo: done.invoiceNo });
        changed.push({ invoiceId: id, invoiceNo, from: done.from, ...(pdf.pdfError ? { pdfError: pdf.pdfError } : {}) });
      } catch (err: any) {
        if (err instanceof LayoutChangeError && err.httpStatus < 500) {
          skipped.push({ invoiceId: id, invoiceNo, code: String(err.body.error), reason: String(err.body.message ?? err.body.error) });
        } else {
          console.error("[Invoices bulk-layout]", invoiceNo, err?.message);
          failed.push({ invoiceId: id, invoiceNo, error: err?.message || "Failed" });
        }
      }
    }
    res.json({ ok: true, layout: target, changed, skipped, failed });
  } catch (err: any) {
    console.error("[Invoices bulk-layout]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── PDF ──────────────────────────────────────────────────────── */

// GET /api/admin/invoices/:id/internal-copy
// Plumtrips staff only: an ALL_INCLUSIVE invoice rendered in the Separate
// layout, stamped "INTERNAL COPY – NOT A TAX INVOICE – NOT FOR CUSTOMER" on
// every page. Streamed straight back: never written to S3 or pdfUrl, never
// emailed, and no customer route can produce it (only this one passes
// internalCopy). Same permission as viewing invoices, plus Plumtrips staff
// only (requirePlatformStaff, as on every write here): a customer company's
// admin can view its invoices in admin but gets 403 here.
router.get("/:id/internal-copy", requirePermission("invoices", "READ"), requirePlatformStaff, async (req: any, res: any) => {
  try {
    // Belt and braces: never for a caller confined to one tenant.
    if (invoiceTenantClause(req) !== null) {
      return res.status(403).json({ error: "Internal copies are for Plumtrips staff only" });
    }
    const invoice = mongoose.Types.ObjectId.isValid(req.params.id)
      ? await Invoice.collection.findOne({ _id: new mongoose.Types.ObjectId(req.params.id) })
      : null;
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });
    if ((invoice as any).invoiceLayout !== "ALL_INCLUSIVE") {
      return res.status(400).json({ error: "An internal copy is only for All-inclusive invoices — this invoice's own PDF already shows the breakdown." });
    }

    const enrichedClient = await enrichClientDetails(invoice);
    const pdf = await generateInvoicePdf(
      { ...invoice, clientDetails: enrichedClient } as any,
      undefined,
      { paid: invoice.status === "PAID", internalCopy: true },
    );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${invoice.invoiceNo}-INTERNAL-COPY.pdf"`);
    res.setHeader("Cache-Control", "no-store");
    res.end(pdf);
  } catch (err: any) {
    console.error("[Invoices internal copy]", err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/admin/invoices/:id/pdf
router.post("/:id/pdf", requirePermission("invoices", "WRITE"), async (req: any, res: any) => {
  try {
    const invoice = mongoose.Types.ObjectId.isValid(req.params.id)
      ? await Invoice.collection.findOne({ _id: new mongoose.Types.ObjectId(req.params.id) })
      : null;
    if (!invoice || !(await invoiceInCallerScope(req, invoice))) return res.status(404).json({ error: "Invoice not found" });

    const enrichedClient = await enrichClientDetails(invoice);
    // Settled invoices read BALANCE DUE "Paid" / DUE DATE "NA"; PAID only,
    // for the reason given on the workspace /pdf route above.
    const pdfBuffer = await generateInvoicePdf(
      { ...invoice, clientDetails: enrichedClient } as any,
      undefined,
      { paid: invoice.status === "PAID" },
    );

    const s3 = new S3Client({
      region: env.AWS_REGION,
      credentials:
        env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
          ? { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY }
          : undefined,
    });

    const key = `invoices/${invoice.invoiceNo}.pdf`;
    const bucket = env.S3_BUCKET;

    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: pdfBuffer,
        ContentType: "application/pdf",
      }),
    );

    const pdfUrl = await getSignedUrl(
      s3,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        ResponseContentDisposition: `inline; filename="${invoice.invoiceNo}.pdf"`,
      }),
      { expiresIn: 3600 },
    );

    await Invoice.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(req.params.id) },
      { $set: { pdfUrl } },
    );

    res.json({ ok: true, pdfUrl });
  } catch (err: any) {
    console.error("[Invoices PDF]", err.message);
    res.status(500).json({ error: err.message });
  }
});

export default router;
