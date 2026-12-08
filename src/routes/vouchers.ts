// apps/backend/src/routes/vouchers.ts
import { Router } from "express";
import multer from "multer";
import mongoose from "mongoose";

import { requireAuth } from "../middleware/auth.js";
import {
  requireWorkspace,
  requireResolvedWorkspace,
} from "../middleware/requireWorkspace.js";
import { requireFeature } from "../middleware/requireFeature.js";
import {
  requirePermission,
  requireAnyPermission,
} from "../middleware/requirePermission.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { hasAccess } from "../models/UserPermission.js";

import VoucherExtraction from "../models/VoucherExtraction.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { userNames, nameOrUnknown } from "../services/actorNames.js";
import type { VoucherType } from "../types/index.js";

import { uploadBufferToS3, deleteObject } from "../utils/s3Upload.js";
import { presignGetObject } from "../utils/s3Presign.js";
import { env } from "../config/env.js";

import { extractVoucherViaGemini } from "../services/voucherExtractorGemini.js";
import { rejectedFileMessage, sniffVoucherFile } from "../services/voucherFileType.js";
import { normalizePlumtripsVoucher, statedNonRefundable } from "../services/voucherNormalize.js";
import {
  LIST_PROJECTION,
  NEEDS_REVIEW_REASONS,
  listSummary,
  needsReviewFilter,
  notRenderedFilter,
  queueFilter,
  stuckProcessingFilter,
  timedOutUpdate,
  type ReviewReason,
} from "../services/voucherQueue.js";
import { generateTravelPDF } from "../services/pdfService.js";
import { voucherDisplayDates } from "../services/voucherDisplayDates.js";
import { adapterInput, adaptFlight, adaptHotel, displayPriceOf } from "../services/voucherAdapter.js";
import { TRIP_DATE_UNKNOWN_WARNING, voucherTripEnd } from "../services/voucherRetention.js";
import {
  VOUCHER_RENDER_VIA_LAMBDA,
  invokeRendererLambda,
} from "../services/voucherLambdaRenderer.js";
import { generateTicketRedesignHTML } from "@plumtrips/shared/voucher-templates/ticketRedesign";
import { generateHotelVoucherRedesignHTML } from "@plumtrips/shared/voucher-templates/hotelVoucherRedesign";
import { activeVoucherOffer } from "../services/voucherOffers.js";
import { validateDisplayPrice, validateGstPrice } from "@plumtrips/shared/voucher-templates/displayPrice";
import { computeVoucherGst } from "@plumtrips/shared/voucher-templates/voucherGst";
import logger from "../utils/logger.js";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 12 * 1024 * 1024 }, // 12MB
});

/* ───────────────────────── access model ─────────────────────────
 *
 * ONE definition of access, applied to every route in this router. It replaces
 * three checks that used to disagree with each other: a route-level role
 * allowlist (requireAdmin), a record-level role sniff (isRequesterAdmin), and
 * an owner-vs-admin branch inside each handler.
 *
 * A caller may act on a voucher record when BOTH hold:
 *   1. they hold the voucher grant (adminVouchers; upload also accepts
 *      voucherExtract), and
 *   2. record.workspaceId === the caller's resolved workspace.
 *
 * There is deliberately NO owner-only path. These extractions are a shared ops
 * queue: whoever holds the grant in a workspace works the whole queue, and
 * "created it" confers nothing extra. Permission *scope* (OWN/TEAM/WORKSPACE)
 * is intentionally not consulted for record access — workspace equality is the
 * whole boundary.
 *
 * ── The one exception: a real SUPERADMIN ──
 *
 * A platform SUPERADMIN (the JWT role isSuperAdmin() already trusts everywhere
 * else) bypasses all three of the feature flag, the grant, and the workspace
 * scope, and works voucher records across every workspace — including records
 * stranded in deactivated tenants.
 *
 * That bypass is written as an explicit branch, never as an absent filter.
 * `voucherScope()` returns `{}` for a SUPERADMIN because the query is genuinely
 * meant to be unscoped, and `{ workspaceId }` for everyone else. It is NEVER
 * reached by letting an undefined workspaceId fall through to Mongoose, which
 * would strip the condition and produce the same unscoped query by accident.
 * That distinction is the whole of F-01: for a non-SUPERADMIN, tenantScope()
 * still throws rather than widen.
 */
router.use(
  requireAuth,
  requireWorkspace,
  // Fail closed for everyone except a real SUPERADMIN, who is allowed to
  // operate with no workspace context at all (see voucherScope below).
  // requireResolvedWorkspace itself stays strict for every other caller and
  // every other router — the exemption is declared here, not buried in it.
  (req, res, next) =>
    isSuperAdmin(req) ? next() : requireResolvedWorkspace(req, res, next),
  requireFeature("vouchersEnabled"), // already a no-op for SUPERADMIN
);

/** Read the tenancy boundary. Throws rather than ever returning undefined. */
function tenantScope(req: any): mongoose.Types.ObjectId {
  const ws = req.workspaceObjectId;
  if (!ws) {
    // Reachable only for a SUPERADMIN (the sole caller allowed past the guard
    // above without a workspace) — and every such path goes through
    // voucherScope() instead. Throwing keeps a future miswiring loud.
    throw Object.assign(new Error("Workspace context missing"), { status: 403 });
  }
  return ws;
}

/**
 * The tenancy clause for every voucher query.
 *
 * `{}` for a real SUPERADMIN is a deliberate, readable "no workspace
 * restriction" — not the absence of a filter. Everyone else is pinned to their
 * own workspace by tenantScope(), which throws rather than return undefined.
 */
function voucherScope(req: any): Record<string, unknown> {
  if (isSuperAdmin(req)) return {};
  return { workspaceId: tenantScope(req) };
}

/**
 * Fetch one record under the caller's scope: workspace-pinned normally,
 * unrestricted for a SUPERADMIN. Replaces scopedFindById, which cannot express
 * "deliberately unscoped" — passing it an undefined workspaceId would silently
 * degrade to a bare findById, the exact failure F-01 closed.
 */
