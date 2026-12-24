// apps/backend/src/routes/admin.visa.ts
//
// Phase 6a — the concierge console API. STAFF routes, cross-workspace by
// design (docs/audits/visa-module-recon.md §3, §9): an agent works
// applications belonging to MANY different customer workspaces from one
// queue, so — unlike every route in routes/visa.ts — these never call
// requireWorkspace and never filter a query on req.workspaceObjectId.
// Every query here is scoped by _id (or an explicit ?workspaceId= filter
// the caller supplied on purpose, for the queue), never by the caller's
// own workspace.
//
// Gating is purely the visaApplication permission key (wired in phase 2a —
// UserPermission.ts / levelTemplates.ts / featureToModules.ts /
// AccessConsole.tsx — but never enforced by any route until now):
//   READ  -> GET /queue, GET /applications/:id, GET /assignable-users
//   WRITE -> PATCH .../status, PATCH /documents/:id/review,
//            PATCH .../assignment, POST .../bulk-assign
//   FULL  -> PATCH .../costs, PATCH .../outcome
// requirePermission() already gives SUPERADMIN a bypass; no separate role
// check is layered on top here.
//
// Mounted at /api/admin/visa (server.ts) with no requireWorkspace and no
// requireFeature — same shape as routes/admin.sessions.ts (requireAuth +
// a permission/role gate, nothing tenancy-related at mount time).
//
// Phase 6b built the console UI (apps/frontend/src/pages/admin/
// VisaConciergeConsole.tsx). Phase 9a moved case assignment off VisaRequest
// onto VisaApplication (see models/VisaApplication.ts), replacing the old
// PATCH /requests/:id/concierge with PATCH /applications/:id/assignment,
// POST /applications/bulk-assign, and GET /assignable-users. Phase 9b wired
// the console UI onto these routes.

import { withholdExtractedFields } from "../utils/piiMask.js";
import { Router } from "express";
import mongoose from "mongoose";
// For the local-disk branch of the document download below — same three
// imports services/consumerDocumentStorage.ts uses for the same job.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission } from "../middleware/requirePermission.js";
import VisaApplication, {
  VISA_APPLICATION_STATUSES,
  VISA_APPLICATION_OUTCOMES,
  VISA_OPS_HIDDEN_STATUSES,
  setActionRequired,
  clearActionRequired,
  setDiscrepancyFlagged,
  clearDiscrepancyFlagged,
  isTravellerErased,
  VISA_APPLICATION_ERASED_MESSAGE,
  type VisaApplicationStatus,
  type VisaApplicationOutcome,
} from "../models/VisaApplication.js";
import VisaRequest, { recomputeRequestStatus } from "../models/VisaRequest.js";
import VisaDocument from "../models/VisaDocument.js";
import TravellerProfile from "../models/TravellerProfile.js";
import Consumer from "../models/Consumer.js";
import ConsumerProfile from "../models/ConsumerProfile.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import User from "../models/User.js";
import { UserPermission, hasAccess } from "../models/UserPermission.js";
import { visaDocumentUploadMw, createVisaDocumentUpload } from "./visa.js";
import { presignGetObject } from "../utils/s3Presign.js";
// The dev-disk root, borrowed rather than recomputed — see the local-disk
// branch of GET /documents/:id/url.
import { CONSUMER_DOCUMENT_LOCAL_ROOT } from "../services/consumerDocumentStorage.js";
import {
  syncVisaApplicationBilling,
  createVisaWorkStartBooking,
  type VisaBillingSyncResult,
} from "../services/visaBillingSync.js";
// Dossier Tab 3 (2026-08-11) — an APPROVED outcome is the ONE event in this
// codebase that proves a traveller holds a visa, so it is where the wallet's
// AUTO half is written from. See the call site below and the service header.
import {
  syncVisaHoldingFromApplication,
  type VisaHoldingSyncResult,
} from "../services/visaHolding.service.js";
import { env } from "../config/env.js";
import logger from "../utils/logger.js";
import VisaActivityLog, { logVisaActivity, type VisaActivityEventType } from "../models/VisaActivityLog.js";
import { assessProcessingRisk, atRiskCutoff } from "../utils/visaEta.js";
import { objectIdKeys } from "../utils/objectIdKeys.js";
import { checkScreeningAuthority } from "../services/visaScreeningAuthority.js";
import { hydrateVisaChecklist, computeOutstandingRequirements } from "../utils/visaChecklistHydration.js";
import { resolveVisaChecklistWithExclusions } from "../utils/visaChecklistResolver.js";
import {
  resolveIdentityViewer,
  recordIdentityAccess,
  withholdTravellerIdentity,
} from "../services/identityPiiAccess.js";

const router = Router();
const adminVisaLogger = logger.child({ module: "admin.visa" });

router.use(requireAuth);

function actorId(req: any): any {
  return req.user?._id ?? req.user?.id ?? req.user?.sub;
}

function travellerDisplayName(t: any): string {
  return [t?.firstName, t?.middleName, t?.lastName].filter(Boolean).join(" ");
}

