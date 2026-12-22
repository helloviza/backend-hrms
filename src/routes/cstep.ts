// apps/backend/src/routes/cstep.ts
//
// CSTEP Travel & Claim Portal — Phase 3 (pre-trip travel request form) +
// Phase 4 (withdraw/edit/resubmit, approval, TIN issuance, audit log) +
// Phase 5 (self-filing, per-traveller Tour Approver routing, CSTEP Admin
// role).
// Mounted at /api/cstep behind:
//   requireAuth → requireWorkspace → requireFeature("cstepEnabled")
//
// Scoping (NON-NEGOTIABLE): every query stamps workspaceId via
// req.workspaceObjectId — never trusted from the request body.
//
// Access model (Phase 5): two DISTINCT concepts, not one blanket "approver"
// role any more —
//   - CSTEP Admin: a ROLE (SUPERADMIN/ADMIN/HR — see utils/cstepAccess.ts's
//     isCstepAdmin), oversight of everything: sees/acts on every request,
//     can file on behalf of any traveller. NOT a per-person capability grant
//     (unlike the Expense module's per-employee toggles).
//   - Tour Approver: a per-traveller ASSIGNMENT (TravellerProfile.
//     tourApproverId, set by an Admin via workspace.travellers.ts), separate
//     from any Expense reporting-manager. Can only act on requests belonging
//     to travellers who have them set as tourApproverId — see
//     callerCanActOnTraveller below.
//
// Audit trail: CstepApproval (decision/lifecycle events) and CstepAmendment
// (field-level edits) are BOTH append-only — every write here is an insert,
// never an update or delete of an existing entry.
//
// Out of scope for this phase: signature capture and PDF generation will
// follow the existing utils/travelFormPdf.ts pattern in a later phase — do
// not implement them here.

import crypto from "crypto";
import { Router } from "express";
import multer from "multer";
import mongoose from "mongoose";
import {
  CstepTravelRequest,
  CstepApproval,
  CstepAmendment,
  CstepClaim,
  CstepArrangement,
  CstepReportLeg,
  CstepAttachment,
  CstepSettlement,
  CstepSettlementLine,
  CstepPerDiemPolicy,
  CstepVendor,
  CstepVendorType,
  CstepSequenceChange,
  CstepChangeRequest,
  CstepCreditNote,
} from "../models/cstep/index.js";
import {
  CSTEP_CHANGE_KINDS,
  CSTEP_CHANGE_STATUSES,
  type CstepChangeKind,
} from "../models/cstep/CstepChangeRequest.js";
import {
  CSTEP_EVENT_NATURES,
  CSTEP_FORM_TYPES,
  CSTEP_LOCAL_TRAVEL_MODES,
  isClaimFormType,
  type CstepFormType,
} from "../models/cstep/CstepTravelRequest.js";
import {
  CSTEP_SERVICE_TYPES,
  CSTEP_VENDOR_PAYABLE_STATUSES,
  arrangementAmountGap,
  type CstepServiceType,
  type CstepRateSource,
  type CstepArrangerRole,
} from "../models/cstep/CstepArrangement.js";
import type { CstepReportDirection, CstepReportPaidBy } from "../models/cstep/CstepReportLeg.js";
import { SERVICE_LABEL } from "./cstep.vendorPayables.js";
import type { CstepDocumentType } from "../models/cstep/CstepAttachment.js";
import type {
  CstepSettlementLineClassification,
  CstepSettlementLineSource,
} from "../models/cstep/CstepSettlementLine.js";
import CstepProject from "../models/cstep/CstepProject.js";
import CstepEvent from "../models/cstep/CstepEvent.js";
import TravellerProfile from "../models/TravellerProfile.js";
import User from "../models/User.js";
import CstepTravelDeskGrant from "../models/cstep/CstepTravelDeskGrant.js";
import { activeUserFilter } from "../utils/userActiveStatus.js";
import { todayIST } from "../utils/dateIST.js";
import {
  buildDeskDashboard,
  DESK_DASHBOARD_STATUSES,
  DESK_NEAR_DAYS,
  type DeskServiceCounts,
} from "../utils/cstepDeskDashboard.js";
import Counter from "../models/Counter.js";
import {
  ownerId,
  isCstepAdmin,
  holdsTravelDeskGrant,
  resolveOwnTravellerProfile,
  ONLY_ASSIGNED_FINANCE,
  NO_FINANCE_ASSIGNED,
} from "../utils/cstepAccess.js";
import {
  uploadCstepTourProposalPdf,
  type CstepApprovalTrailEntry,
  type CstepSettlementPdfData,
} from "../utils/cstepTourProposalPdf.js";
import { uploadCstepEventRequestPdf } from "../utils/cstepEventRequestPdf.js";
import {
  claimDeclarationHash,
  claimDeclarationItems,
  uploadCstepClaimDeclarationPdf,
  uploadCstepExpenseClaimPdf,
  uploadCstepLocalTravelClaimPdf,
  type CstepClaimDeclarationEntry,
  type CstepClaimSettlementPdfData,
} from "../utils/cstepClaimPdf.js";
import {
  uploadCstepPacketPdf,
  type CstepPacketCancelledBooking,
  type CstepPacketDeskExpense,
  type CstepPacketReportLeg,
} from "../utils/cstepPacketPdf.js";
import { presignGetObject } from "../utils/s3Presign.js";
import { uploadBufferToS3 } from "../utils/s3Upload.js";
import { getLiveRate } from "../utils/exchangeRate.js";
import { searchCstepCities } from "../services/cstepCitySearch.js";
import {
  nextCstepSerial,
  seedCstepSerial,
  peekCstepSerial,
  cstepMMYY,
  cstepFyStartYear,
  formatCstepTin,
  formatCstepClaimReference,
  CSTEP_SERIES,
  isFySeries,
  type CstepSeries,
} from "../utils/cstepSequence.js";
import {
  buildTravelRegisterWorkbook,
  istDate,
  eventLabel,
  resolveRegisterPeriod,
  type RegisterTrip,
} from "../utils/cstepTravelRegister.js";
import { env } from "../config/env.js";
import { notifyCstep } from "../services/cstepNotifications.js";
// The search itself (services/cstepFlightSearch.ts) loads the SBT supplier
// modules and models, so it is imported lazily in the search route only.
import {
  cleanSentOption,
  compareBooking,
  comparisonLine,
  pickLine,
  normFlightNo,
  flightSearchDefaults,
  publicRequest,
  fareOptionLabels,
  fareTermsLine,
  unsealRef,
  verifiedRef,
  FARE_RULES_WORDING,
  HOTEL_RULES_WORDING,
  MANUAL_HOTEL_RULES_WORDING,
} from "../services/cstepFlightOptions.js";
// Item 6 (2026-12-22) — the personal fare-deviation box on FLIGHT lines.
import {
  actualFareOf,
  approvedBenchmarkFor,
  approvedBenchmarks,
  deviationAuditLine,
  excessOf,
  fareDeviationSummary,
  legLabel,
  inr as inrDev,
  MAX_BENCHMARK_FARE_INR,
  NATURE_LABEL,
  refreshDeviation,
  treatmentLine,
} from "../services/cstepFareDeviation.js";
// Hotel options (2026-12-21) — the hotel half of the same loop. The search
// (services/cstepHotelSearch.ts) and its policy reads load SBT modules, so
// they are imported lazily, like the flight search.
import {
  cleanSentHotelOption,
  compareHotelBooking,
  hotelComparisonLine,
  hotelPickLine,
  hotelSearchDefaults,
  hotelTermsLine,
  nightsBetween,
  normHotelName,
  unsealHotelRef,
  verifiedHotelRef,
  HOTEL_MAX_NIGHTS,
  HOTEL_RATES_MAX,
  HOTEL_RATES_MIN,
  HOTEL_STAYS_MAX,
} from "../services/cstepHotelOptions.js";
import { photoTokenFor } from "../services/cstepHotelPhotos.js";
import {
  adminPrompted,
  CSTEP_HARD_COPY_STATUSES,
  financePrompted,
  HARD_COPY_ADMIN_ANSWERS,
  HARD_COPY_FINANCE_ANSWERS,
  HARD_COPY_TRAVELLER_ANSWERS,
  hardCopyStatusOf,
  parseHardCopyAnswer,
  planAdmin,
  planFinance,
  planTraveller,
  recordHardCopy,
  tracksHardCopy,
  travellerPrompted,
  type CstepHardCopyStatus,
  type HardCopyFinanceAnswer,
} from "../utils/cstepHardCopy.js";
import { sendSheet } from "../utils/sheetImport.js";
import {
  CSTEP_EXPENSE_CATEGORIES,
  CSTEP_EXPENSE_CATEGORY_LABEL,
  categoryOfClaimTravelMode,
  categoryOfExpenseLine,
  categoryOfServiceType,
  isExpenseLineHead,
  type CstepExpenseCategory,
} from "../models/cstep/expenseCategories.js";
import { buildEventSpendRows, UNCATEGORISED, type EventSpendCase, type EventSpendRow } from "../utils/cstepEventSpend.js";
import { personName } from "../services/actorNames.js";

const router = Router();

// Step 4 — Travel Report leg attachment uploads (receipts/boarding passes).
// Same memoryStorage-then-S3 pattern as manualBookings.ts's attachmentUpload
// — reused verbatim, not reinvented.
const REPORT_ATTACHMENT_ALLOWED_MIME = ["application/pdf", "image/png", "image/jpeg", "image/webp"];
// Keep in step with CSTEP_UPLOAD_MAX_MB in apps/frontend/src/lib/cstepApi.ts.
const REPORT_ATTACHMENT_MAX_MB = 20;
const reportAttachmentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: REPORT_ATTACHMENT_MAX_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (REPORT_ATTACHMENT_ALLOWED_MIME.includes(file.mimetype)) return cb(null, true);
    cb(new Error("Only PDF, PNG, JPEG, or WEBP files are allowed."));
  },
});

// Wrap multer so file errors return clean JSON (mirrors expenses.ts's
// receiptUploadMw) — unwrapped, an oversized file reached the global error
// handler as a bare 500 "File too large".
function reportAttachmentMw(req: any, res: any, next: any) {
  reportAttachmentUpload.single("file")(req, res, (err: any) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: `File too large. Maximum size is ${REPORT_ATTACHMENT_MAX_MB} MB.` });
    }
    return res.status(400).json({ error: err?.message || "Upload failed" });
  });
}

// Best-effort mapping from a report leg's travelMode to CstepAttachment's
// required documentType — Step 4 has no separate document-type picker in
// the UI (the task only asks for a plain upload button), so this infers a
// reasonable value from the leg it's attached to.
const REPORT_DOCUMENT_TYPE_BY_MODE: Record<CstepServiceType, CstepDocumentType> = {
  FLIGHT: "ETICKET",
  HOTEL: "HOTEL_FOLIO",
  CAB: "CAB_RECEIPT",
  TRAIN: "ETICKET",
  BUS: "ETICKET",
  VISA: "OTHER",
  FOREX: "FOREX_RECEIPT",
  STATIONERY: "TAX_INVOICE",
  OTHER: "OTHER",
};

/** P1 — a booked (linked) report leg: seeded from, or added back to, one of
 * the Travel Desk's arrangement lines (CstepReportLeg.arrangementId). The
 * Desk's booking document on that line covers it. A leg without the link —
 * one the traveller added, or one seeded before P1 — keeps the old rule. */
function isLinkedBookedLeg(leg: any): boolean {
  return !!leg?.arrangementId;
}

/** P1 — the travel proof a linked leg takes from the traveller: a FLIGHT's
 * boarding pass (required, or ticked not available), a TRAIN / BUS ticket
 * (optional). Any other booked service needs nothing from them. */
const TRAVEL_PROOF_FIELD_BY_MODE: Partial<Record<CstepServiceType, "boardingPassAttachmentIds" | "travelProofAttachmentIds">> = {
  FLIGHT: "boardingPassAttachmentIds",
  TRAIN: "travelProofAttachmentIds",
  BUS: "travelProofAttachmentIds",
};

/** What a report leg still needs before report/submit, or null when it is
 * covered. A linked leg never needs a bill (the Desk's document covers it,
 * and a Desk that hasn't attached one never blocks the traveller). Its
 * boarding pass is optional (2026-12-20): a missing one never blocks submit
 * — the paper copies stay covered by the hard-copy tracking — so the old
 * "Boarding pass not available" tick is gone. An unlinked leg needs a
 * document or the "No bill available" tick, as before. */
function reportLegDocumentGap(leg: any): "DOCUMENT" | null {
  if (isLinkedBookedLeg(leg)) return null;
  return leg.attachmentId || leg.noBill === true ? null : "DOCUMENT";
}

type PresignedAttachment = { _id: any; originalName?: string; mime?: string; documentType?: string; url: string };

/** Presigned view links for a set of CstepAttachment ids, keyed by id. */
async function presignAttachmentsById(workspaceId: any, ids: any[]): Promise<Map<string, PresignedAttachment>> {
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  const out = new Map<string, PresignedAttachment>();
  if (unique.length === 0) return out;
  const atts: any[] = await CstepAttachment.find({ workspaceId, _id: { $in: unique } }).lean();
  for (const a of atts) {
    out.set(String(a._id), {
      _id: a._id,
      originalName: a.originalName,
      mime: a.mime,
      documentType: a.documentType,
      url: await presignGetObject({ bucket: env.S3_BUCKET, key: a.s3Key, filename: a.originalName, view: true, contentType: a.mime }),
    });
  }
  return out;
}

/** The presigned entries for ids, in their order, skipping any not found. */
function pickPresigned(byId: Map<string, PresignedAttachment>, ids: any[] | undefined): PresignedAttachment[] {
  return (ids || []).map((id) => byId.get(String(id))).filter((a): a is PresignedAttachment => !!a);
}

const TIME_BANDS = ["BEFORE_6AM", "6AM_12PM", "12PM_6PM", "AFTER_6PM"];
const MODES = ["AIR", "RAIL", "ROAD", "OTHER"];
const EDITABLE_STATUSES = new Set(["DRAFT", "RETURNED"]);
// Step 1 Polish (Part B) cancelled DRAFT/SUBMITTED/RETURNED. Exit paths
// extend it to an approved trip up to and including REPORT_PENDING (APPROVED/
// ARRANGING/ARRANGED/REPORT_PENDING) — a reason is mandatory there.
// REPORT_PENDING is included because report/start auto-fires just by opening
// the report page, so it doesn't mean the report was filed. Never once the
// report is submitted or money has moved (REPORT_SUBMITTED onwards).
const CANCELLABLE_STATUSES = new Set(["DRAFT", "SUBMITTED", "RETURNED", "APPROVED", "OPTIONS_SENT", "ARRANGING", "ARRANGED", "REPORT_PENDING"]);
const POST_APPROVAL_CANCELLABLE = new Set(["APPROVED", "OPTIONS_SENT", "ARRANGING", "ARRANGED", "REPORT_PENDING"]);
const FORM_TYPES = new Set<string>(CSTEP_FORM_TYPES);

/** Resolves the formType for a create payload. An OMITTED formType still
 * defaults to TOUR_PROPOSAL (existing clients keep behaving exactly as before
 * Event Request existed), but a value that is present and not a known form
 * type resolves to null — the caller refuses it — instead of silently
 * becoming a Tour Proposal (claims addition: a claim sent to a backend that
 * didn't know its type used to be saved/validated as a Tour). Immutable
 * after creation: pickFields() deliberately does NOT include formType, so a
 * PATCH body can never change it. */
function resolveFormType(body: any): CstepFormType | null {
  const raw = body?.formType;
  if (raw === undefined || raw === null || raw === "") return "TOUR_PROPOSAL";
  return FORM_TYPES.has(raw) ? (raw as CstepFormType) : null;
}

/** Statuses at which a claim's settlement is open to the CSTEP Admin. */
const CLAIM_SETTLEMENT_STATUSES = new Set(["APPROVED", "TRANSFERRED_TO_FINANCE", "SETTLED", "REIMBURSED"]);

/**
 * Per-request approval authority: a CSTEP Admin (any request), or the
 * specific User this traveller has assigned as their Tour Approver (only
 * that traveller's requests). Replaces Phase 4's blanket
 * requireCstepApprover (any workspace leader could act on anything).
 */
async function callerCanActOnTraveller(req: any, travelerProfileId: any): Promise<boolean> {
  if (isCstepAdmin(req)) return true;
  const traveller: any = await TravellerProfile.findOne({
    _id: travelerProfileId,
    workspaceId: req.workspaceObjectId,
  })
    .select("tourApproverId")
    .lean();
  if (!traveller?.tourApproverId) return false;
  return String(traveller.tourApproverId) === ownerId(req);
}

/**
 * The APPROVAL itself — start-review, approve, report/approve. Stricter than
 * callerCanActOnTraveller: when the traveller has a Tour Approver (Manager)
 * assigned, only that User may approve — a CSTEP Admin is refused, never
 * silently let through ahead of the Manager. Only when the traveller has NO
 * approver assigned (the "unassigned" case GET /approvals flags) does a CSTEP
 * Admin approve as the fallback. An Admin who IS the assigned approver
 * approves as that approver. Everything else at the approval stage (return,
 * reject, amend / reduce, report send-back) keeps callerCanActOnTraveller.
 */
const ONLY_ASSIGNED_MANAGER = "Only the assigned manager can approve this";
/** Returns the refusal message, or null when the caller may approve. */
async function callerApprovalRefusal(req: any, travelerProfileId: any): Promise<string | null> {
  const traveller: any = await TravellerProfile.findOne({
    _id: travelerProfileId,
    workspaceId: req.workspaceObjectId,
  })
    .select("tourApproverId")
    .lean();
  if (traveller?.tourApproverId) {
    return String(traveller.tourApproverId) === ownerId(req) ? null : ONLY_ASSIGNED_MANAGER;
  }
  return isCstepAdmin(req) ? null : "This traveller has no approver assigned — only a CSTEP Admin can approve it";
}

/**
 * #12 — the Travel Desk for this traveller: the holder of the workspace
 * Travel Desk grant (every traveller — CstepTravelDeskGrant), or the User
 * this traveller has assigned as their Official (TravellerProfile.
 * officialUserId — that traveller only). Being a CSTEP Admin is NOT enough;
 * an Admin is the Travel Desk only if granted or assigned.
 */
async function callerIsTravelDesk(req: any, travelerProfileId: any): Promise<boolean> {
  if (await holdsTravelDeskGrant(req)) return true;
  const traveller: any = await TravellerProfile.findOne({
    _id: travelerProfileId,
    workspaceId: req.workspaceObjectId,
  })
    .select("officialUserId")
    .lean();
  if (!traveller?.officialUserId) return false;
  return String(traveller.officialUserId) === ownerId(req);
}

/**
 * Step 3 — per-request ARRANGEMENT authority, the gate on every Travel Desk
 * action (arranging, vendor options, change requests, settlement): the
 * traveller's Travel Desk (callerIsTravelDesk), or — #12 — a CSTEP Admin who
 * is not, as an Admin OVERRIDE. The override is never refused (the Admin is
 * top authority) but it is stamped on the request (req.cstepAdminOverride)
 * so the route's audit entry carries adminOverride: true (adminOverrideMark)
 * and reads as an override, not a desk action.
 */
async function callerCanArrangeForTraveller(req: any, travelerProfileId: any): Promise<boolean> {
  if (await callerIsTravelDesk(req, travelerProfileId)) return true;
  if (!isCstepAdmin(req)) return false;
  req.cstepAdminOverride = true;
  return true;
}

/** Spread into a Travel Desk route's CstepApproval entry: { adminOverride:
 * true } when the gate passed only as an Admin override, else nothing. */
function adminOverrideMark(req: any): { adminOverride?: true } {
  return req.cstepAdminOverride ? { adminOverride: true } : {};
}

/**
 * Cleanup #4 — the role a Travel Desk action is taken in, for labelling the
 * line it adds: this traveller's assigned Official, else the workspace
 * Travel Desk (grant holder), else a CSTEP Admin override — the same order
 * callerCanArrangeForTraveller admits them in.
 */
async function arrangerRole(req: any, travelerProfileId: any): Promise<CstepArrangerRole> {
  const traveller: any = await TravellerProfile.findOne({ _id: travelerProfileId, workspaceId: req.workspaceObjectId })
    .select("officialUserId")
    .lean();
  if (traveller?.officialUserId && String(traveller.officialUserId) === ownerId(req)) return "OFFICIAL";
  if (await holdsTravelDeskGrant(req)) return "TRAVEL_DESK";
  return "ADMIN";
}

/** The same, read back for an ADDED line stamped before addedByRole existed:
 * its creator was this traveller's Official, or held a Travel Desk grant
 * active when the line was added, or else acted as an Admin. */
async function withAddedByRole(workspaceId: any, travelerProfileId: any, rows: any[]): Promise<any[]> {
  const unstamped = rows.filter((a) => a.source === "ADDED" && !a.addedByRole && a.createdBy);
  if (!unstamped.length) return rows;
  const traveller: any = await TravellerProfile.findOne({ _id: travelerProfileId, workspaceId }).select("officialUserId").lean();
  const grants: any[] = await CstepTravelDeskGrant.find({ workspaceId, userId: { $in: unstamped.map((a) => a.createdBy) } }).lean();
  const heldGrantAt = (uid: string, at: Date) =>
    grants.some((g) => String(g.userId) === uid && new Date(g.grantedAt) <= at && (!g.revokedAt || new Date(g.revokedAt) > at));
  return rows.map((a) => {
    if (a.source !== "ADDED" || a.addedByRole || !a.createdBy) return a;
    const uid = String(a.createdBy);
    const role: CstepArrangerRole =
      traveller?.officialUserId && String(traveller.officialUserId) === uid
        ? "OFFICIAL"
        : heldGrantAt(uid, new Date(a.createdAt))
          ? "TRAVEL_DESK"
          : "ADMIN";
    return { ...a, addedByRole: role };
  });
}

/**
 * Step 6 — per-request FINANCE authority: a CSTEP Admin (any request), or
 * the specific User this traveller has assigned as their Finance user
 * (TravellerProfile.financeUserId) — only that traveller's requests. Same
 * shape as the Approver/Official checks above; the third slot in the
 * Traveller → Approver → Official → Finance mapping.
 */
async function callerCanFinanceForTraveller(req: any, travelerProfileId: any): Promise<boolean> {
  if (isCstepAdmin(req)) return true;
  const traveller: any = await TravellerProfile.findOne({
    _id: travelerProfileId,
    workspaceId: req.workspaceObjectId,
  })
    .select("financeUserId")
    .lean();
  if (!traveller?.financeUserId) return false;
  return String(traveller.financeUserId) === ownerId(req);
}

/**
 * Recording a PAYMENT — every payment-recording action: the reimbursement
 * (POST /requests/:id/finance/settle, Tour / Event and claim alike), a
 * vendor line marked paid or unpaid (PATCH /arrangements/:lineId/payment)
 * and the vendor-payables import (cstep.vendorPayables.ts, per row). Only
 * the traveller's assigned Finance user (TravellerProfile.financeUserId) —
 * no CSTEP Admin, no Official, and no fallback: with no Finance user
 * assigned the payment is blocked for everyone until an Admin assigns one
 * (a mapping action, workspace.travellers.ts). An Admin who IS the assigned
 * Finance user records it as that user. Setting a missing amount
 * (missing-amount) is not a payment and stays Finance-or-Admin; so does
 * Finance's send-back (finance/return). Returns the refusal, or null.
 */
async function callerPaymentRefusal(req: any, travelerProfileId: any): Promise<string | null> {
  const traveller: any = await TravellerProfile.findOne({
    _id: travelerProfileId,
    workspaceId: req.workspaceObjectId,
  })
    .select("financeUserId")
    .lean();
  if (!traveller?.financeUserId) return NO_FINANCE_ASSIGNED;
  return String(traveller.financeUserId) === ownerId(req) ? null : ONLY_ASSIGNED_FINANCE;
}

/** Who has the vendor ledger past the arrange step (the "What was arranged"
 * section, its payment badges): the traveller's Official, their Finance
 * user, or a CSTEP Admin. Seeing it only — marking a line paid is the
 * assigned Finance user's alone (callerPaymentRefusal). */
async function callerHasVendorLedger(req: any, travelerProfileId: any): Promise<boolean> {
  return (
    (await callerCanArrangeForTraveller(req, travelerProfileId)) ||
    (await callerCanFinanceForTraveller(req, travelerProfileId))
  );
}

/**
 * The traveller's mapped Finance user ONLY — no CSTEP Admin pass. A claim's
 * reimbursement is Finance's act: the Admin's part ends at verify →
 * send-to-Finance (POST /claim/verify). An Admin who is also mapped as this
 * traveller's Finance user still qualifies, as that Finance user.
 */
async function callerIsTravellerFinanceUser(req: any, travelerProfileId: any): Promise<boolean> {
  const traveller: any = await TravellerProfile.findOne({
    _id: travelerProfileId,
    workspaceId: req.workspaceObjectId,
  })
    .select("financeUserId")
    .lean();
  if (!traveller?.financeUserId) return false;
  return String(traveller.financeUserId) === ownerId(req);
}

/**
 * READ authority over a traveller's case for anyone in its pipeline: a
 * CSTEP Admin, the workspace Travel Desk (#12), or the traveller's mapped
 * Approver, Official or Finance user. Used by the read-only routes (activity log, proposal PDF, packet,
 * travel report) — before Step 6 those admitted only owner/approver (+
 * official for report/packet), so a non-admin Finance user opening a case
 * from their own queue was refused the activity log.
 */
async function callerCanViewTraveller(req: any, travelerProfileId: any): Promise<boolean> {
  // #12 — the workspace Travel Desk works every traveller's case, so reads them too.
  if (isCstepAdmin(req) || (await holdsTravelDeskGrant(req))) return true;
  const traveller: any = await TravellerProfile.findOne({
    _id: travelerProfileId,
    workspaceId: req.workspaceObjectId,
  })
    .select("tourApproverId officialUserId financeUserId")
    .lean();
  if (!traveller) return false;
  const uid = ownerId(req);
  return [traveller.tourApproverId, traveller.officialUserId, traveller.financeUserId].some(
    (id) => id && String(id) === uid,
  );
}

/**
 * Claims addition — authority over a request's SETTLEMENT (view / edit
 * lines). A claim has no Official stage: its settlement is verified by a
 * CSTEP Admin, so for LOCAL_TRAVEL_CLAIM / EXPENSE_CLAIM only an Admin
 * qualifies. Every other form type keeps the Official/Admin rule
 * (callerCanArrangeForTraveller), unchanged.
 */
async function callerCanSettleRequest(req: any, doc: any): Promise<boolean> {
  if (isClaimFormType(doc.formType)) return isCstepAdmin(req);
  return callerCanArrangeForTraveller(req, doc.travelerProfileId);
}

/** Thrown from inside an approve transaction to carry a specific HTTP status
 * out to the route handler's catch block, without being mistaken for a
 * retryable duplicate-key collision. */
class CstepHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Reference numbers issued at approval — all from the CSTEP serial counter
 * (utils/cstepSequence.ts), one running series per workspace + financial
 * year (IST):
 *   TOUR_PROPOSAL      → TIN  "0001/1026"
 *   LOCAL_TRAVEL_CLAIM → LTC  "LTC0001/1026"
 *   EXPENSE_CLAIM      → EXP  "EXP0001/1026"
 *   EVENT_REQUEST      → EVR  "EVR0001/1026"
 * The serial and the MMYY are read from the same instant, so a number can
 * never pair one financial year's serial with another year's month. The
 * counter increment runs inside the approve transaction (an abort rolls it
 * back). References issued before this format stay as they were.
 */
const CLAIM_REFERENCE_SERIES: Record<string, "LTC" | "EXP" | "EVR"> = {
  LOCAL_TRAVEL_CLAIM: "LTC",
  EXPENSE_CLAIM: "EXP",
  EVENT_REQUEST: "EVR",
};

async function issueApprovalReference(
  workspaceId: any,
  formType: string,
  session: any,
): Promise<{ ref: string; key: string }> {
  const at = new Date();
  const claimSeries = CLAIM_REFERENCE_SERIES[formType];
  const series = claimSeries || "TIN";
  const { seq, key } = await nextCstepSerial(workspaceId, series, { at, session });
  const mmyy = cstepMMYY(at);
  return {
    ref: claimSeries ? formatCstepClaimReference(claimSeries, seq, mmyy) : formatCstepTin(seq, mmyy),
    key,
  };
}

/** Load one request, workspace-scoped. */
async function loadRequest(req: any, id: string) {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  return CstepTravelRequest.findOne({
    _id: new mongoose.Types.ObjectId(id),
    workspaceId: req.workspaceObjectId,
  });
}

/**
 * P2 — flags a request's travel packet for one rebuild on its next view
 * (GET /requests/:id/packet). For the packet's inputs that live outside the
 * request doc — report legs, travel proof, the Desk's booking documents, the
 * settlement; a save of the request doc itself flags it in the model's
 * pre-save hook. Leaves updatedAt alone.
 */
async function markPacketStale(workspaceId: any, requestId: any, session?: any) {
  await CstepTravelRequest.updateOne({ _id: requestId, workspaceId }, { $set: { packetStale: true } }, { timestamps: false, session });
}

/** Module C — the packet's "Expenses added by the Travel Desk": every
 * deskAdded settlement line, with its document(s) — a reimbursable line's
 * own attachment, a company-paid line's arrangement booking documents. */
async function packetDeskExpenses(workspaceId: any, requestId: any, settlementId: any): Promise<CstepPacketDeskExpense[]> {
  const lines: any[] = await CstepSettlementLine.find({ workspaceId, settlementId, deskAdded: true }).sort({ createdAt: 1, _id: 1 }).lean();
  if (!lines.length) return [];
  const arrangements: any[] = await CstepArrangement.find({
    workspaceId,
    requestId,
    _id: { $in: lines.filter((l) => l.source === "ARRANGEMENT").map((l) => l.sourceId) },
  })
    .select("attachmentIds vendorName")
    .lean();
  const arrangementById = new Map(arrangements.map((a) => [String(a._id), a]));
  const docIdsOf = (l: any) =>
    l.source === "ARRANGEMENT" ? arrangementById.get(String(l.sourceId))?.attachmentIds || [] : l.attachmentId ? [l.attachmentId] : [];
  const ids = lines.flatMap(docIdsOf);
  const attachments: any[] = ids.length ? await CstepAttachment.find({ workspaceId, _id: { $in: ids } }).lean() : [];
  const byId = new Map(attachments.map((a) => [String(a._id), a]));
  return lines.map((l) => ({
    categoryLabel: CSTEP_EXPENSE_CATEGORY_LABEL[l.category as CstepExpenseCategory] || l.mode,
    description: l.description || undefined,
    amountInr: Number(l.amountInr) || 0,
    companyPaid: l.classification === "OFFICIAL",
    vendorName: l.source === "ARRANGEMENT" ? arrangementById.get(String(l.sourceId))?.vendorName || undefined : undefined,
    documents: docIdsOf(l).map((id: any) => byId.get(String(id))).filter(Boolean),
  }));
}

/**
 * Cleanup #5 — a settlement change: the approval-form PDF (GET /pdf) prints
 * the settlement's figures as well as the packet, so both are flagged.
 */
async function markRenderedStale(workspaceId: any, requestId: any, session?: any) {
  await CstepTravelRequest.updateOne(
    { _id: requestId, workspaceId },
    { $set: { packetStale: true, pdfStale: true } },
    { timestamps: false, session },
  );
}

/**
 * Both PDFs print the traveller's name, gender and traveller id, which live
 * on TravellerProfile (edited from many places, none of which touch the
 * request). A short hash of them is stamped when a PDF renders; a
 * different one on the next view means the PDF is out of date.
 */
function travellerSignature(traveller: any): string {
  return crypto
    .createHash("sha1")
    .update(JSON.stringify([traveller?.firstName || "", traveller?.lastName || "", traveller?.gender || "", traveller?.travelerId || ""]))
    .digest("hex")
    .slice(0, 16);
}

function isValidDateStr(s: any): boolean {
  return typeof s === "string" && s.trim() !== "" && !Number.isNaN(new Date(s).getTime());
}

/**
 * Manual per-field validation for a Tour Proposal create/update payload —
 * UNCHANGED from before Event Request existed. Returns an error string, or
 * null if the payload is valid. `type` and `travelerProfileId` are assumed
 * already resolved by the caller.
 */
function validateTourProposalPayload(body: any): string | null {
  const type = body?.type;
  if (type !== "DOMESTIC" && type !== "INTERNATIONAL") {
    return "type must be DOMESTIC or INTERNATIONAL";
  }

  const purpose = String(body?.purpose || "").trim();
  if (!purpose) return "purpose is required";

  if (!isValidDateStr(body?.departureDate)) return "departureDate is required";
  if (!isValidDateStr(body?.returnDate)) return "returnDate is required";
  if (new Date(body.returnDate).getTime() < new Date(body.departureDate).getTime()) {
    return "returnDate must be on or after departureDate";
  }

  if (body?.departureTimeBand && !TIME_BANDS.includes(body.departureTimeBand)) {
    return "departureTimeBand is invalid";
  }
  if (body?.returnTimeBand && !TIME_BANDS.includes(body.returnTimeBand)) {
    return "returnTimeBand is invalid";
  }

  if (Array.isArray(body?.modesRequested)) {
    for (const m of body.modesRequested) {
      if (!MODES.includes(m)) return "modesRequested contains an invalid mode";
    }
  }

  if (type === "INTERNATIONAL") {
    if (!Array.isArray(body?.countries) || body.countries.length === 0) {
      return "at least one country row is required for INTERNATIONAL requests";
    }
    if (!String(body?.justification || "").trim()) {
      return "justification is required for INTERNATIONAL requests";
    }
  } else {
    if (!Array.isArray(body?.stations) || body.stations.length === 0) {
      return "at least one destination row is required for DOMESTIC requests";
    }
    for (const [i, s] of (body.stations as any[]).entries()) {
      const n = `Destination ${i + 1}`;
      if (s?.fromDate && !isValidDateStr(s.fromDate)) return `${n}: From date is invalid`;
      if (s?.toDate && !isValidDateStr(s.toDate)) return `${n}: To date is invalid`;
      if (s?.fromDate && s?.toDate && String(s.toDate) < String(s.fromDate)) return `${n}: To date must be on or after the From date`;
    }
  }

  const cab = body?.cabDetails;
  if (cab != null && typeof cab === "object") {
    if (cab.date && !isValidDateStr(cab.date)) return "Cab date is invalid";
    if (cab.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(String(cab.time))) return "Cab time must be HH:MM";
  }

  return null;
}

/**
 * Manual per-field validation for an Event Request create/update payload
 * (Event Request addition). Mirrors validateTourProposalPayload's rigor —
 * required-presence checks only, no cross-field "if X then Y required"
 * beyond what Tour Proposal already does (e.g. presentingPaperDetails and
 * eventNatureOther stay optional even when their flag is set, same
 * leniency as Tour Proposal's sponsoredDetails/modeOther).
 */
function validateEventRequestPayload(body: any): string | null {
  const purpose = String(body?.purpose || "").trim(); // "Title of the event"
  if (!purpose) return "Title of the event is required";

  if (!isValidDateStr(body?.departureDate)) return "Event start date is required";
  if (!isValidDateStr(body?.returnDate)) return "Event end date is required";
  if (new Date(body.returnDate).getTime() < new Date(body.departureDate).getTime()) {
    return "Event end date must be on or after the start date";
  }

  if (!String(body?.hostInstitution || "").trim()) {
    return "Host institution / organisation is required";
  }

  if (!CSTEP_EVENT_NATURES.includes(body?.eventNature)) {
    return "Nature of event is required";
  }

  if (!String(body?.eventLocation || "").trim()) return "Location of the event is required";

  const validParticipants = Array.isArray(body?.eventParticipants)
    ? body.eventParticipants.filter((p: any) => String(p?.organisation || "").trim())
    : [];
  if (validParticipants.length === 0) return "Add at least one participant row";

  return null;
}

const LOCAL_TRAVEL_MODES = new Set<string>(CSTEP_LOCAL_TRAVEL_MODES);

/** A non-negative finite number, or undefined/null/"" (not set). */
function isOptionalAmount(v: any): boolean {
  if (v === undefined || v === null || v === "") return true;
  const n = Number(v);
  return isFinite(n) && n >= 0;
}

/**
 * Manual validation for a Local Travel Claim (claims addition). The header
 * reuses the Tour fields (purpose, project, claim period in departureDate/
 * returnDate). Every line must fall inside the claim period. A travel line
 * needs a receipt (attachmentId) or an explicit noBill — noBill lines are
 * what the claim's Declaration lists. Empty rows are filtered client-side
 * before this ever runs, so an incomplete row here is a real error.
 */
function validateLocalTravelClaimPayload(body: any): string | null {
  if (!String(body?.purpose || "").trim()) return "Purpose of the claim is required";

  if (!isValidDateStr(body?.departureDate)) return "Claim period start date is required";
  if (!isValidDateStr(body?.returnDate)) return "Claim period end date is required";
  const start = String(body.departureDate);
  const end = String(body.returnDate);
  if (new Date(end).getTime() < new Date(start).getTime()) {
    return "Claim period end date must be on or after the start date";
  }
  const inPeriod = (d: string) => d >= start && d <= end;

  const travelLines = Array.isArray(body?.travelLines) ? body.travelLines : [];
  const foodLines = Array.isArray(body?.foodLines) ? body.foodLines : [];

  for (let i = 0; i < travelLines.length; i++) {
    const l = travelLines[i] || {};
    const n = `Travel line ${i + 1}`;
    if (!isValidDateStr(l.date)) return `${n}: date is required`;
    if (!inPeriod(String(l.date))) return `${n}: date must fall within the claim period`;
    if (!String(l.from || "").trim()) return `${n}: from is required`;
    if (!String(l.to || "").trim()) return `${n}: to is required`;
    if (!LOCAL_TRAVEL_MODES.has(l.mode)) return `${n}: mode of travel is required`;
    const fare = Number(l.fare);
    if (!isFinite(fare) || fare <= 0) return `${n}: fare must be more than zero`;
    if (!l.attachmentId && l.noBill !== true) return `${n}: attach the bill, or mark it as having no bill`;
  }

  for (let i = 0; i < foodLines.length; i++) {
    const l = foodLines[i] || {};
    const n = `Food line ${i + 1}`;
    if (!isValidDateStr(l.date)) return `${n}: date is required`;
    if (!inPeriod(String(l.date))) return `${n}: date must fall within the claim period`;
    const amount = Number(l.amount);
    if (!isFinite(amount) || amount <= 0) return `${n}: amount must be more than zero`;
  }

  if (!isOptionalAmount(body?.otherExpenses)) return "Other expenses must be a non-negative amount";
  if (!isOptionalAmount(body?.advanceTaken)) return "Advance taken must be a non-negative amount";

  if (travelLines.length === 0 && foodLines.length === 0 && !(Number(body?.otherExpenses) > 0)) {
    return "Add at least one travel or food line, or an other-expenses amount";
  }

  return null;
}

/**
 * Manual validation for an Expense Claim (claims module 2). Same header as the
 * Local Travel Claim (purpose, project = "bill to", claim period). At least
 * one expense line, each inside the claim period with a description and a
 * positive amount. One optional tax amount. No Declaration path: the tax
 * invoice must be attached — on a line, or at claim level — and a line with
 * no invoice of its own is covered only by a claim-level invoice.
 */
function validateExpenseClaimPayload(body: any): string | null {
  if (!String(body?.purpose || "").trim()) return "Purpose of the claim is required";

  if (!isValidDateStr(body?.departureDate)) return "Claim period start date is required";
  if (!isValidDateStr(body?.returnDate)) return "Claim period end date is required";
  const start = String(body.departureDate);
  const end = String(body.returnDate);
  if (new Date(end).getTime() < new Date(start).getTime()) {
    return "Claim period end date must be on or after the start date";
  }

  const lines = Array.isArray(body?.expenseLines) ? body.expenseLines : [];
  if (lines.length === 0) return "Add at least one expense line";
  const hasClaimInvoice = Array.isArray(body?.invoiceAttachmentIds) && body.invoiceAttachmentIds.length > 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] || {};
    const n = `Expense line ${i + 1}`;
    if (!isValidDateStr(l.date)) return `${n}: date is required`;
    if (String(l.date) < start || String(l.date) > end) return `${n}: date must fall within the claim period`;
    if (!String(l.description || "").trim()) return `${n}: description is required`;
    const amount = Number(l.amount);
    if (!isFinite(amount) || amount <= 0) return `${n}: amount must be more than zero`;
    if (!l.attachmentId && !hasClaimInvoice) return `${n}: attach its invoice, or attach the tax invoice for the whole claim`;
    if (l.category !== undefined && l.category !== null && l.category !== "" && !isExpenseLineHead(l.category)) {
      return `${n}: pick an expense head from the list`;
    }
  }

  if (!isOptionalAmount(body?.taxAmount)) return "Tax amount must be a non-negative amount";
  if (!isOptionalAmount(body?.advanceTaken)) return "Advance taken must be a non-negative amount";
  return null;
}

/**
 * Manual validation dispatcher — routes to each form type's own validator.
 * Every lifecycle route (submit/withdraw/cancel/approve/return/amend) calls
 * this ONE function; none of them know or care which formType they're
 * validating. An unknown form type is an error, never a Tour Proposal.
 */
function validatePayload(body: any): string | null {
  const formType = resolveFormType(body);
  let error: string | null;
  switch (formType) {
    case "TOUR_PROPOSAL":
      error = validateTourProposalPayload(body);
      break;
    case "EVENT_REQUEST":
      error = validateEventRequestPayload(body);
      break;
    case "LOCAL_TRAVEL_CLAIM":
      error = validateLocalTravelClaimPayload(body);
      break;
    case "EXPENSE_CLAIM":
      error = validateExpenseClaimPayload(body);
      break;
    default:
      return "Unknown form type";
  }
  if (error) return error;
  // Project Master — every form type needs a project picked from the master.
  // A request made before the master keeps its free-text project, which
  // still counts (it is never rewritten).
  if (!body?.projectId && !String(body?.project || "").trim()) return "Choose a project";
  return null;
}

/**
 * Project Master — resolves a picked projectId (create / edit) into the
 * request's snapshot: projectId, projectCode, projectName, projectTallyCC,
 * and `project` = "CODE — Name" (the display text every existing reader —
 * lists, PDFs, the Travel Register — already shows). The project must be in
 * this workspace and active; an inactive one is accepted only if it is the
 * request's own current project (an edit that leaves it alone). Mutates
 * `fields`; returns an error message or null. No projectId in the body ->
 * nothing changes.
 */
async function applyProjectSelection(req: any, fields: any, current?: any): Promise<string | null> {
  if (fields.projectId === undefined) return null;
  const raw = fields.projectId == null ? "" : String(fields.projectId).trim();
  if (!raw) {
    delete fields.projectId;
    return "Choose a project";
  }
  if (!mongoose.Types.ObjectId.isValid(raw)) return "Unknown project";
  const project: any = await CstepProject.findOne({ _id: raw, workspaceId: req.workspaceObjectId }).lean();
  if (!project) return "Unknown project";
  const unchanged = current?.projectId && String(current.projectId) === raw;
  if (!project.isActive && !unchanged) return `Project ${project.projectCode} is inactive — choose another`;
  fields.projectId = project._id;
  fields.projectCode = project.projectCode;
  fields.projectName = project.projectName;
  fields.projectTallyCC = project.tallyProjectCC || undefined;
  fields.project = `${project.projectCode} — ${project.projectName}`;
  return null;
}

/** The request's event snapshot — cleared together when "Related to an
 * event?" goes to No. */
const EVENT_SNAPSHOT_FIELDS = ["eventId", "eventCode", "eventName"] as const;

/**
 * Event Master (#15) — mirrors applyProjectSelection. "Related to an event?"
 * (eventRelated) plus the picked eventId resolve into the request's
 * snapshot: eventRelated, eventId, eventCode, eventName. Yes needs an event
 * in this workspace that is active (an inactive one only if it is the
 * request's own current event); No sets eventRelated false and the snapshot
 * fields to null, which create drops and edit unsets. An eventId sent
 * without eventRelated reads as Yes. Neither key in the body -> nothing
 * changes. Mutates `fields`; returns an error message or null.
 */
async function applyEventSelection(req: any, fields: any, current?: any): Promise<string | null> {
  if (fields.eventRelated === undefined && fields.eventId === undefined) return null;
  const related = fields.eventRelated === undefined ? true : fields.eventRelated === true;
  fields.eventRelated = related;
  if (!related) {
    for (const k of EVENT_SNAPSHOT_FIELDS) fields[k] = null;
    return null;
  }
  const raw = fields.eventId == null ? "" : String(fields.eventId).trim();
  if (!raw) {
    delete fields.eventId;
    return "Choose an event";
  }
  if (!mongoose.Types.ObjectId.isValid(raw)) return "Unknown event";
  const event: any = await CstepEvent.findOne({ _id: raw, workspaceId: req.workspaceObjectId }).lean();
  if (!event) return "Unknown event";
  const unchanged = current?.eventId && String(current.eventId) === raw;
  if (!event.isActive && !unchanged) return `Event ${event.eventCode} is inactive — choose another`;
  fields.eventId = event._id;
  fields.eventCode = event.eventCode;
  fields.eventName = event.eventName;
  return null;
}

/** Fields the request/update payload may set — everything except workspaceId,
 * createdBy, status, claimReference, formType, fundsConfirmedBy/At
 * (server-controlled). formType is deliberately NOT in this allowlist — it's
 * resolved once at creation (resolveFormType) and immutable thereafter; a
 * PATCH body can never change it since pickFields is a strict destructure. */
function pickFields(body: any) {
  const {
    travelerProfileId,
    type,
    purpose,
    // Project Master — the picked project's id; the server snapshots it
    // (applyProjectSelection). Free-text `project` is no longer accepted —
    // it survives only, untouched, on requests made before the master.
    projectId,
    projectDebitable,
    // Event Master (#15) — "Related to an event?" and the picked event's id;
    // the server snapshots it (applyEventSelection).
    eventRelated,
    eventId,
    stations,
    countries,
    departureDate,
    departureTimeBand,
    returnDate,
    returnTimeBand,
    eventDates,
    modesRequested,
    modeOther,
    transportRequired,
    transportRequiredNote,
    cabDetails,
    accommodationRequired,
    accommodationRequiredNote,
    mealPreference,
    sponsored,
    sponsoredDetails,
    daysAbsent,
    advanceForex,
    sponsorshipInvitationAttached,
    justification,
    expectedOutcome,
    extendedBeyondDates,
    personalDays,
    perDiemEligible,
    contactWhileTravelling,
    otherInstructions,
    estimatedCost,
    roamingApproved,
    // Event Request addition — additive, undefined/ignored for Tour Proposal payloads.
    eventParticipants,
    hostInstitution,
    eventNature,
    eventNatureOther,
    eventLocation,
    eventVenue,
    registrationFee,
    presentingPaper,
    presentingPaperDetails,
    eventFundsAvailability,
    participantMeals,
    // Claims addition — per claim type (see scopeFieldsToFormType).
    travelLines,
    foodLines,
    otherExpenses,
    advanceTaken,
    expenseLines,
    taxAmount,
    invoiceAttachmentIds,
  } = body || {};

  return {
    travelerProfileId,
    type,
    purpose,
    projectId,
    projectDebitable,
    eventRelated,
    eventId,
    stations,
    countries,
    departureDate,
    departureTimeBand,
    returnDate,
    returnTimeBand,
    eventDates,
    modesRequested,
    modeOther,
    transportRequired,
    transportRequiredNote,
    cabDetails,
    accommodationRequired,
    accommodationRequiredNote,
    mealPreference,
    sponsored,
    sponsoredDetails,
    daysAbsent,
    advanceForex,
    sponsorshipInvitationAttached,
    justification,
    expectedOutcome,
    extendedBeyondDates,
    personalDays,
    perDiemEligible,
    contactWhileTravelling,
    otherInstructions,
    estimatedCost,
    roamingApproved,
    eventParticipants,
    hostInstitution,
    eventNature,
    eventNatureOther,
    eventLocation,
    eventVenue,
    registrationFee,
    presentingPaper,
    presentingPaperDetails,
    eventFundsAvailability,
    participantMeals,
    travelLines,
    foodLines,
    otherExpenses,
    advanceTaken,
    expenseLines,
    taxAmount,
    invoiceAttachmentIds,
  };
}

/** Claims addition — the fields each claim type may carry: the shared header
 * plus its own line/amount fields. Nothing Tour- or Event-specific, and
 * neither claim type carries the other's fields. */
const CLAIM_HEADER_FIELDS = [
  "travelerProfileId",
  "purpose",
  "projectId",
  "projectDebitable",
  "eventRelated",
  "eventId",
  "departureDate",
  "returnDate",
  "otherInstructions",
  "advanceTaken",
];
const CLAIM_FIELDS_BY_TYPE: Record<string, Set<string>> = {
  LOCAL_TRAVEL_CLAIM: new Set([...CLAIM_HEADER_FIELDS, "travelLines", "foodLines", "otherExpenses"]),
  EXPENSE_CLAIM: new Set([...CLAIM_HEADER_FIELDS, "expenseLines", "taxAmount", "invoiceAttachmentIds"]),
};
const CLAIM_ONLY_FIELDS = [
  "travelLines",
  "foodLines",
  "otherExpenses",
  "advanceTaken",
  "expenseLines",
  "taxAmount",
  "invoiceAttachmentIds",
];

const asOid = (v: any) => (v && mongoose.Types.ObjectId.isValid(String(v)) ? new mongoose.Types.ObjectId(String(v)) : undefined);
const asAmount = (v: any) => (v === undefined || v === null || v === "" ? undefined : Number(v));

/**
 * Keeps each form type's documents to its own field set: a claim drops every
 * Tour/Event field, and a Tour/Event payload drops the claim fields (so a
 * stray travelLines can never land on a Tour Proposal). Claim lines are
 * normalised here too — only the known keys survive, a line with a receipt
 * is never also noBill, and amounts are numbers. Mutates and returns
 * `fields`.
 */
function scopeFieldsToFormType(fields: any, formType: CstepFormType): any {
  if (isClaimFormType(formType)) {
    const allowed = CLAIM_FIELDS_BY_TYPE[formType];
    for (const k of Object.keys(fields)) if (!allowed.has(k)) delete fields[k];
    if (Array.isArray(fields.travelLines)) {
      fields.travelLines = fields.travelLines.map((l: any) => {
        const attachmentId = asOid(l?.attachmentId);
        return {
          ...(asOid(l?._id) ? { _id: asOid(l._id) } : {}),
          date: l?.date || undefined,
          from: l?.from,
          to: l?.to,
          mode: l?.mode || undefined,
          fare: asAmount(l?.fare),
          remarks: l?.remarks,
          attachmentId,
          noBill: !attachmentId && l?.noBill === true,
        };
      });
    }
    if (Array.isArray(fields.foodLines)) {
      fields.foodLines = fields.foodLines.map((l: any) => ({
        ...(asOid(l?._id) ? { _id: asOid(l._id) } : {}),
        date: l?.date || undefined,
        amount: asAmount(l?.amount),
        remarks: l?.remarks,
        attachmentId: asOid(l?.attachmentId),
      }));
    }
    if (Array.isArray(fields.expenseLines)) {
      fields.expenseLines = fields.expenseLines.map((l: any) => ({
        ...(asOid(l?._id) ? { _id: asOid(l._id) } : {}),
        date: l?.date || undefined,
        description: l?.description,
        amount: asAmount(l?.amount),
        attachmentId: asOid(l?.attachmentId),
        // Passed through as given: validateExpenseClaimPayload refuses an unknown head (400).
        category: l?.category ? String(l.category) : undefined,
      }));
    }
    if (Array.isArray(fields.invoiceAttachmentIds)) {
      fields.invoiceAttachmentIds = [...new Set(fields.invoiceAttachmentIds.map((v: any) => String(v)))]
        .map(asOid)
        .filter(Boolean);
    }
    if ("otherExpenses" in fields) fields.otherExpenses = asAmount(fields.otherExpenses);
    if ("taxAmount" in fields) fields.taxAmount = asAmount(fields.taxAmount);
    if ("advanceTaken" in fields) fields.advanceTaken = asAmount(fields.advanceTaken);
  } else {
    for (const k of CLAIM_ONLY_FIELDS) delete fields[k];
    if (fields.perDiemEligible !== undefined) fields.perDiemEligible = isPerDiemEligible(fields);
    if (Array.isArray(fields.stations)) {
      fields.stations = fields.stations.map((s: any) => ({
        from: s?.from,
        to: s?.to,
        durationOfStay: s?.durationOfStay,
        fromDate: s?.fromDate || undefined,
        toDate: s?.toDate || undefined,
      }));
    }
    if (fields.cabDetails !== undefined) {
      const c = fields.cabDetails;
      const clean = c && typeof c === "object"
        ? { from: cleanStr(c.from), to: cleanStr(c.to), date: cleanStr(c.date), time: cleanStr(c.time) }
        : null;
      // null (not undefined) so an edit that switches transport off, or
      // empties the cab fields, clears what was stored — undefined keeps it.
      fields.cabDetails = clean && Object.values(clean).some(Boolean) ? clean : null;
    }
  }
  return fields;
}

/** Every receipt/invoice id a claim references — its lines' and, for an
 * Expense Claim, its claim-level invoices. */
function claimAttachmentIds(doc: any): string[] {
  return [
    ...[...(doc?.travelLines || []), ...(doc?.foodLines || []), ...(doc?.expenseLines || [])].map((l: any) => l?.attachmentId),
    ...(doc?.invoiceAttachmentIds || []),
  ]
    .filter(Boolean)
    .map(String);
}

/**
 * Claims addition — a claim line may only point at a receipt in this
 * workspace that the caller staged themselves, or one already linked to this
 * same request (an unchanged line on edit). Anything else — another user's
 * staged upload, another request's receipt — is refused before the claim is
 * saved. Returns an error string, or null.
 */
async function checkClaimAttachments(req: any, fields: any, requestId?: any): Promise<string | null> {
  const ids = [...new Set(claimAttachmentIds(fields))];
  if (ids.length === 0) return null;
  const found: any[] = await CstepAttachment.find({ _id: { $in: ids }, workspaceId: req.workspaceObjectId })
    .select("_id createdBy travelRequestId")
    .lean();
  const uid = ownerId(req);
  for (const id of ids) {
    const a = found.find((f) => String(f._id) === id);
    if (!a) return "A claim line references a receipt that does not exist";
    const linkedHere = requestId && a.travelRequestId && String(a.travelRequestId) === String(requestId);
    const ownUnlinked = !a.travelRequestId && String(a.createdBy) === uid;
    if (!linkedHere && !ownUnlinked) return "A claim line references a receipt that is not yours to attach";
  }
  return null;
}

/** Links every receipt a saved claim references to the claim (sets its
 * travelRequestId). Staged uploads that ended up unreferenced stay unlinked. */
async function linkClaimAttachments(req: any, doc: any): Promise<void> {
  const ids = claimAttachmentIds(doc);
  if (ids.length === 0) return;
  await CstepAttachment.updateMany(
    { _id: { $in: ids }, workspaceId: req.workspaceObjectId, travelRequestId: { $exists: false } },
    { $set: { travelRequestId: doc._id } },
  );
}

/** Claim line mode -> the settlement's service type (and so its bucket). */
const CLAIM_MODE_TO_SERVICE_TYPE: Record<string, CstepServiceType> = {
  CAB: "CAB",
  LOCAL_TAXI: "CAB",
  METRO: "TRAIN",
  BUS: "BUS",
  OWN_VEHICLE: "OTHER",
};
const CLAIM_MODE_LABEL: Record<string, string> = {
  CAB: "Cab",
  LOCAL_TAXI: "Local taxi",
  METRO: "Metro",
  BUS: "Bus",
  OWN_VEHICLE: "Own vehicle",
};

/**
 * Claims addition — the CLAIM_LINE settlement rows seeded at a claim's
 * approval, one per travel line, one per food line, and one for a non-zero
 * other-expenses amount. All PERSONAL (the claimant paid), all unverified,
 * each carrying its line's receipt. sourceId is the line's own _id (the
 * other-expenses row points at the request itself — it has no line).
 */
function buildClaimSettlementLines(doc: any): Array<{
  source: CstepSettlementLineSource;
  sourceId: any;
  description: string;
  mode: CstepServiceType;
  category: CstepExpenseCategory;
  itemDate?: string;
  amountInr: number;
  classification: CstepSettlementLineClassification;
  classificationOverridden: false;
  verified: false;
  attachmentId?: any;
}> {
  const base = { source: "CLAIM_LINE" as const, classification: "PERSONAL" as const, classificationOverridden: false as const, verified: false as const };
  const rows: any[] = [];
  for (const l of doc.travelLines || []) {
    rows.push({
      ...base,
      sourceId: l._id,
      description: `${CLAIM_MODE_LABEL[l.mode] || "Travel"}: ${[l.from, l.to].filter(Boolean).join(" → ")}${l.noBill ? " (no bill)" : ""}`,
      mode: CLAIM_MODE_TO_SERVICE_TYPE[l.mode] || "OTHER",
      category: categoryOfClaimTravelMode(l.mode),
      itemDate: l.date || undefined,
      amountInr: Math.round((Number(l.fare) || 0) * 100) / 100,
      attachmentId: l.attachmentId || undefined,
    });
  }
  for (const l of doc.foodLines || []) {
    rows.push({
      ...base,
      sourceId: l._id,
      description: `Food${l.remarks ? `: ${l.remarks}` : ""}`,
      mode: "OTHER",
      category: "FOOD",
      itemDate: l.date || undefined,
      amountInr: Math.round((Number(l.amount) || 0) * 100) / 100,
      attachmentId: l.attachmentId || undefined,
    });
  }
  if (Number(doc.otherExpenses) > 0) {
    rows.push({
      ...base,
      sourceId: doc._id,
      description: "Other expenses",
      mode: "OTHER",
      category: "OTHER",
      amountInr: Math.round(Number(doc.otherExpenses) * 100) / 100,
    });
  }
  // Expense Claim (module 2) — one row per expense line (the "other"
  // bucket), then the single tax amount as its own verifiable row, carrying
  // the first claim-level invoice (which is what evidences the tax).
  for (const l of doc.expenseLines || []) {
    rows.push({
      ...base,
      sourceId: l._id,
      description: String(l.description || "Expense"),
      mode: "OTHER",
      category: categoryOfExpenseLine(l),
      itemDate: l.date || undefined,
      amountInr: Math.round((Number(l.amount) || 0) * 100) / 100,
      attachmentId: l.attachmentId || doc.invoiceAttachmentIds?.[0] || undefined,
    });
  }
  if (Number(doc.taxAmount) > 0) {
    rows.push({
      ...base,
      sourceId: doc._id,
      description: "Tax (IGST)",
      mode: "OTHER",
      category: "TAX",
      amountInr: Math.round(Number(doc.taxAmount) * 100) / 100,
      attachmentId: doc.invoiceAttachmentIds?.[0] || undefined,
    });
  }
  return rows;
}

/** Claims addition — net-of-advance split for a claim's settlement. */
function claimDue(amountClaimed: number, advanceTaken: number): { amountDueByCstep: number; amountDueToCstep: number } {
  const net = Math.round((amountClaimed - (advanceTaken || 0)) * 100) / 100;
  return { amountDueByCstep: net > 0 ? net : 0, amountDueToCstep: net < 0 ? Math.round(-net * 100) / 100 : 0 };
}

/** Recomputes a settlement's buckets/totals from its current lines (the
 * existing recomputeSettlementTotals) and, for a claim, its net-of-advance
 * due figures. Assigns onto `settlement`; the caller saves. */
function applySettlementTotals(settlement: any, lines: any[], doc: any) {
  const { buckets, totalCostOfTour, amountClaimed } = recomputeSettlementTotals(lines, settlement.perDiem?.amountInr || 0);
  settlement.buckets = buckets;
  settlement.totalCostOfTour = totalCostOfTour;
  settlement.amountClaimed = amountClaimed;
  if (isClaimFormType(doc.formType)) {
    const due = claimDue(amountClaimed, Number(settlement.advanceTaken) || 0);
    settlement.amountDueByCstep = due.amountDueByCstep;
    settlement.amountDueToCstep = due.amountDueToCstep;
  }
}

/**
 * Step 3 — builds the REQUESTED CstepArrangement rows to seed when the
 * Official first opens a request for arranging. Purely a read-only mapping
 * off the traveller's own already-submitted fields — never mutates the
 * request. modesRequested/transportRequired/accommodationRequired are
 * shared fields present on BOTH Tour Proposal and Event Request documents,
 * so this needs no formType branching: Event Request's own form simply
 * never populates modesRequested/transportRequired, so those naturally
 * produce no rows for it, while accommodationRequired ("Travel &
 * accommodation support required" there) still seeds a Hotel row exactly
 * the same way.
 *
 * Mapping: modesRequested AIR -> Flight, RAIL -> Train, ROAD -> Bus,
 * OTHER -> Other (carrying modeOther as the detail); transportRequired
 * (a separate local-transport flag, not the main travel mode) -> Cab;
 * accommodationRequired -> Hotel. Each seeded row starts PENDING with
 * arrangedType defaulting to the same value as requestedType — the
 * Official can still change it (e.g. Flight requested, Train arranged).
 */
const MODE_TO_SERVICE_TYPE: Record<string, CstepServiceType> = {
  AIR: "FLIGHT",
  RAIL: "TRAIN",
  ROAD: "BUS",
  OTHER: "OTHER",
};

type SeedArrangementRow = {
  source: "REQUESTED";
  requestedType: CstepServiceType;
  arrangedType: CstepServiceType;
  details?: string;
  status: "PENDING";
  direction?: "ONWARD" | "RETURN";
  fromLocation?: string;
  toLocation?: string;
  travelDate?: string;
  travelTime?: string;
};

/** Return leg (2026-12-20) — a FLIGHT / TRAIN / BUS mode on a trip with a
 * return date seeds TWO rows, Onward then Return, each with its own route
 * and date read off the request's itinerary (requestTripHops: onward = the
 * first hop on departureDate; return = back from the last destination to
 * where the trip started, on returnDate). Before this only one row per mode
 * was seeded, so the Desk typed the return flight in by hand. Both rows are
 * ordinary PENDING lines: the Desk edits the route / date, or leaves a row it
 * doesn't book untouched and mark-arranged drops it (arrangementIsUntouchedSeed
 * — the seeded route alone is not a touch). */
function buildSeedArrangementRows(doc: any): SeedArrangementRow[] {
  const rows: SeedArrangementRow[] = [];
  const { onward, ret } = requestTripHops(doc);
  const hasReturn = !!cleanStr(doc.returnDate);

  for (const mode of doc.modesRequested || []) {
    const serviceType = MODE_TO_SERVICE_TYPE[mode];
    if (!serviceType) continue;
    const base = {
      source: "REQUESTED" as const,
      requestedType: serviceType,
      arrangedType: serviceType,
      details: mode === "OTHER" && doc.modeOther ? doc.modeOther : undefined,
      status: "PENDING" as const,
    };
    if (!DIRECTIONAL_SERVICE_TYPES.has(serviceType)) {
      rows.push(base);
      continue;
    }
    const first = onward[0] || {};
    rows.push({
      ...base,
      direction: "ONWARD",
      fromLocation: first.fromLocation,
      toLocation: first.toLocation,
      travelDate: first.fromDate ?? cleanStr(doc.departureDate),
    });
    if (hasReturn) {
      rows.push({
        ...base,
        direction: "RETURN",
        fromLocation: ret?.fromLocation,
        toLocation: ret?.toLocation,
        travelDate: ret?.fromDate ?? cleanStr(doc.returnDate),
      });
    }
  }

  if (doc.transportRequired) {
    const cab = doc.cabDetails || {};
    rows.push({
      source: "REQUESTED",
      requestedType: "CAB",
      arrangedType: "CAB",
      details: doc.transportRequiredNote || undefined,
      status: "PENDING",
      fromLocation: cleanStr(cab.from),
      toLocation: cleanStr(cab.to),
      travelDate: cleanStr(cab.date),
      travelTime: cleanStr(cab.time),
    });
  }

  if (doc.accommodationRequired) {
    rows.push({
      source: "REQUESTED",
      requestedType: "HOTEL",
      arrangedType: "HOTEL",
      details: doc.accommodationRequiredNote || undefined,
      status: "PENDING",
    });
  }

  // Drop route keys left undefined so a seeded row stores only what it has.
  return rows.map((r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)) as SeedArrangementRow);
}

/**
 * Step 4 — seeds ONWARD CstepReportLeg rows from the request's Step 3
 * CstepArrangement rows, when the traveller first starts their Travel
 * Report. Carries the arranged type/amount over as travelMode/fare;
 * paidBy defaults to "CSTEP" since the Official arranged (and CSTEP paid
 * for) these — the traveller can still edit every field afterwards, and
 * this never touches the CstepArrangement rows themselves. Only ever
 * called when no CstepReportLeg rows exist yet for this request (see
 * POST /requests/:id/report/start) — re-opening an in-progress report
 * never re-seeds and never duplicates rows.
 */
/**
 * F6 — is this arrangement line something the Official actually arranged?
 * The Step 3 seeder puts down one PENDING row per requested mode/service,
 * and a row nobody touches (mode "Road" seeding a BUS beside the Cab that
 * "Transport required" already seeded, say) used to flow all the way down:
 * a Bus leg the traveller had to delete, then a ₹0 "No document"
 * settlement line. Downstream seeders take a line only if it was marked
 * ARRANGED or carries an amount — an amount typed by an Official who
 * forgot the toggle still counts; an untouched PENDING row never does.
 */
function arrangementIsReal(a: any): boolean {
  return a.status === "ARRANGED" || Number(a.amount) > 0;
}

/** F6 — the seed rows an Official never touched at all: still PENDING, no
 * amount, no details of their own (a seeded Cab/Hotel carries the
 * traveller's note as details; a seeded mode row has none). These are
 * dropped at mark-arranged rather than frozen into the case. */
function arrangementIsUntouchedSeed(a: any): boolean {
  return (
    a.source === "REQUESTED" &&
    a.status === "PENDING" &&
    !(Number(a.amount) > 0) &&
    !String(a.details || "").trim() &&
    !a.vendorId // choosing a vendor is a touch — the row survives mark-arranged
  );
}

/**
 * Vendor + payment addition — the vendor chosen on an arrangement line, for
 * PATCH/POST /requests/:id/arrangements. Only touches the line when the body
 * carries `vendorId` at all: null/"" clears it; an id must be an ACTIVE
 * vendor of this workspace, and its code + name are snapshotted onto the
 * line. Re-sending the vendor the line already has is a no-op, so a vendor
 * deactivated after it was chosen doesn't block an unrelated edit.
 */
async function resolveArrangementVendor(
  req: any,
  body: any,
  current?: any,
): Promise<
  | { ok: true; touched: false }
  | { ok: true; touched: true; fields: { vendorId?: any; vendorCode?: string; vendorName?: string } }
  | { ok: false; status: number; error: string }
> {
  if (!("vendorId" in body)) return { ok: true, touched: false };
  const raw = body.vendorId == null ? "" : String(body.vendorId).trim();
  if (!raw) {
    if (!current?.vendorId) return { ok: true, touched: false };
    return { ok: true, touched: true, fields: { vendorId: undefined, vendorCode: undefined, vendorName: undefined } };
  }
  if (current?.vendorId && String(current.vendorId) === raw) return { ok: true, touched: false };
  if (!mongoose.isValidObjectId(raw)) return { ok: false, status: 400, error: "Invalid vendor id" };
  const vendor: any = await CstepVendor.findOne({ _id: raw, workspaceId: req.workspaceObjectId })
    .select("vendorCode name isActive")
    .lean();
  if (!vendor) return { ok: false, status: 404, error: "Vendor not found in this workspace" };
  if (!vendor.isActive) return { ok: false, status: 400, error: `Vendor ${vendor.vendorCode} (${vendor.name}) is inactive` };
  return { ok: true, touched: true, fields: { vendorId: vendor._id, vendorCode: vendor.vendorCode, vendorName: vendor.name } };
}

/** Vendor payment — the request statuses from ARRANGING onwards, where a
 * line's vendor can be marked paid (the Official can record it at the
 * arrange step, alongside choosing the vendor). */
const VENDOR_PAYABLE_STATUSES = new Set<string>(CSTEP_VENDOR_PAYABLE_STATUSES);

/** Cleanup #2 — the services that run one way (out or back). An arrangement
 * row carries no direction, route or date of its own, so its order is the
 * only signal: of two or more lines of one of these modes, the LAST (by
 * creation) is the return leg and the earlier ones are onward — a round
 * trip's two flights read Onward then Return. A single line of a mode, and
 * every hotel / cab / visa / other line, stays Onward, as before. */
const DIRECTIONAL_SERVICE_TYPES = new Set<CstepServiceType>(["FLIGHT", "TRAIN", "BUS"]);

function seededLegDirections(arrangements: any[]): Array<CstepReportDirection> {
  // A line that carries its own direction (seeded Onward / Return since
  // 2026-12-20, or set by the Desk) says which way it runs. A line without
  // one is Onward when its mode already has an explicit Return line (a
  // connection the Desk added); otherwise it keeps the creation-order rule
  // (orderedLegDirections) — so a return the Desk still adds by hand after
  // the seeded onward flight reads Return, as before.
  const ordered = orderedLegDirections(arrangements);
  const modesWithReturn = new Set(arrangements.filter((a) => a.direction === "RETURN").map((a) => a.arrangedType));
  return arrangements.map((a, i) => {
    if (a.direction === "RETURN") return DIRECTIONAL_SERVICE_TYPES.has(a.arrangedType) ? "RETURN" : "ONWARD";
    if (a.direction === "ONWARD") return "ONWARD";
    return modesWithReturn.has(a.arrangedType) ? "ONWARD" : ordered[i];
  });
}

function orderedLegDirections(arrangements: any[]): Array<CstepReportDirection> {
  const lastIndexOfMode = new Map<string, number>();
  const countOfMode = new Map<string, number>();
  arrangements.forEach((a, i) => {
    lastIndexOfMode.set(a.arrangedType, i);
    countOfMode.set(a.arrangedType, (countOfMode.get(a.arrangedType) || 0) + 1);
  });
  return arrangements.map((a, i) =>
    DIRECTIONAL_SERVICE_TYPES.has(a.arrangedType) && (countOfMode.get(a.arrangedType) || 0) > 1 && lastIndexOfMode.get(a.arrangedType) === i
      ? "RETURN"
      : "ONWARD",
  );
}

/** Module B — the route a seeded leg starts with, read from the request.
 * An arrangement carries no route or date of its own; the request's
 * itinerary does. Stations (domestic) read as one chain — stations[0].from
 * → each station's .to, as placeLine shows them; countries (international)
 * carry no origin, so their onward hops start from the previous country
 * and the first onward leg's From, like the return leg's To, stays blank.
 *
 * The trip is its onward hops plus one return hop: back from the last
 * station's .to to stations[0].from (for a single station, its reverse) on
 * returnDate. A station list that already ends back home (last .to ==
 * stations[0].from) carries its own return hop.
 *
 * Only FLIGHT / TRAIN / BUS legs get a route; a hotel / cab / visa / other
 * leg is left blank. The legs map onto the hops only where they line up:
 *   - as many directional legs as hops → in order, one to one;
 *   - otherwise the ONWARD legs map in order only when there are exactly as
 *     many as onward hops, and a lone RETURN leg takes the return hop.
 * Anything else stays blank for the traveller to fill (PATCH still edits
 * every field). Dates: the first onward hop departs on departureDate, the
 * return on returnDate, a country hop on that country's fromDate; arrival
 * (toDate) is never guessed. */
export type CstepSeedLegRoute = { fromLocation?: string; toLocation?: string; fromDate?: string; toDate?: string };

type SeedRouteRequest = {
  type?: string;
  stations?: Array<{ from?: string; to?: string }>;
  countries?: Array<{ country?: string; fromDate?: string; toDate?: string }>;
  departureDate?: string;
  returnDate?: string;
};

const cleanStr = (v: unknown): string | undefined => {
  const t = typeof v === "string" ? v.trim() : "";
  return t || undefined;
};
const samePlace = (a?: string, b?: string) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

function requestTripHops(request: SeedRouteRequest | null | undefined): { onward: CstepSeedLegRoute[]; ret: CstepSeedLegRoute | null } {
  if (!request) return { onward: [], ret: null };
  const departureDate = cleanStr(request.departureDate);
  const returnDate = cleanStr(request.returnDate);

  const stations = (request.stations || [])
    .map((s) => ({ from: cleanStr(s?.from), to: cleanStr(s?.to) }))
    .filter((s) => s.from || s.to);
  if (stations.length > 0 && request.type !== "INTERNATIONAL") {
    const home = stations[0].from;
    const last = stations[stations.length - 1];
    const endsHome = stations.length > 1 && samePlace(last.to, home);
    const onwardStations = endsHome ? stations.slice(0, -1) : stations;
    const onward = onwardStations.map((s, i) => ({ fromLocation: s.from, toLocation: s.to, fromDate: i === 0 ? departureDate : undefined }));
    const ret = endsHome
      ? { fromLocation: last.from, toLocation: last.to, fromDate: returnDate }
      : { fromLocation: last.to, toLocation: home ?? last.from, fromDate: returnDate };
    return { onward, ret };
  }

  const countries = (request.countries || [])
    .map((c) => ({ country: cleanStr(c?.country), fromDate: cleanStr(c?.fromDate), toDate: cleanStr(c?.toDate) }))
    .filter((c) => c.country);
  if (countries.length > 0) {
    const onward = countries.map((c, i) => ({
      fromLocation: i > 0 ? countries[i - 1].country : undefined,
      toLocation: c.country,
      fromDate: c.fromDate ?? (i === 0 ? departureDate : undefined),
    }));
    const last = countries[countries.length - 1];
    return { onward, ret: { fromLocation: last.country, toLocation: undefined, fromDate: returnDate ?? last.toDate } };
  }
  return { onward: [], ret: null };
}

/** One route per seeded row (same order) — {} where nothing lines up. */
export function seedLegRoutes(
  rows: Array<{ direction: CstepReportDirection; travelMode: string }>,
  request: SeedRouteRequest | null | undefined,
): CstepSeedLegRoute[] {
  const out: CstepSeedLegRoute[] = rows.map(() => ({}));
  const { onward, ret } = requestTripHops(request);
  if (!onward.length && !ret) return out;
  // Onward legs first, then Return (stable): since 2026-12-20 the seeded
  // return line can sit before a connection the Desk adds later, and a
  // one-to-one mapping in row order would hand that connection the return hop.
  const directional = rows
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => DIRECTIONAL_SERVICE_TYPES.has(r.travelMode as CstepServiceType))
    .sort((x, y) => (x.r.direction === "RETURN" ? 1 : 0) - (y.r.direction === "RETURN" ? 1 : 0) || x.i - y.i);
  const trip = ret ? [...onward, ret] : onward;
  if (directional.length === trip.length) {
    directional.forEach(({ i }, k) => (out[i] = { ...trip[k] }));
    return out;
  }
  const onwardLegs = directional.filter(({ r }) => r.direction === "ONWARD");
  const returnLegs = directional.filter(({ r }) => r.direction === "RETURN");
  if (onwardLegs.length === onward.length) onwardLegs.forEach(({ i }, k) => (out[i] = { ...onward[k] }));
  if (ret && returnLegs.length === 1) out[returnLegs[0].i] = { ...ret };
  return out;
}

/** Fill only the route fields the row doesn't already carry. */
function withSeedRoute<T extends Partial<CstepSeedLegRoute>>(row: T, route: CstepSeedLegRoute): T {
  const out: any = { ...row };
  for (const k of ["fromLocation", "toLocation", "fromDate", "toDate"] as const) {
    if (!cleanStr(out[k]) && route[k]) out[k] = route[k];
  }
  return out;
}

/** Arrangements in creation order — the order seededLegDirections reads.
 * Module B: given the request, each FLIGHT / TRAIN / BUS row also starts
 * with its From / To / date (seedLegRoutes). */
function seedReportLegs(arrangements: any[], request?: SeedRouteRequest | null) {
  const real = [...arrangements]
    // Module D — a rebooking's additional charge is never a travel-report
    // leg (settlement seeds it as its own line, "+ Add back" refuses it).
    // Seeded as a leg it asked for a boarding pass, and as the last FLIGHT it
    // took the RETURN direction and broke the From/To prefill (full-circle QC).
    .filter((a) => arrangementIsReal(a) && !a.changeRequestId)
    .sort((x, y) => new Date(x.createdAt).getTime() - new Date(y.createdAt).getTime() || String(x._id).localeCompare(String(y._id)));
  const directions = seededLegDirections(real);
  const rows = buildSeedReportLegs(real).map((row, i) => ({ ...row, direction: directions[i] }));
  const routes = seedLegRoutes(rows, request);
  return rows.map((row, i) => withSeedRoute(row, routes[i]));
}

function buildSeedReportLegs(arrangements: any[]): Array<{
  direction: CstepReportDirection;
  travelMode: CstepServiceType;
  fare?: number;
  currency: string;
  paidBy: "CSTEP";
  remarks?: string;
  source: "SEEDED";
  arrangementId: any;
  fromLocation?: string;
  toLocation?: string;
  fromDate?: string;
  toDate?: string;
}> {
  return arrangements.filter(arrangementIsReal).map((a) => ({
    direction: "ONWARD" as const,
    travelMode: a.arrangedType,
    fare: a.amount,
    currency: a.currency || "INR",
    paidBy: "CSTEP" as const,
    remarks: a.details || undefined,
    source: "SEEDED" as const,
    arrangementId: a._id, // P1 — the link the Desk's booking document flows through
    // The line's own route (2026-12-20), when it has one; withSeedRoute
    // fills only what is still blank from the request's itinerary.
    ...(DIRECTIONAL_SERVICE_TYPES.has(a.arrangedType) || a.arrangedType === "CAB"
      ? {
          ...(cleanStr(a.fromLocation) ? { fromLocation: cleanStr(a.fromLocation) } : {}),
          ...(cleanStr(a.toLocation) ? { toLocation: cleanStr(a.toLocation) } : {}),
          ...(cleanStr(a.travelDate) ? { fromDate: cleanStr(a.travelDate) } : {}),
        }
      : {}),
  }));
}

/**
 * Amount + currency addition — manual validation for an arrangement line's
 * money fields, shared by PATCH /requests/:id/arrangements/:lineId and
 * POST /requests/:id/arrangements. Only touches these fields at all when
 * the caller's body actually includes at least one of them (matching the
 * PATCH route's existing "only touch what was sent" discipline for
 * arrangedType/details/status) — so a plain type/details edit never
 * disturbs a previously-saved amount.
 *
 * For INR: rate is FORCED to 1 and amountInr = amount, regardless of what
 * (if anything) the client sent for exchangeRate/rateDate/rateSource —
 * those aren't meaningful for INR and are cleared.
 *
 * For a foreign currency: exchangeRate/rateDate/rateSource are taken as
 * sent. rateSource defaults to "MANUAL" if an exchangeRate is present but
 * no explicit source was given — this endpoint never assumes "LIVE" on its
 * own; only the frontend, after a successful GET /fx-rate call, tags a
 * rate LIVE. amountInr = amount × exchangeRate, computed HERE, once — this
 * is the freeze point; it is never recomputed on read even if live rates
 * move later.
 */
function computeArrangementAmountFields(body: any): {
  ok: boolean;
  error?: string;
  touched: boolean;
  fields: {
    currency?: string;
    amount?: number;
    exchangeRate?: number;
    rateDate?: string;
    rateSource?: CstepRateSource;
    amountInr?: number;
  };
} {
  const touched = ["currency", "amount", "exchangeRate", "rateDate", "rateSource"].some((k) => k in (body || {}));
  if (!touched) return { ok: true, touched: false, fields: {} };

  const currency = String(body.currency || "INR").trim().toUpperCase() || "INR";
  if (!/^[A-Z]{3}$/.test(currency)) {
    return { ok: false, error: "currency must be a 3-letter ISO code", touched: true, fields: {} };
  }

  let amount: number | undefined;
  if (body.amount !== undefined && body.amount !== null && body.amount !== "") {
    const n = Number(body.amount);
    if (!isFinite(n) || n < 0) {
      return { ok: false, error: "amount must be a non-negative number", touched: true, fields: {} };
    }
    amount = n;
  }

  if (currency === "INR") {
    return {
      ok: true,
      touched: true,
      fields: {
        currency: "INR",
        amount,
        exchangeRate: amount !== undefined ? 1 : undefined,
        rateDate: undefined,
        rateSource: undefined,
        amountInr: amount,
      },
    };
  }

  let exchangeRate: number | undefined;
  if (body.exchangeRate !== undefined && body.exchangeRate !== null && body.exchangeRate !== "") {
    const r = Number(body.exchangeRate);
    if (!isFinite(r) || r <= 0) {
      return { ok: false, error: "exchangeRate must be a positive number", touched: true, fields: {} };
    }
    exchangeRate = r;
  }

  let rateSource: CstepRateSource | undefined;
  if (body.rateSource !== undefined && body.rateSource !== null) {
    if (body.rateSource !== "LIVE" && body.rateSource !== "MANUAL") {
      return { ok: false, error: "rateSource must be LIVE or MANUAL", touched: true, fields: {} };
    }
    rateSource = body.rateSource;
  } else if (exchangeRate !== undefined) {
    rateSource = "MANUAL";
  }

  const rateDate =
    body.rateDate !== undefined && body.rateDate !== null
      ? String(body.rateDate).trim() || undefined
      : exchangeRate !== undefined
        ? new Date().toISOString().slice(0, 10)
        : undefined;

  const amountInr =
    amount !== undefined && exchangeRate !== undefined ? Math.round(amount * exchangeRate * 100) / 100 : undefined;

  return {
    ok: true,
    touched: true,
    fields: { currency, amount, exchangeRate, rateDate, rateSource, amountInr },
  };
}

/* ─────────────────────────────────────────────────────────────────────
 * Step 5 — Office/Accounts settlement helpers. See CstepSettlement.ts /
 * CstepSettlementLine.ts for the data shape; the routes themselves are
 * further down (search "Step 5 — Office/Accounts settlement").
 * ───────────────────────────────────────────────────────────────────── */

/** Coarser grouping than CSTEP_SERVICE_TYPES — the five buckets the paper
 * form's "For Office (Accounts/Admin) purposes only" table has always had
 * (see utils/cstepTourProposalPdf.ts's drawOfficeExpenseTable). Per Diem has
 * no CstepServiceType equivalent — its bucket is populated directly from
 * settlement.perDiem.amountInr, never from a line's mode. */
const SETTLEMENT_BUCKET_BY_MODE: Record<CstepServiceType, "airRailBus" | "boardingLodging" | "cab" | "other"> = {
  FLIGHT: "airRailBus",
  TRAIN: "airRailBus",
  BUS: "airRailBus",
  HOTEL: "boardingLodging",
  CAB: "cab",
  VISA: "other",
  FOREX: "other",
  STATIONERY: "other",
  OTHER: "other",
};

/** Inclusive day count between two "YYYY-MM-DD" trip dates — e.g. departure
 * and return on the same day is 1 day, back-to-back days is 2. Returns 0 if
 * either date is missing/invalid (Event Requests / malformed data) — the
 * Official then enters days manually via the overrideDays perdiem PATCH. */
function computeTripDays(departureDate?: string, returnDate?: string): number {
  if (!departureDate || !returnDate) return 0;
  const d1 = new Date(departureDate).getTime();
  const d2 = new Date(returnDate).getTime();
  if (isNaN(d1) || isNaN(d2) || d2 < d1) return 0;
  return Math.round((d2 - d1) / 86400000) + 1;
}

/** How many personal / non-CSTEP days the proposer declared — the count
 * field, or the listed dates when no count was typed. */
function personalDayCount(personalDays?: { count?: number; dates?: string[] }): number {
  const count = Number(personalDays?.count);
  if (isFinite(count) && count > 0) return Math.floor(count);
  return Array.isArray(personalDays?.dates) ? personalDays!.dates.filter(Boolean).length : 0;
}

/** Per Diem Eligible — only an explicit No turns it off; a request made
 * before the field existed (missing / null) counts as Yes. */
export function isPerDiemEligible(request: { perDiemEligible?: unknown }): boolean {
  return request?.perDiemEligible !== false && request?.perDiemEligible !== "false";
}

/** Per-diem days for a request: the trip's inclusive day count less the
 * personal days the proposal form labels "excluded from per-diem
 * eligibility", floored at 0. An Event Request uses its event start/end
 * dates the same way. */
export function computePerDiemDays(request: {
  departureDate?: string;
  returnDate?: string;
  personalDays?: { count?: number; dates?: string[] };
}): number {
  return Math.max(0, computeTripDays(request.departureDate, request.returnDate) - personalDayCount(request.personalDays));
}

/** The default per-diem rate for this request, in order:
 *   1. the traveller's own rate for the trip type
 *      (TravellerProfile.perDiemRateDomesticInr / perDiemRateInternationalInr);
 *   2. the workspace's CstepPerDiemPolicy for the trip type (and, for
 *      INTERNATIONAL, its first listed country) — see CstepPerDiemPolicy.ts;
 *   3. null — the caller seeds 0 and the Official keys in a rate manually via
 *      the perdiem PATCH (per the task's "else Admin enters" fallback) rather
 *      than this route inventing a number.
 * The policy step is not date-filtered against effectiveFrom/To beyond
 * preferring the most recent — a full date-effective-range resolver is out
 * of scope for this pass. */
export async function findDefaultPerDiemRate(
  workspaceId: any,
  request: any,
  traveller?: { perDiemRateDomesticInr?: number | null; perDiemRateInternationalInr?: number | null } | null,
): Promise<{ rate: number; currency: string } | null> {
  const tripType = request.type === "INTERNATIONAL" ? "INTERNATIONAL" : "DOMESTIC";
  const ownRate =
    tripType === "INTERNATIONAL" ? traveller?.perDiemRateInternationalInr : traveller?.perDiemRateDomesticInr;
  if (typeof ownRate === "number" && isFinite(ownRate) && ownRate >= 0) return { rate: ownRate, currency: "INR" };

  const country = tripType === "INTERNATIONAL" ? request.countries?.[0]?.country : undefined;

  const query: any = { workspaceId, tripType };
  if (country) query.country = country;
  let policy: any = await CstepPerDiemPolicy.findOne(query).sort({ effectiveFrom: -1 }).lean();
  if (!policy && country) {
    policy = await CstepPerDiemPolicy.findOne({ workspaceId, tripType, country: { $exists: false } })
      .sort({ effectiveFrom: -1 })
      .lean();
  }
  return policy ? { rate: policy.rate, currency: policy.currency || "INR" } : null;
}

/** Buckets + totals are ALWAYS derived from the current CstepSettlementLine
 * rows + the per-diem amount — never free-typed — recomputed on every
 * settlement write (seed, line verify, per-diem change, finalize).
 * totalCostOfTour = every line (both classifications) + per diem.
 * amountClaimed = PERSONAL (reimbursable) lines + per diem owed to the
 * traveller. */
function recomputeSettlementTotals(
  lines: Array<{ mode: CstepServiceType; amountInr?: number; classification: CstepSettlementLineClassification; source?: CstepSettlementLineSource }>,
  perDiemAmountInr: number,
): { buckets: { airRailBus: number; perDiem: number; boardingLodging: number; cab: number; other: number }; totalCostOfTour: number; amountClaimed: number } {
  const buckets = { airRailBus: 0, perDiem: Math.round(perDiemAmountInr * 100) / 100, boardingLodging: 0, cab: 0, other: 0 };
  let personalTotal = 0;
  for (const line of lines) {
    const bucket = SETTLEMENT_BUCKET_BY_MODE[line.mode] || "other";
    // Module D — a credit note nets its cancelled booking out of the trip
    // cost (in that booking's bucket); every other line adds (never below 0).
    const amount = line.source === "CREDIT_NOTE" ? -Math.abs(line.amountInr || 0) : Math.max(0, line.amountInr || 0);
    buckets[bucket] += amount;
    if (line.classification === "PERSONAL" && line.source !== "CREDIT_NOTE") personalTotal += amount;
  }
  buckets.airRailBus = Math.round(buckets.airRailBus * 100) / 100;
  buckets.boardingLodging = Math.round(buckets.boardingLodging * 100) / 100;
  buckets.cab = Math.round(buckets.cab * 100) / 100;
  buckets.other = Math.round(buckets.other * 100) / 100;

  const totalCostOfTour =
    Math.round((buckets.airRailBus + buckets.perDiem + buckets.boardingLodging + buckets.cab + buckets.other) * 100) / 100;
  const amountClaimed = Math.round((personalTotal + perDiemAmountInr) * 100) / 100;

  return { buckets, totalCostOfTour, amountClaimed };
}

/** Seeds CstepSettlementLine rows from BOTH streams, once, at
 * /settlement/start:
 *   - every Step 3 CstepArrangement row (CSTEP arranged/paid) -> OFFICIAL.
 *   - every Step 4 CstepReportLeg marked Self-paid -> PERSONAL (reimbursable).
 *   - a CSTEP-paid CstepReportLeg that the traveller ADDED themselves (no
 *     corresponding arrangement) -> OFFICIAL. A CSTEP-paid leg with
 *     source "SEEDED" is already represented by the arrangement it was
 *     seeded from, so it is deliberately NOT seeded again here — doing so
 *     would double-count the same expense under both streams.
 *   - #7: a booked leg removed and restored before "+ Add back" sent its
 *     arrangementId came back as source "ADDED". A CSTEP-paid ADDED leg
 *     that carries an arrangement's exact booking fingerprint (mode + fare +
 *     currency — what the frontend's add-back matches on) while that
 *     arrangement has no SEEDED leg left is that same booking, so it pairs
 *     with the arrangement line rather than becoming a second OFFICIAL line.
 */
async function buildSeedSettlementLines(
  workspaceId: any,
  requestId: any,
): Promise<
  Array<{
    source: CstepSettlementLineSource;
    sourceId: any;
    description?: string;
    mode: CstepServiceType;
    category: CstepExpenseCategory;
    itemDate?: string;
    amountInr: number;
    classification: CstepSettlementLineClassification;
    classificationOverridden: false;
    verified: boolean;
    verifiedBy?: any;
    verifiedAt?: Date;
    deskAdded?: boolean;
    attachmentId?: any;
    noBill?: boolean;
  }>
> {
  const [arrangements, legs, creditNotes] = await Promise.all([
    CstepArrangement.find({ workspaceId, requestId }).sort({ createdAt: 1, _id: 1 }).lean(),
    CstepReportLeg.find({ workspaceId, requestId }).sort({ createdAt: 1, _id: 1 }).lean(),
    CstepCreditNote.find({ workspaceId, requestId }).lean(),
  ]);
  const creditNoteByArrangement = new Map((creditNotes as any[]).map((n) => [String(n.arrangementId), n]));

  // Carry the traveller's uploaded document onto ARRANGEMENT-sourced lines.
  // The receipt/boarding pass for a CSTEP-paid service is uploaded on the
  // Step 4 report leg that was SEEDED from that arrangement (report/start
  // creates one SEEDED leg per arrangement, in arrangement order, with
  // travelMode = arrangedType). Those legs are deliberately NOT turned into
  // their own settlement lines below (they would double-count the
  // arrangement), so without this their attachment never reached Step 5 and
  // the Official saw "No document" on every official line. There is no
  // stored back-link from leg to arrangement, so pair them the same way they
  // were seeded: in creation order, matched on travelMode === arrangedType,
  // each leg consumed at most once. A SEEDED leg the traveller has since
  // re-typed, deleted, or flipped to SELF simply does not pair (SELF legs
  // become their own PERSONAL line, attachment included, further down).
  //
  // P1 — a leg seeded (or added back) since P1 carries that link itself
  // (arrangementId), so it pairs on the id. The Desk's booking documents
  // are not copied onto the line: GET /settlement reads them live from the
  // arrangement (sourceId), with the linked leg's boarding passes. The
  // order + mode guess below now runs only over legs WITHOUT a link — the
  // legacy legs seeded before P1.
  const linkedLegByArrangement = new Map<string, any>();
  for (const leg of legs as any[]) {
    if (!isLinkedBookedLeg(leg) || leg.paidBy !== "CSTEP") continue;
    if (!linkedLegByArrangement.has(String(leg.arrangementId))) linkedLegByArrangement.set(String(leg.arrangementId), leg);
  }
  const seededCstepLegsByMode = new Map<string, any[]>();
  for (const leg of legs as any[]) {
    if (leg.source !== "SEEDED" || leg.paidBy !== "CSTEP" || isLinkedBookedLeg(leg)) continue;
    const bucket = seededCstepLegsByMode.get(leg.travelMode) ?? [];
    bucket.push(leg);
    seededCstepLegsByMode.set(leg.travelMode, bucket);
  }

  const lines: Array<{
    source: CstepSettlementLineSource;
    sourceId: any;
    description?: string;
    mode: CstepServiceType;
    category: CstepExpenseCategory;
    itemDate?: string;
    amountInr: number;
    classification: CstepSettlementLineClassification;
    classificationOverridden: false;
    verified: boolean;
    verifiedBy?: any;
    verifiedAt?: Date;
    deskAdded?: boolean;
    attachmentId?: any;
    noBill?: boolean;
  }> = [];

  // Module D — credit-note lines, written after every booking's own line.
  const pendingCreditLines: typeof lines = [];

  // #7 — CSTEP-paid ADDED legs that are a restored booking. Each one is
  // claimed at most once, by an arrangement that has no SEEDED leg to pair.
  const addedCstepLegs = (legs as any[]).filter((l) => l.source === "ADDED" && l.paidBy === "CSTEP" && !isLinkedBookedLeg(l));
  const restoredLegIds = new Set<string>();
  const sameBooking = (a: any, l: any) =>
    l.travelMode === a.arrangedType &&
    String(l.currency || "INR").toUpperCase() === String(a.currency || "INR").toUpperCase() &&
    (l.fare ?? null) === (a.amount ?? null);

  for (const a of arrangements as any[]) {
    if (!arrangementIsReal(a)) continue; // F6 — never seeded a leg either, so nothing to pair
    // Module D — a cancelled booking's credit note follows its own line.
    const note = creditNoteByArrangement.get(String(a._id));
    if (note) pendingCreditLines.push(creditNoteLine(a, note));
    if (a.changeRequestId) {
      // Module D — a rebooking's additional charge: its own line, no report
      // leg pairs with it (the original booking keeps its leg and its fare).
      lines.push({
        source: "ARRANGEMENT",
        sourceId: a._id,
        description: a.details || undefined,
        mode: a.arrangedType,
        category: categoryOfServiceType(a.arrangedType),
        amountInr: a.amountInr || 0,
        classification: "OFFICIAL",
        classificationOverridden: false,
        verified: false,
        noBill: false,
      });
      continue;
    }
    if (a.deskExpenseCategory) {
      // Module C — a company-paid expense the Travel Desk added while
      // verifying (re-seeded after a report send-back): no report leg pairs
      // with it, and it comes back as the Desk added it — its category,
      // verified by the Desk that added it.
      lines.push({
        source: "ARRANGEMENT",
        sourceId: a._id,
        description: a.details || undefined,
        mode: a.arrangedType,
        category: a.deskExpenseCategory,
        amountInr: a.amountInr || 0,
        classification: "OFFICIAL",
        classificationOverridden: false,
        verified: true,
        verifiedBy: a.createdBy,
        verifiedAt: a.createdAt,
        deskAdded: true,
        noBill: false,
      });
      continue;
    }
    if (linkedLegByArrangement.has(String(a._id))) {
      // P1 — the linked booked leg: its document is the Desk's, read live.
      lines.push({
        source: "ARRANGEMENT",
        sourceId: a._id,
        description: a.details || undefined,
        mode: a.arrangedType,
        category: categoryOfServiceType(a.arrangedType),
        amountInr: a.amountInr || 0,
        classification: "OFFICIAL",
        classificationOverridden: false,
        verified: false,
        noBill: false,
      });
      continue;
    }
    let pairedLeg = seededCstepLegsByMode.get(a.arrangedType)?.shift();
    if (!pairedLeg) {
      pairedLeg = addedCstepLegs.find((l) => !restoredLegIds.has(String(l._id)) && sameBooking(a, l));
      if (pairedLeg) restoredLegIds.add(String(pairedLeg._id));
    }
    lines.push({
      source: "ARRANGEMENT",
      sourceId: a._id,
      description: a.details || undefined,
      mode: a.arrangedType,
      category: categoryOfServiceType(a.arrangedType),
      amountInr: a.amountInr || 0,
      classification: "OFFICIAL",
      classificationOverridden: false,
      verified: false,
      attachmentId: pairedLeg?.attachmentId || undefined,
      // A ticked "No bill available" booked leg reads as declared, not "No document".
      noBill: !pairedLeg?.attachmentId && pairedLeg?.noBill === true,
    });
  }

  for (const leg of legs as any[]) {
    if (leg.paidBy === "SELF") {
      lines.push({
        source: "REPORT_LEG",
        sourceId: leg._id,
        description: [leg.fromLocation, leg.toLocation].filter(Boolean).join(" → ") || leg.remarks || undefined,
        mode: leg.travelMode,
        category: categoryOfServiceType(leg.travelMode),
        itemDate: leg.fromDate || undefined,
        amountInr: leg.fare || 0,
        classification: "PERSONAL",
        classificationOverridden: false,
        verified: false,
        attachmentId: leg.attachmentId,
        noBill: !leg.attachmentId && leg.noBill === true,
      });
    } else if (leg.paidBy === "CSTEP" && leg.source === "ADDED" && !restoredLegIds.has(String(leg._id))) {
      lines.push({
        source: "REPORT_LEG",
        sourceId: leg._id,
        description: [leg.fromLocation, leg.toLocation].filter(Boolean).join(" → ") || leg.remarks || undefined,
        mode: leg.travelMode,
        category: categoryOfServiceType(leg.travelMode),
        itemDate: leg.fromDate || undefined,
        amountInr: leg.fare || 0,
        classification: "OFFICIAL",
        classificationOverridden: false,
        verified: false,
        attachmentId: leg.attachmentId,
        noBill: !leg.attachmentId && leg.noBill === true,
      });
    }
  }

  lines.push(...pendingCreditLines);
  return lines;
}

/** Module D — the negative settlement line for a cancelled booking's credit
 * note (sourceId = the CstepCreditNote): the booking's mode/bucket, OFFICIAL,
 * verified by the Desk that recorded it. */
function creditNoteLine(a: any, note: any) {
  return {
    source: "CREDIT_NOTE" as const,
    sourceId: note._id,
    description: `Credit note ${note.ref} — cancelled ${SERVICE_LABEL[a.arrangedType] || a.arrangedType}${a.details ? `: ${a.details}` : ""}`,
    mode: a.arrangedType as CstepServiceType,
    category: categoryOfServiceType(a.arrangedType),
    amountInr: -Math.abs(Math.round(Number(note.amountInr || 0) * 100) / 100),
    classification: "OFFICIAL" as const,
    classificationOverridden: false as const,
    verified: true,
    verifiedBy: note.recordedBy,
    verifiedAt: note.recordedAt,
    noBill: false,
  };
}

/**
 * Self-filing "no traveller resolved" error, shared by POST /requests and
 * GET /my-traveller — distinguishes the ambiguous-email case (manual claim
 * needed to disambiguate) from the plain no-match case (not set up yet).
 */
function ownTravellerErrorMessage(status: "none" | "ambiguous"): string {
  return status === "ambiguous"
    ? "Your email matches more than one traveller profile in this workspace — ask an admin to resolve this, or claim your profile manually from My Tours."
    : "You don't have a linked traveller profile yet. Ask an admin to add you as a traveller, then claim it.";
}

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests — create a DRAFT or SUBMITTED CstepTravelRequest.
 *
 * Self-filing (Phase 5, server-enforced — NOT just a hidden UI field): a
 * normal (non-Admin) caller can only ever file for themselves. Any
 * travelerProfileId they send is IGNORED; the traveller is resolved via
 * resolveOwnTravellerProfile (Phase 6 — utils/cstepAccess.ts): an existing
 * claim first, else an unambiguous exact-email auto-link. Only a CSTEP
 * Admin may set travelerProfileId from the body, to file on behalf of
 * another traveller.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests", async (req: any, res: any) => {
  try {
    const uid = ownerId(req);
    if (!req.workspaceObjectId || !uid) {
      return res.status(400).json({ error: "Missing workspace or user context" });
    }

    // Resolved server-side (an omitted formType defaults to TOUR_PROPOSAL)
    // rather than trusted from pickFields — formType is server-controlled and
    // immutable once set, same discipline as status/claimReference below. A
    // present-but-unknown formType is refused, never coerced to a Tour.
    const formType = resolveFormType(req.body);
    if (!formType) return res.status(400).json({ error: "Unknown form type" });
    const fields: any = scopeFieldsToFormType(pickFields(req.body), formType);
    fields.formType = formType;
    const admin = isCstepAdmin(req);
    const projectError = await applyProjectSelection(req, fields);
    if (projectError) return res.status(400).json({ error: projectError });
    const eventError = await applyEventSelection(req, fields);
    if (eventError) return res.status(400).json({ error: eventError });
    for (const k of EVENT_SNAPSHOT_FIELDS) if (fields[k] === null) delete fields[k];

    if (!admin) {
      const own = await resolveOwnTravellerProfile(req.workspaceObjectId, req.user);
      if (own.status !== "linked") {
        return res.status(400).json({ error: ownTravellerErrorMessage(own.status) });
      }
      fields.travelerProfileId = String(own.traveller._id);
    }

    if (!fields.travelerProfileId || !mongoose.Types.ObjectId.isValid(String(fields.travelerProfileId))) {
      return res.status(400).json({ error: "travelerProfileId is required" });
    }
    const traveller = await TravellerProfile.findOne({
      _id: new mongoose.Types.ObjectId(String(fields.travelerProfileId)),
      workspaceId: req.workspaceObjectId,
    });
    if (!traveller) {
      return res.status(400).json({ error: "travelerProfileId does not resolve to a traveller in this workspace" });
    }

    const validationError = validatePayload(fields);
    if (validationError) return res.status(400).json({ error: validationError });
    const attachmentError = await checkClaimAttachments(req, fields);
    if (attachmentError) return res.status(400).json({ error: attachmentError });

    const status = req.body?.saveDraft === true ? "DRAFT" : "SUBMITTED";

    const doc = new CstepTravelRequest({
      ...fields,
      workspaceId: req.workspaceObjectId,
      createdBy: new mongoose.Types.ObjectId(uid),
      status,
    });
    await doc.save();
    if (isClaimFormType(doc.formType)) await linkClaimAttachments(req, doc);

    // A request created straight as SUBMITTED gets the same SUBMIT entry
    // the explicit draft → POST /submit path writes, so every submitted
    // request carries a complete trail whichever way it got there.
    if (status === "SUBMITTED") {
      const entry = await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "TRAVELER",
        actor: new mongoose.Types.ObjectId(uid),
        action: "SUBMIT",
        at: new Date().toISOString(),
      });
      await notifyCstep("SUBMITTED", doc, { logEntryId: entry._id });
      await ensureClaimDeclarationQuietly(req, doc);
    }

    res.status(201).json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests POST]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to create travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /requests — the caller's own requests, most recent first.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/requests", async (req: any, res: any) => {
  try {
    const uid = ownerId(req);
    if (!req.workspaceObjectId || !uid) {
      return res.status(400).json({ error: "Missing workspace or user context" });
    }

    const docs = await CstepTravelRequest.find({
      workspaceId: req.workspaceObjectId,
      createdBy: new mongoose.Types.ObjectId(uid),
    })
      .sort({ createdAt: -1 })
      .lean();

    res.json({ ok: true, requests: docs });
  } catch (err: any) {
    console.error("[CSTEP requests GET list]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to list travel requests" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /my-traveller — the caller's own TravellerProfile, resolved via
 * resolveOwnTravellerProfile (Phase 6): an existing claim first, else an
 * unambiguous exact-email auto-link (which this call may itself persist —
 * see that function's doc comment; a GET with an idempotent, one-time write
 * is intentional here, not a bug). Feeds the read-only self-filing identity
 * shown in NewTravelRequest.tsx for non-Admin callers.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/my-traveller", async (req: any, res: any) => {
  try {
    const uid = ownerId(req);
    if (!req.workspaceObjectId || !uid) {
      return res.status(400).json({ error: "Missing workspace or user context" });
    }
    const own = await resolveOwnTravellerProfile(req.workspaceObjectId, req.user);
    if (own.status !== "linked") {
      return res.json({ ok: true, traveller: null, ambiguous: own.status === "ambiguous" });
    }
    res.json({ ok: true, traveller: own.traveller.toObject(), ambiguous: false });
  } catch (err: any) {
    console.error("[CSTEP my-traveller GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load your traveller profile" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /requests/:id — one, workspace-scoped. Includes canApprove/isAdmin so
 * the frontend detail view can gate Approve/Return without re-deriving the
 * Tour-Approver-assignment lookup itself. Step 3 addition: also includes
 * canArrange (this caller's authority over the arrangement stage right
 * now — true for APPROVED, so the frontend's auto-open effect knows it may
 * fire start-arranging, same as canApprove/SUBMITTED already does for
 * start-review; ALSO true for ARRANGING, so it can gate the actual line-
 * editing controls once opened) and the request's own CstepArrangement
 * rows — a SEPARATE record, never merged into or overwriting the request
 * document itself. Readable by anyone who can already load this request
 * (same posture as before — this route has never restricted reads to the
 * owner/approver only), so the traveller sees their own arrangements here
 * too, once made.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/requests/:id", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    // Same read gate as /activity, /pdf, /packet, /report: the owner, a
    // CSTEP Admin, or the traveller's mapped Approver/Official/Finance
    // user. Any other member of the workspace gets a 403 — a plain
    // requester must not be able to read a colleague's proposal by id.
    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid && !(await callerCanViewTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Not authorized to view this travel request" });
    }

    const admin = isCstepAdmin(req);
    const isClaim = isClaimFormType(doc.formType);
    // canDecide / canDecideReport — the approval-stage card: return, reject,
    // reduce amounts, send a report back (the Manager, or any CSTEP Admin).
    // canApprove / canApproveReport — the Approve button itself, and the
    // auto start-review: callerApprovalRefusal (the assigned Manager only; an
    // Admin just when the traveller has no approver). approvalBlockedReason
    // says why an Admin who can decide can't approve.
    const canAct = admin || (await callerCanActOnTraveller(req, doc.travelerProfileId));
    const canDecide = doc.status === "SUBMITTED" && canAct;
    const canDecideReport = doc.status === "REPORT_UNDER_APPROVAL" && canAct;
    const refusal = canDecide || canDecideReport ? await callerApprovalRefusal(req, doc.travelerProfileId) : null;
    const canApprove = canDecide && !refusal;
    const canApproveReport = canDecideReport && !refusal;
    const approvalBlockedReason = refusal || undefined;
    // #12 — the Travel Desk surface (arrange, change requests, settlement):
    // the traveller's Travel Desk (workspace grant or their Official), or a
    // CSTEP Admin who is neither — allowed, but as an Admin override, which
    // travelDeskOverride tells the page so it can say so.
    const isTravelDesk = !isClaim && (await callerIsTravelDesk(req, doc.travelerProfileId));
    const deskAuthority = isTravelDesk || (!isClaim && admin);
    const travelDeskOverride = deskAuthority && !isTravelDesk;
    // A claim is never arranged — it has no arrangement stage at all.
    const canArrange = !isClaim && (doc.status === "APPROVED" || doc.status === "ARRANGING") && deskAuthority;
    // P1 — the Travel Desk attaches booking documents to its lines from
    // arranging until the settlement is finalized (late vouchers).
    const canAttachBookingDocs = !isClaim && deskAuthority && BOOKING_DOCUMENT_STATUSES.has(doc.status);
    // Module D — cancel a booking with a credit note: the same window, and
    // never once the settlement is finalized.
    const canCancelBookings = canAttachBookingDocs && (await cancellationWindowOpen(req, doc));
    // Step 5 — same authority as canArrange (callerCanArrangeForTraveller):
    // the Official who arranges services also settles accounts. Covers both
    // "may open the settlement card" and "may act on it while VERIFYING" —
    // the frontend narrows further using the settlement's own status once
    // it's fetched via GET /settlement, same pattern as canArrange narrowing
    // via request.status === "ARRANGING".
    // Claims addition — a claim's settlement opens at APPROVED (seeded at
    // approve) and belongs to the CSTEP Admin, not the Official.
    const canSettle = isClaim
      ? admin && CLAIM_SETTLEMENT_STATUSES.has(doc.status)
      : (doc.status === "REPORT_SUBMITTED" ||
          doc.status === "TRANSFERRED_TO_FINANCE" ||
          doc.status === "SETTLED" ||
          doc.status === "REIMBURSED") &&
        deskAuthority;
    // Claims addition — may this caller run the Admin verification (APPROVED
    // claim -> TRANSFERRED_TO_FINANCE)?
    const canVerifyClaim = isClaim && admin && doc.status === "APPROVED";
    // Step 6 — the Finance card, while the case is with Finance (the Finance
    // user's own queue is the usual way in, GET /finance-queue).
    // canFinanceDecide is the card and its send-back: the Finance user, or
    // for a Tour also an Admin (a claim's card is the Finance user's only).
    // canFinance — recording the reimbursement — is below.
    const canFinanceDecide =
      doc.status === "TRANSFERRED_TO_FINANCE" &&
      (isClaim
        ? await callerIsTravellerFinanceUser(req, doc.travelerProfileId)
        : await callerCanFinanceForTraveller(req, doc.travelerProfileId));
    // Recording any payment is the assigned Finance user's alone
    // (callerPaymentRefusal) — one answer for the reimbursement and the
    // vendor lines. paymentBlockedReason says why not to a caller who has
    // the Finance card or the vendor ledger but can't pay.
    const vendorStage = !isClaim && VENDOR_PAYABLE_STATUSES.has(doc.status);
    const hasVendorLedger = vendorStage && (await callerHasVendorLedger(req, doc.travelerProfileId));
    const paymentRefusal = canFinanceDecide || hasVendorLedger ? await callerPaymentRefusal(req, doc.travelerProfileId) : null;
    const canFinance = canFinanceDecide && !paymentRefusal;
    // Vendor payment — mark arrangement lines paid / unpaid, from ARRANGING
    // onwards: the assigned Finance user only. hasVendorLedger (Official,
    // Finance, Admin) keeps the ledger on the page past ARRANGED.
    const canPayVendors = hasVendorLedger && !paymentRefusal;
    const paymentBlockedReason = paymentRefusal || undefined;
    // ...and put the amount on a vendor line that has none (PATCH
    // /arrangements/:lineId/missing-amount) — Finance or Admin. Setting an
    // amount, not a payment, so it keeps its own rule.
    const canSetMissingAmounts = vendorStage && (await callerCanFinanceForTraveller(req, doc.travelerProfileId));
    // The figure Finance pays out — read off the finalized settlement so the
    // Finance user's card can show it without needing the Official-only
    // GET /settlement. Present only while the case is with Finance.
    // For a claim, Finance pays (or collects) the NET-of-advance figure, so
    // both directions come back alongside it.
    let financeAmountClaimed: number | undefined;
    let financeClaimDue: { amountDueByCstep: number; amountDueToCstep: number; advanceTaken: number } | undefined;
    if (doc.status === "TRANSFERRED_TO_FINANCE") {
      const fin: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id })
        .select("amountClaimed advanceTaken amountDueByCstep amountDueToCstep")
        .lean();
      if (fin) {
        financeAmountClaimed = Number(fin.amountClaimed || 0);
        if (isClaim) {
          financeClaimDue = {
            amountDueByCstep: Number(fin.amountDueByCstep || 0),
            amountDueToCstep: Number(fin.amountDueToCstep || 0),
            advanceTaken: Number(fin.advanceTaken || 0),
          };
        }
      }
    }
    // Once Finance has closed the case, what it paid (or received), when and
    // against which reference — so the case keeps its Finance record after
    // it leaves TRANSFERRED_TO_FINANCE. Same readers as the rest of this
    // route; absent when Finance never paid (a nothing-owed SETTLED case).
    let financePaid: ReturnType<typeof financePaidRecord> | undefined;
    if (FINANCE_CLOSED_STATUSES.includes(doc.status)) {
      const paid: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id })
        .select("amountClaimed amountDueByCstep amountDueToCstep advanceTaken paidOn paymentRef paymentSource financeClosedAt")
        .lean();
      financePaid = financePaidRecord(doc.formType, paid) || undefined;
    }
    // Finance-c — the settlement's lines and per diem for the Finance card:
    // the Finance user cannot read GET /settlement (the Desk's view), so the
    // case carries them while it is with Finance — and after Finance closed
    // it, so a disallowed line stays visible. canFinanceAdjust (reduce /
    // disallow) is the payment gate, same as canFinance.
    const canFinanceAdjust = canFinance;
    let financeSettlement: Awaited<ReturnType<typeof financeSettlementView>> | undefined;
    if (canFinanceDecide || (financePaid && (await callerCanFinanceForTraveller(req, doc.travelerProfileId)))) {
      financeSettlement = await financeSettlementView(req.workspaceObjectId, doc);
    }

    const arrangementRows: any[] = isClaim
      ? []
      : await withAddedByRole(
          req.workspaceObjectId,
          doc.travelerProfileId,
          await CstepArrangement.find({
            workspaceId: req.workspaceObjectId,
            requestId: doc._id,
          })
            .sort({ createdAt: 1 })
            .lean(),
        );
    // P1 — each line's Travel Desk booking documents, presigned for viewing.
    const bookingDocs = await presignAttachmentsById(
      req.workspaceObjectId,
      arrangementRows.flatMap((a) => a.attachmentIds || []),
    );
    const arrangements = arrangementRows.map((a) => ({ ...a, attachments: pickPresigned(bookingDocs, a.attachmentIds) }));

    // Change requests — this trip's cancel / rebook requests (newest first),
    // whether the caller may raise one now, and whether they handle them
    // (the Official / Admin: resolve, and edit the lines an OPEN one reopens).
    const canHandleChanges = deskAuthority;
    const canRequestChange =
      !isClaim &&
      CHANGEABLE_STATUSES.has(doc.status) &&
      arrangements.some((a: any) => CHANGEABLE_SERVICE_TYPES.has(a.arrangedType)) &&
      (canHandleChanges || (await callerIsRequestTraveller(req, doc)));
    // Flight-options loop — send (Desk, before any flight is booked),
    // withdraw (Desk, while with the traveller), acknowledge (the requestor).
    // Hotel options (2026-12-21) ride the same loop: flights may be sent until
    // a flight is booked, hotels until a hotel is.
    const flightBooked = arrangements.some((a: any) => a.arrangedType === "FLIGHT" && a.status === "ARRANGED" && !a.cancelled);
    const hotelBooked = arrangements.some((a: any) => a.arrangedType === "HOTEL" && a.status === "ARRANGED" && !a.cancelled);
    const optionsOpen = !isClaim && deskAuthority && (doc.status === "APPROVED" || doc.status === "ARRANGING" || doc.status === "OPTIONS_SENT");
    const travelOptionKinds = { flight: optionsOpen && !flightBooked, hotel: optionsOpen && !hotelBooked };
    const canSendFlightOptions = travelOptionKinds.flight || travelOptionKinds.hotel;
    const canWithdrawFlightOptions = !isClaim && deskAuthority && doc.status === "OPTIONS_SENT";
    const canAcknowledgeFlightOptions = doc.status === "OPTIONS_SENT" && (await callerIsRequestTraveller(req, doc));
    // The Desk's search pre-fill: the request's route, its start defaulting
    // to the traveller's base (workLocation) when the request has no From.
    let flightSearch: ReturnType<typeof flightSearchDefaults> | undefined;
    // Item 6 — the Desk records personal fare deviations on FLIGHT lines.
    const canRecordFareDeviation = !isClaim && deskAuthority && FARE_DEVIATION_STATUSES.has(doc.status);
    if (canSendFlightOptions || canRecordFareDeviation) {
      const tp: any = await TravellerProfile.findOne({ _id: doc.travelerProfileId, workspaceId: req.workspaceObjectId }).select("workLocation").lean();
      flightSearch = flightSearchDefaults(doc, tp?.workLocation);
    }

    const changeRequests = isClaim
      ? []
      : await CstepChangeRequest.find({ workspaceId: req.workspaceObjectId, travelRequestId: doc._id })
          .sort({ raisedAt: -1 })
          .lean();

    // Claims addition — the claim lines' receipts, presigned for viewing,
    // keyed by attachment id (the intake form shows the file name on edit;
    // the detail view links each one).
    const declarationItems = await requestDeclarationItems(req, doc);

    const claimAttachments: Record<string, { _id: any; originalName?: string; mime?: string; url: string }> = {};
    if (isClaim) {
      const ids = claimAttachmentIds(doc);
      const atts: any[] = ids.length
        ? await CstepAttachment.find({ workspaceId: req.workspaceObjectId, _id: { $in: ids } }).lean()
        : [];
      for (const a of atts) {
        claimAttachments[String(a._id)] = {
          _id: a._id,
          originalName: a.originalName,
          mime: a.mime,
          url: await presignGetObject({ bucket: env.S3_BUCKET, key: a.s3Key, filename: a.originalName, view: true, contentType: a.mime }),
        };
      }
    }

    res.json({
      ok: true,
      request: publicRequest(doc.toObject()),
      canApprove,
      canApproveReport,
      canDecide,
      canDecideReport,
      approvalBlockedReason,
      isAdmin: admin,
      isTravelDesk,
      travelDeskOverride,
      canArrange,
      canAttachBookingDocs,
      canCancelBookings,
      canSettle,
      canFinance,
      canFinanceDecide,
      paymentBlockedReason,
      canPayVendors,
      hasVendorLedger,
      canSetMissingAmounts,
      canVerifyClaim,
      financeAmountClaimed,
      financeClaimDue,
      financePaid,
      canFinanceAdjust,
      financeSettlement,
      arrangements,
      changeRequests,
      canRequestChange,
      canHandleChanges,
      canSendFlightOptions,
      ...(flightSearch ? { flightSearchDefaults: flightSearch } : {}),
      canRecordFareDeviation,
      // The acknowledged fare per direction (the APPROVED benchmark) — Desk only.
      ...(canRecordFareDeviation ? { fareDeviationApproved: approvedBenchmarks(doc) } : {}),
      // Recorded personal deviations — read-only for everyone who sees the case's bookings.
      fareDeviationSummary: fareDeviationSummary(arrangements),
      ...(canSendFlightOptions ? { travelOptionKinds, hotelSearchDefaults: hotelSearchDefaults(doc) } : {}),
      canWithdrawFlightOptions,
      canAcknowledgeFlightOptions,
      claimAttachments,
      // The Declaration — every claim item with no bill, or every travel-report
      // leg marked "No bill available" (claimDeclarationItems, the same
      // derivation as the PDFs) — and whether its standalone Declaration form
      // is available (once the claim / report is submitted: GET /declaration-pdf).
      claimDeclaration: declarationItems,
      hasDeclarationForm: declarationFormDue(doc) && declarationItems.length > 0,
      // P3 — may this caller set the hard-copy status directly (PATCH /hard-copy).
      canEditHardCopy: await callerCanEditHardCopy(req, doc),
    });
  } catch (err: any) {
    console.error("[CSTEP requests GET one]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /requests/:id — update, only while DRAFT or RETURNED, owner-only.
 * Field edits ONLY — does not change status. To submit, call
 * POST /requests/:id/submit. Every successful edit is logged as one
 * CstepAmendment per changed field (append-only; "at minimum a record that
 * an edit occurred, with actor + timestamp").
 * ───────────────────────────────────────────────────────────────────── */
router.patch("/requests/:id", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid) {
      return res.status(403).json({ error: "Only the creator can edit this travel request" });
    }
    if (!EDITABLE_STATUSES.has(doc.status)) {
      return res.status(409).json({ error: "Only draft or returned travel requests can be edited" });
    }

    const fields: any = scopeFieldsToFormType(pickFields(req.body), doc.formType);

    // Self-filing (Phase 5): a normal caller cannot redirect their own
    // request onto a different traveller by editing it, any more than they
    // could at create time — only a CSTEP Admin may change travelerProfileId.
    if (!isCstepAdmin(req)) {
      delete (fields as any).travelerProfileId;
    } else if (fields.travelerProfileId !== undefined) {
      if (!mongoose.Types.ObjectId.isValid(String(fields.travelerProfileId))) {
        return res.status(400).json({ error: "travelerProfileId is invalid" });
      }
      const traveller = await TravellerProfile.findOne({
        _id: new mongoose.Types.ObjectId(String(fields.travelerProfileId)),
        workspaceId: req.workspaceObjectId,
      });
      if (!traveller) {
        return res.status(400).json({ error: "travelerProfileId does not resolve to a traveller in this workspace" });
      }
    }

    const before: any = doc.toObject();
    const projectError = await applyProjectSelection(req, fields, before);
    if (projectError) return res.status(400).json({ error: projectError });
    const eventError = await applyEventSelection(req, fields, before);
    if (eventError) return res.status(400).json({ error: eventError });

    // Merge onto the existing doc so validation sees the full, post-update
    // shape. Keys the body left out (undefined) keep their stored value —
    // the same rule as the assignment just below — rather than validating
    // as blank.
    const merged: any = { ...before };
    Object.keys(fields).forEach((k) => {
      if ((fields as any)[k] !== undefined) merged[k] = (fields as any)[k];
    });
    Object.keys(fields).forEach((k) => {
      if ((fields as any)[k] !== undefined) (doc as any)[k] = (fields as any)[k];
    });
    // "Related to an event?" -> No: the old snapshot is removed, not nulled.
    for (const k of EVENT_SNAPSHOT_FIELDS) if (fields[k] === null) doc.set(k, undefined);

    const validationError = validatePayload(merged);
    if (validationError) return res.status(400).json({ error: validationError });
    const attachmentError = await checkClaimAttachments(req, merged, doc._id);
    if (attachmentError) return res.status(400).json({ error: attachmentError });

    await doc.save();
    if (isClaimFormType(doc.formType)) await linkClaimAttachments(req, doc);

    const changedFields = Object.keys(fields).filter((k) => {
      if ((fields as any)[k] === undefined) return false;
      return JSON.stringify(before[k]) !== JSON.stringify((fields as any)[k]);
    });
    if (changedFields.length > 0) {
      const changedAt = new Date().toISOString();
      await CstepAmendment.insertMany(
        changedFields.map((field) => ({
          workspaceId: req.workspaceObjectId,
          requestId: doc._id,
          field,
          oldValue: before[field],
          newValue: (fields as any)[field],
          changedBy: new mongoose.Types.ObjectId(uid),
          changedAt,
          reason: "Traveller edit",
        })),
      );
    }

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/withdraw — owner-only, SUBMITTED → DRAFT. Blocked once
 * an approver has started reviewing (a logged START_REVIEW entry exists for
 * this request — see /requests/:id/start-review below).
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/withdraw", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid) {
      return res.status(403).json({ error: "Only the creator can withdraw this travel request" });
    }
    if (doc.status !== "SUBMITTED") {
      return res.status(409).json({ error: "Only a submitted travel request can be withdrawn" });
    }

    const started = await CstepApproval.exists({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      action: "START_REVIEW",
    });
    if (started) {
      return res
        .status(409)
        .json({ error: "An approver has already started reviewing this request — it can no longer be withdrawn" });
    }

    doc.status = "DRAFT";
    await doc.save();

    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "TRAVELER",
      actor: new mongoose.Types.ObjectId(uid),
      action: "WITHDRAW",
      at: new Date().toISOString(),
    });

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests withdraw]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to withdraw travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/cancel — owner-only or CSTEP Admin. Allowed from DRAFT,
 * SUBMITTED, or RETURNED (reason optional), and from APPROVED, ARRANGING,
 * ARRANGED or REPORT_PENDING (reason mandatory). Never from REPORT_SUBMITTED
 * onwards — the report is with the Office, or money has moved. A
 * post-approval cancel is a status
 * + audit change only: arrangements are booked outside this app, so there
 * is nothing to unwind here; the TOUR_PROPOSAL's claim (opened at approve)
 * goes to CANCELLED alongside. The proposal is NOT deleted — it stays
 * visible in My Tours with a CANCELLED status for the record. Logs a CANCEL
 * entry (append-only).
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/cancel", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    const isOwner = String(doc.createdBy) === uid;
    const admin = isCstepAdmin(req);
    if (!isOwner && !admin) {
      return res.status(403).json({ error: "Only the creator or a CSTEP Admin can cancel this travel request" });
    }
    if (!CANCELLABLE_STATUSES.has(doc.status)) {
      return res.status(409).json({
        error: "This travel request can no longer be cancelled — its travel report has started or it is with settlement",
      });
    }

    const reason = String(req.body?.reason || "").trim();
    const postApproval = POST_APPROVAL_CANCELLABLE.has(doc.status);
    if (postApproval && !reason) return res.status(400).json({ error: "reason is required" });

    doc.status = "CANCELLED";
    await doc.save();

    if (postApproval) {
      await CstepClaim.updateMany(
        { workspaceId: req.workspaceObjectId, travelRequestId: doc._id },
        { $set: { status: "CANCELLED" } },
      );
    }

    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: isOwner ? "TRAVELER" : "APPROVER",
      actor: new mongoose.Types.ObjectId(uid),
      action: "CANCEL",
      ...(reason ? { comment: reason } : {}),
      at: new Date().toISOString(),
    });

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests cancel]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to cancel travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/submit — owner-only, DRAFT/RETURNED → SUBMITTED. Logs
 * SUBMIT on first submission, RESUBMIT on every submission thereafter.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/submit", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid) {
      return res.status(403).json({ error: "Only the creator can submit this travel request" });
    }
    if (!EDITABLE_STATUSES.has(doc.status)) {
      return res.status(409).json({ error: "Only a draft or returned travel request can be submitted" });
    }

    const validationError = validatePayload(doc.toObject());
    if (validationError) return res.status(400).json({ error: validationError });

    const hasPriorSubmit = await CstepApproval.exists({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      action: { $in: ["SUBMIT", "RESUBMIT"] },
    });

    doc.status = "SUBMITTED";
    await doc.save();

    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "TRAVELER",
      actor: new mongoose.Types.ObjectId(uid),
      action: hasPriorSubmit ? "RESUBMIT" : "SUBMIT",
      at: new Date().toISOString(),
    });
    await notifyCstep("SUBMITTED", doc, { logEntryId: entry._id });
    await ensureClaimDeclarationQuietly(req, doc);

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests submit]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to submit travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /approvals — the approver queue: SUBMITTED requests in this
 * workspace, tenant-scoped. A CSTEP Admin sees every submitted request; a
 * Tour Approver sees only requests for travellers who have them set as
 * tourApproverId. Anyone else gets an empty queue (not a 403 — the same
 * route works for "am I anyone's approver right now", answer: no).
 *
 * A traveller with no tourApproverId is NEVER blocked from submitting (see
 * POST /requests/:id/submit — no approver check there at all); their
 * proposal just doesn't route to any specific Tour Approver's queue. For an
 * Admin caller, each such row is flagged unassigned: true so the queue can
 * group/highlight it (mirrors the Expense module's "no manager set"
 * warning — see ApprovalsQueue.tsx). Non-Admin approvers never see this
 * flag — their query is already scoped to only their own assigned
 * travellers, so "unassigned" isn't a concept that applies to their view.
 * ───────────────────────────────────────────────────────────────────── */
/** Queue-list addition — each row gets `travellerName` (the referenced
 * TravellerProfile's first + last name, same format as the PDF routes) so
 * the queue cards can say whose request it is. Additive to the response,
 * no schema change; the lookup is workspace-scoped like every other read
 * here, so a profile outside the caller's workspace never resolves. */
async function withTravellerNames(req: any, docs: any[]): Promise<any[]> {
  if (docs.length === 0) return docs;
  const ids = [...new Set(docs.map((d) => String(d.travelerProfileId)))];
  const travellers = await TravellerProfile.find({ _id: { $in: ids }, workspaceId: req.workspaceObjectId })
    .select("_id firstName lastName")
    .lean();
  const names = new Map(
    (travellers as any[]).map((t) => [String(t._id), [t.firstName, t.lastName].filter(Boolean).join(" ").trim()]),
  );
  return docs.map((d) => ({ ...d, travellerName: names.get(String(d.travelerProfileId)) || undefined }));
}

// What waits on the Manager: a submitted request, and (report approval) a
// submitted travel report, which the frontend tells apart by status.
const APPROVER_QUEUE_STATUSES = ["SUBMITTED", "REPORT_UNDER_APPROVAL"];

router.get("/approvals", async (req: any, res: any) => {
  try {
    const admin = isCstepAdmin(req);
    const filter: any = { workspaceId: req.workspaceObjectId, status: { $in: APPROVER_QUEUE_STATUSES } };

    if (!admin) {
      const uid = ownerId(req);
      const myTravellers = await TravellerProfile.find({
        workspaceId: req.workspaceObjectId,
        tourApproverId: new mongoose.Types.ObjectId(uid),
      })
        .select("_id")
        .lean();
      if (myTravellers.length === 0) {
        return res.json({ ok: true, requests: [], unassignedCount: 0 });
      }
      filter.travelerProfileId = { $in: myTravellers.map((t: any) => t._id) };
    }

    const docs = await withTravellerNames(req, await CstepTravelRequest.find(filter).sort({ createdAt: 1 }).lean());

    if (!admin) {
      return res.json({ ok: true, requests: docs, unassignedCount: 0 });
    }

    const travelerIds = [...new Set(docs.map((d: any) => String(d.travelerProfileId)))];
    const travellers = await TravellerProfile.find({
      _id: { $in: travelerIds },
      workspaceId: req.workspaceObjectId,
    })
      .select("_id tourApproverId")
      .lean();
    const withApprover = new Set(
      (travellers as any[]).filter((t) => t.tourApproverId).map((t) => String(t._id)),
    );
    const flagged = docs.map((d: any) => ({
      ...d,
      unassigned: !withApprover.has(String(d.travelerProfileId)),
    }));

    res.json({
      ok: true,
      requests: flagged,
      unassignedCount: flagged.filter((d: any) => d.unassigned).length,
    });
  } catch (err: any) {
    console.error("[CSTEP approvals GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to list approvals" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /my-roles — lightweight role summary for the CSTEP mapping addition
 * (Traveller → Approver → Official user → Finance user). Tells the
 * frontend which of the Approvals/Processing/Finance queue tabs to show,
 * and whether to surface a "go to your queue" link from My Tours — never
 * used for actual authorization; GET /approvals, /official-queue, and
 * /finance-queue each independently re-derive their own tenant-scoped
 * filter regardless of what this route reports.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/my-roles", async (req: any, res: any) => {
  try {
    const uid = new mongoose.Types.ObjectId(ownerId(req));
    // isFinanceUser — actually mapped as some traveller's Finance user. Unlike
    // isFinance (true for every Admin, for the queues), it gates what only
    // the Finance user may do, e.g. bulk reimbursement. isTourApprover is the
    // same idea for the Approver slot — actually named as some traveller's
    // approver — and gates the My Team report (GET /approver-report), which
    // is about the caller's own team, so an Admin with no team doesn't get it.
    //
    // #12 — isTravelDesk (and isOfficial, its older name) is true only for a
    // real Travel Desk: the workspace Travel Desk grant (hasTravelDeskGrant)
    // or the Official assigned to some traveller — never just for being an
    // Admin. An Admin still gets the all-cases Processing / Changes views
    // (the frontend shows them on isAdmin), but isn't labelled the desk.
    const [isApprover, isMappedOfficial, isFinance, hasTravelDeskGrant] = await Promise.all([
      TravellerProfile.exists({ workspaceId: req.workspaceObjectId, tourApproverId: uid }),
      TravellerProfile.exists({ workspaceId: req.workspaceObjectId, officialUserId: uid }),
      TravellerProfile.exists({ workspaceId: req.workspaceObjectId, financeUserId: uid }),
      holdsTravelDeskGrant(req),
    ]);
    const isTravelDesk = hasTravelDeskGrant || !!isMappedOfficial;

    if (isCstepAdmin(req)) {
      return res.json({
        ok: true,
        isAdmin: true,
        isApprover: true,
        isOfficial: isTravelDesk,
        isTravelDesk,
        hasTravelDeskGrant,
        isFinance: true,
        isFinanceUser: !!isFinance,
        isTourApprover: !!isApprover,
      });
    }

    res.json({
      ok: true,
      isAdmin: false,
      isApprover: !!isApprover,
      isOfficial: isTravelDesk,
      isTravelDesk,
      hasTravelDeskGrant,
      isFinance: !!isFinance,
      isFinanceUser: !!isFinance,
      isTourApprover: !!isApprover,
    });
  } catch (err: any) {
    console.error("[CSTEP my-roles GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load your CSTEP roles" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * #12 — the workspace Travel Desk role (CstepTravelDeskGrant). CSTEP Admin
 * only, like the per-traveller mapping it sits beside (workspace.travellers
 * PATCH /:id/tour-approver). Any active user of this workspace may hold it,
 * an Admin included.
 *
 *   GET    /travel-desk          — the current holders
 *   POST   /travel-desk          — { userId } grants it (again, if revoked)
 *   DELETE /travel-desk/:userId  — revokes it; the row stays, stamped
 * ───────────────────────────────────────────────────────────────────── */
const userNameOf = (u: any): string =>
  u?.name || [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim() || u?.email || "Unnamed";

router.get("/travel-desk", async (req: any, res: any) => {
  try {
    if (!isCstepAdmin(req)) return res.status(403).json({ error: "Only a CSTEP Admin can view the Travel Desk role" });
    const grants: any[] = await CstepTravelDeskGrant.find({
      workspaceId: req.workspaceObjectId,
      revokedAt: { $exists: false },
    })
      .sort({ grantedAt: 1 })
      .lean();
    const users: any[] = grants.length
      ? await User.find({ _id: { $in: grants.flatMap((g) => [g.userId, g.grantedBy]) } })
          .select("firstName lastName name email")
          .lean()
      : [];
    const byId = new Map(users.map((u) => [String(u._id), u]));
    res.json({
      ok: true,
      grants: grants.map((g) => ({
        userId: String(g.userId),
        name: userNameOf(byId.get(String(g.userId))),
        email: byId.get(String(g.userId))?.email || "",
        grantedAt: g.grantedAt,
        grantedByName: userNameOf(byId.get(String(g.grantedBy))),
      })),
    });
  } catch (err: any) {
    console.error("[CSTEP travel-desk GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load the Travel Desk role" });
  }
});

router.post("/travel-desk", async (req: any, res: any) => {
  try {
    if (!isCstepAdmin(req)) return res.status(403).json({ error: "Only a CSTEP Admin can grant the Travel Desk role" });
    const raw = String(req.body?.userId || "");
    if (!mongoose.isValidObjectId(raw)) return res.status(400).json({ error: "userId must be a user id" });
    const user: any = await User.findOne({ _id: raw, workspaceId: req.workspaceObjectId, ...activeUserFilter() })
      .select("_id")
      .lean();
    if (!user) return res.status(400).json({ error: "userId does not resolve to an active user in this workspace" });

    const now = new Date();
    const grant: any = await CstepTravelDeskGrant.findOneAndUpdate(
      { workspaceId: req.workspaceObjectId, userId: user._id },
      {
        $set: { grantedBy: new mongoose.Types.ObjectId(ownerId(req)), grantedAt: now },
        $unset: { revokedAt: 1, revokedBy: 1 },
      },
      { upsert: true, new: true },
    ).lean();
    res.json({ ok: true, grant: { userId: String(grant.userId), grantedAt: grant.grantedAt } });
  } catch (err: any) {
    console.error("[CSTEP travel-desk POST]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to grant the Travel Desk role" });
  }
});

router.delete("/travel-desk/:userId", async (req: any, res: any) => {
  try {
    if (!isCstepAdmin(req)) return res.status(403).json({ error: "Only a CSTEP Admin can revoke the Travel Desk role" });
    if (!mongoose.isValidObjectId(req.params.userId)) return res.status(404).json({ error: "No Travel Desk grant for this user" });
    const revoked = await CstepTravelDeskGrant.findOneAndUpdate(
      {
        workspaceId: req.workspaceObjectId,
        userId: new mongoose.Types.ObjectId(req.params.userId),
        revokedAt: { $exists: false },
      },
      { $set: { revokedAt: new Date(), revokedBy: new mongoose.Types.ObjectId(ownerId(req)) } },
      { new: true },
    ).lean();
    if (!revoked) return res.status(404).json({ error: "No Travel Desk grant for this user" });
    res.json({ ok: true });
  } catch (err: any) {
    console.error("[CSTEP travel-desk DELETE]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to revoke the Travel Desk role" });
  }
});

// Processing-queue 6-stage addition — every status the Official/Admin's
// Processing board can show a case at, in pipeline order. A case is in
// exactly one of these at any time, so nothing "vanishes" between them —
// widened from the old APPROVED/ARRANGING-only filter, which dropped a
// case the moment it reached ARRANGED (Step 3 done) or REPORT_SUBMITTED
// (Step 4 done), even though the Official/Admin still needed to see it.
// REPORT_UNDER_APPROVAL (report approval) is the Manager's step, listed here
// for the record so a report the Manager holds never drops off the board.
const OFFICIAL_QUEUE_STAGES = [
  "APPROVED",
  "OPTIONS_SENT",
  "ARRANGING",
  "ARRANGED",
  "REPORT_PENDING",
  "REPORT_UNDER_APPROVAL",
  "REPORT_SUBMITTED",
  "TRANSFERRED_TO_FINANCE",
  "SETTLED",
  "REIMBURSED",
] as const;

/** Which travellers' cases the Processing board (and the #13 desk dashboard)
 * shows the caller: {} for a CSTEP Admin or the workspace Travel Desk (#12,
 * every traveller's desk), the travellers they are the Official for, or null
 * when they are neither — an empty board, not a 403. */
async function officialQueueScope(req: any): Promise<Record<string, unknown> | null> {
  if (isCstepAdmin(req) || (await holdsTravelDeskGrant(req))) return {};
  const myTravellers = await TravellerProfile.find({
    workspaceId: req.workspaceObjectId,
    officialUserId: new mongoose.Types.ObjectId(ownerId(req)),
  })
    .select("_id")
    .lean();
  if (myTravellers.length === 0) return null;
  return { travelerProfileId: { $in: myTravellers.map((t: any) => t._id) } };
}

/* ─────────────────────────────────────────────────────────────────────
 * GET /official-queue — the Official user's queue (CSTEP mapping addition):
 * requests for travellers who have this caller set as officialUserId,
 * across all 6 Processing-board stages (see OFFICIAL_QUEUE_STAGES) — every
 * case from "Tour Request" (APPROVED) through "Transferred to Finance".
 * The frontend groups `requests` into its 6 sub-tabs by `status`;
 * `stageCounts` gives it the per-tab count directly without recomputing it
 * from the full list. Same tenant-scoped shape as GET /approvals
 * (mapped-user field + status set), just a different slot. A CSTEP Admin
 * (oversight) and the workspace Travel Desk (#12, every traveller's desk)
 * see every request at any of these 6 statuses, unchanged from how Admin
 * already sees everything elsewhere in this module. Anyone else with no
 * travellers mapped to them gets an empty queue, not a 403 — same posture
 * as /approvals.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/official-queue", async (req: any, res: any) => {
  try {
    // Claims never reach the Official — they go to the Admin's claim
    // verification queue (GET /claim-verification-queue) instead.
    const filter: any = {
      workspaceId: req.workspaceObjectId,
      status: { $in: OFFICIAL_QUEUE_STAGES },
      formType: { $nin: ["LOCAL_TRAVEL_CLAIM", "EXPENSE_CLAIM"] },
    };
    const emptyStageCounts = Object.fromEntries(OFFICIAL_QUEUE_STAGES.map((s) => [s, 0]));

    const scope = await officialQueueScope(req);
    if (!scope) return res.json({ ok: true, requests: [], stageCounts: emptyStageCounts });

    const docs = await withTravellerNames(req, await CstepTravelRequest.find({ ...filter, ...scope }).sort({ updatedAt: -1 }).lean());
    const stageCounts: Record<string, number> = { ...emptyStageCounts };
    for (const d of docs as any[]) {
      if (stageCounts[d.status] !== undefined) stageCounts[d.status]++;
    }

    res.json({ ok: true, requests: docs, stageCounts });
  } catch (err: any) {
    console.error("[CSTEP official-queue GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to list the processing queue" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /desk-dashboard — #13, the Travel Desk dashboard: upcoming travels
 * and the pending-bookings reminder (see utils/cstepDeskDashboard.ts).
 * Read-only. Same scoping as GET /official-queue (officialQueueScope):
 * Admin / Travel Desk grant -> every traveller, an Official -> their
 * travellers, anyone else -> empty lists. Claims never reach the desk.
 * Rows are the same request docs the queue returns (with travellerName),
 * plus daysToDeparture, pendingServices / totalServices and, on pending,
 * deskAction (AWAITING_ARRANGEMENT | PENDING_SERVICES |
 * READY_TO_MARK_ARRANGED) and urgency (OVERDUE | DUE_SOON | null).
 * ───────────────────────────────────────────────────────────────────── */
router.get("/desk-dashboard", async (req: any, res: any) => {
  try {
    const today = todayIST();
    const scope = await officialQueueScope(req);
    if (!scope) return res.json({ ok: true, today, nearDays: DESK_NEAR_DAYS, upcoming: [], pending: [] });

    const docs = await withTravellerNames(
      req,
      await CstepTravelRequest.find({
        workspaceId: req.workspaceObjectId,
        status: { $in: DESK_DASHBOARD_STATUSES },
        formType: { $nin: ["LOCAL_TRAVEL_CLAIM", "EXPENSE_CLAIM"] },
        ...scope,
      }).lean(),
    );

    // Arrangement lines only matter while ARRANGING (APPROVED has none yet,
    // ARRANGED is done). A line with no status reads as the schema default.
    const arrangingIds = docs.filter((d: any) => d.status === "ARRANGING").map((d: any) => d._id);
    const lines: any[] = arrangingIds.length
      ? await CstepArrangement.find({ workspaceId: req.workspaceObjectId, requestId: { $in: arrangingIds } })
          .select("requestId status")
          .lean()
      : [];
    const services = new Map<string, DeskServiceCounts>();
    for (const l of lines) {
      const c = services.get(String(l.requestId)) ?? { pending: 0, total: 0 };
      c.total++;
      if ((l.status ?? "PENDING") === "PENDING") c.pending++;
      services.set(String(l.requestId), c);
    }

    res.json({ ok: true, today, nearDays: DESK_NEAR_DAYS, ...buildDeskDashboard(docs, services, today) });
  } catch (err: any) {
    console.error("[CSTEP desk-dashboard GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load the Travel Desk dashboard" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /claim-verification-queue — claims addition. The CSTEP Admin's
 * verification board for approved claims (LOCAL_TRAVEL_CLAIM /
 * EXPENSE_CLAIM): APPROVED (awaiting the Admin's verification — the
 * actionable stage), then With Finance / Settled / Reimbursed for the
 * record. Same { requests, stageCounts } shape as GET /official-queue.
 * Admin-only by role; anyone else gets an empty queue, not a 403 — same
 * posture as the other queues.
 * ───────────────────────────────────────────────────────────────────── */
const CLAIM_VERIFICATION_STAGES = ["APPROVED", "TRANSFERRED_TO_FINANCE", "SETTLED", "REIMBURSED"] as const;

router.get("/claim-verification-queue", async (req: any, res: any) => {
  try {
    const emptyStageCounts = Object.fromEntries(CLAIM_VERIFICATION_STAGES.map((s) => [s, 0]));
    if (!isCstepAdmin(req)) return res.json({ ok: true, requests: [], stageCounts: emptyStageCounts });

    const docs = await withTravellerNames(
      req,
      await CstepTravelRequest.find({
        workspaceId: req.workspaceObjectId,
        formType: { $in: ["LOCAL_TRAVEL_CLAIM", "EXPENSE_CLAIM"] },
        status: { $in: CLAIM_VERIFICATION_STAGES },
      })
        .sort({ updatedAt: -1 })
        .lean(),
    );
    const stageCounts: Record<string, number> = { ...emptyStageCounts };
    for (const d of docs as any[]) {
      if (stageCounts[d.status] !== undefined) stageCounts[d.status]++;
    }
    res.json({ ok: true, requests: docs, stageCounts });
  } catch (err: any) {
    console.error("[CSTEP claim-verification-queue GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to list the claim verification queue" });
  }
});

/** Where Finance closes a case: paid out (REIMBURSED), or a claimant's
 * repayment received (SETTLED). */
const FINANCE_CLOSED_STATUSES = ["REIMBURSED", "SETTLED"];

/** What Finance recorded when it closed a case, read off the settlement
 * (settleFinanceCase writes paidOn / paymentRef / paymentSource there).
 * null when Finance never paid — e.g. a nothing-owed SETTLED case. A case
 * Finance itself closed at ₹0 by reducing / disallowing (financeClosedAt)
 * is Finance's record too: ₹0, closedAtZero, dated the day it closed. */
function financePaidRecord(
  formType: string,
  settlement: any,
): { amountInr: number; direction: "PAY_OUT" | "COLLECT"; paidOn: Date; reference: string; source: string; closedAtZero?: true } | null {
  if (!settlement?.paidOn) {
    if (!settlement?.financeClosedAt) return null;
    return { amountInr: 0, direction: "PAY_OUT", paidOn: settlement.financeClosedAt, reference: "", source: "MANUAL", closedAtZero: true };
  }
  const { direction, amount } = financeCaseAmount(formType, settlement);
  return {
    amountInr: amount,
    direction,
    paidOn: settlement.paidOn,
    reference: settlement.paymentRef || "",
    source: settlement.paymentSource || "MANUAL",
  };
}

/** Finance-c — the settlement as the Finance card shows it: every line
 * (traveller-paid ones are the ones Finance may reduce / disallow), the per
 * diem and the totals. undefined when there is no settlement. */
async function financeSettlementView(workspaceId: any, doc: any) {
  const s: any = await CstepSettlement.findOne({ workspaceId, requestId: doc._id }).lean();
  if (!s) return undefined;
  const lines: any[] = await CstepSettlementLine.find({ workspaceId, settlementId: s._id }).sort({ createdAt: 1, _id: 1 }).lean();
  return {
    lines: lines.map((l) => ({
      _id: l._id,
      source: l.source,
      mode: l.mode,
      description: l.description,
      classification: l.classification,
      amountInr: Number(l.amountInr || 0),
      claimedAmountInr: l.claimedAmountInr,
      financeRejected: !!l.financeRejected,
      financeRejectedFromInr: l.financeRejectedFromInr,
      financeRejectedReason: l.financeRejectedReason,
      financeRejectedAt: l.financeRejectedAt,
    })),
    perDiem: isClaimFormType(doc.formType)
      ? undefined
      : {
          days: Number(s.perDiem?.days || 0),
          rate: Number(s.perDiem?.rate || 0),
          deductionInr: Number(s.perDiem?.deductionInr || 0),
          deductionReason: s.perDiem?.deductionReason,
          amountInr: Number(s.perDiem?.amountInr || 0),
        },
    totalCostOfTour: Number(s.totalCostOfTour || 0),
    amountClaimed: Number(s.amountClaimed || 0),
  };
}

/* ─────────────────────────────────────────────────────────────────────
 * GET /finance-queue — the Finance user's queue (CSTEP mapping addition):
 * same shape as GET /official-queue, financeUserId slot instead. Lists
 * the cases actually waiting on Finance — TRANSFERRED_TO_FINANCE, i.e.
 * settlement finalized with money owed to the traveller — scoped to the
 * caller's own mapped travellers (a CSTEP Admin sees every one). The
 * Finance user closes a case from here with
 * POST /requests/:id/finance/settle (→ REIMBURSED). (Before Step 6 this
 * filtered on APPROVED, a leftover from when no finance stage existed,
 * so a case at the finance stage could never appear in the Finance tab.)
 * `requests` is still only that to-do list. `closed` adds the cases Finance
 * has closed (REIMBURSED / repayment SETTLED, each with its financePaid
 * record) — without it a case vanished from Finance the moment it was paid,
 * leaving only its vendor lines on Vendor payments. `stageCounts` counts
 * all three.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/finance-queue", async (req: any, res: any) => {
  try {
    const admin = isCstepAdmin(req);
    const filter: any = { workspaceId: req.workspaceObjectId, status: "TRANSFERRED_TO_FINANCE" };

    if (!admin) {
      const uid = ownerId(req);
      const myTravellers = await TravellerProfile.find({
        workspaceId: req.workspaceObjectId,
        financeUserId: new mongoose.Types.ObjectId(uid),
      })
        .select("_id")
        .lean();
      if (myTravellers.length === 0) {
        return res.json({ ok: true, requests: [] });
      }
      filter.travelerProfileId = { $in: myTravellers.map((t: any) => t._id) };
    }

    const docs = await withTravellerNames(req, await CstepTravelRequest.find(filter).sort({ updatedAt: -1 }).lean());

    // Closed by Finance — REIMBURSED, or SETTLED by a repayment Finance
    // recorded — kept on the board for the record so a case never vanishes
    // once it is paid. A SETTLED case with no payment on its settlement
    // (nothing owed, closed by the Official/Admin) never reached Finance and
    // stays off. `requests` is still only what waits on Finance, so every
    // existing count of it is unchanged.
    const closedCandidates: any[] = await CstepTravelRequest.find({
      ...filter,
      status: { $in: FINANCE_CLOSED_STATUSES },
    })
      .sort({ updatedAt: -1 })
      .lean();
    // Finance-c — a case Finance closed at ₹0 itself (every item disallowed
    // or reduced away) has no payment date but is Finance's: financeClosedAt.
    const paidSettlements: any[] = closedCandidates.length
      ? await CstepSettlement.find({
          workspaceId: req.workspaceObjectId,
          requestId: { $in: closedCandidates.map((d) => d._id) },
          $or: [{ paidOn: { $exists: true, $ne: null } }, { financeClosedAt: { $exists: true, $ne: null } }],
        }).lean()
      : [];
    const paidBy = new Map(paidSettlements.map((s) => [String(s.requestId), s]));
    const closed = (await withTravellerNames(req, closedCandidates.filter((d) => paidBy.has(String(d._id))))).map((d: any) => ({
      ...d,
      financePaid: financePaidRecord(d.formType, paidBy.get(String(d._id))),
    }));
    const stageCounts: Record<string, number> = { TRANSFERRED_TO_FINANCE: docs.length, REIMBURSED: 0, SETTLED: 0 };
    for (const d of closed) stageCounts[d.status] = (stageCounts[d.status] || 0) + 1;

    res.json({ ok: true, requests: docs, closed, stageCounts });
  } catch (err: any) {
    console.error("[CSTEP finance-queue GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to list the finance queue" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Finance a+b — GET /finance-expenses — "Traveller-paid expenses": one row
 * per item a traveller paid themselves and is claiming back, across Tours,
 * Local Travel and Expense Claims, plus each Tour's per diem. The vendor
 * side (what CSTEP paid suppliers) stays on Vendor payments.
 *
 * Scope, as GET /finance-queue: a CSTEP Admin sees every traveller; anyone
 * else sees the travellers they are the Finance user of
 * (TravellerProfile.financeUserId). Nobody else — 403.
 *
 * An item exists once its case has a settlement (a claim at approval, a
 * Tour once the Desk opens its settlement after the report is approved),
 * so its amounts are the ones Finance pays from. Items: the settlement's
 * traveller-paid (PERSONAL) lines, and the per diem when it has a gross.
 * A cancelled case is left out. Amount claimed = the figure the item came
 * with (claimedAmountInr; the per diem's days × rate); amount now = after
 * any Desk / Finance reduction or disallow.
 *
 * Status, first match:
 *   DISALLOWED            Finance disallowed it (Finance-c) — with the reason
 *   REIMBURSED            the case was paid — with the date and reference
 *   WITH_FINANCE          the case is TRANSFERRED_TO_FINANCE
 *   CLOSED                closed with nothing paid (nothing owed / covered by
 *                         the advance / Finance closed it at ₹0)
 *   DESK_VERIFIED         still being settled; the Desk has verified the line
 *   IN_VERIFICATION       still being settled; not verified yet (and the per diem)
 *
 * Query: status, traveller (TravellerProfile id), event (CstepEvent id —
 * #15: only items of cases tagged to that event), from / to (YYYY-MM-DD, on
 * the item's date — its own date, else the case's start). format=csv sends
 * the same rows as a UTF-8 (BOM) CSV. Every item carries its case's event
 * snapshot (eventId + "CODE — Name"), blank when the case has none.
 * ───────────────────────────────────────────────────────────────────── */
export const FINANCE_EXPENSE_STATUSES = [
  "IN_VERIFICATION",
  "DESK_VERIFIED",
  "WITH_FINANCE",
  "REIMBURSED",
  "CLOSED",
  "DISALLOWED",
] as const;
export type FinanceExpenseStatus = (typeof FINANCE_EXPENSE_STATUSES)[number];
const FINANCE_EXPENSE_STATUS_LABEL: Record<FinanceExpenseStatus, string> = {
  IN_VERIFICATION: "In verification",
  DESK_VERIFIED: "Desk-verified",
  WITH_FINANCE: "With Finance",
  REIMBURSED: "Reimbursed",
  CLOSED: "Closed (nothing paid)",
  DISALLOWED: "Disallowed",
};

type FinanceExpenseItem = {
  requestId: string;
  reference: string;
  formType: string;
  travelerProfileId: string;
  traveller: string;
  eventId: string;
  event: string;
  date: string;
  category: CstepExpenseCategory | null;
  description: string;
  amountClaimedInr: number;
  amountNowInr: number;
  status: FinanceExpenseStatus;
  paidOn?: string;
  paymentRef?: string;
  reason?: string;
};

/** The case-level part of an item's status (anything but DISALLOWED, which is the item's own). */
function financeExpenseCaseStatus(doc: any, settlement: any, verified: boolean): Pick<FinanceExpenseItem, "status" | "paidOn" | "paymentRef"> {
  if (doc.status === "REIMBURSED" || (doc.status === "SETTLED" && settlement?.paidOn)) {
    return {
      status: "REIMBURSED",
      paidOn: settlement?.paidOn ? istDate(new Date(settlement.paidOn)) : undefined,
      paymentRef: settlement?.paymentRef || undefined,
    };
  }
  if (doc.status === "TRANSFERRED_TO_FINANCE") return { status: "WITH_FINANCE" };
  if (doc.status === "SETTLED") return { status: "CLOSED" };
  return { status: verified ? "DESK_VERIFIED" : "IN_VERIFICATION" };
}

async function financeExpenseItems(req: any): Promise<{ items: FinanceExpenseItem[] } | null> {
  const workspaceId = req.workspaceObjectId;
  const requestFilter: any = { workspaceId, status: { $ne: "CANCELLED" } };
  if (!isCstepAdmin(req)) {
    const uid = ownerId(req);
    const mine = mongoose.isValidObjectId(uid)
      ? await TravellerProfile.find({ workspaceId, financeUserId: new mongoose.Types.ObjectId(uid) }).select("_id").lean()
      : [];
    if (!mine.length) return null;
    requestFilter.travelerProfileId = { $in: mine.map((t: any) => t._id) };
  }

  const settlements: any[] = await CstepSettlement.find({ workspaceId })
    .select("requestId status perDiem paidOn paymentRef")
    .lean();
  if (!settlements.length) return { items: [] };
  const docs: any[] = await CstepTravelRequest.find({ ...requestFilter, _id: { $in: settlements.map((s) => s.requestId) } })
    .select("_id claimReference formType status travelerProfileId departureDate eventId eventCode eventName")
    .lean();
  if (!docs.length) return { items: [] };
  const docById = new Map(docs.map((d) => [String(d._id), d]));
  const inScope = settlements.filter((s) => docById.has(String(s.requestId)));

  const [lines, travellers] = await Promise.all([
    CstepSettlementLine.find({ workspaceId, settlementId: { $in: inScope.map((s) => s._id) }, classification: "PERSONAL" })
      .sort({ createdAt: 1, _id: 1 })
      .lean(),
    TravellerProfile.find({ workspaceId, _id: { $in: [...new Set(docs.map((d) => String(d.travelerProfileId)))] } })
      .select("_id firstName lastName")
      .lean(),
  ]);
  const nameOf = new Map(
    (travellers as any[]).map((t) => [String(t._id), [t.firstName, t.lastName].filter(Boolean).join(" ").trim()]),
  );
  const settlementById = new Map(inScope.map((s) => [String(s._id), s]));

  const items: FinanceExpenseItem[] = [];
  const base = (doc: any) => ({
    requestId: String(doc._id),
    reference: doc.claimReference || "",
    formType: doc.formType,
    travelerProfileId: String(doc.travelerProfileId),
    traveller: nameOf.get(String(doc.travelerProfileId)) || "",
    eventId: doc.eventId ? String(doc.eventId) : "",
    event: eventLabel(doc),
  });

  for (const l of lines as any[]) {
    const s = settlementById.get(String(l.settlementId));
    const doc = s && docById.get(String(s.requestId));
    if (!doc) continue;
    const status = l.financeRejected
      ? { status: "DISALLOWED" as const, reason: l.financeRejectedReason || undefined }
      : financeExpenseCaseStatus(doc, s, !!l.verified);
    items.push({
      ...base(doc),
      date: l.itemDate || doc.departureDate || "",
      category: l.category || null,
      description: l.description || "",
      amountClaimedInr: Number(l.claimedAmountInr ?? l.amountInr ?? 0),
      amountNowInr: Number(l.amountInr || 0),
      ...status,
    });
  }

  // The per diem — a Tour's, when it has a gross (days × rate) at all.
  for (const s of inScope) {
    const doc = docById.get(String(s.requestId))!;
    if (isClaimFormType(doc.formType)) continue;
    const gross = Math.round(Number(s.perDiem?.days || 0) * Number(s.perDiem?.rate || 0) * 100) / 100;
    if (!(gross > 0)) continue;
    const status = s.perDiem?.financeRejected
      ? { status: "DISALLOWED" as const, reason: s.perDiem?.deductionReason || undefined }
      : financeExpenseCaseStatus(doc, s, false);
    items.push({
      ...base(doc),
      date: doc.departureDate || "",
      category: "PER_DIEM",
      description: `Per diem — ${s.perDiem.days} day${s.perDiem.days === 1 ? "" : "s"} × ${inrText(s.perDiem.rate)}` +
        (Number(s.perDiem?.deductionInr) > 0 ? `, less ${inrText(s.perDiem.deductionInr)}` : ""),
      amountClaimedInr: gross,
      amountNowInr: Number(s.perDiem?.amountInr || 0),
      ...status,
    });
  }

  items.sort((a, b) => (a.date === b.date ? a.reference.localeCompare(b.reference) : a.date < b.date ? 1 : -1));
  return { items };
}

router.get("/finance-expenses", async (req: any, res: any) => {
  try {
    const status = String(req.query.status || "").trim();
    const traveller = String(req.query.traveller || "").trim();
    const event = String(req.query.event || "").trim();
    const from = String(req.query.from || "").trim();
    const to = String(req.query.to || "").trim();
    if (status && !(FINANCE_EXPENSE_STATUSES as readonly string[]).includes(status)) {
      return res.status(400).json({ error: "Unknown status" });
    }
    for (const d of [from, to]) {
      if (d && !isValidDateStr(d)) return res.status(400).json({ error: "from / to must be dates (YYYY-MM-DD)" });
    }

    const all = await financeExpenseItems(req);
    if (!all) return res.status(403).json({ error: "Traveller-paid expenses are open to CSTEP Admin and Finance users" });

    // The traveller filter's choices come from everything in scope, before filtering.
    const travellers = [...new Map(all.items.map((i) => [i.travelerProfileId, i.traveller])).entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    // …and the event filter's, likewise (cases with no event are not a choice).
    const events = [...new Map(all.items.filter((i) => i.eventId).map((i) => [i.eventId, i.event])).entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const items = all.items.filter(
      (i) =>
        (!status || i.status === status) &&
        (!traveller || i.travelerProfileId === traveller) &&
        (!event || i.eventId === event) &&
        (!from || i.date >= from) &&
        (!to || i.date <= to),
    );

    if (String(req.query.format || "") === "csv") {
      await sendSheet(res, {
        format: "csv",
        filename: `cstep-traveller-paid-expenses-${istDate(new Date())}`,
        sheetName: "Traveller-paid expenses",
        columns: [
          "Reference", "Traveller", "Event", "Date", "Category", "Description", "Amount claimed (INR)", "Amount now (INR)",
          "Status", "Paid on", "Payment ref", "Reason",
        ],
        rows: items.map((i) => [
          i.reference, i.traveller, i.event, i.date, i.category ? CSTEP_EXPENSE_CATEGORY_LABEL[i.category] : "Not categorised yet",
          i.description, i.amountClaimedInr, i.amountNowInr, FINANCE_EXPENSE_STATUS_LABEL[i.status],
          i.paidOn || "", i.paymentRef || "", i.reason || "",
        ]),
      });
      return;
    }
    res.json({ ok: true, items, travellers, events });
  } catch (err: any) {
    console.error("[CSTEP finance-expenses GET]", err?.message);
    if (!res.headersSent) res.status(500).json({ error: err?.message || "Failed to list the traveller-paid expenses" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /reports/event-spend — per-event spend (#15): one row per Event
 * Master event with the cases tagged to it ("Related to an event? Yes"),
 * across all four form types. The arithmetic (settled vs provisional, the
 * CSTEP-paid / traveller-paid split, the category breakdown) is in
 * utils/cstepEventSpend.ts.
 *
 * Scope, as GET /finance-expenses: a CSTEP Admin sees every case; anyone
 * else sees the cases of the travellers they are the Finance user of
 * (TravellerProfile.financeUserId). Nobody else — 403.
 *
 * A case is a tagged request that got somewhere: DRAFT, REJECTED and
 * CANCELLED requests are left out (no spend to report, as the Finance
 * views leave cancelled cases out).
 *
 * Query: event (CstepEvent id — that event's row only). format=csv sends
 * the rows plus an "All events" total as a UTF-8 (BOM) CSV, one column per
 * expense category.
 * ───────────────────────────────────────────────────────────────────── */
const EVENT_SPEND_EXCLUDED_STATUSES = ["DRAFT", "REJECTED", "CANCELLED"];
const EVENT_SPEND_CATEGORIES = [...CSTEP_EXPENSE_CATEGORIES, UNCATEGORISED] as const;
const eventSpendCategoryLabel = (c: (typeof EVENT_SPEND_CATEGORIES)[number]) =>
  c === UNCATEGORISED ? "Not categorised yet" : CSTEP_EXPENSE_CATEGORY_LABEL[c];

router.get("/reports/event-spend", async (req: any, res: any) => {
  try {
    const workspaceId = req.workspaceObjectId;
    const event = String(req.query.event || "").trim();
    if (event && !mongoose.isValidObjectId(event)) return res.status(400).json({ error: "Unknown event" });

    const filter: any = {
      workspaceId,
      eventId: event ? new mongoose.Types.ObjectId(event) : { $exists: true, $ne: null },
      status: { $nin: EVENT_SPEND_EXCLUDED_STATUSES },
    };
    if (!isCstepAdmin(req)) {
      const uid = ownerId(req);
      const mine = mongoose.isValidObjectId(uid)
        ? await TravellerProfile.find({ workspaceId, financeUserId: new mongoose.Types.ObjectId(uid) }).select("_id").lean()
        : [];
      if (!mine.length) return res.status(403).json({ error: "Event spend is open to CSTEP Admin and Finance users" });
      filter.travelerProfileId = { $in: mine.map((t: any) => t._id) };
    }

    const docs: any[] = await CstepTravelRequest.find(filter).select("_id eventId eventCode eventName").lean();
    const requestIds = docs.map((d) => d._id);
    const [arrangements, settlements, lines, events] = await Promise.all([
      CstepArrangement.find({ workspaceId, requestId: { $in: requestIds } })
        .select("requestId arrangedType amount currency amountInr status")
        .lean(),
      CstepSettlement.find({ workspaceId, requestId: { $in: requestIds } }).select("_id requestId status totalCostOfTour perDiem").lean(),
      CstepSettlementLine.find({ workspaceId, requestId: { $in: requestIds } }).select("settlementId classification amountInr category").lean(),
      CstepEvent.find({ workspaceId, _id: { $in: [...new Set(docs.map((d) => String(d.eventId)))] } })
        .select("_id eventCode eventName")
        .lean(),
    ]);

    const settlementBy = new Map((settlements as any[]).map((s) => [String(s.requestId), s]));
    const arrangementsBy = new Map<string, any[]>();
    for (const a of arrangements as any[]) {
      if (!arrangementIsReal(a)) continue;
      const k = String(a.requestId);
      arrangementsBy.set(k, [...(arrangementsBy.get(k) || []), a]);
    }
    const linesBy = new Map<string, any[]>();
    for (const l of lines as any[]) {
      const k = String(l.settlementId);
      linesBy.set(k, [...(linesBy.get(k) || []), l]);
    }
    const cases: EventSpendCase[] = docs.map((d) => {
      const settlement = settlementBy.get(String(d._id));
      return {
        eventId: String(d.eventId),
        eventCode: d.eventCode,
        eventName: d.eventName,
        arrangements: arrangementsBy.get(String(d._id)) || [],
        settlement: settlement
          ? { status: settlement.status, totalCostOfTour: settlement.totalCostOfTour, perDiem: settlement.perDiem }
          : undefined,
        settlementLines: settlement ? linesBy.get(String(settlement._id)) || [] : [],
      };
    });
    const { rows, total } = buildEventSpendRows(
      cases,
      new Map((events as any[]).map((e) => [String(e._id), { eventCode: e.eventCode, eventName: e.eventName }])),
    );

    if (String(req.query.format || "") === "csv") {
      const line = (r: EventSpendRow) => [
        r.eventCode, r.eventName, r.cases, r.settledCases, r.provisionalCases,
        r.totalInr, r.settledInr, r.provisionalInr, r.cstepPaidInr, r.travellerPaidInr,
        ...EVENT_SPEND_CATEGORIES.map((c) => r.byCategory[c] || 0),
        r.unpricedBookings,
      ];
      await sendSheet(res, {
        format: "csv",
        filename: `cstep-event-spend-${istDate(new Date())}`,
        sheetName: "Event spend",
        columns: [
          "Event Code", "Event Name", "Cases", "Settled", "Provisional",
          "Total cost (INR)", "Settled (INR)", "Provisional (INR)", "CSTEP-paid (INR)", "Traveller-paid (INR)",
          ...EVENT_SPEND_CATEGORIES.map((c) => `${eventSpendCategoryLabel(c)} (INR)`),
          "Bookings without an INR rate",
        ],
        rows: [...rows.map(line), ...(rows.length ? [line(total)] : [])],
      });
      return;
    }
    res.json({ ok: true, rows, total });
  } catch (err: any) {
    console.error("[CSTEP event-spend GET]", err?.message);
    if (!res.headersSent) res.status(500).json({ error: err?.message || "Failed to build the event spend report" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /approver-report — the manager's My Team report. Same
 * { rows, counts } shape as GET /official-queue, scoped to the Approver
 * slot instead, and read-only.
 *
 * "My team" = travellers whose profile names the caller as approver
 * (TravellerProfile.tourApproverId), the same filter as GET /approvals. This
 * holds for a CSTEP Admin too: the report is about the caller's own team,
 * not the whole workspace.
 * Known caveat: the mapping is current, not historical. If a traveller's
 * approver changes, that traveller's whole history moves to the new
 * approver's Pending / Planned / Closed buckets. "Approved by me" is the
 * exception: it reads the approval log, so it stays with whoever approved.
 *
 * Buckets:
 *   pending      — APPROVER_PENDING_STATUSES (the caller's live to-do list:
 *                  requests and travel reports), never period-filtered
 *   approvedByMe — APPROVE / APPROVE_REPORT log entries whose actor is the
 *                  caller (latest one per request), by the
 *                  date of the approval. A row's status is its status now,
 *                  and it stays even if the traveller has left the team
 *   planned      — APPROVER_PLANNED_STATUSES, with the proposal's estimated
 *                  cost (a claim carries its stored totals instead)
 *   closed       — APPROVER_CLOSED_STATUSES, with the settlement's cost of
 *                  tour and amount claimed; a claim uses its stored totals
 *   rejected / cancelled
 * The team buckets other than pending are filtered by trip date, the same
 * rule as the Travel Register: departureDate, or the IST creation date when
 * there is none. Query: the Travel Register's period / anchor / from / to
 * (resolveRegisterPeriod), default the current FY. DRAFT and RETURNED are
 * with the traveller and belong to no bucket.
 * ───────────────────────────────────────────────────────────────────── */
// Pending = what waits on the Manager: a submitted request, or a submitted
// travel report (report approval). The same set as GET /approvals.
// A report approval counts as an approval too, so a report the Manager
// approves this period lists the trip under Approved by me.
const APPROVER_PENDING_STATUSES = APPROVER_QUEUE_STATUSES;
const APPROVER_REPORT_APPROVE_ACTIONS = ["APPROVE", "APPROVE_REPORT"];
const APPROVER_PLANNED_STATUSES = ["APPROVED", "OPTIONS_SENT", "ARRANGING", "ARRANGED", "REPORT_PENDING", "REPORT_SUBMITTED"];
// TRANSFERRED_TO_FINANCE counts as closed. The trip's settlement is final
// and only the payout is left. Leaving it out would hide the case from the
// manager for as long as it sits with Finance.
const APPROVER_CLOSED_STATUSES = ["TRANSFERRED_TO_FINANCE", "SETTLED", "REIMBURSED"];

/** The money columns of a My Team row. A claim's figures are its own stored
 * totals. A trip's come from its settlement (a settlement still VERIFYING
 * is provisional; settlementStatus says which). */
function approverReportAmounts(doc: any, settlement: any) {
  if (isClaimFormType(doc.formType)) {
    return {
      estimatedCost: null,
      costOfTour: null,
      amountClaimed: doc.claimTotals?.gross ?? null,
      claimNet: doc.claimTotals?.net ?? null,
      settlementStatus: settlement?.status ?? null,
    };
  }
  return {
    estimatedCost: doc.estimatedCost ?? null,
    costOfTour: settlement?.totalCostOfTour ?? null,
    amountClaimed: settlement?.amountClaimed ?? null,
    claimNet: null,
    settlementStatus: settlement?.status ?? null,
  };
}

router.get("/approver-report", async (req: any, res: any) => {
  try {
    const uid = ownerId(req);
    if (!req.workspaceObjectId || !mongoose.isValidObjectId(uid)) {
      return res.status(400).json({ error: "Missing workspace or user context" });
    }
    const me = new mongoose.Types.ObjectId(uid);
    const period = resolveRegisterPeriod(req.query, new Date());
    if ("error" in period) return res.status(400).json({ error: period.error });

    const team = await TravellerProfile.find({ workspaceId: req.workspaceObjectId, tourApproverId: me })
      .select("_id")
      .lean();
    const teamIds = (team as any[]).map((t) => t._id);

    const inPeriod = {
      $or: [
        { departureDate: { $gte: period.from, $lte: period.to } },
        {
          departureDate: { $in: [null, ""] },
          createdAt: {
            $gte: new Date(`${period.from}T00:00:00.000+05:30`),
            $lte: new Date(`${period.to}T23:59:59.999+05:30`),
          },
        },
      ],
    };
    const [pendingDocs, periodDocs, myApprovals] = await Promise.all([
      teamIds.length
        ? CstepTravelRequest.find({
            workspaceId: req.workspaceObjectId,
            travelerProfileId: { $in: teamIds },
            status: { $in: APPROVER_PENDING_STATUSES },
          })
            .sort({ createdAt: 1 })
            .lean()
        : [],
      teamIds.length
        ? CstepTravelRequest.find({
            workspaceId: req.workspaceObjectId,
            travelerProfileId: { $in: teamIds },
            status: { $in: [...APPROVER_PLANNED_STATUSES, ...APPROVER_CLOSED_STATUSES, "REJECTED", "CANCELLED"] },
            ...inPeriod,
          })
            .sort({ updatedAt: -1 })
            .lean()
        : [],
      CstepApproval.find({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        actor: me,
        action: { $in: APPROVER_REPORT_APPROVE_ACTIONS },
        at: {
          $gte: new Date(`${period.from}T00:00:00.000+05:30`).toISOString(),
          $lte: new Date(`${period.to}T23:59:59.999+05:30`).toISOString(),
        },
      })
        .select("entityId at")
        .lean(),
    ]);

    // The latest approval per request (a request returned and resubmitted
    // can be approved once only, but a later report approval would add one).
    const approvedAt = new Map<string, string>();
    for (const a of myApprovals as any[]) {
      const id = String(a.entityId);
      if (!approvedAt.has(id) || String(a.at) > approvedAt.get(id)!) approvedAt.set(id, String(a.at));
    }
    const loadedIds = new Set([...pendingDocs, ...periodDocs].map((d: any) => String(d._id)));
    const missingApproved = [...approvedAt.keys()].filter((id) => !loadedIds.has(id));
    const approvedOnlyDocs = missingApproved.length
      ? await CstepTravelRequest.find({ workspaceId: req.workspaceObjectId, _id: { $in: missingApproved } }).lean()
      : [];

    const allDocs = [...pendingDocs, ...periodDocs, ...approvedOnlyDocs] as any[];
    const byId = new Map(allDocs.map((d) => [String(d._id), d]));
    const settlements = byId.size
      ? await CstepSettlement.find({ workspaceId: req.workspaceObjectId, requestId: { $in: [...byId.keys()] } })
          .select("requestId status totalCostOfTour amountClaimed")
          .lean()
      : [];
    const settlementBy = new Map((settlements as any[]).map((s) => [String(s.requestId), s]));
    const named = new Map(
      (await withTravellerNames(req, [...byId.values()])).map((d: any) => [String(d._id), d]),
    );
    const row = (d: any) => {
      const id = String(d._id);
      return { ...named.get(id), amounts: approverReportAmounts(d, settlementBy.get(id)) };
    };

    const buckets = {
      pending: (pendingDocs as any[]).map(row),
      approvedByMe: [...approvedAt.entries()]
        .filter(([id]) => byId.has(id))
        .sort((a, b) => (a[1] < b[1] ? 1 : -1))
        .map(([id, at]) => ({ ...row(byId.get(id)), approvedAt: at })),
      planned: (periodDocs as any[]).filter((d) => APPROVER_PLANNED_STATUSES.includes(d.status)).map(row),
      closed: (periodDocs as any[]).filter((d) => APPROVER_CLOSED_STATUSES.includes(d.status)).map(row),
      rejected: (periodDocs as any[]).filter((d) => d.status === "REJECTED").map(row),
      cancelled: (periodDocs as any[]).filter((d) => d.status === "CANCELLED").map(row),
    };
    const counts = Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length]));

    res.json({
      ok: true,
      period: { kind: period.kind, from: period.from, to: period.to },
      teamSize: teamIds.length,
      buckets,
      counts,
    });
  } catch (err: any) {
    console.error("[CSTEP approver-report GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to build the team report" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /reports/travel-register — the finance team's Travel Register as an
 * .xlsx (layout + row rules: utils/cstepTravelRegister.ts). Read-only — every
 * query here is a find; nothing is opened, started or stamped.
 *
 * Who: a CSTEP Admin gets the whole workspace; a Finance user (financeUserId
 * on at least one traveller) gets only those travellers' trips — the same
 * scoping as GET /finance-queue — and an Approver (tourApproverId) gets their
 * team's, the same scoping as GET /approver-report. Anyone else is refused.
 *
 * Query: period=week|month|quarter|fy|custom (default fy), anchor=YYYY-MM-DD
 * (any day inside the wanted period; default today IST), from/to for custom
 * (max 24 months), includeDrafts=1 to add DRAFT trips (left out by default),
 * event=<CstepEvent id> to keep only the trips tagged to that event (#15 —
 * column S carries every trip's event). A trip falls in the period by its
 * departureDate — or, if it has none yet, by the IST date it was created.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/reports/travel-register", async (req: any, res: any) => {
  try {
    const admin = isCstepAdmin(req);
    let scopedTravellerIds: mongoose.Types.ObjectId[] | null = null;
    if (!admin) {
      // A Finance user gets the travellers they pay; an Approver gets the
      // travellers they approve for (their team). Someone in both slots
      // gets both sets.
      const uid = new mongoose.Types.ObjectId(ownerId(req));
      const mine = await TravellerProfile.find({
        workspaceId: req.workspaceObjectId,
        $or: [{ financeUserId: uid }, { tourApproverId: uid }],
      })
        .select("_id")
        .lean();
      if (mine.length === 0) {
        return res
          .status(403)
          .json({ error: "Only a CSTEP Admin, Finance user or Approver can export the Travel Register" });
      }
      scopedTravellerIds = (mine as any[]).map((t) => t._id);
    }

    const generatedAt = new Date();
    const period = resolveRegisterPeriod(req.query, generatedAt);
    if ("error" in period) return res.status(400).json({ error: period.error });
    const includeDrafts = ["1", "true"].includes(String(req.query.includeDrafts || "").toLowerCase());
    const eventFilter = String(req.query.event || "").trim();
    if (eventFilter && !mongoose.isValidObjectId(eventFilter)) return res.status(400).json({ error: "Unknown event" });

    const filter: any = {
      workspaceId: req.workspaceObjectId,
      $or: [
        { departureDate: { $gte: period.from, $lte: period.to } },
        {
          departureDate: { $in: [null, ""] },
          createdAt: {
            $gte: new Date(`${period.from}T00:00:00.000+05:30`),
            $lte: new Date(`${period.to}T23:59:59.999+05:30`),
          },
        },
      ],
    };
    if (!includeDrafts) filter.status = { $ne: "DRAFT" };
    if (scopedTravellerIds) filter.travelerProfileId = { $in: scopedTravellerIds };
    // Claims addition — Local Travel Claims are travel and belong in the
    // register; Expense Claims are not travel and stay out of it.
    filter.formType = { $ne: "EXPENSE_CLAIM" };
    if (eventFilter) filter.eventId = new mongoose.Types.ObjectId(eventFilter);

    const requests: any[] = await CstepTravelRequest.find(filter).lean();
    const requestIds = requests.map((r) => r._id);

    const [travellers, arrangements, settlements, lines, trail] = await Promise.all([
      TravellerProfile.find({
        _id: { $in: [...new Set(requests.map((r) => String(r.travelerProfileId)))] },
        workspaceId: req.workspaceObjectId,
      })
        .select("_id firstName lastName")
        .lean(),
      CstepArrangement.find({ workspaceId: req.workspaceObjectId, requestId: { $in: requestIds } })
        .sort({ createdAt: 1 })
        .lean(),
      CstepSettlement.find({ workspaceId: req.workspaceObjectId, requestId: { $in: requestIds } }).lean(),
      CstepSettlementLine.find({ workspaceId: req.workspaceObjectId, requestId: { $in: requestIds } })
        .sort({ createdAt: 1 })
        .lean(),
      CstepApproval.find({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: { $in: requestIds },
        action: { $in: ["SUBMIT", "RESUBMIT", "SUBMIT_REPORT"] },
      })
        .select("entityId action at")
        .lean(),
    ]);

    const legIds = (lines as any[]).filter((l) => l.source === "REPORT_LEG").map((l) => l.sourceId);
    const legs: any[] = legIds.length
      ? await CstepReportLeg.find({ workspaceId: req.workspaceObjectId, _id: { $in: legIds } })
          .select("_id fromLocation toLocation fromDate toDate")
          .lean()
      : [];

    const nameOf = new Map(
      (travellers as any[]).map((t) => [String(t._id), [t.firstName, t.lastName].filter(Boolean).join(" ").trim()]),
    );
    const legById = new Map(legs.map((l) => [String(l._id), l]));
    // Claims addition — a CLAIM_LINE settlement row's from/to/date come from
    // the claim line it was seeded from (travel line: route + date; food
    // line: date only), keyed by the line's own _id.
    const claimLegById = new Map<string, any>();
    for (const r of requests) {
      for (const l of r.travelLines || []) {
        claimLegById.set(String(l._id), { fromLocation: l.from, toLocation: l.to, fromDate: l.date, toDate: l.date });
      }
      for (const l of r.foodLines || []) claimLegById.set(String(l._id), { fromDate: l.date, toDate: l.date });
    }
    const group = <T,>(rows: T[], key: (r: T) => string) => {
      const m = new Map<string, T[]>();
      for (const r of rows) m.set(key(r), [...(m.get(key(r)) || []), r]);
      return m;
    };
    const arrangementsBy = group(arrangements as any[], (a) => String(a.requestId));
    const arrangementById = new Map((arrangements as any[]).map((a) => [String(a._id), a]));
    const linesBy = group(lines as any[], (l) => String(l.requestId));
    const settlementBy = new Map((settlements as any[]).map((s) => [String(s.requestId), s]));
    const latest = (entityId: string, actions: string[]) =>
      (trail as any[])
        .filter((t) => String(t.entityId) === entityId && actions.includes(t.action))
        .map((t) => String(t.at))
        .sort()
        .pop();

    const trips: RegisterTrip[] = requests.map((r) => {
      const id = String(r._id);
      const settlement = settlementBy.get(id);
      return {
        request: r,
        travellerName: nameOf.get(String(r.travelerProfileId)) || "",
        submittedAt: latest(id, ["SUBMIT", "RESUBMIT"]),
        reportSubmittedAt: latest(id, ["SUBMIT_REPORT"]),
        arrangements: (arrangementsBy.get(id) || []).filter(arrangementIsReal),
        settlement: settlement
          ? { status: settlement.status, perDiem: settlement.perDiem, totalCostOfTour: settlement.totalCostOfTour }
          : undefined,
        settlementLines: settlement
          ? (linesBy.get(id) || []).map((l: any) => ({
              source: l.source,
              mode: l.mode,
              description: l.description,
              amountInr: l.amountInr,
              classification: l.classification,
              arrangement: l.source === "ARRANGEMENT" ? arrangementById.get(String(l.sourceId)) : undefined,
              leg:
                l.source === "REPORT_LEG"
                  ? legById.get(String(l.sourceId))
                  : l.source === "CLAIM_LINE"
                    ? claimLegById.get(String(l.sourceId))
                    : undefined,
            }))
          : [],
      };
    });

    const { workbook } = buildTravelRegisterWorkbook(trips, period, generatedAt);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="cstep-travel-register-${period.fileTag}.xlsx"`);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition");
    await workbook.xlsx.write(res);
    return res.end();
  } catch (err: any) {
    console.error("[CSTEP travel-register GET]", err?.message);
    if (!res.headersSent) res.status(500).json({ error: err?.message || "Failed to build the Travel Register" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/start-review — marks that an approver has opened this
 * request. Idempotent: the first call logs START_REVIEW, later calls are a
 * no-op success. This log entry IS the "approver has started" signal that
 * disables traveller Withdraw above.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/start-review", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    // Same gate as approve: an Admin can't pull a managed request into review.
    const refusal = await callerApprovalRefusal(req, doc.travelerProfileId);
    if (refusal) return res.status(403).json({ error: refusal });
    if (doc.status !== "SUBMITTED") {
      return res.status(409).json({ error: "Only a submitted travel request can be reviewed" });
    }

    const already = await CstepApproval.exists({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      action: "START_REVIEW",
    });

    if (!already) {
      await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "APPROVER",
        actor: new mongoose.Types.ObjectId(ownerId(req)),
        action: "START_REVIEW",
        at: new Date().toISOString(),
      });
    }

    res.json({ ok: true, alreadyStarted: !!already });
  } catch (err: any) {
    console.error("[CSTEP requests start-review]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to start review" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/approve — approver-only, SUBMITTED → APPROVED.
 *
 * TOUR_PROPOSAL: issues the TIN (claimReference = "NNNN/MMYY" from the
 * workspace's TIN series — see issueApprovalReference) and opens the claim
 * file (CstepClaim, status CLAIM_IN_PROGRESS).
 *
 * EVENT_REQUEST (Event Request addition): its own EVR reference
 * ("EVR0001/1026", the EVR series) and no CstepClaim. An approved event goes
 * to fulfilment, not personal settlement, so there's nothing to claim
 * against — the reference is what the Travel Register's TIN column and the
 * vendor-payment import match it by. Everything else (permission check,
 * audit entry, response shape) is identical.
 *
 * The serial is taken inside the transaction: two approvals racing on the
 * same counter surface as a write conflict that withTransaction retries,
 * so each gets its own number. The unique {workspaceId, claimReference}
 * indexes stay as the backstop — a duplicate-key error (a reference that
 * already exists although the counter never issued it) burns that number
 * outside the transaction and the outer loop retries with the next one.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/approve", async (req: any, res: any) => {
  const session = await mongoose.startSession();
  const MAX_ATTEMPTS = 10;
  let responseRequest: any = null;
  let responseClaim: any = null;
  let claimReference = "";
  let approveEntryId: any = null;
  let issuedKey = "";

  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        issuedKey = "";
        await session.withTransaction(async () => {
          const doc = await CstepTravelRequest.findOne({
            _id: new mongoose.Types.ObjectId(req.params.id),
            workspaceId: req.workspaceObjectId,
          }).session(session);
          if (!doc) throw new CstepHttpError(404, "Travel request not found");
          const refusal = await callerApprovalRefusal(req, doc.travelerProfileId);
          if (refusal) throw new CstepHttpError(403, refusal);
          if (doc.status !== "SUBMITTED") {
            throw new CstepHttpError(409, "Only a submitted travel request can be approved");
          }

          const uid = ownerId(req);

          if (doc.formType === "EVENT_REQUEST") {
            const { ref, key } = await issueApprovalReference(req.workspaceObjectId, doc.formType, session);
            issuedKey = key;

            doc.status = "APPROVED";
            doc.claimReference = ref;
            await doc.save({ session });

            const approval = new CstepApproval({
              workspaceId: req.workspaceObjectId,
              entityType: "REQUEST",
              entityId: doc._id,
              stage: "APPROVER",
              actor: new mongoose.Types.ObjectId(uid),
              action: "APPROVE",
              at: new Date().toISOString(),
            });
            await approval.save({ session });
            approveEntryId = approval._id;

            responseRequest = doc.toObject();
            responseClaim = null;
            claimReference = ref;
            return;
          }

          // Claims addition — no TIN and no CstepClaim. The claim gets its own
          // reference on the request, and its settlement is seeded right here
          // (VERIFYING, per diem 0) from the claim's own lines, for the CSTEP
          // Admin to verify — there is no arrangement or report in between.
          if (isClaimFormType(doc.formType)) {
            const { ref, key } = await issueApprovalReference(req.workspaceObjectId, doc.formType, session);
            issuedKey = key;

            doc.status = "APPROVED";
            doc.claimReference = ref;
            await doc.save({ session });

            const settlement = new CstepSettlement({
              workspaceId: req.workspaceObjectId,
              requestId: doc._id,
              status: "VERIFYING",
              perDiem: { days: 0, rate: 0, currency: "INR", amountInr: 0, computedDays: 0 },
              buckets: { airRailBus: 0, perDiem: 0, boardingLodging: 0, cab: 0, other: 0 },
              totalCostOfTour: 0,
              amountClaimed: 0,
              advanceTaken: Number(doc.advanceTaken) || 0,
              startedBy: new mongoose.Types.ObjectId(uid),
              startedAt: new Date(),
            });
            const seedRows = buildClaimSettlementLines(doc).map((row) => ({
              ...row,
              // Reduce-only ceiling: the figure the line arrives with.
              claimedAmountInr: row.amountInr,
              workspaceId: req.workspaceObjectId,
              settlementId: settlement._id,
              requestId: doc._id,
              createdBy: new mongoose.Types.ObjectId(uid),
            }));
            applySettlementTotals(settlement, seedRows, doc);
            await settlement.save({ session });
            if (seedRows.length > 0) await CstepSettlementLine.insertMany(seedRows, { session });

            const approval = new CstepApproval({
              workspaceId: req.workspaceObjectId,
              entityType: "REQUEST",
              entityId: doc._id,
              stage: "APPROVER",
              actor: new mongoose.Types.ObjectId(uid),
              action: "APPROVE",
              at: new Date().toISOString(),
            });
            await approval.save({ session });
            approveEntryId = approval._id;

            claimReference = ref;
            responseRequest = doc.toObject();
            responseClaim = null;
            return;
          }

          const { ref, key } = await issueApprovalReference(req.workspaceObjectId, doc.formType, session);
          issuedKey = key;

          doc.status = "APPROVED";
          doc.claimReference = ref;
          await doc.save({ session });

          const claim = new CstepClaim({
            workspaceId: req.workspaceObjectId,
            travelerProfileId: doc.travelerProfileId,
            travelRequestId: doc._id,
            claimReference: ref,
            type: doc.type,
            status: "CLAIM_IN_PROGRESS",
            createdBy: new mongoose.Types.ObjectId(uid),
          });
          await claim.save({ session });

          const approval = new CstepApproval({
            workspaceId: req.workspaceObjectId,
            entityType: "REQUEST",
            entityId: doc._id,
            stage: "APPROVER",
            actor: new mongoose.Types.ObjectId(uid),
            action: "APPROVE",
            at: new Date().toISOString(),
          });
          await approval.save({ session });
          approveEntryId = approval._id;

          claimReference = ref;
          responseRequest = doc.toObject();
          responseClaim = claim.toObject();
        });

        break; // transaction committed — done
      } catch (err: any) {
        if (err instanceof CstepHttpError) throw err;
        const isDupKey = err?.code === 11000 || /E11000/.test(String(err?.message || ""));
        if (!isDupKey || attempt === MAX_ATTEMPTS) throw err;
        // The reference already exists although the counter never issued
        // it. The aborted transaction rolled the increment back, so burn
        // that number outside it — the next attempt proposes the one after.
        if (issuedKey) await Counter.findByIdAndUpdate(issuedKey, { $inc: { seq: 1 } });
      }
    }

    // After the commit, never inside the transaction: a retried attempt's
    // entry was rolled back, so only the committed attempt's entry notifies.
    // A claim's APPROVED email does not go to the Official, who has no part
    // in a claim: its next step is the CSTEP Admin's verification, so the
    // Admin addresses (notification settings) hear CLAIM_APPROVED instead.
    if (!isClaimFormType(responseRequest?.formType)) {
      await notifyCstep("APPROVED", responseRequest, { logEntryId: approveEntryId });
    } else {
      await notifyCstep("CLAIM_APPROVED", responseRequest, { logEntryId: approveEntryId });
    }

    res.json({ ok: true, request: responseRequest, claim: responseClaim, claimReference });
  } catch (err: any) {
    if (err instanceof CstepHttpError) {
      return res.status(err.status).json({ error: err.message });
    }
    console.error("[CSTEP requests approve]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to approve travel request" });
  } finally {
    session.endSession();
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Reference series — CSTEP Admin only. utils/cstepSequence.ts owns the
 * counters; these two routes only read them and seed a starting number.
 * The Numbering settings screen (pages/cstep/NumberingSettings.tsx) drives
 * both.
 *
 * GET /sequences — the next number each series will issue: TIN / LTC / EXP / EVR
 * for the current IST financial year (or ?fy=<startYear>), VENDOR and
 * TALLY (continuous). Each FY series also carries `upcoming` — the next
 * number of the following financial year — and the response carries the
 * 20 most recent changes (CstepSequenceChange).
 *
 * PUT /sequences/:series — { startNumber, fyStartYear? } makes startNumber
 * the series' NEXT number. Forward-only: it can raise the next number,
 * never lower it — a start below what the series would already issue is
 * refused 409 with nothing changed; the exact current next number is a
 * no-op success. fyStartYear (TIN/LTC/EXP/EVR only) defaults to the
 * current IST financial year and may be a later one, so a year's start can
 * be set before that year begins. A change that moved the counter writes
 * one CstepSequenceChange row (who, when, series, FY, old next → new).
 * ───────────────────────────────────────────────────────────────────── */
const SEQUENCE_CHANGES_SHOWN = 20;

router.get("/sequences", async (req: any, res: any) => {
  try {
    if (!isCstepAdmin(req)) return res.status(403).json({ error: "Only a CSTEP Admin can view reference series" });
    const fyRaw = req.query?.fy;
    const currentFy = cstepFyStartYear();
    const fyStartYear = fyRaw === undefined ? currentFy : Number(fyRaw);
    if (!Number.isInteger(fyStartYear) || fyStartYear < 2000 || fyStartYear > 2100) {
      return res.status(400).json({ error: "fy must be a financial-year start year, e.g. 2026" });
    }
    const series = await Promise.all(
      CSTEP_SERIES.map(async (s) => {
        const { next } = await peekCstepSerial(req.workspaceObjectId, s, { fyStartYear });
        if (!isFySeries(s)) return { series: s, next, fyStartYear: null };
        const upcoming = await peekCstepSerial(req.workspaceObjectId, s, { fyStartYear: fyStartYear + 1 });
        return { series: s, next, fyStartYear, upcoming: { fyStartYear: fyStartYear + 1, next: upcoming.next } };
      }),
    );
    const changes = await CstepSequenceChange.find({ workspaceId: req.workspaceObjectId })
      .sort({ changedAt: -1 })
      .limit(SEQUENCE_CHANGES_SHOWN)
      .populate("changedBy", "firstName lastName name email")
      .lean();
    const nameOf = (u: any): string | undefined =>
      u && typeof u === "object"
        ? u.name || [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || undefined
        : undefined;
    res.json({
      ok: true,
      currentFyStartYear: currentFy,
      series,
      changes: changes.map((c: any) => ({
        _id: String(c._id),
        series: c.series,
        fyStartYear: c.fyStartYear ?? null,
        oldNext: c.oldNext,
        newNext: c.newNext,
        changedBy: String(c.changedBy?._id || c.changedBy),
        changedByName: nameOf(c.changedBy),
        changedAt: c.changedAt,
      })),
    });
  } catch (err: any) {
    console.error("[CSTEP sequences GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to read reference series" });
  }
});

router.put("/sequences/:series", async (req: any, res: any) => {
  try {
    if (!isCstepAdmin(req)) return res.status(403).json({ error: "Only a CSTEP Admin can set a reference series" });
    const series = String(req.params.series || "").toUpperCase() as CstepSeries;
    if (!CSTEP_SERIES.includes(series)) {
      return res.status(400).json({ error: `series must be one of ${CSTEP_SERIES.join(", ")}` });
    }
    const startNumber = Number(req.body?.startNumber);
    if (!Number.isInteger(startNumber) || startNumber < 1) {
      return res.status(400).json({ error: "startNumber must be a whole number, 1 or more" });
    }
    let fyStartYear: number | undefined;
    if (isFySeries(series)) {
      const current = cstepFyStartYear();
      fyStartYear = req.body?.fyStartYear === undefined ? current : Number(req.body.fyStartYear);
      if (!Number.isInteger(fyStartYear) || fyStartYear < current) {
        return res.status(400).json({ error: "fyStartYear must be the current financial year or a later one" });
      }
    } else if (req.body?.fyStartYear !== undefined) {
      return res.status(400).json({ error: `The ${series} series does not reset by financial year` });
    }

    const result = await seedCstepSerial(req.workspaceObjectId, series, startNumber, { fyStartYear });
    if (!result.ok) {
      return res.status(409).json({
        error: `The ${series} series already issues ${result.next} next — a start can only raise it, never lower it`,
        next: result.next,
      });
    }

    const changed = result.prevNext !== result.next;
    if (changed) {
      await CstepSequenceChange.create({
        workspaceId: req.workspaceObjectId,
        series,
        fyStartYear: fyStartYear ?? null,
        oldNext: result.prevNext,
        newNext: result.next,
        changedBy: ownerId(req),
      });
      console.info(
        `[CSTEP sequences PUT] ws=${String(req.workspaceObjectId)} by=${ownerId(req)} ` +
          `${series}${fyStartYear !== undefined ? ` FY${fyStartYear}` : ""} next ${result.prevNext}→${result.next}`,
      );
    }

    res.json({ ok: true, series, next: result.next, previousNext: result.prevNext, changed, fyStartYear: fyStartYear ?? null });
  } catch (err: any) {
    console.error("[CSTEP sequences PUT]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to set the reference series" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/return — approver-only, SUBMITTED → RETURNED. reason
 * is mandatory.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/return", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanActOnTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Tour Approver or a CSTEP Admin can perform this action" });
    }
    if (doc.status !== "SUBMITTED") {
      return res.status(409).json({ error: "Only a submitted travel request can be returned" });
    }

    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ error: "reason is required" });

    doc.status = "RETURNED";
    await doc.save();

    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "APPROVER",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "RETURN",
      comment: reason,
      at: new Date().toISOString(),
    });
    await notifyCstep("RETURN", doc, { logEntryId: entry._id, reason });

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests return]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to return travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/reject — approver-only, SUBMITTED → REJECTED
 * (terminal). Distinct from /return: return = "fix and resubmit", reject =
 * "denied, closed" — nothing reopens a rejected request. reason is
 * mandatory. No TIN or claim exists yet at SUBMITTED, so there is nothing
 * else to close.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/reject", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanActOnTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Tour Approver or a CSTEP Admin can perform this action" });
    }
    if (doc.status !== "SUBMITTED") {
      return res.status(409).json({ error: "Only a submitted travel request can be rejected" });
    }

    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ error: "reason is required" });

    doc.status = "REJECTED";
    await doc.save();

    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "APPROVER",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "REJECT",
      comment: reason,
      at: new Date().toISOString(),
    });
    await notifyCstep("REJECTED", doc, { logEntryId: entry._id, reason });

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests reject]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to reject travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Step 3 — Arrangement stage. After APPROVED, the request moves through
 * ARRANGING (Official arranging requirements) to ARRANGED (done, awaiting
 * the traveller's post-trip report — Step 4, later). The traveller's
 * original CstepTravelRequest is NEVER overwritten by any of this — every
 * route below only ever reads it and writes to the separate
 * CstepArrangement collection alongside it.
 * ───────────────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────────────
 * GET /fx-rate?base=USD&quote=INR — live exchange-rate PRE-FILL for the
 * arrangement Amount column. Auth + workspace scoped (mounted under the
 * same authenticated router as the rest of this file) but not otherwise
 * gated to CSTEP Admin/Official — any signed-in caller editing an
 * arrangement row may look up a rate. Never fails hard: on any error
 * (missing key, network, rate-limit, malformed response) responds with
 * { ok: true, rate: null } so the frontend always falls back to manual
 * entry instead of blocking arranging.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/fx-rate", async (req: any, res: any) => {
  try {
    const base = String(req.query?.base || "").trim().toUpperCase();
    const quote = String(req.query?.quote || "INR").trim().toUpperCase();
    if (!base) return res.status(400).json({ error: "base is required" });

    const result = await getLiveRate(base, quote);
    if (!result) return res.json({ ok: true, rate: null });

    res.json({ ok: true, rate: result.rate, date: result.date, source: "LIVE" });
  } catch (err: any) {
    console.error("[CSTEP fx-rate GET]", err?.message);
    res.json({ ok: true, rate: null });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /cities?q= — city suggestions for the CSTEP city / location fields
 * (tour legs, event location, report legs, Event Master). A hybrid
 * (services/cstepCitySearch.ts): the local city catalogue the SBT hotel
 * search reads plus the CSTEP city cache, from the FIRST character; Google
 * Places only when that is thin and 2+ characters are typed, its cities
 * cached for next time (CSTEP's cache only — SBT's catalogue is never
 * written). SBT's /sbt/hotels/cities keeps its own 2-letter floor.
 * Suggestions only: the fields stay free text, so a city nobody knows never
 * blocks a form. A failed lookup answers an empty list.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/cities", async (req: any, res: any) => {
  const q = String(req.query?.q || "").trim().slice(0, 80);
  if (!q) return res.json({ ok: true, results: [] });
  try {
    const sessionKey = String(req.user?._id || req.user?.id || req.user?.sub || req.ip || "");
    res.json({ ok: true, results: await searchCstepCities(q, { sessionKey }) });
  } catch (err: any) {
    console.error("[CSTEP cities GET]", err?.message);
    res.json({ ok: true, results: [] });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/start-arranging — Official/Admin opens an APPROVED
 * request for arranging: APPROVED -> ARRANGING, seeds the REQUESTED
 * arrangement rows if not already seeded, logs START_ARRANGING. Idempotent
 * like start-review: re-opening an already-ARRANGING request is a no-op on
 * both the status transition and the audit log (seeding is checked
 * separately and also never repeats), so this can be folded into "first
 * open" the same way start-review is.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/start-arranging", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (isClaimFormType(doc.formType)) {
      return res.status(409).json({ error: "A claim has no arrangement stage" });
    }
    if (doc.status !== "APPROVED" && doc.status !== "ARRANGING") {
      return res.status(409).json({ error: "Only an approved (or already-arranging) travel request can be opened for arranging" });
    }

    const uid = ownerId(req);

    if (doc.status === "APPROVED") {
      doc.status = "ARRANGING";
      await doc.save();

      await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "OFFICIAL",
        actor: new mongoose.Types.ObjectId(uid),
        action: "START_ARRANGING",
        ...adminOverrideMark(req),
        at: new Date().toISOString(),
      });
    }

    await seedArrangementsOnce(req, doc, uid);

    const arrangements = await CstepArrangement.find({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    })
      .sort({ createdAt: 1 })
      .lean();

    res.json({ ok: true, request: doc.toObject(), arrangements });
  } catch (err: any) {
    console.error("[CSTEP requests start-arranging]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to start arranging travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /requests/:id/arrangements/:lineId — Official/Admin sets a service
 * line's arrangedType (may differ from requestedType — that original value
 * is never changed) and/or details, and/or marks it ARRANGED/PENDING. Logs
 * ARRANGE_SERVICE with the before/after (requested vs arranged) so the
 * change is auditable. Only while the request is ARRANGING.
 * ───────────────────────────────────────────────────────────────────── */
router.patch("/requests/:id/arrangements/:lineId", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    // Past ARRANGING, a line an OPEN change request names is reopened for
    // the Official to record the cancel / rebook (see Change requests below).
    const reopenedForChange = doc.status !== "ARRANGING" && (await lineOpenForChange(req, doc, req.params.lineId));
    if (doc.status !== "ARRANGING" && !reopenedForChange) {
      return res.status(409).json({ error: "Only a request currently being arranged can have its service lines updated" });
    }

    if (!mongoose.Types.ObjectId.isValid(req.params.lineId)) {
      return res.status(400).json({ error: "Invalid arrangement line id" });
    }
    const line = await CstepArrangement.findOne({
      _id: req.params.lineId,
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    });
    if (!line) return res.status(404).json({ error: "Arrangement line not found" });

    const before = { arrangedType: line.arrangedType, details: line.details, status: line.status };
    const body = req.body || {};

    const touchesMoney = ["currency", "amount", "exchangeRate", "rateDate", "rateSource"].some((k) => k in body);
    // Module D — a cancelled booking (credit note recorded) stays as it was.
    if (line.cancelled && (touchesMoney || "vendorId" in body || "arrangedType" in body)) {
      return res.status(409).json({ error: "This booking is cancelled with a credit note — its amount and vendor stay as booked" });
    }
    // Module D — a rebooking never overwrites the original fare: its extra
    // charge is its own line (POST /arrangements with the changeRequestId).
    if (
      reopenedForChange &&
      touchesMoney &&
      (await CstepChangeRequest.exists({
        workspaceId: req.workspaceObjectId,
        travelRequestId: doc._id,
        arrangementId: line._id,
        status: "OPEN",
        kind: "REBOOK",
      }))
    ) {
      return res.status(409).json({ error: "Record the rebooking's charge as its own line — the original fare stays as booked" });
    }

    const vendorResult = await resolveArrangementVendor(req, body, line);
    if ("error" in vendorResult) return res.status(vendorResult.status).json({ error: vendorResult.error });
    // A paid line is locked to the vendor and amount it was paid on — the
    // payables, Travel Register and Tally export all read them — so changing
    // either means marking it unpaid first.
    const paidLocked = line.paymentStatus === "PAID";
    if (paidLocked && vendorResult.touched) {
      return res.status(409).json({ error: "This line's vendor is marked paid — mark it unpaid before changing the vendor" });
    }
    if (vendorResult.touched) {
      line.vendorId = vendorResult.fields.vendorId;
      line.vendorCode = vendorResult.fields.vendorCode;
      line.vendorName = vendorResult.fields.vendorName;
    }

    if ("arrangedType" in body) {
      if (!CSTEP_SERVICE_TYPES.includes(body.arrangedType)) {
        return res.status(400).json({ error: "arrangedType is not a recognized service type" });
      }
      line.arrangedType = body.arrangedType;
    }
    if ("details" in body) {
      line.details = String(body.details || "").trim() || undefined;
    }
    // Route (2026-12-20) — the line's own leg, editable by the Desk.
    if ("direction" in body) {
      const d = body.direction == null || body.direction === "" ? undefined : body.direction;
      if (d !== undefined && d !== "ONWARD" && d !== "RETURN") return res.status(400).json({ error: "direction must be ONWARD or RETURN" });
      line.direction = d;
    }
    for (const k of ["fromLocation", "toLocation"] as const) {
      if (k in body) line[k] = cleanStr(body[k]);
    }
    if ("travelDate" in body) {
      const v = cleanStr(body.travelDate);
      if (v && !isValidDateStr(v)) return res.status(400).json({ error: "travelDate is invalid" });
      line.travelDate = v;
    }
    if ("travelTime" in body) {
      const v = cleanStr(body.travelTime);
      if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) return res.status(400).json({ error: "travelTime must be HH:MM" });
      line.travelTime = v;
    }
    if ("flightNo" in body) {
      const v = cleanStr(body.flightNo);
      if (v && v.length > 40) return res.status(400).json({ error: "flightNo is too long" });
      line.flightNo = v;
    }
    // HOTEL lines (2026-12-21): the hotel booked and its check-out day.
    if ("hotelName" in body) {
      const v = cleanStr(body.hotelName);
      if (v && v.length > 120) return res.status(400).json({ error: "hotelName is too long" });
      line.hotelName = v;
    }
    if ("checkOutDate" in body) {
      const v = cleanStr(body.checkOutDate);
      if (v && !isValidDateStr(v)) return res.status(400).json({ error: "checkOutDate is invalid" });
      line.checkOutDate = v;
    }
    if ("status" in body) {
      if (body.status !== "PENDING" && body.status !== "ARRANGED") {
        return res.status(400).json({ error: "status must be PENDING or ARRANGED" });
      }
      line.status = body.status;
      if (body.status === "ARRANGED") {
        line.arrangedBy = new mongoose.Types.ObjectId(ownerId(req));
        line.arrangedAt = new Date();
      } else {
        line.arrangedBy = undefined;
        line.arrangedAt = undefined;
      }
    }

    // Amount + currency addition — only touches these fields when the
    // caller's body actually included at least one of them; frozen here,
    // never recomputed on read.
    const amountResult = computeArrangementAmountFields(body);
    if (!amountResult.ok) return res.status(400).json({ error: amountResult.error });
    if (
      paidLocked &&
      amountResult.touched &&
      (amountResult.fields.amount !== line.amount || (amountResult.fields.currency || "INR") !== (line.currency || "INR"))
    ) {
      return res.status(409).json({ error: "This line's vendor is marked paid — mark it unpaid before changing the amount" });
    }
    if (amountResult.touched) {
      line.currency = amountResult.fields.currency;
      line.amount = amountResult.fields.amount;
      line.exchangeRate = amountResult.fields.exchangeRate;
      line.rateDate = amountResult.fields.rateDate;
      line.rateSource = amountResult.fields.rateSource;
      line.amountInr = amountResult.fields.amountInr;
    }
    // Item 6 — a personal deviation reads the booked fare: re-compute its excess.
    const deviationNote = amountResult.touched ? refreshDeviation(line) : null;

    await line.save();

    const requestedLabel = line.requestedType || "(added, no original request)";
    const amountLabel = amountResult.touched
      ? line.amount !== undefined
        ? ` | Amount: ${line.amount} ${line.currency}${line.amountInr !== undefined ? ` (₹${line.amountInr})` : ""}`
        : " | Amount: cleared"
      : "";
    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "ARRANGE_SERVICE",
      ...adminOverrideMark(req),
      comment:
        (reopenedForChange ? "Change request — " : "") +
        `Requested: ${requestedLabel} -> Arranged: ${before.arrangedType} => ${line.arrangedType}` +
        (line.details ? ` — ${line.details}` : "") +
        (["direction", "fromLocation", "toLocation", "travelDate", "travelTime", "flightNo"].some((k) => k in body)
          ? ` | Route: ${line.direction ? (line.direction === "RETURN" ? "Return " : "Onward ") : ""}${[line.fromLocation, line.toLocation].filter(Boolean).join(" -> ") || "—"}${line.travelDate ? ` on ${line.travelDate}` : ""}${line.travelTime ? ` ${line.travelTime}` : ""}${line.flightNo ? ` | Flight: ${line.flightNo}` : ""}`
          : "") +
        (["hotelName", "checkOutDate"].some((k) => k in body)
          ? ` | Hotel: ${line.hotelName || "—"}${line.travelDate ? ` ${line.travelDate}` : ""}${line.checkOutDate ? ` to ${line.checkOutDate}` : ""}`
          : "") +
        ` [${line.status}]` +
        amountLabel +
        (vendorResult.touched
          ? line.vendorId
            ? ` | Vendor: ${line.vendorCode} ${line.vendorName}`
            : " | Vendor: cleared"
          : "") +
        (deviationNote || ""),
      at: new Date().toISOString(),
    });

    res.json({ ok: true, line: line.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests arrangements PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update arrangement line" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/arrangements — Official/Admin adds a new ADDED
 * service line (not on the traveller's original form — Forex, Stationery,
 * etc.). Logs ADD_SERVICE. Only while the request is ARRANGING.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/arrangements", reportAttachmentMw, async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    // Module D — past ARRANGING, a line can still be added as a rebooking's
    // additional charge, against an OPEN REBOOK change request: its own
    // line, so the original booking keeps its fare.
    const body = req.body || {};
    let rebook: any = null;
    if (body.changeRequestId !== undefined && body.changeRequestId !== null && body.changeRequestId !== "") {
      if (!mongoose.isValidObjectId(String(body.changeRequestId))) return res.status(400).json({ error: "Invalid change request id" });
      rebook = await CstepChangeRequest.findOne({ _id: body.changeRequestId, workspaceId: req.workspaceObjectId, travelRequestId: doc._id }).lean();
      if (!rebook) return res.status(404).json({ error: "Change request not found on this request" });
      if (rebook.kind !== "REBOOK" || rebook.status !== "OPEN" || !(await lineOpenForChange(req, doc, rebook.arrangementId))) {
        return res.status(409).json({ error: "A rebooking charge is added against an open rebook request" });
      }
    } else if (doc.status !== "ARRANGING") {
      return res.status(409).json({ error: "Only a request currently being arranged can have services added" });
    }
    const original: any = rebook
      ? await CstepArrangement.findOne({ _id: rebook.arrangementId, workspaceId: req.workspaceObjectId, requestId: doc._id }).lean()
      : null;
    if (rebook && !original) return res.status(404).json({ error: "The booking being rebooked is not on this request" });

    const arrangedType = rebook ? body.arrangedType || original.arrangedType : body.arrangedType;
    if (!CSTEP_SERVICE_TYPES.includes(arrangedType)) {
      return res.status(400).json({ error: "arrangedType is required and must be a recognized service type" });
    }
    const typedDetails = String(body.details || "").trim();
    const details = rebook
      ? `Rebooking charge — ${SERVICE_LABEL[original.arrangedType] || original.arrangedType}${original.details ? ` ${original.details}` : ""}${typedDetails ? `: ${typedDetails}` : ""}`
      : typedDetails;
    const uid = ownerId(req);

    const amountResult = computeArrangementAmountFields(body);
    if (!amountResult.ok) return res.status(400).json({ error: amountResult.error });
    if (rebook) {
      // It reaches the vendor Tally, so it needs a real INR amount and the
      // vendor it is paid to.
      if (!(Number(amountResult.fields.amount) > 0)) return res.status(400).json({ error: "amount must be more than 0" });
      if (!(Number(amountResult.fields.amountInr) > 0)) {
        return res.status(400).json({ error: `exchangeRate is required for an amount in ${amountResult.fields.currency}` });
      }
      if (!String(body.vendorId || "").trim()) return res.status(400).json({ error: "Choose the vendor for the rebooking charge" });
    }
    const vendorResult = await resolveArrangementVendor(req, body);
    if ("error" in vendorResult) return res.status(vendorResult.status).json({ error: vendorResult.error });
    const vendorFields = vendorResult.touched && vendorResult.fields.vendorId ? vendorResult.fields : {};

    const file = req.file;
    const attachment =
      file && file.buffer
        ? await storeRequestAttachment(req, doc, file, REPORT_DOCUMENT_TYPE_BY_MODE[arrangedType as CstepServiceType] || "OTHER", `cstep/arrangements/${req.workspaceObjectId}/${doc._id}`)
        : null;

    const line = await CstepArrangement.create({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      source: "ADDED",
      arrangedType,
      details: details || undefined,
      status: rebook ? "ARRANGED" : "PENDING",
      ...(rebook ? { arrangedBy: new mongoose.Types.ObjectId(uid), arrangedAt: new Date(), changeRequestId: rebook._id } : {}),
      createdBy: new mongoose.Types.ObjectId(uid),
      addedByRole: await arrangerRole(req, doc.travelerProfileId),
      ...(amountResult.touched ? amountResult.fields : {}),
      ...vendorFields,
      ...(attachment ? { attachmentIds: [attachment._id] } : {}),
    });
    if (rebook) await markPacketStale(req.workspaceObjectId, doc._id);

    const amountLabel =
      amountResult.touched && amountResult.fields.amount !== undefined
        ? ` | Amount: ${amountResult.fields.amount} ${amountResult.fields.currency}${
            amountResult.fields.amountInr !== undefined ? ` (₹${amountResult.fields.amountInr})` : ""
          }`
        : "";
    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(uid),
      action: "ADD_SERVICE",
      ...adminOverrideMark(req),
      comment:
        (rebook ? "Rebooking charge: " : "") +
        `Added ${arrangedType}${details ? ` — ${details}` : ""}` +
        amountLabel +
        (line.vendorId ? ` | Vendor: ${line.vendorCode} ${line.vendorName}` : ""),
      at: new Date().toISOString(),
    });

    res.status(201).json({ ok: true, line: line.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests arrangements POST]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to add arrangement line" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /requests/:id/vendor-options — the active vendors an arrangement line
 * can be booked with, for the vendor select on the ledger. Same authority as
 * the arrangement edits themselves (this traveller's Official user or a
 * CSTEP Admin) — the Vendor Master page itself stays Admin/Finance only,
 * this is just the pick-list. Only while ARRANGING.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/requests/:id/vendor-options", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    const reopened =
      CHANGEABLE_STATUSES.has(doc.status) &&
      !!(await CstepChangeRequest.exists({ workspaceId: req.workspaceObjectId, travelRequestId: doc._id, status: "OPEN" }));
    // Module C — and while the Desk verifies a submitted report, for a
    // company-paid expense it adds there (POST /settlement/lines).
    const verifying =
      doc.status === "REPORT_SUBMITTED" &&
      !!(await CstepSettlement.exists({ workspaceId: req.workspaceObjectId, requestId: doc._id, status: "VERIFYING" }));
    if (doc.status !== "ARRANGING" && !reopened && !verifying) {
      return res.status(409).json({ error: "Vendors are chosen while the request is being arranged" });
    }
    const [vendors, types] = await Promise.all([
      CstepVendor.find({ workspaceId: req.workspaceObjectId, isActive: true })
        .select("_id vendorCode name city vendorTypeId")
        .sort({ name: 1 })
        .lean(),
      CstepVendorType.find({ workspaceId: req.workspaceObjectId }).select("_id name").lean(),
    ]);
    const typeName = new Map((types as any[]).map((t) => [String(t._id), t.name]));
    res.json({
      ok: true,
      vendors: (vendors as any[]).map((v) => ({
        _id: v._id,
        vendorCode: v.vendorCode,
        name: v.name,
        city: v.city || "",
        vendorTypeName: typeName.get(String(v.vendorTypeId)) || "",
      })),
    });
  } catch (err: any) {
    console.error("[CSTEP requests vendor-options]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load vendors" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /requests/:id/arrangements/:lineId/payment — this traveller's
 * Official or Finance user, or a CSTEP Admin, marks an arrangement line's
 * vendor paid (or back to unpaid). From ARRANGING onwards — the Official
 * records it at the arrange step — and only on a line that already has a
 * vendor. Body: { paymentStatus: "PAID" | "UNPAID",
 * paymentRef?, vendorInvoiceNo?, paidAt? ("YYYY-MM-DD", defaults to today;
 * never in the future) }. PAID stamps paidAt/paidBy/paymentRef/
 * vendorInvoiceNo with paymentSource MANUAL; UNPAID clears them. Every change is logged as VENDOR_PAYMENT,
 * the way ARRANGE_SERVICE logs a line edit.
 * ───────────────────────────────────────────────────────────────────── */
router.patch("/requests/:id/arrangements/:lineId/payment", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    const refusal = await callerPaymentRefusal(req, doc.travelerProfileId);
    if (refusal) return res.status(403).json({ error: refusal });
    if (isClaimFormType(doc.formType) || !VENDOR_PAYABLE_STATUSES.has(doc.status)) {
      return res.status(409).json({ error: "A vendor payment can be recorded once the request is being arranged" });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.lineId)) {
      return res.status(400).json({ error: "Invalid arrangement line id" });
    }
    const line = await CstepArrangement.findOne({
      _id: req.params.lineId,
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    });
    if (!line) return res.status(404).json({ error: "Arrangement line not found" });
    if (!line.vendorId) {
      return res.status(409).json({ error: "Choose a vendor for this line before recording a payment" });
    }

    const body = req.body || {};
    const next = body.paymentStatus;
    if (next !== "PAID" && next !== "UNPAID") {
      return res.status(400).json({ error: "paymentStatus must be PAID or UNPAID" });
    }
    // A payment is recorded against a real figure — the payables, Travel
    // Register and Tally export all read amountInr off the line.
    const amountGap = next === "PAID" ? arrangementAmountGap(line) : null;
    if (amountGap) {
      return res.status(409).json({
        error: `${SERVICE_LABEL[line.arrangedType] || line.arrangedType} — ${line.vendorName || line.vendorCode} on ${
          doc.claimReference || "this request"
        } ${amountGap} — enter the amount before marking it paid`,
      });
    }
    const paymentRef = String(body.paymentRef ?? "").trim();
    if (paymentRef.length > 100) return res.status(400).json({ error: "Payment reference is too long (100 characters max)" });
    const vendorInvoiceNo = String(body.vendorInvoiceNo ?? "").trim();
    if (vendorInvoiceNo.length > 100) return res.status(400).json({ error: "Vendor invoice no. is too long (100 characters max)" });

    let paidAt = new Date();
    if (next === "PAID" && body.paidAt) {
      const s = String(body.paidAt).trim();
      // Midday IST, so the calendar date never slips across a timezone.
      const parsed = new Date(`${s}T12:00:00+05:30`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ error: "paidAt must be a date (YYYY-MM-DD)" });
      }
      if (s > istDate(new Date())) {
        return res.status(400).json({ error: "The payment date can't be in the future" });
      }
      paidAt = parsed;
    }

    // Module D — a credit note against an unpaid booking: it is paid net,
    // and a full credit leaves nothing owed. Once a credit note was recorded
    // against a paid booking, the payment stays recorded (the note's own
    // Tally voucher nets it).
    if (next === "PAID" && line.cancelled && !line.creditAgainstPaid && money2(line.amountInr) - money2(line.creditInr) <= 0) {
      return res.status(409).json({ error: "This booking is cancelled with a full credit note — nothing is owed to the vendor" });
    }
    if (next === "UNPAID" && line.creditNoteId && line.creditAgainstPaid) {
      return res.status(409).json({ error: "A credit note was recorded against this payment — it can't be marked unpaid" });
    }

    const before = line.paymentStatus || "UNPAID";
    if (next === "PAID") {
      line.paymentStatus = "PAID";
      line.paidAt = paidAt;
      line.paidBy = new mongoose.Types.ObjectId(ownerId(req));
      line.paymentRef = paymentRef || undefined;
      line.vendorInvoiceNo = vendorInvoiceNo || undefined;
    } else {
      line.paymentStatus = "UNPAID";
      line.paidAt = undefined;
      line.paidBy = undefined;
      line.paymentRef = undefined;
      line.vendorInvoiceNo = undefined;
    }
    line.paymentSource = "MANUAL";
    line.paymentBatchId = undefined;
    await line.save();

    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "FINANCE",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "VENDOR_PAYMENT",
      comment:
        `${line.arrangedType} — ${line.vendorCode} ${line.vendorName}: ${before} => ${line.paymentStatus}` +
        (line.paymentStatus === "PAID"
          ? (line.paymentRef ? ` | Ref: ${line.paymentRef}` : "") +
            (line.vendorInvoiceNo ? ` | Invoice: ${line.vendorInvoiceNo}` : "") +
            ` | Paid on ${istDate(line.paidAt as Date)}`
          : ""),
      at: new Date().toISOString(),
    });

    res.json({ ok: true, line: line.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests arrangements payment PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to record the vendor payment" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /requests/:id/arrangements/:lineId/missing-amount — this
 * traveller's Finance user or a CSTEP Admin puts the amount on a
 * vendor-bearing line that has none, from ARRANGING onwards and whether or
 * not it is paid yet. The arrangement PATCH only works while ARRANGING and
 * refuses a paid line, so without this a line paid (or left unpaid past
 * the arrange step) with no amount could never get one — and can't be paid
 * or exported to Tally without it. Narrow on purpose: a line that already
 * has an amount is refused (correct it the normal way, unpaid while
 * ARRANGING). Body: the arrangement PATCH's amount fields (currency,
 * amount, exchangeRate, rateDate, rateSource); the result must be a
 * positive INR amount. Logged as VENDOR_PAYMENT.
 * ───────────────────────────────────────────────────────────────────── */
router.patch("/requests/:id/arrangements/:lineId/missing-amount", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanFinanceForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Finance user or a CSTEP Admin can set a missing amount" });
    }
    if (isClaimFormType(doc.formType) || !VENDOR_PAYABLE_STATUSES.has(doc.status)) {
      return res.status(409).json({ error: "A missing amount can be set once the request is being arranged" });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.lineId)) {
      return res.status(400).json({ error: "Invalid arrangement line id" });
    }
    const line = await CstepArrangement.findOne({
      _id: req.params.lineId,
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    });
    if (!line) return res.status(404).json({ error: "Arrangement line not found" });
    if (!line.vendorId) return res.status(409).json({ error: "Choose a vendor for this line first" });
    if (!arrangementAmountGap(line)) {
      return res.status(409).json({ error: "This line already has an amount — only a missing amount can be set here" });
    }

    const amountResult = computeArrangementAmountFields(req.body || {});
    if (!amountResult.ok) return res.status(400).json({ error: amountResult.error });
    if (!amountResult.touched || !(Number(amountResult.fields.amountInr) > 0)) {
      return res.status(400).json({ error: "Enter an amount above zero (and an exchange rate for a foreign currency)" });
    }
    line.currency = amountResult.fields.currency;
    line.amount = amountResult.fields.amount;
    line.exchangeRate = amountResult.fields.exchangeRate;
    line.rateDate = amountResult.fields.rateDate;
    line.rateSource = amountResult.fields.rateSource;
    line.amountInr = amountResult.fields.amountInr;
    const deviationNote = refreshDeviation(line);
    await line.save();

    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "FINANCE",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "VENDOR_PAYMENT",
      comment:
        `${line.arrangedType} — ${line.vendorCode} ${line.vendorName}: missing amount set` +
        ` | Amount: ${line.amount} ${line.currency}${line.currency !== "INR" ? ` (₹${line.amountInr})` : ""}` +
        ` | ${line.paymentStatus === "PAID" ? "already paid" : "unpaid"}` +
        (deviationNote || ""),
      at: new Date().toISOString(),
    });

    res.json({ ok: true, line: line.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests arrangements missing-amount PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to set the amount" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Item 6 (2026-12-22) — the personal fare-deviation box, FLIGHT lines only.
 *
 *   PUT    /requests/:id/arrangements/:lineId/fare-deviation   Desk — mark
 *          the leg a personal deviation, or change it: the approved
 *          official fare (APPROVED / SEARCHED / MANUAL), the nature
 *          (COMPANY_PAID / TRAVELLER_PAID), the official route and a note.
 *          The actual fare is the line's own booked amount, never typed.
 *   DELETE /requests/:id/arrangements/:lineId/fare-deviation   Desk — unmark.
 *
 * Both are JSON only (no upload). Recorded and audited; nothing is deducted
 * and no settlement total changes — Finance applies the recovery / cap.
 * The Desk may record it from ARRANGING until the settlement is finalized
 * (the booking-document window), so a deviation found late still reaches
 * Finance.
 * ───────────────────────────────────────────────────────────────────── */
const FARE_DEVIATION_STATUSES = new Set(["ARRANGING", "ARRANGED", "REPORT_PENDING", "REPORT_UNDER_APPROVAL", "REPORT_SUBMITTED"]);

async function loadDeviationLine(req: any, res: any): Promise<{ doc: any; line: any } | null> {
  const doc = await loadRequest(req, req.params.id);
  if (!doc) {
    res.status(404).json({ error: "Travel request not found" });
    return null;
  }
  if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
    res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can record a fare deviation" });
    return null;
  }
  if (isClaimFormType(doc.formType) || !FARE_DEVIATION_STATUSES.has(doc.status)) {
    res.status(409).json({ error: "A fare deviation is recorded on a trip being arranged or travelled, before its settlement is finalized" });
    return null;
  }
  if (!mongoose.Types.ObjectId.isValid(req.params.lineId)) {
    res.status(400).json({ error: "Invalid arrangement line id" });
    return null;
  }
  const line = await CstepArrangement.findOne({ _id: req.params.lineId, workspaceId: req.workspaceObjectId, requestId: doc._id });
  if (!line) {
    res.status(404).json({ error: "Arrangement line not found" });
    return null;
  }
  if (line.arrangedType !== "FLIGHT") {
    res.status(409).json({ error: "A fare deviation is recorded on a flight" });
    return null;
  }
  if (line.cancelled) {
    res.status(409).json({ error: "This booking is cancelled — there is no fare to compare" });
    return null;
  }
  return { doc, line };
}

const routeText = (v: unknown): string | undefined => {
  const t = cleanStr(v);
  return t ? t.slice(0, 80) : undefined;
};

router.put("/requests/:id/arrangements/:lineId/fare-deviation", async (req: any, res: any) => {
  try {
    const found = await loadDeviationLine(req, res);
    if (!found) return;
    const { doc, line } = found;
    const body = req.body || {};

    const nature = body.nature === "TRAVELLER_PAID" ? "TRAVELLER_PAID" : body.nature === "COMPANY_PAID" ? "COMPANY_PAID" : null;
    if (!nature) return res.status(400).json({ error: "Say whether CSTEP paid this fare or the traveller did" });
    const source = body.benchmarkSource;
    let officialFrom = routeText(body.officialFrom);
    let officialTo = routeText(body.officialTo);
    let officialDate = cleanStr(body.officialDate);
    if (officialDate && !isValidDateStr(officialDate)) return res.status(400).json({ error: "The official travel date is invalid" });
    const note = cleanStr(body.note)?.slice(0, 500);

    let benchmarkFareInr: number;
    let benchmarkFlight: string | undefined;
    let benchmarkOptionId: mongoose.Types.ObjectId | undefined;
    const prevDev: any = line.fareDeviation;
    if (body.keepBenchmark === true && prevDev && prevDev.benchmarkSource === source && source !== "APPROVED") {
      // An edit of the nature / note only: the recorded benchmark stays as it
      // was found (a searched fare keeps its source; it can't be re-signed).
      benchmarkFareInr = Number(prevDev.benchmarkFareInr);
      benchmarkFlight = prevDev.benchmarkFlight;
      officialFrom = prevDev.officialFrom;
      officialTo = prevDev.officialTo;
      officialDate = prevDev.officialDate;
    } else if (source === "APPROVED") {
      // Read from the case — never the fare the browser sent.
      const ack = approvedBenchmarkFor(doc, line.direction);
      if (!ack) return res.status(409).json({ error: "There is no acknowledged fare for this direction — search the official route or enter the fare" });
      benchmarkFareInr = ack.fareInr;
      benchmarkFlight = ack.flight;
      benchmarkOptionId = new mongoose.Types.ObjectId(ack.optionId);
      officialFrom = officialFrom || ack.from;
      officialTo = officialTo || ack.to;
      officialDate = officialDate || ack.date;
    } else if (source === "SEARCHED") {
      // An untouched result of this case's search: margined, signed. An
      // edited fare fails the signature — enter it by hand instead.
      const o = body.option;
      if (!o || o.kind === "HOTEL" || !verifiedRef(o, String(doc._id))) {
        return res.status(400).json({ error: "That search result can't be verified — search again, or enter the fare by hand" });
      }
      const fare = Number(o.fare);
      if (!(fare > 0) || String(o.currency || "INR").toUpperCase() !== "INR") {
        return res.status(400).json({ error: "That search result has no rupee fare — enter the fare by hand" });
      }
      benchmarkFareInr = Math.round(fare * 100) / 100;
      benchmarkFlight = [o.flightNo, o.airline].filter(Boolean).join(" ").slice(0, 80) || undefined;
      officialFrom = routeText(o.fromCode) || officialFrom;
      officialTo = routeText(o.toCode) || officialTo;
      officialDate = isValidDateStr(o.date) ? o.date : officialDate;
    } else if (source === "MANUAL") {
      const fare = Number(body.benchmarkFareInr);
      if (!Number.isFinite(fare) || fare <= 0) return res.status(400).json({ error: "Enter the approved official fare (above zero)" });
      if (fare > MAX_BENCHMARK_FARE_INR) return res.status(400).json({ error: `Enter a fare up to ${inrDev(MAX_BENCHMARK_FARE_INR)}` });
      benchmarkFareInr = Math.round(fare * 100) / 100;
      benchmarkFlight = routeText(body.benchmarkFlight);
    } else {
      return res.status(400).json({ error: "benchmarkSource must be APPROVED, SEARCHED or MANUAL" });
    }

    const actualFareInr = actualFareOf(line);
    const uid = new mongoose.Types.ObjectId(ownerId(req));
    const prev: any = line.fareDeviation ? (line.fareDeviation as any).toObject?.() || line.fareDeviation : null;
    const now = new Date();
    line.fareDeviation = {
      nature,
      officialFrom,
      officialTo,
      officialDate,
      benchmarkFareInr,
      benchmarkSource: source,
      benchmarkFlight,
      benchmarkOptionId,
      actualFareInr,
      excessInr: excessOf(actualFareInr, benchmarkFareInr),
      note,
      // Who first marked it stays; an edit records who changed it.
      markedBy: prev?.markedBy || uid,
      markedAt: prev?.markedAt || now,
      ...(prev ? { updatedBy: uid, updatedAt: now } : {}),
    } as any;
    await line.save();

    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: uid,
      action: "FARE_DEVIATION_RECORDED",
      ...adminOverrideMark(req),
      comment: deviationAuditLine(line, line.fareDeviation, !!prev),
      at: now.toISOString(),
    });

    res.json({ ok: true, line: line.toObject() });
  } catch (err: any) {
    console.error("[CSTEP fare-deviation PUT]", err?.message);
    res.status(500).json({ error: "Failed to record the fare deviation" });
  }
});

router.delete("/requests/:id/arrangements/:lineId/fare-deviation", async (req: any, res: any) => {
  try {
    const found = await loadDeviationLine(req, res);
    if (!found) return;
    const { doc, line } = found;
    const prev: any = line.fareDeviation;
    if (!prev) return res.status(409).json({ error: "This flight isn't marked a personal deviation" });
    line.fareDeviation = undefined;
    await line.save();
    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "FARE_DEVIATION_CLEARED",
      ...adminOverrideMark(req),
      comment:
        `Personal deviation removed — ${legLabel(line)}: was actual ${inrDev(prev.actualFareInr)} vs approved ${inrDev(prev.benchmarkFareInr)}` +
        ` · ${NATURE_LABEL[prev.nature as "COMPANY_PAID" | "TRAVELLER_PAID"] || prev.nature} · ${treatmentLine(prev)}`,
      at: new Date().toISOString(),
    });
    res.json({ ok: true, line: line.toObject() });
  } catch (err: any) {
    console.error("[CSTEP fare-deviation DELETE]", err?.message);
    res.status(500).json({ error: "Failed to remove the fare deviation" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Flight-options acknowledgement loop (2026-12-21). Optional: a Desk that
 * books straight away never touches it.
 *
 *   POST /requests/:id/flight-options/search       Desk — one direction's
 *        one-way search (TBO + Bonton, services/cstepFlightOptions.ts)
 *   POST /requests/:id/flight-options              Desk — send 2–4 options
 *        per direction: APPROVED / ARRANGING -> OPTIONS_SENT
 *   POST /requests/:id/flight-options/withdraw     Desk — take them back:
 *        OPTIONS_SENT -> where it was
 *   POST /requests/:id/flight-options/acknowledge  requestor — one pick per
 *        direction: OPTIONS_SENT -> ARRANGING, picks pre-filled onto the
 *        FLIGHT lines (still fully editable)
 *   POST /requests/:id/flight-options/rules        Desk — one search
 *        result's cancellation / change rules, read on demand and cached
 *   GET  /requests/:id/flight-options/:optionId/rules  anyone who can read
 *        the case — a sent option's rules (read at send; read now if not)
 *
 * mark-arranged then compares each pick with the FLIGHT line booked for
 * that direction (compareAcknowledgedFlights): recorded, flagged in the
 * audit trail, and a soft notice to the requestor when material. Never a
 * block.
 * ───────────────────────────────────────────────────────────────────── */

/** Seed the REQUESTED arrangement rows once (start-arranging, acknowledge). */
async function seedArrangementsOnce(req: any, doc: any, uid: string): Promise<void> {
  const alreadySeeded = await CstepArrangement.exists({ workspaceId: req.workspaceObjectId, requestId: doc._id });
  if (alreadySeeded) return;
  const seedRows = buildSeedArrangementRows(doc);
  if (seedRows.length === 0) return;
  await CstepArrangement.insertMany(
    seedRows.map((row) => ({
      ...row,
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      createdBy: new mongoose.Types.ObjectId(uid),
    })),
  );
}

/** Per-user search budget — a search reaches the live suppliers. */
const FLIGHT_SEARCH_WINDOW_MS = 10 * 60 * 1000;
const FLIGHT_SEARCH_MAX = Number(process.env.CSTEP_FLIGHT_SEARCH_MAX) || 30;
/** The most a send waits for one fare's rules (all fares are read at once). */
const SEND_RULES_MS = () => Number(process.env.CSTEP_SEND_RULES_TIMEOUT_MS) || 6000;
const flightSearchLog = new Map<string, number[]>();
function flightSearchAllowed(uid: string): boolean {
  const now = Date.now();
  const recent = (flightSearchLog.get(uid) || []).filter((t) => now - t < FLIGHT_SEARCH_WINDOW_MS);
  if (recent.length >= FLIGHT_SEARCH_MAX) {
    flightSearchLog.set(uid, recent);
    return false;
  }
  recent.push(now);
  flightSearchLog.set(uid, recent);
  return true;
}

const FLIGHT_OPTION_STATUSES = new Set(["APPROVED", "ARRANGING", "OPTIONS_SENT"]);
const IATA_CODE = /^[A-Z]{3}$/;

router.post("/requests/:id/flight-options/search", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (isClaimFormType(doc.formType)) return res.status(409).json({ error: "A claim has no flights to arrange" });
    const body = req.body || {};
    // Item 6 — the same search prices the official route as a fare-deviation
    // benchmark, through to the settlement (same margin, same signature).
    const benchmark = body.purpose === "BENCHMARK";
    if (benchmark ? !FARE_DEVIATION_STATUSES.has(doc.status) : !FLIGHT_OPTION_STATUSES.has(doc.status)) {
      return res.status(409).json({
        error: benchmark
          ? "The official route is searched on a trip being arranged or travelled, before its settlement is finalized"
          : "Flight options are searched on an approved request, before its flights are booked",
      });
    }
    const direction = body.direction === "RETURN" ? "RETURN" : body.direction === "ONWARD" ? "ONWARD" : null;
    const origin = String(body.origin || "").trim().toUpperCase();
    const destination = String(body.destination || "").trim().toUpperCase();
    const date = String(body.date || "").trim();
    if (!direction) return res.status(400).json({ error: "direction must be ONWARD or RETURN" });
    if (!IATA_CODE.test(origin) || !IATA_CODE.test(destination)) {
      return res.status(400).json({ error: "Pick the from and to airports from the list" });
    }
    if (origin === destination) return res.status(400).json({ error: "From and to must be different airports" });
    if (!isValidDateStr(date)) return res.status(400).json({ error: "Enter the travel date" });
    // Suppliers refuse a past day (TBO: "Departure Date can not less than
    // today date") — say so plainly instead of a failed search.
    if (date < todayIST()) {
      return res.status(400).json({ error: `${date} has already passed — search from today (${todayIST()}) on`, code: "PAST_DATE" });
    }
    if (!flightSearchAllowed(ownerId(req))) {
      return res.status(429).json({ error: "Too many flight searches — wait a few minutes and try again" });
    }
    const { searchCstepFlights } = await import("../services/cstepFlightSearch.js");
    const out = await searchCstepFlights(req, String(doc._id), {
      direction,
      origin,
      destination,
      date,
      cabinClass: Number(body.cabinClass) || 2,
    });
    // The client never learns which supplier answered (or failed): only how
    // complete the answer is. The names stay in the server log.
    const { suppliers, ...pub } = out;
    const on = suppliers.filter((s) => s.status !== "OFF");
    res.json({
      ok: true,
      ...pub,
      coverage: {
        sources: on.length,
        failed: on.filter((s) => s.status === "ERROR").length,
        timedOut: on.filter((s) => s.status === "TIMEOUT").length,
      },
    });
  } catch (err: any) {
    console.error("[CSTEP flight-options search]", err?.message);
    res.status(500).json({ error: "Flight search failed" });
  }
});

/**
 * Hotel options (2026-12-21) — one stay's search: the city's hotels priced
 * live (TBO, the workspace's SBT hotel margin), each rate signed for this
 * case. Same gates and search budget as the flight search; the answer never
 * names the supplier.
 */
router.post("/requests/:id/flight-options/hotel-search", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (isClaimFormType(doc.formType)) return res.status(409).json({ error: "A claim has no hotel to arrange" });
    if (!FLIGHT_OPTION_STATUSES.has(doc.status)) {
      return res.status(409).json({ error: "Hotel options are searched on an approved request, before its hotel is booked" });
    }
    const body = req.body || {};
    const city = String(body.city || "").trim().slice(0, 80);
    const checkIn = String(body.checkIn || "").trim();
    const checkOut = String(body.checkOut || "").trim();
    if (!city) return res.status(400).json({ error: "Enter the city" });
    if (!isValidDateStr(checkIn) || !isValidDateStr(checkOut)) return res.status(400).json({ error: "Enter the check-in and check-out dates" });
    const nights = nightsBetween(checkIn, checkOut);
    if (!nights) return res.status(400).json({ error: "Check-out must be after check-in" });
    if (nights > HOTEL_MAX_NIGHTS) return res.status(400).json({ error: `A stay is at most ${HOTEL_MAX_NIGHTS} nights` });
    if (checkIn < todayIST()) {
      return res.status(400).json({ error: `${checkIn} has already passed — search from today (${todayIST()}) on`, code: "PAST_DATE" });
    }
    if (!flightSearchAllowed(ownerId(req))) {
      return res.status(429).json({ error: "Too many searches — wait a few minutes and try again" });
    }
    const { searchCstepHotels } = await import("../services/cstepHotelSearch.js");
    const out = await searchCstepHotels(req, String(doc._id), { city, checkIn, checkOut });
    if (out.status === "NO_CITY") return res.status(400).json({ error: out.message, code: "NO_CITY" });
    res.json({
      ok: true,
      hotels: out.hotels,
      city: out.city,
      nights,
      ...(out.status !== "OK" ? { failed: true, message: out.message } : {}),
    });
  } catch (err: any) {
    console.error("[CSTEP hotel-options search]", err?.message);
    res.status(500).json({ error: "Hotel search failed" });
  }
});

router.post("/requests/:id/flight-options", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (isClaimFormType(doc.formType)) return res.status(409).json({ error: "A claim has no flights to arrange" });
    if (!FLIGHT_OPTION_STATUSES.has(doc.status)) {
      return res.status(409).json({ error: "Flight options can be sent only on an approved request, before its flights are booked" });
    }
    const flightBooked = await CstepArrangement.exists({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      arrangedType: "FLIGHT",
      status: "ARRANGED",
      cancelled: { $ne: true },
    });
    const raw: any[] = Array.isArray(req.body?.options) ? req.body.options : [];
    // Flights can't be offered once a flight is booked; hotels once a hotel is.
    const isHotel = (o: any) => o?.kind === "HOTEL";
    if (flightBooked && (!raw.length || raw.some((o) => !isHotel(o)))) {
      return res.status(409).json({ error: "A flight is already booked on this request — options can't be sent now" });
    }
    if (raw.some(isHotel)) {
      const hotelBooked = await CstepArrangement.exists({
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
        arrangedType: "HOTEL",
        status: "ARRANGED",
        cancelled: { $ne: true },
      });
      if (hotelBooked) return res.status(409).json({ error: "A hotel is already booked on this request — hotel options can't be sent now" });
    }

    const options: any[] = [];
    const suppliers: Array<string | null> = [];
    const refs: Array<string | undefined> = [];
    for (const o of raw) {
      const r = isHotel(o) ? cleanSentHotelOption(o, String(doc._id)) : cleanSentOption(o, String(doc._id));
      if ("error" in r) return res.status(400).json({ error: r.error });
      // A search hotel's photos, by opaque token — set here from the verified
      // sealed ref, never taken from the client. A typed hotel has none.
      if (isHotel(r.option) && r.ref) {
        const hc = unsealHotelRef(r.ref)?.hotelCode;
        const photo = hc ? photoTokenFor(hc) : undefined;
        if (photo) (r.option as any).photo = photo;
      }
      options.push(r.option);
      suppliers.push(r.supplier);
      refs.push(r.ref);
    }
    const flights = options.filter((o) => !isHotel(o));
    const hotels = options.filter(isHotel);
    const counts = { ONWARD: 0, RETURN: 0 };
    for (const o of flights) counts[o.direction as "ONWARD" | "RETURN"]++;
    if (!counts.ONWARD && !counts.RETURN && !hotels.length) return res.status(400).json({ error: "Choose the flight options to send" });
    for (const d of ["ONWARD", "RETURN"] as const) {
      if (counts[d] && (counts[d] < 2 || counts[d] > 4)) {
        return res.status(400).json({ error: `Send 2 to 4 ${d === "ONWARD" ? "onward" : "return"} options (${counts[d]} chosen)` });
      }
    }
    // Hotels: per stay, one hotel at 1–4 of its rates; at most HOTEL_STAYS_MAX stays.
    const stays = new Map<string, any[]>();
    for (const o of hotels) stays.set(o.stayKey, [...(stays.get(o.stayKey) || []), o]);
    if (stays.size > HOTEL_STAYS_MAX) return res.status(400).json({ error: `Send hotels for up to ${HOTEL_STAYS_MAX} stays` });
    for (const rates of stays.values()) {
      const where = `${rates[0].city} (${rates[0].checkIn} to ${rates[0].checkOut})`;
      if (rates.length < HOTEL_RATES_MIN || rates.length > HOTEL_RATES_MAX) {
        return res.status(400).json({ error: `Send ${HOTEL_RATES_MIN} to ${HOTEL_RATES_MAX} rates for the stay in ${where} (${rates.length} chosen)` });
      }
      const hotelIds = new Set(rates.map((o) => o.hotelKey || normHotelName(o.hotelName)));
      if (hotelIds.size > 1) return res.status(400).json({ error: `One hotel per stay — the stay in ${where} has ${hotelIds.size} hotels` });
    }
    const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 500) : "";

    // Each LIVE option goes out with its full cancellation / change rules —
    // read now (or kept from the Desk's "See fare rules"), so the traveller
    // sees complete rules on the few fares sent, without slowing any search.
    // All fares at once, each given SEND_RULES_MS at most: the send never
    // waits longer. A fare not read by then goes out without rules; its read
    // carries on and lands in the cache under rulesKey, where the
    // requestor's "See fare rules" (GET …/rules) finds it.
    // Hotels the same: every LIVE rate goes out with its cancellation policy
    // (free-cancellation day included), read under the same cap.
    const { cachedFareRules, withinMs } = await import("../services/cstepFareRules.js");
    const { cachedHotelRules } = hotels.length ? await import("../services/cstepHotelRules.js") : { cachedHotelRules: null };
    const rulesKeys = options.map((_o, i) => (refs[i] ? `${doc._id}|${raw[i]?.sig}` : undefined));
    await Promise.all(
      options.map(async (o, i) => {
        if (!refs[i] || !rulesKeys[i]) return;
        if (isHotel(o)) {
          const ref = unsealHotelRef(refs[i]);
          if (!ref || !cachedHotelRules) return;
          const rules = await withinMs(cachedHotelRules(rulesKeys[i]!, ref, { refundable: o.refundable }), SEND_RULES_MS());
          if (rules) {
            o.fareRules = rules;
            if (rules.freeCancelUntil) o.freeCancelUntil = rules.freeCancelUntil;
          }
          return;
        }
        const ref = unsealRef(refs[i]);
        if (!ref) return;
        const rules = await withinMs(cachedFareRules(rulesKeys[i]!, ref, { refundable: o.refundable }), SEND_RULES_MS());
        if (rules) o.fareRules = rules;
      }),
    );

    const uid = ownerId(req);
    const prev: any = doc.flightOptions;
    const resumeStatus = doc.status === "OPTIONS_SENT" ? prev?.resumeStatus || "APPROVED" : doc.status;
    doc.flightOptions = {
      status: "SENT",
      round: (Number(prev?.round) || 0) + 1,
      sentBy: new mongoose.Types.ObjectId(uid),
      sentAt: new Date(),
      ...(note ? { note } : {}),
      resumeStatus,
      options,
    } as any;
    // The supplier behind each LIVE option — records only (select: false).
    const stored: any[] = (doc.flightOptions as any).options;
    doc.flightOptionSuppliers = stored
      .map((o: any, i: number) => (suppliers[i] ? { optionId: o._id, supplier: suppliers[i], ...(refs[i] ? { ref: refs[i], rulesKey: rulesKeys[i] } : {}) } : null))
      .filter(Boolean) as any;
    doc.status = "OPTIONS_SENT";
    await doc.save();

    const labels = fareOptionLabels(options);
    const flightSummary = (["ONWARD", "RETURN"] as const)
      .filter((d) => counts[d])
      .map((d) => {
        const picks = options
          .map((o, i) => ({ o, i }))
          .filter(({ o }) => !isHotel(o) && o.direction === d)
          .map(({ o, i }) => {
            const tags = [labels.get(i)?.toLowerCase(), o.source === "MANUAL" ? "added by Desk" : "", fareTermsLine(o)].filter(Boolean);
            return `${o.flightNo}${tags.length ? ` (${tags.join(", ")})` : ""}`;
          });
        return `${d === "ONWARD" ? "Onward" : "Return"}: ${picks.join(", ")}`;
      });
    const hotelSummary = [...stays.values()].map((rates) => {
      const first = rates[0];
      const picks = rates.map((o) => {
        const i = options.indexOf(o);
        const tags = [labels.get(i)?.toLowerCase(), o.source === "MANUAL" ? "added by Desk" : "", hotelTermsLine(o)].filter(Boolean);
        return `${o.roomType}${tags.length ? ` (${tags.join(", ")})` : ""}`;
      });
      return `Hotel, ${first.city} ${first.checkIn} to ${first.checkOut}: ${first.hotelName} — ${picks.join(", ")}`;
    });
    const summary = [...flightSummary, ...hotelSummary].join(" | ");
    const sentWhat = hotels.length
      ? flights.length
        ? `${flights.length} flight and ${hotels.length} hotel option(s)`
        : `${hotels.length} hotel option(s)`
      : `${options.length} flight option(s)`;
    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(uid),
      action: "SEND_FLIGHT_OPTIONS",
      ...adminOverrideMark(req),
      comment: `Sent ${sentWhat} — live fares, confirmed at booking. ${summary}${note ? ` | Note: ${note}` : ""}`,
      at: new Date().toISOString(),
    });
    await notifyCstep("FLIGHT_OPTIONS_SENT", doc, {
      logEntryId: entry._id,
      optionCount: options.length,
      ...(hotels.length ? { optionKinds: { flight: flights.length > 0, hotel: true } } : {}),
    });

    res.json({ ok: true, request: publicRequest(doc.toObject()) });
  } catch (err: any) {
    console.error("[CSTEP flight-options send]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to send flight options" });
  }
});

/** One search result's rules, for the Desk's "See fare rules": read from the
 * result's sealed ref on first ask, then kept per fare. The answer never
 * names the supplier. */
router.post("/requests/:id/flight-options/rules", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    const o = req.body?.option;
    if (o?.kind === "HOTEL") {
      const href = verifiedHotelRef(o, String(doc._id));
      if (!href) return res.status(400).json({ error: "The cancellation policy is read for search rates only — search again" });
      const { cachedHotelRules } = await import("../services/cstepHotelRules.js");
      const rules = await cachedHotelRules(`${doc._id}|${o.sig}`, href, { refundable: o.refundable });
      return res.json({ ok: true, rules: { ...rules, wording: HOTEL_RULES_WORDING } });
    }
    const ref = verifiedRef(o, String(doc._id));
    if (!ref) return res.status(400).json({ error: "Fare rules are read for search fares only — search again" });
    const { cachedFareRules } = await import("../services/cstepFareRules.js");
    const rules = await cachedFareRules(`${doc._id}|${o.sig}`, ref, { refundable: o.refundable });
    res.json({ ok: true, rules: { ...rules, wording: FARE_RULES_WORDING } });
  } catch (err: any) {
    console.error("[CSTEP flight-options rules]", err?.message);
    res.status(500).json({ error: "Could not read the fare rules" });
  }
});

/** A sent option's rules: as read at send, else read now from the sealed ref
 * kept on the case (and stored on the option). */
router.get("/requests/:id/flight-options/:optionId/rules", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid && !(await callerCanViewTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Not authorized to view this travel request" });
    }
    const fo: any = doc.flightOptions;
    const option = (fo?.options || []).find((x: any) => String(x._id) === String(req.params.optionId));
    if (!option) return res.status(404).json({ error: "Flight option not found" });
    if (option.kind === "HOTEL") {
      const sendH = (rules: any) => res.json({ ok: true, rules: { ...rules, wording: HOTEL_RULES_WORDING } });
      const { cachedHotelRules } = await import("../services/cstepHotelRules.js");
      const { unavailableHotelRules } = await import("../services/cstepHotelOptions.js");
      if (option.fareRules?.status === "OK") return sendH(option.fareRules.toObject ? option.fareRules.toObject() : option.fareRules);
      if (option.source === "MANUAL")
        return res.json({
          ok: true,
          rules: { ...unavailableHotelRules(), note: "Added by the Travel Desk — the hotel's cancellation policy is confirmed at booking.", wording: MANUAL_HOTEL_RULES_WORDING },
        });
      const withRefsH: any = await CstepTravelRequest.findById(doc._id).select("+flightOptionSuppliers").lean();
      const entryH = (withRefsH?.flightOptionSuppliers || []).find((s: any) => String(s.optionId) === String(option._id));
      const href = entryH?.ref ? unsealHotelRef(entryH.ref) : null;
      if (!href) return sendH(option.fareRules || unavailableHotelRules());
      const rules = await cachedHotelRules(entryH.rulesKey || `${doc._id}|opt:${option._id}`, href, { refundable: option.refundable });
      if (rules.status === "OK") {
        await CstepTravelRequest.updateOne(
          { _id: doc._id, "flightOptions.options._id": option._id },
          { $set: { "flightOptions.options.$.fareRules": rules, ...(rules.freeCancelUntil ? { "flightOptions.options.$.freeCancelUntil": rules.freeCancelUntil } : {}) } },
        );
      }
      return sendH(rules);
    }
    const { cachedFareRules, unavailable } = await import("../services/cstepFareRules.js");
    const send = (rules: any) => res.json({ ok: true, rules: { ...rules, wording: FARE_RULES_WORDING } });
    if (option.fareRules?.status === "OK") return send(option.fareRules.toObject ? option.fareRules.toObject() : option.fareRules);
    if (option.source === "MANUAL") return send({ ...unavailable(), note: "Added by the Travel Desk — the fare's rules are confirmed at booking." });
    const withRefs: any = await CstepTravelRequest.findById(doc._id).select("+flightOptionSuppliers").lean();
    const entry = (withRefs?.flightOptionSuppliers || []).find((s: any) => String(s.optionId) === String(option._id));
    const ref = entry?.ref ? unsealRef(entry.ref) : null;
    if (!ref) return send(option.fareRules || unavailable());
    // The send's key: a read that outran the send is in the cache under it.
    const rules = await cachedFareRules(entry.rulesKey || `${doc._id}|opt:${option._id}`, ref, { refundable: option.refundable });
    if (rules.status === "OK") {
      await CstepTravelRequest.updateOne(
        { _id: doc._id, "flightOptions.options._id": option._id },
        { $set: { "flightOptions.options.$.fareRules": rules } },
      );
    }
    send(rules);
  } catch (err: any) {
    console.error("[CSTEP flight-options option rules]", err?.message);
    res.status(500).json({ error: "Could not read the fare rules" });
  }
});

router.post("/requests/:id/flight-options/withdraw", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (doc.status !== "OPTIONS_SENT") return res.status(409).json({ error: "No flight options are waiting on the traveller" });
    const fo: any = doc.flightOptions;
    doc.status = fo?.resumeStatus === "ARRANGING" ? "ARRANGING" : "APPROVED";
    if (fo) fo.status = "WITHDRAWN";
    await doc.save();
    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "WITHDRAW_FLIGHT_OPTIONS",
      ...adminOverrideMark(req),
      comment: "Flight options withdrawn — the Desk books directly",
      at: new Date().toISOString(),
    });
    res.json({ ok: true, request: publicRequest(doc.toObject()) });
  } catch (err: any) {
    console.error("[CSTEP flight-options withdraw]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to withdraw flight options" });
  }
});

router.post("/requests/:id/flight-options/acknowledge", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerIsRequestTraveller(req, doc))) {
      return res.status(403).json({ error: "Only the requestor or the traveller can acknowledge flight options" });
    }
    if (doc.status !== "OPTIONS_SENT") return res.status(409).json({ error: "No flight options are waiting on you" });
    const fo: any = doc.flightOptions;
    const all: any[] = fo?.options || [];
    const picks: Record<"ONWARD" | "RETURN", any> = { ONWARD: undefined, RETURN: undefined };
    for (const d of ["ONWARD", "RETURN"] as const) {
      const offered = all.filter((o) => o.kind !== "HOTEL" && o.direction === d);
      if (!offered.length) continue;
      const id = String(req.body?.[d === "ONWARD" ? "onwardOptionId" : "returnOptionId"] || "");
      const pick = offered.find((o) => String(o._id) === id);
      if (!pick) return res.status(400).json({ error: `Pick one ${d === "ONWARD" ? "onward" : "return"} flight` });
      picks[d] = pick;
    }
    // Hotels: one rate per stay offered, in the same acknowledgement.
    const hotelIds = new Set((Array.isArray(req.body?.hotelOptionIds) ? req.body.hotelOptionIds : []).map(String));
    const hotelPicks: any[] = [];
    const staysOffered = new Map<string, any[]>();
    for (const o of all.filter((x) => x.kind === "HOTEL")) staysOffered.set(o.stayKey, [...(staysOffered.get(o.stayKey) || []), o]);
    for (const rates of staysOffered.values()) {
      const chosen = rates.filter((o) => hotelIds.has(String(o._id)));
      if (chosen.length !== 1) return res.status(400).json({ error: `Pick one hotel rate for the stay in ${rates[0].city}` });
      hotelPicks.push(chosen[0]);
    }

    const uid = ownerId(req);
    fo.selection = {
      ...(picks.ONWARD ? { onwardOptionId: picks.ONWARD._id } : {}),
      ...(picks.RETURN ? { returnOptionId: picks.RETURN._id } : {}),
      ...(hotelPicks.length ? { hotelOptionIds: hotelPicks.map((o) => o._id) } : {}),
      by: new mongoose.Types.ObjectId(uid),
      at: new Date(),
    };
    fo.status = "ACKNOWLEDGED";
    doc.status = "ARRANGING";
    await doc.save();

    // Back with the Desk: the lines exist (seeded by the Desk's first open,
    // or now), and each pick is pre-filled onto its direction's FLIGHT line.
    await seedArrangementsOnce(req, doc, String(fo.sentBy || uid));
    for (const pick of [picks.ONWARD, picks.RETURN].filter(Boolean)) {
      await prefillFlightLine(req, doc, pick, fo.sentBy);
    }
    const usedHotelLines = new Set<string>();
    for (const pick of hotelPicks) {
      await prefillHotelLine(req, doc, pick, fo.sentBy, usedHotelLines);
    }
    const pickLines = [...[picks.ONWARD, picks.RETURN].filter(Boolean).map(pickLine), ...hotelPicks.map(hotelPickLine)];

    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "TRAVELLER",
      actor: new mongoose.Types.ObjectId(uid),
      action: "ACKNOWLEDGE_FLIGHT_OPTIONS",
      comment: pickLines.join(" | "),
      at: new Date().toISOString(),
    });
    await notifyCstep("FLIGHT_OPTIONS_ACKNOWLEDGED", doc, {
      logEntryId: entry._id,
      flightLines: pickLines,
      ...(hotelPicks.length ? { optionKinds: { flight: !!(picks.ONWARD || picks.RETURN), hotel: true } } : {}),
    });

    res.json({ ok: true, request: publicRequest(doc.toObject()) });
  } catch (err: any) {
    console.error("[CSTEP flight-options acknowledge]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to acknowledge flight options" });
  }
});

/** Pre-fill the picked option onto its direction's open FLIGHT line, or add
 * one. Every field stays editable — the Desk may book something else. */
async function prefillFlightLine(req: any, doc: any, pick: any, sentBy: any): Promise<void> {
  const lines: any[] = await CstepArrangement.find({
    workspaceId: req.workspaceObjectId,
    requestId: doc._id,
    arrangedType: "FLIGHT",
    status: "PENDING",
    cancelled: { $ne: true },
  }).sort({ createdAt: 1 });
  let line = lines.find((l) => l.direction === pick.direction && l.paymentStatus !== "PAID");
  if (!line) {
    line = new CstepArrangement({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      source: "ADDED",
      arrangedType: "FLIGHT",
      addedByRole: "TRAVEL_DESK",
      createdBy: sentBy || new mongoose.Types.ObjectId(ownerId(req)),
      direction: pick.direction,
    });
  }
  line.flightNo = pick.flightNo;
  line.ackOptionId = pick._id;
  // A seeded line already names the cities ("Bengaluru") — keep them; an
  // empty (added) line takes the option's city, else its airport code.
  line.fromLocation = line.fromLocation || pick.fromCity || pick.fromCode;
  line.toLocation = line.toLocation || pick.toCity || pick.toCode;
  if (pick.date) line.travelDate = pick.date;
  if (pick.depTime) line.travelTime = pick.depTime;
  if (!line.details) {
    const terms = fareTermsLine(pick);
    line.details = [pick.airline, pick.flightNo, pick.depTime && pick.arrTime ? `${pick.depTime}–${pick.arrTime}` : pick.depTime].filter(Boolean).join(" ") + (terms ? ` · ${terms}` : "");
  }
  // The fare as acknowledged — type, refundability, baggage, rules — kept on
  // the line for the booking and the record (replaced on every pre-fill).
  const terms: any = {};
  for (const k of ["fareType", "refundable", "baggageCheckIn", "baggageCabin", "fareClass"] as const) if (pick[k] !== undefined && pick[k] !== null) terms[k] = pick[k];
  if (pick.fareRules) terms.fareRules = pick.fareRules.toObject ? pick.fareRules.toObject() : pick.fareRules;
  line.ackFareTerms = Object.keys(terms).length ? terms : undefined;
  if (Number(pick.fare) > 0 && (pick.currency || "INR") === "INR") {
    const amt = computeArrangementAmountFields({ amount: pick.fare, currency: "INR" });
    if (amt.ok && amt.touched) {
      line.currency = amt.fields.currency;
      line.amount = amt.fields.amount;
      line.exchangeRate = amt.fields.exchangeRate;
      line.rateDate = amt.fields.rateDate;
      line.rateSource = amt.fields.rateSource;
      line.amountInr = amt.fields.amountInr;
    }
  }
  await line.save();
}

/** Pre-fill a picked hotel rate onto an open HOTEL line (one not already
 * filled by this acknowledgement), or add one. Every field stays editable. */
async function prefillHotelLine(req: any, doc: any, pick: any, sentBy: any, used: Set<string>): Promise<void> {
  const lines: any[] = await CstepArrangement.find({
    workspaceId: req.workspaceObjectId,
    requestId: doc._id,
    arrangedType: "HOTEL",
    status: "PENDING",
    cancelled: { $ne: true },
  }).sort({ createdAt: 1 });
  let line = lines.find((l) => !used.has(String(l._id)) && l.paymentStatus !== "PAID");
  if (!line) {
    line = new CstepArrangement({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      source: "ADDED",
      arrangedType: "HOTEL",
      addedByRole: "TRAVEL_DESK",
      createdBy: sentBy || new mongoose.Types.ObjectId(ownerId(req)),
    });
  }
  used.add(String(line._id));
  line.hotelName = pick.hotelName;
  line.ackOptionId = pick._id;
  line.toLocation = line.toLocation || pick.city;
  if (pick.checkIn) line.travelDate = pick.checkIn;
  if (pick.checkOut) line.checkOutDate = pick.checkOut;
  if (!line.details) {
    const terms = hotelTermsLine(pick);
    line.details = `${pick.hotelName} · ${pick.roomType} · ${pick.nights} night${pick.nights === 1 ? "" : "s"}${terms ? ` · ${terms}` : ""}`;
  }
  // The rate as acknowledged — room, board, refundability, policy — kept on
  // the line for the booking and the record (replaced on every pre-fill).
  const terms: any = {};
  for (const k of ["roomType", "board", "refundable", "freeCancelUntil"] as const) if (pick[k] !== undefined && pick[k] !== null) terms[k] = pick[k];
  if (pick.fareRules) terms.fareRules = pick.fareRules.toObject ? pick.fareRules.toObject() : pick.fareRules;
  line.ackFareTerms = Object.keys(terms).length ? terms : undefined;
  if (Number(pick.fare) > 0 && (pick.currency || "INR") === "INR") {
    const amt = computeArrangementAmountFields({ amount: pick.fare, currency: "INR" });
    if (amt.ok && amt.touched) {
      line.currency = amt.fields.currency;
      line.amount = amt.fields.amount;
      line.exchangeRate = amt.fields.exchangeRate;
      line.rateDate = amt.fields.rateDate;
      line.rateSource = amt.fields.rateSource;
      line.amountInr = amt.fields.amountInr;
    }
  }
  await line.save();
}

/** At mark-arranged: each acknowledged pick vs the FLIGHT line booked that
 * way. Recorded on the case and in the audit trail; a material change gets
 * the requestor a soft notice. Never throws into mark-arranged. */
async function compareAcknowledgedFlights(req: any, doc: any): Promise<void> {
  try {
    const fo: any = doc.flightOptions;
    if (!fo || fo.status !== "ACKNOWLEDGED" || !fo.selection) return;
    const optionById = (id: any) => (fo.options || []).find((o: any) => String(o._id) === String(id));
    const picks = [fo.selection.onwardOptionId, fo.selection.returnOptionId].filter(Boolean).map(optionById).filter(Boolean);
    const hotelPicks = (fo.selection.hotelOptionIds || []).map(optionById).filter(Boolean);
    if (!picks.length && !hotelPicks.length) return;
    const booked: any[] = await CstepArrangement.find({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      arrangedType: "FLIGHT",
      status: "ARRANGED",
      cancelled: { $ne: true },
    })
      .sort({ createdAt: 1 })
      .lean();
    const comparisons = picks.map((pick: any) => {
      const sameWay = booked.filter((l) => (l.direction || "ONWARD") === pick.direction);
      const line =
        sameWay.find((l) => normFlightNo(l.flightNo) === normFlightNo(pick.flightNo)) ||
        sameWay.find((l) => String(l.ackOptionId || "") === String(pick._id)) ||
        sameWay[0];
      return compareBooking(pick, line);
    });
    // Hotels: each picked stay vs a booked HOTEL line — the one pre-filled
    // from it, else the same hotel, else the next booked one (each used once).
    const bookedHotels: any[] = hotelPicks.length
      ? await CstepArrangement.find({
          workspaceId: req.workspaceObjectId,
          requestId: doc._id,
          arrangedType: "HOTEL",
          status: "ARRANGED",
          cancelled: { $ne: true },
        })
          .sort({ createdAt: 1 })
          .lean()
      : [];
    const usedLines = new Set<string>();
    const hotelComparisons = hotelPicks.map((pick: any) => {
      const free = bookedHotels.filter((l) => !usedLines.has(String(l._id)));
      const line =
        free.find((l) => String(l.ackOptionId || "") === String(pick._id)) ||
        free.find((l) => l.hotelName && normHotelName(l.hotelName) === normHotelName(pick.hotelName)) ||
        free[0];
      if (line) usedLines.add(String(line._id));
      return compareHotelBooking(pick, line);
    });
    const all: any[] = [...comparisons, ...hotelComparisons];
    const lineOf = (c: any) => (c.kind === "HOTEL" ? hotelComparisonLine(c) : comparisonLine(c));
    fo.comparison = all.map((c) => ({ ...c, comparedAt: new Date() }));
    await doc.save();

    const what = hotelComparisons.length ? (comparisons.length ? "flights and hotel" : "hotel") : "flights";
    const deviates = all.filter((c) => c.flightDeviates || c.fareDeviates || c.hotelDeviates);
    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "FLIGHT_BOOKING_COMPARED",
      comment: deviates.length
        ? `DEVIATION from the acknowledged ${what} — ${all.map(lineOf).join(" | ")}`
        : `Booked as acknowledged — ${all.map(lineOf).join(" | ")}`,
      at: new Date().toISOString(),
    });
    const material = all.filter((c) => c.material);
    if (material.length) {
      await notifyCstep("FLIGHT_BOOKING_DEVIATION", doc, {
        logEntryId: entry._id,
        flightLines: material.map(lineOf),
        ...(material.some((c) => c.kind === "HOTEL") ? { optionKinds: { flight: material.some((c) => c.kind !== "HOTEL"), hotel: true } } : {}),
      });
    }
  } catch (err: any) {
    console.error("[CSTEP flight-options compare]", err?.message);
  }
}

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/mark-arranged — Official/Admin marks the whole
 * request arranged: ARRANGING -> ARRANGED. Logs MARK_ARRANGED. Does NOT
 * hard-block on incomplete lines (still PENDING) — the Official's
 * judgement call, matching the spec. F6: seed rows the Official never
 * touched (PENDING, no amount, no details) are removed here instead of
 * being frozen into the case, and the entry says what was dropped; a
 * PENDING row they DID touch is kept as their call (it still only reaches
 * the report/settlement if it carries an amount — see arrangementIsReal).
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/mark-arranged", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (doc.status !== "ARRANGING") {
      return res.status(409).json({ error: "Only a request currently being arranged can be marked arranged" });
    }

    const untouched: any[] = (
      await CstepArrangement.find({ workspaceId: req.workspaceObjectId, requestId: doc._id }).lean()
    ).filter(arrangementIsUntouchedSeed);
    if (untouched.length > 0) {
      await CstepArrangement.deleteMany({
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
        _id: { $in: untouched.map((a) => a._id) },
      });
    }

    doc.status = "ARRANGED";
    await doc.save();

    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "MARK_ARRANGED",
      ...adminOverrideMark(req),
      comment:
        untouched.length > 0
          ? `Dropped ${untouched.length} untouched seed line(s): ${untouched.map((a) => a.arrangedType).join(", ")}`
          : undefined,
      at: new Date().toISOString(),
    });
    await notifyCstep("ARRANGED", doc, { logEntryId: entry._id });
    await compareAcknowledgedFlights(req, doc);

    res.json({ ok: true, request: publicRequest(doc.toObject()) });
  } catch (err: any) {
    console.error("[CSTEP requests mark-arranged]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to mark travel request arranged" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Change requests — a cancel / rebook against one arranged service on an
 * arranged trip (models/cstep/CstepChangeRequest.ts). Tracks and routes the
 * change only: the Travel Desk makes the booking change by hand — nothing
 * here calls TBO or any supplier.
 *
 *   raise    the traveller (request creator / claimed profile), or this
 *            traveller's Official user / a CSTEP Admin — while ARRANGED or
 *            REPORT_PENDING (report/start auto-fires on open, so a trip that
 *            hasn't happened yet is often REPORT_PENDING already), on a
 *            Flight or Cab line. One OPEN change per line.
 *   list     GET /requests/:id/change-requests — anyone who can read the
 *            request; GET /change-requests — the Official's / Admin's queue.
 *   resolve  the Official / a CSTEP Admin: DONE or DECLINED, note required.
 *
 * While a change is OPEN its line is reopened for the Official: PATCH
 * /arrangements/:lineId and GET /vendor-options admit it outside ARRANGING
 * (lineOpenForChange). Notifications: CHANGE_RAISED → the Official,
 * CHANGE_RESOLVED → the traveller, each keyed on its own CstepApproval entry.
 * ───────────────────────────────────────────────────────────────────── */
const CHANGEABLE_STATUSES = new Set(["ARRANGED", "REPORT_PENDING"]);
const CHANGEABLE_SERVICE_TYPES = new Set<string>(["FLIGHT", "CAB"]);
const CHANGE_KIND_LABEL: Record<CstepChangeKind, string> = { CANCEL: "Cancel", REBOOK: "Rebook" };

/** The traveller themself: the request's creator, or the User who claimed
 * its TravellerProfile (an Admin may have filed on their behalf). */
async function callerIsRequestTraveller(req: any, doc: any): Promise<boolean> {
  const uid = ownerId(req);
  if (String(doc.createdBy) === uid) return true;
  const traveller: any = await TravellerProfile.findOne({ _id: doc.travelerProfileId, workspaceId: req.workspaceObjectId })
    .select("claimedBy")
    .lean();
  return !!traveller?.claimedBy && String(traveller.claimedBy) === uid;
}

/** Is this arrangement line reopened by an OPEN change request? Only while
 * the trip is still at a changeable status — once the report is in, the
 * line feeds the settlement and stays as it is. */
async function lineOpenForChange(req: any, doc: any, lineId: any): Promise<boolean> {
  if (!CHANGEABLE_STATUSES.has(doc.status) || !mongoose.Types.ObjectId.isValid(String(lineId))) return false;
  return !!(await CstepChangeRequest.exists({
    workspaceId: req.workspaceObjectId,
    travelRequestId: doc._id,
    arrangementId: new mongoose.Types.ObjectId(String(lineId)),
    status: "OPEN",
  }));
}

function changeNotifyCtx(cr: any) {
  return {
    kind: cr.kind as CstepChangeKind,
    serviceLabel: SERVICE_LABEL[cr.serviceType] || cr.serviceType,
    details: cr.details,
  };
}

/* POST /requests/:id/change-requests — body { arrangementId, kind, details, reason }. */
router.post("/requests/:id/change-requests", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    const isTraveller = await callerIsRequestTraveller(req, doc);
    if (!isTraveller && !(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only the traveller, their Travel Desk or a CSTEP Admin can request a change" });
    }
    if (isClaimFormType(doc.formType) || !CHANGEABLE_STATUSES.has(doc.status)) {
      return res.status(409).json({ error: "A change can be requested only on an arranged trip, before its travel report is submitted" });
    }

    const body = req.body || {};
    if (!CSTEP_CHANGE_KINDS.includes(body.kind)) return res.status(400).json({ error: "kind must be CANCEL or REBOOK" });
    const details = String(body.details || "").trim();
    const reason = String(body.reason || "").trim();
    if (!details) return res.status(400).json({ error: "Details are required — what to cancel, or the new dates / route" });
    if (!reason) return res.status(400).json({ error: "A reason is required" });
    if (!mongoose.Types.ObjectId.isValid(String(body.arrangementId || ""))) {
      return res.status(400).json({ error: "Pick the arranged service to change" });
    }
    const line: any = await CstepArrangement.findOne({
      _id: new mongoose.Types.ObjectId(String(body.arrangementId)),
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    }).lean();
    if (!line) return res.status(404).json({ error: "Arranged service not found on this request" });
    if (!CHANGEABLE_SERVICE_TYPES.has(line.arrangedType)) {
      return res.status(400).json({ error: "Changes can be requested for flights and cabs only" });
    }

    const uid = new mongoose.Types.ObjectId(ownerId(req));
    let cr: any;
    try {
      cr = await CstepChangeRequest.create({
        workspaceId: req.workspaceObjectId,
        travelRequestId: doc._id,
        arrangementId: line._id,
        serviceType: line.arrangedType,
        kind: body.kind,
        details,
        reason,
        status: "OPEN",
        raisedBy: uid,
        raisedAt: new Date(),
      });
    } catch (err: any) {
      if (err?.code === 11000) return res.status(409).json({ error: "This service already has an open change request" });
      throw err;
    }

    const service = SERVICE_LABEL[line.arrangedType] || line.arrangedType;
    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: isTraveller ? "TRAVELLER" : "OFFICIAL",
      actor: uid,
      action: "CHANGE_REQUEST",
      ...adminOverrideMark(req),
      comment: `${CHANGE_KIND_LABEL[cr.kind as CstepChangeKind]} ${service}: ${details} — Reason: ${reason}`,
      at: new Date().toISOString(),
    });
    cr.raisedLogId = entry._id;
    await cr.save();
    await notifyCstep("CHANGE_RAISED", doc, { logEntryId: entry._id, reason, change: changeNotifyCtx(cr) });

    res.status(201).json({ ok: true, changeRequest: cr.toObject() });
  } catch (err: any) {
    console.error("[CSTEP change-requests POST]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to request the change" });
  }
});

/* GET /requests/:id/change-requests — this request's changes, newest first. */
router.get("/requests/:id/change-requests", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerIsRequestTraveller(req, doc)) && !(await callerCanViewTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Not authorized to view this travel request" });
    }
    const changeRequests = await CstepChangeRequest.find({ workspaceId: req.workspaceObjectId, travelRequestId: doc._id })
      .sort({ raisedAt: -1 })
      .lean();
    res.json({ ok: true, changeRequests });
  } catch (err: any) {
    console.error("[CSTEP change-requests GET one]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load change requests" });
  }
});

/* GET /change-requests?status=OPEN|DONE|DECLINED|ALL — the Official's queue
 * (their travellers' changes), or the workspace Travel Desk's / a CSTEP
 * Admin's (all). Anyone else gets an
 * empty list, same posture as the other queues. Default OPEN. Each row
 * carries the trip's purpose / reference / status and the traveller's name. */
router.get("/change-requests", async (req: any, res: any) => {
  try {
    const status = String(req.query.status || "OPEN").toUpperCase();
    const filter: any = { workspaceId: req.workspaceObjectId };
    if (status !== "ALL") {
      if (!CSTEP_CHANGE_STATUSES.includes(status as any)) return res.status(400).json({ error: "Unknown status" });
      filter.status = status;
    }

    if (!isCstepAdmin(req) && !(await holdsTravelDeskGrant(req))) {
      const mine = await TravellerProfile.find({
        workspaceId: req.workspaceObjectId,
        officialUserId: new mongoose.Types.ObjectId(ownerId(req)),
      })
        .select("_id")
        .lean();
      if (mine.length === 0) return res.json({ ok: true, changeRequests: [] });
      // The traveller lives on the request, so scope by the requests first.
      const theirs = await CstepTravelRequest.find({
        workspaceId: req.workspaceObjectId,
        travelerProfileId: { $in: mine.map((t: any) => t._id) },
      })
        .select("_id")
        .lean();
      filter.travelRequestId = { $in: theirs.map((r: any) => r._id) };
    }

    const crs: any[] = await CstepChangeRequest.find(filter).sort({ raisedAt: -1 }).limit(500).lean();
    const requests: any[] = crs.length
      ? await CstepTravelRequest.find({
          workspaceId: req.workspaceObjectId,
          _id: { $in: [...new Set(crs.map((c) => String(c.travelRequestId)))] },
        })
          .select("_id purpose claimReference status travelerProfileId departureDate returnDate")
          .lean()
      : [];
    const named = new Map((await withTravellerNames(req, requests)).map((r: any) => [String(r._id), r]));
    const rows = crs
      .filter((c) => named.has(String(c.travelRequestId)))
      .map((c) => {
        const r: any = named.get(String(c.travelRequestId));
        return {
          ...c,
          request: {
            _id: r._id,
            purpose: r.purpose,
            claimReference: r.claimReference,
            status: r.status,
            departureDate: r.departureDate,
            returnDate: r.returnDate,
            travellerName: r.travellerName,
          },
        };
      });
    res.json({ ok: true, changeRequests: rows });
  } catch (err: any) {
    console.error("[CSTEP change-requests GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to list change requests" });
  }
});

/* POST /change-requests/:id/resolve — body { status: DONE | DECLINED, note }.
 * Resolvable at any request status (a change left open when the trip moved
 * on can still be closed); only the reopened-line editing is status-bound. */
router.post("/change-requests/:id/resolve", async (req: any, res: any) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ error: "Change request not found" });
    const cr: any = await CstepChangeRequest.findOne({
      _id: new mongoose.Types.ObjectId(req.params.id),
      workspaceId: req.workspaceObjectId,
    });
    if (!cr) return res.status(404).json({ error: "Change request not found" });
    const doc = await loadRequest(req, String(cr.travelRequestId));
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can resolve a change request" });
    }

    const body = req.body || {};
    if (body.status !== "DONE" && body.status !== "DECLINED") {
      return res.status(400).json({ error: "status must be DONE or DECLINED" });
    }
    const note = String(body.note || "").trim();
    if (!note) return res.status(400).json({ error: "A note is required" });

    const uid = new mongoose.Types.ObjectId(ownerId(req));
    const now = new Date();
    // Conditional on OPEN, so two resolvers racing can't both close it.
    const resolved: any = await CstepChangeRequest.findOneAndUpdate(
      { _id: cr._id, workspaceId: req.workspaceObjectId, status: "OPEN" },
      { $set: { status: body.status, handledBy: uid, handledAt: now, resolutionNote: note } },
      { new: true },
    );
    if (!resolved) return res.status(409).json({ error: "This change request is already resolved" });

    const service = SERVICE_LABEL[resolved.serviceType] || resolved.serviceType;
    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: uid,
      action: "CHANGE_RESOLVE",
      ...adminOverrideMark(req),
      comment: `${CHANGE_KIND_LABEL[resolved.kind as CstepChangeKind]} ${service} — ${body.status === "DONE" ? "Done" : "Declined"}: ${note}`,
      at: now.toISOString(),
    });
    await CstepChangeRequest.updateOne(
      { _id: resolved._id, workspaceId: req.workspaceObjectId },
      { $set: { resolvedLogId: entry._id } },
    );
    await notifyCstep("CHANGE_RESOLVED", doc, {
      logEntryId: entry._id,
      change: { ...changeNotifyCtx(resolved), outcome: body.status, resolutionNote: note },
    });

    res.json({ ok: true, changeRequest: { ...resolved.toObject(), resolvedLogId: entry._id } });
  } catch (err: any) {
    console.error("[CSTEP change-requests resolve]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to resolve the change request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Step 4 — Travel Report. After ARRANGED, the traveller (the request's
 * creator) files their own post-trip itinerary: an Onward and a Return
 * journey table of legs, seeded once from the Step 3 CstepArrangement rows
 * and freely editable while REPORT_PENDING. Every route below is gated to
 * the request's creator only — this is the traveller's own report, not a
 * CSTEP Admin/Official/Approver action (unlike every route above). Once
 * submitted (REPORT_SUBMITTED), it is visible to the Admin for Step 5
 * verification — not built here.
 * ───────────────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/report/start — creator-only, ARRANGED → REPORT_PENDING,
 * seeds ONWARD legs from Step 3's arrangement rows if not already seeded.
 * Idempotent like start-arranging/start-review: re-opening an
 * already-REPORT_PENDING request is a no-op on the status transition and
 * the audit log, and seeding is separately guarded so it never repeats.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/report/start", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid) {
      return res.status(403).json({ error: "Only the creator can file this travel report" });
    }
    if (doc.status !== "ARRANGED" && doc.status !== "REPORT_PENDING") {
      return res.status(409).json({ error: "Only an arranged travel request can start its travel report" });
    }

    if (doc.status === "ARRANGED") {
      doc.status = "REPORT_PENDING";
      await doc.save();

      await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "TRAVELER",
        actor: new mongoose.Types.ObjectId(uid),
        action: "START_REPORT",
        at: new Date().toISOString(),
      });
    }

    const alreadySeeded = await CstepReportLeg.exists({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    });
    if (!alreadySeeded) {
      const arrangements = await CstepArrangement.find({
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
      }).lean();
      const seedRows = seedReportLegs(arrangements, doc);
      if (seedRows.length > 0) {
        await CstepReportLeg.insertMany(
          seedRows.map((row) => ({
            ...row,
            workspaceId: req.workspaceObjectId,
            requestId: doc._id,
            createdBy: new mongoose.Types.ObjectId(uid),
          })),
        );
        await markPacketStale(req.workspaceObjectId, doc._id);
      }
    }

    const legs = await CstepReportLeg.find({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    })
      .sort({ createdAt: 1 })
      .lean();

    res.json({ ok: true, request: doc.toObject(), legs });
  } catch (err: any) {
    console.error("[CSTEP requests report start]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to start the travel report" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /requests/:id/report — the creator, a CSTEP Admin, or this
 * traveller's Official user may VIEW (mutations below stay creator-only).
 * Widened from creator-only (Step 4) so the Processing board's "Report
 * Submitted" tab can actually open into a readable report — Step 5
 * verification actions aren't built yet, but viewing must work now.
 * Returns every leg (onward + return), with a presigned view URL for any
 * leg that has an uploaded attachment. Display-only — never writes.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/requests/:id/report", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    const isOwner = String(doc.createdBy) === uid;
    if (!isOwner && !(await callerCanViewTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Not authorized to view this travel report" });
    }

    const legs = await CstepReportLeg.find({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    })
      .sort({ createdAt: 1 })
      .lean();

    const attachmentIds = legs.map((l: any) => l.attachmentId).filter(Boolean);
    const attachments = attachmentIds.length
      ? await CstepAttachment.find({
          workspaceId: req.workspaceObjectId,
          _id: { $in: attachmentIds },
        }).lean()
      : [];
    const attachmentById = new Map(attachments.map((a: any) => [String(a._id), a]));

    const legsWithAttachments = await Promise.all(
      legs.map(async (leg: any) => {
        if (!leg.attachmentId) return leg;
        const att: any = attachmentById.get(String(leg.attachmentId));
        if (!att) return leg;
        const url = await presignGetObject({
          bucket: env.S3_BUCKET,
          key: att.s3Key,
          filename: att.originalName,
          view: true,
          contentType: att.mime,
        });
        return { ...leg, attachment: { _id: att._id, originalName: att.originalName, mime: att.mime, url } };
      }),
    );

    // P1 — a linked booked leg shows the Travel Desk's booking documents,
    // read live from its arrangement (a voucher attached after report/start
    // still appears), and the traveller's own travel proof.
    const linkedArrangementIds = (legs as any[]).filter(isLinkedBookedLeg).map((l) => l.arrangementId);
    const linkedArrangements: any[] = linkedArrangementIds.length
      ? await CstepArrangement.find({ workspaceId: req.workspaceObjectId, requestId: doc._id, _id: { $in: linkedArrangementIds } })
          .select("attachmentIds")
          .lean()
      : [];
    const bookingDocIdsByArrangement = new Map(linkedArrangements.map((a) => [String(a._id), a.attachmentIds || []]));
    const presigned = await presignAttachmentsById(req.workspaceObjectId, [
      ...linkedArrangements.flatMap((a) => a.attachmentIds || []),
      ...(legs as any[]).flatMap((l) => [...(l.boardingPassAttachmentIds || []), ...(l.travelProofAttachmentIds || [])]),
    ]);
    const withBooking = legsWithAttachments.map((leg: any) =>
      isLinkedBookedLeg(leg)
        ? {
            ...leg,
            bookingDocuments: pickPresigned(presigned, bookingDocIdsByArrangement.get(String(leg.arrangementId))),
            boardingPasses: pickPresigned(presigned, leg.boardingPassAttachmentIds),
            travelProofs: pickPresigned(presigned, leg.travelProofAttachmentIds),
          }
        : leg,
    );

    res.json({ ok: true, legs: withBooking });
  } catch (err: any) {
    console.error("[CSTEP requests report GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load the travel report" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/report/legs — creator-only, adds a leg (SEEDED rows
 * are added at start; this is for the traveller's own additions). Only
 * while REPORT_PENDING.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/report/legs", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid) {
      return res.status(403).json({ error: "Only the creator can edit this travel report" });
    }
    if (doc.status !== "REPORT_PENDING") {
      return res.status(409).json({ error: "The travel report can only be edited while it is in progress" });
    }

    const body = req.body || {};
    const direction: CstepReportDirection | null =
      body.direction === "ONWARD" || body.direction === "RETURN" ? body.direction : null;
    if (!direction) return res.status(400).json({ error: "direction must be ONWARD or RETURN" });

    // "+ Add back" (#7): restoring a removed "Booked by CSTEP" leg names the
    // booked service it came from. The leg is rebuilt from that arrangement
    // exactly as report/start seeded it — SEEDED, not ADDED — so settlement
    // pairs it with the arrangement's own OFFICIAL line instead of adding a
    // second one for the same booking.
    if (body.arrangementId !== undefined && body.arrangementId !== null && body.arrangementId !== "") {
      if (!mongoose.isValidObjectId(String(body.arrangementId))) {
        return res.status(400).json({ error: "Invalid arrangement id" });
      }
      const arrangements: any[] = await CstepArrangement.find({ workspaceId: req.workspaceObjectId, requestId: doc._id })
        .sort({ createdAt: 1, _id: 1 })
        .lean();
      const a = arrangements.find((x) => String(x._id) === String(body.arrangementId));
      if (!a || !arrangementIsReal(a)) {
        return res.status(404).json({ error: "Booked service not found on this request" });
      }
      // Module C — a company-paid expense the Travel Desk added at
      // settlement is not a travel-report leg (it survives a send-back on its
      // own, re-seeded onto the next settlement).
      if (a.deskExpenseCategory) {
        return res.status(409).json({ error: "This expense was added by the Travel Desk at settlement — it can't be added to the travel report" });
      }
      // Module D — nor a rebooking's charge, nor a cancelled booking.
      if (a.changeRequestId || a.cancelled) {
        return res.status(409).json({ error: a.cancelled ? "This booking was cancelled — it can't be added to the travel report" : "A rebooking charge isn't a travel-report leg" });
      }
      // One seeded leg per booked service of that mode — refuse a second
      // add-back (a double click) rather than stack an extra booked leg.
      const bookedOfMode = arrangements.filter(
        (x) => arrangementIsReal(x) && !x.deskExpenseCategory && !x.changeRequestId && !x.cancelled && x.arrangedType === a.arrangedType,
      ).length;
      const seededOfMode = await CstepReportLeg.countDocuments({
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
        source: "SEEDED",
        paidBy: "CSTEP",
        travelMode: a.arrangedType,
      });
      // P1 — and never a second leg linked to the same booking.
      const linkedAlready = await CstepReportLeg.exists({ workspaceId: req.workspaceObjectId, requestId: doc._id, arrangementId: a._id });
      if (seededOfMode >= bookedOfMode || linkedAlready) {
        return res.status(409).json({ error: "This booked service is already on the travel report" });
      }
      // Module B — the route the report/start seed gives this booking, when
      // it comes back in that same direction (another direction is the
      // traveller's own call: the route stays blank for them to fill).
      // The bare seed carries no route of its own: the line's route (2026-12-20)
      // comes back only through seededRow, i.e. only in the seed's direction.
      const [{ fromLocation: _seedFrom, toLocation: _seedTo, fromDate: _seedDate, ...seed }] = buildSeedReportLegs([a]);
      const seededRow = seedReportLegs(arrangements, doc).find((r) => String(r.arrangementId) === String(a._id));
      const route: CstepSeedLegRoute =
        seededRow && seededRow.direction === direction
          ? { fromLocation: seededRow.fromLocation, toLocation: seededRow.toLocation, fromDate: seededRow.fromDate, toDate: seededRow.toDate }
          : {};
      const restored = await CstepReportLeg.create({
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
        ...withSeedRoute(seed, route),
        direction,
        createdBy: new mongoose.Types.ObjectId(uid),
      });
      await markPacketStale(req.workspaceObjectId, doc._id);
      return res.status(201).json({ ok: true, leg: restored.toObject() });
    }

    if (!CSTEP_SERVICE_TYPES.includes(body.travelMode)) {
      return res.status(400).json({ error: "travelMode is required and must be a recognized service type" });
    }
    if (body.fromDate && !isValidDateStr(body.fromDate)) {
      return res.status(400).json({ error: "fromDate is not a valid date" });
    }
    if (body.toDate && !isValidDateStr(body.toDate)) {
      return res.status(400).json({ error: "toDate is not a valid date" });
    }

    let fare: number | undefined;
    if (body.fare !== undefined && body.fare !== null && body.fare !== "") {
      const n = Number(body.fare);
      if (!isFinite(n) || n < 0) return res.status(400).json({ error: "fare must be a non-negative number" });
      fare = n;
    }

    const currency = String(body.currency || "INR").trim().toUpperCase() || "INR";
    if (!/^[A-Z]{3}$/.test(currency)) {
      return res.status(400).json({ error: "currency must be a 3-letter ISO code" });
    }

    let paidBy: CstepReportPaidBy = "SELF";
    if (body.paidBy !== undefined) {
      if (body.paidBy !== "CSTEP" && body.paidBy !== "SELF") {
        return res.status(400).json({ error: "paidBy must be CSTEP or SELF" });
      }
      paidBy = body.paidBy;
    }

    const leg = await CstepReportLeg.create({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      direction,
      fromLocation: body.fromLocation ? String(body.fromLocation).trim() : undefined,
      fromDate: body.fromDate || undefined,
      toLocation: body.toLocation ? String(body.toLocation).trim() : undefined,
      toDate: body.toDate || undefined,
      travelMode: body.travelMode,
      fare,
      currency,
      paidBy,
      remarks: body.remarks ? String(body.remarks).trim() : undefined,
      source: "ADDED",
      createdBy: new mongoose.Types.ObjectId(uid),
    });
    await markPacketStale(req.workspaceObjectId, doc._id);

    res.status(201).json({ ok: true, leg: leg.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests report legs POST]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to add the report leg" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /requests/:id/report/legs/:legId — creator-only, edits one leg
 * (any field, including a SEEDED row's carried-over values). Only touches
 * fields present in the body — matches the Step 3 arrangement PATCH's
 * "only touch what was sent" discipline. Only while REPORT_PENDING.
 * ───────────────────────────────────────────────────────────────────── */
router.patch("/requests/:id/report/legs/:legId", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid) {
      return res.status(403).json({ error: "Only the creator can edit this travel report" });
    }
    if (doc.status !== "REPORT_PENDING") {
      return res.status(409).json({ error: "The travel report can only be edited while it is in progress" });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.legId)) {
      return res.status(400).json({ error: "Invalid report leg id" });
    }
    const leg = await CstepReportLeg.findOne({
      _id: req.params.legId,
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    });
    if (!leg) return res.status(404).json({ error: "Report leg not found" });

    const body = req.body || {};

    // P1 — a booked (linked) leg is the Travel Desk's booking: its mode,
    // fare, currency and "Booked by CSTEP" are locked, so it can't be turned
    // into a self-paid claim. Re-sending the value it already has is fine.
    if (isLinkedBookedLeg(leg)) {
      const fareSent = "fare" in body ? (body.fare === null || body.fare === "" ? undefined : Number(body.fare)) : leg.fare;
      const curSent = "currency" in body ? String(body.currency || "INR").trim().toUpperCase() || "INR" : leg.currency || "INR";
      if (
        ("travelMode" in body && body.travelMode !== leg.travelMode) ||
        ("paidBy" in body && body.paidBy !== leg.paidBy) ||
        (fareSent ?? null) !== (leg.fare ?? null) ||
        curSent !== (leg.currency || "INR")
      ) {
        return res.status(409).json({ error: "This leg is a Travel Desk booking — its mode, fare and Booked by CSTEP can't be changed" });
      }
      if ("noBill" in body && body.noBill === true) {
        return res.status(409).json({ error: "This leg is covered by the Travel Desk's booking document — it needs no bill" });
      }
    }

    if ("direction" in body) {
      if (body.direction !== "ONWARD" && body.direction !== "RETURN") {
        return res.status(400).json({ error: "direction must be ONWARD or RETURN" });
      }
      leg.direction = body.direction;
    }
    if ("fromLocation" in body) leg.fromLocation = String(body.fromLocation || "").trim() || undefined;
    if ("fromDate" in body) {
      if (body.fromDate && !isValidDateStr(body.fromDate)) {
        return res.status(400).json({ error: "fromDate is not a valid date" });
      }
      leg.fromDate = body.fromDate || undefined;
    }
    if ("toLocation" in body) leg.toLocation = String(body.toLocation || "").trim() || undefined;
    if ("toDate" in body) {
      if (body.toDate && !isValidDateStr(body.toDate)) {
        return res.status(400).json({ error: "toDate is not a valid date" });
      }
      leg.toDate = body.toDate || undefined;
    }
    if ("travelMode" in body) {
      if (!CSTEP_SERVICE_TYPES.includes(body.travelMode)) {
        return res.status(400).json({ error: "travelMode is not a recognized service type" });
      }
      leg.travelMode = body.travelMode;
    }
    if ("fare" in body) {
      if (body.fare === null || body.fare === "") {
        leg.fare = undefined;
      } else {
        const n = Number(body.fare);
        if (!isFinite(n) || n < 0) return res.status(400).json({ error: "fare must be a non-negative number" });
        leg.fare = n;
      }
    }
    if ("currency" in body) {
      const cur = String(body.currency || "INR").trim().toUpperCase() || "INR";
      if (!/^[A-Z]{3}$/.test(cur)) return res.status(400).json({ error: "currency must be a 3-letter ISO code" });
      leg.currency = cur;
    }
    if ("paidBy" in body) {
      if (body.paidBy !== "CSTEP" && body.paidBy !== "SELF") {
        return res.status(400).json({ error: "paidBy must be CSTEP or SELF" });
      }
      leg.paidBy = body.paidBy;
    }
    if ("remarks" in body) leg.remarks = String(body.remarks || "").trim() || undefined;
    if ("noBill" in body) {
      if (typeof body.noBill !== "boolean") return res.status(400).json({ error: "noBill must be true or false" });
      // A leg with a document is never also "No bill" (the claim's rule).
      if (body.noBill && leg.attachmentId) {
        return res.status(409).json({ error: "This leg already has a supporting document" });
      }
      leg.noBill = body.noBill;
    }
    // "Boarding pass not available" is retired (2026-12-20): a boarding
    // pass is optional, so there is nothing to declare. Clearing an old tick
    // (false) is still accepted; setting it is refused.
    if ("boardingPassUnavailable" in body) {
      if (typeof body.boardingPassUnavailable !== "boolean") {
        return res.status(400).json({ error: "boardingPassUnavailable must be true or false" });
      }
      if (body.boardingPassUnavailable) {
        return res.status(400).json({ error: "A boarding pass is optional — there is no \"not available\" declaration any more" });
      }
      leg.boardingPassUnavailable = false;
    }

    await leg.save();
    await markPacketStale(req.workspaceObjectId, doc._id);
    res.json({ ok: true, leg: leg.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests report legs PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update the report leg" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * DELETE /requests/:id/report/legs/:legId — creator-only, removes a leg
 * (SEEDED or ADDED — both are freely removable while in progress; only the
 * underlying CstepArrangement row that seeded it, if any, is untouched).
 * Only while REPORT_PENDING.
 * ───────────────────────────────────────────────────────────────────── */
router.delete("/requests/:id/report/legs/:legId", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid) {
      return res.status(403).json({ error: "Only the creator can edit this travel report" });
    }
    if (doc.status !== "REPORT_PENDING") {
      return res.status(409).json({ error: "The travel report can only be edited while it is in progress" });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.legId)) {
      return res.status(400).json({ error: "Invalid report leg id" });
    }

    const leg = await CstepReportLeg.findOneAndDelete({
      _id: req.params.legId,
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    });
    if (!leg) return res.status(404).json({ error: "Report leg not found" });
    await markPacketStale(req.workspaceObjectId, doc._id);

    res.json({ ok: true });
  } catch (err: any) {
    console.error("[CSTEP requests report legs DELETE]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to remove the report leg" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/report/legs/:legId/attachment — creator-only, uploads
 * one document (receipt/boarding pass) for a leg via the SAME S3 mechanism
 * used elsewhere in this codebase (multer memory storage → uploadBufferToS3
 * → CstepAttachment record → presigned view URL on read) — no new upload
 * path. Links the CstepClaim if one exists for this request (TOUR_PROPOSAL
 * only — an EVENT_REQUEST never has one; travelRequestId always links
 * regardless). Only while REPORT_PENDING.
 * ───────────────────────────────────────────────────────────────────── */
router.post(
  "/requests/:id/report/legs/:legId/attachment",
  reportAttachmentMw,
  async (req: any, res: any) => {
    try {
      const doc = await loadRequest(req, req.params.id);
      if (!doc) return res.status(404).json({ error: "Travel request not found" });

      const uid = ownerId(req);
      if (String(doc.createdBy) !== uid) {
        return res.status(403).json({ error: "Only the creator can edit this travel report" });
      }
      if (doc.status !== "REPORT_PENDING") {
        return res.status(409).json({ error: "The travel report can only be edited while it is in progress" });
      }
      if (!mongoose.Types.ObjectId.isValid(req.params.legId)) {
        return res.status(400).json({ error: "Invalid report leg id" });
      }
      const leg = await CstepReportLeg.findOne({
        _id: req.params.legId,
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
      });
      if (!leg) return res.status(404).json({ error: "Report leg not found" });
      // P1 — a booked leg's bill is the Travel Desk's booking document; the
      // traveller adds only travel proof (POST …/travel-proof).
      if (isLinkedBookedLeg(leg)) {
        return res.status(409).json({ error: "This leg is covered by the Travel Desk's booking document — add a boarding pass or ticket as travel proof instead" });
      }

      const file = req.file;
      if (!file || !file.buffer) return res.status(400).json({ error: "File is required" });

      const uploaded = await uploadBufferToS3({
        buffer: file.buffer,
        mime: file.mimetype,
        originalName: file.originalname,
        customerId: String(req.workspaceObjectId),
        createdBy: uid,
        keyPrefix: `cstep/report-legs/${req.workspaceObjectId}/${doc._id}`,
      });

      const claim: any = await CstepClaim.findOne({
        workspaceId: req.workspaceObjectId,
        travelRequestId: doc._id,
      })
        .select("_id")
        .lean();

      const attachment = await CstepAttachment.create({
        workspaceId: req.workspaceObjectId,
        ...(claim ? { claimId: claim._id } : {}),
        travelRequestId: doc._id,
        s3Key: uploaded.key,
        originalName: file.originalname,
        mime: file.mimetype,
        documentType: REPORT_DOCUMENT_TYPE_BY_MODE[leg.travelMode as CstepServiceType] || "OTHER",
        createdBy: new mongoose.Types.ObjectId(uid),
      });

      leg.attachmentId = attachment._id;
      leg.noBill = false; // a document replaces a "No bill available" tick
      await leg.save();
      await markPacketStale(req.workspaceObjectId, doc._id);

      const url = await presignGetObject({
        bucket: env.S3_BUCKET,
        key: attachment.s3Key,
        filename: attachment.originalName,
        view: true,
        contentType: attachment.mime,
      });

      res.status(201).json({
        ok: true,
        leg: leg.toObject(),
        attachment: { _id: attachment._id, originalName: attachment.originalName, mime: attachment.mime, url },
      });
    } catch (err: any) {
      console.error("[CSTEP requests report legs attachment]", err?.message);
      res.status(500).json({ error: err?.message || "Failed to upload the attachment" });
    }
  },
);

/** P1 — stores one uploaded file for a request (same S3 + CstepAttachment
 * pattern as the leg upload above) and returns the CstepAttachment. */
async function storeRequestAttachment(
  req: any,
  doc: any,
  file: any,
  documentType: CstepDocumentType,
  keyPrefix: string,
): Promise<any> {
  const uid = ownerId(req);
  const uploaded = await uploadBufferToS3({
    buffer: file.buffer,
    mime: file.mimetype,
    originalName: file.originalname,
    customerId: String(req.workspaceObjectId),
    createdBy: uid,
    keyPrefix,
  });
  const claim: any = await CstepClaim.findOne({ workspaceId: req.workspaceObjectId, travelRequestId: doc._id }).select("_id").lean();
  return CstepAttachment.create({
    workspaceId: req.workspaceObjectId,
    ...(claim ? { claimId: claim._id } : {}),
    travelRequestId: doc._id,
    s3Key: uploaded.key,
    originalName: file.originalname,
    mime: file.mimetype,
    documentType,
    createdBy: new mongoose.Types.ObjectId(uid),
  });
}

/** P1 — loads a report leg for the traveller's travel-proof routes: creator
 * only, REPORT_PENDING only, and only a booked (linked) FLIGHT / TRAIN / BUS
 * leg. Sends the refusal itself and returns null when it refuses. */
async function loadTravelProofLeg(req: any, res: any): Promise<{ doc: any; leg: any; field: "boardingPassAttachmentIds" | "travelProofAttachmentIds" } | null> {
  const doc = await loadRequest(req, req.params.id);
  if (!doc) {
    res.status(404).json({ error: "Travel request not found" });
    return null;
  }
  if (String(doc.createdBy) !== ownerId(req)) {
    res.status(403).json({ error: "Only the creator can edit this travel report" });
    return null;
  }
  if (doc.status !== "REPORT_PENDING") {
    res.status(409).json({ error: "The travel report can only be edited while it is in progress" });
    return null;
  }
  if (!mongoose.Types.ObjectId.isValid(req.params.legId)) {
    res.status(400).json({ error: "Invalid report leg id" });
    return null;
  }
  const leg = await CstepReportLeg.findOne({ _id: req.params.legId, workspaceId: req.workspaceObjectId, requestId: doc._id });
  if (!leg) {
    res.status(404).json({ error: "Report leg not found" });
    return null;
  }
  const field = TRAVEL_PROOF_FIELD_BY_MODE[leg.travelMode as CstepServiceType];
  if (!isLinkedBookedLeg(leg) || !field) {
    res.status(409).json({ error: "Travel proof is added only to a flight, train or bus booked by the Travel Desk" });
    return null;
  }
  return { doc, leg, field };
}

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/report/legs/:legId/travel-proof — P1. The traveller's
 * only input on a booked leg: a FLIGHT's boarding pass (BOARDING_PASS, into
 * boardingPassAttachmentIds — several for a return / connecting flight; it
 * clears "Boarding pass not available"), or a TRAIN / BUS ticket as
 * optional proof (travelProofAttachmentIds). One file per call, appended.
 * DELETE …/travel-proof/:attachmentId takes one off again.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/report/legs/:legId/travel-proof", reportAttachmentMw, async (req: any, res: any) => {
  try {
    const loaded = await loadTravelProofLeg(req, res);
    if (!loaded) return;
    const { doc, leg, field } = loaded;
    const file = req.file;
    if (!file || !file.buffer) return res.status(400).json({ error: "File is required" });

    const attachment = await storeRequestAttachment(
      req,
      doc,
      file,
      field === "boardingPassAttachmentIds" ? "BOARDING_PASS" : "ETICKET",
      `cstep/report-legs/${req.workspaceObjectId}/${doc._id}`,
    );
    leg.set(field, [...(leg.get(field) || []), attachment._id]);
    if (field === "boardingPassAttachmentIds") leg.boardingPassUnavailable = false; // a pass replaces the tick
    await leg.save();
    await markPacketStale(req.workspaceObjectId, leg.requestId);

    const presigned = await presignAttachmentsById(req.workspaceObjectId, [attachment._id]);
    res.status(201).json({ ok: true, leg: leg.toObject(), attachment: presigned.get(String(attachment._id)) });
  } catch (err: any) {
    console.error("[CSTEP requests report legs travel-proof]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to upload the travel proof" });
  }
});

router.delete("/requests/:id/report/legs/:legId/travel-proof/:attachmentId", async (req: any, res: any) => {
  try {
    const loaded = await loadTravelProofLeg(req, res);
    if (!loaded) return;
    const { leg, field } = loaded;
    const current: any[] = leg.get(field) || [];
    const next = current.filter((x) => String(x) !== String(req.params.attachmentId));
    if (next.length === current.length) return res.status(404).json({ error: "That document is not on this leg" });
    leg.set(field, next.length ? next : undefined);
    await leg.save();
    await markPacketStale(req.workspaceObjectId, leg.requestId);
    res.json({ ok: true, leg: leg.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests report legs travel-proof DELETE]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to remove the travel proof" });
  }
});

/** P1 — request statuses where the Travel Desk may attach (or remove) a
 * booking document on an arrangement line: while arranging, and on through
 * the report and its approval to the settlement's finalize (late vouchers —
 * a hotel folio arrives after the stay). Finalize moves the request out of
 * REPORT_SUBMITTED, so the window closes there. */
const BOOKING_DOCUMENT_STATUSES = new Set(["ARRANGING", "ARRANGED", "REPORT_PENDING", "REPORT_UNDER_APPROVAL", "REPORT_SUBMITTED"]);

/* ─────────────────────────────────────────────────────────────────────
 * Module D — POST /requests/:id/arrangements/:lineId/cancel: the Travel Desk
 * (or a CSTEP Admin, as an override) marks a booking cancelled and records
 * the vendor's credit note. From ARRANGING until the settlement is finalized
 * (a credit note after finalize is out of scope). Tour / Event only.
 *
 * Body: { ref, amount, currency (default INR), exchangeRate (a foreign
 * credit), rateSource?, rateDate? }. 0 < credit (INR) ≤ the booking's INR
 * amount — the vendor may keep a cancellation fee.
 *
 * Writes a CstepCreditNote (againstPaid = the booking was already paid), the
 * booking's cancelled snapshot, and — if the settlement is open — its
 * negative CREDIT_NOTE line, then recomputes and flags both PDFs stale. Logs
 * CANCEL_BOOKING with the ref and amount.
 * ───────────────────────────────────────────────────────────────────── */
const money2 = (v: any) => Math.round(Number(v || 0) * 100) / 100;

/** The cancellation window: from ARRANGING up to a finalized settlement. */
async function cancellationWindowOpen(req: any, doc: any): Promise<boolean> {
  if (isClaimFormType(doc.formType) || !BOOKING_DOCUMENT_STATUSES.has(doc.status)) return false;
  const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id }).select("status").lean();
  return !settlement || settlement.status === "VERIFYING";
}

router.post("/requests/:id/arrangements/:lineId/cancel", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (isClaimFormType(doc.formType)) return res.status(409).json({ error: "A claim has no bookings to cancel" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (!(await cancellationWindowOpen(req, doc))) {
      return res.status(409).json({ error: "A booking can be cancelled from arranging until the settlement is finalized" });
    }
    if (!mongoose.isValidObjectId(String(req.params.lineId))) return res.status(400).json({ error: "Invalid arrangement line id" });
    const line: any = await CstepArrangement.findOne({ _id: req.params.lineId, workspaceId: req.workspaceObjectId, requestId: doc._id });
    if (!line) return res.status(404).json({ error: "Arrangement line not found" });
    if (line.cancelled || line.creditNoteId) return res.status(409).json({ error: "This booking is already cancelled" });
    if (!(money2(line.amountInr) > 0)) {
      return res.status(409).json({ error: "This booking has no INR amount — set its amount before recording a credit note" });
    }

    const body = req.body || {};
    const ref = String(body.ref || "").trim();
    if (!ref) return res.status(400).json({ error: "ref (the credit note number) is required" });
    if (ref.length > 100) return res.status(400).json({ error: "ref is too long (100 characters max)" });
    const amountResult = computeArrangementAmountFields({
      currency: body.currency,
      amount: body.amount,
      exchangeRate: body.exchangeRate,
      rateSource: body.rateSource || undefined,
      rateDate: body.rateDate || undefined,
    });
    if (!amountResult.ok) return res.status(400).json({ error: amountResult.error });
    const f = amountResult.fields;
    if (!(Number(f.amount) > 0)) return res.status(400).json({ error: "The credit amount must be more than 0" });
    if (!(Number(f.amountInr) > 0)) return res.status(400).json({ error: `exchangeRate is required for a credit in ${f.currency}` });
    const creditInr = money2(f.amountInr);
    if (creditInr > money2(line.amountInr)) {
      return res.status(400).json({
        error: `The credit (${inrText(creditInr)}) can't be more than the booking (${inrText(line.amountInr)})`,
        bookingAmountInr: line.amountInr,
      });
    }

    const uid = new mongoose.Types.ObjectId(ownerId(req));
    const now = new Date();
    const note: any = await CstepCreditNote.create({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      arrangementId: line._id,
      ref,
      currency: f.currency || "INR",
      amount: f.amount,
      exchangeRate: f.exchangeRate,
      rateDate: f.rateDate,
      rateSource: f.rateSource,
      amountInr: creditInr,
      againstPaid: line.paymentStatus === "PAID",
      recordedBy: uid,
      recordedAt: now,
    });
    line.cancelled = true;
    line.cancelledAt = now;
    line.cancelledBy = uid;
    line.creditNoteId = note._id;
    line.creditInr = creditInr;
    line.creditNoteRef = ref;
    line.creditAgainstPaid = note.againstPaid;
    await line.save();

    // The open settlement gets the credit line now; otherwise
    // /settlement/start seeds it (buildSeedSettlementLines).
    const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id });
    let creditLine: any = null;
    if (settlement) {
      creditLine = await CstepSettlementLine.create({
        ...creditNoteLine(line, note),
        claimedAmountInr: -creditInr,
        workspaceId: req.workspaceObjectId,
        settlementId: settlement._id,
        requestId: doc._id,
        createdBy: uid,
      });
      const allLines = await CstepSettlementLine.find({ workspaceId: req.workspaceObjectId, settlementId: settlement._id }).lean();
      applySettlementTotals(settlement, allLines as any[], doc);
      await settlement.save();
    }
    await markRenderedStale(req.workspaceObjectId, doc._id);

    const service = `${SERVICE_LABEL[line.arrangedType] || line.arrangedType}${line.details ? ` — ${line.details}` : ""}`;
    const foreign = f.currency !== "INR" ? ` (${f.amount} ${f.currency} @ ${f.exchangeRate})` : "";
    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: uid,
      action: "CANCEL_BOOKING",
      ...adminOverrideMark(req),
      comment:
        `Cancelled ${service} (${inrText(line.amountInr)}) — credit note ${ref}: −${inrText(creditInr)}${foreign}` +
        (note.againstPaid ? " · against the paid booking" : "") +
        (creditInr < money2(line.amountInr) ? ` · vendor keeps ${inrText(money2(line.amountInr) - creditInr)}` : " · full credit"),
      at: now.toISOString(),
    });

    res.status(201).json({
      ok: true,
      line: line.toObject(),
      creditNote: note.toObject(),
      ...(creditLine ? { settlementLine: creditLine.toObject(), settlement: settlement.toObject() } : {}),
    });
  } catch (err: any) {
    console.error("[CSTEP requests arrangement cancel]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to cancel the booking" });
  }
});

/** P1 — loads an arrangement line for the Desk's booking-document routes.
 * Sends the refusal itself and returns null when it refuses. */
async function loadBookingDocumentLine(req: any, res: any): Promise<{ doc: any; line: any } | null> {
  const doc = await loadRequest(req, req.params.id);
  if (!doc) {
    res.status(404).json({ error: "Travel request not found" });
    return null;
  }
  if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
    res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    return null;
  }
  if (!mongoose.Types.ObjectId.isValid(req.params.lineId)) {
    res.status(400).json({ error: "Invalid arrangement line id" });
    return null;
  }
  const open = BOOKING_DOCUMENT_STATUSES.has(doc.status) || (await lineOpenForChange(req, doc, req.params.lineId));
  if (!open) {
    res.status(409).json({ error: "A booking document can be attached from arranging until the settlement is finalized" });
    return null;
  }
  const line = await CstepArrangement.findOne({ _id: req.params.lineId, workspaceId: req.workspaceObjectId, requestId: doc._id });
  if (!line) {
    res.status(404).json({ error: "Arrangement line not found" });
    return null;
  }
  return { doc, line };
}

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/arrangements/:lineId/attachment — P1. The Travel Desk
 * attaches a booking document (e-ticket, hotel folio, cab voucher…) to the
 * service it arranged; documentType follows the arranged type. One file per
 * call, appended to attachmentIds. The booked report leg linked to this line
 * and its settlement line read them from here, live. Logged as
 * ARRANGE_SERVICE. DELETE …/attachment/:attachmentId takes one off.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/arrangements/:lineId/attachment", reportAttachmentMw, async (req: any, res: any) => {
  try {
    const loaded = await loadBookingDocumentLine(req, res);
    if (!loaded) return;
    const { doc, line } = loaded;
    const file = req.file;
    if (!file || !file.buffer) return res.status(400).json({ error: "File is required" });

    const attachment = await storeRequestAttachment(
      req,
      doc,
      file,
      REPORT_DOCUMENT_TYPE_BY_MODE[line.arrangedType as CstepServiceType] || "OTHER",
      `cstep/arrangements/${req.workspaceObjectId}/${doc._id}`,
    );
    line.attachmentIds = [...(line.attachmentIds || []), attachment._id];
    await line.save();
    await markPacketStale(req.workspaceObjectId, doc._id);

    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "ARRANGE_SERVICE",
      ...adminOverrideMark(req),
      comment: `Booking document attached to ${SERVICE_LABEL[line.arrangedType] || line.arrangedType}${line.details ? ` — ${line.details}` : ""}: ${file.originalname}`,
      at: new Date().toISOString(),
    });

    const presigned = await presignAttachmentsById(req.workspaceObjectId, [attachment._id]);
    res.status(201).json({ ok: true, line: line.toObject(), attachment: presigned.get(String(attachment._id)) });
  } catch (err: any) {
    console.error("[CSTEP requests arrangements attachment]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to attach the booking document" });
  }
});

router.delete("/requests/:id/arrangements/:lineId/attachment/:attachmentId", async (req: any, res: any) => {
  try {
    const loaded = await loadBookingDocumentLine(req, res);
    if (!loaded) return;
    const { doc, line } = loaded;
    const current: any[] = line.attachmentIds || [];
    const removed: any = current.find((x) => String(x) === String(req.params.attachmentId));
    if (!removed) return res.status(404).json({ error: "That document is not on this service" });
    const next = current.filter((x) => String(x) !== String(removed));
    line.attachmentIds = next.length ? next : undefined;
    await line.save();
    await markPacketStale(req.workspaceObjectId, doc._id);

    const att: any = await CstepAttachment.findOne({ _id: removed, workspaceId: req.workspaceObjectId }).select("originalName").lean();
    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "ARRANGE_SERVICE",
      ...adminOverrideMark(req),
      comment: `Booking document removed from ${SERVICE_LABEL[line.arrangedType] || line.arrangedType}${line.details ? ` — ${line.details}` : ""}: ${att?.originalName || "document"}`,
      at: new Date().toISOString(),
    });
    res.json({ ok: true, line: line.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests arrangements attachment DELETE]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to remove the booking document" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /attachments/staging — claims addition. Uploads a claim receipt
 * BEFORE the claim exists, so a line can carry it during intake: stores the
 * file in S3 and creates a CstepAttachment with neither claimId nor
 * travelRequestId. The returned _id goes on the line as attachmentId; the
 * claim's create/PATCH checks the caller staged it (checkClaimAttachments)
 * and links it to the claim (linkClaimAttachments). Any CSTEP user may
 * stage their own receipt; it is useless to anyone else — nobody else may
 * attach it. No OCR in this pass — attachment only.
 * Body (multipart): file, documentType? (CstepAttachment's enum, default
 * OTHER).
 * ───────────────────────────────────────────────────────────────────── */
const STAGING_DOCUMENT_TYPES = new Set<string>([
  "BOARDING_PASS",
  "ETICKET",
  "HOTEL_FOLIO",
  "CAB_RECEIPT",
  "TAX_INVOICE",
  "FOREX_RECEIPT",
  "OTHER",
]);

router.post("/attachments/staging", reportAttachmentMw, async (req: any, res: any) => {
  try {
    const uid = ownerId(req);
    if (!req.workspaceObjectId || !uid) {
      return res.status(400).json({ error: "Missing workspace or user context" });
    }
    const file = req.file;
    if (!file || !file.buffer) return res.status(400).json({ error: "File is required" });

    const documentType = STAGING_DOCUMENT_TYPES.has(req.body?.documentType) ? req.body.documentType : "OTHER";
    const uploaded = await uploadBufferToS3({
      buffer: file.buffer,
      mime: file.mimetype,
      originalName: file.originalname,
      customerId: String(req.workspaceObjectId),
      createdBy: uid,
      keyPrefix: `cstep/claim-receipts/${req.workspaceObjectId}/${uid}`,
    });

    const attachment = await CstepAttachment.create({
      workspaceId: req.workspaceObjectId,
      s3Key: uploaded.key,
      originalName: file.originalname,
      mime: file.mimetype,
      documentType,
      createdBy: new mongoose.Types.ObjectId(uid),
    });

    const url = await presignGetObject({
      bucket: env.S3_BUCKET,
      key: attachment.s3Key,
      filename: attachment.originalName,
      view: true,
      contentType: attachment.mime,
    });

    res.status(201).json({
      ok: true,
      attachment: { _id: attachment._id, originalName: attachment.originalName, mime: attachment.mime, url },
    });
  } catch (err: any) {
    console.error("[CSTEP attachments staging]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to upload the receipt" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/report/submit — creator-only, REPORT_PENDING →
 * REPORT_UNDER_APPROVAL. Logs SUBMIT_REPORT and emails the Manager (the
 * traveller's Approver), whose approval (POST /report/approve) is what
 * hands the report to the Official at REPORT_SUBMITTED. Builds no
 * settlement — that still starts from REPORT_SUBMITTED.
 *
 * Per CSTEP's rule, EVERY leg needs a supporting document — even a
 * "Booked by CSTEP" leg (boarding pass/hotel voucher/cab receipt) — or an
 * explicit "No bill available" tick (noBill), which lists the leg on the
 * report's self-declaration instead (claimDeclarationItems; the form is
 * generated here). A leg with neither always blocks: this validates
 * server-side before allowing the transition; the frontend blocks Submit
 * the same way, but this is the real enforcement point, never trusted from
 * the client alone.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/report/submit", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid) {
      return res.status(403).json({ error: "Only the creator can submit this travel report" });
    }
    if (doc.status !== "REPORT_PENDING") {
      return res.status(409).json({ error: "Only a travel report in progress can be submitted" });
    }
    // P3 — the traveller's hard-copy answer (utils/cstepHardCopy.ts). Optional
    // and record-only: the submit goes ahead whatever it says.
    const hardCopy = parseHardCopyAnswer(req.body?.hardCopy, HARD_COPY_TRAVELLER_ANSWERS);
    if ("error" in hardCopy) return res.status(400).json({ error: hardCopy.error });

    // P1 — a booked (linked) leg is covered by the Travel Desk's booking
    // document; a linked flight still needs its boarding pass or the "not
    // available" tick (reportLegDocumentGap). Unlinked legs — the
    // traveller's own, and legacy seeded ones — need a document or "No bill
    // available" as before (a missing noBill reads as unticked).
    const reportLegs = await CstepReportLeg.find({ workspaceId: req.workspaceObjectId, requestId: doc._id })
      .sort({ createdAt: 1, _id: 1 })
      .select("direction travelMode attachmentId noBill arrangementId boardingPassAttachmentIds boardingPassUnavailable")
      .lean();
    const legsWithoutDocument = (reportLegs as any[])
      .map((l) => ({ leg: l, need: reportLegDocumentGap(l) }))
      .filter((x) => x.need !== null);
    if (legsWithoutDocument.length > 0) {
      return res.status(400).json({
        error:
          'Every leg you paid for needs a supporting document, or "No bill available" ticked, before the report can be submitted. Missing on: ' +
          legsWithoutDocument
            .map(({ leg: l }) => `${l.direction === "ONWARD" ? "Onward" : "Return"} ${l.travelMode}`)
            .join(", "),
        missingLegs: legsWithoutDocument.map(({ leg: l, need }) => ({ direction: l.direction, travelMode: l.travelMode, need })),
      });
    }

    // Every leg's fare as submitted is the ceiling for the Manager's
    // reduce-only correction (PATCH /report/legs/:legId/reduce). A
    // resubmit stamps it afresh.
    await CstepReportLeg.updateMany({ workspaceId: req.workspaceObjectId, requestId: doc._id }, [
      { $set: { claimedFare: "$fare" } },
    ]);

    doc.status = "REPORT_UNDER_APPROVAL";
    await doc.save();

    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "TRAVELER",
      actor: new mongoose.Types.ObjectId(uid),
      action: "SUBMIT_REPORT",
      at: new Date().toISOString(),
    });
    // REPORT_SUBMITTED is the email event's name: it goes to the Manager.
    await notifyCstep("REPORT_SUBMITTED", doc, { logEntryId: entry._id });
    // Asked only while the paper is not yet with anyone — a resubmit after a
    // send-back keeps what Admin / Finance recorded. No mail reaches the
    // traveller here, so a "No" sends L1 on its own.
    if (hardCopy.answer && travellerPrompted(hardCopyStatusOf(doc))) {
      const plan = planTraveller(hardCopy.answer);
      const hcEntry = await recordHardCopy(doc, { actor: uid, stage: "TRAVELER", source: "TRAVELLER_SUBMIT", to: plan.to, answer: hardCopy.answer });
      if (plan.mail && hcEntry) await notifyCstep("HARD_COPY_PENDING", doc, { logEntryId: hcEntry._id, hardCopyStage: "TRAVELLER" });
    }
    await ensureClaimDeclarationQuietly(req, doc);

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests report submit]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to submit the travel report" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /requests/:id/report/legs/:legId/reduce — the Manager (or a CSTEP
 * Admin) reduces a leg's fare while the travel report awaits their approval
 * (REPORT_UNDER_APPROVAL). Body { fare, reason }. Reduce-only: never above
 * the fare as submitted (claimedFare, stamped at report/submit); reason
 * mandatory. Logs REDUCE_AMOUNT (stage APPROVER). The settlement later
 * seeds from the reduced fare.
 * ───────────────────────────────────────────────────────────────────── */
router.patch("/requests/:id/report/legs/:legId/reduce", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanActOnTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Approver or a CSTEP Admin can reduce a fare" });
    }
    if (doc.status !== "REPORT_UNDER_APPROVAL") {
      return res.status(409).json({ error: "A fare can be reduced only while the travel report awaits approval" });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.legId)) {
      return res.status(400).json({ error: "Invalid report leg id" });
    }
    const leg = await CstepReportLeg.findOne({ _id: req.params.legId, workspaceId: req.workspaceObjectId, requestId: doc._id });
    if (!leg) return res.status(404).json({ error: "Report leg not found" });

    const n = Number(req.body?.fare);
    if (req.body?.fare === undefined || req.body?.fare === null || !isFinite(n) || n < 0) {
      return res.status(400).json({ error: "fare must be a non-negative number" });
    }
    const next = Math.round(n * 100) / 100;
    const was = Number(leg.fare) || 0;
    const ceiling = leg.claimedFare ?? was;
    const money = (v: number) => (leg.currency && leg.currency !== "INR" ? `${leg.currency} ${v}` : inrText(v));
    if (next > ceiling) {
      return res.status(400).json({ error: `A fare can only be reduced — this leg was claimed at ${money(ceiling)}`, claimedFare: ceiling });
    }
    if (next === was) return res.status(400).json({ error: "The fare is unchanged" });
    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ error: "reason is required" });

    leg.claimedFare = ceiling;
    leg.fare = next;
    await leg.save();
    await markPacketStale(req.workspaceObjectId, doc._id);

    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "APPROVER",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "REDUCE_AMOUNT",
      comment:
        `${leg.direction === "ONWARD" ? "Onward" : "Return"} ${leg.travelMode} leg: ${money(was)} → ${money(next)}` +
        ` (claimed ${money(ceiling)}) — ${reason}`,
      at: new Date().toISOString(),
    });

    res.json({ ok: true, leg: leg.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests report leg reduce]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to reduce the fare" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/report/approve — report approval. The Manager (the
 * traveller's Approver), or a CSTEP Admin as the fallback, approves the
 * submitted travel report: REPORT_UNDER_APPROVAL → REPORT_SUBMITTED, logs
 * APPROVE_REPORT (stage APPROVER, with the optional comment) and emails the
 * Official, whose settlement path from REPORT_SUBMITTED is unchanged. To
 * send the report back instead, the Manager uses POST /report/return.
 * (Admin-as-fallback is deliberate for now; CSTEP's "Admin shouldn't
 * approve before the Manager" is a separate, deferred change.)
 * ───────────────────────────────────────────────────────────────────── */
router.post("/requests/:id/report/approve", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    const refusal = await callerApprovalRefusal(req, doc.travelerProfileId);
    if (refusal) return res.status(403).json({ error: refusal });
    if (doc.status !== "REPORT_UNDER_APPROVAL") {
      return res.status(409).json({ error: "Only a travel report awaiting approval can be approved" });
    }

    doc.status = "REPORT_SUBMITTED";
    await doc.save();

    const comment = String(req.body?.comment || "").trim();
    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "APPROVER",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "APPROVE_REPORT",
      ...(comment ? { comment } : {}),
      at: new Date().toISOString(),
    });
    await notifyCstep("REPORT_APPROVED", doc, { logEntryId: entry._id });

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests report approve]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to approve the travel report" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /requests/:id/amend — approver-only, amends a single field while a
 * request is SUBMITTED (under review). reason is mandatory. Logged as a
 * CstepAmendment (field, oldValue, newValue, actor, timestamp, reason).
 * ───────────────────────────────────────────────────────────────────── */
const AMENDABLE_FIELDS = new Set(Object.keys(pickFields({})));
// The project is a snapshot of a Project Master entry — set by the
// traveller's create / edit (applyProjectSelection), not amended raw.
AMENDABLE_FIELDS.delete("projectId");
// The event is a snapshot of an Event Master entry the same way (#15).
AMENDABLE_FIELDS.delete("eventRelated");
AMENDABLE_FIELDS.delete("eventId");

/* Reduce-only claim amounts — the Manager corrects a claim at approval
 * through /amend, and its amount fields may only go down. The ceiling is
 * what the traveller submitted: the field's value at the last SUBMIT /
 * RESUBMIT, read off the first approver amendment since then (the traveller
 * can't edit while it is SUBMITTED, so that amendment's oldValue is the
 * submitted figure), or the current value if there is none. A line can't be
 * added; dropping one is a reduction to ₹0 (claim lines must be above zero). */
const CLAIM_AMOUNT_LINE_FIELDS: Record<string, "fare" | "amount"> = {
  travelLines: "fare",
  foodLines: "amount",
  expenseLines: "amount",
};
const CLAIM_AMOUNT_SCALAR_FIELDS: Record<string, string> = {
  otherExpenses: "Other expenses",
  taxAmount: "Tax (IGST)",
};

async function claimAmountBaseline(req: any, doc: any, field: string, current: any): Promise<any> {
  const lastSubmit: any = await CstepApproval.findOne({
    workspaceId: req.workspaceObjectId,
    entityType: "REQUEST",
    entityId: doc._id,
    action: { $in: ["SUBMIT", "RESUBMIT"] },
  })
    .sort({ at: -1 })
    .select("at")
    .lean();
  if (!lastSubmit) return current;
  const first: any = await CstepAmendment.findOne({
    workspaceId: req.workspaceObjectId,
    requestId: doc._id,
    field,
    changedAt: { $gt: lastSubmit.at },
  })
    .sort({ changedAt: 1 })
    .select("oldValue")
    .lean();
  return first ? first.oldValue : current;
}

function claimLineLabel(field: string, l: any): string {
  if (field === "travelLines") return `Travel ${l?.date || ""}: ${[l?.from, l?.to].filter(Boolean).join(" → ")}`.trim();
  if (field === "foodLines") return `Food ${l?.date || ""}`.trim();
  return String(l?.description || "Expense");
}

/** The amount changes an amend makes, or the reason it is refused. */
function checkClaimReduction(field: string, baseline: any, current: any, next: any): { error: string } | { changes: string[] } {
  const key = CLAIM_AMOUNT_LINE_FIELDS[field];
  if (key) {
    if (!Array.isArray(next)) return { error: `${field} must be a list` };
    const base = new Map(((baseline || []) as any[]).map((l) => [String(l._id), l]));
    const cur = new Map(((current || []) as any[]).map((l) => [String(l._id), l]));
    const seen = new Set<string>();
    const changes: string[] = [];
    for (const l of next) {
      const id = l?._id ? String(l._id) : "";
      if (!id || !base.has(id)) return { error: "A line can't be added at approval — only the claimed lines' amounts can be reduced" };
      if (seen.has(id)) return { error: "A line appears twice" };
      seen.add(id);
      const label = claimLineLabel(field, base.get(id));
      const ceiling = Number(base.get(id)[key]) || 0;
      const was = Number(cur.get(id)?.[key]) || 0;
      const now = Number(l[key]);
      if (!isFinite(now) || now < 0) return { error: `${label}: the amount must be a non-negative number` };
      if (now > ceiling) return { error: `An amount can only be reduced — ${label} was claimed at ${inrText(ceiling)}` };
      if (now !== was) changes.push(`${label}: ${inrText(was)} → ${inrText(now)} (claimed ${inrText(ceiling)})`);
    }
    for (const [id, l] of cur) {
      if (seen.has(id)) continue;
      const ceiling = Number(base.get(id)?.[key] ?? l[key]) || 0;
      changes.push(`${claimLineLabel(field, l)}: ${inrText(Number(l[key]) || 0)} → ${inrText(0)}, line dropped (claimed ${inrText(ceiling)})`);
    }
    return { changes };
  }
  const label = CLAIM_AMOUNT_SCALAR_FIELDS[field];
  const ceiling = Number(baseline) || 0;
  const was = Number(current) || 0;
  const now = Number(next ?? 0);
  if (!isFinite(now) || now < 0) return { error: `${label} must be a non-negative amount` };
  if (now > ceiling) return { error: `An amount can only be reduced — ${label} was claimed at ${inrText(ceiling)}` };
  return { changes: now !== was ? [`${label}: ${inrText(was)} → ${inrText(now)} (claimed ${inrText(ceiling)})`] : [] };
}

router.post("/requests/:id/amend", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanActOnTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Tour Approver or a CSTEP Admin can perform this action" });
    }
    if (doc.status !== "SUBMITTED") {
      return res.status(409).json({ error: "Only a submitted travel request can be amended" });
    }

    const field = String(req.body?.field || "");
    if (!AMENDABLE_FIELDS.has(field) || !(field in scopeFieldsToFormType({ [field]: true }, doc.formType))) {
      return res.status(400).json({ error: "field is not a recognized, amendable field" });
    }
    if (!("newValue" in (req.body || {}))) {
      return res.status(400).json({ error: "newValue is required" });
    }
    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ error: "reason is required" });

    const before: any = doc.toObject();
    const oldValue = before[field];
    const newValue = req.body.newValue;

    // Claim amounts are reduce-only (see checkClaimReduction).
    let reductions: string[] = [];
    if (CLAIM_AMOUNT_LINE_FIELDS[field] || CLAIM_AMOUNT_SCALAR_FIELDS[field]) {
      const baseline = await claimAmountBaseline(req, doc, field, oldValue);
      const check = checkClaimReduction(field, baseline, oldValue, newValue);
      if ("error" in check) return res.status(400).json({ error: check.error });
      reductions = check.changes;
    }

    const merged: any = { ...before, [field]: newValue };
    const validationError = validatePayload(merged);
    if (validationError) return res.status(400).json({ error: validationError });

    (doc as any)[field] = newValue;
    await doc.save();

    const actor = new mongoose.Types.ObjectId(ownerId(req));
    const changedAt = new Date().toISOString();
    await CstepAmendment.create({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
      field,
      oldValue,
      newValue,
      changedBy: actor,
      changedAt,
      reason,
    });
    if (reductions.length > 0) {
      await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "APPROVER",
        actor,
        action: "REDUCE_AMOUNT",
        comment: `${reductions.join("; ")} — ${reason}`,
        at: changedAt,
      });
    }

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests amend]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to amend travel request" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /requests/:id/activity — combined, chronological CstepApproval +
 * CstepAmendment history for this request. Readable by the owning
 * traveller or an approver. Display-only data — this route never writes.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/requests/:id/activity", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    if (String(doc.createdBy) !== uid && !(await callerCanViewTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Not authorized to view this activity log" });
    }

    const [approvals, amendments] = await Promise.all([
      CstepApproval.find({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
      })
        .populate("actor", "firstName lastName name email")
        .lean(),
      CstepAmendment.find({
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
      })
        .populate("changedBy", "firstName lastName name email")
        .lean(),
    ]);

    const actorNameOf = (u: any): string | undefined => {
      if (!u || typeof u !== "object") return undefined;
      return personName(u) || u.email || undefined;
    };

    const activity = [
      ...approvals.map((a: any) => ({
        kind: "APPROVAL" as const,
        action: a.action,
        stage: a.stage,
        actor: String(a.actor?._id || a.actor),
        actorName: actorNameOf(a.actor),
        at: a.at,
        comment: a.comment,
        // #12 — a Travel Desk action by an Admin who isn't the Travel Desk
        ...(a.adminOverride ? { adminOverride: true } : {}),
      })),
      ...amendments.map((a: any) => ({
        kind: "AMENDMENT" as const,
        field: a.field,
        oldValue: a.oldValue,
        newValue: a.newValue,
        actor: String(a.changedBy?._id || a.changedBy),
        actorName: actorNameOf(a.changedBy),
        at: a.changedAt,
        reason: a.reason,
      })),
    ].sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    res.json({ ok: true, activity });
  } catch (err: any) {
    console.error("[CSTEP requests activity]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load activity" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /requests/:id/pdf?mode=view|download — the Tour Proposal PDF (Step 1
 * Polish, Part C). Pre-trip only — traveller details, trip details, status,
 * and the approval trail so far; no claim/expense/settlement tables (that's
 * post-trip, separate work). Readable by the owning traveller, this
 * traveller's Tour Approver, or a CSTEP Admin — same authority as
 * GET /requests/:id/activity.
 *
 * Cached on the request doc (pdfS3Key/pdfGeneratedAt). Cleanup #5 — rebuilt
 * only when there is no cached key, pdfStale is set (any edit of the
 * request — its fields, status, reference, the signatures that come with
 * each status move — via the model's pre-save hook; a settlement change via
 * markRenderedStale), or the traveller's name / gender / id changed
 * (pdfTravellerSig). A plain view serves the stored object. Before #5 this
 * compared pdfGeneratedAt with updatedAt, and saving the new key bumped
 * updatedAt past it — every view re-rendered (P2 fixed the packet's twin).
 * ───────────────────────────────────────────────────────────────────── */
router.get("/requests/:id/pdf", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    const isOwner = String(doc.createdBy) === uid;
    if (!isOwner && !(await callerCanViewTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Not authorized to view this proposal" });
    }

    // The traveller block is read on every view — its signature is part of
    // what makes the stored PDF current (travellerSignature).
    const traveller: any = await TravellerProfile.findOne({
      _id: doc.travelerProfileId,
      workspaceId: req.workspaceObjectId,
    })
      .select("firstName lastName gender travelerId")
      .lean();
    const travellerSig = travellerSignature(traveller);

    if (!doc.pdfS3Key || doc.pdfStale !== false || doc.pdfTravellerSig !== travellerSig) {
      // Cleared BEFORE rendering: an input change landing mid-render sets
      // it again, so the next view rebuilds rather than keeping this one.
      const scope = { _id: doc._id, workspaceId: req.workspaceObjectId };
      await CstepTravelRequest.updateOne(scope, { $set: { pdfStale: false } }, { timestamps: false });
      try {
        // Step 5 — the settlement (if one has been started) feeds the Office table.
        const settlement: any = await CstepSettlement.findOne({
          workspaceId: req.workspaceObjectId,
          requestId: doc._id,
        }).lean();

        const approvals = await CstepApproval.find({
          workspaceId: req.workspaceObjectId,
          entityType: "REQUEST",
          entityId: doc._id,
        })
          .populate("actor", "firstName lastName name email")
          .sort({ at: 1 })
          .lean();

        const trail: CstepApprovalTrailEntry[] = (approvals as any[]).map((a) => ({
          action: a.action,
          actorName:
            personName(a.actor) || a.actor?.email || "—",
          at: a.at,
          comment: a.comment,
        }));

        const travellerInfo = {
          name: traveller ? [traveller.firstName, traveller.lastName].filter(Boolean).join(" ") : "—",
          gender: traveller?.gender,
          travelerId: traveller?.travelerId,
        };

        const settlementPdfData: CstepSettlementPdfData | undefined = settlement
          ? { buckets: settlement.buckets, totalCostOfTour: settlement.totalCostOfTour, amountClaimed: settlement.amountClaimed }
          : undefined;

        let key: string;
        switch (doc.formType) {
          case "EVENT_REQUEST":
            ({ key } = await uploadCstepEventRequestPdf(doc.toObject(), travellerInfo, trail));
            break;
          case "LOCAL_TRAVEL_CLAIM":
          case "EXPENSE_CLAIM": {
            const claimSettlement: CstepClaimSettlementPdfData | undefined = settlement
              ? {
                  status: settlement.status,
                  amountClaimed: settlement.amountClaimed,
                  advanceTaken: settlement.advanceTaken,
                  amountDueByCstep: settlement.amountDueByCstep,
                  amountDueToCstep: settlement.amountDueToCstep,
                }
              : undefined;
            ({ key } =
              doc.formType === "EXPENSE_CLAIM"
                ? await uploadCstepExpenseClaimPdf(doc.toObject(), travellerInfo, trail, claimSettlement)
                : await uploadCstepLocalTravelClaimPdf(doc.toObject(), travellerInfo, trail, claimSettlement));
            break;
          }
          case "TOUR_PROPOSAL":
            ({ key } = await uploadCstepTourProposalPdf(doc.toObject(), travellerInfo, trail, settlementPdfData));
            break;
          default:
            throw new CstepHttpError(409, "No PDF is available for this form type");
        }
        const pdfGeneratedAt = new Date();
        await CstepTravelRequest.updateOne(scope, { $set: { pdfS3Key: key, pdfGeneratedAt, pdfTravellerSig: travellerSig } }, { timestamps: false });
        doc.pdfS3Key = key;
        doc.pdfGeneratedAt = pdfGeneratedAt;
      } catch (err) {
        await CstepTravelRequest.updateOne(scope, { $set: { pdfStale: true } }, { timestamps: false });
        throw err;
      }
    }

    const mode = req.query?.mode === "download" ? "download" : "view";
    const PDF_FILENAME_PREFIX: Record<string, string> = {
      TOUR_PROPOSAL: "Tour-Proposal",
      EVENT_REQUEST: "Event-Request",
      LOCAL_TRAVEL_CLAIM: "Local-Travel-Claim",
      EXPENSE_CLAIM: "Expense-Claim",
    };
    const filenamePrefix = PDF_FILENAME_PREFIX[doc.formType] || "CSTEP-Request";
    const filename = `${filenamePrefix}-${doc.claimReference || doc._id}.pdf`;
    const url = await presignGetObject({
      bucket: env.S3_BUCKET,
      key: doc.pdfS3Key as string,
      filename,
      expiresInSeconds: 3600,
      forceDownload: mode === "download",
    });

    res.json({ ok: true, url });
  } catch (err: any) {
    if (err instanceof CstepHttpError) return res.status(err.status).json({ error: err.message });
    console.error("[CSTEP requests pdf]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to generate PDF" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Claim Declaration form (#8) — the standalone self-declaration PDF for a
 * claim's items with no bill or invoice (utils/cstepClaimPdf.ts
 * claimDeclarationItems / generateCstepClaimDeclarationPdf).
 *
 * Generated at submission (POST /requests created as SUBMITTED, POST
 * /:id/submit — first submit and every resubmit), and regenerated by GET
 * /declaration-pdf whenever what it shows has changed since: cached on
 * declarationS3Key / declarationHash, keyed on the hash of its content (the
 * items, claimant, reference, submission) rather than updatedAt, so an
 * unrelated edit never re-renders it. A claim whose every item has a bill
 * gets none (an earlier one is cleared). Its cache is written without
 * touching updatedAt, so it never makes the claim PDF look stale.
 *
 * A Tour Proposal / Event Request gets the same form for its travel-report
 * legs marked "No bill available", once the report is submitted (POST
 * /report/submit generates it; a returned report's resubmit regenerates it).
 * ───────────────────────────────────────────────────────────────────── */

/** Statuses a filed travel report sits in — from its submission on. */
const REPORT_FILED_STATUSES = new Set<string>([
  "REPORT_UNDER_APPROVAL",
  "REPORT_SUBMITTED",
  "TRANSFERRED_TO_FINANCE",
  "SETTLED",
  "REIMBURSED",
]);

/** Whether the Declaration form exists yet: a claim once submitted, a Tour /
 * Event once its travel report is filed. */
function declarationFormDue(doc: any): boolean {
  if (isClaimFormType(doc.formType)) return doc.status !== "DRAFT";
  return REPORT_FILED_STATUSES.has(doc.status);
}

/** The Declaration's items — a claim's own lines, or a Tour / Event's
 * travel-report legs (claimDeclarationItems either way). */
async function requestDeclarationItems(req: any, doc: any): Promise<CstepClaimDeclarationEntry[]> {
  if (isClaimFormType(doc.formType)) return claimDeclarationItems(doc);
  const legs = await CstepReportLeg.find({ workspaceId: req.workspaceObjectId, requestId: doc._id })
    .sort({ createdAt: 1, _id: 1 })
    .lean();
  return claimDeclarationItems(doc, legs as any[]);
}

async function ensureClaimDeclaration(req: any, doc: any): Promise<string | null> {
  if (!declarationFormDue(doc)) return null;
  const scope = { _id: doc._id, workspaceId: req.workspaceObjectId };
  const items = await requestDeclarationItems(req, doc);
  if (items.length === 0) {
    if (doc.declarationS3Key) {
      await CstepTravelRequest.updateOne(scope, { $unset: { declarationS3Key: 1, declarationHash: 1, declarationGeneratedAt: 1 } }, { timestamps: false });
      doc.declarationS3Key = undefined;
      doc.declarationHash = undefined;
    }
    return null;
  }

  const traveller: any = await TravellerProfile.findOne({ _id: doc.travelerProfileId, workspaceId: req.workspaceObjectId })
    .select("firstName lastName gender travelerId")
    .lean();
  const approvals = await CstepApproval.find({ workspaceId: req.workspaceObjectId, entityType: "REQUEST", entityId: doc._id })
    .populate("actor", "firstName lastName name email")
    .sort({ at: 1 })
    .lean();
  const trail: CstepApprovalTrailEntry[] = (approvals as any[]).map((a) => ({
    action: a.action,
    actorName: personName(a.actor) || a.actor?.email || "—",
    at: a.at,
    comment: a.comment,
  }));
  const claimant = {
    name: traveller ? [traveller.firstName, traveller.lastName].filter(Boolean).join(" ") : "—",
    gender: traveller?.gender,
    travelerId: traveller?.travelerId,
  };
  const submitActions = isClaimFormType(doc.formType) ? ["SUBMIT", "RESUBMIT"] : ["SUBMIT_REPORT"];
  const submits = trail.filter((e) => submitActions.includes(e.action));
  const hash = claimDeclarationHash({
    items,
    claimantName: claimant.name,
    claimReference: doc.claimReference,
    formType: doc.formType,
    submittedAt: submits.length ? String(submits[submits.length - 1].at) : undefined,
  });
  if (doc.declarationS3Key && doc.declarationHash === hash) return doc.declarationS3Key;

  const { key } = await uploadCstepClaimDeclarationPdf(doc.toObject ? doc.toObject() : doc, claimant, items, trail);
  const generatedAt = new Date();
  await CstepTravelRequest.updateOne(
    scope,
    { $set: { declarationS3Key: key, declarationHash: hash, declarationGeneratedAt: generatedAt } },
    { timestamps: false },
  );
  doc.declarationS3Key = key;
  doc.declarationHash = hash;
  doc.declarationGeneratedAt = generatedAt;
  return key;
}

/** At submission: a failed render must not fail the submit — the form is
 * regenerated on its first download instead. */
async function ensureClaimDeclarationQuietly(req: any, doc: any): Promise<void> {
  try {
    await ensureClaimDeclaration(req, doc);
  } catch (err: any) {
    console.error("[CSTEP claim declaration]", err?.message);
  }
}

/* GET /requests/:id/declaration-pdf?mode=view|download — the claim's (or
 * the travel report's) Declaration form. Same readers as GET /pdf: the
 * claimant (creator), a CSTEP Admin, or the traveller's mapped Approver /
 * Official / Finance user. 409 before submission (a claim) or before the
 * travel report is filed (a Tour / Event); 404 when every item has a bill. */
router.get("/requests/:id/declaration-pdf", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (String(doc.createdBy) !== ownerId(req) && !(await callerCanViewTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Not authorized to view this claim" });
    }
    const isClaim = isClaimFormType(doc.formType);
    if (!declarationFormDue(doc)) {
      return res.status(409).json({
        error: isClaim
          ? "The Declaration form is generated once the claim is submitted"
          : "The Declaration form is generated once the travel report is submitted",
      });
    }

    const key = await ensureClaimDeclaration(req, doc);
    if (!key) {
      return res.status(404).json({
        error: isClaim
          ? "Every item on this claim has a bill — no Declaration form is needed"
          : "Every leg of this travel report has a bill — no Declaration form is needed",
      });
    }

    const mode = req.query?.mode === "download" ? "download" : "view";
    const url = await presignGetObject({
      bucket: env.S3_BUCKET,
      key,
      filename: `Declaration-${doc.claimReference || doc._id}.pdf`,
      expiresInSeconds: 3600,
      forceDownload: mode === "download",
    });
    res.json({ ok: true, url });
  } catch (err: any) {
    console.error("[CSTEP requests declaration-pdf]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to generate the Declaration form" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /requests/:id/packet?mode=view|download — the combined "packet" PDF:
 * itinerary (from the Step 4 Travel Report legs) + every leg's supporting
 * document, in leg order (Onward then Return) + the approval-form PDF
 * (same generator/dispatch as GET /requests/:id/pdf) as the final page(s).
 * See utils/cstepPacketPdf.ts for the assembly.
 *
 * Authority: the owning traveller, a CSTEP Admin, this traveller's Tour
 * Approver (callerCanActOnTraveller), OR this traveller's Official user
 * (callerCanArrangeForTraveller) — the packet is meant for whoever can act
 * on this traveller's request, not just the Tour Approver alone.
 *
 * Cached on the request doc (packetS3Key/packetGeneratedAt). P2 — rebuilt
 * only when there is no cached key yet or packetStale is set (see
 * markPacketStale and the model's pre-save hook); a plain view serves the
 * stored object. Before P2 this compared packetGeneratedAt with updatedAt,
 * and saving the new key bumped updatedAt past it — every view re-rendered.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/requests/:id/packet", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });

    const uid = ownerId(req);
    const isOwner = String(doc.createdBy) === uid;
    const authorized = isOwner || (await callerCanViewTraveller(req, doc.travelerProfileId));
    if (!authorized) {
      return res.status(403).json({ error: "Not authorized to view this packet" });
    }
    // The packet is built from a filed travel report — a claim has none
    // (its receipts are on its own lines, shown on the claim PDF/detail).
    if (isClaimFormType(doc.formType)) {
      return res.status(409).json({ error: "The travel packet applies to tour proposals and event requests only" });
    }

    // The traveller block is read on every view — its signature is part of
    // what makes the stored packet current (travellerSignature).
    const traveller: any = await TravellerProfile.findOne({
      _id: doc.travelerProfileId,
      workspaceId: req.workspaceObjectId,
    })
      .select("firstName lastName gender travelerId")
      .lean();
    const travellerSig = travellerSignature(traveller);

    if (!doc.packetS3Key || doc.packetStale !== false || doc.packetTravellerSig !== travellerSig) {
      // Cleared BEFORE rendering: an input change landing mid-render sets
      // it again, so the next view rebuilds rather than keeping this one.
      const scope = { _id: doc._id, workspaceId: req.workspaceObjectId };
      await CstepTravelRequest.updateOne(scope, { $set: { packetStale: false } }, { timestamps: false });
      try {
        const legs = await CstepReportLeg.find({
          workspaceId: req.workspaceObjectId,
          requestId: doc._id,
        })
          .sort({ createdAt: 1 })
          .lean();
        // P1 — the booked legs' booking documents live on their arrangements.
        const packetArrangements: any[] = await CstepArrangement.find({ workspaceId: req.workspaceObjectId, requestId: doc._id })
          .select("attachmentIds")
          .lean();
        const settlement: any = await CstepSettlement.findOne({
          workspaceId: req.workspaceObjectId,
          requestId: doc._id,
        }).lean();

        const approvals = await CstepApproval.find({
          workspaceId: req.workspaceObjectId,
          entityType: "REQUEST",
          entityId: doc._id,
        })
          .populate("actor", "firstName lastName name email")
          .sort({ at: 1 })
          .lean();

        const trail: CstepApprovalTrailEntry[] = (approvals as any[]).map((a) => ({
          action: a.action,
          actorName:
            personName(a.actor) || a.actor?.email || "—",
          at: a.at,
          comment: a.comment,
        }));

        const travellerInfo = {
          name: traveller ? [traveller.firstName, traveller.lastName].filter(Boolean).join(" ") : "—",
          gender: traveller?.gender,
          travelerId: traveller?.travelerId,
        };

        const bookingIdsByArrangement = new Map(packetArrangements.map((a) => [String(a._id), (a.attachmentIds || []) as any[]]));
        const attachmentIds = (legs as any[]).flatMap((l) => [
          l.attachmentId,
          ...(l.boardingPassAttachmentIds || []),
          ...(l.travelProofAttachmentIds || []),
          ...(isLinkedBookedLeg(l) ? bookingIdsByArrangement.get(String(l.arrangementId)) || [] : []),
        ]).filter(Boolean);
        const attachments = attachmentIds.length
          ? await CstepAttachment.find({ _id: { $in: attachmentIds }, workspaceId: req.workspaceObjectId }).lean()
          : [];
        const attachmentById = new Map((attachments as any[]).map((a) => [String(a._id), a]));
        const pick = (ids: any[] | undefined) => (ids || []).map((id) => attachmentById.get(String(id))).filter(Boolean) as any[];

        // P1 — a booked (linked) leg carries the Desk's booking documents and
        // the traveller's boarding passes / ticket proof alongside.
        const packetLegs: CstepPacketReportLeg[] = (legs as any[]).map((l) => ({
          leg: l,
          attachment: l.attachmentId ? attachmentById.get(String(l.attachmentId)) || null : null,
          ...(isLinkedBookedLeg(l)
            ? {
                bookingDocuments: pick(bookingIdsByArrangement.get(String(l.arrangementId))),
                travelProofs: pick([...(l.boardingPassAttachmentIds || []), ...(l.travelProofAttachmentIds || [])]),
              }
            : {}),
        }));

        const settlementPdfData: CstepSettlementPdfData | undefined = settlement
          ? { buckets: settlement.buckets, totalCostOfTour: settlement.totalCostOfTour, amountClaimed: settlement.amountClaimed }
          : undefined;

        // A leg marked "No bill available" gets its self-declaration in the
        // packet, after the supporting documents (claimDeclarationItems).
        const declaration = claimDeclarationItems(doc, legs as any[]);
        const deskExpenses = settlement ? await packetDeskExpenses(req.workspaceObjectId, doc._id, settlement._id) : [];
        // Module D — the bookings cancelled with a credit note.
        const cancelledBookings: CstepPacketCancelledBooking[] = (
          (await CstepArrangement.find({ workspaceId: req.workspaceObjectId, requestId: doc._id, cancelled: true })
            .sort({ createdAt: 1, _id: 1 })
            .select("arrangedType details amountInr creditInr creditNoteRef")
            .lean()) as any[]
        ).map((a) => ({
          service: `${SERVICE_LABEL[a.arrangedType] || a.arrangedType}${a.details ? ` — ${a.details}` : ""}`,
          amountInr: Number(a.amountInr) || 0,
          creditNoteRef: a.creditNoteRef || "",
          creditInr: Number(a.creditInr) || 0,
        }));
        const { key } = await uploadCstepPacketPdf(
          doc.toObject(),
          travellerInfo,
          trail,
          packetLegs,
          settlementPdfData,
          declaration,
          deskExpenses,
          cancelledBookings,
        );
        const packetGeneratedAt = new Date();
        await CstepTravelRequest.updateOne(scope, { $set: { packetS3Key: key, packetGeneratedAt, packetTravellerSig: travellerSig } }, { timestamps: false });
        doc.packetS3Key = key;
        doc.packetGeneratedAt = packetGeneratedAt;
      } catch (err) {
        await CstepTravelRequest.updateOne(scope, { $set: { packetStale: true } }, { timestamps: false });
        throw err;
      }
    }

    const mode = req.query?.mode === "download" ? "download" : "view";
    const filename = `Travel-Packet-${doc.claimReference || doc._id}.pdf`;
    const url = await presignGetObject({
      bucket: env.S3_BUCKET,
      key: doc.packetS3Key as string,
      filename,
      expiresInSeconds: 3600,
      forceDownload: mode === "download",
    });

    res.json({ ok: true, url });
  } catch (err: any) {
    console.error("[CSTEP requests packet]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to generate the travel packet" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Step 5 — Office/Accounts settlement. Official/Admin-gated the same way
 * as Step 3's arrangement stage (callerCanArrangeForTraveller) — the
 * Official who arranges services also settles accounts once the
 * traveller's report is in. Every route below only ever touches
 * CstepSettlement/CstepSettlementLine — Steps 1-4's own records
 * (CstepTravelRequest fields, CstepArrangement, CstepReportLeg) are read
 * from but never written by this stage.
 * ───────────────────────────────────────────────────────────────────── */

/**
 * POST /requests/:id/settlement/start — Official/Admin, REPORT_SUBMITTED
 * only. Opens (or, if already open, just returns) this request's
 * CstepSettlement: seeds lines from both streams (see
 * buildSeedSettlementLines) and the per-diem's computed days/default rate,
 * recomputes buckets/totals, logs START_VERIFICATION. Idempotent — a
 * settlement already existing for this request is a no-op on every one of
 * those (matches start-arranging/report-start's own idempotency pattern).
 * Does NOT change the request's own status — REPORT_SUBMITTED stays the
 * status throughout verification; only /settlement/finalize moves it on.
 */
router.post("/requests/:id/settlement/start", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (isClaimFormType(doc.formType)) {
      // A claim's settlement is seeded once, at approve — never opened here.
      return res.status(409).json({ error: "A claim's settlement is opened when it is approved" });
    }
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (doc.status !== "REPORT_SUBMITTED") {
      return res.status(409).json({ error: "Only a request with a submitted travel report can start settlement" });
    }

    const uid = ownerId(req);
    let settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id });

    if (!settlement) {
      // Per Diem Eligible = No: a zero per diem, no rate/day lookup at all.
      const eligible = isPerDiemEligible(doc);
      const computedDays = eligible ? computePerDiemDays(doc) : 0;
      const traveller: any = eligible
        ? await TravellerProfile.findOne({ _id: doc.travelerProfileId, workspaceId: req.workspaceObjectId })
            .select("perDiemRateDomesticInr perDiemRateInternationalInr")
            .lean()
        : null;
      const defaultRate = eligible ? await findDefaultPerDiemRate(req.workspaceObjectId, doc, traveller) : null;

      settlement = await CstepSettlement.create({
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
        status: "VERIFYING",
        perDiem: {
          days: computedDays,
          rate: defaultRate?.rate || 0,
          currency: defaultRate?.currency || "INR",
          amountInr: computedDays * (defaultRate?.rate || 0),
          computedDays,
        },
        buckets: { airRailBus: 0, perDiem: 0, boardingLodging: 0, cab: 0, other: 0 },
        totalCostOfTour: 0,
        amountClaimed: 0,
        startedBy: new mongoose.Types.ObjectId(uid),
        startedAt: new Date(),
      });

      // Module C — the reimbursable Desk expenses a report send-back kept:
      // onto this settlement, as they were (amount, document, verified).
      await CstepSettlementLine.updateMany(
        { workspaceId: req.workspaceObjectId, requestId: doc._id, source: "DESK_EXPENSE", settlementId: { $ne: settlement._id } },
        { $set: { settlementId: settlement._id } },
      );

      const seedRows = await buildSeedSettlementLines(req.workspaceObjectId, doc._id);
      if (seedRows.length > 0) {
        await CstepSettlementLine.insertMany(
          seedRows.map((row) => ({
            ...row,
            // Reduce-only ceiling: the figure the line arrives with.
            claimedAmountInr: row.amountInr,
            workspaceId: req.workspaceObjectId,
            settlementId: settlement._id,
            requestId: doc._id,
            createdBy: new mongoose.Types.ObjectId(uid),
          })),
        );
      }

      const lines = await CstepSettlementLine.find({
        workspaceId: req.workspaceObjectId,
        settlementId: settlement._id,
      }).lean();
      const { buckets, totalCostOfTour, amountClaimed } = recomputeSettlementTotals(
        lines as any[],
        settlement.perDiem.amountInr,
      );
      settlement.buckets = buckets;
      settlement.totalCostOfTour = totalCostOfTour;
      settlement.amountClaimed = amountClaimed;
      await settlement.save();
      await markRenderedStale(req.workspaceObjectId, doc._id);

      await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "OFFICIAL",
        actor: new mongoose.Types.ObjectId(uid),
        action: "START_VERIFICATION",
        ...adminOverrideMark(req),
        at: new Date().toISOString(),
      });
    }

    const lines = await CstepSettlementLine.find({ workspaceId: req.workspaceObjectId, settlementId: settlement._id })
      .sort({ createdAt: 1 })
      .lean();

    res.json({ ok: true, settlement: settlement.toObject(), lines });
  } catch (err: any) {
    console.error("[CSTEP requests settlement start]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to start settlement" });
  }
});

/**
 * GET /requests/:id/settlement — Official/Admin, view. Returns the
 * settlement (null if /settlement/start hasn't run yet) and its lines, each
 * with a presigned view URL for any attachment carried over from a Step 4
 * report leg (ARRANGEMENT-sourced lines have none — arrangements carry no
 * attachment of their own, see CstepArrangement.ts). Display-only — never
 * writes.
 */
router.get("/requests/:id/settlement", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!(await callerCanSettleRequest(req, doc))) {
      return res.status(403).json({
        error: isClaimFormType(doc.formType)
          ? "Only a CSTEP Admin can view a claim's settlement"
          : "Only this traveller's Travel Desk or a CSTEP Admin can view the settlement",
      });
    }

    const settlement: any = await CstepSettlement.findOne({
      workspaceId: req.workspaceObjectId,
      requestId: doc._id,
    }).lean();
    if (!settlement) return res.json({ ok: true, settlement: null, lines: [] });

    const lines = await CstepSettlementLine.find({ workspaceId: req.workspaceObjectId, settlementId: settlement._id })
      .sort({ createdAt: 1 })
      .lean();

    const attachmentIds = (lines as any[]).map((l) => l.attachmentId).filter(Boolean);
    const attachments = attachmentIds.length
      ? await CstepAttachment.find({ workspaceId: req.workspaceObjectId, _id: { $in: attachmentIds } }).lean()
      : [];
    const attachmentById = new Map((attachments as any[]).map((a) => [String(a._id), a]));

    const linesWithAttachments = await Promise.all(
      (lines as any[]).map(async (line) => {
        if (!line.attachmentId) return line;
        const att: any = attachmentById.get(String(line.attachmentId));
        if (!att) return line;
        const url = await presignGetObject({
          bucket: env.S3_BUCKET,
          key: att.s3Key,
          filename: att.originalName,
          view: true,
          contentType: att.mime,
        });
        return { ...line, attachment: { _id: att._id, originalName: att.originalName, mime: att.mime, url } };
      }),
    );

    // P1 — an ARRANGEMENT line reads its arrangement's booking documents
    // live (a late voucher still lands), plus the boarding pass / ticket
    // proof and the "not available" tick of the booked leg linked to it.
    const arrangementIds = (lines as any[]).filter((l) => l.source === "ARRANGEMENT").map((l) => l.sourceId);
    const [lineArrangements, linkedLegs]: [any[], any[]] = arrangementIds.length
      ? await Promise.all([
          CstepArrangement.find({ workspaceId: req.workspaceObjectId, requestId: doc._id, _id: { $in: arrangementIds } })
            .select("attachmentIds")
            .lean(),
          CstepReportLeg.find({ workspaceId: req.workspaceObjectId, requestId: doc._id, arrangementId: { $in: arrangementIds } })
            .sort({ createdAt: 1, _id: 1 })
            .select("arrangementId travelMode boardingPassAttachmentIds boardingPassUnavailable travelProofAttachmentIds")
            .lean(),
        ])
      : [[], []];
    const bookingIdsByArrangement = new Map(lineArrangements.map((a) => [String(a._id), a.attachmentIds || []]));
    const linkedLegByArrangement = new Map<string, any>();
    for (const l of linkedLegs) if (!linkedLegByArrangement.has(String(l.arrangementId))) linkedLegByArrangement.set(String(l.arrangementId), l);
    const presigned = await presignAttachmentsById(req.workspaceObjectId, [
      ...lineArrangements.flatMap((a) => a.attachmentIds || []),
      ...linkedLegs.flatMap((l) => [...(l.boardingPassAttachmentIds || []), ...(l.travelProofAttachmentIds || [])]),
    ]);
    const withBooking = linesWithAttachments.map((line: any) => {
      if (line.source !== "ARRANGEMENT") return line;
      const leg = linkedLegByArrangement.get(String(line.sourceId));
      return {
        ...line,
        bookingDocuments: pickPresigned(presigned, bookingIdsByArrangement.get(String(line.sourceId))),
        travelProofs: leg ? pickPresigned(presigned, [...(leg.boardingPassAttachmentIds || []), ...(leg.travelProofAttachmentIds || [])]) : [],
        // Retired 2026-12-20 (boarding pass optional): never declared, so
        // never flagged — even on a leg ticked before the change.
        boardingPassUnavailable: false,
      };
    });

    res.json({ ok: true, settlement, lines: withBooking });
  } catch (err: any) {
    console.error("[CSTEP requests settlement GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load the settlement" });
  }
});

/**
 * PATCH /requests/:id/settlement/lines/:lineId — Official/Admin verifies one
 * line: correct amountInr, flip classification (reason mandatory on
 * override), mark verified. Only touches fields present in the body (same
 * "only touch what was sent" discipline as Step 3/4's PATCH routes).
 * Recomputes the settlement's buckets/totals (so amount claimed / due, and
 * what Finance pays, follow) on every change. Only while VERIFYING.
 *
 * Amounts are reduce-only: amountInr may never go above the line's
 * claimedAmountInr (the figure it was seeded with), and any change needs
 * amountReason. Logged as REDUCE_AMOUNT (before → after, reason); a
 * classification or verified change is logged as VERIFY_LINE. Finance has
 * no edit here — once the case is with Finance, Finance reduces / disallows
 * through its own routes (PATCH /finance/lines/:lineId and the rest).
 */
function inrText(n: number | undefined | null): string {
  return `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

type LineReduction = { before: number; after: number; ceiling: number; reason: string };

/**
 * #11 — the reduce-only rule for one settlement line's amount, shared by the
 * Travel Desk's line PATCH (ceiling: the claimed figure) and Finance's
 * reduce (ceiling: the finalized figure). Checks only; the caller writes.
 * change is null when the amount is unchanged (no reason needed). A refusal
 * above the ceiling carries the ceiling.
 */
function planLineReduction(
  line: { amountInr?: number },
  rawAmount: any,
  rawReason: any,
  ceiling: number,
  ceilingText: (ceiling: number) => string,
): { ok: true; change: LineReduction | null } | { ok: false; error: string; ceiling?: number } {
  const n = Number(rawAmount);
  if (!isFinite(n) || n < 0) return { ok: false, error: "amountInr must be a non-negative number" };
  const next = Math.round(n * 100) / 100;
  if (next === line.amountInr) return { ok: true, change: null };
  if (next > ceiling) return { ok: false, error: `An amount can only be reduced — ${ceilingText(ceiling)}`, ceiling };
  const reason = String(rawReason || "").trim();
  if (!reason) return { ok: false, error: "amountReason is required to change a line's amount" };
  return { ok: true, change: { before: line.amountInr ?? 0, after: next, ceiling, reason } };
}

/** The REDUCE_AMOUNT comment: before → after, the ceiling, the reason. */
function reductionComment(label: string, c: LineReduction, ceilingWord: string): string {
  return `${label}: ${inrText(c.before)} → ${inrText(c.after)} (${ceilingWord} ${inrText(c.ceiling)}) — ${c.reason}`;
}

router.patch("/requests/:id/settlement/lines/:lineId", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    const isClaim = isClaimFormType(doc.formType);
    if (!(await callerCanSettleRequest(req, doc))) {
      return res.status(403).json({
        error: isClaim
          ? "Only a CSTEP Admin can verify a claim's lines"
          : "Only this traveller's Travel Desk or a CSTEP Admin can perform this action",
      });
    }
    // A claim's lines are editable only while it awaits the Admin's
    // verification — once it is with Finance they are frozen.
    if (isClaim && doc.status !== "APPROVED") {
      return res.status(409).json({ error: "This claim has already been verified" });
    }

    const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id });
    if (!settlement) return res.status(404).json({ error: "Settlement not started yet" });
    if (settlement.status !== "VERIFYING") {
      return res.status(409).json({ error: "This settlement has already been finalized" });
    }

    if (!mongoose.Types.ObjectId.isValid(req.params.lineId)) {
      return res.status(400).json({ error: "Invalid settlement line id" });
    }
    const line = await CstepSettlementLine.findOne({
      _id: req.params.lineId,
      workspaceId: req.workspaceObjectId,
      settlementId: settlement._id,
    });
    if (!line) return res.status(404).json({ error: "Settlement line not found" });

    const before = { amountInr: line.amountInr, classification: line.classification, verified: line.verified };
    const body = req.body || {};

    // Module D — a credit note's amount and side come from the note itself.
    if (line.source === "CREDIT_NOTE" && ("amountInr" in body || "classification" in body)) {
      return res.status(409).json({ error: "A credit note line is as the vendor's credit note says — only its verification can change" });
    }

    let amountChange: LineReduction | null = null;
    if ("amountInr" in body) {
      // A line seeded before reduce-only has no ceiling yet: the amount it
      // carries now becomes it.
      const ceiling = line.claimedAmountInr ?? line.amountInr ?? 0;
      const plan = planLineReduction(line, body.amountInr, body.amountReason, ceiling, (c) => `this line was claimed at ${inrText(c)}`);
      if ("error" in plan) {
        return res.status(400).json({ error: plan.error, ...(plan.ceiling !== undefined ? { claimedAmountInr: plan.ceiling } : {}) });
      }
      if (plan.change) {
        amountChange = plan.change;
        line.claimedAmountInr = ceiling;
        line.amountInr = plan.change.after;
      }
    }

    if ("classification" in body) {
      if (body.classification !== "OFFICIAL" && body.classification !== "PERSONAL") {
        return res.status(400).json({ error: "classification must be OFFICIAL or PERSONAL" });
      }
      if (body.classification !== line.classification) {
        const reason = String(body.classificationOverrideReason || "").trim();
        if (!reason) {
          return res
            .status(400)
            .json({ error: "classificationOverrideReason is required when changing a line's classification" });
        }
        line.classification = body.classification;
        line.classificationOverridden = true;
        line.classificationOverrideReason = reason;
      }
    }

    if ("verified" in body) {
      line.verified = !!body.verified;
      if (line.verified) {
        line.verifiedBy = new mongoose.Types.ObjectId(ownerId(req));
        line.verifiedAt = new Date();
      } else {
        line.verifiedBy = undefined;
        line.verifiedAt = undefined;
      }
    }

    await line.save();

    const allLines = await CstepSettlementLine.find({
      workspaceId: req.workspaceObjectId,
      settlementId: settlement._id,
    }).lean();
    applySettlementTotals(settlement, allLines as any[], doc);
    await settlement.save();
    await markRenderedStale(req.workspaceObjectId, doc._id);

    const stage = isClaim ? "ADMIN" : "OFFICIAL";
    const actor = new mongoose.Types.ObjectId(ownerId(req));
    const label = line.description || line.mode;
    if (amountChange) {
      await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage,
        actor,
        action: "REDUCE_AMOUNT",
        ...adminOverrideMark(req),
        comment: reductionComment(label, amountChange, "claimed"),
        at: new Date().toISOString(),
      });
    }
    const otherChanges = [
      before.classification !== line.classification
        ? `classification ${before.classification} => ${line.classification} (${line.classificationOverrideReason})`
        : "",
      before.verified !== line.verified ? `verified ${before.verified} => ${line.verified}` : "",
    ].filter(Boolean);
    if (otherChanges.length > 0 || !amountChange) {
      await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage,
        actor,
        action: "VERIFY_LINE",
        ...adminOverrideMark(req),
        comment: `Line ${label}: ${otherChanges.length ? otherChanges.join(", ") : "no change"}`,
        at: new Date().toISOString(),
      });
    }

    res.json({ ok: true, line: line.toObject(), settlement: settlement.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests settlement line PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update the settlement line" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Module C — POST /requests/:id/settlement/lines: the Travel Desk adds an
 * expense the report didn't carry, while it is verifying the settlement
 * (request REPORT_SUBMITTED, settlement VERIFYING — before finalize; a
 * post-finalize add goes through the reopen path, not here). No Manager
 * re-approval: the line is appended directly, already verified by the Desk
 * that added it. Gate: callerCanArrangeForTraveller (this traveller's
 * Travel Desk, or a CSTEP Admin as an override). Tour / Event only — a
 * claim's settlement belongs to the CSTEP Admin.
 *
 * Body (JSON, or multipart with an optional `file`):
 *   category      one of CSTEP_EXPENSE_LINE_HEADS
 *   amount        > 0, in `currency` (default INR; a foreign currency needs
 *                 exchangeRate — the same rules as an arrangement's amount)
 *   description   required
 *   payment       "REIMBURSABLE" — the traveller paid it: a PERSONAL
 *                   DESK_EXPENSE line (generated sourceId) → amountClaimed
 *                   and the reimbursement Tally, by its category.
 *                 "COMPANY_PAID" — a CstepArrangement row (source ADDED,
 *                   ARRANGED, the type from the category, the amount, the
 *                   REQUIRED vendorId) with its OFFICIAL ARRANGEMENT line →
 *                   totalCostOfTour, and the vendor Tally once it is paid.
 * Both kinds survive a report send-back (/report/return): the company-paid
 * arrangement as before, a reimbursable line kept off the deleted
 * settlement and moved onto the next one at /settlement/start.
 * Then the totals are recomputed, both PDFs flagged stale, and
 * ADD_SETTLEMENT_LINE logged.
 * ───────────────────────────────────────────────────────────────────── */
const DESK_EXPENSE_PAYMENTS = ["REIMBURSABLE", "COMPANY_PAID"] as const;
type DeskExpensePayment = (typeof DESK_EXPENSE_PAYMENTS)[number];

/** A category's service type — the settlement line's mode (its bucket) and a
 * company-paid row's arrangedType. Own vehicle and food have none: Other. */
function serviceTypeOfCategory(category: CstepExpenseCategory): CstepServiceType {
  return (CSTEP_SERVICE_TYPES as readonly string[]).includes(category) ? (category as CstepServiceType) : "OTHER";
}

router.post("/requests/:id/settlement/lines", reportAttachmentMw, async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (isClaimFormType(doc.formType)) {
      return res.status(409).json({ error: "A claim's settlement lines come from the claim itself" });
    }
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (doc.status !== "REPORT_SUBMITTED") {
      return res.status(409).json({ error: "An expense can be added only while the Travel Desk is verifying a submitted travel report" });
    }
    const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id });
    if (!settlement) return res.status(409).json({ error: "Open the settlement before adding an expense" });
    if (settlement.status !== "VERIFYING") {
      return res.status(409).json({ error: "This settlement has already been finalized" });
    }

    const body = req.body || {};
    const category = String(body.category || "").trim().toUpperCase();
    if (!isExpenseLineHead(category)) {
      return res.status(400).json({ error: "category must be one of the expense heads" });
    }
    const payment = String(body.payment || "").trim().toUpperCase() as DeskExpensePayment;
    if (!DESK_EXPENSE_PAYMENTS.includes(payment)) {
      return res.status(400).json({ error: "payment must be COMPANY_PAID or REIMBURSABLE" });
    }
    const description = String(body.description || "").trim();
    if (!description) return res.status(400).json({ error: "description is required" });
    if (description.length > 300) return res.status(400).json({ error: "description is too long (300 characters max)" });

    const amountResult = computeArrangementAmountFields({
      currency: body.currency,
      amount: body.amount,
      exchangeRate: body.exchangeRate,
      rateSource: body.rateSource || undefined,
      rateDate: body.rateDate || undefined,
    });
    if (!amountResult.ok) return res.status(400).json({ error: amountResult.error });
    const amountFields = amountResult.fields;
    if (!(Number(amountFields.amount) > 0)) return res.status(400).json({ error: "amount must be more than 0" });
    if (!(Number(amountFields.amountInr) > 0)) {
      return res.status(400).json({ error: `exchangeRate is required for an amount in ${amountFields.currency}` });
    }
    const amountInr = Math.round(Number(amountFields.amountInr) * 100) / 100;

    let vendorFields: { vendorId?: any; vendorCode?: string; vendorName?: string } = {};
    if (payment === "COMPANY_PAID") {
      // The vendor is what a company-paid line is paid through (and reaches
      // the vendor Tally by), and it can't be set on the arrangement later.
      if (!String(body.vendorId || "").trim()) {
        return res.status(400).json({ error: "Choose the vendor for a company-paid expense" });
      }
      const vendorResult = await resolveArrangementVendor(req, body);
      if ("error" in vendorResult) return res.status(vendorResult.status).json({ error: vendorResult.error });
      if (vendorResult.touched && vendorResult.fields.vendorId) vendorFields = vendorResult.fields;
    } else if (body.vendorId) {
      return res.status(400).json({ error: "A vendor applies to a company-paid expense only" });
    }

    const mode = serviceTypeOfCategory(category);
    const uid = new mongoose.Types.ObjectId(ownerId(req));
    const now = new Date();
    const file = req.file;
    const attachment =
      file && file.buffer
        ? await storeRequestAttachment(
            req,
            doc,
            file,
            REPORT_DOCUMENT_TYPE_BY_MODE[mode] || "OTHER",
            `cstep/settlement/${req.workspaceObjectId}/${doc._id}`,
          )
        : null;

    const lineBase = {
      workspaceId: req.workspaceObjectId,
      settlementId: settlement._id,
      requestId: doc._id,
      description,
      mode,
      category,
      amountInr,
      claimedAmountInr: amountInr,
      classificationOverridden: false,
      // The Desk adding it is the Desk verifying it.
      verified: true,
      verifiedBy: uid,
      verifiedAt: now,
      deskAdded: true,
      createdBy: uid,
    };

    let arrangement: any = null;
    let line: any;
    if (payment === "COMPANY_PAID") {
      arrangement = await CstepArrangement.create({
        workspaceId: req.workspaceObjectId,
        requestId: doc._id,
        source: "ADDED",
        arrangedType: mode,
        details: description,
        status: "ARRANGED",
        arrangedBy: uid,
        arrangedAt: now,
        createdBy: uid,
        addedByRole: await arrangerRole(req, doc.travelerProfileId),
        deskExpenseCategory: category,
        ...amountFields,
        ...vendorFields,
        ...(attachment ? { attachmentIds: [attachment._id] } : {}),
      });
      try {
        line = await CstepSettlementLine.create({ ...lineBase, source: "ARRANGEMENT", sourceId: arrangement._id, classification: "OFFICIAL" });
      } catch (err) {
        await CstepArrangement.deleteOne({ _id: arrangement._id, workspaceId: req.workspaceObjectId });
        throw err;
      }
    } else {
      line = await CstepSettlementLine.create({
        ...lineBase,
        source: "DESK_EXPENSE",
        sourceId: new mongoose.Types.ObjectId(),
        classification: "PERSONAL",
        ...(attachment ? { attachmentId: attachment._id } : {}),
      });
    }

    const allLines = await CstepSettlementLine.find({ workspaceId: req.workspaceObjectId, settlementId: settlement._id }).lean();
    applySettlementTotals(settlement, allLines as any[], doc);
    await settlement.save();
    await markRenderedStale(req.workspaceObjectId, doc._id);

    const foreign = amountFields.currency !== "INR" ? ` (${amountFields.amount} ${amountFields.currency} @ ${amountFields.exchangeRate})` : "";
    await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: uid,
      action: "ADD_SETTLEMENT_LINE",
      ...adminOverrideMark(req),
      comment:
        `Added expense — ${CSTEP_EXPENSE_CATEGORY_LABEL[category]}: ${inrText(amountInr)}${foreign}, ` +
        `${payment === "COMPANY_PAID" ? "company-paid" : "reimbursable"}` +
        (arrangement?.vendorId ? ` | Vendor: ${arrangement.vendorCode} ${arrangement.vendorName}` : "") +
        ` — ${description}` +
        (attachment ? ` | Document: ${attachment.originalName}` : ""),
      at: now.toISOString(),
    });

    res.status(201).json({
      ok: true,
      line: line.toObject(),
      settlement: settlement.toObject(),
      ...(arrangement ? { arrangement: arrangement.toObject() } : {}),
    });
  } catch (err: any) {
    console.error("[CSTEP requests settlement line POST]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to add the expense" });
  }
});

/**
 * PATCH /requests/:id/settlement/perdiem — Official/Admin sets/overrides the
 * per-diem rate, days and/or a meal / provided-benefit deduction. Every
 * change needs its reason: rate → rateReason, overrideDays → overrideReason,
 * deductionInr → deductionReason (resending the stored value is a no-op and
 * needs none; null clears an override / deduction, no reason). Recomputes
 * amountInr = max(0, days * rate - deductionInr) — days * rate stays the
 * gross — and the settlement's buckets/totals. Logs PERDIEM_ADJUST with each
 * figure's before → after. Only while the settlement is VERIFYING.
 */
router.patch("/requests/:id/settlement/perdiem", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (isClaimFormType(doc.formType)) return res.status(409).json({ error: "A claim has no per diem" });
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }

    const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id });
    if (!settlement) return res.status(404).json({ error: "Settlement not started yet" });
    if (settlement.status !== "VERIFYING") {
      return res.status(409).json({ error: "This settlement has already been finalized" });
    }

    const body = req.body || {};
    const before = {
      days: settlement.perDiem.days,
      rate: settlement.perDiem.rate,
      deductionInr: settlement.perDiem.deductionInr || 0,
      amountInr: settlement.perDiem.amountInr,
    };
    // Every check runs before any field is written, so a refused call leaves
    // the settlement untouched.
    const reasons: string[] = [];
    let nextRate: number | undefined;
    let nextOverride: { days?: number; reason?: string } | undefined;
    let nextDeduction: { amount?: number; reason?: string } | undefined;

    if ("rate" in body) {
      const n = Number(body.rate);
      if (!isFinite(n) || n < 0) return res.status(400).json({ error: "rate must be a non-negative number" });
      if (n !== settlement.perDiem.rate) {
        const reason = String(body.rateReason || "").trim();
        if (!reason) return res.status(400).json({ error: "rateReason is required when changing the per-diem rate" });
        nextRate = n;
        reasons.push(`rate: ${reason}`);
      }
    }

    if ("overrideDays" in body) {
      if (body.overrideDays === null) {
        nextOverride = {};
      } else {
        const n = Number(body.overrideDays);
        if (!isFinite(n) || n < 0) return res.status(400).json({ error: "overrideDays must be a non-negative number" });
        const reason = String(body.overrideReason || "").trim();
        if (n !== settlement.perDiem.overrideDays || reason) {
          if (!reason) return res.status(400).json({ error: "overrideReason is required when overriding per-diem days" });
          nextOverride = { days: n, reason };
          reasons.push(`days: ${reason}`);
        }
      }
    }

    if ("deductionInr" in body) {
      if (body.deductionInr === null) {
        nextDeduction = {};
      } else {
        const n = Number(body.deductionInr);
        if (!isFinite(n) || n < 0) return res.status(400).json({ error: "deductionInr must be a non-negative number" });
        const reason = String(body.deductionReason || "").trim();
        if (n !== settlement.perDiem.deductionInr || reason) {
          if (!reason) return res.status(400).json({ error: "deductionReason is required for a per-diem deduction" });
          nextDeduction = { amount: Math.round(n * 100) / 100, reason };
          reasons.push(`deduction: ${reason}`);
        }
      }
    }

    if (nextRate !== undefined) settlement.perDiem.rate = nextRate;
    if (nextOverride) {
      settlement.perDiem.overrideDays = nextOverride.days;
      settlement.perDiem.overrideReason = nextOverride.reason;
    }
    if (nextDeduction) {
      settlement.perDiem.deductionInr = nextDeduction.amount;
      settlement.perDiem.deductionReason = nextDeduction.reason;
    }

    const days = settlement.perDiem.overrideDays ?? settlement.perDiem.computedDays;
    settlement.perDiem.days = days;
    const grossInr = days * settlement.perDiem.rate;
    settlement.perDiem.amountInr = Math.round(Math.max(0, grossInr - (settlement.perDiem.deductionInr || 0)) * 100) / 100;

    const lines = await CstepSettlementLine.find({ workspaceId: req.workspaceObjectId, settlementId: settlement._id }).lean();
    const { buckets, totalCostOfTour, amountClaimed } = recomputeSettlementTotals(
      lines as any[],
      settlement.perDiem.amountInr,
    );
    settlement.buckets = buckets;
    settlement.totalCostOfTour = totalCostOfTour;
    settlement.amountClaimed = amountClaimed;
    await settlement.save();
    await markRenderedStale(req.workspaceObjectId, doc._id);

    const after = {
      days,
      rate: settlement.perDiem.rate,
      deductionInr: settlement.perDiem.deductionInr || 0,
      amountInr: settlement.perDiem.amountInr,
    };
    const changed = (Object.keys(after) as Array<keyof typeof after>).some((k) => after[k] !== before[k]);
    if (changed || reasons.length > 0) {
      await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "OFFICIAL",
        actor: new mongoose.Types.ObjectId(ownerId(req)),
        action: "PERDIEM_ADJUST",
        ...adminOverrideMark(req),
        comment:
          `Per diem: days ${before.days} => ${after.days}, rate ${before.rate} => ${after.rate}, ` +
          `deduction ${before.deductionInr} => ${after.deductionInr}, net ${before.amountInr} => ${after.amountInr}` +
          (reasons.length > 0 ? ` (${reasons.join("; ")})` : ""),
        at: new Date().toISOString(),
      });
    }

    res.json({ ok: true, settlement: settlement.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests settlement perdiem PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update per diem" });
  }
});

/**
 * POST /requests/:id/report/return — sends a submitted Travel Report back
 * to the traveller for a fix, → REPORT_PENDING, reason mandatory, logs
 * RETURN_REPORT. Who, by status:
 *   REPORT_UNDER_APPROVAL — the Manager (traveller's Approver) or a CSTEP
 *                           Admin; stage APPROVER (report approval)
 *   REPORT_SUBMITTED      — the Official or a CSTEP Admin; stage OFFICIAL
 * The report legs become editable again and the owner resubmits via
 * POST /report/submit, which goes back to the Manager.
 *
 * Any settlement still VERIFYING is discarded with its lines: its lines are
 * seeded once, from the report legs, at /settlement/start — after the
 * traveller's fix they'd be stale, so verification starts afresh (the next
 * /settlement/start re-seeds) once the report comes back. A FINALIZED
 * settlement can't be sitting under REPORT_SUBMITTED (finalize moves the
 * request on; a Finance send-back reopens it to VERIFYING), so that is
 * refused rather than discarded.
 */
router.post("/requests/:id/report/return", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    // With the Manager the Manager returns it; at every other status the
    // Official's rule applies, unchanged.
    const withManager = doc.status === "REPORT_UNDER_APPROVAL";
    if (withManager) {
      if (!(await callerCanActOnTraveller(req, doc.travelerProfileId))) {
        return res.status(403).json({ error: "Only this traveller's Approver or a CSTEP Admin can send this travel report back" });
      }
    } else {
      if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
        return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
      }
      if (doc.status !== "REPORT_SUBMITTED") {
        return res.status(409).json({ error: "Only a submitted travel report can be sent back to the traveller" });
      }
    }

    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ error: "reason is required" });

    const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id })
      .select("status")
      .lean();
    if (settlement && settlement.status !== "VERIFYING") {
      return res.status(409).json({ error: "This settlement has already been finalized" });
    }
    if (settlement) {
      // Module C — a reimbursable expense the Travel Desk added has no record
      // behind it to re-seed from, so it is kept (still pointing at the
      // settlement it was on) and moved onto the next settlement at
      // /settlement/start. Everything else is re-seeded from its source.
      await CstepSettlementLine.deleteMany({ workspaceId: req.workspaceObjectId, settlementId: settlement._id, source: { $ne: "DESK_EXPENSE" } });
      await CstepSettlement.deleteMany({ workspaceId: req.workspaceObjectId, _id: settlement._id });
    }

    doc.status = "REPORT_PENDING";
    await doc.save();

    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: withManager ? "APPROVER" : "OFFICIAL",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "RETURN_REPORT",
      ...adminOverrideMark(req),
      comment: reason,
      at: new Date().toISOString(),
    });
    await notifyCstep("RETURN_REPORT", doc, { logEntryId: entry._id, reason });

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests report return]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to send the travel report back" });
  }
});

/**
 * POST /requests/:id/settlement/finalize — Official/Admin finalizes: a
 * final recompute from the current lines/per-diem, sets outcome
 * (TO_FINANCE if amountClaimed > 0, else CLOSE), settlement -> FINALIZED,
 * request status -> TRANSFERRED_TO_FINANCE or SETTLED. Logs SETTLE (+
 * TRANSFER_TO_FINANCE when going to Finance). Blocks on unverified lines
 * unless the caller passes { force: true } — the Official's judgement call,
 * same "block by default, allow with confirmation" posture as
 * mark-arranged's incomplete-lines note.
 */
router.post("/requests/:id/settlement/finalize", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (isClaimFormType(doc.formType)) {
      return res.status(409).json({ error: "A claim is verified with POST /requests/:id/claim/verify, not finalized here" });
    }
    if (!(await callerCanArrangeForTraveller(req, doc.travelerProfileId))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk or a CSTEP Admin can perform this action" });
    }
    if (doc.status !== "REPORT_SUBMITTED") {
      return res.status(409).json({ error: "Only a request awaiting settlement can be finalized" });
    }
    // P3 — the Admin's hard-copy answer; record-only, as at report submit.
    const hardCopy = parseHardCopyAnswer(req.body?.hardCopy, HARD_COPY_ADMIN_ANSWERS);
    if ("error" in hardCopy) return res.status(400).json({ error: hardCopy.error });

    const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id });
    if (!settlement) return res.status(404).json({ error: "Settlement not started yet" });
    if (settlement.status !== "VERIFYING") {
      return res.status(409).json({ error: "This settlement has already been finalized" });
    }

    const lines = await CstepSettlementLine.find({ workspaceId: req.workspaceObjectId, settlementId: settlement._id }).lean();
    const unverified = (lines as any[]).filter((l) => !l.verified);
    if (unverified.length > 0 && !req.body?.force) {
      return res.status(409).json({
        error: `${unverified.length} line(s) are not yet verified. Finalize anyway to proceed.`,
        unverifiedCount: unverified.length,
      });
    }

    const { buckets, totalCostOfTour, amountClaimed } = recomputeSettlementTotals(
      lines as any[],
      settlement.perDiem.amountInr,
    );
    const outcome: "CLOSE" | "TO_FINANCE" = amountClaimed > 0 ? "TO_FINANCE" : "CLOSE";
    const uid = ownerId(req);

    settlement.buckets = buckets;
    settlement.totalCostOfTour = totalCostOfTour;
    settlement.amountClaimed = amountClaimed;
    settlement.outcome = outcome;
    settlement.status = "FINALIZED";
    settlement.finalizedBy = new mongoose.Types.ObjectId(uid);
    settlement.finalizedAt = new Date();
    await settlement.save();

    doc.status = outcome === "TO_FINANCE" ? "TRANSFERRED_TO_FINANCE" : "SETTLED";
    await doc.save(); // the status change flags the packet stale (model pre-save hook)

    // The claim (what the TIN points at, opened at approve time) mirrors the
    // finalized figures — it is the record anything outside this settlement
    // reads (claim status, totals). Without this it stayed CLAIM_IN_PROGRESS
    // at ₹0 forever. ADMIN_VERIFIED = the Official/Admin has verified and the
    // money is now with Finance; SETTLED = nothing owed, closed here.
    // amountDueByCstep is what CSTEP owes the traveller — the claimed
    // (reimbursable) figure; advances are not modelled in this flow, so
    // nothing is due back to CSTEP. TOUR_PROPOSAL only: an EVENT_REQUEST
    // never opens a claim, so this matches nothing there — by design.
    const claimStatus = outcome === "TO_FINANCE" ? "ADMIN_VERIFIED" : "SETTLED";
    const claim: any = await CstepClaim.findOneAndUpdate(
      { workspaceId: req.workspaceObjectId, travelRequestId: doc._id },
      {
        $set: {
          status: claimStatus,
          totalCostOfTour,
          amountClaimed,
          amountDueByCstep: amountClaimed,
          amountDueToCstep: 0,
        },
      },
      { new: true },
    )
      .select("claimReference status")
      .lean();

    const now = new Date().toISOString();
    const settleEntry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "OFFICIAL",
      actor: new mongoose.Types.ObjectId(uid),
      action: "SETTLE",
      ...adminOverrideMark(req),
      comment:
        `Total cost of tour: ₹${totalCostOfTour} | Amount claimed: ₹${amountClaimed} | Outcome: ${outcome}` +
        (claim ? ` | Claim ${claim.claimReference}: ${claim.status}` : ""),
      at: now,
    });
    if (outcome === "TO_FINANCE") {
      const entry = await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "OFFICIAL",
        actor: new mongoose.Types.ObjectId(uid),
        action: "TRANSFER_TO_FINANCE",
        ...adminOverrideMark(req),
        comment: `₹${amountClaimed} owed to the traveller`,
        at: now,
      });
      await notifyCstep("TRANSFERRED_TO_FINANCE", doc, { logEntryId: entry._id, amountInr: amountClaimed });
    } else {
      await notifyCstep("SETTLED", doc, { logEntryId: settleEntry._id });
    }

    // Asked only while the Desk has not confirmed it (PENDING /
    // SUBMITTED_TO_ADMIN) — not when the traveller went straight to Finance.
    // The transfer mail goes to Finance, so a "No" sends L2 to the traveller
    // on its own — only when the case did go to Finance (L2 says it has).
    if (hardCopy.answer && adminPrompted(hardCopyStatusOf(doc))) {
      const plan = planAdmin(hardCopy.answer);
      const hcEntry = await recordHardCopy(doc, { actor: uid, stage: "OFFICIAL", source: "ADMIN_FINALIZE", to: plan.to, answer: hardCopy.answer });
      if (plan.mail && hcEntry && outcome === "TO_FINANCE") {
        await notifyCstep("HARD_COPY_PENDING", doc, { logEntryId: hcEntry._id, hardCopyStage: "ADMIN" });
      }
    }

    res.json({ ok: true, settlement: settlement.toObject(), request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests settlement finalize]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to finalize the settlement" });
  }
});

/**
 * Claims addition — POST /requests/:id/claim/verify — the CSTEP Admin
 * verifies an APPROVED claim's settlement (seeded at approve) and hands it
 * on. Every line must be verified first (body { force: true } overrides,
 * same as /settlement/finalize). Totals are recomputed from the lines, net
 * of the advance:
 *   - money moves either way (owed to the claimant, or the claimant owes
 *     CSTEP back) -> TRANSFERRED_TO_FINANCE; the settlement stays VERIFYING
 *     and Finance finalizes it when it pays (POST /finance/settle). Logs
 *     ADMIN_VERIFY + TRANSFER_TO_FINANCE.
 *   - net exactly zero (the advance covered it) -> nothing for Finance to
 *     do: the settlement is FINALIZED (outcome CLOSE) and the claim SETTLED.
 * The lines are frozen from here on (PATCH /settlement/lines refuses once
 * the claim is no longer APPROVED).
 */
router.post("/requests/:id/claim/verify", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!isClaimFormType(doc.formType)) return res.status(409).json({ error: "Only a claim can be verified here" });
    if (!isCstepAdmin(req)) return res.status(403).json({ error: "Only a CSTEP Admin can verify a claim" });
    if (doc.status !== "APPROVED") return res.status(409).json({ error: "Only an approved claim can be verified" });

    const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id });
    if (!settlement || settlement.status !== "VERIFYING") {
      return res.status(409).json({ error: "This claim has no settlement awaiting verification" });
    }

    const lines = await CstepSettlementLine.find({ workspaceId: req.workspaceObjectId, settlementId: settlement._id }).lean();
    const unverified = (lines as any[]).filter((l) => !l.verified);
    if (unverified.length > 0 && !req.body?.force) {
      return res.status(409).json({
        error: `${unverified.length} line(s) are not yet verified. Verify anyway to proceed.`,
        unverifiedCount: unverified.length,
      });
    }

    applySettlementTotals(settlement, lines as any[], doc);
    const uid = ownerId(req);
    const now = new Date().toISOString();
    const toFinance = settlement.amountDueByCstep > 0 || settlement.amountDueToCstep > 0;
    const dueLine =
      settlement.amountDueByCstep > 0
        ? `₹${settlement.amountDueByCstep} due by CSTEP to the claimant`
        : settlement.amountDueToCstep > 0
          ? `₹${settlement.amountDueToCstep} due to CSTEP from the claimant`
          : "Nothing due either way";

    if (!toFinance) {
      settlement.outcome = "CLOSE";
      settlement.status = "FINALIZED";
      settlement.finalizedBy = new mongoose.Types.ObjectId(uid);
      settlement.finalizedAt = new Date();
    }
    await settlement.save();

    doc.status = toFinance ? "TRANSFERRED_TO_FINANCE" : "SETTLED";
    await doc.save();

    const verifyEntry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "ADMIN",
      actor: new mongoose.Types.ObjectId(uid),
      action: "ADMIN_VERIFY",
      comment: `Claimed: ₹${settlement.amountClaimed} | Advance: ₹${settlement.advanceTaken || 0} | ${dueLine}`,
      at: now,
    });
    if (toFinance) {
      const entry = await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "ADMIN",
        actor: new mongoose.Types.ObjectId(uid),
        action: "TRANSFER_TO_FINANCE",
        comment: dueLine,
        at: now,
      });
      // Which way the money moves decides the wording: payable to the
      // claimant, or to be recovered from them (an unspent advance).
      const { direction, amount } = financeCaseAmount(doc.formType, settlement);
      await notifyCstep("TRANSFERRED_TO_FINANCE", doc, { logEntryId: entry._id, amountInr: amount, direction });
    } else {
      await notifyCstep("SETTLED", doc, { logEntryId: verifyEntry._id });
    }

    res.json({ ok: true, settlement: settlement.toObject(), request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests claim verify]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to verify the claim" });
  }
});

/**
 * Step 6 — POST /requests/:id/finance/settle — the traveller's assigned
 * Finance user (financeUserId) marks the reimbursement paid out:
 * TRANSFERRED_TO_FINANCE → REIMBURSED (terminal). Tour and claim alike, no
 * CSTEP Admin (callerPaymentRefusal — #5). The settlement, as it stands at
 * the moment of payment (after any Finance reduction), is the source of the
 * amount; nothing on it is recomputed or edited here. Optional body: { reference, note } — a payment/UTR
 * reference and a remark, both folded into the FINANCE_SETTLE audit
 * comment. The linked CstepClaim goes to SETTLED (its own terminal "paid"
 * state — mirrors finalize keeping the claim in step with reality).
 */
router.post("/requests/:id/finance/settle", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    const refusal = await callerPaymentRefusal(req, doc.travelerProfileId);
    if (refusal) return res.status(403).json({ error: refusal });
    // P3 — Finance's hard-copy answer; record-only, the payment goes ahead.
    const hardCopy = parseHardCopyAnswer(req.body?.hardCopy, HARD_COPY_FINANCE_ANSWERS);
    if ("error" in hardCopy) return res.status(400).json({ error: hardCopy.error });
    const result = await settleFinanceCase(req, doc, {
      reference: String(req.body?.reference || "").trim(),
      note: String(req.body?.note || "").trim(),
      source: "MANUAL",
      hardCopy: hardCopy.answer,
    });
    if ("error" in result) return res.status(result.status).json({ error: result.error });
    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests finance settle]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to mark the reimbursement" });
  }
});

/** What Finance pays (or collects) on a case at TRANSFERRED_TO_FINANCE —
 * read off its settlement, never recomputed here. A claim is net of its
 * advance (either direction); a Tour is the finalized amountClaimed. */
export function financeCaseAmount(
  formType: string,
  settlement: any,
): { direction: "PAY_OUT" | "COLLECT"; amount: number; advance: number } {
  if (isClaimFormType(formType)) {
    const dueBy = Number(settlement?.amountDueByCstep || 0);
    const dueTo = Number(settlement?.amountDueToCstep || 0);
    const advance = Number(settlement?.advanceTaken || 0);
    return dueBy > 0 || dueTo <= 0 ? { direction: "PAY_OUT", amount: dueBy, advance } : { direction: "COLLECT", amount: dueTo, advance };
  }
  return { direction: "PAY_OUT", amount: Number(settlement?.amountClaimed || 0), advance: 0 };
}

export type FinanceSettleResult =
  | { ok: true; endStatus: "REIMBURSED" | "SETTLED"; direction: "PAY_OUT" | "COLLECT"; amount: number }
  | { ok: false; status: number; error: string; code: "NOT_WITH_FINANCE" | "SETTLEMENT_NOT_READY" | "ALREADY_SETTLED" };

/**
 * Step 6 core — Finance closes a case at TRANSFERRED_TO_FINANCE. Shared by
 * POST /requests/:id/finance/settle and the bulk reimbursement import
 * (routes/cstep.reimbursements.ts); the CALLER checks who may. The amount
 * comes from the settlement, never from the caller.
 *
 * Claim: its Admin-verified, still-VERIFYING settlement is finalized here
 * (outcome TO_FINANCE) and the money's direction decides the end state —
 * paid out to the claimant → REIMBURSED, the claimant's repayment of an
 * unspent advance received → SETTLED. Tour: the Official already finalized
 * the settlement; the case goes REIMBURSED and its CstepClaim SETTLED.
 *
 * The settlement records paidOn (default now) / paymentRef / source /
 * batch id. Every write is conditional on the case still being with
 * Finance and runs in one transaction, so a second attempt (a re-import, a
 * double click) settles nothing and reports ALREADY_SETTLED. Logs
 * FINANCE_SETTLE; notifies after the commit.
 */
export async function settleFinanceCase(
  req: any,
  doc: any,
  opts: {
    reference?: string;
    note?: string;
    paidOn?: Date;
    source: "MANUAL" | "IMPORT";
    batchId?: mongoose.Types.ObjectId;
    /** P3 — Finance's answer to the hard-copy prompt (manual settle only;
     * an import asks nothing). Recorded after the payment commits. */
    hardCopy?: HardCopyFinanceAnswer;
  },
): Promise<FinanceSettleResult> {
  if (doc.status !== "TRANSFERRED_TO_FINANCE") {
    return doc.status === "REIMBURSED" || doc.status === "SETTLED"
      ? { ok: false, status: 409, code: "ALREADY_SETTLED", error: "Already reimbursed" }
      : { ok: false, status: 409, code: "NOT_WITH_FINANCE", error: "Only a request transferred to Finance can be marked reimbursed" };
  }
  const workspaceId = req.workspaceObjectId;
  const isClaim = isClaimFormType(doc.formType);
  const uid = new mongoose.Types.ObjectId(ownerId(req));
  const reference = opts.reference || "";
  const note = opts.note || "";
  const now = new Date();
  const payment = {
    paidOn: opts.paidOn || now,
    paymentRef: reference || undefined,
    paymentSource: opts.source,
    paymentBatchId: opts.batchId,
  };

  let entryId: any = null;
  let claim: any = null;
  let direction: "PAY_OUT" | "COLLECT" = "PAY_OUT";
  let amount = 0;
  let endStatus: "REIMBURSED" | "SETTLED" = "REIMBURSED";
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // The amount is read INSIDE the transaction, before anything is
      // written: a Finance reduction committed first is what gets paid, and
      // one landing mid-payment conflicts on the settlement write below, so
      // the payment retries on the new figure instead of a stale one.
      const settlement: any = await CstepSettlement.findOne({ workspaceId, requestId: doc._id }).session(session).lean();
      const ready = isClaim ? settlement?.status === "VERIFYING" : settlement?.status === "FINALIZED";
      if (!ready) throw new Error("SETTLEMENT_NOT_READY");
      ({ direction, amount } = financeCaseAmount(doc.formType, settlement));
      endStatus = isClaim && direction === "COLLECT" ? "SETTLED" : "REIMBURSED";

      const flipped = await CstepTravelRequest.updateOne(
        { _id: doc._id, workspaceId, status: "TRANSFERRED_TO_FINANCE" },
        { $set: { status: endStatus, packetStale: true, pdfStale: true } },
        { session },
      );
      if (flipped.modifiedCount !== 1) throw new Error("ALREADY_SETTLED");

      const setSettlement = isClaim
        ? { ...payment, outcome: "TO_FINANCE", status: "FINALIZED", finalizedBy: uid, finalizedAt: now }
        : payment;
      const s = await CstepSettlement.updateOne(
        { _id: settlement._id, workspaceId, status: isClaim ? "VERIFYING" : "FINALIZED" },
        { $set: setSettlement },
        { session },
      );
      if (s.matchedCount !== 1) throw new Error("ALREADY_SETTLED");

      if (!isClaim) {
        claim = await CstepClaim.findOneAndUpdate(
          { workspaceId, travelRequestId: doc._id },
          { $set: { status: "SETTLED" } },
          { new: true, session },
        )
          .select("claimReference status")
          .lean();
      }

      const paidOnLabel = opts.paidOn ? ` | Paid on ${istDate(opts.paidOn)}` : "";
      const batchLabel = opts.batchId ? ` | Import batch ${String(opts.batchId)}` : "";
      const [entry] = await CstepApproval.create(
        [
          {
            workspaceId,
            entityType: "REQUEST",
            entityId: doc._id,
            stage: "FINANCE",
            actor: uid,
            action: "FINANCE_SETTLE",
            comment:
              (isClaim
                ? direction === "PAY_OUT"
                  ? `₹${amount} reimbursed to the claimant`
                  : `₹${amount} received back from the claimant`
                : `₹${amount} reimbursed to the traveller`) +
              (reference ? ` | Ref: ${reference}` : "") +
              paidOnLabel +
              (note ? ` | ${note}` : "") +
              batchLabel +
              (claim ? ` | Claim ${claim.claimReference}: ${claim.status}` : ""),
            at: now.toISOString(),
          },
        ],
        { session },
      );
      entryId = entry._id;
    });
  } catch (err: any) {
    if (err?.message === "ALREADY_SETTLED") {
      return { ok: false, status: 409, code: "ALREADY_SETTLED", error: "Already reimbursed" };
    }
    if (err?.message === "SETTLEMENT_NOT_READY") {
      return {
        ok: false,
        status: 409,
        code: "SETTLEMENT_NOT_READY",
        error: isClaim ? "This claim's settlement is not awaiting Finance" : "The settlement has not been finalized yet",
      };
    }
    throw err;
  } finally {
    session.endSession();
  }

  doc.status = endStatus;
  // P3 — asked whenever Finance has not received the paper yet. A "No" (or
  // "pending with Admin") adds L3 to the closing mail below — no mail of its own.
  let hardCopyPending = false;
  if (opts.hardCopy && tracksHardCopy(doc) && financePrompted(hardCopyStatusOf(doc))) {
    const plan = planFinance(hardCopyStatusOf(doc), opts.hardCopy);
    await recordHardCopy(doc, { actor: uid, stage: "FINANCE", source: "FINANCE_SETTLE", to: plan.to, answer: opts.hardCopy });
    hardCopyPending = plan.pendingLine;
  }
  if (endStatus === "REIMBURSED") {
    await notifyCstep("REIMBURSED", doc, { logEntryId: entryId, amountInr: amount, reference, hardCopyPending });
  } else {
    // SETTLED here is a claimant's repayment received (COLLECT), never
    // "nothing owed" — the copy says so from the direction.
    await notifyCstep("SETTLED", doc, { logEntryId: entryId, amountInr: amount, direction, reference, hardCopyPending });
  }
  return { ok: true, endStatus, direction, amount };
}

/**
 * POST /requests/:id/finance/return — the Finance user (or a CSTEP Admin)
 * sends a case back to the Official when the claim looks wrong:
 * TRANSFERRED_TO_FINANCE → REPORT_SUBMITTED, reason mandatory, logs
 * RETURN_TO_OFFICIAL (stage FINANCE). It goes to the Official, not the
 * traveller — the Official can send it on to the traveller themselves
 * (POST /report/return) if the fix is theirs.
 *
 * Undoes what finalize froze, so the Official can correct and re-finalize:
 * the settlement reopens to VERIFYING (outcome/finalizedBy/finalizedAt
 * cleared; lines and per diem kept as they were), and the claim goes from
 * ADMIN_VERIFIED back to CLAIM_IN_PROGRESS. The next finalize rewrites both.
 *
 * Finance-c — the send-back stays open to a CSTEP Admin, but an Admin who
 * is not this traveller's Finance user sends it back as an OVERRIDE: the
 * entry carries adminOverride: true. The Finance user's own carries no flag.
 */
router.post("/requests/:id/finance/return", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    const isFinanceUser = await callerIsTravellerFinanceUser(req, doc.travelerProfileId);
    if (!isFinanceUser && !isCstepAdmin(req)) {
      return res.status(403).json({ error: "Only this traveller's Finance user or a CSTEP Admin can perform this action" });
    }
    const overrideMark: { adminOverride?: true } = isFinanceUser ? {} : { adminOverride: true };
    if (doc.status !== "TRANSFERRED_TO_FINANCE") {
      return res.status(409).json({ error: "Only a request transferred to Finance can be sent back to the Official" });
    }

    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ error: "reason is required" });

    // Claims addition — a claim goes back to the CSTEP Admin's verification
    // (TRANSFERRED_TO_FINANCE -> APPROVED), not to an Official. Its
    // settlement was never finalized (Finance finalizes it when it pays), so
    // there is nothing to reopen; the lines become editable again simply
    // because the claim is APPROVED again.
    if (isClaimFormType(doc.formType)) {
      doc.status = "APPROVED";
      await doc.save();
      const entry = await CstepApproval.create({
        workspaceId: req.workspaceObjectId,
        entityType: "REQUEST",
        entityId: doc._id,
        stage: "FINANCE",
        actor: new mongoose.Types.ObjectId(ownerId(req)),
        action: "RETURN_TO_ADMIN",
        ...overrideMark,
        comment: reason,
        at: new Date().toISOString(),
      });
      await notifyCstep("RETURN_TO_ADMIN", doc, { logEntryId: entry._id, reason });
      return res.json({ ok: true, request: doc.toObject() });
    }

    const settlement: any = await CstepSettlement.findOne({ workspaceId: req.workspaceObjectId, requestId: doc._id });
    if (!settlement || settlement.status !== "FINALIZED") {
      return res.status(409).json({ error: "The settlement has not been finalized yet" });
    }

    settlement.status = "VERIFYING";
    settlement.outcome = undefined;
    settlement.finalizedBy = undefined;
    settlement.finalizedAt = undefined;
    await settlement.save();

    doc.status = "REPORT_SUBMITTED";
    await doc.save();

    await CstepClaim.updateMany(
      { workspaceId: req.workspaceObjectId, travelRequestId: doc._id },
      { $set: { status: "CLAIM_IN_PROGRESS" } },
    );

    const entry = await CstepApproval.create({
      workspaceId: req.workspaceObjectId,
      entityType: "REQUEST",
      entityId: doc._id,
      stage: "FINANCE",
      actor: new mongoose.Types.ObjectId(ownerId(req)),
      action: "RETURN_TO_OFFICIAL",
      ...overrideMark,
      comment: reason,
      at: new Date().toISOString(),
    });
    await notifyCstep("RETURN_TO_OFFICIAL", doc, { logEntryId: entry._id, reason });

    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests finance return]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to send the case back to the Official" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * Finance-c — Finance reduces and disallows at the Finance stage, while
 * the case is TRANSFERRED_TO_FINANCE. The money levers are the assigned
 * Finance user's alone, the same gate as recording a payment
 * (callerPaymentRefusal — #5): no CSTEP Admin, no Travel Desk, and nobody
 * while no Finance user is mapped. An Admin who IS the mapped Finance user
 * acts as that Finance user.
 *
 *   PATCH /requests/:id/finance/lines/:lineId         { amountInr, amountReason }
 *         reduce one traveller-paid line; the ceiling is its current
 *         (finalized) amount, so a Desk reduction can never be undone to
 *         raise the payout. Logs REDUCE_AMOUNT.
 *   POST  /requests/:id/finance/lines/:lineId/reject  { reason }
 *         disallow one traveller-paid line: → ₹0, marked "Disallowed by
 *         Finance" (reason, who, when). Logs FINANCE_REJECT_LINE.
 *   PATCH /requests/:id/finance/perdiem               { deductionInr, deductionReason }
 *         per diem is deduction-only: add or raise a deduction, never the
 *         rate or days. Logs PERDIEM_ADJUST. Not on a claim.
 *   POST  /requests/:id/finance/reject-all            { reason }
 *         disallow every payable line and zero the per diem with a
 *         deduction, one shared reason. Logs FINANCE_REJECT.
 *
 * Company-paid (OFFICIAL) lines are the cost of the tour, not the payout,
 * and stay as the Desk finalized them. Every entry is stage FINANCE.
 *
 * Each change runs in one transaction, only while the case is still with
 * Finance: the settlement is edited in place (a Tour's stays FINALIZED, a
 * claim's VERIFYING), its totals recomputed (applySettlementTotals) and a
 * Tour's CstepClaim figures rewritten the way finalize writes them. When
 * nothing is owed either way afterwards the case closes SETTLED at ₹0
 * (finalize's rule), marked financeClosedAt so it stays on Finance's
 * "Reimbursed & settled" list; a claim still owed back (an advance) stays
 * with Finance to record the repayment. The traveller is emailed the new
 * payout (FINANCE_ADJUSTED) after the commit.
 * ───────────────────────────────────────────────────────────────────── */

type FinanceEntry = {
  action: "REDUCE_AMOUNT" | "PERDIEM_ADJUST" | "FINANCE_REJECT_LINE" | "FINANCE_REJECT" | "SETTLE";
  comment: string;
};
type FinanceChange = {
  kind: "REDUCED" | "DISALLOWED" | "ALL_DISALLOWED" | "PERDIEM_DEDUCTION";
  /** What changed, for the traveller's email. */
  item: string;
  reason: string;
  entries: FinanceEntry[];
};
type FinancePlanCtx = { settlement: any; lines: any[]; isClaim: boolean; uid: mongoose.Types.ObjectId; now: Date };

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The traveller-paid line Finance may change, or a refusal (thrown). */
function financeLine(lines: any[], lineId: string): any {
  if (!mongoose.Types.ObjectId.isValid(lineId)) throw new CstepHttpError(400, "Invalid settlement line id");
  const line = lines.find((l) => String(l._id) === String(lineId));
  if (!line) throw new CstepHttpError(404, "Settlement line not found");
  if (line.classification !== "PERSONAL") {
    throw new CstepHttpError(409, "Finance can only change a traveller-paid line — this one was paid by CSTEP");
  }
  if (line.financeRejected) throw new CstepHttpError(409, "This line is already disallowed by Finance");
  return line;
}

/** Disallow one line: → ₹0, with the reason, who and when. The ceiling
 * (claimedAmountInr) keeps the figure it was claimed at. Returns the
 * amount it had. */
function disallowLine(line: any, reason: string, uid: mongoose.Types.ObjectId, now: Date): number {
  const from = line.amountInr ?? 0;
  if (line.claimedAmountInr == null) line.claimedAmountInr = from;
  line.amountInr = 0;
  line.financeRejected = true;
  line.financeRejectedFromInr = from;
  line.financeRejectedReason = reason;
  line.financeRejectedBy = uid;
  line.financeRejectedAt = now;
  return from;
}

const lineLabel = (line: any) => line.description || line.mode;

async function runFinanceAdjustment(req: any, res: any, plan: (ctx: FinancePlanCtx) => FinanceChange | null) {
  const doc = await loadRequest(req, req.params.id);
  if (!doc) return res.status(404).json({ error: "Travel request not found" });
  const refusal = await callerPaymentRefusal(req, doc.travelerProfileId);
  if (refusal) return res.status(403).json({ error: refusal });
  if (doc.status !== "TRANSFERRED_TO_FINANCE") {
    return res.status(409).json({ error: "Only a case with Finance can be changed by Finance" });
  }

  const workspaceId = req.workspaceObjectId;
  const isClaim = isClaimFormType(doc.formType);
  const uid = new mongoose.Types.ObjectId(ownerId(req));
  // Filled by the transaction's last (committed) attempt.
  const out: {
    change?: FinanceChange | null;
    closed?: boolean;
    before?: ReturnType<typeof financeCaseAmount>;
    after?: ReturnType<typeof financeCaseAmount>;
    entryIds?: any[];
    settlement?: any;
    lines?: any[];
  } = {};

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const now = new Date();
      out.change = null;
      const live = await CstepTravelRequest.findOne({ _id: doc._id, workspaceId, status: "TRANSFERRED_TO_FINANCE" })
        .session(session)
        .select("_id")
        .lean();
      if (!live) throw new CstepHttpError(409, "This case is no longer with Finance");
      const settlement: any = await CstepSettlement.findOne({
        workspaceId,
        requestId: doc._id,
        status: isClaim ? "VERIFYING" : "FINALIZED",
      }).session(session);
      if (!settlement) throw new CstepHttpError(409, "This case's settlement is not awaiting Finance");
      const lines: any[] = await CstepSettlementLine.find({ workspaceId, settlementId: settlement._id }).session(session);

      const before = financeCaseAmount(doc.formType, settlement);
      const change = plan({ settlement, lines, isClaim, uid, now });
      if (!change) return;

      for (const line of lines) if (line.isModified()) await line.save({ session });
      applySettlementTotals(settlement, lines.map((l) => l.toObject()), doc);
      // Always a write to this document, so a payment racing this change
      // conflicts with it (settleFinanceCase) instead of paying the old figure.
      settlement.financeRevision = (settlement.financeRevision || 0) + 1;
      const after = financeCaseAmount(doc.formType, settlement);
      const closed = isClaim
        ? !(Number(settlement.amountDueByCstep) > 0) && !(Number(settlement.amountDueToCstep) > 0)
        : !(Number(settlement.amountClaimed) > 0);
      if (closed) {
        settlement.outcome = "CLOSE";
        if (isClaim) {
          settlement.status = "FINALIZED";
          settlement.finalizedBy = uid;
          settlement.finalizedAt = now;
        }
        settlement.financeClosedAt = now;
        settlement.financeClosedBy = uid;
        const flipped = await CstepTravelRequest.updateOne(
          { _id: doc._id, workspaceId, status: "TRANSFERRED_TO_FINANCE" },
          { $set: { status: "SETTLED", packetStale: true, pdfStale: true } },
          { session },
        );
        if (flipped.modifiedCount !== 1) throw new CstepHttpError(409, "This case is no longer with Finance");
      }
      await settlement.save({ session });

      // A Tour's CstepClaim mirrors the settlement (finalize writes it the
      // same way); an Event Request has none, so this matches nothing there.
      if (!isClaim) {
        await CstepClaim.updateOne(
          { workspaceId, travelRequestId: doc._id },
          {
            $set: {
              totalCostOfTour: settlement.totalCostOfTour,
              amountClaimed: settlement.amountClaimed,
              amountDueByCstep: settlement.amountClaimed,
              amountDueToCstep: 0,
              ...(closed ? { status: "SETTLED" } : {}),
            },
          },
          { session },
        );
      }

      const entries: FinanceEntry[] = [...change.entries];
      if (closed) {
        entries.push({
          action: "SETTLE",
          comment: `Nothing owed after Finance's changes — closed at ₹0 | Total cost of tour: ${inrText(settlement.totalCostOfTour)}`,
        });
      }
      const created = await CstepApproval.create(
        entries.map((e) => ({
          workspaceId,
          entityType: "REQUEST",
          entityId: doc._id,
          stage: "FINANCE",
          actor: uid,
          action: e.action,
          comment: e.comment,
          at: now.toISOString(),
        })),
        { session, ordered: true },
      );

      out.change = change;
      out.closed = closed;
      out.before = before;
      out.after = after;
      out.entryIds = created.map((c: any) => c._id);
      out.settlement = settlement.toObject();
      out.lines = lines.map((l) => l.toObject());
    });
  } catch (err: any) {
    if (err instanceof CstepHttpError) return res.status(err.status).json({ error: err.message });
    throw err;
  } finally {
    session.endSession();
  }

  if (!out.change) return res.json({ ok: true, changed: false, request: doc.toObject() });
  await markRenderedStale(req.workspaceObjectId, doc._id);
  if (out.closed) doc.status = "SETTLED";
  await notifyCstep("FINANCE_ADJUSTED", doc, {
    logEntryId: out.entryIds![0],
    reason: out.change.reason,
    amountInr: out.after!.amount,
    direction: out.after!.direction,
    adjustment: {
      kind: out.change.kind,
      item: out.change.item,
      beforeInr: out.before!.amount,
      beforeDirection: out.before!.direction,
      closed: !!out.closed,
    },
  });
  res.json({ ok: true, changed: true, closed: !!out.closed, request: doc.toObject(), settlement: out.settlement, lines: out.lines });
}

router.patch("/requests/:id/finance/lines/:lineId", async (req: any, res: any) => {
  try {
    await runFinanceAdjustment(req, res, ({ lines }) => {
      const line = financeLine(lines, req.params.lineId);
      const plan = planLineReduction(
        line,
        req.body?.amountInr,
        req.body?.amountReason,
        line.amountInr ?? 0,
        (c) => `this line stands at ${inrText(c)} as finalized`,
      );
      if ("error" in plan) throw new CstepHttpError(400, plan.error);
      if (!plan.change) return null;
      if (line.claimedAmountInr == null) line.claimedAmountInr = plan.change.before;
      line.amountInr = plan.change.after;
      const label = lineLabel(line);
      return {
        kind: "REDUCED",
        item: `${label}: ${inrText(plan.change.before)} → ${inrText(plan.change.after)}`,
        reason: plan.change.reason,
        entries: [{ action: "REDUCE_AMOUNT", comment: reductionComment(label, plan.change, "finalized") }],
      };
    });
  } catch (err: any) {
    console.error("[CSTEP requests finance line reduce]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to reduce the line" });
  }
});

router.post("/requests/:id/finance/lines/:lineId/reject", async (req: any, res: any) => {
  try {
    const reason = String(req.body?.reason || "").trim();
    await runFinanceAdjustment(req, res, ({ lines, uid, now }) => {
      if (!reason) throw new CstepHttpError(400, "reason is required");
      const line = financeLine(lines, req.params.lineId);
      const from = disallowLine(line, reason, uid, now);
      const label = lineLabel(line);
      return {
        kind: "DISALLOWED",
        item: `${label}: ${inrText(from)} → ₹0`,
        reason,
        entries: [{ action: "FINANCE_REJECT_LINE", comment: `${label}: ${inrText(from)} → ₹0, disallowed by Finance — ${reason}` }],
      };
    });
  } catch (err: any) {
    console.error("[CSTEP requests finance line reject]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to disallow the line" });
  }
});

router.patch("/requests/:id/finance/perdiem", async (req: any, res: any) => {
  try {
    const body = req.body || {};
    await runFinanceAdjustment(req, res, ({ settlement, isClaim }) => {
      if (isClaim) throw new CstepHttpError(409, "A claim has no per diem");
      if ("rate" in body || "overrideDays" in body) {
        throw new CstepHttpError(400, "Finance can only add or raise a per-diem deduction — not change the rate or days");
      }
      const n = Number(body.deductionInr);
      if (body.deductionInr === null || !isFinite(n) || n < 0) {
        throw new CstepHttpError(400, "deductionInr must be a non-negative number");
      }
      const next = round2(n);
      const current = settlement.perDiem?.deductionInr || 0;
      if (next === current) return null;
      if (next < current) {
        throw new CstepHttpError(400, `Finance can only add or raise a deduction — it stands at ${inrText(current)}`);
      }
      const reason = String(body.deductionReason || "").trim();
      if (!reason) throw new CstepHttpError(400, "deductionReason is required for a per-diem deduction");
      const netBefore = settlement.perDiem.amountInr || 0;
      const days = settlement.perDiem.days || 0;
      const rate = settlement.perDiem.rate || 0;
      settlement.perDiem.deductionInr = next;
      settlement.perDiem.deductionReason = reason;
      settlement.perDiem.amountInr = round2(Math.max(0, days * rate - next));
      const netAfter = settlement.perDiem.amountInr;
      return {
        kind: "PERDIEM_DEDUCTION",
        item: `Per diem: ${inrText(netBefore)} → ${inrText(netAfter)}`,
        reason,
        entries: [
          {
            action: "PERDIEM_ADJUST",
            comment:
              `Per diem: days ${days} => ${days}, rate ${rate} => ${rate}, ` +
              `deduction ${current} => ${next}, net ${netBefore} => ${netAfter} (deduction: ${reason})`,
          },
        ],
      };
    });
  } catch (err: any) {
    console.error("[CSTEP requests finance perdiem]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update per diem" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * P3 — PATCH /requests/:id/hard-copy — set the travel report's hard-copy
 * status directly: a correction of a wrong answer, or the paper reaching
 * Finance after the case closed (REIMBURSED / SETTLED included). Body
 * { status, note? }. The traveller's Travel Desk (the "Admin" of the
 * prompts) or their Finance user, or a CSTEP Admin — the same set as
 * canEditHardCopy on GET /requests/:id. Once a report has been submitted,
 * Tours and Events only. Logs a HARD_COPY entry (CORRECTION) with from → to;
 * sends no mail. Never touches the case's status.
 * ───────────────────────────────────────────────────────────────────── */
const HARD_COPY_EDITABLE_STATUSES = new Set(["REPORT_UNDER_APPROVAL", "REPORT_SUBMITTED", "TRANSFERRED_TO_FINANCE", "SETTLED", "REIMBURSED"]);

async function callerCanEditHardCopy(req: any, doc: any): Promise<boolean> {
  if (!tracksHardCopy(doc) || !HARD_COPY_EDITABLE_STATUSES.has(doc.status)) return false;
  return (await callerIsTravelDesk(req, doc.travelerProfileId)) || (await callerCanFinanceForTraveller(req, doc.travelerProfileId));
}

router.patch("/requests/:id/hard-copy", async (req: any, res: any) => {
  try {
    const doc = await loadRequest(req, req.params.id);
    if (!doc) return res.status(404).json({ error: "Travel request not found" });
    if (!tracksHardCopy(doc)) return res.status(409).json({ error: "A claim has no travel report hard copy" });
    if (!HARD_COPY_EDITABLE_STATUSES.has(doc.status)) {
      return res.status(409).json({ error: "The hard copy can be updated once the travel report is submitted" });
    }
    if (!(await callerCanEditHardCopy(req, doc))) {
      return res.status(403).json({ error: "Only this traveller's Travel Desk, their Finance user or a CSTEP Admin can update the hard copy" });
    }
    const next = req.body?.status;
    if (!(CSTEP_HARD_COPY_STATUSES as readonly string[]).includes(next)) {
      return res.status(400).json({ error: `status must be one of ${CSTEP_HARD_COPY_STATUSES.join(", ")}` });
    }
    if (next === hardCopyStatusOf(doc)) return res.status(400).json({ error: "The hard copy status is unchanged" });
    const finance = await callerIsTravellerFinanceUser(req, doc.travelerProfileId);
    const entry = await recordHardCopy(doc, {
      actor: ownerId(req),
      stage: finance ? "FINANCE" : "OFFICIAL",
      source: "CORRECTION",
      to: next as CstepHardCopyStatus,
      note: String(req.body?.note || "").trim().slice(0, 500),
    });
    if (!entry) return res.status(500).json({ error: "Failed to update the hard copy" });
    res.json({ ok: true, request: doc.toObject() });
  } catch (err: any) {
    console.error("[CSTEP requests hard copy]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update the hard copy" });
  }
});

router.post("/requests/:id/finance/reject-all", async (req: any, res: any) => {
  try {
    const reason = String(req.body?.reason || "").trim();
    await runFinanceAdjustment(req, res, ({ settlement, lines, isClaim, uid, now }) => {
      if (!reason) throw new CstepHttpError(400, "reason is required");
      const payable = lines.filter((l) => l.classification === "PERSONAL" && !l.financeRejected);
      const perDiemNet = isClaim ? 0 : Number(settlement.perDiem?.amountInr || 0);
      if (!payable.length && !(perDiemNet > 0)) throw new CstepHttpError(409, "Nothing payable is left to disallow");

      const items = payable.map((line) => `${lineLabel(line)} ${inrText(disallowLine(line, reason, uid, now))}`);
      if (perDiemNet > 0) {
        // The per diem goes to ₹0 the only way Finance may move it: a
        // deduction of its whole gross.
        settlement.perDiem.deductionInr = round2((settlement.perDiem.days || 0) * (settlement.perDiem.rate || 0));
        settlement.perDiem.deductionReason = `Disallowed by Finance — ${reason}`;
        settlement.perDiem.financeRejected = true;
        settlement.perDiem.amountInr = 0;
        items.push(`Per diem ${inrText(perDiemNet)}`);
      }
      return {
        kind: "ALL_DISALLOWED",
        item: "Every claimed item",
        reason,
        entries: [{ action: "FINANCE_REJECT", comment: `All claimed items disallowed by Finance (${items.join(", ")}) — ${reason}` }],
      };
    });
  } catch (err: any) {
    console.error("[CSTEP requests finance reject all]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to disallow the claim" });
  }
});

export default router;