function findVoucherInScope(req: any, id: string) {
  return VoucherExtraction.findOne({ _id: id, ...voucherScope(req) });
}

/** Grant to view the queue and open documents. */
const canReadVouchers = requirePermission("adminVouchers", "READ");
/** Grant to correct JSON or re-render — ops actions, not upload. */
const canWriteVouchers = requirePermission("adminVouchers", "WRITE");
/**
 * Upload. `adminVouchers` is the single source of truth (see the Access Console),
 * but a legacy `voucherExtract` grant is still honoured for upload alone so
 * existing holders are not cut off. It confers no page, list or edit access.
 */
const canUploadVouchers = requireAnyPermission(
  ["adminVouchers", "voucherExtract"],
  "WRITE",
);

/* ───────────────────────── helpers ───────────────────────── */

/**
 * Legacy customerId mirror — used ONLY for the S3 storage path prefix and the
 * legacy `customerId` mirror field on the record. This is NOT a security
 * boundary anymore: tenancy is enforced via workspaceId (req.workspaceObjectId,
 * set by requireWorkspace). The previously-trusted client `x-customer-id`
 * header has been removed so a caller can no longer influence scoping.
 */
function getCustomerId(req: any): string {
  return String(
    req.workspace?.customerId ||
      req.user?.customerId ||
      req.user?.workspaceId ||
      req.user?.workspace?.id ||
      "default",
  );
}

function getRequesterId(req: any): string {
  const id = req.user?._id || req.user?.id;
  return String(id || "");
}

function assertVoucherType(v: any): VoucherType {
  if (v === "hotel" || v === "flight") return v;
  throw new Error("voucherType must be 'hotel' or 'flight'");
}

const ALLOWED_STATUS = ["PROCESSING", "SUCCESS", "FAILED"] as const;
type AllowedStatus = (typeof ALLOWED_STATUS)[number];

function isAllowedStatus(v: any): v is AllowedStatus {
  return ALLOWED_STATUS.includes(v);
}

function safeStr(x: any): string | null {
  if (x === null || x === undefined) return null;
  const s = String(x).trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === "null" || lower === "n/a" || lower === "-") return null;
  return s;
}

/** "15 Oct 2026" in IST — the date ops see in "Removed on … (retention policy)". */
function fmtRetentionDate(d: any): string {
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return "an earlier date";
  return dt.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
}

function pickKeys(obj: any) {
  if (!obj || typeof obj !== "object") return [];
  return Object.keys(obj);
}

function truncate(val: any, max = 1200) {
  const s = typeof val === "string" ? val : JSON.stringify(val);
  if (!s) return s;
  return s.length > max ? s.slice(0, max) + "…(truncated)" : s;
}

/**
 * Enterprise validation for render:
 * - blockingMissing => must be present for premium voucher render
 * - warnings => nice-to-have (do NOT block)
 */
function validateForRender(normalized: any, voucherType: VoucherType) {
  const blockingMissing: string[] = [];
  const warnings: string[] = [];

  if (!normalized || typeof normalized !== "object") {
    blockingMissing.push("root_object");
    return { ok: false, blockingMissing, warnings };
  }

  if (!normalized.booking_info) blockingMissing.push("booking_info");
  if (!normalized.policies) blockingMissing.push("policies");
  if (!Array.isArray(normalized?.policies?.important_notes))
    warnings.push("policies.important_notes[]");

  // Premium render wants branding
  if (!safeStr(normalized?.booking_info?.custom_logo))
    blockingMissing.push("booking_info.custom_logo");

  if (normalized.type !== voucherType)
    blockingMissing.push(`type (expected ${voucherType})`);

  if (voucherType === "flight") {
    if (!normalized.flight_details) blockingMissing.push("flight_details");
    if (!Array.isArray(normalized?.flight_details?.segments))
      blockingMissing.push("flight_details.segments[]");

    const segCount = Array.isArray(normalized?.flight_details?.segments)
      ? normalized.flight_details.segments.length
      : 0;
    if (segCount === 0)
      blockingMissing.push("flight_details.segments[] (non-empty)");

    if (!safeStr(normalized?.booking_info?.pnr)) warnings.push("booking_info.pnr");

    if (
      normalized.passengers !== undefined &&
      normalized.passengers !== null &&
      !Array.isArray(normalized.passengers)
    ) {
      blockingMissing.push("passengers[] (must be array)");
    }
  }

  if (voucherType === "hotel") {
    if (!normalized.hotel_details) blockingMissing.push("hotel_details");
    if (!normalized.stay_details) blockingMissing.push("stay_details");
    if (!normalized.room_details) blockingMissing.push("room_details");
    if (!normalized.guest_details) blockingMissing.push("guest_details");

    if (!safeStr(normalized?.hotel_details?.name)) warnings.push("hotel_details.name");
    if (!safeStr(normalized?.stay_details?.check_in_date))
      warnings.push("stay_details.check_in_date");
    if (!safeStr(normalized?.stay_details?.check_out_date))
      warnings.push("stay_details.check_out_date");
  }

  return { ok: blockingMissing.length === 0, blockingMissing, warnings };
}

async function saveErrorDetailsIfSupported(record: any, details: any) {
  try {
    record.errorDetails = details;
  } catch {
    // ignore
  }
}

/**
 * Route-level repair pass (extra safety).
 */
async function repairPassViaGemini(args: {
  buffer: Buffer;
  mimeType: string;
  voucherType: VoucherType;
  customLogoUrl: string | null;
  portalHint: string | null;
  focus: string[];
}) {
  const focusText =
    args.focus && args.focus.length
      ? `REPAIR FOCUS (fill these fields if present in document):\n- ${args.focus.join(
          "\n- ",
        )}`
      : "REPAIR FOCUS: fill missing required blocks.";

  const portalHint = (args.portalHint ? `${args.portalHint} | ` : "") + focusText;

  return extractVoucherViaGemini({
    buffer: args.buffer,
    mimeType: args.mimeType,
    voucherType: args.voucherType,
    customLogoUrl: args.customLogoUrl,
    portalHint,
    promptVariant: "voucher",
  });
}