// Same shape as admin.visa.rules.ts's own resolveUserName — `name` wins,
// falls back to a firstName+lastName join, then email, never a blank string.
function resolveUserName(u: any): string {
  if (!u) return "Unknown";
  return u.name || [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || "Unknown";
}

/* ─────────────────────────────────────────────────────────────────────
 * THE D2C APPLICANT — the identity a consumer case has instead of a
 * TravellerProfile.
 *
 * Both ops reads below (GET /queue, GET /applications/:id) resolve their
 * applicant through TravellerProfile. A D2C case has no such row — the
 * create path in routes/consumer.applications.ts writes
 * travellerProfileId: null on purpose ("that is a B2B corporate-roster
 * entity") and carries `consumerId` instead. So every D2C ticket reached
 * the console anonymous: no name in the queue, a null traveller block in
 * the detail. This is the missing branch, and NOTHING else: a row that is
 * not source:"D2C" never touches a line of it, and the B2B object handed
 * to the frontend is assembled by exactly the code it always was.
 *
 * ── THE SHAPE IS THE B2B SHAPE, DELIBERATELY ─────────────────────────
 * The keys below mirror the TravellerProfile projection one-for-one
 * (TravellerDetail in apps/frontend/src/pages/admin/VisaConciergeConsole.tsx),
 * INCLUDING the plain "YYYY-MM-DD" date strings TravellerProfile stores —
 * ConsumerProfile holds real Dates, so they are converted here rather than
 * shipped as ISO datetimes the console would render differently for a D2C
 * case than a B2B one. The frontend needs no change and no new type.
 *
 * ⚠ NEVER RESOLVE THIS THROUGH AN AGGREGATE.
 * ConsumerProfile carries the field-encryption plugin on 14 paths
 * (models/ConsumerProfile.ts, plugins/fieldEncryption.plugin.ts). Decryption
 * happens in post('find')/post('findOne') — which DO cover .lean() — and is
 * bypassed entirely by Model.aggregate(), $lookup, $group and distinct(),
 * every one of which would return raw `penc.1.…` envelopes and put
 * ciphertext on an agent's screen. find/findOne only, in both reads. The
 * plugin's own header says the same thing; this is the call site that has
 * to honour it.
 * ───────────────────────────────────────────────────────────────────── */

function isD2CApplication(a: any): boolean {
  return a?.source === "D2C";
}

/**
 * "YYYY-MM-DD" — the shape TravellerProfile.dob / passportExpiry /
 * passportIssueDate are already stored in, so the console renders a D2C
 * date exactly as it renders a B2B one.
 *
 * UTC, not local: a Date decrypted from an ISO string is a UTC instant, and
 * formatting it in the server's timezone is how a birthday moves a day
 * (the timezone-shift history models/TravellerProfile.ts's own dob comment
 * warns about).
 */
function toPlainDateString(value: any): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * A consumer may hold SEVERAL passports (dual nationality, or a renewed
 * book kept for the valid visas in it — models/ConsumerProfile.ts). The
 * route layer enforces exactly one `isPrimary`, so that is the one the
 * application is being made on; falling back to the first entry means a
 * profile written before the flag existed still shows a passport rather
 * than a blank field.
 */
function primaryPassport(profile: any): any | null {
  const passports = Array.isArray(profile?.passports) ? profile.passports : [];
  if (!passports.length) return null;
  return passports.find((p: any) => p?.isPrimary) || passports[0];
}

/**
 * `consumer` is the identity (Consumer is NOT encrypted — a plain read);
 * `profile` is the travel document detail and may be absent for a consumer
 * who applied before filling their profile in, in which case the name and
 * email still resolve and the document fields are null. Returns null only
 * when there is no Consumer row at all, which is the same "join missed"
 * outcome the B2B branch already renders as a null traveller.
 */
/* EXPORTED for routes/admin.consumers.ts, which shows the SAME identity
 * from the other direction: this file answers "who is this case about",
 * the registry answers "what has this person done". Reusing the function
 * rather than writing a second one is what keeps a D2C applicant's name,
 * date of birth and passport rendering identically on both screens —
 * including the plain "YYYY-MM-DD" conversion, which is the detail a
 * second copy would get subtly wrong first. */
export function shapeD2CApplicant(application: any, consumer: any, profile: any) {
  if (!consumer) return null;
  const personal = profile?.personal || {};
  const passport = primaryPassport(profile);
  return {
    // The CONSUMER's id, not a TravellerProfile id — the console shows it
    // and does not navigate on it (there is no D2C dossier page), so this
    // is an identifier an agent can search on rather than a dead link.
    id: String(consumer._id),
    // Consumer.name is the account's own required name. The profile's
    // three-part name is the fallback, so a consumer who has since split
    // their name into passport parts still reads sensibly.
    name:
      consumer.name ||
      [personal.firstName, personal.middleName, personal.lastName].filter(Boolean).join(" "),
    dob: toPlainDateString(personal.dateOfBirth),
    email: consumer.email ?? null,
    // Off the APPLICATION, never derived: the D2C create path stamps
    // nationality at creation (PUBLIC_NATIONALITY, "IN") and that stamp is
    // what the rule was resolved against. ConsumerProfile.personal.
    // nationality is free text the consumer types and would disagree.
    nationality: application?.nationality ?? null,
    // Unmasked, exactly as the B2B branch is — see this route's file
    // header on why the console is the reserved exception.
    passportNo: passport?.number ?? null,
    passportExpiry: toPlainDateString(passport?.expiryDate),
    passportIssueCountry: passport?.issuingCountry ?? null,
    passportIssueDate: toPlainDateString(passport?.issueDate),
  };
}

/** The B2B applicant, in the same nine-field shape as shapeD2CApplicant. */
function shapeB2BApplicant(traveller: any) {
  if (!traveller) return null;
  return {
    id: String(traveller._id),
    name: travellerDisplayName(traveller),
    dob: traveller.dob ?? null,
    email: traveller.email ?? null,
    nationality: traveller.nationality ?? null,
    passportNo: traveller.passportNo ?? null,
    passportExpiry: traveller.passportExpiry ?? null,
    passportIssueCountry: traveller.passportIssueCountry ?? null,
    passportIssueDate: traveller.passportIssueDate ?? null,
  };
}

/* ─────────────────────────────────────────────────────────────────────
 * Shared shaping helpers.
 * ───────────────────────────────────────────────────────────────────── */

// Never includes s3Key or a presigned URL (same posture as routes/visa.ts's
// customer-facing mapDocumentSummary) — but DOES include reviewedBy/
// reviewedAt/rejectionReason, which the customer view never needed. Also
// carries the FULL extractedFields array — the mismatch_*/identity_mismatch_*
// entries services/visaPassportExtraction.ts already writes into it ARE the
// "cross-check mismatches" this phase's brief asks for; nothing new is
// computed here, they're just not stripped out the way the customer routes
// don't strip them either.
// extractedFields: passport number / DOB values masked unless the caller's
// identity read was released (and logged) — GET /applications/:id passes it.
function mapAdminDocumentSummary(d: any, identityReleased = false) {
  return {
    id: String(d._id),
    applicationId: String(d.applicationId),
    docCode: d.docCode,
    version: d.version,
    originalFilename: d.originalFilename,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    uploadedByUserId: d.uploadedByUserId ? String(d.uploadedByUserId) : null,
    uploadedAt: d.createdAt,
    extractionStatus: d.extractionStatus,
    extractedFields: identityReleased ? d.extractedFields || [] : withholdExtractedFields(d.extractedFields),
    extractionConfidence: d.extractionConfidence ?? null,
    reviewStatus: d.reviewStatus,
    reviewedBy: d.reviewedBy ? String(d.reviewedBy) : null,
    reviewedAt: d.reviewedAt ?? null,
    rejectionReason: d.rejectionReason ?? null,
  };
}

// Phase 10c (console checklist gap) — the SAME resolver the customer
// routes use (utils/visaChecklistResolver.ts / visaChecklistHydration.ts),
// against this application's OWN applicantProfile — never the raw,
// unfiltered rule. Without this an agent would see the full ~22-item
// checklist while the customer sees the ~10 that actually apply to them,
// and would chase documents the applicant was never asked for.
//
// Unlike the customer view, the console ALSO gets the excluded
// requirements (task brief §2) — a group whose appliesWhen didn't match
// this traveller, with the attribute (and this traveller's actual value)
// that excluded it, e.g. "traveller's employment status is EMPLOYED, not
// one of SELF_EMPLOYED" — so an agent can tell "deliberately skipped" from
// "missing" at a glance instead of having to open the live VisaRule to
// compare.
function hydrateAdminRuleSnapshot(a: any) {
  const linkedServices = new Set<string>((a.linkedBookings || []).map((lb: any) => lb.service));
  const applicantProfile = a.applicantProfile || {};
  const checklist = hydrateVisaChecklist(a.ruleSnapshot || {}, { applicantProfile, linkedServices });
  const { excluded } = resolveVisaChecklistWithExclusions(a.ruleSnapshot || {}, applicantProfile);
  return {
    ...a.ruleSnapshot,
    documentRequirements: checklist.documents,
    documentGroups: checklist.documentGroups,
    excludedRequirements: excluded,
  };
}

// Task brief §3 — "confirm the completeness counts in the console match
// what the customer sees." Same two functions the customer routes/frontend
// use (utils/visaChecklistHydration.ts's computeOutstandingRequirements,
// and documentGroups' own countsTowardCompleteness) — never a second,
// console-specific counting rule that could quietly drift from the
// customer's.
function computeAdminCompletenessCounts(
  a: any,
  documents: Array<{ docCode: string }>,
): { requiredCount: number; uploadedRequiredCount: number } {
  const linkedServices = new Set<string>((a.linkedBookings || []).map((lb: any) => lb.service));
  const applicantProfile = a.applicantProfile || {};
  const ruleSnapshot = a.ruleSnapshot || {};

  const requiredCount = hydrateVisaChecklist(ruleSnapshot, { applicantProfile, linkedServices }).documentGroups.filter(
    (g) => g.countsTowardCompleteness,
  ).length;

  const outstanding = computeOutstandingRequirements(ruleSnapshot, applicantProfile, {
    uploadedDocCodes: new Set(documents.map((d) => d.docCode)),
    linkedServices,
  });

  return { requiredCount, uploadedRequiredCount: requiredCount - outstanding.length };
}

function mapAdminApplicationSummary(a: any) {
  return {
    id: String(a._id),
    requestId: String(a.requestId),
    workspaceId: String(a.workspaceId),
    /* ── CHANNEL + ATTRIBUTION ─────────────────────────────────────────
     * The queue row has carried both since the D2C channel landed; the
     * DETAIL never did, so an agent who opened a case lost the two facts
     * the list had just shown them — which channel it arrived through, and
     * for a consumer case, what brought them. Purely additive: two new
     * keys, nothing renamed, nothing removed.
     *
     * `source` falls back to "B2B" for a row written before the channel
     * tag existed — the same "absent is not D2C" rule the queue and its
     * filter already apply. The stored ENUM travels, never a display
     * label: "Plumbox" and "Helloviza.ai" are the console's words, and a
     * rename there must never reach the database.
     *
     * `utm` is NULL on B2B rather than five empty strings. That differs
     * from the queue on purpose: the queue always ships the object because
     * it renders a column for it on one tab, whereas here null is the
     * honest answer to "what campaign brought this corporate case" — a
     * B2B application arrives through an account manager, not a click, so
     * there is no attribution to report rather than an empty one.
     *
     * Within a D2C case, empty strings are preserved as-is: models/
     * visaUtm.ts is explicit that "" means "arrived without campaign tags"
     * and that it must not be re-spelt as null or absent. The console
     * turns that into "Direct" at the point of RENDER, which is where a
     * display word belongs. */
    source: a.source ?? "B2B",
    utm:
      (a.source ?? "B2B") === "D2C"
        ? {
            source: a.utm?.source ?? "",
            medium: a.utm?.medium ?? "",
            campaign: a.utm?.campaign ?? "",
            content: a.utm?.content ?? "",
            term: a.utm?.term ?? "",
          }
        : null,
    /* ── THE D2C FUNNEL TRIPLE, AND THE TWO GATEWAY IDS ────────────────
     * The QUEUE row has carried the triple since Milestone 2 (see the
     * `shaped` projection below); the DETAIL never did. So an agent who
     * opened a consumer case lost every commercial fact the list had just
     * shown them — how far through the funnel the applicant got, and
     * whether the fee is in — and the case read as a bare "Submitted"
     * with no money story at all. That blank is what made a real,
     * payment-dropped case look suspicious rather than chaseable.
     *
     * Purely additive, and DISPLAY-ONLY: nothing here is written by this
     * route, and the values are exactly the ones routes/consumer.
     * applications.ts and routes/razorpay.webhook.ts already store. The
     * stored ENUM travels, never a display label — models/
     * visaD2CLifecycle.ts owns the words and the console renders them,
     * the same split `source` above states for "Plumbox"/"Helloviza.ai".
     *
     * Null on B2B, which is what lets the console gate the panel on the
     * channel rather than on a second flag.
     *
     * ── WHY razorpayOrderId IS HERE AND IS NOT A PAYMENT ──────────────
     * It is minted when the consumer opens the checkout (routes/consumer.
     * applications.ts's POST /:id/payment/order) and is the ONLY stored
     * trace that they got that far. Razorpay sends no webhook for someone
     * who opens the modal and closes it, so a dropped payment is
     * otherwise byte-identical to a case that never reached a payment
     * screen — same stage, same PENDING. Shipping the order id lets the
     * console tell those two apart TODAY, without waiting for the
     * PAYMENT_DROPPED sweep that models/visaD2CLifecycle.ts still marks
     * TODO(milestone-3).
     *
     * Neither id is a secret: an order id is handed to the consumer's own
     * browser to open the checkout with, and a payment id is already on
     * their receipt. This route is ops-only and already the reserved
     * exception for an unmasked passport number. */
    d2cStatus: a.d2cStatus ?? null,
    d2cStage: a.d2cStage ?? null,
    d2cPaymentStatus: a.d2cPaymentStatus ?? null,
    razorpayOrderId: a.razorpayOrderId ?? null,
    razorpayPaymentId: a.razorpayPaymentId ?? null,
    // null after scripts/erase-traveller-profile.ts has run (models/
    // VisaApplication.ts) — String(null) would otherwise render the literal
    // string "null", which reads as a real (broken) id rather than "erased".
    travellerProfileId: a.travellerProfileId ? String(a.travellerProfileId) : null,
    // Present only once a traveller erasure has run — the console's marker
    // for "this case is terminal, the controls are gone on purpose" (task
    // brief), never rewritten or cleared by anything else.
    travellerErasedAt: a.travellerErasedAt ?? null,
    // Present only once services/visaBillingSync.ts has refused to create a
    // ManualBooking because the billing customer couldn't be resolved
    // unambiguously — the console's marker for "this case has no invoice
    // register entry, attach one by hand" rather than a silently-missing
    // booking. Never auto-cleared — see VisaApplication.ts's own comment.
    billingSyncSkippedAt: a.billingSyncSkippedAt ?? null,
    billingSyncSkipReason: a.billingSyncSkipReason ?? null,
    billingSyncSkipDetail: a.billingSyncSkipDetail ?? null,
    // Which VFS/BLS centre or embassy actually handled this case (task
    // brief, 2026-08-01) — settable any time via PATCH
    // /applications/:id/service-partner, not tied to a status transition.
    servicePartnerName: a.servicePartnerName ?? null,
    servicePartnerSetAt: a.servicePartnerSetAt ?? null,
    servicePartnerSetByUserId: a.servicePartnerSetByUserId ? String(a.servicePartnerSetByUserId) : null,
    status: a.status,
    outcome: a.outcome ?? null,
    actionRequiredReason: a.actionRequiredReason ?? null,
    actionRequiredSetAt: a.actionRequiredSetAt ?? null,
    actionRequiredSetByUserId: a.actionRequiredSetByUserId ? String(a.actionRequiredSetByUserId) : null,
    // Read-only — the console's "Clear action required" control names its
    // real resume target from this (clearActionRequired always restores
    // THIS value, ignoring whatever status the caller sends); never
    // written to directly by any route (models/VisaApplication.ts's own
    // doc comment).
    statusBeforeActionRequired: a.statusBeforeActionRequired ?? null,
    customerRespondedAt: a.customerRespondedAt ?? null,
    nationality: a.nationality ?? null,
    nationalityUnresolved: a.nationalityUnresolved,
    ruleSnapshot: hydrateAdminRuleSnapshot(a),
    indicativeCostSnapshot: a.indicativeCostSnapshot,
    actualEmbassyFeeInr: a.actualEmbassyFeeInr ?? null,
    actualVfsFeeInr: a.actualVfsFeeInr ?? null,
    actualPlumtripsServiceFeeInr: a.actualPlumtripsServiceFeeInr ?? null,
    actualTotalInr: a.actualTotalInr ?? null,
    submittedAt: a.submittedAt ?? null,
    lodgedAt: a.lodgedAt ?? null,
    visaNumber: a.visaNumber ?? null,
    visaIssuedAt: a.visaIssuedAt ?? null,
    visaExpiresAt: a.visaExpiresAt ?? null,
    linkedBookings: a.linkedBookings || [],
    assignedConciergeUserId: a.assignedConciergeUserId ? String(a.assignedConciergeUserId) : null,
    assignedConciergeAssignedAt: a.assignedConciergeAssignedAt ?? null,
    assignedConciergeAssignedByUserId: a.assignedConciergeAssignedByUserId
      ? String(a.assignedConciergeAssignedByUserId)
      : null,
    assignedScreeningOfficerId: a.assignedScreeningOfficerId ? String(a.assignedScreeningOfficerId) : null,
    assignedScreeningOfficerAssignedAt: a.assignedScreeningOfficerAssignedAt ?? null,
    assignedScreeningOfficerAssignedByUserId: a.assignedScreeningOfficerAssignedByUserId
      ? String(a.assignedScreeningOfficerAssignedByUserId)
      : null,
  };
}

/* ─────────────────────────────────────────────────────────────────────
 * GET /queue — cross-workspace list of applications.
 *
 * MATCHING, BANDING, SORTING and PAGINATION all happen in the database
 * (2026-08-12). This route used to run find(filter).lean() UNBOUNDED, join
 * every matching case cross-workspace, then filter destination/at-risk,
 * sort and slice the page in Node — so the cost of returning 20 rows scaled
 * with the size of the whole queue. It is now one $match/$addFields/$sort/
 * $skip/$limit pipeline over fields denormalised onto VisaApplication.
 *
 * The ENRICHMENT joins (request, workspace, traveller, assignee, documents)
 * are still separate finds plus in-memory Map joins rather than $lookup —
 * same style routes/visa.ts's hydrateApplicationsWithTravellers uses, and
 * it avoids hard-coding collection-name strings a schema change could
 * silently break. The difference is that they now run for the PAGE only.
 *
 * Sort is priority, not arrival — see the band comment inside.
 * ───────────────────────────────────────────────────────────────────── */

/**
 * Add one condition to the queue filter without clobbering a key another
 * filter already claimed — the fold-into-$and idiom the individual filters
 * below already use inline, factored out because the query-side destination
 * and at-risk filters (2026-08-12) need it for `status` and `outcome` too.
 */
function andCondition(target: any, condition: Record<string, unknown>): void {
  const key = Object.keys(condition)[0];
  if (target.$and) {
    target.$and.push(condition);
  } else if (target[key] !== undefined) {
    target.$and = [{ [key]: target[key] }, condition];
    delete target[key];
  } else {
    Object.assign(target, condition);
  }
}

router.get("/queue", requirePermission("visaApplication", "READ"), async (req: any, res: any) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

    const filter: any = {};

    if (req.query.status != null) {
      const status = String(req.query.status).trim();
      if (!VISA_APPLICATION_STATUSES.includes(status as VisaApplicationStatus)) {
        return res.status(400).json({ error: `status must be one of ${VISA_APPLICATION_STATUSES.join(", ")}` });
      }
      // THE GATE, second half. ?status=draft stays reachable — that is a
      // deliberate existing affordance and a draft is merely uninteresting.
      // "pending_approval" is different in KIND: it is held at the
      // customer's own approval gate, Plumtrips has not been given it, and
      // it must not be retrievable by naming it. Without this, the default
      // filter below would be exactly one query parameter deep.
      if (status === "pending_approval") {
        return res.status(400).json({
          error: "status must be one of " +
            VISA_APPLICATION_STATUSES.filter((s) => s !== "pending_approval").join(", "),
        });
      }
      filter.status = status;
    } else {
      // THE GATE, first half. Nothing for ops to do with a draft (the
      // customer hasn't submitted it) or with a pending_approval
      // application (submitted, but their own approver hasn't released it
      // to us). VISA_OPS_HIDDEN_STATUSES is the single shared constant
      // behind every Plumtrips-facing status filter.
      filter.status = { $nin: VISA_OPS_HIDDEN_STATUSES };
    }

    /* ── THE CHANNEL TAB FILTER ──────────────────────────────────────
     * ABSENT => NO FILTER AT ALL. That is what keeps every existing
     * caller byte-identical: the console before this change sent no
     * `source`, and a request without one still matches everything.
     *
     * ⚠ "B2B" IS `$ne: "D2C"`, NOT `$eq: "B2B"`, AND THE DIFFERENCE IS A
     * PRODUCTION BUG IF GOT WRONG. `source` shipped recently (Phase 1b);
     * any application row written before it exists has NO source key at
     * all. An equality filter would silently drop every one of those from
     * the B2B tab — the live ops surface quietly losing its oldest cases.
     * `$ne: "D2C"` matches B2B and missing alike, which is the same rule
     * services/visaBillingSync.ts's guard applies: absent is not D2C.
     */
    if (req.query.source != null) {
      const src = String(req.query.source).trim().toUpperCase();
      if (src === "D2C") {
        filter.source = "D2C";
      } else if (src === "B2B") {
        filter.source = { $ne: "D2C" };
      } else {
        return res.status(400).json({ error: "source must be B2B or D2C" });
      }
    }

    if (req.query.actionRequired === "true") {
      filter.status = "action_required";
    } else if (req.query.actionRequired === "false") {
      // Combine with whatever the status filter above already set, rather
      // than clobbering it — e.g. ?status=lodged&actionRequired=false
      // should still mean "lodged", not "anything but action_required".
      filter.$and = [{ status: filter.status }, { status: { $ne: "action_required" } }];
      delete filter.status;
    }

    // Phase 9f — "has the customer responded since we last asked", an
    // independent filter alongside actionRequired above (a case can be
    // ?customerResponded=true&actionRequired=true for exactly the
    // "responded but still blocked" rows this phase is about, or used on
    // its own). Same "fold into whatever shape filter.status/$and already
    // took" idiom as the actionRequired=false branch, generalised one
    // level so this never clobbers either.
    if (req.query.customerResponded === "true" || req.query.customerResponded === "false") {
      const condition =
        req.query.customerResponded === "true"
          ? { customerRespondedAt: { $ne: null } }
          : { customerRespondedAt: null };
      if (filter.$and) {
        filter.$and.push(condition);
      } else if (filter.status !== undefined) {
        filter.$and = [{ status: filter.status }, condition];
        delete filter.status;
      } else {
        Object.assign(filter, condition);
      }
    }

    // "Findable rather than silently absent" (task brief) — an OPTIONAL
    // filter, never applied by default: unlike an erased-traveller
    // application (terminal, excluded from the default queue below), a
    // billing-sync-skipped application is still a live, working case that
    // just has no ManualBooking yet. It stays in the default queue either
    // way; this just lets a triage view isolate the ones needing one
    // attached by hand. Same "fold into whatever shape filter.status/$and
    // already took" idiom as customerResponded above.
    if (req.query.billingSyncSkipped === "true" || req.query.billingSyncSkipped === "false") {
      const condition =
        req.query.billingSyncSkipped === "true"
          ? { billingSyncSkippedAt: { $ne: null } }
          : { billingSyncSkippedAt: null };
      if (filter.$and) {
        filter.$and.push(condition);
      } else if (filter.status !== undefined) {
        filter.$and = [{ status: filter.status }, condition];
        delete filter.status;
      } else {
        Object.assign(filter, condition);
      }
    }

    if (req.query.workspaceId != null) {
      if (!mongoose.isValidObjectId(req.query.workspaceId)) {
        return res.status(400).json({ error: "workspaceId is not a valid id" });
      }
      filter.workspaceId = new mongoose.Types.ObjectId(req.query.workspaceId);
    }

    // Reconciling a partner invoice against cases starts with being able to
    // find every case a given centre worked (task brief) — exact match on
    // the free-text value a concierge typed in, same posture as
    // workspaceId above: an independent field, never sharing a key with
    // status/$and, so no fold-into-whatever-shape idiom is needed here.
    if (req.query.servicePartnerName != null) {
      const v = String(req.query.servicePartnerName).trim();
      if (v) filter.servicePartnerName = v;
    }

    // Assignment filters (Phase 9a). ?unassigned=true means neither role is
    // set on the application at all — the true "unclaimed" queue a batch-
    // assign action would work from — and takes priority over the two
    // specific-assignee filters below (asking for both at once is a
    // contradiction; unassigned wins rather than silently ANDing to zero
    // results).
    if (req.query.unassigned === "true") {
      filter.assignedConciergeUserId = null;
      filter.assignedScreeningOfficerId = null;
    } else {
      if (req.query.assignedConciergeUserId != null) {
        const v = String(req.query.assignedConciergeUserId).trim();
        if (!mongoose.isValidObjectId(v)) {
          return res.status(400).json({ error: "assignedConciergeUserId is not a valid id" });
        }
        filter.assignedConciergeUserId = new mongoose.Types.ObjectId(v);
      }
      if (req.query.assignedScreeningOfficerId != null) {
        const v = String(req.query.assignedScreeningOfficerId).trim();
        if (!mongoose.isValidObjectId(v)) {
          return res.status(400).json({ error: "assignedScreeningOfficerId is not a valid id" });
        }
        filter.assignedScreeningOfficerId = new mongoose.Types.ObjectId(v);
      }
    }

    // Excluded from the default queue by default — an erased-traveller
    // application is terminal, nothing for an agent to work (task brief).
    // Still reachable with an explicit ?includeErased=true, and GET
    // /applications/:id never applies this filter at all — the case
    // skeleton stays visible for audit either way. Same "fold into whatever
    // shape filter.status/$and already took" idiom as customerResponded
    // above.
    if (req.query.includeErased !== "true") {
      const condition = { travellerErasedAt: null };
      if (filter.$and) {
        filter.$and.push(condition);
      } else if (filter.status !== undefined) {
        filter.$and = [{ status: filter.status }, condition];
        delete filter.status;
      } else {
        Object.assign(filter, condition);
      }
    }

    // ── Query-side narrowing (2026-08-12) ─────────────────────────────
    // destination and at-risk were the last two filters still applied in
    // memory AFTER the request join, which is what forced this route to
    // fetch EVERY matching case cross-workspace into Node before it could
    // filter, sort or paginate. Both now run in the query, against the
    // fields denormalised onto VisaApplication (models/VisaApplication.ts).
    if (req.query.destination != null) {
      const v = String(req.query.destination).trim().toUpperCase();
      if (v) andCondition(filter, { destinationIso2: v });
    }

    // One `now` for the whole request — the at-risk filter, the priority
    // band and the row marker MUST see the same instant, or a row could
    // satisfy the filter and then be banded not-at-risk in the same
    // response. riskCutoff is the DAY-granularity comparison point
    // (utils/visaEta.ts's atRiskCutoff): a deadline falling today has not
    // been missed, only one on a strictly earlier day has. Because a stored
    // deadline is an exact instant, `deadline < startOfDay(now)` expresses
    // that as a plain indexed range match — no day-truncation in the query.
    const now = new Date();
    const riskCutoff = atRiskCutoff(now);

    // ?atRisk=true — the same three conditions the At-Risk band uses, and
    // the same ones computeRowRisk applies below, so the filter, the band
    // and the row's own `risk` marker can never select differently. An
    // application with an outcome, or closed/draft, has nothing left to
    // risk however long its deadline has been past.
    if (req.query.atRisk === "true") {
      andCondition(filter, { outcome: null });
      andCondition(filter, { status: { $nin: ["closed", "draft"] } });
      andCondition(filter, { processingDeadlineAt: { $ne: null, $lt: riskCutoff } });
    }

    // Pagination total — counted in the DB against the same filter, rather
    // than by materialising every matching row and taking .length. The
    // band/sort stages below cannot change a count, so this needs none of
    // them and stays index-backed.
    const total = await VisaApplication.countDocuments(filter);

    // ── Priority bands (2026-08-12) ───────────────────────────────────
    // This queue is a WORKLIST: what an agent should pick up next, in
    // order.
    //   1  AT-RISK   — the processing deadline has passed. Preempts
    //                  everything below because it is a DEADLINE, not a
    //                  preference: a missed trip is the worst outcome this
    //                  queue can produce.
    //   2  OURS      — we are the only thing outstanding. Two ways to be
    //                  here: action_required AND the customer has come back
    //                  (they did their part), or discrepancy_flagged (we
    //                  found a problem and never asked them at all — the
    //                  ball has been ours the whole time). Both mean the
    //                  same thing to an agent scanning the queue: pick this
    //                  up, nobody else is going to move it.
    //   3  AWAITING  — action_required, still waiting on the customer.
    //   4  the rest.
    // Bands 2 and 3 are the previous top two urgency tiers (Phase 9f)
    // preserved EXACTLY — At-Risk was inserted above them, nothing was
    // collapsed or reordered underneath, and discrepancy_flagged joined
    // band 2 rather than creating a fifth band because it is not a
    // different KIND of urgency from a responded row, it is the same one
    // arrived at without ever involving the customer.
    //
    // Within every band: soonest travel first, DATELESS LAST. A row with no
    // travel date is UNASSESSABLE, which is not the same as safe — it can
    // never enter band 1 by absence (the band requires a non-null
    // deadline), it sorts behind every dated row in its own band, and it is
    // flagged travelDateMissing in the payload so the console can say "no
    // travel date" instead of rendering a blank. `_dateless` is a boolean
    // and false sorts before true in BSON, which is exactly that order.
    //
    // aggregate() bypasses the workspaceScope plugin (which only hooks
    // find/findOne/countDocuments/update/delete). That is correct HERE and
    // only here: this queue is deliberately cross-workspace — the concierge
    // console works every client's cases — and carries no _workspaceId
    // option, so the find() it replaces was equally unscoped. Access is
    // gated by requirePermission("visaApplication","READ") plus the
    // optional ?workspaceId filter above. No scoping is lost.
    const riskAssessable = {
      $and: [
        { $eq: [{ $ifNull: ["$outcome", null] }, null] },
        { $not: [{ $in: ["$status", ["closed", "draft"]] }] },
      ],
    };

    const pageDocs = await VisaApplication.aggregate([
      { $match: filter },
      {
        $addFields: {
          _dateless: { $eq: [{ $ifNull: ["$travelDateFrom", null] }, null] },
          _band: {
            $switch: {
              branches: [
                {
                  // The $ne-null guard MUST precede the $lt: in BSON order
                  // null sorts BELOW every date, so a null deadline would
                  // otherwise satisfy `$lt: now` and a dateless case would
                  // be banded at-risk purely for having no date. $and
                  // short-circuits, so this ordering is the guard.
                  case: {
                    $and: [
                      riskAssessable,
                      { $ne: [{ $ifNull: ["$processingDeadlineAt", null] }, null] },
                      { $lt: ["$processingDeadlineAt", riskCutoff] },
                    ],
                  },
                  then: 1,
                },
                {
                  case: {
                    $or: [
                      { $eq: ["$status", "discrepancy_flagged"] },
                      {
                        $and: [
                          { $eq: ["$status", "action_required"] },
                          { $ne: [{ $ifNull: ["$customerRespondedAt", null] }, null] },
                        ],
                      },
                    ],
                  },
                  then: 2,
                },
                { case: { $eq: ["$status", "action_required"] }, then: 3 },
              ],
              default: 4,
            },
          },
        },
      },
      // _id is the final tiebreak so pagination is STABLE. The old
      // in-memory sort leaned on Array#sort's stability within one
      // materialised array; a sort that is paginated in the DB has no such
      // guarantee, and rows tied on every other key could otherwise
      // reshuffle between page 1 and page 2 — showing a case twice, or
      // skipping it entirely.
      { $sort: { _band: 1, _dateless: 1, travelDateFrom: 1, _id: 1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
    ]).allowDiskUse(true);

    // Joins now run for the PAGE ONLY — previously every one of these
    // resolved against the full pre-pagination row set.
    // objectIdKeys, not String() — a null requestId (a D2C case, or any
    // future request-less shape) would otherwise reach the $in as the
    // string "null" and CastError the whole page. See utils/objectIdKeys.ts.
    const requestIds = objectIdKeys(pageDocs.map((a: any) => a.requestId));
    const requests = await VisaRequest.find({ _id: { $in: requestIds } })
      .select("referenceNumber destinationIso2 purpose travelDateFrom travelDateTo status")
      .lean();
    const requestById = new Map(requests.map((r: any) => [String(r._id), r]));

    // The row's own at-risk marker. Reads travelDateFrom from the parent
    // request (the source of truth) rather than the denormalised copy, so
    // the payload stays correct even for a row written before the
    // denormalisation existed and not yet backfilled. Post-backfill the two
    // are identical by the write-once contract, and this marker agrees with
    // the band and the ?atRisk=true filter exactly — all three now derive
    // their verdict from computeProcessingDeadline (utils/visaEta.ts), one
    // definition rather than two that could drift. In the pre-backfill
    // window the BAND can only under-rank such a row (null deadline =>
    // unassessable => never band 1), never over-claim risk.
    // null (not atRisk:false) once a decision exists or the case is
    // closed/draft — "nothing left to risk" — which is the same exclusion
    // riskAssessable applies above.
    function computeRowRisk(a: any, r: any): ReturnType<typeof assessProcessingRisk> {
      if (a.outcome || a.status === "closed" || a.status === "draft") return null;
      return assessProcessingRisk(r?.travelDateFrom, a.ruleSnapshot?.etaMaxDays, a.ruleSnapshot?.etaBasis, now);
    }

    const rows = pageDocs.map((a: any) => {
      const request = requestById.get(String(a.requestId)) || null;
      return { application: a, request, risk: computeRowRisk(a, request) };
    });

    const workspaceIds = [...new Set(rows.map((r) => String(r.application.workspaceId)))];
    const workspaces = await CustomerWorkspace.find({ _id: { $in: workspaceIds } })
      .select("companyName")
      .lean();
    const workspaceById = new Map(workspaces.map((w: any) => [String(w._id), w]));

    // Same guard, and this one is the ALREADY-LIVE case: an erased
    // traveller nulls this field, so ?includeErased=true selects rows whose
    // id would arrive here as "null" and 500 the page.
    const travellerIds = objectIdKeys(rows.map((r) => r.application.travellerProfileId));
    const travellers = await TravellerProfile.find({ _id: { $in: travellerIds } })
      .select("firstName middleName lastName")
      .lean();
    const travellerById = new Map(travellers.map((t: any) => [String(t._id), t]));

    /* ── the D2C half of the same join ───────────────────────────────
     * A D2C row's applicant is a Consumer, not a TravellerProfile — see
     * shapeD2CApplicant above. Batched exactly like the join it sits
     * beside: one $in for the page, then an in-memory Map.
     *
     * Consumer ONLY, deliberately — no ConsumerProfile read here. The
     * queue renders a NAME (the B2B branch selects nothing but
     * firstName/middleName/lastName either), and ConsumerProfile is the
     * encrypted collection: fetching it would decrypt every passport
     * number on the page to render a column that never shows one. The
     * detail read below is where that cost is actually paid for, once,
     * for the one case an agent opened. Consumer itself is unencrypted,
     * so this stays a plain read.
     *
     * objectIdKeys for the same reason every join above uses it — and
     * here it also does the source filtering's work for free, since
     * consumerId is null on every B2B row. */
    const consumerIds = objectIdKeys(
      rows.filter((r) => isD2CApplication(r.application)).map((r) => r.application.consumerId),
    );
    const consumers = consumerIds.length
      ? await Consumer.find({ _id: { $in: consumerIds } })
          .select("name email")
          .lean()
      : [];
    const consumerById = new Map(consumers.map((c: any) => [String(c._id), c]));

    // Sorting and pagination both happened in the DB (the $sort/$skip/$limit
    // above), so `rows` IS the page — there is no in-memory sort or slice
    // left here, and no unbounded fetch behind it.
    const pageRows = rows;

    // Assignee names, resolved for the page being returned.
    const assigneeIds = new Set<string>();
    for (const { application: a } of pageRows) {
      if (a.assignedConciergeUserId) assigneeIds.add(String(a.assignedConciergeUserId));
      if (a.assignedScreeningOfficerId) assigneeIds.add(String(a.assignedScreeningOfficerId));
    }
    const assignees = assigneeIds.size
      ? await User.find({ _id: { $in: [...assigneeIds] } }).select("name email").lean()
      : [];
    const assigneeById = new Map(assignees.map((u: any) => [String(u._id), u]));
    function assigneeSummary(userId: any): { id: string; name: string | null } | null {
      if (!userId) return null;
      const u = assigneeById.get(String(userId));
      return { id: String(userId), name: (u?.name || u?.email) ?? null };
    }

    // Task brief §1/§3 — resolved (not raw) checklist completeness, only
    // for the PAGE being returned (same "page only" posture as assignees
    // above). Without this an agent scanning the queue would see the
    // "22 pending" count the raw rule implies rather than what the
    // customer's own applicantProfile actually narrows it to.
    const pageApplicationIds = pageRows.map(({ application: a }) => a._id);
    const pageDocuments = pageApplicationIds.length
      ? await VisaDocument.find({ applicationId: { $in: pageApplicationIds }, deletedAt: null })
          .select("applicationId docCode")
          .lean()
      : [];
    const documentsByApplicationId = new Map<string, Array<{ docCode: string }>>();
    for (const d of pageDocuments as any[]) {
      const key = String(d.applicationId);
      const list = documentsByApplicationId.get(key) || [];
      list.push({ docCode: d.docCode });
      documentsByApplicationId.set(key, list);
    }

    const shaped = pageRows.map(({ application: a, request: r, risk }) => {
      const workspace = workspaceById.get(String(a.workspaceId)) || null;
      const traveller = travellerById.get(String(a.travellerProfileId)) || null;
      // The one branch. B2B is the expression that was always here; D2C
      // resolves through the Consumer join above and is projected down to
      // the same two keys, so the console's row renderer cannot tell the
      // two channels apart — which is the point.
      const applicant = isD2CApplication(a)
        ? (() => {
            const d2c = shapeD2CApplicant(a, consumerById.get(String(a.consumerId)), null);
            return d2c ? { id: d2c.id, name: d2c.name } : null;
          })()
        : traveller
          ? { id: String(traveller._id), name: travellerDisplayName(traveller) }
          : null;
      return {
        id: String(a._id),
        status: a.status,
        actionRequiredReason: a.actionRequiredReason ?? null,
        // The internal-hold finding (2026-08-12). Ops-facing only — this
        // route is the concierge console; nothing customer-facing reads it.
        discrepancyReason: a.discrepancyReason ?? null,
        // The at-risk marker (task brief, 2026-08-01) — "is there still
        // enough runway before travel to plausibly finish processing,"
        // computed by utils/visaEta.ts's assessProcessingRisk and reused
        // verbatim from the SAME call the ?atRisk=true filter above made
        // for this row (see computeRowRisk) — never recomputed
        // differently here. null once a decision exists or the case is
        // closed/draft (nothing left to risk), or whenever the helper
        // itself has nothing to assess (no travel date, or the rule
        // snapshot carries no etaMaxDays) — never a guessed verdict.
        // Carries the full assessment, not just the boolean, so the
        // console's marker can distinguish a narrowly-tight case from one
        // that will not make it (marginDays) rather than a flat yes/no.
        risk,
        // The dateless bucket, made visible (2026-08-12). A case whose
        // request carries no travel date is UNASSESSABLE for at-risk — it
        // is never banded at-risk and never claimed safe either, it just
        // sorts last within its band. Without this flag the console would
        // render an empty travel-date cell, which reads as a bug rather
        // than as "nobody told us when they travel"; the queue can now say
        // so, and an agent can go and ask.
        travelDateMissing: !r?.travelDateFrom,
        // Present only once a traveller erasure has run — so an agent who
        // reaches this row via ?includeErased=true sees why the controls
        // are gone rather than assuming a bug (task brief).
        travellerErasedAt: a.travellerErasedAt ?? null,
        // Present only once billing sync refused to create a ManualBooking
        // (task brief: "findable rather than silently absent") — the row
        // stays in the default queue either way; this is what a triage
        // view filters on via ?billingSyncSkipped=true.
        billingSyncSkippedAt: a.billingSyncSkippedAt ?? null,
        billingSyncSkipReason: a.billingSyncSkipReason ?? null,
        // Task brief (2026-08-01): "that starts with being able to filter
        // by it" — this is what ?servicePartnerName= narrows on above.
        servicePartnerName: a.servicePartnerName ?? null,
        customerRespondedAt: a.customerRespondedAt ?? null,
        submittedAt: a.submittedAt ?? null,
        destinationName: a.ruleSnapshot?.destinationName ?? null,
        purpose: a.ruleSnapshot?.purpose ?? null,
        serviceTier: a.ruleSnapshot?.serviceTier ?? null,
        /* ── CHANNEL + ATTRIBUTION ─────────────────────────────────
         * Additive fields on an existing payload. `source` falls back to
         * "B2B" for a pre-channel-tag row so the column never renders a
         * blank for a case that IS B2B — the same "absent is not D2C"
         * rule the filter above applies.
         *
         * The stored ENUM is sent, never a display label. "Plumbox" and
         * "Helloviza.ai" are rendered by the console; a rename must
         * never travel back into the database. */
        source: a.source ?? "B2B",
        // Present on D2C rows, empty strings elsewhere. utm.source is the
        // column; the rest are for the detail view.
        utm: {
          source: a.utm?.source ?? "",
          medium: a.utm?.medium ?? "",
          campaign: a.utm?.campaign ?? "",
          content: a.utm?.content ?? "",
          term: a.utm?.term ?? "",
        },
        // The D2C funnel triple — null on B2B rows, which is what lets the
        // console show these columns on the D2C tab only.
        d2cStatus: a.d2cStatus ?? null,
        d2cStage: a.d2cStage ?? null,
        d2cPaymentStatus: a.d2cPaymentStatus ?? null,
        /* THE CHECKOUT-REACHED FACT. Same two ids the detail carries, and
         * on the row for the same reason: PENDING alone cannot tell an
         * agent scanning the queue whether this person got as far as the
         * payment screen. An order id means they did. See
         * mapAdminApplicationSummary above for the full argument and for
         * why neither id is a secret. */
        razorpayOrderId: a.razorpayOrderId ?? null,
        razorpayPaymentId: a.razorpayPaymentId ?? null,
        // Resolved against THIS application's own applicantProfile — see
        // computeAdminCompletenessCounts. Matches what the customer sees
        // for the same application (task brief §3).
        completeness: computeAdminCompletenessCounts(a, documentsByApplicationId.get(String(a._id)) || []),
        workspace: { id: String(a.workspaceId), name: workspace?.companyName ?? null },
        request: r
          ? {
              id: String(r._id),
              referenceNumber: r.referenceNumber,
              destinationIso2: r.destinationIso2,
              purpose: r.purpose,
              travelDateFrom: r.travelDateFrom ?? null,
              travelDateTo: r.travelDateTo ?? null,
            }
          : null,
        traveller: applicant,
        assignedConcierge: assigneeSummary(a.assignedConciergeUserId),
        assignedScreeningOfficer: assigneeSummary(a.assignedScreeningOfficerId),
      };
    });

    res.json({
      ok: true,
      applications: shaped,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (err: any) {
    console.error("[admin visa queue GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load the visa queue" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /applications/:id — full cross-workspace detail. MAY return the
 * unmasked passport number (task brief: the deliberately reserved case
 * from the customer routes' maskTailId masking) — logged every access,
 * below, precisely because of that.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/applications/:id", requirePermission("visaApplication", "READ"), async (req: any, res: any) => {
  try {
    const id = req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ error: "Visa application not found" });
    }

    const application = await VisaApplication.findById(id).lean();
    if (!application) return res.status(404).json({ error: "Visa application not found" });

    // THE GATE, by-id half. A pending_approval application is held at the
    // customer's own approval gate and Plumtrips has not been given it — so
    // it 404s here exactly as if it did not exist, rather than exposing the
    // unmasked passport detail this route is otherwise allowed to return.
    //
    // No list can hand an agent this id (every ops-side read excludes the
    // status), so this is defence in depth — but the alternative is a gate
    // that holds only for as long as nobody guesses or retains an id.
    //
    // Checked against "pending_approval" ALONE, not the whole
    // VISA_OPS_HIDDEN_STATUSES set: a DRAFT application has always been
    // fetchable by id here (only the LIST excludes it), that is existing
    // behaviour this change has no business altering, and a draft is merely
    // uninteresting to ops rather than withheld from them.
    if ((application as any).status === "pending_approval") {
      return res.status(404).json({ error: "Visa application not found" });
    }

    const [visaRequest, traveller, workspace, documents] = await Promise.all([
      VisaRequest.findById((application as any).requestId).lean(),
      TravellerProfile.findById((application as any).travellerProfileId).lean(),
      CustomerWorkspace.findById((application as any).workspaceId).select("companyName customerId").lean(),
      VisaDocument.find({ applicationId: (application as any)._id, deletedAt: null })
        .sort({ docCode: 1, version: -1 })
        .lean(),
    ]);

    /* ── the D2C applicant ───────────────────────────────────────────
     * Runs ONLY for source:"D2C". A B2B case evaluates one false `if` and
     * is otherwise served by the four reads above exactly as before —
     * these two queries are never issued for it.
     *
     * find/findOne, NEVER an aggregate or a $lookup — ConsumerProfile is
     * the encrypted collection and only the query middleware decrypts.
     * See the shapeD2CApplicant block at the top of this file.
     *
     * findOne({ consumerId }), not findById: consumerId is this
     * collection's own unique key (one profile per consumer), and we hold
     * the consumer's id, not the profile's. `consumerId` stays in the
     * projection because it is the DECRYPTION SUBJECT — a projection that
     * drops it while keeping an encrypted path makes the plugin throw
     * rather than hand back ciphertext.
     *
     * A consumer who applied before filling in their profile resolves to
     * name + email with null document fields, which is a true statement
     * about the case and the cue for an agent to go and ask. */
    const [consumer, consumerProfile] = isD2CApplication(application)
      ? await Promise.all([
          Consumer.findById((application as any).consumerId).select("name email").lean(),
          ConsumerProfile.findOne({ consumerId: (application as any).consumerId })
            .select("consumerId personal passports")
            .lean(),
        ])
      : [null, null];
    const d2cApplicant = isD2CApplication(application)
      ? shapeD2CApplicant(application, consumer, consumerProfile)
      : null;

    // Case assignment lives on the APPLICATION itself now (Phase 9a — see
    // models/VisaApplication.ts), not the parent request.
    const assigneeIds = [
      (application as any).assignedConciergeUserId,
      (application as any).assignedScreeningOfficerId,
    ].filter(Boolean);
    const assigneeUsers = assigneeIds.length
      ? await User.find({ _id: { $in: assigneeIds } }).select("name email").lean()
      : [];
    const assigneeById = new Map(assigneeUsers.map((u: any) => [String(u._id), u]));

    function assigneeSummary(userId: any): { id: string; name: string | null; email: string | null } | null {
      if (!userId) return null;
      const u = assigneeById.get(String(userId));
      return { id: String(userId), name: u?.name ?? null, email: u?.email ?? null };
    }

    const assignedConcierge = assigneeSummary((application as any).assignedConciergeUserId);
    const assignedScreeningOfficer = assigneeSummary((application as any).assignedScreeningOfficerId);

    // The applicant's full passport number + DOB (2026-12-24, travel-
    // clearance audit H4): staff holding travellerIdentityPII get them here,
    // logged durably first (IdentityAccessLog); everyone else with
    // visaApplication:READ gets the masks and opens the values through the
    // audited POST /applications/:id/identity-reveal. No log row, no values.
    const applicantFull: any = d2cApplicant ?? shapeB2BApplicant(traveller);
    const identityOnFile = !!(applicantFull?.passportNo || applicantFull?.dob);
    let identityReleased = false;
    if (applicantFull && identityOnFile) {
      const viewer = await resolveIdentityViewer(req, { member: null });
      if (viewer.staffIdentityPii) {
        identityReleased = await recordIdentityAccess(viewer, [
          {
            basis: viewer.isSuperAdmin ? "SUPERADMIN" : "STAFF_IDENTITY_PII",
            subjectType: d2cApplicant ? "CONSUMER_PROFILE" : "TRAVELLER_PROFILE",
            subjectId: String(applicantFull.id),
            workspaceId: (application as any).workspaceId,
            surface: "GET /api/admin/visa/applications/:id",
            fields: [applicantFull.passportNo ? "passportNo" : "", applicantFull.dob ? "dob" : ""].filter(Boolean),
            contextId: String((application as any)._id),
          },
        ]);
      }
    }
    const applicant =
      applicantFull && identityOnFile && !identityReleased ? withholdTravellerIdentity(applicantFull) : applicantFull;

    res.json({
      ok: true,
      application: mapAdminApplicationSummary(application),
      // Task brief §3 — computed from the SAME resolved checklist +
      // completeness rule the customer side uses, over this route's own
      // already-fetched `documents` — never a second implementation that
      // could show a different number than what the customer sees for the
      // same application.
      completeness: computeAdminCompletenessCounts(application, documents as any[]),
      // The same key, the same nine fields, either channel — the D2C
      // branch is null for every B2B case, so what follows it is the
      // untouched original expression.
      traveller: applicant,
      // true = traveller.passportNo / dob are masks; "Show" opens them through
      // the audited POST /applications/:id/identity-reveal.
      identityWithheld: !!applicant && identityOnFile && !identityReleased,
      request: visaRequest || null,
      assignedConcierge,
      assignedScreeningOfficer,
      workspace: workspace
        ? { id: String((workspace as any)._id), name: (workspace as any).companyName, customerId: (workspace as any).customerId }
        : null,
      documents: documents.map((d: any) => mapAdminDocumentSummary(d, identityReleased)),
    });
  } catch (err: any) {
    console.error("[admin visa application detail GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load visa application" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /applications/:id/identity-reveal — the applicant's full passport
 * number and date of birth, for an agent who does not hold
 * travellerIdentityPII (GET /applications/:id then returns them masked).
 *
 * The visa-ops twin of the approvals router's passport-reveal: the same
 * pending_approval gate as the detail read, a durable IdentityAccessLog row
 * (who, whose, which case, when; never the values) written BEFORE anything
 * is returned, and a 500 with no values when that write fails.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/applications/:id/identity-reveal", requirePermission("visaApplication", "READ"), async (req: any, res: any) => {
  try {
    const id = req.params.id;
    if (!mongoose.isValidObjectId(id)) return res.status(404).json({ error: "Visa application not found" });
    const application: any = await VisaApplication.findById(id).lean();
    if (!application || application.status === "pending_approval") {
      return res.status(404).json({ error: "Visa application not found" });
    }

    let applicant: any = null;
    if (isD2CApplication(application)) {
      const [consumer, consumerProfile] = await Promise.all([
        Consumer.findById(application.consumerId).select("name email").lean(),
        ConsumerProfile.findOne({ consumerId: application.consumerId }).select("consumerId personal passports").lean(),
      ]);
      applicant = shapeD2CApplicant(application, consumer, consumerProfile);
    } else if (application.travellerProfileId) {
      applicant = shapeB2BApplicant(await TravellerProfile.findById(application.travellerProfileId).lean());
    }
    if (!applicant || (!applicant.passportNo && !applicant.dob)) {
      return res.status(404).json({ error: "No passport number or date of birth on this applicant" });
    }

    const viewer = await resolveIdentityViewer(req, { member: null });
    const recorded = await recordIdentityAccess(viewer, [
      {
        basis: "AUDITED_REVEAL",
        subjectType: isD2CApplication(application) ? "CONSUMER_PROFILE" : "TRAVELLER_PROFILE",
        subjectId: String(applicant.id),
        workspaceId: application.workspaceId,
        surface: "POST /api/admin/visa/applications/:id/identity-reveal",
        fields: [applicant.passportNo ? "passportNo" : "", applicant.dob ? "dob" : ""].filter(Boolean),
        contextId: String(application._id),
      },
    ]);
    if (!recorded) return res.status(500).json({ error: "Could not record the reveal" });

    res.set("Cache-Control", "no-store");
    res.json({ ok: true, passportNo: applicant.passportNo ?? null, dob: applicant.dob ?? null });
  } catch (err: any) {
    adminVisaLogger.error("visa identity reveal failed", { applicationId: req.params.id, error: err?.message });
    res.status(500).json({ error: "Could not reveal" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /applications/:id/status — the state machine.
 *
 *   submitted -> docs_under_review -> cost_confirmed -> lodged
 *              -> decision_received -> closed
 *
 * lodged -> decision_received is deliberately NOT a legal move here — that
 * transition only ever happens through PATCH /applications/:id/outcome,
 * together with recording the actual outcome. draft -> submitted is also
 * not reachable here — that's the customer's own POST
 * /requests/:id/submit (routes/visa.ts).
 *
 * action_required is a side-branch, not a step in the chain above: settable
 * from any pre-decision state (submitted/docs_under_review/cost_confirmed/
 * lodged), or re-affirmable (with a fresh reason) while already
 * action_required. Clearing it back accepts any of those same four
 * resuming states — the caller (the concierge) decides which one it
 * actually resumes into; nothing here tries to remember "the" one state it
 * was raised from.
 * ───────────────────────────────────────────────────────────────────── */
// The real, resumable stages an interrupt can displace and restore into.
// Neither interrupt status is a member — an interrupt cannot be the thing
// another interrupt resumes to.
const PRE_DECISION_STATUSES: VisaApplicationStatus[] = ["submitted", "docs_under_review", "cost_confirmed", "lodged"];

// action_required is settable from any real pre-decision stage, re-affirmable
// while already action_required, and (2026-08-12) reachable from
// discrepancy_flagged — that last one is the escalation "we investigated,
// now we need the customer", which is exactly the handover the two states
// exist to distinguish.
const ACTION_REQUIRED_ELIGIBLE = new Set<string>([
  ...PRE_DECISION_STATUSES,
  "action_required",
  "discrepancy_flagged",
]);

// discrepancy_flagged is settable from the same real stages, re-affirmable
// with a fresh finding, and reachable from action_required — the customer
// answered and ops is investigating internally again. It is NOT reachable
// from a decided/closed case: there is nothing left to hold.
const DISCREPANCY_ELIGIBLE = new Set<string>([
  ...PRE_DECISION_STATUSES,
  "discrepancy_flagged",
  "action_required",
]);

const STATUS_FORWARD_TRANSITIONS: Record<string, VisaApplicationStatus[]> = {
  draft: [],
  // THE GATE, mutation half. Empty like draft: ops may not move a case out
  // of the customer's own approval gate — only the customer's approver can,
  // via POST /api/visa/requests/:id/approve. Listed EXPLICITLY rather than
  // left to fall off the end of this table, so the lookup below yields a
  // clean "cannot transition" 400 instead of reading undefined.
  pending_approval: [],
  submitted: ["docs_under_review"],
  docs_under_review: ["cost_confirmed"],
  cost_confirmed: ["lodged"],
  lodged: [],
  decision_received: ["closed"],
  closed: [],
  action_required: [], // handled as its own branch below, never via this table
  discrepancy_flagged: [], // likewise — a side-branch, not a chain step
};

router.patch("/applications/:id/status", requirePermission("visaApplication", "WRITE"), async (req: any, res: any) => {
  try {
    const id = req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ error: "Visa application not found" });
    }

    const target = String(req.body?.status || "").trim();
    if (!VISA_APPLICATION_STATUSES.includes(target as VisaApplicationStatus)) {
      return res.status(400).json({ error: `status must be one of ${VISA_APPLICATION_STATUSES.join(", ")}` });
    }

    const application = await VisaApplication.findById(id);
    if (!application) return res.status(404).json({ error: "Visa application not found" });

    if (isTravellerErased(application)) {
      return res.status(409).json({ error: VISA_APPLICATION_ERASED_MESSAGE });
    }

    const current = application.status;

    // Phase 9e — the work-start billing side effect, populated only on the
    // submitted -> docs_under_review transition below. Surfaced in the
    // response (same transparency posture as the outcome route's own
    // `billing` field) but never allowed to fail the status change itself.
    let workStartBilling: VisaBillingSyncResult | { error: string } | undefined;

    if (target === "action_required") {
      if (!ACTION_REQUIRED_ELIGIBLE.has(current)) {
        return res.status(400).json({ error: `Cannot set action_required from '${current}'`, current, target });
      }
      const reason = String(req.body?.reason || "").trim();
      if (!reason) {
        return res.status(400).json({ error: "reason is required to set action_required" });
      }
      await setActionRequired(id, reason, actorId(req));
      // reason IS logged — it's the concierge's own message, not extracted
      // applicant data (VisaActivityLog.ts's no-PII rule explicitly allows it).
      await logVisaActivity({
        applicationId: id,
        requestId: application.requestId,
        workspaceId: application.workspaceId,
        eventType: "ACTION_REQUIRED_SET",
        actorUserId: actorId(req),
        actorType: "STAFF",
        detail: { reason, interruptedStatus: current },
      });
    } else if (target === "discrepancy_flagged") {
      // The INTERNAL hold. Same shape as the action_required branch above —
      // a reason is mandatory, the paired helper owns the field group, and
      // the transition is activity-logged — but it publishes nothing to the
      // customer. Flagging a discrepancy is ops recording what IT found;
      // telling the customer is a separate, deliberate act (moving on to
      // action_required, which carries its own published message).
      if (!DISCREPANCY_ELIGIBLE.has(current)) {
        return res.status(400).json({ error: `Cannot set discrepancy_flagged from '${current}'`, current, target });
      }
      const reason = String(req.body?.reason || "").trim();
      if (!reason) {
        return res.status(400).json({ error: "reason is required to set discrepancy_flagged" });
      }
      // SCREENING ACT — the discrepancy IS the screening finding. Dormant by
      // default (config/visaScreening.ts): at tier "off" this returns null
      // without touching anything, so today's behaviour is byte-for-byte
      // unchanged.
      const screeningRefusal = await checkScreeningAuthority({
        act: "DISCREPANCY_SET",
        userId: actorId(req),
        roles: req.user?.roles,
        application,
      });
      if (screeningRefusal) {
        return res.status(screeningRefusal.status).json({ error: screeningRefusal.error, reason: screeningRefusal.reason });
      }
      await setDiscrepancyFlagged(id, reason, actorId(req));
      // The reason IS logged — an internal ops finding, the same class of
      // content VisaActivityLog's no-PII rule already allows for
      // action_required reasons.
      await logVisaActivity({
        applicationId: id,
        requestId: application.requestId,
        workspaceId: application.workspaceId,
        eventType: "DISCREPANCY_FLAGGED",
        actorUserId: actorId(req),
        actorType: "STAFF",
        detail: { reason, interruptedStatus: current },
      });
    } else if (current === "discrepancy_flagged") {
      // Resolving the internal hold. As with clearing action_required, the
      // caller confirms it is resuming into a legal stage, but the value
      // WRITTEN comes from the captured statusBeforeActionRequired, not
      // from the caller — a stale guess can never overwrite the record of
      // where the application really was.
      if (!PRE_DECISION_STATUSES.includes(target as VisaApplicationStatus)) {
        return res.status(400).json({ error: `Cannot clear discrepancy_flagged into '${target}'`, current, target });
      }
      // SCREENING ACT — only the screener declares their own finding
      // resolved. A concierge can still hand the finding to the customer
      // (escalating to action_required, which is shared); they just cannot
      // say it is fixed. Dormant by default.
      const clearRefusal = await checkScreeningAuthority({
        act: "DISCREPANCY_CLEAR",
        userId: actorId(req),
        roles: req.user?.roles,
        application,
      });
      if (clearRefusal) {
        return res.status(clearRefusal.status).json({ error: clearRefusal.error, reason: clearRefusal.reason });
      }
      const resumed = await clearDiscrepancyFlagged(id);
      await logVisaActivity({
        applicationId: id,
        requestId: application.requestId,
        workspaceId: application.workspaceId,
        eventType: "DISCREPANCY_CLEARED",
        actorUserId: actorId(req),
        actorType: "STAFF",
        detail: { resumedStatus: resumed?.status ?? null },
      });
    } else if (current === "action_required") {
      // target is validated (must be a legal pre-decision status — i.e. the
      // caller is confirming "yes, clear it") but is no longer what gets
      // WRITTEN: clearActionRequired() restores the real interrupted status
      // from statusBeforeActionRequired, captured when this application was
      // originally flagged (models/VisaApplication.ts) — that's the whole
      // point of capturing it. A stale/wrong guess from the caller can
      // never overwrite it; there is no separate write here anymore.
      if (!PRE_DECISION_STATUSES.includes(target as VisaApplicationStatus)) {
        return res.status(400).json({ error: `Cannot clear action_required into '${target}'`, current, target });
      }
      const resumed = await clearActionRequired(id);
      await logVisaActivity({
        applicationId: id,
        requestId: application.requestId,
        workspaceId: application.workspaceId,
        eventType: "ACTION_REQUIRED_CLEARED",
        actorUserId: actorId(req),
        actorType: "STAFF",
        detail: { resumedStatus: resumed?.status ?? null },
      });
    } else {
      const allowed = STATUS_FORWARD_TRANSITIONS[current] || [];
      if (!allowed.includes(target as VisaApplicationStatus)) {
        return res.status(400).json({
          error: `Illegal transition from '${current}' to '${target}'`,
          current,
          target,
          allowed,
        });
      }
      // Filter on the status we READ, not just _id — a concurrent change
      // between the read above and this write loses the race cleanly
      // (409), rather than silently clobbering whatever the other caller
      // just set.
      //
      // lodgedAt is stamped ONLY on this specific cost_confirmed -> lodged
      // transition — the state machine above guarantees that's the only way
      // to reach "lodged" from here (the action_required side-branch above
      // resumes back into an EXISTING lodging, never through this table, so
      // it can never re-stamp it).
      const update: Record<string, unknown> = { status: target };
      if (target === "lodged") update.lodgedAt = new Date();
      const updated = await VisaApplication.findOneAndUpdate(
        { _id: id, status: current },
        { $set: update },
        { new: true },
      );
      if (!updated) {
        return res.status(409).json({ error: "This application's status changed concurrently — please retry." });
      }
      await logVisaActivity({
        applicationId: id,
        requestId: application.requestId,
        workspaceId: application.workspaceId,
        eventType: "STATUS_CHANGED",
        actorUserId: actorId(req),
        actorType: "STAFF",
        detail: { from: current, to: target },
      });

      // Work-start billing (Phase 9e) — a concierge picking up the case is
      // the trigger; the ManualBooking must exist from THIS moment, not
      // wait for the outcome. Best-effort, same posture as the outcome
      // route's own billing call below: a failure here must never fail
      // the status transition that already succeeded.
      if (target === "docs_under_review") {
        try {
          workStartBilling = await createVisaWorkStartBooking(updated, actorId(req));
          if (workStartBilling.action === "skipped_billing_customer_unresolved") {
            await VisaApplication.updateOne(
              { _id: id },
              {
                $set: {
                  billingSyncSkippedAt: new Date(),
                  billingSyncSkipReason: workStartBilling.skipReason,
                  billingSyncSkipDetail: workStartBilling.skipDetail,
                },
              },
            );
          }
        } catch (billingErr: any) {
          adminVisaLogger.error("visa work-start billing sync failed", {
            applicationId: id,
            error: billingErr?.message,
          });
          workStartBilling = { error: billingErr?.message || "Work-start billing sync failed" };
        }
      }
    }

    // status is DERIVED on VisaRequest — never assigned directly. Same rule
    // every route in routes/visa.ts already follows.
    await recomputeRequestStatus(application.requestId);

    const fresh = await VisaApplication.findById(id).lean();
    res.json({
      ok: true,
      application: mapAdminApplicationSummary(fresh),
      ...(workStartBilling ? { billing: workStartBilling } : {}),
    });
  } catch (err: any) {
    console.error("[admin visa application status PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update application status" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /applications/:id/service-partner — which VFS/BLS centre or
 * embassy actually handled the case (task brief, 2026-08-01). Free text,
 * on the same detail panel as status but NOT part of its state machine —
 * settable any time, in either direction, independent of status. Body:
 * { servicePartnerName: string | null }; an empty/whitespace-only string
 * clears it, same as explicit null.
 * ───────────────────────────────────────────────────────────────────── */
router.patch(
  "/applications/:id/service-partner",
  requirePermission("visaApplication", "WRITE"),
  async (req: any, res: any) => {
    try {
      const id = req.params.id;
      if (!mongoose.isValidObjectId(id)) {
        return res.status(404).json({ error: "Visa application not found" });
      }

      const application = await VisaApplication.findById(id);
      if (!application) return res.status(404).json({ error: "Visa application not found" });

      if (isTravellerErased(application)) {
        return res.status(409).json({ error: VISA_APPLICATION_ERASED_MESSAGE });
      }

      const raw = req.body?.servicePartnerName;
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      const next = trimmed || null;
      const previous = (application as any).servicePartnerName ?? null;

      if (previous === next) {
        // No-op — nothing changed, so nothing to timestamp or log.
        return res.json({ ok: true, application: mapAdminApplicationSummary(application.toObject()) });
      }

      (application as any).servicePartnerName = next;
      (application as any).servicePartnerSetAt = new Date();
      (application as any).servicePartnerSetByUserId = actorId(req);
      await application.save();

      // Not PII — a centre/embassy name, not applicant data (same posture
      // as an action_required reason: the file header's "no PII" rule is
      // about the traveller, not the operational fact of who handled the
      // case), so it's fine in `detail` unlike MANUAL_BOOKING_SKIPPED's
      // reason-code-only convention.
      await logVisaActivity({
        applicationId: id,
        requestId: application.requestId,
        workspaceId: application.workspaceId,
        eventType: "SERVICE_PARTNER_SET",
        actorUserId: actorId(req),
        actorType: "STAFF",
        detail: { from: previous, to: next },
      });

      res.json({ ok: true, application: mapAdminApplicationSummary(application.toObject()) });
    } catch (err: any) {
      console.error("[admin visa application service-partner PATCH]", err?.message);
      res.status(500).json({ error: err?.message || "Failed to update service partner" });
    }
  },
);

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /documents/:id/review — accept or reject one document.
 * Never deletes on rejection — the applicant needs to see what was
 * rejected and why (task brief).
 * ───────────────────────────────────────────────────────────────────── */
router.patch("/documents/:id/review", requirePermission("visaApplication", "WRITE"), async (req: any, res: any) => {
  try {
    const id = req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ error: "Document not found" });
    }

    const reviewStatus = String(req.body?.reviewStatus || "").trim().toUpperCase();
    if (reviewStatus !== "VERIFIED" && reviewStatus !== "REJECTED") {
      return res.status(400).json({ error: "reviewStatus must be VERIFIED or REJECTED" });
    }

    let rejectionReason = "";
    if (reviewStatus === "REJECTED") {
      rejectionReason = String(req.body?.rejectionReason || "").trim();
      if (!rejectionReason) {
        return res.status(400).json({ error: "rejectionReason is required to reject a document" });
      }
    }

    // Resolved BEFORE the write below (moved out of the post-write,
    // best-effort lookup this used to only need for the activity log) so
    // the erasure guard can run before anything is written, not after.
    const existingDoc = await VisaDocument.findOne({ _id: id, deletedAt: null }).lean();
    if (!existingDoc) return res.status(404).json({ error: "Document not found" });

    const owningApplication = await VisaApplication.findById((existingDoc as any).applicationId).lean();
    if (isTravellerErased(owningApplication)) {
      return res.status(409).json({ error: VISA_APPLICATION_ERASED_MESSAGE });
    }

    // SCREENING ACT — accepting or rejecting a document against the
    // checklist is the screening act the audit named. Dormant by default;
    // owningApplication is already loaded above for the erasure guard, so
    // the per-case half costs no extra read.
    const reviewRefusal = await checkScreeningAuthority({
      act: "DOCUMENT_REVIEW",
      userId: actorId(req),
      roles: req.user?.roles,
      application: owningApplication as any,
    });
    if (reviewRefusal) {
      return res.status(reviewRefusal.status).json({ error: reviewRefusal.error, reason: reviewRefusal.reason });
    }

    const update: any = {
      $set: { reviewStatus, reviewedBy: actorId(req), reviewedAt: new Date() },
    };
    if (reviewStatus === "REJECTED") {
      update.$set.rejectionReason = rejectionReason;
    } else {
      // Re-verifying (possibly after a prior rejection) — the old reason
      // no longer describes anything current.
      update.$unset = { rejectionReason: "" };
    }

    const doc = await VisaDocument.findOneAndUpdate({ _id: id, deletedAt: null }, update, { new: true });
    if (!doc) return res.status(404).json({ error: "Document not found" });

    // Activity logging wrapped so a failure here can never fail the review
    // that already succeeded above.
    try {
      if (owningApplication) {
        await logVisaActivity({
          applicationId: doc.applicationId,
          requestId: (owningApplication as any).requestId,
          workspaceId: doc.workspaceId,
          eventType: reviewStatus === "VERIFIED" ? "DOCUMENT_ACCEPTED" : "DOCUMENT_REJECTED",
          actorUserId: actorId(req),
          actorType: "STAFF",
          detail:
            reviewStatus === "REJECTED"
              ? { documentId: String(doc._id), docCode: doc.docCode, reason: rejectionReason }
              : { documentId: String(doc._id), docCode: doc.docCode },
        });
      }
    } catch (logErr: any) {
      adminVisaLogger.error("failed to resolve requestId for visa activity log", {
        documentId: String(doc._id),
        error: logErr?.message,
      });
    }

    /* ── A REJECTION FLAGS THE CASE, WITHOUT A SECOND OPS ACTION ──────
     *
     * Rejecting a document used to write only the document. Putting the
     * application into action_required — the status the customer's own
     * surface renders, and the only one that says "we need something from
     * you" — was a SEPARATE call to PATCH /applications/:id/status that an
     * agent had to remember. When they didn't, the case sat in
     * docs_under_review with a refused document inside it and the
     * applicant had no reason to look.
     *
     * So the rejection now derives it. Same helper the manual route uses
     * (setActionRequired owns statusBeforeActionRequired, including the
     * re-affirm and escalation cases), same activity event, so an
     * automatic flag is indistinguishable downstream from a hand-set one.
     *
     * GUARDED, not unconditional: only from a status where action_required
     * is a legal destination. Rejecting a document on a closed or decided
     * case records the rejection and leaves the case alone — there is
     * nothing left for the applicant to act on.
     *
     * BEST-EFFORT, like the logging above: the review itself has already
     * been written and must not be failed by a follow-on. */
    let actionRequired = false;
    if (reviewStatus === "REJECTED" && owningApplication) {
      const current = String((owningApplication as any).status ?? "");
      if (ACTION_REQUIRED_ELIGIBLE.has(current)) {
        try {
          const label = doc.docCode ? `${doc.docCode}: ` : "";
          await setActionRequired(
            String((owningApplication as any)._id),
            `${label}${rejectionReason}`,
            actorId(req),
          );
          actionRequired = true;
          await logVisaActivity({
            applicationId: (owningApplication as any)._id,
            requestId: (owningApplication as any).requestId,
            workspaceId: doc.workspaceId,
            eventType: "ACTION_REQUIRED_SET",
            actorUserId: actorId(req),
            actorType: "STAFF",
            // The reason is the concierge's own message, not extracted
            // applicant data — the same allowance the manual route documents.
            detail: { reason: rejectionReason, interruptedStatus: current, documentId: String(doc._id) },
          });
        } catch (arErr: any) {
          adminVisaLogger.error("document rejected but action_required could not be set", {
            documentId: String(doc._id),
            error: arErr?.message,
          });
        }
      }
    }

    res.json({ ok: true, document: mapAdminDocumentSummary(doc), actionRequired });
  } catch (err: any) {
    console.error("[admin visa document review PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to review document" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /documents/:id/url — short-TTL presigned GET for the concierge
 * console's document viewer. Mirrors routes/visa.ts's own
 * GET /documents/:documentId/url (same presignGetObject call, same
 * ownership-verified-at-signing-time posture — never trust the queue/detail
 * response having already "shown" this document as proof of the right to
 * sign it now).
 *
 * THE PARENT CHECK (2026-08-11). The customer-side route scopes its lookup
 * by {_id, workspaceId} — identity picks the workspace, so the document is
 * authorised against its owner. This router is cross-workspace by design
 * (file header), so there is no caller workspace to re-verify against and
 * that half genuinely does not apply. What DOES apply is the same
 * ops-visibility check the rest of this file makes: a document is only
 * signable if the application it hangs off is one ops may hold at all.
 *
 * Until now this route never loaded the parent, so a bare document id —
 * with nothing but a READ grant — minted a presigned URL to the underlying
 * S3 object, passport scans included, no matter what state the application
 * was in. That made it the weakest read on the surface: GET
 * /applications/:id refuses a pending_approval case outright, and PATCH
 * /documents/:id/review already resolves the owning application before
 * acting, but the one route that hands out the IMAGE checked neither.
 *
 * So the parent is resolved first (same VisaApplication.findById on
 * doc.applicationId that /documents/:id/review uses — not a new, looser
 * check) and refused on the same terms as GET /applications/:id: a
 * pending_approval application is held at the customer's own approval gate
 * and 404s exactly as if it did not exist. An orphaned document — one whose
 * application is gone — refuses too: nothing can authorise it, and
 * "unauthorisable" must never fall through to "sign it".
 *
 * The refusal is 404 "Document not found", not 403: a 403 would confirm the
 * document exists and that its parent is being withheld, which is the fact
 * the gate is keeping. Same posture as the detail route's own 404.
 *
 * Deliberately NOT extended to an erasure refusal. Reads stay open on an
 * erased traveller by design across this file — GET /applications/:id has
 * no erasure guard and the queue takes ?includeErased — because the
 * skeleton has to stay visible for audit; it is the WRITES that 409. Adding
 * one here would change legitimate ops behaviour, which this fix does not.
 * ───────────────────────────────────────────────────────────────────── */
/**
 * The document a download route is allowed to serve, or null.
 *
 * Shared by /url and /bytes so the two can never disagree about who may
 * see what — the parent-application gate below is the same one the detail
 * route applies, and duplicating it in two handlers is exactly how the
 * second one ends up missing a clause.
 */
async function loadDownloadableDocument(id: string): Promise<any | null> {
  if (!mongoose.isValidObjectId(id)) return null;

  const doc = await VisaDocument.findOne({ _id: id, deletedAt: null }).lean();
  if (!doc) return null;

  // THE PARENT CHECK. Resolved BEFORE any URL is minted or any byte is
  // read, so a refusal never reaches the point of serving something.
  const owningApplication = await VisaApplication.findById((doc as any).applicationId).lean();
  if (!owningApplication || (owningApplication as any).status === "pending_approval") return null;

  return doc as any;
}

/**
 * `"s3"` for every row that does not say otherwise.
 *
 * THE `?? "s3"` IS THE B2B GUARANTEE. Every row written before the driver
 * field existed has no value for it, and every one of those is an S3
 * object — absent MUST take the presign path. The schema default already
 * makes a hydrated row read "s3"; naming it here keeps the invariant
 * visible at both call sites rather than inferred from a default two files
 * away, and a `.lean()` read of a pre-existing raw document still gets it.
 */
function documentDriver(doc: any): string {
  return doc?.driver ?? "s3";
}

/* ─────────────────────────────────────────────────────────────────────
 * GET /documents/:id/url — ONE CONTRACT: always JSON, never bytes.
 *
 * ── WHY THIS IS WORTH SAYING OUT LOUD ────────────────────────────────
 * This route briefly returned EITHER `{ok,url}` (s3) or a raw PDF stream
 * (local-disk) depending on the row. Every caller in the codebase reads it
 * the first way — apps/frontend/src/pages/admin/VisaConciergeConsole.tsx's
 * viewDocument does `const data = await api.get(...); if (data?.url)
 * window.open(data.url)` — so a local-disk document handed the viewer a
 * PDF body, `data.url` came back undefined, and the View button silently
 * did nothing at all. Not an error, not a broken tab: nothing. One
 * endpoint answering with two content types is what did that, so it does
 * not do it any more.
 *
 * Both drivers now answer with a URL. The difference is only what kind:
 *   s3          -> a presigned S3 URL, exactly as before this split
 *   local-disk  -> a same-origin path to /documents/:id/bytes below
 *
 * The caller does not have to know which, which is the entire point.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/documents/:id/url", requirePermission("visaApplication", "READ"), async (req: any, res: any) => {
  try {
    const doc = await loadDownloadableDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: "Document not found" });

    if (documentDriver(doc) === "local-disk") {
      /* Built from req.baseUrl, not a hardcoded "/api/admin/visa" — the
       * mount point lives in server.ts and a literal here would be a
       * second copy of it, wrong the day the router moves. Same-origin
       * and relative on purpose: the browser sends the httpOnly
       * hrms_accessToken cookie (path "/api", refreshed by /auth/refresh)
       * with a plain window.open, which is what lets the existing viewer
       * open it with no change at all. */
      const url = `${req.baseUrl}/documents/${String(doc._id)}/bytes`;

      adminVisaLogger.info("admin visa document local-disk URL issued", {
        documentId: String(doc._id),
        applicationId: String(doc.applicationId),
        userId: actorId(req) ? String(actorId(req)) : null,
        requestedAt: new Date().toISOString(),
      });

      // expiresIn is null rather than a number: nothing expires here. The
      // bytes route re-checks permission and the parent application on
      // every hit, so the path is not a bearer capability the way a
      // presigned URL is — it grants nothing to whoever holds it.
      return res.json({ ok: true, url, expiresIn: null });
    }

    const url = await presignGetObject({
      // The row's own bucket when it names one, env.S3_BUCKET otherwise —
      // which is every row today, and is exactly what this line did
      // before `bucket` existed as a field.
      bucket: (doc as any).bucket || env.S3_BUCKET,
      key: (doc as any).s3Key,
      filename: (doc as any).originalFilename,
      expiresInSeconds: env.PRESIGN_TTL,
      view: true,
      contentType: (doc as any).mimeType,
    });

    adminVisaLogger.info("admin visa document presigned URL issued", {
      documentId: String((doc as any)._id),
      applicationId: String((doc as any).applicationId),
      userId: actorId(req) ? String(actorId(req)) : null,
      requestedAt: new Date().toISOString(),
    });

    res.json({ ok: true, url, expiresIn: env.PRESIGN_TTL });
  } catch (err: any) {
    console.error("[admin visa document url GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to generate document URL" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /documents/:id/bytes — the ONLY streaming route on this router.
 *
 * A driver:"local-disk" row's bytes are on this machine's disk, and there
 * is nothing in an object store to sign a URL for: `s3Key` holds a PATH
 * rather than a key (the naming mismatch is documented on the field in
 * models/VisaDocument.ts — renaming it is a cross-model change,
 * deliberately out of scope). Presigning one would mint a URL for a key
 * that was never uploaded and fail at the click with an S3 404 that says
 * nothing about the real cause.
 *
 * Mirrors services/consumerDocumentStorage.ts's openConsumerDocument: same
 * .devdata/uploads root, same "stat first so a missing file throws ENOENT
 * rather than yielding an empty stream", same private/no-store headers the
 * consumer bytes route already sets.
 *
 * ── LOCAL-DISK ONLY, AND THAT IS A GUARD, NOT A LIMITATION ───────────
 * An s3 row hitting this route 404s. Serving it here would mean the API
 * proxying object-store bytes through itself on a path that exists for a
 * dev-disk fallback — a second, unaudited way to read production
 * documents that bypasses the presigned URL's expiry entirely. S3 rows go
 * through /url and only through /url.
 *
 * Same permission key and the SAME parent-application gate as /url (both
 * call loadDownloadableDocument), so this cannot serve a case /url would
 * have refused.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/documents/:id/bytes", requirePermission("visaApplication", "READ"), async (req: any, res: any) => {
  try {
    const doc = await loadDownloadableDocument(req.params.id);
    if (!doc) return res.status(404).json({ error: "Document not found" });

    if (documentDriver(doc) !== "local-disk") {
      return res.status(404).json({ error: "Document not found" });
    }

    /* The root is DERIVED FROM the consumer locker's own, never
     * recomputed. consumerDocumentStorage.ts resolves it from
     * import.meta.url (src/services -> … -> repo root) precisely because
     * process.cwd() is wrong the moment the backend is started from
     * apps/backend, which is how it is normally started. Taking the
     * dirname of its exported root — <repo>/.devdata/uploads/
     * consumer-documents -> <repo>/.devdata/uploads — gives the same base
     * its resolveLocalPath() uses, and cannot drift from it. */
    const root = path.dirname(CONSUMER_DOCUMENT_LOCAL_ROOT);
    // Resolved against that root and then checked to be INSIDE it — the
    // same containment guard openConsumerDocument applies, because a
    // stored path is still a path and "../" in one must never escape.
    const abs = path.resolve(root, String(doc.s3Key));
    if (abs !== root && !abs.startsWith(root + path.sep)) {
      return res.status(404).json({ error: "Document not found" });
    }

    await stat(abs); // ENOENT here, not an empty 200

    adminVisaLogger.info("admin visa document streamed from local disk", {
      documentId: String(doc._id),
      applicationId: String(doc.applicationId),
      userId: actorId(req) ? String(actorId(req)) : null,
      requestedAt: new Date().toISOString(),
    });

    res.setHeader("Content-Type", doc.mimeType);
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${String(doc.originalFilename).replace(/"/g, "")}"`,
    );
    // The bytes are personal data; no shared cache may hold them.
    res.setHeader("Cache-Control", "private, no-store");

    const stream = createReadStream(abs);
    stream.on("error", () => {
      if (!res.headersSent) res.status(500).json({ error: "Failed to read document" });
      else res.destroy();
    });
    return stream.pipe(res);
  } catch (err: any) {
    // A missing file lands here via stat()'s ENOENT — 404, not 500: the
    // row exists, the bytes do not, and that is "not found" to a caller.
    if (err?.code === "ENOENT") {
      return res.status(404).json({ error: "Document not found" });
    }
    console.error("[admin visa document bytes GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to read document" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /applications/:id/costs — record actual fees against the
 * indicative snapshot. indicativeCostSnapshot is NEVER touched — it's
 * what the customer saw (task brief).
 *
 * Hybrid gate — a reason is required once EITHER threshold is breached:
 *   - VISA_COST_VARIANCE_REASON_THRESHOLD_INR: a flat floor (₹2,000).
 *   - VISA_COST_VARIANCE_REASON_THRESHOLD_PERCENT: 15% of the indicative
 *     total.
 * A flat floor alone lets a ₹354 corridor swing 565% unremarked; a
 * percentage alone demands a reason on a ₹26,689 corridor for a mere 7.5%
 * FX-rounding-sized move. Combining them (OR, not AND) catches both a small
 * application moving disproportionately and a large one moving by an
 * absolute amount that matters, without over-triggering on the other end
 * of the catalogue.
 * ───────────────────────────────────────────────────────────────────── */
export const VISA_COST_VARIANCE_REASON_THRESHOLD_INR = 2000;
export const VISA_COST_VARIANCE_REASON_THRESHOLD_PERCENT = 0.15;

function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

router.patch("/applications/:id/costs", requirePermission("visaApplication", "FULL"), async (req: any, res: any) => {
  try {
    const id = req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ error: "Visa application not found" });
    }

    const { actualEmbassyFeeInr, actualVfsFeeInr, actualPlumtripsServiceFeeInr, reason } = req.body || {};
    const fees: Record<string, unknown> = { actualEmbassyFeeInr, actualVfsFeeInr, actualPlumtripsServiceFeeInr };
    for (const [key, value] of Object.entries(fees)) {
      if (!isNonNegativeNumber(value)) {
        return res.status(400).json({ error: `${key} must be a non-negative number` });
      }
    }

    const application = await VisaApplication.findById(id);
    if (!application) return res.status(404).json({ error: "Visa application not found" });

    if (isTravellerErased(application)) {
      return res.status(409).json({ error: VISA_APPLICATION_ERASED_MESSAGE });
    }

    const actualTotalInr =
      (actualEmbassyFeeInr as number) + (actualVfsFeeInr as number) + (actualPlumtripsServiceFeeInr as number);
    const indicativeTotalInr = application.indicativeCostSnapshot?.totalInr ?? 0;
    const varianceInr = actualTotalInr - indicativeTotalInr;
    const absVarianceInr = Math.abs(varianceInr);
    const percentThresholdInr = indicativeTotalInr * VISA_COST_VARIANCE_REASON_THRESHOLD_PERCENT;
    const floorBreached = absVarianceInr > VISA_COST_VARIANCE_REASON_THRESHOLD_INR;
    const percentBreached = absVarianceInr > percentThresholdInr;
    const reasonRequired = floorBreached || percentBreached;

    const varianceInfo = {
      amountInr: varianceInr,
      thresholdInr: VISA_COST_VARIANCE_REASON_THRESHOLD_INR,
      thresholdPercent: VISA_COST_VARIANCE_REASON_THRESHOLD_PERCENT,
      percentThresholdInr,
      floorBreached,
      percentBreached,
      reasonRequired,
    };

    if (reasonRequired && !String(reason || "").trim()) {
      const breachedBy = floorBreached && percentBreached ? "both the flat and percentage" : floorBreached ? "the flat" : "the percentage";
      return res.status(400).json({
        error: `A reason is required — variance of ₹${varianceInr} exceeds ${breachedBy} threshold (₹${VISA_COST_VARIANCE_REASON_THRESHOLD_INR} floor / ${VISA_COST_VARIANCE_REASON_THRESHOLD_PERCENT * 100}% of ₹${indicativeTotalInr})`,
        variance: varianceInfo,
      });
    }

    // Only the actual-fee fields move. indicativeCostSnapshot is untouched.
    application.actualEmbassyFeeInr = actualEmbassyFeeInr as number;
    application.actualVfsFeeInr = actualVfsFeeInr as number;
    application.actualPlumtripsServiceFeeInr = actualPlumtripsServiceFeeInr as number;
    application.actualTotalInr = actualTotalInr;
    await application.save();

    if (reasonRequired) {
      adminVisaLogger.info("visa cost variance recorded above threshold", {
        applicationId: String(application._id),
        userId: actorId(req) ? String(actorId(req)) : null,
        varianceInr,
        thresholdInr: VISA_COST_VARIANCE_REASON_THRESHOLD_INR,
        thresholdPercent: VISA_COST_VARIANCE_REASON_THRESHOLD_PERCENT,
        floorBreached,
        percentBreached,
        reason: String(reason).trim(),
        recordedAt: new Date().toISOString(),
      });
    }

    // Logged unconditionally — the old logger.info above only ever fired
    // above-threshold, leaving every in-threshold cost update with no
    // persisted trail at all. This is the gap the activity log closes.
    await logVisaActivity({
      applicationId: application._id,
      requestId: application.requestId,
      workspaceId: application.workspaceId,
      eventType: "COSTS_RECORDED",
      actorUserId: actorId(req),
      actorType: "STAFF",
      detail: {
        actualEmbassyFeeInr,
        actualVfsFeeInr,
        actualPlumtripsServiceFeeInr,
        actualTotalInr,
        varianceInr,
        reasonRequired,
        reason: reasonRequired ? String(reason).trim() : null,
      },
    });

    res.json({
      ok: true,
      application: mapAdminApplicationSummary(application.toObject()),
      variance: varianceInfo,
    });
  } catch (err: any) {
    console.error("[admin visa application costs PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to record costs" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /applications/:id/outcome — record the decision. Moves status to
 * decision_received (never all the way to "closed" — that's a separate,
 * later PATCH /status call once the case is fully wrapped up).
 *
 * APPROVED/REJECTED are real decisions from the mission — only legal once
 * the application has actually been lodged. WITHDRAWN can happen any time
 * before a decision exists (the applicant can pull out mid-process).
 *
 * A scanned visa copy can be attached in the same call, multipart, reusing
 * routes/visa.ts's exact upload path (visaDocumentUploadMw +
 * createVisaDocumentUpload) — same S3 mechanics and VisaDocument
 * versioning as every applicant upload, just invoked directly here since
 * this route has no req.workspaceObjectId to lean on. docCode is fixed to
 * DOC-10 ("Issued Visa", config/visaDocumentCodes.ts) — this is the one
 * thing this route ever uploads, never a caller-supplied docCode.
 * ───────────────────────────────────────────────────────────────────── */
const WITHDRAWABLE_STATUSES: VisaApplicationStatus[] = [
  "submitted", "docs_under_review", "action_required", "cost_confirmed", "lodged",
];
const VISA_SCAN_DOC_CODE = "DOC-10";

router.patch(
  "/applications/:id/outcome",
  requirePermission("visaApplication", "FULL"),
  visaDocumentUploadMw,
  async (req: any, res: any) => {
    try {
      const id = req.params.id;
      if (!mongoose.isValidObjectId(id)) {
        return res.status(404).json({ error: "Visa application not found" });
      }

      const outcome = String(req.body?.outcome || "").trim().toUpperCase();
      if (!VISA_APPLICATION_OUTCOMES.includes(outcome as VisaApplicationOutcome)) {
        return res.status(400).json({ error: `outcome must be one of ${VISA_APPLICATION_OUTCOMES.join(", ")}` });
      }

      const application = await VisaApplication.findById(id);
      if (!application) return res.status(404).json({ error: "Visa application not found" });

      if (isTravellerErased(application)) {
        return res.status(409).json({ error: VISA_APPLICATION_ERASED_MESSAGE });
      }

      const current = application.status;

      if (outcome === "WITHDRAWN") {
        if (!WITHDRAWABLE_STATUSES.includes(current)) {
          return res.status(400).json({ error: `Cannot withdraw an application in '${current}'`, current });
        }
      } else if (current !== "lodged") {
        return res.status(400).json({
          error: `${outcome} can only be recorded once the application is 'lodged' (currently '${current}')`,
          current,
        });
      }

      application.status = "decision_received";
      application.outcome = outcome as VisaApplicationOutcome;

      if (outcome === "APPROVED") {
        const { visaNumber, visaIssuedAt, visaExpiresAt } = req.body || {};
        if (!visaNumber || !String(visaNumber).trim()) {
          return res.status(400).json({ error: "visaNumber is required for an APPROVED outcome" });
        }
        const issuedAt = new Date(visaIssuedAt);
        const expiresAt = new Date(visaExpiresAt);
        if (Number.isNaN(issuedAt.getTime())) {
          return res.status(400).json({ error: "visaIssuedAt is not a valid date" });
        }
        if (Number.isNaN(expiresAt.getTime())) {
          return res.status(400).json({ error: "visaExpiresAt is not a valid date" });
        }
        if (expiresAt.getTime() <= issuedAt.getTime()) {
          return res.status(400).json({ error: "visaExpiresAt must be after visaIssuedAt" });
        }
        application.visaNumber = String(visaNumber).trim();
        application.visaIssuedAt = issuedAt;
        application.visaExpiresAt = expiresAt;
      }

      await application.save();

      await logVisaActivity({
        applicationId: application._id,
        requestId: application.requestId,
        workspaceId: application.workspaceId,
        eventType: "OUTCOME_RECORDED",
        actorUserId: actorId(req),
        actorType: "STAFF",
        detail: { outcome },
      });

      let attachedDocument: any = null;
      if (req.file?.buffer) {
        try {
          const doc = await createVisaDocumentUpload({
            workspaceId: application.workspaceId,
            applicationId: application._id,
            requestId: application.requestId,
            docCode: VISA_SCAN_DOC_CODE,
            file: req.file,
            uploaderId: actorId(req),
            actorType: "STAFF",
          });
          attachedDocument = mapAdminDocumentSummary(doc);
        } catch (uploadErr: any) {
          if (uploadErr?.code === 11000) {
            return res.status(409).json({ error: "This visa scan was uploaded concurrently — please retry." });
          }
          throw uploadErr;
        }
      }

      await recomputeRequestStatus(application.requestId);

      /* ── VISA WALLET HANDOFF (2026-08-11, dossier Tab 3) ──────────────
       *
       * THE trigger for the wallet's AUTO half, and it fires HERE because
       * this is the only place in the codebase where `outcome` is written.
       * "Issued" means outcome === "APPROVED" — the single approving value
       * in VISA_APPLICATION_OUTCOMES (the other two are REJECTED and
       * WITHDRAWN); there is no separate ISSUED/GRANTED state to watch for.
       *
       * Everything the holding needs is already guaranteed by the branch
       * above: an APPROVED outcome 400s without visaNumber, visaIssuedAt
       * and visaExpiresAt, and entryType comes off the immutable
       * ruleSnapshot. So the sync never has to invent a field.
       *
       * The service ignores any non-APPROVED outcome, so a later REJECTED
       * or WITHDRAWN can never mint a visa, and it upserts on
       * sourceApplicationId, so re-recording a corrected visa number
       * updates the same holding instead of adding a second one.
       *
       * BEST-EFFORT, exactly like the billing sync below it: the decision
       * is already saved, and a wallet write failing must not fail the
       * response or leave the outcome half-recorded. Reported in the
       * response so the console can see it without grepping logs.
       */
      let wallet: VisaHoldingSyncResult | { action: "error"; error: string } = {
        action: "not_issued",
        holdingId: null,
      };
      try {
        wallet = await syncVisaHoldingFromApplication(application, actorId(req));
      } catch (walletErr: any) {
        adminVisaLogger.error("visa holding sync failed", {
          applicationId: String(application._id),
          error: walletErr?.message,
        });
        wallet = { action: "error", error: walletErr?.message || "Visa wallet sync failed" };
      }

      // Phase 8 billing handoff — best-effort side effect. The outcome
      // itself is already recorded and saved above; a billing-sync failure
      // (a transient DB error, an unresolvable workspace) must not fail
      // this response or leave the outcome half-recorded. Logged either
      // way (services/visaBillingSync.ts logs its own outcome); surfaced
      // here too so the immediate caller/UI can see it without grepping logs.
      let billing: VisaBillingSyncResult | { error: string } | { action: "not_attempted"; manualBookingId: null } = {
        action: "not_attempted",
        manualBookingId: null,
      };
      try {
        billing = await syncVisaApplicationBilling(application, actorId(req));
        if (billing.action === "skipped_billing_customer_unresolved") {
          const skippedAt = new Date();
          await VisaApplication.updateOne(
            { _id: application._id },
            {
              $set: {
                billingSyncSkippedAt: skippedAt,
                billingSyncSkipReason: billing.skipReason,
                billingSyncSkipDetail: billing.skipDetail,
              },
            },
          );
          // Reflected in THIS response too, not just on the next GET — same
          // posture as every other field this route already mutates on
          // `application` before building the response below.
          (application as any).billingSyncSkippedAt = skippedAt;
          (application as any).billingSyncSkipReason = billing.skipReason;
          (application as any).billingSyncSkipDetail = billing.skipDetail;
        }
      } catch (billingErr: any) {
        adminVisaLogger.error("visa billing sync failed", {
          applicationId: String(application._id),
          error: billingErr?.message,
        });
        billing = { error: billingErr?.message || "Billing sync failed" };
      }

      res.json({
        ok: true,
        application: mapAdminApplicationSummary(application.toObject()),
        document: attachedDocument,
        billing,
        wallet,
      });
    } catch (err: any) {
      console.error("[admin visa application outcome PATCH]", err?.message);
      res.status(500).json({ error: err?.message || "Failed to record outcome" });
    }
  },
);

/* ─────────────────────────────────────────────────────────────────────
 * Case assignment (Phase 9a) — PATCH /applications/:id/assignment, POST
 * /applications/bulk-assign, GET /assignable-users.
 *
 * Replaces the old PATCH /requests/:id/concierge (removed) — assignment now
 * lives per APPLICATION, not per request (models/VisaApplication.ts), with
 * two independent roles: assignedConciergeUserId (owns the customer
 * relationship) and assignedScreeningOfficerId (checks documents against
 * the checklist). See migrations/2026-07-30-migrate-visa-concierge-
 * assignment.ts for the one-time move of pre-existing VisaRequest-level
 * assignments down onto their applications.
 * ───────────────────────────────────────────────────────────────────── */

const ASSIGNMENT_ROLES = {
  assignedConciergeUserId: {
    idField: "assignedConciergeUserId",
    atField: "assignedConciergeAssignedAt",
    byField: "assignedConciergeAssignedByUserId",
  },
  assignedScreeningOfficerId: {
    idField: "assignedScreeningOfficerId",
    atField: "assignedScreeningOfficerAssignedAt",
    byField: "assignedScreeningOfficerAssignedByUserId",
  },
} as const;

type AssignmentRoleKey = keyof typeof ASSIGNMENT_ROLES;
const ASSIGNMENT_ROLE_KEYS = Object.keys(ASSIGNMENT_ROLES) as AssignmentRoleKey[];

// PER-ROLE eligibility (2026-08-12). Previously ONE shared check
// (userCanBeAssignedVisaCases) validated both assignment slots, which is
// precisely what made them interchangeable: anyone assignable as a concierge
// was equally assignable as a screening officer, so the screening slot was a
// label with no meaning behind it. Each role now validates against its own
// capability.
//
// Both keep the same two rules requirePermission itself uses — a SUPERADMIN
// bypasses by role, and everyone else needs an active, non-suspended grant
// at WRITE or above. Never allow assigning a case to someone who could not
// act on it themselves.
//
// NOTE for step 1: no level template grants visaScreening yet, so the
// screening pool is EMPTY (SUPERADMINs aside) until that product decision is
// made. That is correct and honest rather than a bug — an empty list says
// "nobody has been made a screener", which is true. It is also why the
// assignment validation below is not gated on the enforcement flag: refusing
// to assign a non-screener to the screening slot is a data-integrity rule
// that should hold whether or not the ACT gates are switched on. If that
// proves too strict before the capability is granted, the fix is to grant
// it, not to loosen this.
const ASSIGNMENT_ROLE_CAPABILITY: Record<AssignmentRoleKey, "visaApplication" | "visaScreening"> = {
  assignedConciergeUserId: "visaApplication",
  assignedScreeningOfficerId: "visaScreening",
};

async function userHoldsCapability(userId: any, moduleKey: string): Promise<boolean> {
  const user = await User.findById(userId).select("roles status").lean();
  if (!user || (user as any).status === "INACTIVE") return false;
  if (Array.isArray((user as any).roles) && (user as any).roles.includes("SUPERADMIN")) return true;

  const perm = await UserPermission.findOne({ userId: String(userId), status: "active" })
    .select(`modules.${moduleKey}`)
    .lean();
  const access = (perm as any)?.modules?.[moduleKey]?.access || "NONE";
  return hasAccess(access, "WRITE");
}

// Validates every assignment-role key PRESENT in the body (a role absent
// from the body is simply left untouched — clearing one role must never
// touch the other) and builds the combined $set for a single atomic write.
// Returns {error,status} on the FIRST invalid role so nothing is applied
// when only one of two roles in the same request is bad — never a partial
// write for a single application either.
async function buildAssignmentUpdate(
  body: any,
  actorUserId: any,
): Promise<{ set: Record<string, unknown> } | { error: string; status: number }> {
  const set: Record<string, unknown> = {};
  let touched = false;

  for (const key of ASSIGNMENT_ROLE_KEYS) {
    if (!(key in body)) continue;
    touched = true;
    const fields = ASSIGNMENT_ROLES[key];
    const raw = body[key];

    if (raw == null || raw === "") {
      set[fields.idField] = null;
      set[fields.atField] = null;
      set[fields.byField] = null;
      continue;
    }

    const userId = String(raw);
    if (!mongoose.isValidObjectId(userId)) {
      return { error: `${key} is not a valid user id`, status: 400 };
    }
    const user = await User.findById(userId).select("_id status").lean();
    if (!user || (user as any).status === "INACTIVE") {
      return { error: `${key}: no such staff user`, status: 404 };
    }
    const capability = ASSIGNMENT_ROLE_CAPABILITY[key];
    if (!(await userHoldsCapability(userId, capability))) {
      return {
        error: `${key}: this user does not have ${capability} WRITE access and cannot be assigned this role`,
        status: 400,
      };
    }
    set[fields.idField] = (user as any)._id;
    set[fields.atField] = new Date();
    set[fields.byField] = actorUserId;
  }

  if (!touched) {
    return { error: "Provide assignedConciergeUserId and/or assignedScreeningOfficerId", status: 400 };
  }
  return { set };
}

// Diffs the assignment role fields a $set actually touches against the
// application's PRE-write values, so the assignment routes can log exactly
// what changed — never a no-op "re-affirmed the same assignee" event (that
// would just be timestamp/assignedBy churn on an unchanged relationship).
// Shared by PATCH /applications/:id/assignment and POST
// /applications/bulk-assign, which otherwise duplicate this exact diff.
function diffAssignmentRoles(
  before: Record<string, unknown>,
  set: Record<string, unknown>,
): Array<{ role: "CONCIERGE" | "SCREENING_OFFICER"; fromUserId: string | null; toUserId: string | null }> {
  const changes: Array<{ role: "CONCIERGE" | "SCREENING_OFFICER"; fromUserId: string | null; toUserId: string | null }> = [];
  for (const key of ASSIGNMENT_ROLE_KEYS) {
    const fields = ASSIGNMENT_ROLES[key];
    if (!(fields.idField in set)) continue;
    const fromUserId = before[fields.idField] ? String(before[fields.idField]) : null;
    const toUserId = set[fields.idField] ? String(set[fields.idField]) : null;
    if (fromUserId === toUserId) continue;
    changes.push({ role: key === "assignedConciergeUserId" ? "CONCIERGE" : "SCREENING_OFFICER", fromUserId, toUserId });
  }
  return changes;
}

function assignmentEventType(
  role: "CONCIERGE" | "SCREENING_OFFICER",
  fromUserId: string | null,
  toUserId: string | null,
): VisaActivityEventType {
  if (fromUserId == null) return `${role}_ASSIGNED` as VisaActivityEventType;
  if (toUserId == null) return `${role}_CLEARED` as VisaActivityEventType;
  return `${role}_CHANGED` as VisaActivityEventType;
}

/* ─────────────────────────────────────────────────────────────────────
 * PATCH /applications/:id/assignment — set or clear either role on ONE
 * application. Body: { assignedConciergeUserId?: string|null,
 * assignedScreeningOfficerId?: string|null } — a key omitted entirely is
 * left untouched; present with null (or "") clears that role; present with
 * a userId assigns it (validated via userCanBeAssignedVisaCases above).
 * ───────────────────────────────────────────────────────────────────── */
router.patch("/applications/:id/assignment", requirePermission("visaApplication", "WRITE"), async (req: any, res: any) => {
  try {
    const id = req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(404).json({ error: "Visa application not found" });
    }
    const exists = await VisaApplication.findById(id).lean();
    if (!exists) return res.status(404).json({ error: "Visa application not found" });

    if (isTravellerErased(exists)) {
      return res.status(409).json({ error: VISA_APPLICATION_ERASED_MESSAGE });
    }

    const result = await buildAssignmentUpdate(req.body || {}, actorId(req));
    if ("error" in result) {
      return res.status(result.status).json({ error: result.error });
    }

    const changes = diffAssignmentRoles(exists as any, result.set);

    const updated = await VisaApplication.findByIdAndUpdate(id, { $set: result.set }, { new: true }).lean();

    for (const change of changes) {
      await logVisaActivity({
        applicationId: id,
        requestId: (updated as any).requestId,
        workspaceId: (updated as any).workspaceId,
        eventType: assignmentEventType(change.role, change.fromUserId, change.toUserId),
        actorUserId: actorId(req),
        actorType: "STAFF",
        detail: change,
      });
    }

    res.json({ ok: true, application: mapAdminApplicationSummary(updated) });
  } catch (err: any) {
    console.error("[admin visa application assignment PATCH]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to update assignment" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * POST /applications/bulk-assign — the same assignment, applied to several
 * applications at once (task brief: "working a queue means claiming a
 * batch, not clicking twenty times"). Body: { applicationIds: string[],
 * assignedConciergeUserId?: string|null, assignedScreeningOfficerId?:
 * string|null }.
 *
 * Atomic: every applicationId must resolve to a real application, and every
 * assignee must be valid, BEFORE anything is written — a batch that's
 * half-bad applies to NONE of it, never some. The write itself is then one
 * single updateMany, not a loop of per-document writes.
 * ───────────────────────────────────────────────────────────────────── */
router.post("/applications/bulk-assign", requirePermission("visaApplication", "WRITE"), async (req: any, res: any) => {
  try {
    const rawIds: any[] = Array.isArray(req.body?.applicationIds) ? req.body.applicationIds : [];
    const idSet = new Set<string>(rawIds.map((v: any) => String(v)));
    const ids: string[] = Array.from(idSet);
    if (ids.length === 0) {
      return res.status(400).json({ error: "applicationIds must be a non-empty array" });
    }
    if (ids.some((id) => !mongoose.isValidObjectId(id))) {
      return res.status(400).json({ error: "applicationIds must all be valid ids" });
    }

    const result = await buildAssignmentUpdate(req.body || {}, actorId(req));
    if ("error" in result) {
      return res.status(result.status).json({ error: result.error });
    }

    const existing = await VisaApplication.find({ _id: { $in: ids } })
      .select("_id requestId workspaceId assignedConciergeUserId assignedScreeningOfficerId travellerErasedAt")
      .lean();
    if (existing.length !== ids.length) {
      const foundIds = new Set(existing.map((a: any) => String(a._id)));
      const missing = ids.filter((id) => !foundIds.has(id));
      return res.status(404).json({ error: "Some applications were not found — nothing was assigned", missing });
    }

    // Same atomicity posture as the missing-ids check above — one erased
    // application in the batch means NONE of it is assigned, not "assign
    // the rest and skip that one silently."
    const erasedIds = (existing as any[]).filter((a) => isTravellerErased(a)).map((a) => String(a._id));
    if (erasedIds.length > 0) {
      return res.status(409).json({ error: VISA_APPLICATION_ERASED_MESSAGE, erasedApplicationIds: erasedIds });
    }

    await VisaApplication.updateMany({ _id: { $in: ids } }, { $set: result.set });

    for (const app of existing as any[]) {
      const changes = diffAssignmentRoles(app, result.set);
      for (const change of changes) {
        await logVisaActivity({
          applicationId: app._id,
          requestId: app.requestId,
          workspaceId: app.workspaceId,
          eventType: assignmentEventType(change.role, change.fromUserId, change.toUserId),
          actorUserId: actorId(req),
          actorType: "STAFF",
          detail: change,
        });
      }
    }

    res.json({ ok: true, updated: ids.length, applicationIds: ids });
  } catch (err: any) {
    console.error("[admin visa applications bulk-assign POST]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to bulk-assign" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /assignable-users — who may be assigned each role, as TWO lists.
 *
 * Was one undifferentiated list feeding both pickers, so a user with no
 * screening authority could be dropped into the screening slot. Each list is
 * now the pool for its own capability: concierge = visaApplication WRITE/FULL,
 * screening = visaScreening WRITE/FULL, both unioned with SUPERADMINs (who
 * bypass by role, same posture as requirePermission itself).
 *
 * `screening` will be EMPTY except for SUPERADMINs until visaScreening is
 * granted to a level — see the note on ASSIGNMENT_ROLE_CAPABILITY. An empty
 * list is the honest answer to "who are the screeners" while the answer is
 * "nobody yet".
 *
 * `users` is retained, populated with the concierge list, so the existing
 * console keeps working while the frontend moves to the split shape — a
 * flag-day change across two apps buys nothing here.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/assignable-users", requirePermission("visaApplication", "READ"), async (_req: any, res: any) => {
  try {
    const superAdmins = await User.find({ roles: "SUPERADMIN", status: { $ne: "INACTIVE" } })
      .select("_id")
      .lean();

    async function poolFor(moduleKey: "visaApplication" | "visaScreening") {
      const grants = await UserPermission.find({
        [`modules.${moduleKey}.access`]: { $in: ["WRITE", "FULL"] },
        status: "active",
      })
        .select(`userId modules.${moduleKey} level`)
        .lean();

      const accessByUserId = new Map<string, { access: string; level: string }>();
      for (const g of grants as any[]) {
        const uid = String(g.userId || "");
        if (!mongoose.isValidObjectId(uid)) continue;
        accessByUserId.set(uid, {
          access: g.modules?.[moduleKey]?.access,
          level: g.level?.code || "",
        });
      }
      for (const u of superAdmins as any[]) {
        const uid = String(u._id);
        if (!accessByUserId.has(uid)) accessByUserId.set(uid, { access: "FULL", level: "SUPERADMIN" });
      }

      const ids = [...accessByUserId.keys()];
      const users = ids.length
        ? await User.find({ _id: { $in: ids }, status: { $ne: "INACTIVE" } }).select("_id name email").lean()
        : [];

      return users
        .map((u: any) => {
          const grant = accessByUserId.get(String(u._id))!;
          return {
            id: String(u._id),
            name: u.name || u.email || "Unnamed",
            email: u.email || null,
            access: grant.access,
            level: grant.level,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
    }

    const concierge = await poolFor("visaApplication");
    const screening = await poolFor("visaScreening");

    res.json({ ok: true, concierge, screening, users: concierge });
  } catch (err: any) {
    console.error("[admin visa assignable-users GET]", err?.message);
    res.status(500).json({ error: err?.message || "Failed to load assignable users" });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /applications/:id/activity — Phase 9c. Paginated, newest first, one
 * row per event across this application's whole lifecycle (see
 * models/VisaActivityLog.ts). Actor names resolved for the page being
 * returned, same posture as admin.visa.rules.ts's GET /rules/:id/audit.
 * ───────────────────────────────────────────────────────────────────── */
router.get(
  "/applications/:id/activity",
  requirePermission("visaApplication", "READ"),
  async (req: any, res: any) => {
    try {
      const id = req.params.id;
      if (!mongoose.isValidObjectId(id)) {
        return res.status(404).json({ error: "Visa application not found" });
      }
      const exists = await VisaApplication.findById(id).select("_id").lean();
      if (!exists) return res.status(404).json({ error: "Visa application not found" });

      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));

      const total = await VisaActivityLog.countDocuments({ applicationId: id });
      const entries = await VisaActivityLog.find({ applicationId: id })
        .sort({ at: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean();

      const userIds = [...new Set(entries.map((e: any) => (e.actorUserId ? String(e.actorUserId) : null)).filter(Boolean))];
      const users = userIds.length
        ? await User.find({ _id: { $in: userIds } }).select("firstName lastName name email").lean()
        : [];
      const userById = new Map(users.map((u: any) => [String(u._id), u]));

      const shaped = entries.map((e: any) => ({
        id: String(e._id),
        eventType: e.eventType,
        actorType: e.actorType,
        actor: e.actorUserId ? { id: String(e.actorUserId), name: resolveUserName(userById.get(String(e.actorUserId))) } : null,
        at: e.at,
        detail: e.detail || {},
      }));

      res.json({
        ok: true,
        activity: shaped,
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
      });
    } catch (err: any) {
      console.error("[admin visa application activity GET]", err?.message);
      res.status(500).json({ error: err?.message || "Failed to load activity" });
    }
  },
);

/* ── THE UNIFIED MASTER SHEET LIVES NEXT DOOR ─────────────────────────
 * GET /master-sheet/people and /master-sheet/people/export were defined on
 * THIS router when they shipped (Deploy 2), which put two owners on the
 * /api/admin/visa/master-sheet prefix: this file and
 * routes/admin.visa.masterSheet.ts, which the server already mounts AT that
 * prefix. Two routers answering under one prefix is a shadowing bug waiting
 * for the day somebody adds a path that exists in both — and it is answered
 * by whichever router server.ts happens to mount first, which is not a fact
 * anybody should have to know to read a route.
 *
 * The routes MOVED to admin.visa.masterSheet.ts, unchanged. The URLs are
 * byte-identical (that router mounts at /api/admin/visa/master-sheet, so
 * "/master-sheet/people" here became "/people" there); only the owning file
 * changed. Nothing new may be added to this router under /master-sheet.
 */

export default router;