/* ───────────────────────── PDF rendering ───────────────────────── */

/**
 * The record's current PDF is about to be replaced or dropped: list it in
 * supersededRenders so the retention run deletes the S3 object (F-08). Before
 * this, every re-render and correction left the old PDF in the bucket for good.
 */
function supersedeRender(record: any) {
  const key = record?.renderedS3?.key;
  if (!key) return;
  const list = Array.isArray(record.supersededRenders) ? record.supersededRenders : [];
  record.supersededRenders = [...list, { bucket: record.renderedS3.bucket, key, supersededAt: new Date() }];
}

/**
 * Render the voucher via the SHARED SBT template (adapter → HTML) and the
 * deployed html→pdf Lambda. Used only when VOUCHER_RENDER_VIA_LAMBDA is on.
 * Throws on any adapter/template/Lambda failure so the caller can fall back.
 */
async function renderViaSbtLambda(record: any, warnings: string[]): Promise<Buffer> {
  // isDemo (SAMPLE watermark) and stated refundability merged in; never
  // persisted. The page's Summary reads the same input (voucherDisplayDates).
  const v = adapterInput(record);
  // createdAt anchors the year for dates the voucher prints without one;
  // anything ops should double-check lands in `warnings`.
  const ctx = { createdAt: record?.createdAt ?? null, warnings };
  if (record?.docType === "flight") {
    const { booking, returnBooking } = adaptFlight(v, ctx);
    // The redesigned e-ticket (docs/design/voucher-flight-mockup.webp) —
    // /admin/vouchers only; the SBT pages keep generateTicketHTML. The client
    // price (v.displayPrice, print-safe) prints once for the whole booking; the
    // offer strip is the first enabled flight offer in /admin/sbt/offers, if any.
    const html = await generateTicketRedesignHTML(booking, returnBooking, {
      displayPrice: v.displayPrice ?? null,
      offer: await activeVoucherOffer("flight"),
    });
    return invokeRendererLambda(html);
  }
  // The redesigned hotel voucher (docs/design/voucher-hotel-mockup.webp) —
  // /admin/vouchers only; the SBT pages keep generateHotelVoucherHTML. The
  // offer strip is the first enabled hotel offer in /admin/sbt/offers, if any.
  const params = adaptHotel(v, ctx);
  const html = await generateHotelVoucherRedesignHTML(params, { offer: await activeVoucherOffer("hotel") });
  return invokeRendererLambda(html);
}

/**
 * Generate + upload rendered PDF, persist in schema-backed fields:
 * renderedS3/renderedAt/renderedBy/renderedTemplateVersion/renderedRevision
 *
 * Render path (both call sites go through here):
 *   - VOUCHER_RENDER_VIA_LAMBDA on  → redesigned template + Lambda, tagged
 *     "v3-flight" / "v3-hotel";
 *     on ANY failure, fall back to pdfkit (tagged "v1-pdfkit") and log. Render
 *     must NEVER hard-fail the caller's flow beyond what pdfkit already did.
 *   - flag off → pdfkit exactly as before, tagged "v1-pdfkit".
 */
async function generateAndStoreRenderedPdf(args: {
  record: any;
  customerId: string;
  actorUserId: string;
  renderedTemplateVersion?: string; // legacy arg; the actual path now sets the tag
}) {
  const { record, customerId, actorUserId } = args;

  const normalized = record?.extractedJson;
  if (!normalized) throw new Error("Missing extractedJson for render");

  // Generate the PDF — choose path and tag it so we can tell SBT from fallback.
  let pdfBuffer: Buffer;
  let renderedTemplateVersion: string;
  // Data the adapter had to infer or could not reconcile (e.g. a date printed
  // without a year). Never blocks the render; shown to ops on the record.
  const renderWarnings: string[] = [];
  // Retention keeps the files of a voucher whose trip date can't be resolved
  // and flags it for review; every render (either path) keeps the flag, since
  // it replaces meta.renderWarnings.
  if (!voucherTripEnd(record)) renderWarnings.push(TRIP_DATE_UNKNOWN_WARNING);

  // Demo Platform — demo bookings MUST go through the SBT shared template path
  // (the only one with watermark + disclaimer code). No fallback to pdfkit for
  // demo bookings — better to fail loudly than ship a watermark-less sample PDF
  // that could be mistaken for a real reservation.
  const isDemo = !!record?.isDemo;

  if (VOUCHER_RENDER_VIA_LAMBDA || isDemo) {
    try {
      pdfBuffer = await renderViaSbtLambda(record, renderWarnings);
      renderedTemplateVersion = record?.docType === "flight" ? "v3-flight" : "v3-hotel";
    } catch (err: any) {
      if (isDemo) {
        logger.error("[voucher-render] SBT+Lambda failed for DEMO booking — refusing to fall back to pdfkit", {
          recordId: String(record?._id),
          docType: record?.docType,
          message: err?.message,
        });
        throw err;
      }
      logger.warn("[voucher-render] SBT+Lambda path failed; falling back to pdfkit", {
        recordId: String(record?._id),
        docType: record?.docType,
        message: err?.message,
      });
      pdfBuffer = await generateTravelPDF(normalized, { displayPrice: displayPriceOf(record) });
      renderedTemplateVersion = "v1-pdfkit";
    }
  } else {
    pdfBuffer = await generateTravelPDF(normalized, { displayPrice: displayPriceOf(record) });
    renderedTemplateVersion = "v1-pdfkit";
  }

  const filename =
    record?.docType === "flight"
      ? `flight_voucher_${String(record._id)}.pdf`
      : `hotel_voucher_${String(record._id)}.pdf`;

  const renderedS3 = await uploadBufferToS3({
    buffer: pdfBuffer,
    mime: "application/pdf",
    originalName: filename,
    customerId,
    createdBy: actorUserId,
  });

  supersedeRender(record);
  record.renderedS3 = renderedS3;
  record.renderedAt = new Date();
  record.renderedBy = new mongoose.Types.ObjectId(actorUserId);
  record.renderedTemplateVersion = renderedTemplateVersion;
  record.renderedRevision = (record.renderedRevision || 0) + 1;
  // Replaced on every render so a fixed record doesn't keep stale warnings.
  record.meta = { ...(record.meta || {}), renderWarnings };
  record.markModified?.("meta");

  await record.save();
  return renderedS3;
}

/* ───────────────────────── Routes ───────────────────────── */

/**
 * POST /api/vouchers/extract
 */
// Creating a record REQUIRES a workspace even for a SUPERADMIN — workspaceId is
// required by the schema, and a voucher has to belong to some tenant. A
// SUPERADMIN uploading must therefore name the workspace (body/query/param or
// the x-workspace-id header, per requireWorkspace); the read paths below are
// the ones that go unscoped.
router.post("/extract", requireResolvedWorkspace, canUploadVouchers, upload.single("file"), async (req: any, res) => {
  const tStart = Date.now();
  const correlationId =
    req.headers["x-request-id"] ||
    req.headers["x-correlation-id"] ||
    `vx_${Date.now()}_${Math.random().toString(16).slice(2)}`;

  try {
    const file = req.file;
    if (!file) return res.status(400).json({ message: "file is required", correlationId });

    // F-14: what the file IS, from its bytes — checked before anything is
    // stored in S3 or sent to Gemini. The detected type replaces the
    // browser's claim everywhere below (S3 ContentType, record, model call).
    const detectedMime = sniffVoucherFile(file.buffer);
    if (!detectedMime) {
      return res.status(415).json({ message: rejectedFileMessage(file.originalname), code: "UNSUPPORTED_FILE_TYPE" });
    }
    file.mimetype = detectedMime;

    const voucherType = assertVoucherType(req.body?.voucherType);
    const customLogoUrl = safeStr(req.body?.customLogoUrl) || null;
    const portalHint = safeStr(req.body?.portalHint) || null;

    const customerId = getCustomerId(req);
    const createdBy = getRequesterId(req);
    if (!createdBy) return res.status(401).json({ message: "Unauthenticated", correlationId });

    // The record cannot be created before the upload — VoucherExtraction.s3 is
    // `required: true`, so there is nothing valid to persist until the object
    // exists. That leaves a window between upload and create, and anything that
    // fails inside it (schema validation, a lost Mongo connection) would strand
    // a customer document in the bucket that no record references and no
    // retention path can find. So the window is explicitly closed: on any
    // failure the just-uploaded object is deleted before the error propagates.

    // 1) Upload original to S3
    const s3 = await uploadBufferToS3({
      buffer: file.buffer,
      mime: file.mimetype,
      originalName: file.originalname,
      customerId,
      createdBy,
    });

    // 2) DB record (processing)
    let record: any;
    try {
      record = await VoucherExtraction.create({
        workspaceId: tenantScope(req), // ← tenancy boundary (schema requires it)
        customerId, // legacy mirror only (not the security boundary)
        createdBy: new mongoose.Types.ObjectId(createdBy),
        s3,
        file: {
          originalName: file.originalname,
          mime: file.mimetype,
          size: file.size,
        },
        docType: voucherType,
        status: "PROCESSING",
        // Demo Platform — snapshot caller's demo flag so future renders watermark correctly.
        isDemo: req.user?.isDemoUser === true,
      });
    } catch (createErr: any) {
      try {
        await deleteObject(s3.key);
        logger.warn("[vouchers] record create failed; uploaded object removed", {
          correlationId,
          key: s3.key,
          message: createErr?.message,
        });
      } catch (cleanupErr: any) {
        // Deletion is best-effort: report the orphan loudly rather than swallow
        // the original failure, so it can be reclaimed out of band.
        logger.error("[vouchers] ORPHANED S3 OBJECT — create failed and cleanup failed", {
          correlationId,
          bucket: s3.bucket,
          key: s3.key,
          createError: createErr?.message,
          cleanupError: cleanupErr?.message,
        });
      }
      throw createErr;
    }

    const debug: any = {
      correlationId,
      voucherType,
      file: {
        originalName: file.originalname,
        mime: file.mimetype,
        size: file.size,
      },
      bodyKeys: pickKeys(req.body),
      stages: {},
    };

    try {
      // 3) Extract via model
      debug.stage = "GEMINI_EXTRACT";
      const t0 = Date.now();

      // The voucher prompt variant (dates as printed — YYYY-MM-DD only with a
      // printed year — perks with the inclusions, a pay-by date is not a
      // cancellation deadline, temperature 0). The shared default prompt —
      // manual-bookings autofill — is left as it was.
      const first = await extractVoucherViaGemini({
        buffer: file.buffer,
        mimeType: file.mimetype,
        voucherType,
        customLogoUrl,
        portalHint,
        promptVariant: "voucher",
      });

      debug.stages.gemini = {
        ms: Date.now() - t0,
        parsedTopKeys: pickKeys(first.parsed),
        rawSnippet: truncate(first.raw, 1600),
      };

      // 4) Normalize
      debug.stage = "NORMALIZE";
      const t1 = Date.now();

      let normalized = normalizePlumtripsVoucher(first.parsed, voucherType);
      let usedRaw = first.raw;

      debug.stages.normalize = {
        ms: Date.now() - t1,
        normalizedTopKeys: pickKeys(normalized),
        normalizedType: normalized?.type,
        segmentCount: normalized?.flight_details?.segments?.length ?? null,
        paxCount: Array.isArray(normalized?.passengers) ? normalized.passengers.length : null,
        hasLogo: !!safeStr(normalized?.booking_info?.custom_logo),
      };

      // 5) Validate
      debug.stage = "VALIDATE";
      let validation = validateForRender(normalized, voucherType);
      debug.stages.validate = validation;

      // 6) Repair pass if blocking missing
      if (!validation.ok) {
        debug.stage = "REPAIR_PASS";
        const t2 = Date.now();

        const repaired = await repairPassViaGemini({
          buffer: file.buffer,
          mimeType: file.mimetype,
          voucherType,
          customLogoUrl,
          portalHint,
          focus: validation.blockingMissing,
        });

        debug.stages.repair = {
          ms: Date.now() - t2,
          parsedTopKeys: pickKeys(repaired.parsed),
          rawSnippet: truncate(repaired.raw, 1400),
        };

        debug.stage = "NORMALIZE_REPAIRED";
        const t3 = Date.now();

        normalized = normalizePlumtripsVoucher(repaired.parsed, voucherType);
        usedRaw = repaired.raw;

        debug.stages.normalize_repaired = {
          ms: Date.now() - t3,
          normalizedTopKeys: pickKeys(normalized),
          normalizedType: normalized?.type,
          segmentCount: normalized?.flight_details?.segments?.length ?? null,
          paxCount: Array.isArray(normalized?.passengers) ? normalized.passengers.length : null,
          hasLogo: !!safeStr(normalized?.booking_info?.custom_logo),
        };

        debug.stage = "VALIDATE_REPAIRED";
        validation = validateForRender(normalized, voucherType);
        debug.stages.validate_repaired = validation;

        if (!validation.ok) {
          const err: any = new Error("Voucher extraction incomplete after repair pass");
          err.status = 422;
          err.details = validation;
          throw err;
        }
      }

      // 7) Save SUCCESS extraction
      debug.stage = "DB_SAVE_SUCCESS";
      record.status = "SUCCESS";
      // Store refundability three-state (see statedNonRefundable): the shared
      // extractor turns "not stated" into false, which the voucher would print
      // as free cancellation.
      normalized.policies.is_non_refundable = statedNonRefundable({
        extractedJson: normalized,
        rawModelResponse: usedRaw,
      });
      record.extractedJson = normalized;
      record.rawModelResponse = first.raw;
      record.error = undefined;
      // A request that outlived the 15-minute F-05 sweep still finishes: the
      // late result wins, and the "Timed out" marks go.
      if (record.timedOutAt) {
        record.timedOutAt = undefined;
        if (record.errorDetails?.stage === "TIMED_OUT") record.errorDetails = undefined;
      }

      // clear any old rendered info (fresh extraction = new truth)
      supersedeRender(record);
      record.renderedS3 = undefined;
      record.renderedAt = undefined;
      record.renderedBy = undefined;

      // Timings and whether the repair pass ran, kept for later analysis only
      // (nothing displays them). extractMs runs from the first model call to a
      // validated result, repair pass included. repairPassUsed is THIS route's
      // repair pass (repairPassViaGemini); the shared extractor's own internal
      // retry is not visible from here without changing it, so it isn't claimed.
      const extractMeta: Record<string, unknown> = {
        extractMs: Date.now() - t0,
        repairPassUsed: !!debug.stages.repair,
      };
      record.meta = { ...(record.meta || {}), extract: extractMeta };
      record.markModified?.("meta");

      await record.save();

      // ✅ 8) AUTO-RENDER PDF (non-blocking)
      debug.stage = "RENDER_PDF";
      const t4 = Date.now();

      try {
        const renderedS3 = await generateAndStoreRenderedPdf({
          record,
          customerId,
          actorUserId: createdBy,
          renderedTemplateVersion: "v1",
        });

        debug.stages.render = {
          ms: Date.now() - t4,
          ok: true,
          renderedKey: renderedS3?.key || null,
        };
      } catch (renderErr: any) {
        const msg = renderErr?.message || "Render failed";

        debug.stages.render = {
          ms: Date.now() - t4,
          ok: false,
          error: msg,
        };

        // Keep extraction SUCCESS; store render failure for troubleshooting
        await saveErrorDetailsIfSupported(record, {
          correlationId,
          stage: "RENDER_PDF_FAILED",
          message: msg,
          debugStages: debug.stages,
        });
        await record.save();
      }

      // Render time (successful or not) and the whole request, upload included.
      extractMeta.renderMs = debug.stages.render.ms;
      extractMeta.totalMs = Date.now() - tStart;
      record.meta = { ...(record.meta || {}), extract: extractMeta };
      record.markModified?.("meta");
      // Bookkeeping only: a failed write here must not turn a good extraction
      // into FAILED (the catch below would), so it is logged and dropped.
      try {
        await record.save();
      } catch (metaErr: any) {
        logger.warn("[vouchers] could not save extraction timings", { correlationId, message: metaErr?.message });
      }

      return res.json({
        id: record._id,
        status: record.status,
        docType: record.docType,
        s3: record.s3,
        renderedS3: record.renderedS3 || null,
        renderedAt: record.renderedAt || null,
        renderedTemplateVersion: record.renderedTemplateVersion || "v1",
        renderedRevision: record.renderedRevision || 0,
        extractedJson: record.extractedJson,
        createdAt: record.createdAt,
        correlationId,
        warnings: record.renderedS3 ? [] : ["render_failed_or_skipped"],
      });
    } catch (err: any) {
      record.status = "FAILED";
      record.error = err?.message || "Extraction failed";

      const errDetails = {
        correlationId,
        stage: debug.stage || "UNKNOWN",
        message: record.error,
        details: err?.details || null,
        stack: env.NODE_ENV === "production" ? undefined : truncate(err?.stack, 1600),
        debugStages: debug.stages,
      };

      await saveErrorDetailsIfSupported(record, errDetails);
      await record.save();

      return res.status(422).json({
        id: record._id,
        status: record.status,
        docType: record.docType,
        s3: record.s3,
        error: record.error,
        correlationId,
        debug: {
          stage: errDetails.stage,
          blockingMissing: errDetails.details?.blockingMissing || null,
          warnings: errDetails.details?.warnings || null,
          parsedTopKeys: debug?.stages?.gemini?.parsedTopKeys || null,
          normalizedTopKeys:
            debug?.stages?.normalize_repaired?.normalizedTopKeys ||
            debug?.stages?.normalize?.normalizedTopKeys ||
            null,
        },
      });
    }
  } catch (e: any) {
    return res.status(400).json({
      message: e?.message || "Bad request",
      correlationId,
    });
  }
});

/**
 * POST /api/vouchers/:id/render
 * Force regenerate PDF from extractedJson. Shared queue — the grant plus the
 * workspace match is the whole check; authorship confers nothing.
 */
/**
 * Re-render one record (the body of POST /:id/render, shared with the
 * display-price routes). 422 when the record can't be rendered — nothing is
 * saved; on success the record (with whatever the caller changed on it) is
 * saved by generateAndStoreRenderedPdf. On a render failure, beforeErrorSave
 * runs first so the caller can undo its own change before the error is saved.
 */
async function renderRecord(
  req: any,
  row: any,
  opts: { beforeErrorSave?: () => void } = {},
): Promise<{ status: number; body: any }> {
  if (!row.extractedJson) {
    return { status: 422, body: { message: "Cannot render: extractedJson missing" } };
  }

  const validation = validateForRender(row.extractedJson, assertVoucherType(row.docType));
  if (!validation.ok) {
    return { status: 422, body: { message: "Cannot render: missing required fields", validation } };
  }

  const customerId = String(row.customerId || getCustomerId(req));
  const actorUserId = getRequesterId(req);

  try {
    const renderedS3 = await generateAndStoreRenderedPdf({
      record: row,
      customerId,
      actorUserId,
      renderedTemplateVersion: row?.renderedTemplateVersion || "v1",
    });

    return {
      status: 200,
      body: {
        id: row._id,
        renderedS3,
        renderedAt: row.renderedAt || null,
        renderedTemplateVersion: row.renderedTemplateVersion || "v1",
        renderedRevision: row.renderedRevision || 0,
      },
    };
  } catch (e: any) {
    opts.beforeErrorSave?.();
    await saveErrorDetailsIfSupported(row, {
      stage: "RENDER_PDF_FAILED_MANUAL",
      message: e?.message || "Render failed",
    });
    await row.save();
    return { status: 500, body: { message: e?.message || "Render failed" } };
  }
}

router.post("/:id/render", canWriteVouchers, async (req: any, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid id" });

  const row: any = await findVoucherInScope(req, id);
  if (!row) return res.status(404).json({ message: "Not found" });

  const r = await renderRecord(req, row);
  return res.status(r.status).json(r.body);
});

/**
 * What GET /:id returns for one record, also returned by the display-price
 * routes so the page can swap the record in place.
 */
function voucherDetailBody(row: any, opts: { withCost?: boolean } = { withCost: true }) {
  return {
    ...row,
    displayPrice: opts.withCost === false ? withoutCost(row.displayPrice) : row.displayPrice ?? null,
    displayDates: voucherDisplayDates(row),
    statedNonRefundable: statedNonRefundable(row),
  };
}

/**
 * Set or clear a hotel or flight record's display price, then re-render. The price is
 * kept only when the re-render succeeds, so the stored price and the PDF
 * never disagree: a 422 (record can't render) or a failed render leaves the
 * old price, and the old PDF, in place.
 */
async function changeDisplayPrice(req: any, res: any, next: Record<string, unknown> | null) {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid id" });

  const row: any = await findVoucherInScope(req, id);
  if (!row) return res.status(404).json({ message: "Not found" });
  if (row.docType !== "hotel" && row.docType !== "flight") {
    return res.status(400).json({ message: "A display price can only be set on a hotel voucher or a flight ticket." });
  }

  const previous = row.displayPrice ? row.displayPrice.toObject?.() ?? { ...row.displayPrice } : null;
  row.displayPrice = next ?? undefined;

  const r = await renderRecord(req, row, {
    beforeErrorSave: () => {
      row.displayPrice = previous ?? undefined;
    },
  });
  if (r.status !== 200) {
    // The page shows the message as-is (its API client drops other fields), so
    // the missing fields go into the sentence itself.
    const missing: string[] = r.body?.validation?.blockingMissing ?? [];
    const reason = `${r.body?.message || "Render failed"}${missing.length ? ` (${missing.join(", ")})` : ""}`;
    return res.status(r.status).json({
      ...r.body,
      message: `${next ? "Price not saved" : "Price not removed"}: ${reason}`,
      reason,
    });
  }

  const fresh: any = await findVoucherInScope(req, id).lean();
  return res.json(voucherDetailBody(fresh));
}

/**
 * The stored price for a PUT body, or the field errors. Two bodies:
 *   - GST price (INR): { kind: "GST", actualPrice, quotedPrice, gstMode,
 *     gstRate, showGstAmount? } — the figures are worked out HERE with the
 *     shared computeVoucherGst; any total, gst or computed the client sends is
 *     ignored (validateGstPrice keeps only the inputs);
 *   - single amount (non-INR): { amount, currency, inclusiveOfTaxes }. An INR
 *     single amount is refused — INR prices are GST prices now. Older INR
 *     single-amount records keep printing as they are.
 */
function displayPriceFromBody(body: any): { value: Record<string, unknown> } | { errors: Record<string, string> } {
  if (body?.kind === "GST") {
    const check = validateGstPrice(body);
    if ("errors" in check) return { errors: check.errors };
    const v = check.value;
    return {
      value: {
        kind: "GST",
        currency: "INR",
        ...v,
        computed: computeVoucherGst({ actual: v.actualPrice, quoted: v.quotedPrice, mode: v.gstMode, rate: v.gstRate }),
      },
    };
  }
  const check = validateDisplayPrice(body);
  if ("errors" in check) return { errors: check.errors };
  if (check.value.currency === "INR") {
    return {
      errors: { currency: "INR prices are GST prices: send kind \"GST\" with the actual and quoted price." },
    };
  }
  return { value: { ...check.value } };
}

/**
 * PUT /api/vouchers/:id/display-price — a GST price (INR) or a single amount
 * (other currencies); see displayPriceFromBody. Hotel and flight records (on a
 * flight, the fare of the whole booking). Typed in
 * by ops; never prefilled from the source.
 */
router.put("/:id/display-price", canWriteVouchers, async (req: any, res) => {
  const check = displayPriceFromBody(req.body);
  if ("errors" in check) {
    return res.status(400).json({ message: "Check the price", errors: check.errors });
  }
  const actor = getRequesterId(req);
  return changeDisplayPrice(req, res, {
    ...check.value,
    setBy: mongoose.isValidObjectId(actor) ? new mongoose.Types.ObjectId(actor) : undefined,
    setAt: new Date(),
  });
});

/** DELETE /api/vouchers/:id/display-price — clear it and re-render. */
router.delete("/:id/display-price", canWriteVouchers, async (req: any, res) => changeDisplayPrice(req, res, null));

/**
 * Who uploaded each row and for which company, as names (never ids): one user
 * lookup and one workspace lookup for the whole page.
 */
async function listNames(rows: any[]) {
  const names = await userNames(rows.map((r) => r.createdBy));
  const wsIds = [...new Set(rows.map((r) => String(r.workspaceId || "")).filter((id) => mongoose.isValidObjectId(id)))];
  const workspaces = wsIds.length
    ? ((await CustomerWorkspace.find({ _id: { $in: wsIds } }).select("name companyName").lean()) as any[])
    : [];
  const wsName = new Map(workspaces.map((w) => [String(w._id), String(w.companyName || w.name || "").trim()]));
  return { names, wsName };
}

const QUEUE_PAGE_DEFAULT = 50;
const QUEUE_PAGE_MAX = 100;

/**
 * GET /api/vouchers/queue — the list the voucher page reads.
 *
 * Query: page (1-based), limit (≤100), status, type, review
 * (needs_review | not_rendered), q (search over the card summary fields).
 * Rows carry only what a list card shows — no extractedJson, rawModelResponse
 * or errorDetails; the detail pane reads GET /:id. This is the only list: the
 * old GET / (newest 200 full documents) is gone.
 *
 * The workspace filter is explicit (voucherScope): these queries don't set the
 * _workspaceId option, so the workspaceScope plugin won't inject one.
 */
router.get("/queue", canReadVouchers, async (req: any, res) => {
  const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
  const limit = Math.min(QUEUE_PAGE_MAX, Math.max(1, Math.floor(Number(req.query.limit) || QUEUE_PAGE_DEFAULT)));
  const filter = queueFilter(voucherScope(req), {
    status: String(req.query.status || ""),
    type: String(req.query.type || ""),
    review: String(req.query.review || ""),
    q: String(req.query.q || ""),
  });

  const [rows, total] = await Promise.all([
    VoucherExtraction.find(filter)
      .select(LIST_PROJECTION)
      .sort({ createdAt: -1, _id: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean() as Promise<any[]>,
    VoucherExtraction.countDocuments(filter),
  ]);

  // Per-card review reasons come from the same filters as the Needs-review
  // count and list filter — one query per reason, over this page's ids only.
  const ids = rows.map((r) => r._id);
  const reasonIds = await Promise.all(
    (Object.keys(NEEDS_REVIEW_REASONS) as ReviewReason[]).map(async (reason) => {
      const hit = ids.length
        ? await VoucherExtraction.distinct("_id", { _id: { $in: ids }, ...NEEDS_REVIEW_REASONS[reason] })
        : [];
      return [reason, new Set(hit.map(String))] as const;
    }),
  );

  const { names, wsName } = await listNames(rows);

  return res.json({
    page,
    limit,
    total,
    items: rows.map((r) => {
      const reviewReasons = reasonIds.filter(([, set]) => set.has(String(r._id))).map(([reason]) => reason);
      return {
        _id: r._id,
        status: r.status,
        docType: r.docType,
        error: typeof r.error === "string" ? r.error.slice(0, 300) : null,
        file: { originalName: r.file?.originalName || "", size: r.file?.size ?? null, mime: r.file?.mime || "" },
        createdAt: r.createdAt,
        createdByName: nameOrUnknown(names.get(String(r.createdBy || ""))),
        customerName: wsName.get(String(r.workspaceId || "")) || "",
        rendered: !!r.renderedS3?.key,
        // Retention removed the PDF; the card says so instead of "No PDF".
        renderRemovedAt: !r.renderedS3?.key && r.renderDeletedAt ? r.renderDeletedAt : null,
        renderWarningCount: Array.isArray(r.meta?.renderWarnings) ? r.meta.renderWarnings.length : 0,
        // Whether a client price prints on the PDF — never the amount itself
        // (and never a GST price's actual price: the list projection has
        // only currency and kind).
        hasDisplayPrice: !!(r.displayPrice?.currency || r.displayPrice?.kind),
        needsReview: reviewReasons.length > 0,
        reviewReasons,
        summary: listSummary(r),
      };
    }),
  });
});

/**
 * GET /api/vouchers/counts — the page's four stat cards and the filter chips.
 * Same scope as the list; Needs review is the same filter the list applies.
 */
router.get("/counts", canReadVouchers, async (req: any, res) => {
  const scope = voucherScope(req);
  // F-05, on page load: the page reads /counts on load and on every poll.
  // Records stuck in PROCESSING for 15+ minutes are failed ("Timed out")
  // first, so the Processing count — which drives the page's polling — only
  // counts extractions that can still finish. Same sweep as the daily job.
  await VoucherExtraction.updateMany({ $and: [scope, stuckProcessingFilter()] }, timedOutUpdate());
  const now = Date.now();
  const since7 = new Date(now - 7 * 24 * 60 * 60 * 1000);
  const since30 = new Date(now - 30 * 24 * 60 * 60 * 1000);
  const count = (f: Record<string, unknown>) => VoucherExtraction.countDocuments({ $and: [scope, f] });

  const [
    total, extracted, failed, processing, needsReview, notRendered, hotel, flight,
    last7, last7Hotel, last7Flight, last30,
  ] = await Promise.all([
    count({}),
    count({ status: "SUCCESS" }),
    count({ status: "FAILED" }),
    count({ status: "PROCESSING" }),
    count(needsReviewFilter()),
    count(notRenderedFilter()),
    count({ docType: "hotel" }),
    count({ docType: "flight" }),
    count({ createdAt: { $gte: since7 } }),
    count({ createdAt: { $gte: since7 }, docType: "hotel" }),
    count({ createdAt: { $gte: since7 }, docType: "flight" }),
    count({ createdAt: { $gte: since30 } }),
  ]);

  return res.json({
    total, extracted, failed, processing, needsReview, notRendered, hotel, flight,
    last7: { total: last7, hotel: last7Hotel, flight: last7Flight },
    last30: { total: last30 },
  });
});

/**
 * Our cost and what we make on it — displayPrice.actualPrice and
 * computed.margin / computed.serviceFee — are for adminVouchers WRITE holders
 * (and a real SUPERADMIN) only. A READ-only caller gets the price as it
 * prints: inputs that are on the voucher plus computed.roomCharges/gst/total.
 */
function withoutCost(displayPrice: any) {
  if (!displayPrice) return null;
  const { actualPrice: _a, computed, ...rest } = displayPrice;
  if (!computed) return rest;
  const { margin: _m, serviceFee: _s, ...printed } = computed;
  return { ...rest, computed: printed };
}

/** Same rule as canWriteVouchers: canReadVouchers has stamped the caller's access level. */
function canSeeVoucherCost(req: any): boolean {
  if (isSuperAdmin(req)) return true;
  return typeof req.permissionAccess === "string" && hasAccess(req.permissionAccess, "WRITE");
}

/**
 * GET /api/vouchers/:id
 */
router.get("/:id", canReadVouchers, async (req: any, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid id" });

  const row: any = await findVoucherInScope(req, id).lean();
  if (!row) return res.status(404).json({ message: "Not found" });

  // The dates — and the hotel's cancellation lines — as the PDF resolves
  // them, plus the refundability the PDF uses (three-state; older records
  // stored a collapsed boolean), for the page's Summary. Read-only.
  return res.json(voucherDetailBody(row, { withCost: canSeeVoucherCost(req) }));
});

/**
 * GET /api/vouchers/:id/open
 * Signed URL for UPLOADED ORIGINAL voucher file.
 */
router.get("/:id/open", canReadVouchers, async (req: any, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid id" });

    const row: any = await findVoucherInScope(req, id).lean();
    if (!row) return res.status(404).json({ message: "Not found" });

    if (row.sourceDeletedAt) {
      return res.status(410).json({
        message: `Removed on ${fmtRetentionDate(row.sourceDeletedAt)} (retention policy)`,
        sourceDeletedAt: row.sourceDeletedAt,
      });
    }

    const bucket = String(row?.s3?.bucket || env.S3_BUCKET);
    const key = String(row?.s3?.key || "");
    if (!key) return res.status(400).json({ message: "Missing S3 key" });

    const signedUrl = await presignGetObject({
      bucket,
      key,
      filename: row?.file?.originalName || "voucher.pdf",
      expiresInSeconds: env.PRESIGN_TTL,
    });

    return res.json({ url: signedUrl, expiresIn: env.PRESIGN_TTL });
  } catch (e: any) {
    return res.status(400).json({ message: e?.message || "Bad request" });
  }
});

/**
 * ✅ GET /api/vouchers/:id/open-rendered
 * Signed URL for REGENERATED PDF stored in record.renderedS3
 */
router.get("/:id/open-rendered", canReadVouchers, async (req: any, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid id" });

    const row: any = await findVoucherInScope(req, id).lean();
    if (!row) return res.status(404).json({ message: "Not found" });

    const bucket = String(row?.renderedS3?.bucket || "");
    const key = String(row?.renderedS3?.key || "");

    if (!bucket || !key) {
      if (row.renderDeletedAt) {
        return res.status(410).json({
          message: `Removed on ${fmtRetentionDate(row.renderDeletedAt)} (retention policy). Regenerate it from the saved data.`,
          renderDeletedAt: row.renderDeletedAt,
        });
      }
      return res.status(404).json({
        message: "Rendered PDF not available yet. Call POST /api/vouchers/:id/render",
      });
    }

    const filename =
      row?.docType === "flight"
        ? `flight_voucher_${String(row._id)}.pdf`
        : `hotel_voucher_${String(row._id)}.pdf`;

    const signedUrl = await presignGetObject({
      bucket,
      key,
      filename,
      expiresInSeconds: env.PRESIGN_TTL,
    });

    return res.json({ url: signedUrl, expiresIn: env.PRESIGN_TTL });
  } catch (e: any) {
    return res.status(400).json({ message: e?.message || "Bad request" });
  }
});

/**
 * PATCH /api/vouchers/:id — correct a record.
 * body: { extractedJson?, docType?, status?, error? }
 */
router.patch("/:id", canWriteVouchers, async (req: any, res) => {
  const { id } = req.params;
  if (!mongoose.isValidObjectId(id)) return res.status(400).json({ message: "Invalid id" });

  const row: any = await findVoucherInScope(req, id);
  if (!row) return res.status(404).json({ message: "Not found" });

  const { extractedJson, docType, status, error } = req.body || {};

  if (docType) row.docType = assertVoucherType(docType);

  if (isAllowedStatus(status)) row.status = status;
  if (typeof error === "string") row.error = error;
  if (error === null) row.error = undefined;

  if (extractedJson) {
    row.extractedJson = extractedJson;
    row.correctedBy = new mongoose.Types.ObjectId(req.user?._id || req.user?.id);
    row.correctedAt = new Date();

    // ✅ Invalidate rendered PDF when corrected (forces re-render)
    supersedeRender(row);
    row.renderedS3 = undefined;
    row.renderedAt = undefined;
    row.renderedBy = undefined;
  }

  await row.save();
  return res.json(row);
});

export default router;