// apps/backend/src/routes/workspace.travellers.ts
//
// Traveller Profiles — Phase 1 (schema already in models/TravellerProfile.ts).
// CRUD + search, ownership bound in the Mongo filter (never a URL param),
// field-allowlisted list/search response (mirrors myBookings.ts's $project
// pattern — see docs/audits/traveller-profiles-scoping.md §4.3).
//
// Read-vs-write RBAC split (docs/prd/traveller-profiles.md §2):
//   - any active workspace member can search/select and view the detail of
//     ANY workspace traveller, but the full passport number and DOB only
//     under services/identityPiiAccess.ts (2026-12-24, travel-clearance
//     audit H4): the traveller's own claimed record, a Workspace Leader,
//     an SBT booker (L2 / BOTH) on ?purpose=booking (the autofill), or staff
//     with travellerIdentityPII. Everyone else gets maskTailId / the DOB
//     mask, and a non-self release is logged to IdentityAccessLog first;
//   - WRITE (create/edit/delete) is gated: WORKSPACE_LEADER always,
//     APPROVER via the canApproverManageTravellers workspace flag (default
//     ON), REQUESTER only on records they created or are linked to.
// Self-linking (§1 of the design doc) happens ONLY via the explicit
// POST /:id/claim action — never inferred silently from an email match.
import { Router } from "express";
import multer from "multer";
import mongoose from "mongoose";
import { requireAuth } from "../middleware/auth.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import { requireFeature } from "../middleware/requireFeature.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { activeUserFilter } from "../utils/userActiveStatus.js";
import TravellerProfile, {
  MEAL_PREFERENCE_CODES,
  LOYALTY_PROGRAMME_TYPES,
  HOTEL_PREFERENCES,
  SEAT_PREFERENCES,
  PASSPORT_BOOKLET_SIZES,
  PASSPORT_ECR_STATUSES,
  TRAVEL_BADGE_PROGRAMMES,
} from "../models/TravellerProfile.js";
// Dossier Tab 2 — the Passport & MRZ Vault (2026-08-11).
// composeTD3Mrz RENDERS an MRZ from what we hold; it deliberately returns no
// notion of validity (see that file's header — verifying a self-composed
// MRZ's check digits is circular). The only real check on this tab is
// comparePassportSources, against an MRZ extracted from an uploaded scan.
import { composeTD3Mrz } from "../utils/mrzCompose.js";
import {
  comparePassportSources,
  readPassportExtraction,
  isUsablePassportExtraction,
} from "../utils/passportCrossCheck.js";
import VisaApplication from "../models/VisaApplication.js";
import VisaDocument from "../models/VisaDocument.js";
// Dossier Tab 3 — the Digital Visa Wallet, and Tab 5 — the Travel History
// Log (2026-08-11). Both are their OWN workspace-scoped collections rather
// than sub-documents on TravellerProfile; see each model's header for why.
// The summary/derivation helpers live in the service so the wallet tab, the
// dossier header and any later dashboard all read one set of counts.
import VisaHolding from "../models/VisaHolding.js";
import TravellerTrip, {
  TRIP_PURPOSES,
  TRIP_DATE_PRECISIONS,
  deriveTripDurationDays,
} from "../models/TravellerTrip.js";
import {
  resolveVisaWallet,
  resolveSchengenBlock,
  mapVisaHoldingRow,
} from "../services/visaHolding.service.js";
import { VISA_ENTRY_TYPES } from "../models/VisaRule.js";
import { normaliseToIso2, getCountryByIso2, COUNTRY_CODES } from "../utils/countryCodes.js";
import CustomerMember from "../models/CustomerMember.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import Department from "../models/Department.js";
// Dossier Tab 1's job title. The EXISTING workspace-scoped collection —
// this router adds a customer-facing door to it, not a second model. See
// the DESIGNATIONS block below for why master-data's own routes don't serve.
import Designation from "../models/Designation.js";
import { assignNewProfileTravellerId, ensureMemberTravellerId } from "../utils/travelerId.js";
import {
  isCstepWorkspace,
  normalizeEmployeeId,
  employeeIdProblem,
  findTravelerIdHolder,
  duplicateEmployeeIdMessage,
} from "../services/cstepTravellerIds.js";
import { maskTailId, maskDateOfBirth, withholdIdentityDeep, isMaskedIdentityValue } from "../utils/piiMask.js";
import {
  type IdentityAccessEntry,
  resolveIdentityViewer,
  releaseTravellerIdentity,
  identityBasisFor,
  recordIdentityAccess,
  withholdTravellerIdentity,
} from "../services/identityPiiAccess.js";

/**
 * The traveller handed back by a WRITE (create / update / claim / link …).
 * No client reads identity from these replies (the forms use the _id, or
 * re-read GET /:id), so nothing is released here: full values only on the
 * caller's own record, the masks for everyone else — a Workspace Leader too,
 * who reads them through GET /:id, logged. Before this, every write replied
 * with the whole stored document (full passport, DOB, PAN, Aadhaar) to
 * whoever made the change, unlogged — an approver who was only ever shown
 * the masks got the real values back in the save reply.
 */
async function writeReplyTraveller(req: any, doc: any, member?: any) {
  const plain = doc && typeof doc.toObject === "function" ? doc.toObject() : doc;
  const viewer = await resolveIdentityViewer(req, member === undefined ? {} : { member });
  return identityBasisFor(viewer, plain, "view") === "SELF" ? plain : withholdTravellerIdentity(plain);
}
import { normalizeEmail, normalizeName, findMatchingTraveller, applyTravellerFields } from "../utils/travellerMatch.js";
// Self-service identity (2026-08-10). The nine-condition guard is SHARED with
// GET /api/visa/travellers/me/candidates — the tier that offers the button and
// the action behind it must never disagree.
// See infra/design/visa-self-service-identity-2026-08-10.md.
import {
  evaluateNameUniqueSelfConfirm,
  resolveMyTravellerProfiles,
} from "../services/travellerIdentity.service.js";
import { UserPermission, hasAccess } from "../models/UserPermission.js";
// PAN / Aadhaar capture is gated on the SAME build-state flag the visa
// compliance badge reads — one flag, one place to flip, so the field gate
// and the badge can never disagree about whether anything is encrypted.
// See infra/design/universal-traveller-profile-2026-08-11.md §4.
import {
  isIdentityNumberCaptureEnabled,
  IDENTITY_CAPTURE_DISABLED_MESSAGE,
  // Tab 6 (2026-08-11). Two SEPARATE gates, deliberately not folded into
  // the capture flag above — see each one's note in that config.
  isIdentityVerificationAvailable,
  PROFILE_CONSENT_UNBUILT_MESSAGE,
} from "../config/platformCapabilities.js";
// Tab 6 — the DPDP consent ledger. Real VisaRequest.consents[] rows only,
// kept REQUEST-scoped all the way to the screen; see the service header.
import { resolveConsentLedger } from "../services/travellerConsent.service.js";
import TravellerDocument, {
  TRAVELLER_DOCUMENT_KINDS,
  GATED_TRAVELLER_DOCUMENT_KINDS,
  type TravellerDocumentKind,
} from "../models/TravellerDocument.js";
import { uploadBufferToS3 } from "../utils/s3Upload.js";
import { presignGetObject } from "../utils/s3Presign.js";
import { env } from "../config/env.js";
import logger from "../utils/logger.js";
import {
  sheetUpload,
  MAX_SHEET_ROWS,
  cellToString,
  normalizeDateField,
  readUploadedSheet,
  forEachSheetRow,
  sendSheet,
  type SheetRowOutcome,
} from "../utils/sheetImport.js";
import { autoCaptureTravellersFromBooking } from "../services/travellerAutoCapture.js";
import User from "../models/User.js";
import { isCstepAdmin } from "../utils/cstepAccess.js";
// Login auto-provisioning (CSTEP traveller-add addition) — reuses the exact
// same account-creation machinery the "add customer user" flow already
// uses, rather than a parallel auth path. See ensureCstepTravellerLogin below.
import { ensureAuthUserForCustomer, findWorkspaceLogin, trySendInviteEmailSafe } from "./customerUsers.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";
import { activeWorkflowFor } from "../services/approvalWorkflow/store.js";

/**
 * Does this workspace route anything by project lead (a published, enabled
 * approval workflow with a PROJECT_LEAD step, §24.3 a)? The traveller form
 * shows the Project Lead field only then — or when a profile already has
 * one — so no other workspace sees a new field.
 */
async function projectLeadInUse(workspaceId: any): Promise<boolean> {
  const wf: any = await activeWorkflowFor(workspaceId).catch(() => null);
  return !!wf && (wf.steps || []).some((s: any) => s?.type === "PROJECT_LEAD");
}

const router = Router();
router.use(requireAuth, requireWorkspace);

/**
 * Structured audit trail for the two routes that CREATE an identity link
 * (self-confirm, link-member) — a LOG LINE, deliberately not a collection.
 * There is no reviewer, no queue and no retention requirement attached to
 * these events; a collection would be a schema to migrate and a table nobody
 * reads. VisaActivityLog is not reused either: it is keyed to a requestId and
 * describes a visa case's history, and a claim happens before any case exists.
 */
const identityLogger = logger.child({ module: "traveller-identity" });

/* ── Helpers ─────────────────────────────────────────────────────── */

function normStr(v: any): string {
  return String(v ?? "").trim();
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function actorUserId(req: any): string {
  return String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? "");
}

type TravellerRole = "WORKSPACE_LEADER" | "APPROVER" | "REQUESTER";

function normalizeRole(v: any): TravellerRole | "" {
  const r = String(v || "").toUpperCase();
  return r === "WORKSPACE_LEADER" || r === "APPROVER" || r === "REQUESTER" ? r : "";
}

async function getActorMember(customerId: string, email: string) {
  return CustomerMember.findOne({ customerId, email: normalizeEmail(email) }).lean().exec();
}

async function getApproverCanManage(workspaceId: any): Promise<boolean> {
  const ws: any = await CustomerWorkspace.findById(workspaceId).select("canApproverManageTravellers").lean();
  return ws?.canApproverManageTravellers !== false; // default ON
}

type WriteAction = "create" | "edit" | "delete" | "bulk";

export function ensureTravellerWriteAccess(
  userId: string,
  member: any | null, // null = SUPERADMIN bypass path, already verified by the caller
  approverCanManage: boolean,
  traveller: any | null,
  action: WriteAction,
): { ok: true } | { ok: false; status: number; error: string } {
  if (!member) return { ok: true }; // SUPERADMIN

  const role = normalizeRole(member.role);
  if (!role) return { ok: false, status: 403, error: "Not a member of this workspace" };

  // Bulk import is stricter than a single Add — bulk-importing OTHER
  // people's records isn't something a REQUESTER should be able to do,
  // even though they can add a single traveller of their own.
  if (action === "bulk") {
    if (role === "WORKSPACE_LEADER") return { ok: true };
    if (role === "APPROVER") {
      return approverCanManage
        ? { ok: true }
        : { ok: false, status: 403, error: "Approvers cannot manage travellers in this workspace" };
    }
    return { ok: false, status: 403, error: "Only workspace leaders and approvers can bulk-import travellers" };
  }

  // CREATE stays row-gate-open here — a REQUESTER may still create, but
  // only THEMSELVES. That "only themselves" check needs a database read
  // (does this person already hold a claimed profile?) which this pure
  // function deliberately cannot do, so it lives in POST / as
  // ensureRequesterMayCreateSelf. This function keeps answering the
  // question it always answered.
  if (action === "create") return { ok: true };

  if (!traveller) return { ok: false, status: 404, error: "Traveller not found" };

  if (role === "WORKSPACE_LEADER") return { ok: true };

  if (role === "APPROVER") {
    if (!approverCanManage) {
      return { ok: false, status: 403, error: "Approvers cannot manage travellers in this workspace" };
    }
    return { ok: true };
  }

  // REQUESTER — only records they created, or are the subject of.
  //
  // "Subject" is established two ways, and BOTH count (2026-08-11):
  //
  //   - linkedMemberId === their member row — the original test, set by the
  //     explicit claim/link actions, never inferred;
  //   - claimedBy === them — the key resolveMyTravellerProfiles resolves on,
  //     and therefore the key the self-profile surface is bound to.
  //
  // Adding claimedBy fixes a gap that made My Profile read-only for the
  // COMMON case rather than an edge one. POST / sets claimedBy (from
  // ensureCstepTravellerLogin) whenever an admin adds a traveller WITH an
  // email, and never sets linkedMemberId on that path — so every
  // admin-added colleague resolved as "your profile" on the self surface
  // and then refused every single edit, including their own mobile number.
  //
  // It is not a loosening of the identity model: claimedBy is only ever
  // written by the explicit claim flow, the nine-condition self-confirm,
  // the admin link, or the login provisioning that already proved the
  // email — the same standard of evidence as linkedMemberId. And it is
  // safe in a way it would not have been before this pass, because the
  // FIELD allowlist now decides what a subject may actually change: being
  // the subject no longer implies being able to rename yourself.
  const isOwner = String(traveller.createdBy) === userId;
  const isLinkedSubject =
    traveller.linkedMemberId && String(traveller.linkedMemberId) === String(member._id);
  const isClaimant = traveller.claimedBy && String(traveller.claimedBy) === userId;
  if (isOwner || isLinkedSubject || isClaimant) return { ok: true };

  return { ok: false, status: 403, error: "You can only edit travellers you created or are linked to" };
}

/* ── FIELD-LEVEL EDIT GATING (2026-08-11) ────────────────────────────
 *
 * Two gates now run in sequence on every edit, answering DIFFERENT
 * questions. Keeping them separate is the point:
 *
 *   1. ensureTravellerWriteAccess (above, unchanged) — may this actor
 *      write this ROW at all?
 *   2. editableFieldsForRole (here) — which KEYS on that row may they set?
 *
 * The server is the control. The client's presetFieldKeys() is UX: it stops
 * a locked field being typed into, and this stops a locked field being
 * saved. Both halves already existed in matching shapes (see the audit §3);
 * this adds the per-role allowlist that was missing, it does not invent a
 * new mechanism.
 *
 * A key outside the allowlist is REJECTED with a 403 naming the field —
 * never silently dropped. A silent drop shows someone a save that looked
 * like it worked and didn't.
 *
 * See infra/design/universal-traveller-profile-2026-08-11.md §2.
 * ─────────────────────────────────────────────────────────────────────── */

/**
 * What the claimed subject (and any REQUESTER who can reach the row at all)
 * may set: their own contactable/biographic facts and their own travel
 * documents. These are things the person themselves is the authority on.
 */
const SELF_EDITABLE_FIELDS = [
  "gender", "dob", "nationality",
  "passportNo", "passportExpiry", "passportIssueCountry", "passportIssueDate",
  "mobile", "mobileCountryCode",
  "mealPreference", "frequentFlyer",
  "panNumber", "aadhaarNumber",
  // Dossier Tab 1 (2026-08-11) — the person's OWN contact and demographic
  // facts. personalEmail is safe here precisely because it is inert: unlike
  // `email` it never reaches ensureCstepTravellerLogin, so an employee
  // editing it cannot provision an account or fire an invite.
  "personalEmail", "taxResidency", "emergencyContacts",
  // Dossier Tab 4 — preferences and loyalty are the traveller's own by
  // definition; an admin has no better claim to someone's seat preference.
  "seatPreference", "homeAirport", "hotelPreferences", "loyaltyProgrammes",
  // Dossier Tab 2 (2026-08-11) — the rest of the passport block. Self-editable
  // for the same reason the four passport fields above already are: these are
  // facts printed on the person's own document, and the holder is the only
  // one looking at it. Blank pages in particular is SELF-DECLARED by
  // definition — an admin asserting how many pages are left in someone
  // else's booklet would be inventing it.
  //
  // travelBadges (Global Entry, APEC/ABTC) is the same class: a membership
  // the traveller holds, typed in by the traveller, verified by nobody.
  "passportPlaceOfIssue", "passportBookletSize", "passportBlankPagesRemaining",
  "passportEcrStatus", "travelBadges",
] as const;

/**
 * What only an ADMIN / WORKSPACE_LEADER (or an APPROVER in a workspace that
 * allows it) may set, ON TOP of everything above. These are assertions the
 * ORG makes about a person — their legal name as the company records it,
 * which department they sit in, who they report to, what number payroll
 * knows them by. A person editing their own record must not be able to
 * restate any of them about themselves.
 */
const ADMIN_ONLY_FIELDS = [
  "title", "firstName", "middleName", "lastName",
  "departmentId", "reportingManagerId", "projectLeadId", "employeeId",
  // Dossier Tab 1 (2026-08-11). All three are assertions the COMPANY makes
  // about where a person sits — job title, which cost centre carries their
  // travel, which office they are based at. Same class as department and
  // employee number, so the same side of the matrix.
  "designationId", "costCenterId", "workLocation",
] as const;

/**
 * The name block is admin-only to EDIT and free to SET AT CREATE, and the
 * distinction is not a loophole — it is the actual rule. "An employee
 * cannot rename themselves" is about a record that already exists and that
 * the org has already asserted a name on. At create there is nothing to
 * restate: the person is typing their own name for the first time, and
 * firstName/lastName are REQUIRED, so treating them as admin-only here
 * would make a REQUESTER's self-create impossible.
 *
 * The genuinely org-owned facts — department, reporting line, employee
 * number — stay admin-only at create too, or "set it while creating" would
 * be the obvious way around the matrix.
 */
const CREATE_ONLY_SELF_SETTABLE = ["title", "firstName", "middleName", "lastName"] as const;

/**
 * `email` appears in NEITHER list and is not accepted by PUT /:id at all —
 * for every role, SUPERADMIN included. It is the login key: writing it at
 * CREATE runs ensureCstepTravellerLogin, which provisions a real account
 * and fires a live invite. That is correct when someone deliberately adds a
 * colleague and a trap as a side effect of fixing a profile. Every invite
 * path still works (create, bulk import, the Team tab's own add-member
 * routes, link-member) — see the design doc §2.1, which also records the
 * one thing this costs: there is no route to correct a typo'd address.
 */
export type EditableTravellerField =
  | (typeof SELF_EDITABLE_FIELDS)[number]
  | (typeof ADMIN_ONLY_FIELDS)[number];

/**
 * The allowlist for this actor, keyed on ROLE rather than on relationship.
 *
 * Deliberately not "the subject gets the self set, a creator gets more":
 * the rule the product states is "an employee cannot rename themselves",
 * and a REQUESTER who created a row for somebody else has no better claim
 * to that person's legal name than to their own. One list per role is also
 * the thing a client can be handed and render against.
 *
 * `member === null` is the SUPERADMIN bypass path, already verified by the
 * caller — same convention as ensureTravellerWriteAccess.
 */
export function editableFieldsForRole(
  member: any | null,
  approverCanManage: boolean,
): EditableTravellerField[] {
  const self = [...SELF_EDITABLE_FIELDS];
  if (!member) return [...self, ...ADMIN_ONLY_FIELDS]; // SUPERADMIN

  const role = normalizeRole(member.role);
  if (role === "WORKSPACE_LEADER") return [...self, ...ADMIN_ONLY_FIELDS];
  if (role === "APPROVER") {
    // An APPROVER who cannot manage travellers never reaches the field gate
    // (the row gate rejects first); this branch is the flag being ON.
    return approverCanManage ? [...self, ...ADMIN_ONLY_FIELDS] : self;
  }
  return self; // REQUESTER — and any unrecognised role, which the row gate already refused
}

/** A field value reduced for "did it change?": empty (null, "", [], {}) → "". */
function lockCompareValue(v: any): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v.trim();
  if (v instanceof mongoose.Types.ObjectId || v instanceof Date) return String(v);
  if (Array.isArray(v)) return v.length ? JSON.stringify(v) : "";
  if (typeof v === "object") return Object.keys(v).length ? JSON.stringify(v) : "";
  return String(v);
}

/**
 * Which keys in this body the actor is not allowed to set — judged on a real
 * CHANGE, not on presence. A form that renders a locked field still sends it
 * (as "" when blank, or as the stored value), and a 403 over a key the user
 * never touched blocked every save on the form (2026-10-02: requesters could
 * not set up My Profile because the create sent designationId /
 * costCenterId / workLocation as ""). A locked key whose value equals what is
 * stored (`stored` = the existing record; {} at create, so only a non-empty
 * value counts) is DELETED from the body, so nothing downstream writes it.
 * A locked key that would change something is returned and refused as before.
 * An absent key still means "leave alone".
 */
function disallowedFieldsInBody(
  body: Record<string, any>,
  allowed: EditableTravellerField[],
  stored: Record<string, any>,
): string[] {
  const allowedSet = new Set<string>(allowed);
  const candidates = [...SELF_EDITABLE_FIELDS, ...ADMIN_ONLY_FIELDS] as readonly string[];
  const changed: string[] = [];
  for (const k of candidates) {
    if (!(k in body) || allowedSet.has(k)) continue;
    if (lockCompareValue(body[k]) === lockCompareValue(stored?.[k])) delete body[k];
    else changed.push(k);
  }
  return changed;
}

/**
 * A masked passport number or DOB must never be saved over the real one
 * (2026-12-24). A caller who was handed the mask (services/
 * identityPiiAccess.ts) and posts it back unchanged means "leave it": the
 * key is DELETED from the body. A masked value that is not the mask of what
 * is stored (or arrives at create, where nothing is stored) is refused —
 * there is no real value it could stand for. Returns the refused keys.
 */
export function stripMaskedIdentityFromBody(body: Record<string, any>, stored: Record<string, any> | null): string[] {
  const refused: string[] = [];
  const masks: Record<string, (v: unknown) => unknown> = { passportNo: maskTailId, dob: maskDateOfBirth };
  for (const [k, maskOf] of Object.entries(masks)) {
    if (!(k in body) || !isMaskedIdentityValue(body[k])) continue;
    const current = stored?.[k];
    if (current && !isMaskedIdentityValue(current) && maskOf(current) === String(body[k]).trim()) delete body[k];
    else refused.push(k);
  }
  // PAN / Aadhaar arrive flat (panNumber / aadhaarNumber) and are stored as
  // pan.number / aadhaar.number — same rule.
  for (const [k, storedKey] of [["panNumber", "pan"], ["aadhaarNumber", "aadhaar"]] as const) {
    if (!(k in body) || !isMaskedIdentityValue(body[k])) continue;
    const current = stored?.[storedKey]?.number;
    if (current && !isMaskedIdentityValue(current) && maskTailId(current) === String(body[k]).trim()) delete body[k];
    else refused.push(k);
  }
  return refused;
}

const MASKED_IDENTITY_REFUSED = (fields: string[]) =>
  `${fields.map((f) => ({ dob: "Date of birth", panNumber: "PAN", aadhaarNumber: "Aadhaar number" } as Record<string, string>)[f] ?? "Passport number").join(" and ")} cannot be saved as a masked value. Enter the full value, or leave the field as it is.`;

/* ── ACT-FOR CONTROL 2: a REQUESTER may only create THEMSELVES ────────
 *
 * Before this, `action: "create"` returned ok unconditionally for any
 * active member, so a plain employee could mint profiles for arbitrary
 * other people — names, DOBs and passport numbers of colleagues who never
 * asked. That is the hole the audit §6 item 5 flagged.
 *
 * The rule: a REQUESTER gets ONE profile, their own. If they already hold
 * a claimed profile there is nothing left for them to create and the right
 * answer is "edit the one you have", not a second row.
 *
 * The created record is then AUTO-CLAIMED by the caller (see POST /), which
 * also closes the audit's §5 prerequisite gap in the same stroke: self-add
 * goes through the compact preset, which omits email, so
 * ensureCstepTravellerLogin never runs, so claimedBy was never set, so
 * GET /travellers/me could not resolve the record and My Profile would be
 * blank for exactly the people who most need it. Claiming it directly needs
 * no email and fires no invite.
 *
 * VISA-SCOPED THINKING, WORKSPACE-WIDE ROUTE — worth being explicit. This
 * is the create route both the visa flow and the client portal post to, so
 * the restriction lands on both. It does NOT touch SBT: booking on behalf
 * of colleagues is a supported role there (sbtRole / sbtAssignedBookerId),
 * SBT's auto-capture writes through POST /auto-capture (its own route, its
 * own gate, unchanged), and no sbt.* file is modified by this work.
 * ─────────────────────────────────────────────────────────────────────── */
async function ensureRequesterMayCreateSelf(
  workspaceId: any,
  member: any | null,
  userId: string,
  forSelf = false,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!member) return { ok: true }; // SUPERADMIN
  // A REQUESTER only ever creates themselves. Any other role is held to the
  // same once-only rule when the create is for themselves (audit §27).
  if (normalizeRole(member.role) !== "REQUESTER" && !forSelf) return { ok: true };

  const existing = await TravellerProfile.findOne({
    workspaceId,
    isActive: true,
    claimedBy: userId,
  })
    .select("_id")
    .lean();

  if (existing) {
    return {
      ok: false,
      status: 409,
      error: "You already have a traveller profile — edit it instead of adding another.",
    };
  }
  return { ok: true };
}

/**
 * The signed-in login's own email: the User record's, falling back to the
 * session's. A self profile takes this as its Work Email (audit §27), so the
 * profile, the login and the member row name the same address.
 */
async function loginEmailOf(req: any, uid: string): Promise<string> {
  if (uid && mongoose.isValidObjectId(uid)) {
    const u: any = await User.findById(uid).select("email").lean();
    const e = normalizeEmail(u?.email);
    if (e) return e;
  }
  return normalizeEmail(req.user?.email);
}

/**
 * An empty Work Email is filled once, and only from the login the profile is
 * linked to (claimedBy). Never from a request body: an email typed on an edit
 * would be the login-provisioning side effect the edit lock exists to stop.
 * Returns true when it set one (the caller saves).
 */
async function fillEmailFromLinkedLogin(traveller: any): Promise<boolean> {
  if (normalizeEmail(traveller?.email) || !traveller?.claimedBy) return false;
  const u: any = await User.findById(traveller.claimedBy).select("email").lean();
  const e = normalizeEmail(u?.email);
  if (!e) return false;
  traveller.email = e;
  return true;
}

/**
 * Advisory-only display flag ("should the UI offer a claim CTA") — the
 * claim route re-derives its own decision independently and never trusts
 * this. A profile already linked to ANYONE (self or another member) has
 * nothing left to claim, so this returns false either way; the route's own
 * check separately distinguishes "linked to you" (no-op) from "linked to
 * someone else" (409) since only the route needs that distinction.
 */
function canClaimTraveller(actorEmail: string, memberId: any, traveller: any): boolean {
  if (!memberId) return false;
  if (traveller.linkedMemberId) return false;
  const travellerEmail = normalizeEmail(traveller.email);
  const mine = normalizeEmail(actorEmail);
  return !!travellerEmail && travellerEmail === mine;
}

async function requireActiveMember(req: any, res: any): Promise<{ member: any | null } | null> {
  if (isSuperAdmin(req)) return { member: null };

  const customerId = req.workspace?.customerId;
  const member = await getActorMember(String(customerId), req.user?.email);
  if (!member || member.isActive === false) {
    res.status(403).json({ error: "Not a member of this workspace" });
    return null;
  }
  return { member };
}

/**
 * requireWorkspace's SUPERADMIN bypass only attaches req.workspaceObjectId
 * when an explicit workspaceId is present in body/query/params/header or the
 * JWT — a SUPERADMIN session with none of those (e.g. hitting this router
 * from a page that never sends one, like the SBT passenger typeahead) sails
 * through requireActiveMember (which no-ops for SUPERADMIN) with
 * req.workspaceObjectId left undefined. Every query below scopes by
 * workspaceId, and an undefined value there doesn't broaden the search —
 * it makes every route silently behave as "no travellers" instead of
 * failing loudly. Call this right after the access gate on every handler
 * that touches TravellerProfile so that failure mode is a clear 400
 * instead of a quiet empty result indistinguishable from "no matches".
 */
function requireWorkspaceContext(req: any, res: any): boolean {
  if (req.workspaceObjectId) return true;
  res.status(400).json({
    error: "No workspace context. SUPERADMIN: pass workspaceId in body, query, or x-workspace-id header.",
  });
  return false;
}

function applyFrequentFlyer(input: any): { airline?: string; number?: string; tier?: string }[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((f: any) => ({
      airline: normStr(f?.airline),
      number: normStr(f?.number),
      // tier joined the entry on 2026-08-11 (Tab 4). A row that carries
      // ONLY a tier is still dropped by the filter below — "Gold" with no
      // airline and no number identifies nothing.
      tier: normStr(f?.tier),
    }))
    .filter((f) => f.airline || f.number);
}

/**
 * Non-airline loyalty rows (Tab 4). Same shape of rule as frequentFlyer: a
 * row that identifies no membership is dropped rather than stored blank,
 * and an unrecognised programmeType is dropped to undefined rather than
 * rejecting the whole save — the type is a convenience label, and refusing
 * a save over it would lose the number the user actually cares about.
 */
function applyLoyaltyProgrammes(input: any): {
  programmeType?: string;
  programmeName?: string;
  membershipNumber?: string;
  tier?: string;
}[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((p: any) => {
      const rawType = String(p?.programmeType ?? "").trim().toUpperCase();
      return {
        programmeType: (LOYALTY_PROGRAMME_TYPES as readonly string[]).includes(rawType)
          ? rawType
          : undefined,
        programmeName: normStr(p?.programmeName),
        membershipNumber: normStr(p?.membershipNumber),
        tier: normStr(p?.tier),
      };
    })
    .filter((p) => p.programmeName || p.membershipNumber);
}

/**
 * Emergency contacts (Tab 1). Order is meaningful — index 0 renders as
 * Primary and index 1 as Secondary — so blank rows are dropped but the
 * surviving order is preserved exactly as sent. A contact with a name and
 * no phone is kept: a half-filled emergency contact is still information,
 * and silently discarding it would lose what someone typed.
 */
function applyEmergencyContacts(input: any): {
  name?: string;
  relationship?: string;
  phone?: string;
  countryCode?: string;
}[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((c: any) => ({
      name: normStr(c?.name),
      relationship: normStr(c?.relationship),
      phone: normStr(c?.phone),
      countryCode: normStr(c?.countryCode),
    }))
    .filter((c) => c.name || c.phone);
}

/**
 * Secondary travel programmes — Global Entry, APEC/ABTC and friends (Tab 2).
 *
 * PURE MANUAL ENTRY, and nothing here validates a membership against
 * anything: there is no CBP or ABTC integration in this codebase, so the
 * only assertion these rows can carry is "the traveller typed this". Same
 * shape of rule as the loyalty rows above — an unrecognised programme drops
 * to undefined rather than rejecting the save, and a row identifying no
 * membership is dropped rather than stored blank.
 *
 * `expiry` is stored EXACTLY as sent (a "YYYY-MM-DD" string from a date
 * input) and is never interpreted: no surface computes "expired" or
 * "Active" from it. Repeating the date the user entered is a display of
 * their own data; deriving a validity badge from it would be a claim about
 * a membership we have never checked.
 */
function applyTravelBadges(input: any): {
  programme?: string;
  programmeName?: string;
  number?: string;
  expiry?: string;
}[] {
  if (!Array.isArray(input)) return [];
  return input
    .map((b: any) => {
      const rawProgramme = String(b?.programme ?? "").trim().toUpperCase();
      return {
        programme: (TRAVEL_BADGE_PROGRAMMES as readonly string[]).includes(rawProgramme)
          ? rawProgramme
          : undefined,
        programmeName: normStr(b?.programmeName),
        number: normStr(b?.number),
        expiry: normStr(b?.expiry),
      };
    })
    // Filtered on the IDENTIFYING fields only, deliberately not on
    // `programme`: the picker defaults to a programme the moment "Add" is
    // clicked, so including it here would mean an empty row the user never
    // filled in gets stored on every save. Same rule as the loyalty rows
    // above, which filter on name/number and ignore programmeType.
    .filter((b) => b.number || b.programmeName);
}

/** Multi-select, allowlisted against the fixed vocabulary; unknowns dropped. */
function applyHotelPreferences(input: any): string[] {
  if (!Array.isArray(input)) return [];
  const allowed = new Set<string>(HOTEL_PREFERENCES as readonly string[]);
  const seen = new Set<string>();
  return input
    .map((v: any) => String(v ?? "").trim().toUpperCase())
    .filter((v) => allowed.has(v) && !seen.has(v) && (seen.add(v), true));
}

/**
 * CSTEP traveller login auto-provisioning (additive). When a traveller with
 * an email is added (single Add Traveller or Bulk Import), ensures they
 * have a real login in this workspace so they can immediately file for
 * themselves and be selected in the Approver/Official user/Finance user
 * dropdowns (which read straight from User.find({workspaceId}) — see
 * GET /tour-approver-candidates).
 *
 * Reuses customerUsers.ts's existing account-creation flow exactly —
 * ensureAuthUserForCustomer (idempotent: scoped-then-global lookup by
 * email, adopts an existing User rather than duplicating, issues a random
 * temp password only when actually creating) and trySendInviteEmailSafe
 * (the same best-effort invite email that flow already sends) — no new
 * auth path, no new credential mechanism.
 *
 * Also upserts a matching CustomerMember role record — same pairing
 * customerUsers.ts's own add-member routes always do — but ONLY on first
 * insert ($setOnInsert), and only defaults to REQUESTER (the lowest-
 * privilege customer role): being saved as a CSTEP traveller is not itself
 * an Approver/WorkspaceLeader grant, and an existing member's role/status
 * must never be silently touched just because they were also added here.
 *
 * Returns the linked User's id (for the caller to set claimedBy), or null
 * with a human-readable note when no login could be created/linked (no
 * email on the row, or the email already belongs to a different
 * workspace's account — customerUsers.ts's own cross-tenant safety refusal,
 * reused as-is).
 *
 * Exported so the one-time backfill migration (migrations/2026-07-26-
 * backfill-cstep-traveller-logins.ts) can reuse this exact same path for
 * travellers created before this auto-provisioning existed, instead of
 * hand-rolling a second account-creation flow. `sendInvite` (default true,
 * so the single Add Traveller / Bulk Import call sites above are byte-for-
 * byte unchanged) lets the migration opt OUT of the invite email — a
 * one-time backfill over potentially many already-active people should not
 * re-invite them; they already have a workspace login, which is the point.
 */
export async function ensureCstepTravellerLogin(params: {
  email: string;
  name?: string;
  customerId: string;
  workspaceId: any;
  inviterEmail?: string;
  sendInvite?: boolean;
  /**
   * false (audit §23.1 piece 4): "Give sign-in access" was not ticked. No
   * login, member row or email is created; a login this workspace ALREADY has
   * for the email is still linked (nothing is sent). Default true (CSTEP and
   * the backfill migration keep today's behaviour).
   */
  createLogin?: boolean;
}): Promise<{ userId: string | null; created: boolean; note?: string; signInAccess?: false }> {
  const email = normalizeEmail(params.email);
  if (!email) return { userId: null, created: false, note: "No email — login not created" };

  if (params.createLogin === false) {
    const existing: any = await findWorkspaceLogin({ email, customerId: params.customerId, workspaceId: params.workspaceId });
    if (existing?._id) return { userId: String(existing._id), created: false };
    return { userId: null, created: false, signInAccess: false };
  }

  const { user, created, conflict } = await ensureAuthUserForCustomer({
    email,
    name: params.name,
    customerId: params.customerId,
    workspaceId: params.workspaceId,
    memberRole: "REQUESTER",
    passwordPlain: null,
    managerUser: null,
  });

  // Checked BEFORE the CustomerMember upsert: an email whose login belongs to
  // another workspace gets no member row here — login's customer resolution
  // reads CustomerMember by email, so an orphan row could later pull that
  // person's session into this workspace.
  if (conflict || !user) {
    return { userId: null, created: false, note: "This email already has a login in a different workspace — not linked" };
  }

  await CustomerMember.findOneAndUpdate(
    { customerId: params.customerId, email },
    {
      $setOnInsert: {
        customerId: params.customerId,
        email,
        name: params.name || undefined,
        role: "REQUESTER",
        isActive: true,
      },
    },
    { upsert: true },
  ).exec();
  // The member gets the person's one traveller id (their profile's, if the
  // profile was just created with it). This path used to leave every member
  // blank; a CSTEP company's members still stay blank here — their profile id
  // is the employee id, which never goes onto CustomerMember.
  const loginMember: any = await CustomerMember.findOne({ customerId: params.customerId, email }).select("_id travelerId").lean();
  if (loginMember && !loginMember.travelerId) {
    await ensureMemberTravellerId(loginMember._id, { keepBlankInCstep: true });
  }
  // Again after the member row (ensureAuthUserForCustomer synced before it).
  await syncMembershipFromUser(user._id, { source: "workspace.travellers:cstepTravellerLogin" });

  if (created && params.sendInvite !== false) {
    // Best-effort, same mechanism the existing "add customer user" flow
    // already uses — never blocks/fails the traveller add. Only sent for a
    // genuinely NEW login; an already-existing account (the idempotent
    // "just link them" case) is not re-invited. The backfill migration
    // passes sendInvite: false — see this function's doc comment.
    await trySendInviteEmailSafe({
      to: email,
      customerId: params.customerId,
      inviterEmail: params.inviterEmail || "",
      inviteeName: params.name,
    }).catch(() => undefined);
  }

  return { userId: String(user._id), created };
}

// Plain string assignments. Everything with structure (email, departmentId,
// reportingManagerId, frequentFlyer, mealPreference, pan/aadhaar) is handled
// individually below. mobileCountryCode and employeeId joined the list in
// 2026-08-11 — both are plain strings and neither needs special handling;
// WHO may set them is the field allowlist's job, not this list's.
const EDITABLE_STRING_FIELDS = [
  "title", "firstName", "middleName", "lastName", "gender", "dob", "nationality",
  "passportNo", "passportExpiry", "passportIssueCountry", "passportIssueDate", "mobile",
  "mobileCountryCode", "employeeId",
  // Dossier Tabs 1 + 4 (2026-08-11). Plain strings, no special handling —
  // WHO may set each one is the field allowlist's job, not this list's.
  // homeAirport is NOT here: it is case-normalised, and doing that in the
  // route rather than leaning on the schema's `uppercase: true` setter is
  // what keeps PUT and POST agreeing (a caught bug — PUT stored "blr"
  // while POST stored "BLR").
  "costCenterId", "workLocation", "taxResidency",
  // Dossier Tab 2. The two enums (bookletSize, ecrStatus), the number
  // (blankPagesRemaining) and the array (travelBadges) are NOT here — each
  // needs validating against its vocabulary, and blankPagesRemaining also
  // carries a declared-on stamp. See the PUT handler.
  "passportPlaceOfIssue",
] as const;

/* ── CSTEP per-diem rates (2026-10-21) ─────────────────────────────────
 *
 * The traveller's own ₹/day per-diem rate, one per trip type — read by
 * routes/cstep.ts's findDefaultPerDiemRate ahead of CstepPerDiemPolicy.
 * Deliberately OUTSIDE the role matrix above: who may set a money figure
 * is the CSTEP Admin gate (isCstepAdmin, the same one the
 * Approver/Official/Finance mapping uses), not the workspace member role,
 * and the fields mean nothing outside a CSTEP workspace.
 *
 * Same "judged on a real change" rule as disallowedFieldsInBody: a key
 * carrying the stored value is a no-op for anyone; only a change is gated.
 * A blank value clears the rate (back to "use the policy").
 * ─────────────────────────────────────────────────────────────────────── */
export const PER_DIEM_RATE_FIELDS = ["perDiemRateDomesticInr", "perDiemRateInternationalInr"] as const;
export type PerDiemRateField = (typeof PER_DIEM_RATE_FIELDS)[number];

const PER_DIEM_RATE_LABELS: Record<PerDiemRateField, string> = {
  perDiemRateDomesticInr: "Per Diem Domestic (₹/day)",
  perDiemRateInternationalInr: "Per Diem International (₹/day)",
};

/** A body/cell value → a non-negative rupee amount, or blank. Tolerates a
 * typed "₹" and thousands separators ("1,500"); anything else that is not
 * a finite number >= 0 is an error, never silently dropped. */
export function parsePerDiemRate(raw: any, label: string): { blank: boolean; value?: number; error?: string } {
  if (raw === null || raw === undefined) return { blank: true };
  if (typeof raw === "number") {
    return isFinite(raw) && raw >= 0
      ? { blank: false, value: Math.round(raw * 100) / 100 }
      : { blank: false, error: `${label} must be a non-negative number of rupees per day` };
  }
  const text = String(raw).replace(/[₹,\s]/g, "");
  if (!text) return { blank: true };
  const n = Number(text);
  if (!/^\d*\.?\d+$|^\d+\.$/.test(text) || !isFinite(n) || n < 0) {
    return { blank: false, error: `${label} must be a non-negative number of rupees per day (got "${String(raw).trim()}")` };
  }
  return { blank: false, value: Math.round(n * 100) / 100 };
}

/**
 * The per-diem keys in a create/edit body, validated and gated. `stored` is
 * the existing record ({} at create). Returns the CHANGED fields only
 * (undefined = clear), or the status + error to refuse the whole request
 * with — checked before anything is written, like the field matrix.
 */
async function resolvePerDiemRateBody(
  req: any,
  workspaceId: any,
  body: Record<string, any>,
  stored: Record<string, any>,
): Promise<{ status?: number; error?: string; set: Partial<Record<PerDiemRateField, number | undefined>> }> {
  const set: Partial<Record<PerDiemRateField, number | undefined>> = {};
  for (const field of PER_DIEM_RATE_FIELDS) {
    if (!(field in body)) continue;
    const parsed = parsePerDiemRate(body[field], PER_DIEM_RATE_LABELS[field]);
    if (parsed.error) return { status: 400, error: parsed.error, set: {} };
    const next = parsed.blank ? undefined : parsed.value;
    const current = typeof stored?.[field] === "number" ? stored[field] : undefined;
    if (next === current) continue;
    set[field] = next;
  }
  if (Object.keys(set).length === 0) return { set };
  if (!(await isCstepWorkspace(workspaceId))) {
    return { status: 400, error: "Per-diem rates apply only to CSTEP workspaces", set: {} };
  }
  if (!isCstepAdmin(req)) {
    return { status: 403, error: "Only a CSTEP Admin can set a traveller's per-diem rates", set: {} };
  }
  return { set };
}

/** The per-diem keys this actor may edit, appended to editableFields so the
 * form locks them for everyone else — the server's own answer, as for the
 * rest of the matrix. */
async function perDiemEditableFields(req: any, workspaceId: any): Promise<PerDiemRateField[]> {
  return isCstepAdmin(req) && (await isCstepWorkspace(workspaceId)) ? [...PER_DIEM_RATE_FIELDS] : [];
}

/**
 * Resolve a reportingManagerId from the body: an id must be a User in THIS
 * workspace. Same tenant-safety shape as resolveDepartmentId below — the
 * workspace is IN the query, so a caller cannot pass another tenant's
 * User._id and have it stick.
 *
 * null = explicitly cleared; undefined = not supplied; string = error.
 */
async function resolveReportingManagerId(
  workspaceId: any,
  raw: any,
): Promise<{ value?: mongoose.Types.ObjectId | null; error?: string }> {
  if (raw === undefined) return {};
  if (raw === null || String(raw).trim() === "") return { value: null };

  const id = String(raw).trim();
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return { error: "reportingManagerId is not a valid id" };
  }
  const user: any = await User.findOne({ _id: id, workspaceId }).select("_id").lean();
  if (!user) return { error: "That reporting manager is not a user in this workspace" };
  return { value: user._id };
}

/**
 * PAN / Aadhaar write, GATED. Accepts the FLAT wire keys (`panNumber`,
 * `aadhaarNumber`) the form model uses and maps them onto the nested schema
 * paths — one translation, here, rather than a nested form model that only
 * these two fields would ever need.
 *
 * Refused for EVERY role while encryption at rest is unbuilt, SUPERADMIN
 * included: this is a platform build-state gate, not a permission. 422
 * (not 403) says "the server understood and will not do it", which is the
 * accurate shape — nobody's rights would change the answer.
 *
 * Only a key that would CHANGE something counts (identityKeysChanging): an
 * empty value over an empty stored number is a no-op and is dropped, the
 * same "refuse a real change, not a present key" rule the field matrix
 * follows (disallowedFieldsInBody). Without it every dossier / My Profile
 * save 422'd while capture is off, because the full form carries both keys
 * as "" on every edit (2026-10-21).
 *
 * Returns an error string to send, or null when there was nothing to do.
 * See infra/design/universal-traveller-profile-2026-08-11.md §4.
 */
const IDENTITY_NUMBER_KEYS = [
  ["panNumber", "pan"],
  ["aadhaarNumber", "aadhaar"],
] as const;

/** The identity keys in this body that would change the stored number.
 * Unchanged keys (blank over blank, or the stored value resent) are DELETED
 * from the body so nothing downstream reads them. `stored` is the existing
 * record, or {} at create. */
function identityKeysChanging(body: Record<string, any>, stored: any): string[] {
  const changing: string[] = [];
  for (const [key, path] of IDENTITY_NUMBER_KEYS) {
    if (!(key in body)) continue;
    if (normStr(body[key]) === normStr(stored?.[path]?.number)) delete body[key];
    else changing.push(key);
  }
  return changing;
}

function applyIdentityNumbers(traveller: any, body: Record<string, any>): string | null {
  if (identityKeysChanging(body, traveller).length === 0) return null;

  if (!isIdentityNumberCaptureEnabled()) return IDENTITY_CAPTURE_DISABLED_MESSAGE;

  // Reached only once the flag flips. Written through the nested path so
  // any docId already attached to the card image survives the number being
  // corrected.
  if ("panNumber" in body) {
    traveller.pan = { ...(traveller.pan?.toObject?.() ?? traveller.pan ?? {}), number: normStr(body.panNumber) || undefined };
  }
  if ("aadhaarNumber" in body) {
    traveller.aadhaar = { ...(traveller.aadhaar?.toObject?.() ?? traveller.aadhaar ?? {}), number: normStr(body.aadhaarNumber) || undefined };
  }
  return null;
}

/**
 * "Last edited by X at Y", resolved for display.
 *
 * updatedBy is only written from 2026-08-11 onward, so every row edited
 * before that has an updatedAt with nobody attached. That returns `null`
 * for the name rather than guessing at createdBy — the record genuinely
 * does not know who made the last change, and naming the original creator
 * would assert something false about an edit they may not have made.
 */
async function describeLastEditor(
  traveller: any,
): Promise<{ name: string | null; at: Date | null }> {
  const at = traveller?.updatedAt ?? null;
  if (!traveller?.updatedBy) return { name: null, at };

  const u: any = await User.findById(traveller.updatedBy)
    .select("firstName lastName name email")
    .lean();
  if (!u) return { name: null, at };

  const name =
    u.name ||
    [u.firstName, u.lastName].filter(Boolean).join(" ").trim() ||
    u.email ||
    null;
  return { name, at };
}

/**
 * The reporting manager's display name.
 *
 * Sent alongside the raw id because the picker that would otherwise supply
 * the label is Admin-only: an employee viewing their own profile cannot
 * fetch the candidate list (the route 403s them, correctly), so a locked
 * <select> with no options rendered its placeholder — "No reporting
 * manager" — over a manager that IS set. That is a false statement about
 * the person's own record, which is exactly what this feature must not do.
 *
 * Looked up by id AND workspaceId: a stale pointer outside this workspace
 * resolves to no name rather than reading another tenant's user.
 */
/**
 * Resolve a projectLeadId from the body (approval workflow PROJECT_LEAD,
 * §24.3 a): exactly the reporting-manager rule — a User in THIS workspace.
 * null = cleared; undefined = not supplied; error = refused.
 */
async function resolveProjectLeadId(
  workspaceId: any,
  raw: any,
): Promise<{ value?: mongoose.Types.ObjectId | null; error?: string }> {
  if (raw === undefined) return {};
  if (raw === null || String(raw).trim() === "") return { value: null };
  const id = String(raw).trim();
  if (!mongoose.Types.ObjectId.isValid(id)) return { error: "projectLeadId is not a valid id" };
  const user: any = await User.findOne({ _id: id, workspaceId }).select("_id").lean();
  if (!user) return { error: "That project lead is not a user in this workspace" };
  return { value: user._id };
}

/** The project lead's display name, looked up inside this workspace only (as describeReportingManager). */
async function describeProjectLead(traveller: any, workspaceId: any): Promise<string | null> {
  if (!traveller?.projectLeadId) return null;
  return describeReportingManager({ reportingManagerId: traveller.projectLeadId }, workspaceId);
}

async function describeReportingManager(traveller: any, workspaceId: any): Promise<string | null> {
  if (!traveller?.reportingManagerId) return null;
  const u: any = await User.findOne({ _id: traveller.reportingManagerId, workspaceId })
    .select("firstName lastName name email")
    .lean();
  if (!u) return null;
  return (
    u.name ||
    [u.firstName, u.lastName].filter(Boolean).join(" ").trim() ||
    u.email ||
    null
  );
}

/* ═════════════════════════════════════════════════════════════════════
 * DOSSIER HEADER (2026-08-11) — every figure real, every absence honest.
 *
 * The design reference's header carries four things. Only two of them have
 * a source, and this block is where that is decided ONCE rather than per
 * surface. See infra/design/traveller-profile-tabs-2026-08-11.md §7.5.
 * ═══════════════════════════════════════════════════════════════════ */

/**
 * The fields Dossier Health measures. A DECLARED list, not "every key on
 * the schema": the denominator has to be defensible, so it is the set a
 * complete dossier genuinely needs for booking and visa work.
 *
 * PAN / Aadhaar are deliberately ABSENT from it. They are gated — nobody is
 * allowed to fill them — so counting them would score every profile in
 * every workspace down for a field the platform itself refuses to accept.
 * When capture is enabled they should join this list, and not before.
 *
 * Tab 2/3/5 fields (booklet size, visas, trips) are absent for the same
 * reason: they do not exist yet, and a health score that can never reach
 * 100% is a broken gauge rather than an honest one.
 */
const DOSSIER_HEALTH_FIELDS = [
  // Identity — what a ticket and a visa form both need
  "firstName", "lastName", "dob", "gender", "nationality",
  // Contact
  "mobile", "email",
  // Passport
  "passportNo", "passportExpiry", "passportIssueCountry", "passportIssueDate",
  // Org placement
  "departmentId", "designationId", "employeeId", "reportingManagerId",
] as const;

/**
 * A real completeness calculation over fields we actually hold — the one
 * header figure that is honest by construction, because it measures OUR
 * record and claims nothing about the outside world.
 *
 * Returns the breakdown, not just the percentage: a bare "62%" invites the
 * question "of what?", and the answer has to be inspectable or the number
 * is just decoration.
 */
export function computeDossierHealth(traveller: any): {
  percent: number;
  filled: number;
  total: number;
  missing: string[];
} {
  const missing: string[] = [];
  for (const key of DOSSIER_HEALTH_FIELDS) {
    const v = traveller?.[key];
    const isFilled = v !== null && v !== undefined && String(v).trim() !== "";
    if (!isFilled) missing.push(key);
  }
  const total = DOSSIER_HEALTH_FIELDS.length;
  const filled = total - missing.length;
  return { percent: Math.round((filled / total) * 100), filled, total, missing };
}

/* ═════════════════════════════════════════════════════════════════════
 * PASSPORT & MRZ VAULT (2026-08-11, Tab 2)
 *
 * Two things, and they make very different claims:
 *
 *   1. The COMPOSED MRZ — the two TD3 lines built from the passport fields
 *      on this profile. A rendering of our own data. Presented as
 *      "generated from your details", never as verified: see
 *      utils/mrzCompose.ts's header for why a checksum panel over a
 *      self-composed MRZ is circular, and why this payload therefore
 *      carries no check-digit results at all.
 *
 *   2. The DATABASE MISMATCH CHECK — a real two-source comparison, but only
 *      when a real second source exists. That source is
 *      VisaDocument.extractedFields: an MRZ read off an uploaded passport
 *      scan on a visa application and check-digit verified before storage.
 *
 * THE THREE STATES, which are the whole point (design doc §7.2c):
 *
 *   0 sources — no typed passport AND no extraction. Render NOTHING. Not an
 *     empty panel, not "0% checked": there is no subject to say anything
 *     about.
 *   1 source — typed passport only (the overwhelmingly common case, since
 *     profile-level uploads have no extraction pipeline), or an extraction
 *     with nothing typed. Show the data, make NO match claim. One value
 *     compared to itself cannot disagree, so a "100% match" here would be a
 *     tick that can never fail.
 *   2 sources — the real comparison, with a real percentage, per field.
 *
 * The percentage is only ever computed in the 2-source branch, and
 * comparePassportSources returns null for it when nothing was comparable.
 * ═══════════════════════════════════════════════════════════════════════ */

/**
 * Find an MRZ extraction for this traveller, if one exists.
 *
 * VisaDocument is applicationId-keyed, not traveller-keyed, so the path is
 * traveller -> their VisaApplications -> documents on those applications.
 * Both queries carry workspaceId, so a stale/cross-tenant applicationId can
 * never pull another workspace's document.
 *
 * Newest first, and the first USABLE one wins: a failed extraction still
 * writes an extractedFields array (failureCategory/error), and treating
 * that as a source would render a comparison panel whose every row is
 * "not comparable" — which reads as "we checked and found nothing wrong".
 * isUsablePassportExtraction is what rejects those.
 */
async function findPassportExtractionForTraveller(travellerId: any, workspaceId: any) {
  const applications: any[] = await VisaApplication.find({
    travellerProfileId: travellerId,
    workspaceId,
  })
    .select("_id")
    .lean();
  if (!applications.length) return null;

  const documents: any[] = await VisaDocument.find({
    workspaceId,
    applicationId: { $in: applications.map((a) => a._id) },
    deletedAt: null,
    // COMPLETED = every check digit passed; NEEDS_REVIEW = it parsed but a
    // check failed. BOTH are included on purpose: a NEEDS_REVIEW extraction
    // is exactly the case where comparing against typed fields is most
    // useful, and excluding it would hide the discrepancy the reviewer is
    // there to resolve. PENDING/PROCESSING/FAILED carry no MRZ fields.
    extractionStatus: { $in: ["COMPLETED", "NEEDS_REVIEW"] },
  })
    // subjectType/subjectId are what the field-encryption plugin resolves the
    // decryption key from (models/VisaDocument.ts). A projection that keeps
    // extractedFields but drops them makes the read throw rather than hand
    // back ciphertext — so they are not optional here.
    .select("extractedFields extractionStatus extractionConfidence createdAt applicationId subjectType subjectId")
    .sort({ createdAt: -1 })
    .lean();

  for (const doc of documents) {
    const extraction = readPassportExtraction(doc.extractedFields);
    if (isUsablePassportExtraction(extraction)) {
      return {
        extraction,
        extractionStatus: doc.extractionStatus as string,
        extractionConfidence: (doc.extractionConfidence ?? null) as string | null,
        extractedAt: (doc.createdAt ?? null) as Date | null,
      };
    }
  }
  return null;
}

/**
 * The vault payload for one traveller. Shape is deliberately explicit about
 * WHY each half is or isn't there, so the client renders the reason rather
 * than inventing one.
 */
export async function resolvePassportVault(traveller: any, workspaceId: any) {
  const mrzResult = composeTD3Mrz({
    firstName: traveller?.firstName,
    middleName: traveller?.middleName,
    lastName: traveller?.lastName,
    gender: traveller?.gender,
    dob: traveller?.dob,
    nationality: traveller?.nationality,
    passportNo: traveller?.passportNo,
    passportExpiry: traveller?.passportExpiry,
    passportIssueCountry: traveller?.passportIssueCountry,
  });

  // "Typed passport" is anchored on the passport NUMBER specifically, not on
  // "any passport-ish field being filled". A profile carrying only a
  // nationality has not told us about a passport.
  const hasTypedPassport = Boolean(normStr(traveller?.passportNo));

  let extractionResult: Awaited<ReturnType<typeof findPassportExtractionForTraveller>> = null;
  try {
    extractionResult = await findPassportExtractionForTraveller(traveller?._id, workspaceId);
  } catch (err: any) {
    // A failure to LOOK for the second source must not 500 the profile
    // fetch, and must not silently downgrade to "1 source" as though we had
    // checked and found nothing — that would be the fabricated-certainty
    // failure mode this whole block exists to avoid. Left null, and the
    // sourceCount below reflects only what we actually established.
    logger.warn("[workspace.travellers] passport extraction lookup failed", {
      travellerId: String(traveller?._id ?? ""),
      error: err?.message,
    });
  }

  const sourceCount = (hasTypedPassport ? 1 : 0) + (extractionResult ? 1 : 0);

  const comparison =
    sourceCount >= 2 && extractionResult
      ? comparePassportSources(
          {
            firstName: traveller?.firstName,
            middleName: traveller?.middleName,
            lastName: traveller?.lastName,
            gender: traveller?.gender,
            dob: traveller?.dob,
            nationality: traveller?.nationality,
            passportNo: traveller?.passportNo,
            passportExpiry: traveller?.passportExpiry,
            passportIssueCountry: traveller?.passportIssueCountry,
          },
          extractionResult.extraction,
        )
      : null;

  /**
   * HOW MUCH AUTHORITY THE COMPOSED MRZ HAS EARNED (2026-08-11).
   *
   * The lines below are reconstructed from typed fields. Formatting them
   * correctly is not evidence that they are correct — a mistyped passport
   * number composes into a perfectly well-formed TD3 line with a valid
   * check digit, because the digit is computed FROM the typo. The only
   * thing that can lend these lines authority is agreement with a source we
   * did not type: the MRZ read off an uploaded passport scan.
   *
   * So the state is a fact about CORROBORATION, never about authenticity:
   *
   *   UNCORROBORATED — no scan to compare against (or nothing in it was
   *                    comparable). The default, and the honest one.
   *   CORROBORATED   — a scan exists and every field compared agrees.
   *   CONTRADICTED   — a scan exists and disagrees on at least one field.
   *
   * ZERO mismatches is the bar for CORROBORATED, deliberately not a "high
   * percentage". A percentage threshold blesses the most dangerous case
   * there is: an MRZ agreeing on seven fields but carrying the wrong
   * document number would clear an 80% bar while being worse than useless.
   * One contradicted identity field is enough to make the whole line
   * unreliable, so any mismatch lands in CONTRADICTED.
   *
   * NOTE ON VOCABULARY: this object deliberately avoids the words the MRZ
   * half is forbidden to contain (see the route test asserting no
   * verified/checks/valid/confidence key). That ban exists to stop the
   * payload making a SELF-verification claim — checking our own arithmetic.
   * Corroboration is the opposite: it is sourced entirely from the scan, so
   * it is a claim we are entitled to make. Keeping the vocabulary disjoint
   * means that guard test still passes untouched.
   */
  let corroborationState: "UNCORROBORATED" | "CORROBORATED" | "CONTRADICTED" = "UNCORROBORATED";
  if (comparison && comparison.comparedCount > 0) {
    corroborationState = comparison.mismatchedCount > 0 ? "CONTRADICTED" : "CORROBORATED";
  }

  // if/else rather than a ternary purely so the discriminated union narrows
  // cleanly on both branches.
  let mrz: Record<string, any>;
  if (mrzResult.ok) {
    mrz = {
      available: true,
      line1: mrzResult.mrz.line1,
      line2: mrzResult.mrz.line2,
      issuingState: mrzResult.mrz.issuingState,
      nationality: mrzResult.mrz.nationality,
      sex: mrzResult.mrz.sex,
      nameTruncated: mrzResult.mrz.nameTruncated,
      // The one sentence the client must render with it. Stated
      // server-side so both surfaces say the same thing and neither can
      // quietly upgrade it to a verification claim.
      basis: "Generated from the passport details on this profile.",
      corroboration: {
        state: corroborationState,
        // Counts, so the client can say "6 of 8 fields disagree" without
        // recomputing — and cannot invent a different fraction.
        comparedCount: comparison?.comparedCount ?? null,
        mismatchedCount: comparison?.mismatchedCount ?? null,
      },
    };
  } else {
    mrz = { available: false, gaps: mrzResult.gaps };
  }

  return {
    mrz,

    /**
     * THE SCAN, AS THE SOURCE OF TRUTH (2026-08-11).
     *
     * When a usable extraction exists it outranks anything composed from
     * typed fields, and the surface leads with it. What is deliberately NOT
     * here: reconstructed TD3 lines built from these values. We never store
     * the raw MRZ text a scan was read from — only the parsed fields below
     * — and composing lines from them would produce a second reconstruction
     * that LOOKS like the authentic machine-readable zone. Being closer to
     * the truth would make it more dangerous to mistake, not less. The scan
     * is therefore presented as the fields it actually gave us.
     *
     * null when no usable extraction exists, so the client has nothing to
     * lead with and falls back to the composed MRZ alone.
     */
    scan: extractionResult
      ? {
          surname: extractionResult.extraction.surname ?? null,
          givenNames: extractionResult.extraction.givenNames ?? null,
          documentNumber: extractionResult.extraction.documentNumber ?? null,
          nationality: extractionResult.extraction.nationality ?? null,
          issuingState: extractionResult.extraction.issuingState ?? null,
          dateOfBirth: extractionResult.extraction.dateOfBirth ?? null,
          sex: extractionResult.extraction.sex ?? null,
          dateOfExpiry: extractionResult.extraction.dateOfExpiry ?? null,
          extractionStatus: extractionResult.extractionStatus,
          extractedAt: extractionResult.extractedAt,
        }
      : null,

    mismatch: {
      // 0 / 1 / 2. The client renders NOTHING at 0, the data with no match
      // claim at 1, and the comparison at 2.
      sourceCount,
      hasTypedPassport,
      hasExtraction: Boolean(extractionResult),
      // Only ever populated in the 2-source case. Computing it at 1 source
      // and letting the client decide whether to show it would put the
      // honest-empty rule in the client, where the next surface would get
      // it wrong.
      comparison,
      extractionStatus: extractionResult?.extractionStatus ?? null,
      extractionConfidence: extractionResult?.extractionConfidence ?? null,
      extractedAt: extractionResult?.extractedAt ?? null,
      // The client shows this verbatim in the 0- and 1-source branches. The
      // wording never implies a check happened.
      reason:
        sourceCount >= 2
          ? null
          : sourceCount === 0
            ? "No passport details and no passport scan on file."
            : extractionResult
              ? "A passport scan has been read, but no passport details are typed on this profile to check it against."
              : "No passport scan on file to check these details against. Scans uploaded with a visa application are read automatically; documents added here aren't.",
    },
  };
}

/**
 * The header facts.
 *
 * THREE of the four are still NOT derivable, and are stated as explicit
 * nulls rather than omitted — so the client renders an honest empty instead
 * of guessing, and so the reason travels with the data. Each is a real
 * claim about a person, and inventing any of them is worse than leaving the
 * slot blank:
 *
 *   - hrStatusVerified — no HR-verification event exists for a traveller
 *     profile anywhere. The client shows the real linkage state instead of
 *     a "Verified" badge over nothing.
 *   - consularReady — a readiness VERDICT about a real person's visa.
 *     visaScoreEngine is false; the engine does not exist. Never synthesise
 *     it from "passport valid + fields filled".
 *   - forexLimit — no per-traveller forex limit exists in ANY model. Spend
 *     alone does exist (CstepForexAdvance) but is claim-scoped and
 *     CSTEP-only, so it is not shown here as though it were total travel
 *     spend. A bar needs a denominator; there isn't one.
 *
 * activeVisas IS derivable now (2026-08-11, Tab 3): it reads real
 * VisaHolding rows through summariseVisaWallet, which keeps the ONE
 * distinction this figure turns on — no rows at all still yields `null`
 * ("we don't know what this person holds"), never 0, which would assert
 * they hold no visa. Zero ACTIVE out of two RECORDED is a different, real
 * answer and does render as 0. Both come from the same summary the wallet
 * tab renders, so the header and the tab cannot disagree.
 */
export async function resolveDossierHeader(traveller: any, workspaceId: any) {
  let activeVisas: number | null = null;
  let activeVisasReason: string | null = "No visas recorded yet";
  try {
    const { summary } = await resolveVisaWallet(traveller?._id, workspaceId);
    activeVisas = summary.activeVisas;
    activeVisasReason = summary.activeVisasReason;
  } catch (err: any) {
    // A failed lookup must not 500 the profile fetch, and must not fall
    // through to 0 — which would assert "holds no visa" on the strength of
    // a database error. Left null with the honest reason.
    logger.warn("[workspace.travellers] visa holding count failed", {
      travellerId: String(traveller?._id ?? ""),
      error: err?.message,
    });
    activeVisasReason = "Couldn't read the visa wallet just now";
  }

  return {
    activeVisas,
    activeVisasReason,
    hrStatusVerified: false,
    consularReady: null as boolean | null,
    forexLimitInr: null as number | null,
    forexReason: "No travel forex limit is configured",
  };
}

/**
 * The designation's display name (and level).
 *
 * Sent for the SAME reason as reportingManagerName above: an employee's own
 * designation field is locked, and a locked <select> with no options
 * renders its placeholder — which would print "No designation" over a job
 * title that IS set. `level` rides along because the dossier header shows
 * it and it belongs to the Designation row, not to the traveller.
 *
 * Looked up by id AND workspaceId: a stale pointer outside this workspace
 * resolves to no name rather than reading another tenant's row.
 */
export async function describeDesignation(
  traveller: any,
  workspaceId: any,
): Promise<{ name: string | null; level: number | null }> {
  if (!traveller?.designationId) return { name: null, level: null };
  const d: any = await Designation.findOne({ _id: traveller.designationId, workspaceId })
    .select("name level")
    .lean();
  if (!d) return { name: null, level: null };
  return { name: d.name ?? null, level: d.level ?? null };
}

/**
 * What the client must render for PAN / Aadhaar. Sent as state rather than
 * left to the client to infer, so the UI cannot show a "stored encrypted"
 * reassurance the server would not stand behind. While `enabled` is false
 * the client disables capture and shows `message` verbatim.
 */
export function identityCaptureState() {
  const enabled = isIdentityNumberCaptureEnabled();
  return {
    enabled,
    message: enabled ? null : IDENTITY_CAPTURE_DISABLED_MESSAGE,
    /**
     * THE SEPARATE, STRONGER GATE (2026-08-11, §7.1). Sent alongside
     * `enabled` precisely so a client cannot reach for `enabled` when it
     * wants this one: capture asks "may we store the number", verification
     * asks "has an authority confirmed it belongs to this person". Flipping
     * encryption on earns the first and says NOTHING about the second.
     *
     * False unconditionally — there is no UIDAI integration in this
     * codebase, so no traveller can have been verified and no surface may
     * render a "Verified" or "UIDAI Sync" badge on any branch of any flag.
     */
    verificationAvailable: isIdentityVerificationAvailable(),
  };
}

/* ── GET / — search / list (allowlisted, masked passport) ──────────── */

router.get("/", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    const { member } = gate;

    const workspaceId = req.workspaceObjectId;
    const search = normStr(req.query.search);

    const filter: any = { workspaceId, isActive: true };
    if (search) {
      const re = new RegExp(escapeRegex(search), "i");
      filter.$or = [{ firstName: re }, { lastName: re }, { email: re }];
    }

    const role = normalizeRole(member?.role);
    const approverCanManage = role === "APPROVER" ? await getApproverCanManage(workspaceId) : true;
    const uid = actorUserId(req);
    const actorEmail = req.user?.email;

    // Allowlisted projection — never a bare passengers/traveller-shaped
    // select; leaf fields only. passportNo/createdBy/linkedMemberId are
    // selected server-side purely to compute passportMasked/canManage/
    // isClaimable, then stripped before the response row is built — the
    // caller sees only the derived booleans, never the raw ownership ids.
    const docs = await TravellerProfile.find(filter)
      .select(
        "travelerId firstName middleName lastName email mobile dob nationality passportNo createdBy linkedMemberId claimedBy departmentId tourApproverId officialUserId financeUserId " +
          // Columns picker (audit §27): org facts and a few profile fields a
          // leader can switch on. Names are resolved below; ids never leave.
          "reportingManagerId projectLeadId designationId employeeId gender passportExpiry costCenterId workLocation homeAirport",
      )
      .sort({ firstName: 1, lastName: 1 })
      .limit(100)
      .lean();

    // Department names for whatever this page happens to show. Looked up by
    // id AND workspaceId — a stale departmentId pointing outside this
    // workspace resolves to no name rather than leaking another tenant's.
    const deptIds = [...new Set((docs as any[]).map((d) => d.departmentId).filter(Boolean).map(String))];
    const deptNameById = new Map<string, string>();
    if (deptIds.length) {
      const depts = await Department.find({ _id: { $in: deptIds }, workspaceId }).select("_id name").lean();
      for (const d of depts as any[]) deptNameById.set(String(d._id), d.name);
    }

    // Reporting manager / project lead names (User ids in this workspace, the
    // same lookup as the dossier's describeReportingManager) and designation
    // names — looked up by id AND workspaceId, like departments.
    const personIds = [
      ...new Set(
        (docs as any[]).flatMap((d) => [d.reportingManagerId, d.projectLeadId]).filter(Boolean).map(String),
      ),
    ];
    const personNameById = new Map<string, string>();
    if (personIds.length) {
      const people = await User.find({ _id: { $in: personIds }, workspaceId }).select("_id firstName lastName name email").lean();
      for (const u of people as any[]) {
        const name = u.name || [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || "";
        if (name) personNameById.set(String(u._id), name);
      }
    }
    const desigIds = [...new Set((docs as any[]).map((d) => d.designationId).filter(Boolean).map(String))];
    const desigNameById = new Map<string, string>();
    if (desigIds.length) {
      const ds = await Designation.find({ _id: { $in: desigIds }, workspaceId }).select("_id name").lean();
      for (const d of ds as any[]) desigNameById.set(String(d._id), d.name);
    }
    const nameOf = (id: any) => (id ? personNameById.get(String(id)) ?? null : null);

    // The passport is always masked on this list, and so is every DOB but the
    // caller's own: a list is never logged row by row, so a Workspace Leader
    // (or staff with the identity grant) sees a full DOB by opening the
    // profile — GET /:id, one IdentityAccessLog row (services/
    // identityPiiAccess.ts). Booking autofill reads GET /:id?purpose=booking.
    const viewer = await resolveIdentityViewer(req, { member });

    const travellers = (docs as any[]).map((d) => ({
      _id: d._id,
      travelerId: d.travelerId,
      firstName: d.firstName,
      middleName: d.middleName,
      lastName: d.lastName,
      email: d.email,
      mobile: d.mobile,
      dob: identityBasisFor(viewer, d, "view") === "SELF" ? d.dob : maskDateOfBirth(d.dob),
      nationality: d.nationality,
      passportMasked: maskTailId(d.passportNo),
      departmentId: d.departmentId ? String(d.departmentId) : null,
      departmentName: d.departmentId ? deptNameById.get(String(d.departmentId)) ?? null : null,
      reportingManagerName: nameOf(d.reportingManagerId),
      projectLeadName: nameOf(d.projectLeadId),
      designationName: d.designationId ? desigNameById.get(String(d.designationId)) ?? null : null,
      employeeId: d.employeeId || null,
      gender: d.gender || null,
      passportExpiry: d.passportExpiry || null,
      costCenterId: d.costCenterId || null,
      workLocation: d.workLocation || null,
      homeAirport: d.homeAirport || null,
      canManage: ensureTravellerWriteAccess(uid, member, approverCanManage, d, "edit").ok,
      isClaimable: canClaimTraveller(actorEmail, member?._id, d),
      // Linked to a login (audit §27). A boolean only — never the login id.
      isLinked: !!d.claimedBy,
      // CSTEP Phase 5 (+ three-person mapping addition) — not sensitive (org
      // routing facts, not PII); the controls to CHANGE these stay
      // isCstepAdmin-gated on the dedicated PATCH /:id/tour-approver route
      // regardless of who can see this.
      tourApproverId: d.tourApproverId ? String(d.tourApproverId) : null,
      officialUserId: d.officialUserId ? String(d.officialUserId) : null,
      financeUserId: d.financeUserId ? String(d.financeUserId) : null,
    }));

    const capabilities = {
      canCreate: ensureTravellerWriteAccess(uid, member, approverCanManage, null, "create").ok,
      canBulkImport: ensureTravellerWriteAccess(uid, member, approverCanManage, null, "bulk").ok,
      // "Link to login" — the same gate PATCH /:id/link-member applies.
      canLinkLogin: await mayLinkLogins(req, member),
      // The Project Lead column is offered only where the approval workflow
      // routes by project lead, or a profile already has one (as the form).
      showProjectLead: (docs as any[]).some((d) => d.projectLeadId) || (await projectLeadInUse(workspaceId)),
    };

    res.json({ ok: true, travellers, capabilities });
  } catch (err: any) {
    console.error("[workspace.travellers GET list]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── GET /tour-approver-candidates — CSTEP Admin only: lightweight list of
 * workspace users. Originally just the Tour Approver picker (CSTEP Phase 5);
 * the three-person-mapping addition reuses this SAME list for all three
 * mapping columns (Approver/Official user/Finance user) — any workspace
 * user is a valid candidate for any slot, so one candidate list suffices.
 * Registered ahead of GET /:id — same HTTP method and single path segment,
 * so it must come first or Express would match "tour-approver-candidates"
 * as an :id. */

// CSTEP's own routing concept — only meaningful where the workspace has
// CSTEP switched on, so both mapping routes sit behind the same feature
// gate as /api/cstep itself (a leader of a non-CSTEP tenant otherwise
// saw and could set Approver/Official/Finance slots that nothing reads).
router.get("/tour-approver-candidates", requireFeature("cstepEnabled"), async (req: any, res: any) => {
  try {
    if (!isCstepAdmin(req)) {
      return res.status(403).json({ error: "Only a CSTEP Admin can view Tour Approver candidates" });
    }
    if (!requireWorkspaceContext(req, res)) return;

    const users = await User.find({ workspaceId: req.workspaceObjectId, ...activeUserFilter() })
      .select("firstName lastName name email")
      .sort({ firstName: 1, lastName: 1 })
      .lean();

    const candidates = (users as any[]).map((u) => ({
      _id: u._id,
      name: u.name || [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || "Unnamed",
      email: u.email,
    }));

    res.json({ ok: true, candidates });
  } catch (err: any) {
    console.error("[workspace.travellers GET tour-approver-candidates]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /me — the caller's OWN profile. The self-profile surface's binding.
 *
 * Bound to resolveMyTravellerProfiles — the SAME strict claimedBy === caller
 * resolve GET /api/visa/travellers/me already uses, imported rather than
 * restated, so "who the visa flow thinks you are" and "whose profile the
 * portal edits" can never disagree. That resolver deliberately refuses to
 * guess when a caller has claimed more than one profile (the same person
 * legitimately can, via a bulk import plus a self-add) and hands both back
 * for them to choose between — picking one silently would edit the wrong
 * passport.
 *
 * Registered AHEAD of GET /:id: same method, same single path segment, so
 * Express would otherwise match "me" as a traveller id.
 *
 * Returns the FULL document, not the thin shape visa's /me returns — this
 * is an edit surface, and the "never mask a read that feeds a form" rule
 * applies. It is the caller's own record either way.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/me", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    const { member } = gate;

    const workspaceId = req.workspaceObjectId;
    const uid = actorUserId(req);
    if (!uid) {
      // No resolvable User id means claimedBy can never match — say so
      // cleanly rather than running a query keyed on undefined.
      return res.json({ ok: true, resolved: false, reason: "none", travellers: [] });
    }

    const role = normalizeRole(member?.role);
    const approverCanManage = role === "APPROVER" ? await getApproverCanManage(workspaceId) : true;

    // canCreateSelf drives the "Set up your profile" branch. A REQUESTER
    // with no claimed profile is exactly who that branch exists for; asking
    // the same gate POST / will apply means the button never appears where
    // the create would be refused.
    const selfCreateGate = await ensureRequesterMayCreateSelf(workspaceId, member, uid, true);
    const capabilities = {
      canCreateSelf:
        selfCreateGate.ok &&
        ensureTravellerWriteAccess(uid, member, approverCanManage, null, "create").ok,
    };

    const result = await resolveMyTravellerProfiles(workspaceId, uid);
    if (!result.resolved) {
      return res.json({
        ok: true,
        ...result,
        capabilities,
        identityCapture: identityCaptureState(),
        // My Profile's set-up form (audit §27): what this role may set at
        // create — the same list POST / checks — and the Work Email the
        // server will give the profile, shown read-only.
        createEditableFields: [...editableFieldsForRole(member, approverCanManage), ...CREATE_ONLY_SELF_SETTABLE],
        loginEmail: member ? await loginEmailOf(req, uid) : "",
      });
    }

    // resolveMyTravellerProfiles returns the identity-shaped projection.
    // Re-read the full document for the form — same "the caller's own
    // record, unmasked, complete" posture, and the only place the new
    // fields (employeeId, reportingManagerId, pan/aadhaar) can come from.
    const traveller: any = await TravellerProfile.findOne({
      _id: (result as any).traveller.id,
      workspaceId,
    }).lean();
    if (!traveller) {
      return res.json({ ok: true, resolved: false, reason: "none", travellers: [], capabilities, identityCapture: identityCaptureState() });
    }

    const canManage = ensureTravellerWriteAccess(uid, member, approverCanManage, traveller, "edit").ok;

    res.json({
      ok: true,
      resolved: true,
      traveller,
      canManage,
      editableFields: canManage ? editableFieldsForRole(member, approverCanManage) : [],
      lastEditedBy: await describeLastEditor(traveller),
      reportingManagerName: await describeReportingManager(traveller, workspaceId),
      projectLeadName: await describeProjectLead(traveller, workspaceId),
      projectLeadInUse: !!traveller?.projectLeadId || (await projectLeadInUse(workspaceId)),
      designation: await describeDesignation(traveller, workspaceId),
      dossierHealth: computeDossierHealth(traveller),
      header: await resolveDossierHeader(traveller, workspaceId),
      capabilities,
      identityCapture: identityCaptureState(),
      passportVault: await resolvePassportVault(traveller, workspaceId),
      // MANDATORY-ON-SELF-SURFACE (design doc §2.2). Computed server-side so
      // the prompt and the matrix agree, but deliberately NOT enforced as a
      // 400: every other create path legitimately produces a profile
      // without these (SBT auto-capture has no gender for hotels, a bulk
      // row can leave the cell blank, the compact visa modal asks for six
      // fields). A prompt on the surface that asks the person who knows the
      // answer is the right place for this; a server rejection would just
      // break three unrelated flows.
      missingMandatory: [
        ...(normStr(traveller.mobile) ? [] : ["mobile"]),
        ...(normStr(traveller.gender) ? [] : ["gender"]),
      ],
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET me]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ─────────────────────────────────────────────────────────────────────
 * GET /reporting-manager-candidates — workspace users, for the Admin-only
 * reporting-manager picker.
 *
 * Deliberately NOT /tour-approver-candidates, which looks like the same
 * list: that one is isCstepAdmin-gated (SUPERADMIN/ADMIN/HR) because it
 * feeds the CSTEP routing slots, a different authority from traveller
 * management. This one is gated on the field allowlist itself — if you
 * cannot set reportingManagerId you have no use for its candidate list —
 * so the picker and the write it feeds can never come apart.
 *
 * Registered ahead of GET /:id for the same reason as /me.
 * ───────────────────────────────────────────────────────────────────── */
router.get("/reporting-manager-candidates", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    const { member } = gate;

    const workspaceId = req.workspaceObjectId;
    const role = normalizeRole(member?.role);
    const approverCanManage = role === "APPROVER" ? await getApproverCanManage(workspaceId) : true;
    if (!editableFieldsForRole(member, approverCanManage).includes("reportingManagerId")) {
      return res.status(403).json({ error: "Only a workspace leader can set a reporting manager" });
    }

    const users = await User.find({ workspaceId, ...activeUserFilter() })
      .select("firstName lastName name email")
      .sort({ firstName: 1, lastName: 1 })
      .lean();

    const candidates = (users as any[]).map((u) => ({
      _id: String(u._id),
      name: u.name || [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || "Unnamed",
      email: u.email,
    }));

    res.json({ ok: true, candidates, projectLeadInUse: await projectLeadInUse(workspaceId) });
  } catch (err: any) {
    console.error("[workspace.travellers GET reporting-manager-candidates]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═════════════════════════════════════════════════════════════════════
 * DESIGNATIONS (2026-08-11, dossier Tab 1)
 *
 * A CUSTOMER-FACING pair over the EXISTING workspace-scoped Designation
 * collection — not a new model, and not a second source of truth.
 *
 * Why these exist at all: master-data's own GET/POST /designations are
 * gated on isHrAdmin (SUPERADMIN/ADMIN/HR), which no customer
 * WORKSPACE_LEADER holds, and nothing on that path creates rows for a
 * customer workspace. Referencing Designation without these routes would
 * have given every customer leader a permanently empty, unfillable picker.
 * Decision recorded 2026-08-11; see infra/design/traveller-profile-tabs-2026-08-11.md §9.
 *
 * Deliberately NOT a widening of the master-data route's RBAC: that router
 * serves the HRMS staff population and changing its gate would hand
 * customer leaders an HRMS surface. Same collection, second door, each with
 * the gate its own population needs.
 *
 * Shaped exactly like the departments pair below it — same leader-only
 * gate, same case-insensitive dedupe, same reactivate-don't-duplicate
 * behaviour, same note-explaining-what-happened response. A second pattern
 * for the same job is how the two drift.
 * ═══════════════════════════════════════════════════════════════════ */

async function findDesignationsByName(workspaceId: any, name: string) {
  const rows = await Designation.find({
    workspaceId,
    name: { $regex: `^${escapeRegex(name.trim())}$`, $options: "i" },
  })
    .select("_id name isActive")
    .lean();
  return (rows as any[]).sort((a, b) => {
    const activeA = a.isActive === false ? 1 : 0;
    const activeB = b.isActive === false ? 1 : 0;
    if (activeA !== activeB) return activeA - activeB;
    return String(a.name).localeCompare(String(b.name));
  });
}

/**
 * null = explicitly cleared; undefined = not supplied; string = error.
 * Same tenant-safety shape as resolveDepartmentId below: the workspace is
 * IN the query, so another tenant's Designation._id cannot stick.
 */
async function resolveDesignationId(
  workspaceId: any,
  raw: any,
): Promise<{ value?: mongoose.Types.ObjectId | null; error?: string }> {
  if (raw === undefined) return {};
  if (raw === null || String(raw).trim() === "") return { value: null };

  const id = String(raw).trim();
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return { error: "designationId is not a valid id" };
  }
  const found: any = await Designation.findOne({ _id: id, workspaceId }).select("_id").lean();
  if (!found) return { error: "That designation does not belong to this workspace" };
  return { value: found._id };
}

/* ── GET /designations — picker data ─────────────────────────────────── */

router.get("/designations", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;

    const designations = await Designation.find({
      workspaceId: req.workspaceObjectId,
      isActive: true,
    })
      .select("_id name level")
      .sort({ level: 1, name: 1 })
      .lean();

    res.json({
      ok: true,
      designations: (designations as any[]).map((d) => ({
        id: String(d._id),
        name: d.name,
        level: d.level ?? null,
      })),
      // Advisory only, same as canManageDepartments — the write route
      // re-derives its own decision and never trusts this.
      capabilities: { canManageDesignations: isWorkspaceLeaderActor(req, gate.member) },
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET designations]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /designations — create (dedupes, reactivates) ──────────────── */

router.post("/designations", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    if (!isWorkspaceLeaderActor(req, gate.member)) {
      return res.status(403).json({ error: "Only a workspace leader can manage designations" });
    }
    const workspaceId = req.workspaceObjectId;

    const name = normStr(req.body?.name);
    if (!name) return res.status(400).json({ error: "Designation name is required" });
    if (name.length > 80) {
      return res.status(400).json({ error: "Designation name is too long (max 80 characters)" });
    }

    const matches = await findDesignationsByName(workspaceId, name);
    const active = matches.find((m) => m.isActive !== false);
    if (active) {
      return res.json({
        ok: true,
        created: false,
        reactivated: false,
        note: `“${active.name}” already exists — selected it for you.`,
        designation: { id: String(active._id), name: active.name },
      });
    }

    const inactive = matches[0];
    if (inactive) {
      await Designation.updateOne({ _id: inactive._id, workspaceId }, { $set: { isActive: true } });
      return res.json({
        ok: true,
        created: false,
        reactivated: true,
        note: `“${inactive.name}” existed but was deactivated — reactivated it.`,
        designation: { id: String(inactive._id), name: inactive.name },
      });
    }

    const created: any = await Designation.create({
      workspaceId,
      name,
      isActive: true,
      createdBy: actorUserId(req) || undefined,
    });
    res.status(201).json({
      ok: true,
      created: true,
      reactivated: false,
      designation: { id: String(created._id), name: created.name },
    });
  } catch (err: any) {
    // The model's unique {workspaceId, name} index is the last line of
    // defence if two leaders add the same name at once.
    if (err?.code === 11000) {
      return res.status(409).json({ error: "That designation was just created by someone else. Refresh and pick it." });
    }
    console.error("[workspace.travellers POST designations]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Department resolution ────────────────────────────────────────────
 *
 * TENANT SAFETY, stated once and used by every write path below (create,
 * edit, bulk import): a department is only ever looked up with BOTH the id
 * (or name) AND this request's own workspaceId in the same filter. There
 * is no code path that resolves a name globally and checks the workspace
 * afterwards — the check IS the query, so a caller cannot pass another
 * tenant's Department._id and have it stick.
 *
 * Department is scoped by workspaceId -> CustomerWorkspace, exactly like
 * TravellerProfile, so req.workspaceObjectId is the correct key for both
 * with no translation.
 * ─────────────────────────────────────────────────────────────────────── */

/** null = explicitly cleared; undefined = not supplied; string = error. */
async function resolveDepartmentId(
  workspaceId: any,
  raw: any,
): Promise<{ value?: mongoose.Types.ObjectId | null; error?: string }> {
  if (raw === undefined) return {};
  // "" / null both mean "no department", which is a valid state.
  if (raw === null || String(raw).trim() === "") return { value: null };

  const id = String(raw).trim();
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return { error: "departmentId is not a valid id" };
  }
  const dept = await Department.findOne({ _id: id, workspaceId, isActive: true })
    .select("_id")
    .lean();
  if (!dept) {
    // Same message whether the department belongs to another workspace, is
    // inactive, or does not exist — a caller probing ids must not be able
    // to tell another tenant's real id from a made-up one.
    return { error: "Unknown department for this workspace" };
  }
  return { value: (dept as any)._id };
}

/**
 * Bulk import's name -> id resolution. Case-insensitive EXACT match (never
 * a prefix or fuzzy match — "Sales" must not silently land in "Sales
 * Development"), anchored and regex-escaped, scoped to this workspace.
 *
 * Returns the whole map up front so an import of 500 rows runs ONE query
 * rather than one per row, and so an unknown name is detectable before any
 * row is written.
 */
async function loadDepartmentsByLowerName(workspaceId: any): Promise<Map<string, any>> {
  const rows = await Department.find({ workspaceId, isActive: true })
    .select("_id name")
    .lean();
  const byName = new Map<string, any>();
  for (const d of rows as any[]) {
    const key = String(d.name || "").trim().toLowerCase();
    if (!key) continue;
    // The unique index is on the EXACT name, so "Sales" and "sales" can
    // both exist in one workspace even though none do today. If that ever
    // happens the name is genuinely ambiguous and the import must say so
    // rather than pick one — marked here, reported per row below.
    if (byName.has(key)) byName.set(key, { ambiguous: true, name: d.name });
    else byName.set(key, d);
  }
  return byName;
}

/* ── GET /departments — the dropdown's option list ─────────────────────
 *
 * MUST stay above GET /:id or Express matches "departments" as an :id.
 *
 * Why not reuse GET /master-data/departments: that route is gated on
 * isHrAdmin (ADMIN/SUPERADMIN/HR/HR_ADMIN/MANAGER), so the very people who
 * fill this form — a customer WORKSPACE_LEADER or REQUESTER — get a 403
 * from it. It also computes a User-headcount aggregate this dropdown has
 * no use for. This is the same collection, read at the access level the
 * traveller form actually runs at, projected to the two fields a <select>
 * needs. Read-only: nothing here can create a department.
 * ─────────────────────────────────────────────────────────────────────── */

router.get("/departments", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;

    const departments = await Department.find({
      workspaceId: req.workspaceObjectId,
      isActive: true,
    })
      .select("_id name")
      .sort({ name: 1 })
      .lean();

    res.json({
      ok: true,
      departments: (departments as any[]).map((d) => ({ id: String(d._id), name: d.name })),
      // Drives the inline "+ Add department" control. Advisory only — every
      // write route below re-derives the same decision independently and
      // never trusts this, matching how canCreate/canManage already work on
      // the traveller list.
      capabilities: { canManageDepartments: isWorkspaceLeaderActor(req, gate.member) },
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET departments]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── Department MANAGEMENT (2026-08-09) ───────────────────────────────
 *
 * GATE SPLIT, and it is not the same gate as the picker above:
 *
 *   PICK an existing department — anyone who can add a traveller. Per
 *     ensureTravellerWriteAccess, `action: "create"` returns ok
 *     UNCONDITIONALLY for any active member, so that is WORKSPACE_LEADER,
 *     APPROVER *and* REQUESTER. (canApproverManageTravellers gates an
 *     APPROVER's edit/delete/bulk, never create.) Hence GET /departments
 *     stays on requireActiveMember alone.
 *   CREATE / RENAME / DEACTIVATE / DELETE — WORKSPACE_LEADER only, via the
 *     isOrgScope dual-check. A REQUESTER or APPROVER who can happily pick
 *     a department gets a 403 from every route below.
 *
 * Every query carries workspaceId in the same filter as the id — the check
 * IS the query, so no route here can read or mutate another tenant's
 * Department row. There is no findById-then-compare anywhere.
 * ─────────────────────────────────────────────────────────────────────── */

/**
 * The same dual-check routes/visa.ts's resolveVisaRequestsFilter uses to
 * grant ORG scope:
 *
 *     rolesNorm.includes("WORKSPACELEADER") || memberRole === "WORKSPACE_LEADER"
 *
 * Both halves are load-bearing — accounts exist with a CustomerMember row
 * at WORKSPACE_LEADER but no matching roles[] entry, and the promote flow
 * writes roles[] before a member row is guaranteed. Kept identical so a
 * leader who sees the org-wide roster is exactly the leader who can edit
 * the departments it groups by.
 *
 * member === null is the SUPERADMIN path requireActiveMember already
 * verified — same bypass ensureTravellerWriteAccess grants it.
 */
function isWorkspaceLeaderActor(req: any, member: any | null): boolean {
  if (!member) return true; // SUPERADMIN
  const roles: any[] = Array.isArray(req.user?.roles) ? req.user.roles : [];
  const hasRole = roles.some(
    (r) => String(r).toUpperCase().replace(/[^A-Z]/g, "") === "WORKSPACELEADER",
  );
  if (hasRole) return true;
  return normalizeRole(member.role) === "WORKSPACE_LEADER";
}

/**
 * Who may link a traveller profile to a login: a Workspace Leader (SUPERADMIN
 * included) or a staff member with the visa-ops write grant. One function for
 * the route, the candidate list and the list's capability flag (audit §27).
 */
async function mayLinkLogins(req: any, member: any | null): Promise<boolean> {
  if (isWorkspaceLeaderActor(req, member)) return true;
  return actorHasVisaOpsWriteGrant(req);
}

/* ─────────────────────────────────────────────────────────────────────
 * GET /link-candidates — the people a profile can be linked to: this
 * company's active members who have a login. Feeds the Travellers list's
 * "Link to login" control (audit §27). Same gate as PATCH /:id/link-member.
 * Registered ahead of GET /:id (one path segment, same method).
 * ───────────────────────────────────────────────────────────────────── */
router.get("/link-candidates", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    if (!(await mayLinkLogins(req, gate.member))) {
      return res.status(403).json({ error: "Only a workspace leader or visa ops can link a traveller to a login" });
    }
    const workspaceId = req.workspaceObjectId;
    const customerId = String(req.workspace?.customerId || "");
    const members: any[] = await CustomerMember.find({ customerId, isActive: true })
      .select("_id email name travelerId")
      .sort({ name: 1, email: 1 })
      .limit(500)
      .lean();
    const emails = members.map((m) => normalizeEmail(m.email)).filter(Boolean);
    const users: any[] = emails.length
      ? await User.find({ email: { $in: emails } }).select("_id email name firstName lastName").lean()
      : [];
    const userByEmail = new Map(users.map((u) => [normalizeEmail(u.email), u]));
    const claimed = new Set(
      (
        await TravellerProfile.find({ workspaceId, isActive: true, claimedBy: { $in: users.map((u) => u._id) } })
          .select("claimedBy")
          .lean()
      ).map((p: any) => String(p.claimedBy)),
    );
    const candidates = members
      .map((m) => {
        const u = userByEmail.get(normalizeEmail(m.email));
        if (!u) return null;
        const name = normStr(m.name) || [u.firstName, u.lastName].filter(Boolean).join(" ") || normStr(u.name);
        return {
          memberId: String(m._id),
          name,
          email: normalizeEmail(m.email),
          travelerId: m.travelerId || null,
          hasProfile: claimed.has(String(u._id)),
        };
      })
      .filter(Boolean);
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, candidates });
  } catch (err: any) {
    console.error("[workspace.travellers GET link-candidates]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/** Gate + workspace context for every department WRITE route. */
async function requireDepartmentManager(
  req: any,
  res: any,
): Promise<{ workspaceId: any } | null> {
  const gate = await requireActiveMember(req, res);
  if (!gate) return null;
  if (!requireWorkspaceContext(req, res)) return null;
  if (!isWorkspaceLeaderActor(req, gate.member)) {
    res.status(403).json({ error: "Only a workspace leader can manage departments" });
    return null;
  }
  return { workspaceId: req.workspaceObjectId };
}

/**
 * Case-insensitive name lookup within ONE workspace.
 *
 * Stricter than the database: the unique index is { workspaceId, name } on
 * the EXACT name, so "Sales" and "sales" can legally coexist. Deduping
 * case-insensitively at this layer is what stops a leader creating that
 * pair by accident. Because the index permits it, more than one row can
 * match — so this returns them ordered deterministically (exact-case
 * first, then active, then by name) rather than letting findOne pick an
 * arbitrary one.
 */
async function findDepartmentsByName(workspaceId: any, name: string, excludeId?: string) {
  const filter: any = {
    workspaceId,
    name: { $regex: `^${escapeRegex(name.trim())}$`, $options: "i" },
  };
  if (excludeId) filter._id = { $ne: excludeId };
  const rows = await Department.find(filter).select("_id name isActive").lean();
  return (rows as any[]).sort((a, b) => {
    const exactA = a.name === name.trim() ? 0 : 1;
    const exactB = b.name === name.trim() ? 0 : 1;
    if (exactA !== exactB) return exactA - exactB;
    const activeA = a.isActive === false ? 1 : 0;
    const activeB = b.isActive === false ? 1 : 0;
    if (activeA !== activeB) return activeA - activeB;
    return String(a.name).localeCompare(String(b.name));
  });
}

/**
 * How many travellers still point at this department.
 *
 * DELIBERATELY NOT filtered by isActive. A soft-deleted traveller
 * (isActive:false — there are such rows in production) still carries its
 * departmentId, so counting only active travellers would clear a hard
 * delete that leaves those references dangling. "Never orphan a reference"
 * means every reference, including the ones on rows the UI hides.
 */
function countTravellersInDepartment(workspaceId: any, departmentId: any): Promise<number> {
  return TravellerProfile.countDocuments({ workspaceId, departmentId });
}

/* ── GET /departments/manage — the Manage panel's list ─────────────────
 * Active AND inactive, each with its live traveller count so the panel can
 * show what a delete would block on before the leader clicks it.
 * Registered above /departments/:id — different verb, but kept adjacent so
 * the ordering rule stays obvious. */

router.get("/departments/manage", async (req: any, res: any) => {
  try {
    const gate = await requireDepartmentManager(req, res);
    if (!gate) return;
    const { workspaceId } = gate;

    const departments = await Department.find({ workspaceId })
      .select("_id name isActive")
      .sort({ name: 1 })
      .lean();

    // One grouped count for the whole panel rather than N countDocuments.
    const counts = await TravellerProfile.aggregate([
      { $match: { workspaceId, departmentId: { $ne: null } } },
      { $group: { _id: "$departmentId", n: { $sum: 1 } } },
    ]);
    const countById = new Map(counts.map((c: any) => [String(c._id), c.n]));

    res.json({
      ok: true,
      departments: (departments as any[]).map((d) => ({
        id: String(d._id),
        name: d.name,
        isActive: d.isActive !== false,
        travellerCount: countById.get(String(d._id)) || 0,
      })),
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET departments/manage]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /departments — inline "+ Add department" ─────────────────────
 *
 * NON-DUPLICATING by construction, and reactivation is REQUIRED rather
 * than merely tidy: the unique index { workspaceId, name } has NO partial
 * filter excluding inactive rows, so inserting a second row carrying a
 * deactivated department's name throws E11000. "Create" for a name that
 * exists-but-inactive can therefore only ever mean "bring that one back".
 *
 * Three outcomes, all 200 — the control's job is to leave the leader with
 * the right department selected, not to argue about which verb happened:
 *   created:true                  a genuinely new row
 *   reactivated:true              an inactive row flipped back on
 *   created/reactivated both false  it already existed and is active; the
 *                                 existing row is returned so the UI
 *                                 selects it instead of making a twin
 * `note` carries the one-line explanation for the last two.
 *
 * This is the DELIBERATE, single, leader-initiated path. Bulk import still
 * rejects unknown names outright and never reaches here — a considered
 * click is controlled and deduped; a CSV typo is not.
 * ─────────────────────────────────────────────────────────────────────── */

router.post("/departments", async (req: any, res: any) => {
  try {
    const gate = await requireDepartmentManager(req, res);
    if (!gate) return;
    const { workspaceId } = gate;

    const name = normStr(req.body?.name);
    if (!name) return res.status(400).json({ error: "Department name is required" });
    if (name.length > 80) return res.status(400).json({ error: "Department name is too long (max 80 characters)" });

    const matches = await findDepartmentsByName(workspaceId, name);
    const active = matches.find((m) => m.isActive !== false);
    if (active) {
      return res.json({
        ok: true,
        created: false,
        reactivated: false,
        note: `“${active.name}” already exists — selected it for you.`,
        department: { id: String(active._id), name: active.name },
      });
    }

    const inactive = matches[0];
    if (inactive) {
      await Department.updateOne({ _id: inactive._id, workspaceId }, { $set: { isActive: true } });
      return res.json({
        ok: true,
        created: false,
        reactivated: true,
        note: `“${inactive.name}” existed but was deactivated — reactivated it.`,
        department: { id: String(inactive._id), name: inactive.name },
      });
    }

    const created: any = await Department.create({
      workspaceId,
      name,
      isActive: true,
      createdBy: actorUserId(req) || undefined,
    });
    res.status(201).json({
      ok: true,
      created: true,
      reactivated: false,
      department: { id: String(created._id), name: created.name },
    });
  } catch (err: any) {
    // The unique index is the last line of defence if two leaders add the
    // same name at once — the app-level dedupe above can race.
    if (err?.code === 11000) {
      return res.status(409).json({ error: "That department was just created by someone else. Refresh and pick it." });
    }
    console.error("[workspace.travellers POST departments]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── PATCH /departments/:id — rename and/or (de)activate ───────────────
 *
 * RENAME needs no data migration: travellers reference departmentId, never
 * the name, so every assigned traveller follows automatically. That is the
 * whole reason the reference was modelled as an id (see
 * TravellerProfile.departmentId's own note on the HRMS name-string
 * pattern this deliberately does not copy).
 *
 * DEACTIVATE removes it from the picker (GET /departments filters
 * isActive:true) while every assigned traveller KEEPS its reference —
 * nothing is unset, and reactivating restores the status quo exactly.
 * ─────────────────────────────────────────────────────────────────────── */

router.patch("/departments/:id", async (req: any, res: any) => {
  try {
    const gate = await requireDepartmentManager(req, res);
    if (!gate) return;
    const { workspaceId } = gate;

    const dept: any = await Department.findOne({ _id: req.params.id, workspaceId });
    if (!dept) return res.status(404).json({ error: "Department not found" });

    const body = req.body || {};

    if ("name" in body) {
      const name = normStr(body.name);
      if (!name) return res.status(400).json({ error: "Department name is required" });
      if (name.length > 80) return res.status(400).json({ error: "Department name is too long (max 80 characters)" });
      const clash = await findDepartmentsByName(workspaceId, name, String(dept._id));
      if (clash.length) {
        return res.status(409).json({
          error: `Another department is already called “${clash[0].name}”${
            clash[0].isActive === false ? " (deactivated)" : ""
          }.`,
        });
      }
      dept.name = name;
    }

    if ("isActive" in body) dept.isActive = body.isActive !== false;

    await dept.save();
    res.json({
      ok: true,
      department: { id: String(dept._id), name: dept.name, isActive: dept.isActive !== false },
    });
  } catch (err: any) {
    if (err?.code === 11000) {
      return res.status(409).json({ error: "Another department already has that name." });
    }
    console.error("[workspace.travellers PATCH departments]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── DELETE /departments/:id — hard delete, guarded ────────────────────
 * Permitted ONLY at zero references. Anything else is a 400 naming the
 * count, because the alternative (delete anyway) leaves travellers
 * pointing at a row that no longer exists, which the roster then renders
 * as an un-named group. Deactivate is the answer for a department that is
 * finished but still has history. */

router.delete("/departments/:id", async (req: any, res: any) => {
  try {
    const gate = await requireDepartmentManager(req, res);
    if (!gate) return;
    const { workspaceId } = gate;

    const dept: any = await Department.findOne({ _id: req.params.id, workspaceId }).select("_id name").lean();
    if (!dept) return res.status(404).json({ error: "Department not found" });

    const travellerCount = await countTravellersInDepartment(workspaceId, dept._id);
    if (travellerCount > 0) {
      return res.status(400).json({
        error: `“${dept.name}” still has ${travellerCount} traveller${
          travellerCount === 1 ? "" : "s"
        } assigned — reassign ${travellerCount === 1 ? "that traveller" : `those ${travellerCount} travellers`} first, or deactivate it instead.`,
        travellerCount,
      });
    }

    await Department.deleteOne({ _id: dept._id, workspaceId });
    res.json({ ok: true, deleted: true, id: String(dept._id) });
  } catch (err: any) {
    console.error("[workspace.travellers DELETE departments]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── GET /:id — full detail (unmasked; feeds edit form + booking autofill) */

router.get("/:id", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    const { member } = gate;

    const workspaceId = req.workspaceObjectId;
    const traveller: any = await TravellerProfile.findOne({ _id: req.params.id, workspaceId }).lean();
    if (!traveller) return res.status(404).json({ error: "Traveller not found" });

    const role = normalizeRole(member?.role);
    const approverCanManage = role === "APPROVER" ? await getApproverCanManage(workspaceId) : true;
    const uid = actorUserId(req);
    const canManage = ensureTravellerWriteAccess(uid, member, approverCanManage, traveller, "edit").ok;

    // Full passport number + DOB only under the rule in
    // services/identityPiiAccess.ts. The SBT passenger / hotel guest autofill
    // asks with ?purpose=booking: the one read on which an SBT booker
    // (L2 / BOTH) is entitled to a colleague's full identity.
    const viewer = await resolveIdentityViewer(req, { member });
    const purpose = String(req.query?.purpose || "") === "booking" ? "booking" : "view";
    const released = await releaseTravellerIdentity(viewer, traveller, {
      surface:
        purpose === "booking"
          ? "GET /api/workspace/travellers/:id (booking autofill)"
          : "GET /api/workspace/travellers/:id",
      purpose,
      workspaceId,
    });
    const vault = await resolvePassportVault(traveller, workspaceId);

    res.json({
      ok: true,
      traveller: released.traveller,
      // true = passportNo / dob in `traveller` are masks, not values. The edit
      // form leaves them unchanged; the booking autofill asks for them instead.
      identityWithheld: released.withheld,
      canManage,
      isClaimable: canClaimTraveller(req.user?.email, member?._id, traveller),
      // The server's OWN allowlist, handed to the client so the form locks
      // exactly the fields the server would refuse — one source of truth for
      // the matrix instead of a client copy that drifts. Empty when the row
      // gate already said no, so a read-only viewer never renders an
      // editable field it could not save. The per-diem keys ride along for a
      // CSTEP Admin only (see PER_DIEM_RATE_FIELDS).
      editableFields: canManage
        ? [...editableFieldsForRole(member, approverCanManage), ...(await perDiemEditableFields(req, workspaceId))]
        : [],
      lastEditedBy: await describeLastEditor(traveller),
      reportingManagerName: await describeReportingManager(traveller, workspaceId),
      projectLeadName: await describeProjectLead(traveller, workspaceId),
      projectLeadInUse: !!traveller?.projectLeadId || (await projectLeadInUse(workspaceId)),
      designation: await describeDesignation(traveller, workspaceId),
      dossierHealth: computeDossierHealth(traveller),
      header: await resolveDossierHeader(traveller, workspaceId),
      identityCapture: identityCaptureState(),
      // Tab 2. Same payload on both detail surfaces (this and GET /me) —
      // the admin dossier and the employee's own profile are one record and
      // must not disagree about what has been checked.
      passportVault: released.basis ? vault : withholdIdentityDeep(vault),
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET one]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST / — create ────────────────────────────────────────────────── */

router.post("/", async (req: any, res: any) => {
  let cstepEmployeeId = ""; // for the duplicate-key message below
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    const { member } = gate;

    const uid = actorUserId(req);
    const writeGate = ensureTravellerWriteAccess(uid, member, true, null, "create");
    if (!writeGate.ok) return res.status((writeGate as any).status).json({ error: (writeGate as any).error });

    const workspaceId = req.workspaceObjectId;
    const customerId = req.workspace?.customerId;
    const role = normalizeRole(member?.role);
    const body = req.body || {};

    // Nothing is stored yet, so a masked passport / DOB stands for nothing.
    const maskedRefused = stripMaskedIdentityFromBody(body, null);
    if (maskedRefused.length) {
      return res.status(400).json({ error: MASKED_IDENTITY_REFUSED(maskedRefused), fields: maskedRefused });
    }

    // SELF CREATE (audit §27): a profile someone makes for themselves, in any
    // role. A REQUESTER can only ever create themselves; anyone else is
    // creating themselves when My Profile's set-up says so (forSelf) or the
    // Work Email typed is their own login's. A self profile is linked to the
    // login, takes the login's email and the member's traveller id, and there
    // is only one per person.
    const loginEmail = member ? await loginEmailOf(req, uid) : "";
    const typedEmail = normalizeEmail(body.email);
    const isSelfCreate =
      !!member &&
      (role === "REQUESTER" || body.forSelf === true || (!!typedEmail && !!loginEmail && typedEmail === loginEmail));
    delete body.forSelf;

    // ACT-FOR CONTROL 2 — a REQUESTER may only create themselves, and only
    // once; so may anyone creating themselves. Checked before any validation
    // or the travelerId mint, so a refused create consumes nothing.
    const selfGate = await ensureRequesterMayCreateSelf(workspaceId, member, uid, isSelfCreate);
    if (!selfGate.ok) {
      return res.status((selfGate as any).status).json({ error: (selfGate as any).error });
    }
    const isRequesterSelfCreate = !!member && role === "REQUESTER";
    // The self profile's Work Email is the login's, whatever the form sent.
    if (isSelfCreate && loginEmail) body.email = loginEmail;
    const firstName = normStr(body.firstName);
    const lastName = normStr(body.lastName);
    if (!firstName || !lastName) {
      return res.status(400).json({ error: "firstName and lastName are required" });
    }

    // The ADMIN-only fields are refused at CREATE for the same reason they
    // are refused at EDIT — a REQUESTER stating their own employee number
    // or reporting line is the thing the matrix exists to prevent, and
    // "set it while creating" would be an obvious way around it.
    const allowedAtCreate = [
      ...editableFieldsForRole(member, true),
      ...CREATE_ONLY_SELF_SETTABLE, // see that constant's note — naming yourself once is not renaming
    ] as EditableTravellerField[];
    const disallowedAtCreate = disallowedFieldsInBody(body, allowedAtCreate, {});
    if (disallowedAtCreate.length) {
      return res.status(403).json({
        error: `You cannot set ${disallowedAtCreate.join(", ")} on a profile. Ask a workspace leader.`,
        fields: disallowedAtCreate,
      });
    }

    // Linking a NEW profile to a CustomerMember at creation is only allowed
    // when self-linking (always safe — you're identifying your own new
    // record) or when the actor is WORKSPACE_LEADER/APPROVER/SUPERADMIN
    // (standing to assert "this profile belongs to that member"). A
    // REQUESTER cannot unilaterally declare a profile is a DIFFERENT
    // member's — that bypasses the whole claim-based safety model.
    let linkedMemberId: string | undefined;
    if (body.linkedMemberId) {
      const requestedId = String(body.linkedMemberId);
      const isSelfLink = !!member && String(member._id) === requestedId;
      const canLinkOthers = !member || role === "WORKSPACE_LEADER" || role === "APPROVER";
      if (!isSelfLink && !canLinkOthers) {
        return res.status(403).json({ error: "Only a workspace leader or approver can link a profile to another member" });
      }
      linkedMemberId = requestedId;
    }

    // Resolved BEFORE the travelerId is drawn: assignNewProfileTravellerId consumes a
    // counter, so a department that turns out to be unknown must fail the
    // request before that side effect, not after it. reportingManagerId is
    // resolved alongside it for the same reason.
    const department = await resolveDepartmentId(workspaceId, body.departmentId);
    if (department.error) return res.status(400).json({ error: department.error });
    const manager = await resolveReportingManagerId(workspaceId, body.reportingManagerId);
    if (manager.error) return res.status(400).json({ error: manager.error });
    const lead = await resolveProjectLeadId(workspaceId, body.projectLeadId);
    if (lead.error) return res.status(400).json({ error: lead.error });
    const designation = await resolveDesignationId(workspaceId, body.designationId);
    if (designation.error) return res.status(400).json({ error: designation.error });

    // PAN/Aadhaar at create is refused by the same build-state gate as at
    // edit — checked here, before the counter, so the refusal costs nothing.
    // A blank value sets nothing, so only a real number is refused.
    if (identityKeysChanging(body, {}).length > 0 && !isIdentityNumberCaptureEnabled()) {
      return res.status(422).json({ error: IDENTITY_CAPTURE_DISABLED_MESSAGE });
    }

    // CSTEP: Traveller ID = Employee ID. Nothing is minted and the linked
    // member's id is never reused (utils/travelerId.ts is not called) — the admin enters
    // the employee id, stored as travelerId and mirrored into employeeId.
    // Required, except on a REQUESTER's own self-create: the edit matrix
    // already refuses a person stating their own employee number, so that
    // record starts blank, like an auto-captured one, until an admin sets it.
    let travelerId: string;
    let employeeId: string | undefined;
    // Non-CSTEP: the member record this profile belongs to, found server-side
    // (an explicit/self link, else the same email in this company) — the UI
    // never sends linkedMemberId, so the link can't depend on it.
    let serverLinkedMemberId: any = null;
    const cstepWs = await isCstepWorkspace(workspaceId);
    const assignId = () =>
      assignNewProfileTravellerId({
        workspaceId,
        customerId,
        email: body.email,
        linkedMemberId: linkedMemberId || (isSelfCreate ? member?._id : undefined),
      });
    if (cstepWs) {
      travelerId = normalizeEmployeeId(body.employeeId);
      if (!(isRequesterSelfCreate && !travelerId)) {
        const problem = employeeIdProblem(travelerId);
        if (problem) return res.status(400).json({ error: problem, field: "employeeId" });
        const holder = await findTravelerIdHolder(workspaceId, travelerId);
        if (holder) return res.status(409).json({ error: duplicateEmployeeIdMessage(travelerId, holder), field: "employeeId" });
      }
      employeeId = travelerId || undefined;
      cstepEmployeeId = travelerId;
    } else {
      // One id per person: the member's id when they have one, else the next
      // number from the company's counter — written on both (utils/travelerId.ts).
      const assigned = await assignId();
      travelerId = assigned.travelerId;
      serverLinkedMemberId = assigned.linkedMemberId;
      employeeId = normStr(body.employeeId) || undefined;
    }

    const perDiem = await resolvePerDiemRateBody(req, workspaceId, body, {});
    if (perDiem.error) return res.status(perDiem.status!).json({ error: perDiem.error });

    const mealPreference = MEAL_PREFERENCE_CODES.includes(body.mealPreference)
      ? body.mealPreference
      : undefined;

    const profileDoc: any = {
      workspaceId,
      travelerId,
      departmentId: department.value ?? null,
      linkedMemberId: linkedMemberId || serverLinkedMemberId || undefined,
      title: normStr(body.title) || undefined,
      firstName,
      middleName: normStr(body.middleName) || undefined,
      lastName,
      gender: normStr(body.gender) || undefined,
      dob: normStr(body.dob) || undefined,
      nationality: normStr(body.nationality) || undefined,
      mealPreference,
      passportNo: normStr(body.passportNo) || undefined,
      passportExpiry: normStr(body.passportExpiry) || undefined,
      passportIssueCountry: normStr(body.passportIssueCountry) || undefined,
      passportIssueDate: normStr(body.passportIssueDate) || undefined,
      mobile: normStr(body.mobile) || undefined,
      mobileCountryCode: normStr(body.mobileCountryCode) || undefined,
      employeeId,
      reportingManagerId: manager.value ?? undefined,
      projectLeadId: lead.value ?? undefined,
      designationId: designation.value ?? null,
      costCenterId: normStr(body.costCenterId) || undefined,
      workLocation: normStr(body.workLocation) || undefined,
      taxResidency: normStr(body.taxResidency) || undefined,
      homeAirport: normStr(body.homeAirport).toUpperCase() || undefined,
      // Inert — see the PUT handler's note. Never reaches the login path.
      personalEmail: normalizeEmail(body.personalEmail) || undefined,
      emergencyContacts: applyEmergencyContacts(body.emergencyContacts),
      seatPreference: (SEAT_PREFERENCES as readonly string[]).includes(
        String(body.seatPreference ?? "").trim().toUpperCase(),
      )
        ? (String(body.seatPreference).trim().toUpperCase() as any)
        : undefined,
      hotelPreferences: applyHotelPreferences(body.hotelPreferences),
      loyaltyProgrammes: applyLoyaltyProgrammes(body.loyaltyProgrammes),
      // email is STILL written at create — this is the deliberate act that
      // provisions a login and invites a colleague. Only EDITING it is
      // closed off (PUT /:id). See the design doc §2.1.
      email: normalizeEmail(body.email) || undefined,
      frequentFlyer: applyFrequentFlyer(body.frequentFlyer),
      ...perDiem.set,
      createdBy: uid,
      updatedBy: uid,
      source: "MANUAL",
    };
    let traveller: any;
    try {
      traveller = await TravellerProfile.create(profileDoc);
    } catch (err: any) {
      if (cstepWs || err?.code !== 11000) throw err;
      // Another create took this id between the check and the write: the
      // check now sees it, so the next assignment is a different id.
      profileDoc.travelerId = (await assignId()).travelerId;
      traveller = await TravellerProfile.create(profileDoc);
    }

    // ACT-FOR CONTROL 2, second half — AUTO-CLAIM a REQUESTER's own record.
    //
    // The self-add path (compact preset) omits email by design, so the
    // login-provisioning block below never runs for it and claimedBy would
    // stay unset — leaving GET /travellers/me unable to resolve the profile
    // on the next visit, which is the audit §5 gap that would have made My
    // Profile blank for exactly these users. Setting it here needs no email
    // and fires no invite.
    //
    // Safe without any matching heuristic: the create gate above has just
    // established this REQUESTER holds no claimed profile, and this is the
    // record they themselves are creating. linkedMemberId is set to their
    // own member row for the same reason the existing self-link branch
    // allows it — asserting a profile is your own is always safe.
    //
    // Since audit §27 this covers every role's self create, not only a
    // REQUESTER's: a Workspace Leader or approver setting up My Profile was
    // left with an unlinked, email-less profile and a second traveller id.
    if (isSelfCreate) {
      traveller.claimedBy = uid as any;
      traveller.claimedAt = new Date();
      if (!traveller.linkedMemberId) traveller.linkedMemberId = member._id;
      await traveller.save();
    }

    // Login auto-provisioning (additive) — a brand-new profile never has an
    // existing claimedBy, so linking here is always safe (no ambiguity
    // heuristic needed: this is the exact User just created/found for the
    // exact TravellerProfile just created, not an email search).
    let loginNote: string | undefined;
    let signInAccess: false | undefined;
    // A self profile is already linked to the login it was made from: no
    // login to find or create, and no invite.
    if (traveller.email && !isSelfCreate) {
      const login = await ensureCstepTravellerLogin({
        email: traveller.email,
        name: [traveller.firstName, traveller.lastName].filter(Boolean).join(" "),
        customerId,
        workspaceId,
        inviterEmail: req.user?.email,
        // Audit §23.1 piece 4: outside CSTEP a login (and its invite email)
        // is made only when "Give sign-in access" is ticked. CSTEP: as before.
        createLogin: cstepWs || body.giveSignInAccess === true,
      });
      if (login.userId) {
        traveller.claimedBy = login.userId as any;
        traveller.claimedAt = new Date();
        await traveller.save();
      } else if (login.signInAccess === false) {
        signInAccess = false;
      } else {
        loginNote = login.note;
      }
    }

    res.status(201).json({ ok: true, traveller: await writeReplyTraveller(req, traveller), ...(loginNote ? { loginNote } : {}), ...(signInAccess === false ? { signInAccess } : {}) });
  } catch (err: any) {
    if (err?.code === 11000) {
      // The partial unique index is the backstop for the up-front check
      // (two creates racing for the same employee id).
      if (cstepEmployeeId) {
        return res.status(409).json({ error: `Employee ID ${cstepEmployeeId} is already used in this workspace`, field: "employeeId" });
      }
      return res.status(409).json({ error: "Traveler ID collision — please retry" });
    }
    console.error("[workspace.travellers POST]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── PUT /:id — edit ─────────────────────────────────────────────────── */

router.put("/:id", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    const { member } = gate;

    const workspaceId = req.workspaceObjectId;
    const traveller: any = await TravellerProfile.findOne({ _id: req.params.id, workspaceId });
    if (!traveller) return res.status(404).json({ error: "Traveller not found" });

    const role = normalizeRole(member?.role);
    const approverCanManage = role === "APPROVER" ? await getApproverCanManage(workspaceId) : true;

    const uid = actorUserId(req);
    const writeGate = ensureTravellerWriteAccess(uid, member, approverCanManage, traveller, "edit");
    if (!writeGate.ok) return res.status((writeGate as any).status).json({ error: (writeGate as any).error });

    const body = req.body || {};

    // A masked passport / DOB posted back unchanged leaves the stored value;
    // any other masked value is refused before anything is written.
    const maskedRefused = stripMaskedIdentityFromBody(body, traveller);
    if (maskedRefused.length) {
      return res.status(400).json({ error: MASKED_IDENTITY_REFUSED(maskedRefused), fields: maskedRefused });
    }

    // FIELD-LEVEL GATE (2026-08-11). The row gate above said this actor may
    // write this record; this says which keys. Runs BEFORE anything is
    // assigned, so a payload carrying one disallowed field changes nothing
    // at all — never a partial save with the locked key quietly ignored.
    const allowedFields = editableFieldsForRole(member, approverCanManage);
    const disallowed = disallowedFieldsInBody(body, allowedFields, traveller);
    if (disallowed.length) {
      return res.status(403).json({
        error: `You cannot change ${disallowed.join(", ")} on this profile. Ask a workspace leader.`,
        fields: disallowed,
      });
    }
    const perDiem = await resolvePerDiemRateBody(req, workspaceId, body, traveller);
    if (perDiem.error) return res.status(perDiem.status!).json({ error: perDiem.error });

    // CSTEP: employeeId IS the travelerId. Sending it unchanged (the full
    // form always does) is a no-op; setting one on a traveller whose id is
    // still blank assigns both. Changing an id that is already set is not
    // an edit — it goes through the re-map script, which validates a whole
    // file and handles swaps — so it is refused here.
    let cstepEmployeeId: string | null = null;
    if ("employeeId" in body && (await isCstepWorkspace(workspaceId))) {
      const next = normalizeEmployeeId(body.employeeId);
      const current = normalizeEmployeeId(traveller.employeeId);
      cstepEmployeeId = current;
      if (next !== current) {
        if (traveller.travelerId) {
          return res.status(409).json({
            error: `This traveller's employee id is ${traveller.travelerId}. Changing an employee id is done through the CSTEP re-map, not by editing the profile.`,
            field: "employeeId",
          });
        }
        const problem = employeeIdProblem(next);
        if (problem) return res.status(400).json({ error: problem, field: "employeeId" });
        const holder = await findTravelerIdHolder(workspaceId, next, traveller._id);
        if (holder) return res.status(409).json({ error: duplicateEmployeeIdMessage(next, holder), field: "employeeId" });
        traveller.travelerId = next;
        cstepEmployeeId = next;
      }
    }

    // ONE EXCEPTION (audit §27): an EMPTY Work Email on a profile linked to a
    // login is filled from that login — once, never from the body. The login
    // already exists, so nothing is provisioned and nothing is sent.
    await fillEmailFromLinkedLogin(traveller);

    // EMAIL IS NOT ACCEPTED HERE, for anyone. Not an allowlist omission —
    // the assignment is gone. See the SELF_EDITABLE_FIELDS block's note and
    // the design doc §2.1: writing this key provisions a login and fires a
    // live invite, which must stay a deliberate act (create / bulk import /
    // the Team tab), never a side effect of editing a profile. A body that
    // still carries `email` is ignored rather than rejected — the "full"
    // preset sends the field it renders read-only, and 403-ing an
    // unchanged value would break saving everything else on the form.

    for (const key of EDITABLE_STRING_FIELDS) {
      if (key in body) traveller[key] = normStr(body[key]) || undefined;
    }
    // The loop above stored the raw value; CSTEP keeps the normalised one
    // so employeeId and travelerId stay byte-identical.
    if (cstepEmployeeId !== null) traveller.employeeId = cstepEmployeeId || undefined;
    // Only touched when the key is present, so a payload that never carries
    // departmentId (the "compact" /visa/apply preset) can never clear one.
    if ("departmentId" in body) {
      const department = await resolveDepartmentId(workspaceId, body.departmentId);
      if (department.error) return res.status(400).json({ error: department.error });
      traveller.departmentId = department.value ?? null;
    }
    if ("designationId" in body) {
      const designation = await resolveDesignationId(workspaceId, body.designationId);
      if (designation.error) return res.status(400).json({ error: designation.error });
      traveller.designationId = designation.value ?? null;
    }
    if ("reportingManagerId" in body) {
      const manager = await resolveReportingManagerId(workspaceId, body.reportingManagerId);
      if (manager.error) return res.status(400).json({ error: manager.error });
      traveller.reportingManagerId = manager.value ?? undefined;
    }
    if ("projectLeadId" in body) {
      const lead = await resolveProjectLeadId(workspaceId, body.projectLeadId);
      if (lead.error) return res.status(400).json({ error: lead.error });
      traveller.projectLeadId = lead.value ?? undefined;
    }
    // Inert contact data — normalised like `email` so the two compare
    // cleanly, but deliberately NOT passed to ensureCstepTravellerLogin
    // anywhere in this file. Editing it provisions nothing and invites
    // nobody; that is what makes it safe to be self-editable while `email`
    // is not editable at all.
    if ("personalEmail" in body) {
      traveller.personalEmail = normalizeEmail(body.personalEmail) || undefined;
    }
    if ("emergencyContacts" in body) {
      traveller.emergencyContacts = applyEmergencyContacts(body.emergencyContacts) as any;
    }
    // Uppercased HERE, not by the schema setter, so PUT and POST produce
    // the same stored value regardless of which path wrote it.
    if ("homeAirport" in body) {
      traveller.homeAirport = normStr(body.homeAirport).toUpperCase() || undefined;
    }
    if ("seatPreference" in body) {
      const seat = String(body.seatPreference ?? "").trim().toUpperCase();
      traveller.seatPreference = (SEAT_PREFERENCES as readonly string[]).includes(seat)
        ? (seat as any)
        : undefined;
    }
    if ("hotelPreferences" in body) {
      traveller.hotelPreferences = applyHotelPreferences(body.hotelPreferences) as any;
    }

    /* ── Tab 2 — Passport & MRZ Vault ─────────────────────────────────
     * Two enums allowlisted against their vocabularies (an unrecognised
     * value clears rather than rejecting the save, matching how
     * mealPreference and seatPreference already behave), and one number
     * that carries a declared-on stamp.
     * ───────────────────────────────────────────────────────────────── */
    if ("passportBookletSize" in body) {
      const size = String(body.passportBookletSize ?? "").trim();
      traveller.passportBookletSize = (PASSPORT_BOOKLET_SIZES as readonly string[]).includes(size)
        ? (size as any)
        : undefined;
    }
    if ("passportEcrStatus" in body) {
      const ecr = String(body.passportEcrStatus ?? "").trim().toUpperCase();
      traveller.passportEcrStatus = (PASSPORT_ECR_STATUSES as readonly string[]).includes(ecr)
        ? (ecr as any)
        : undefined;
    }
    // BLANK PAGES — the declared-on stamp is written HERE, by the server,
    // and only when the VALUE ACTUALLY CHANGES. Both halves matter:
    //
    //   - Server-side, because a client-supplied "declared on" date is a
    //     claim the client could get wrong (or backdate), and this figure's
    //     only defence against going stale is that its date is trustworthy.
    //   - Only on change, because re-stamping on every unrelated save (a
    //     seat preference edit sends the whole form) would silently refresh
    //     a two-year-old figure to today and erase exactly the staleness the
    //     stamp exists to expose.
    if ("passportBlankPagesRemaining" in body) {
      const raw = body.passportBlankPagesRemaining;
      const cleared = raw === null || raw === undefined || String(raw).trim() === "";
      const parsed = cleared ? null : Number(raw);
      const next =
        parsed === null || !Number.isFinite(parsed) || parsed < 0 ? undefined : Math.floor(parsed);

      if (next !== traveller.passportBlankPagesRemaining) {
        traveller.passportBlankPagesRemaining = next;
        // Cleared means there is no declaration left to date.
        traveller.passportBlankPagesDeclaredAt = next === undefined ? undefined : new Date();
      }
    }
    if ("travelBadges" in body) {
      traveller.travelBadges = applyTravelBadges(body.travelBadges) as any;
    }
    if ("loyaltyProgrammes" in body) {
      traveller.loyaltyProgrammes = applyLoyaltyProgrammes(body.loyaltyProgrammes) as any;
    }
    if ("frequentFlyer" in body) traveller.frequentFlyer = applyFrequentFlyer(body.frequentFlyer);
    if ("mealPreference" in body) {
      traveller.mealPreference = MEAL_PREFERENCE_CODES.includes(body.mealPreference)
        ? body.mealPreference
        : undefined;
    }
    const identityError = applyIdentityNumbers(traveller, body);
    if (identityError) return res.status(422).json({ error: identityError });
    for (const [field, value] of Object.entries(perDiem.set)) traveller[field] = value;

    // "Last edited by X at Y" — updatedAt is already maintained by
    // timestamps; this is the half that was missing everywhere.
    traveller.updatedBy = uid;

    await traveller.save();
    res.json({ ok: true, traveller: await writeReplyTraveller(req, traveller, member), editableFields: [...allowedFields, ...(await perDiemEditableFields(req, workspaceId))] });
  } catch (err: any) {
    if (err?.code === 11000 && err?.keyPattern?.travelerId) {
      return res.status(409).json({ error: "That employee id is already used in this workspace", field: "employeeId" });
    }
    console.error("[workspace.travellers PUT]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── DELETE /:id — soft delete ───────────────────────────────────────── */

router.delete("/:id", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    const { member } = gate;

    const workspaceId = req.workspaceObjectId;
    const traveller: any = await TravellerProfile.findOne({ _id: req.params.id, workspaceId });
    if (!traveller) return res.status(404).json({ error: "Traveller not found" });

    const role = normalizeRole(member?.role);
    const approverCanManage = role === "APPROVER" ? await getApproverCanManage(workspaceId) : true;

    const uid = actorUserId(req);
    const writeGate = ensureTravellerWriteAccess(uid, member, approverCanManage, traveller, "delete");
    if (!writeGate.ok) return res.status((writeGate as any).status).json({ error: (writeGate as any).error });

    traveller.isActive = false;
    traveller.updatedBy = uid;
    await traveller.save();

    res.json({ ok: true });
  } catch (err: any) {
    console.error("[workspace.travellers DELETE]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═════════════════════════════════════════════════════════════════════
 * PROFILE DOCUMENTS — passport front/back, and (gated) PAN/Aadhaar cards.
 *
 * Metadata in TravellerDocument, bytes in S3, versioned on re-upload,
 * soft-delete only. See models/TravellerDocument.ts for why this is not
 * VisaDocument (that model's applicationId is required, and a profile-level
 * document has no application).
 *
 * ACCESS IS THE WRITE GATE, NOT THE READ GATE — the deliberate divergence
 * this router otherwise does not make. Any active member may read any
 * colleague's traveller FIELDS unmasked, because booking their saved
 * traveller needs the real passport number. A passport SCAN carries the
 * photo page and the signature, and no booking flow needs it — so listing,
 * presigning, uploading and deleting all require what
 * ensureTravellerWriteAccess(…, "edit") grants: the subject themselves, or
 * WORKSPACE_LEADER/APPROVER.
 *
 * See infra/design/universal-traveller-profile-2026-08-11.md §1.3.
 * ═══════════════════════════════════════════════════════════════════ */

// Same limits and mime set as the visa document upload (routes/visa.ts's
// VISA_DOCUMENT_ALLOWED_MIME / VISA_DOCUMENT_MAX_BYTES). Restated rather
// than imported for the reason visa.ts itself gives about crossing between
// these two routers: importing a Router module to reach two constants pulls
// in every route it mounts. If they ever need to differ, they can.
const TRAVELLER_DOC_ALLOWED_MIME = ["application/pdf", "image/png", "image/jpeg", "image/webp"];
const TRAVELLER_DOC_MAX_BYTES = 15 * 1024 * 1024;

const travellerDocUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: TRAVELLER_DOC_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    if (TRAVELLER_DOC_ALLOWED_MIME.includes(file.mimetype)) return cb(null, true);
    cb(new Error("Only PDF, PNG, JPEG, or WEBP files are allowed."));
  },
});

// Wraps multer so a rejected mime type or an oversized file returns clean
// JSON (413/400) instead of falling through to Express's default error
// handler — same treatment visa.ts / expenses.ts / workspace.branding.ts
// already give their own uploads.
function travellerDocUploadMw(req: any, res: any, next: any) {
  travellerDocUpload.single("file")(req, res, (err: any) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        error: `File too large. Maximum size is ${TRAVELLER_DOC_MAX_BYTES / (1024 * 1024)}MB.`,
      });
    }
    return res.status(400).json({ error: err?.message || "Upload failed" });
  });
}

/**
 * The gate every PROFILE SUB-RESOURCE route runs — documents (Tab 2), visa
 * holdings (Tab 3) and trips (Tab 5): load the profile in this workspace,
 * then apply the edit-level write check. Returns null having already sent
 * the response when the caller may not proceed.
 *
 * EDIT-LEVEL FOR READS TOO, and that is deliberate for all three. Any
 * active member may read another traveller's FIELDS unmasked — booking a
 * colleague's saved traveller needs their real passport number — but a
 * passport SCAN, a list of the visas somebody holds and a log of where they
 * have been are different objects: no booking flow needs any of them, and
 * each is exactly the kind of dossier a colleague has no business browsing.
 * So the same access ensureTravellerWriteAccess(…, "edit") grants (the
 * subject themselves, or WORKSPACE_LEADER/APPROVER) is what opens them.
 * The divergence from the field-read rule is the point, not an oversight.
 */
async function requireTravellerSubResourceAccess(
  req: any,
  res: any,
): Promise<{ traveller: any; uid: string } | null> {
  const gate = await requireActiveMember(req, res);
  if (!gate) return null;
  if (!requireWorkspaceContext(req, res)) return null;
  const { member } = gate;

  const workspaceId = req.workspaceObjectId;
  const traveller: any = await TravellerProfile.findOne({ _id: req.params.id, workspaceId });
  if (!traveller) {
    res.status(404).json({ error: "Traveller not found" });
    return null;
  }

  const role = normalizeRole(member?.role);
  const approverCanManage = role === "APPROVER" ? await getApproverCanManage(workspaceId) : true;
  const uid = actorUserId(req);
  const writeGate = ensureTravellerWriteAccess(uid, member, approverCanManage, traveller, "edit");
  if (!writeGate.ok) {
    res.status((writeGate as any).status).json({ error: (writeGate as any).error });
    return null;
  }
  return { traveller, uid };
}

/** Never includes s3Key — the internal storage path is not the client's.
 *  Exported for admin.visa.roster.ts's read-only ops twin, so both surfaces
 *  shape a document row identically — see resolveDossierHeader's note. */
export function mapTravellerDocument(d: any) {
  return {
    _id: String(d._id),
    docKind: d.docKind,
    originalFilename: d.originalFilename,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    version: d.version,
    uploadedAt: d.createdAt ?? null,
  };
}

/* ── GET /:id/documents — latest non-deleted version per kind ───────── */

router.get("/:id/documents", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const docs = await TravellerDocument.find({
      workspaceId: req.workspaceObjectId,
      travellerProfileId: ctx.traveller._id,
      deletedAt: null,
    })
      .sort({ docKind: 1, version: -1 })
      .lean();

    // First row per kind wins — the sort above put the highest version of
    // each kind first, same shape visa.ts's document listing uses.
    const latestByKind = new Map<string, any>();
    for (const d of docs as any[]) {
      if (!latestByKind.has(d.docKind)) latestByKind.set(d.docKind, d);
    }

    res.json({
      ok: true,
      documents: [...latestByKind.values()].map(mapTravellerDocument),
      // Which kinds may be uploaded RIGHT NOW. Sent rather than left to the
      // client to work out, so a disabled control and a refused upload can
      // never disagree about why.
      capabilities: {
        uploadableKinds: TRAVELLER_DOCUMENT_KINDS.filter(
          (k) => !GATED_TRAVELLER_DOCUMENT_KINDS.has(k) || isIdentityNumberCaptureEnabled(),
        ),
      },
      identityCapture: identityCaptureState(),
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET documents]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /:id/documents — upload (multipart "file" + docKind) ──────── */

router.post("/:id/documents", travellerDocUploadMw, async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const file = req.file;
    if (!file || !file.buffer) return res.status(400).json({ error: "File is required" });

    const docKind = String(req.body?.docKind || "").trim().toUpperCase() as TravellerDocumentKind;
    if (!TRAVELLER_DOCUMENT_KINDS.includes(docKind)) {
      return res.status(400).json({ error: "docKind must be one of the recognised profile document kinds" });
    }

    // THE GATE. PAN and Aadhaar card images wait on encryption at rest,
    // exactly as their numbers do — the same flag, refused for every role
    // including SUPERADMIN because this is build state, not permission.
    // Passport pages are NOT gated: a passport scan is not a regulated
    // national ID, and this collection already stores passport data
    // unencrypted with the compliance badge saying so.
    if (GATED_TRAVELLER_DOCUMENT_KINDS.has(docKind) && !isIdentityNumberCaptureEnabled()) {
      return res.status(422).json({ error: IDENTITY_CAPTURE_DISABLED_MESSAGE });
    }

    const workspaceId = req.workspaceObjectId;
    const latest: any = await TravellerDocument.findOne({
      travellerProfileId: ctx.traveller._id,
      docKind,
    })
      .sort({ version: -1 })
      .select("version")
      .lean();
    const version = (latest?.version ?? 0) + 1;

    // workspaceId IN the S3 key path (not only in the workspaceId field) —
    // same convention as VisaDocument, so a key can never be reused across
    // tenants even by accident.
    const uploaded = await uploadBufferToS3({
      buffer: file.buffer,
      mime: file.mimetype,
      originalName: file.originalname,
      customerId: String(workspaceId),
      createdBy: String(ctx.uid),
      keyPrefix: `traveller-profiles/${workspaceId}/${ctx.traveller._id}`,
    });

    const doc = await TravellerDocument.create({
      workspaceId,
      travellerProfileId: ctx.traveller._id,
      docKind,
      version,
      s3Key: uploaded.key,
      originalFilename: file.originalname,
      mimeType: file.mimetype,
      sizeBytes: file.size,
      uploadedByUserId: ctx.uid,
    });

    // Uploading a card image is an edit of the profile, so it moves the
    // "last edited by" line — the person looking at that line cares that
    // their document changed, not which collection the row landed in.
    ctx.traveller.updatedBy = ctx.uid;
    // The nested docId pointer is only meaningful once capture is enabled;
    // while gated, neither branch is reachable (the 422 above returned).
    if (docKind === "PAN_CARD") {
      ctx.traveller.pan = { ...(ctx.traveller.pan?.toObject?.() ?? ctx.traveller.pan ?? {}), docId: doc._id };
    } else if (docKind === "AADHAAR_FRONT") {
      ctx.traveller.aadhaar = { ...(ctx.traveller.aadhaar?.toObject?.() ?? ctx.traveller.aadhaar ?? {}), docId: doc._id };
    }
    await ctx.traveller.save();

    res.status(201).json({ ok: true, document: mapTravellerDocument(doc) });
  } catch (err: any) {
    // Two concurrent uploads of the SAME docKind can both read the same
    // "latest version" above and race on the unique index — surfaced as a
    // conflict to retry, not a generic 500.
    if (err?.code === 11000) {
      return res.status(409).json({ error: "This document was uploaded concurrently — please retry." });
    }
    console.error("[workspace.travellers POST documents]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── GET /:id/documents/:documentId/url — short-TTL presigned GET ───── */

router.get("/:id/documents/:documentId/url", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    // travellerProfileId is IN the filter, not checked afterwards: a
    // documentId belonging to another profile resolves to nothing rather
    // than to somebody else's passport scan.
    const doc: any = await TravellerDocument.findOne({
      _id: req.params.documentId,
      workspaceId: req.workspaceObjectId,
      travellerProfileId: ctx.traveller._id,
      deletedAt: null,
    }).lean();
    if (!doc) return res.status(404).json({ error: "Document not found" });

    const url = await presignGetObject({
      bucket: env.S3_BUCKET,
      key: doc.s3Key,
      filename: doc.originalFilename,
      view: true,
      contentType: doc.mimeType,
    });

    res.json({ ok: true, url });
  } catch (err: any) {
    console.error("[workspace.travellers GET document url]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── DELETE /:id/documents/:documentId — soft delete ────────────────── */

router.delete("/:id/documents/:documentId", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const doc: any = await TravellerDocument.findOne({
      _id: req.params.documentId,
      workspaceId: req.workspaceObjectId,
      travellerProfileId: ctx.traveller._id,
      deletedAt: null,
    });
    if (!doc) return res.status(404).json({ error: "Document not found" });

    // Soft delete ONLY — the S3 object is never removed here. Both fields
    // together, never one without the other.
    doc.deletedAt = new Date();
    doc.deletedBy = ctx.uid as any;
    await doc.save();

    ctx.traveller.updatedBy = ctx.uid;
    await ctx.traveller.save();

    res.json({ ok: true });
  } catch (err: any) {
    console.error("[workspace.travellers DELETE document]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═════════════════════════════════════════════════════════════════════
 * TAB 3 — DIGITAL VISA WALLET (2026-08-11)
 *
 * Real VisaHolding rows, and NOTHING derived from their absence. The rules
 * this block enforces, each from infra/design/traveller-profile-tabs-
 * 2026-08-11.md:
 *
 *   §7.3  Every number comes from rows. An empty wallet renders "no visas
 *         recorded yet" — never 0, which asserts the person holds no visa,
 *         and never a count of visa APPLICATIONS, which are not visas.
 *   §7.4  NO Schengen day counter. The Schengen block lists Schengen
 *         holdings and says why no allowance can be calculated; the payload
 *         contains no ingredient a client could build a number from.
 *   §8    AUTO rows (from an APPROVED application) are read-only; MANUAL
 *         rows — the only way a pre-platform visa ever gets recorded — are
 *         editable by whoever may edit the profile.
 *
 * The AUTO half is written by services/visaHolding.service.ts, called from
 * routes/admin.visa.ts's PATCH /applications/:id/outcome. Nothing in this
 * file creates one, which is why every write route below stamps
 * source: "MANUAL" itself rather than accepting it from the body.
 * ═══════════════════════════════════════════════════════════════════════ */

/**
 * Country in, {iso2, name} out — or an error naming the field.
 *
 * Shared by holdings and trips because both key off ISO2 and both must
 * refuse an unresolvable country rather than storing free text: a row
 * nobody can place is invisible to the "N countries" count, the Schengen
 * grouping and every future cross-traveller query, which makes it worse
 * than a rejected save the person can correct.
 */
function resolveCountryInput(raw: any): { iso2: string; name: string } | { error: string } {
  const input = normStr(raw);
  if (!input) return { error: "country is required" };
  const iso2 = normaliseToIso2(input);
  if (!iso2) return { error: `We don't recognise "${input}" as a country` };
  const entry = getCountryByIso2(iso2);
  return { iso2, name: entry?.name || iso2 };
}

/**
 * The country list the client's picker renders — THIS server's own table,
 * not the frontend's 251-entry ISO list.
 *
 * Sent rather than left to the client for the same reason editableFields
 * and uploadableKinds are: a picker offering a country resolveCountryInput
 * would then refuse is a form that fails on save for no reason the user can
 * see. utils/countryCodes.ts covers the visa catalogue plus its expansion
 * targets (~120 states across every region), so a genuinely missing one is
 * a gap in that table to fix at the source — the honest failure — rather
 * than a free-text country nothing downstream can place.
 */
export function countryVocabulary(): { iso2: string; name: string }[] {
  return COUNTRY_CODES.map((c) => ({ iso2: c.iso2, name: c.name })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

/** "YYYY-MM-DD" or nothing. Never a partially-parsed Date. */
function optionalIsoDate(raw: any, label: string): { value?: string } | { error: string } {
  const v = normStr(raw);
  if (!v) return { value: undefined };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return { error: `${label} must be a date (YYYY-MM-DD)` };
  return { value: v };
}

/* ── Visa numbers: under the identity rule (2026-12-24) ──────────────
 * Full to the traveller, a Workspace Leader or staff with the identity grant
 * (logged when not SELF); masked to everyone else with access to the wallet.
 * A save may send a mask back untouched: put back when it is exactly the
 * stored number's mask, refused otherwise.
 * ─────────────────────────────────────────────────────────────────────── */
async function visaNumbersReleased(req: any, traveller: any, surface: string): Promise<boolean> {
  const viewer = await resolveIdentityViewer(req);
  const basis = identityBasisFor(viewer, traveller, "view");
  if (!basis) return false;
  if (basis === "SELF") return true;
  return recordIdentityAccess(viewer, [{
    basis,
    subjectType: "TRAVELLER_PROFILE",
    subjectId: String(traveller._id),
    workspaceId: req.workspaceObjectId,
    surface,
    fields: ["visaNumber"],
  }]);
}
const maskHoldingRow = (r: any) => ({ ...r, visaNumber: maskTailId(r?.visaNumber) ?? null });
const MASKED_VISA_NUMBER =
  "The visa number is hidden (shown like ****4567), so it can't be saved. Enter the full number, or leave it unchanged.";

/* ── GET /:id/visa-holdings — the wallet ─────────────────────────────── */

router.get("/:id/visa-holdings", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const { rows, summary } = await resolveVisaWallet(ctx.traveller._id, req.workspaceObjectId);
    const released = rows.some((r: any) => r?.visaNumber)
      ? await visaNumbersReleased(req, ctx.traveller, "GET /api/workspace/travellers/:id/visa-holdings")
      : true;

    res.json({
      ok: true,
      holdings: released ? rows : rows.map(maskHoldingRow),
      identityWithheld: !released,
      summary,
      schengen: resolveSchengenBlock(rows),
      capabilities: {
        // Reaching this route at all means edit access (see the gate), so
        // this is `true` for every caller who gets a 200. Sent anyway so the
        // client reads a capability rather than inferring one from the
        // absence of a 403, which is what a read-only variant of this
        // surface would have to change.
        canEdit: true,
        // Declared, not capturable — see VisaHolding.stampDocId's own note
        // on why the TravellerDocument uniqueness index can't hold one stamp
        // per holding yet. The UI says so instead of offering an upload that
        // has nowhere correct to land.
        canAttachStamp: false,
        stampReason: "Stamped copies aren't stored against individual visas yet.",
      },
      vocabularies: { entryTypes: VISA_ENTRY_TYPES, countries: countryVocabulary() },
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET visa-holdings]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Validate a manual holding body. Shared by POST and PUT so the two can
 * never accept different things — the edit form and the add form are the
 * same fields.
 */
function readHoldingBody(body: any): { fields: Record<string, any> } | { error: string } {
  const country = resolveCountryInput(body?.country ?? body?.countryIso2);
  if ("error" in country) return { error: country.error };

  const issue = optionalIsoDate(body?.issueDate, "Issue date");
  if ("error" in issue) return { error: issue.error };
  const expiry = optionalIsoDate(body?.expiryDate, "Expiry date");
  if ("error" in expiry) return { error: expiry.error };
  if (issue.value && expiry.value && expiry.value < issue.value) {
    return { error: "Expiry date must be on or after the issue date" };
  }

  const entryTypeRaw = normStr(body?.entryType).toUpperCase();
  if (entryTypeRaw && !VISA_ENTRY_TYPES.includes(entryTypeRaw as any)) {
    return { error: `entryType must be one of ${VISA_ENTRY_TYPES.join(", ")}` };
  }

  return {
    fields: {
      countryIso2: country.iso2,
      countryName: country.name,
      visaType: normStr(body?.visaType) || undefined,
      visaNumber: normStr(body?.visaNumber) || undefined,
      entryType: entryTypeRaw || undefined,
      issueDate: issue.value,
      expiryDate: expiry.value,
    },
  };
}

/* ── POST /:id/visa-holdings — "Add Visa Record" (manual only) ───────── */

router.post("/:id/visa-holdings", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const parsed = readHoldingBody(req.body || {});
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    if (isMaskedIdentityValue(parsed.fields.visaNumber)) {
      return res.status(400).json({ error: MASKED_VISA_NUMBER, code: "MASKED_IDENTITY_NOT_ACCEPTED", fields: ["visaNumber"] });
    }

    const holding = await VisaHolding.create({
      workspaceId: req.workspaceObjectId,
      travellerProfileId: ctx.traveller._id,
      ...parsed.fields,
      // Stamped here, never taken from the body. "AUTO" means "a real
      // application issued this", and a client must not be able to claim it.
      source: "MANUAL",
      sourceApplicationId: null,
      createdBy: ctx.uid,
      updatedBy: ctx.uid,
    });

    // Recording a visa is an edit of the dossier — the person reading "last
    // edited" cares that their record changed, not which collection it
    // landed in. Same treatment document uploads already get.
    ctx.traveller.updatedBy = ctx.uid;
    await ctx.traveller.save();

    res.status(201).json({ ok: true, holding: mapVisaHoldingRow(holding.toObject()) });
  } catch (err: any) {
    console.error("[workspace.travellers POST visa-holdings]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * The one thing that separates the two kinds of row. An AUTO holding
 * restates a decision recorded against a real VisaApplication; editing or
 * deleting it here would leave the wallet and the case saying different
 * things about the same visa, with nothing recording the divergence. The
 * refusal names the application so the person knows where the real edit
 * lives.
 */
const AUTO_HOLDING_READONLY_MESSAGE =
  "This visa came from a visa application processed here, so it's read-only. Ask your concierge to correct the application if a detail is wrong.";

async function loadEditableHolding(req: any, res: any, ctx: { traveller: any }) {
  const holding: any = await VisaHolding.findOne({
    _id: req.params.holdingId,
    workspaceId: req.workspaceObjectId,
    // travellerProfileId is IN the filter, not checked after — a holdingId
    // belonging to another profile resolves to nothing rather than to
    // somebody else's visa.
    travellerProfileId: ctx.traveller._id,
    deletedAt: null,
  });
  if (!holding) {
    res.status(404).json({ error: "Visa record not found" });
    return null;
  }
  if (holding.source !== "MANUAL") {
    res.status(409).json({ error: AUTO_HOLDING_READONLY_MESSAGE });
    return null;
  }
  return holding;
}

/* ── PUT /:id/visa-holdings/:holdingId — manual rows only ───────────── */

router.put("/:id/visa-holdings/:holdingId", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;
    if (!mongoose.isValidObjectId(req.params.holdingId)) {
      return res.status(404).json({ error: "Visa record not found" });
    }

    const holding = await loadEditableHolding(req, res, ctx);
    if (!holding) return;

    const parsed = readHoldingBody(req.body || {});
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });
    let restoredMask = false;
    if (isMaskedIdentityValue(parsed.fields.visaNumber)) {
      const stored = String((holding as any).visaNumber || "");
      if (!stored || maskTailId(stored) !== parsed.fields.visaNumber) {
        return res.status(400).json({ error: MASKED_VISA_NUMBER, code: "MASKED_IDENTITY_NOT_ACCEPTED", fields: ["visaNumber"] });
      }
      parsed.fields.visaNumber = stored;
      restoredMask = true;
    }

    // Assigned wholesale rather than key-by-key: unlike PUT /:id (where an
    // absent key means "leave alone" because presets send partial bodies),
    // this form always renders every field, so an absent one means the user
    // cleared it.
    Object.assign(holding, parsed.fields);
    for (const key of ["visaType", "visaNumber", "entryType", "issueDate", "expiryDate"]) {
      if (parsed.fields[key] === undefined) holding.set(key, undefined);
    }
    holding.updatedBy = ctx.uid;
    await holding.save();

    ctx.traveller.updatedBy = ctx.uid;
    await ctx.traveller.save();

    const row = mapVisaHoldingRow(holding.toObject());
    res.json({ ok: true, holding: restoredMask ? maskHoldingRow(row) : row });
  } catch (err: any) {
    console.error("[workspace.travellers PUT visa-holding]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── DELETE /:id/visa-holdings/:holdingId — soft, manual rows only ──── */

router.delete("/:id/visa-holdings/:holdingId", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;
    if (!mongoose.isValidObjectId(req.params.holdingId)) {
      return res.status(404).json({ error: "Visa record not found" });
    }

    const holding = await loadEditableHolding(req, res, ctx);
    if (!holding) return;

    // Soft delete only, both fields together — a removed holding is a claim
    // somebody withdrew about a real travel document, and losing the row
    // silently rewrites the wallet's history.
    holding.deletedAt = new Date();
    holding.deletedBy = ctx.uid as any;
    await holding.save();

    ctx.traveller.updatedBy = ctx.uid;
    await ctx.traveller.save();

    res.json({ ok: true });
  } catch (err: any) {
    console.error("[workspace.travellers DELETE visa-holding]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═════════════════════════════════════════════════════════════════════
 * TAB 5 — TRAVEL HISTORY LOG (2026-08-11)
 *
 * MANUAL ENTRY ONLY, and there is deliberately no import, no "suggest from
 * your bookings" and no name-matching anywhere in this block. §6 of the
 * design established that no persisted booking↔traveller link exists, and
 * that matching bookings to travellers by NAME would put somebody else's
 * trip into a record a consulate reads as this person's own statement.
 *
 * The count this exposes is "trips recorded", never "trips" — nothing in
 * this system observes travel, so the list is never complete and the
 * wording must not imply it is.
 * ═══════════════════════════════════════════════════════════════════════ */

export function mapTripRow(t: any) {
  return {
    _id: String(t._id),
    countryIso2: t.countryIso2,
    countryName: t.countryName,
    purpose: t.purpose,
    datePrecision: t.datePrecision,
    startDate: t.startDate ?? null,
    endDate: t.endDate ?? null,
    tripMonth: t.tripMonth ?? null,
    // null is a real answer — "duration not recorded" — for every
    // month-precision trip and any exact one missing an end date. Never 0,
    // and never a guess from a month.
    durationDays: deriveTripDurationDays(t),
    visaType: t.visaType ?? null,
    notes: t.notes ?? null,
    createdAt: t.createdAt ?? null,
    updatedAt: t.updatedAt ?? null,
  };
}

/** Validate a trip body. Shared by POST and PUT, same reason as holdings. */
function readTripBody(body: any): { fields: Record<string, any> } | { error: string } {
  const country = resolveCountryInput(body?.country ?? body?.countryIso2);
  if ("error" in country) return { error: country.error };

  const purpose = normStr(body?.purpose).toUpperCase();
  if (!TRIP_PURPOSES.includes(purpose as any)) {
    return { error: `purpose must be one of ${TRIP_PURPOSES.join(", ")}` };
  }

  const precision = normStr(body?.datePrecision).toUpperCase() || "EXACT";
  if (!TRIP_DATE_PRECISIONS.includes(precision as any)) {
    return { error: `datePrecision must be one of ${TRIP_DATE_PRECISIONS.join(", ")}` };
  }

  if (precision === "MONTH") {
    const month = normStr(body?.tripMonth);
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return { error: "tripMonth must be a month (YYYY-MM)" };
    }
    // The exact-date fields are CLEARED, not carried over: a trip recorded
    // as "March 2019" must not keep day-precision dates from a previous
    // edit that the surface would then stop showing but the data would
    // still assert.
    return {
      fields: {
        countryIso2: country.iso2,
        countryName: country.name,
        purpose,
        datePrecision: "MONTH",
        tripMonth: month,
        startDate: undefined,
        endDate: undefined,
        visaType: normStr(body?.visaType) || undefined,
        notes: normStr(body?.notes) || undefined,
      },
    };
  }

  const start = optionalIsoDate(body?.startDate, "Start date");
  if ("error" in start) return { error: start.error };
  const end = optionalIsoDate(body?.endDate, "End date");
  if ("error" in end) return { error: end.error };
  if (!start.value) return { error: "Start date is required for an exact-date trip" };
  if (end.value && end.value < start.value) {
    return { error: "End date must be on or after the start date" };
  }

  return {
    fields: {
      countryIso2: country.iso2,
      countryName: country.name,
      purpose,
      datePrecision: "EXACT",
      startDate: start.value,
      endDate: end.value,
      tripMonth: undefined,
      visaType: normStr(body?.visaType) || undefined,
      notes: normStr(body?.notes) || undefined,
    },
  };
}

/* ── GET /:id/trips ─────────────────────────────────────────────────── */

router.get("/:id/trips", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const docs: any[] = await TravellerTrip.find({
      workspaceId: req.workspaceObjectId,
      travellerProfileId: ctx.traveller._id,
      deletedAt: null,
    })
      // Most recent trip first. Both precisions sort correctly against each
      // other because "2019-03" sorts among "2019-03-xx" — close enough for
      // a reading order, and no date is fabricated to achieve it.
      .sort({ startDate: -1, tripMonth: -1, createdAt: -1 })
      .lean();

    const trips = docs.map(mapTripRow);

    res.json({
      ok: true,
      trips,
      summary: {
        // "recorded", not "total". Every surface renders it as "N trips
        // recorded" so the number is never read as a complete history.
        recorded: trips.length,
        countries: new Set(trips.map((t) => t.countryIso2)).size,
      },
      capabilities: { canEdit: true },
      vocabularies: {
        purposes: TRIP_PURPOSES,
        datePrecisions: TRIP_DATE_PRECISIONS,
        countries: countryVocabulary(),
      },
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET trips]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /:id/trips ────────────────────────────────────────────────── */

router.post("/:id/trips", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const parsed = readTripBody(req.body || {});
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });

    const trip = await TravellerTrip.create({
      workspaceId: req.workspaceObjectId,
      travellerProfileId: ctx.traveller._id,
      ...parsed.fields,
      createdBy: ctx.uid,
      updatedBy: ctx.uid,
    });

    ctx.traveller.updatedBy = ctx.uid;
    await ctx.traveller.save();

    res.status(201).json({ ok: true, trip: mapTripRow(trip.toObject()) });
  } catch (err: any) {
    console.error("[workspace.travellers POST trips]", err.message);
    res.status(500).json({ error: err.message });
  }
});

async function loadTrip(req: any, res: any, ctx: { traveller: any }) {
  if (!mongoose.isValidObjectId(req.params.tripId)) {
    res.status(404).json({ error: "Trip not found" });
    return null;
  }
  const trip: any = await TravellerTrip.findOne({
    _id: req.params.tripId,
    workspaceId: req.workspaceObjectId,
    travellerProfileId: ctx.traveller._id,
    deletedAt: null,
  });
  if (!trip) {
    res.status(404).json({ error: "Trip not found" });
    return null;
  }
  return trip;
}

/* ── PUT /:id/trips/:tripId ─────────────────────────────────────────── */

router.put("/:id/trips/:tripId", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const trip = await loadTrip(req, res, ctx);
    if (!trip) return;

    const parsed = readTripBody(req.body || {});
    if ("error" in parsed) return res.status(400).json({ error: parsed.error });

    Object.assign(trip, parsed.fields);
    // Same wholesale-replace contract as a holding edit — and here it also
    // carries the precision switch: readTripBody sets the fields of the
    // OTHER precision to undefined, and this is what actually unsets them.
    for (const key of ["startDate", "endDate", "tripMonth", "visaType", "notes"]) {
      if (parsed.fields[key] === undefined) trip.set(key, undefined);
    }
    trip.updatedBy = ctx.uid;
    await trip.save();

    ctx.traveller.updatedBy = ctx.uid;
    await ctx.traveller.save();

    res.json({ ok: true, trip: mapTripRow(trip.toObject()) });
  } catch (err: any) {
    console.error("[workspace.travellers PUT trip]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── DELETE /:id/trips/:tripId — soft ───────────────────────────────── */

router.delete("/:id/trips/:tripId", async (req: any, res: any) => {
  try {
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const trip = await loadTrip(req, res, ctx);
    if (!trip) return;

    trip.deletedAt = new Date();
    trip.deletedBy = ctx.uid as any;
    await trip.save();

    ctx.traveller.updatedBy = ctx.uid;
    await ctx.traveller.save();

    res.json({ ok: true });
  } catch (err: any) {
    console.error("[workspace.travellers DELETE trip]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ═════════════════════════════════════════════════════════════════════
 * TAB 6 — DPDP PRIVACY CONTROL (2026-08-11)
 *
 * A READ-ONLY LEDGER, and the read-only-ness is the design, not a phase.
 * These rows are an audit record of a legal act: somebody ticked three
 * boxes at a moment in time and the system recorded which clauses, which
 * version, and when. Editing one after the fact would not correct a
 * mistake — it would rewrite evidence of consent. So this block has ONE
 * verb, GET, and there is deliberately no POST/PUT/PATCH/DELETE for a
 * later change to quietly add a "fix this row" affordance to.
 *
 * WITHDRAWING consent is a real and legitimate act, and it is NOT the same
 * thing as editing the record — it would be a NEW, additive event (a
 * withdrawal row with its own timestamp), leaving the original acceptance
 * intact. No such flow exists yet, and this route does not pretend one
 * does: profileConsent.captured is false with the reason attached.
 *
 * Everything else this tab must not do is enforced in the service (see
 * services/travellerConsent.service.ts): rows stay request-scoped, no
 * aggregate "has consented" is computed, and an old version's wording is
 * never filled in from today's text.
 * ═══════════════════════════════════════════════════════════════════════ */

router.get("/:id/consents", async (req: any, res: any) => {
  try {
    // Same edit-level gate as documents/holdings/trips. A consent ledger is
    // a record of what a named person legally agreed to — squarely in the
    // class of dossier a colleague has no business browsing, and no booking
    // flow needs.
    const ctx = await requireTravellerSubResourceAccess(req, res);
    if (!ctx) return;

    const ledger = await resolveConsentLedger(ctx.traveller._id, req.workspaceObjectId, {
      subjectUserId: ctx.traveller.claimedBy ? String(ctx.traveller.claimedBy) : null,
      profileConsentMessage: PROFILE_CONSENT_UNBUILT_MESSAGE,
    });

    res.json({
      ok: true,
      ...ledger,
      capabilities: {
        // Stated rather than left for the client to infer from the absence
        // of a write route — a disabled control and a missing endpoint
        // should agree for the same stated reason.
        canEdit: false,
        readOnlyReason:
          "Consent records are an audit trail of what was agreed and when. They can't be edited or removed.",
        // No withdrawal flow exists. Sent as an explicit false so the UI can
        // stay silent about withdrawal rather than offering a button that
        // does nothing, or implying consent cannot be withdrawn at all
        // (it can — just not here, and the copy says so).
        canWithdraw: false,
      },
    });
  } catch (err: any) {
    console.error("[workspace.travellers GET consents]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── PATCH /:id/tour-approver — CSTEP Admin only: set/clear this
 * traveller's three CSTEP mapping slots — tourApproverId (Approver),
 * officialUserId (Official user), financeUserId (Finance user). Started as
 * a single-field route (tourApproverId only); the three-person-mapping
 * addition widened its body contract to accept any subset of the three
 * keys in one save — a caller that only ever sends tourApproverId (the
 * original contract) behaves byte-for-byte as before. Deliberately its own,
 * CSTEP-specific gate (isCstepAdmin — SUPERADMIN/ADMIN/HR) rather than the
 * WORKSPACE_LEADER/APPROVER/REQUESTER write-RBAC (ensureTravellerWriteAccess)
 * that governs every other field on this model — these are CSTEP's own
 * routing concepts, separate from the general traveller-PII edit
 * permissions above. Any workspace user may go in any of the three slots —
 * no role restriction, same as the original Tour Approver rule. See
 * utils/cstepAccess.ts and routes/cstep.ts's CSTEP Phase 5 access-model
 * comment. ──────────────────────────────────────────────────────────── */

const CSTEP_MAPPING_SLOTS = ["tourApproverId", "officialUserId", "financeUserId"] as const;

/** Resolves one mapping slot's raw body value to either `undefined` (clear)
 * or a validated User ObjectId in this workspace — shared by all three
 * slots below so each gets identical validation. Flat (non-union) return
 * shape — `error` is simply unset on success — so callers can check `.ok`
 * without a discriminated-union narrow (this codebase runs with
 * strictNullChecks off). */
async function resolveCstepMappingSlot(
  raw: any,
  workspaceId: any,
): Promise<{ ok: boolean; value?: any; error?: string }> {
  if (raw === null || raw === "") return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, error: "must be a string user id, or null to clear" };
  const user: any = await User.findOne({ _id: raw, workspaceId }).select("_id").lean();
  if (!user) return { ok: false, error: "does not resolve to a user in this workspace" };
  return { ok: true, value: user._id };
}

router.patch("/:id/tour-approver", requireFeature("cstepEnabled"), async (req: any, res: any) => {
  try {
    if (!isCstepAdmin(req)) {
      return res.status(403).json({ error: "Only a CSTEP Admin can set the Approver/Official user/Finance user mapping" });
    }
    if (!requireWorkspaceContext(req, res)) return;

    const workspaceId = req.workspaceObjectId;
    const traveller: any = await TravellerProfile.findOne({ _id: req.params.id, workspaceId });
    if (!traveller) return res.status(404).json({ error: "Traveller not found" });

    const body = req.body || {};
    const providedSlots = CSTEP_MAPPING_SLOTS.filter((k) => k in body);
    if (providedSlots.length === 0) {
      return res.status(400).json({
        error: "Provide at least one of tourApproverId, officialUserId, financeUserId (pass null to clear it)",
      });
    }

    for (const slot of providedSlots) {
      const result = await resolveCstepMappingSlot(body[slot], workspaceId);
      if (!result.ok) return res.status(400).json({ error: `${slot} ${result.error}` });
      traveller[slot] = result.value;
    }

    await traveller.save();
    res.json({ ok: true, traveller: await writeReplyTraveller(req, traveller) });
  } catch (err: any) {
    console.error("[workspace.travellers PATCH tour-approver]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /:id/claim — explicit "Is this you?" self-link ─────────────── */

router.post("/:id/claim", async (req: any, res: any) => {
  try {
    if (isSuperAdmin(req)) return res.status(400).json({ error: "Claim is a member self-service action" });

    const customerId = req.workspace?.customerId;
    const member: any = await getActorMember(String(customerId), req.user?.email);
    if (!member || member.isActive === false) {
      return res.status(403).json({ error: "Not a member of this workspace" });
    }

    const workspaceId = req.workspaceObjectId;
    const traveller: any = await TravellerProfile.findOne({ _id: req.params.id, workspaceId });
    if (!traveller) return res.status(404).json({ error: "Traveller not found" });

    if (traveller.linkedMemberId && String(traveller.linkedMemberId) !== String(member._id)) {
      return res.status(409).json({ error: "This profile is already linked to a different member" });
    }

    const travellerEmail = normalizeEmail(traveller.email);
    const actorEmail = normalizeEmail(req.user?.email);
    if (!travellerEmail || travellerEmail !== actorEmail) {
      return res.status(403).json({ error: "This profile's email doesn't match your account — cannot claim" });
    }

    traveller.linkedMemberId = member._id;
    traveller.claimedBy = actorUserId(req);
    traveller.claimedAt = new Date();
    // One id per person (non-CSTEP; a CSTEP profile id is the employee id):
    // the profile takes the member's id when no other profile here holds it;
    // a member with no id takes the profile's.
    if (!(await isCstepWorkspace(workspaceId))) {
      const own = String(member.travelerId || "");
      if (own && own !== traveller.travelerId) {
        const held = await TravellerProfile.exists({ workspaceId, travelerId: own, _id: { $ne: traveller._id } });
        if (!held) traveller.travelerId = own;
      }
    }
    await traveller.save();
    if (!member.travelerId) await ensureMemberTravellerId(member._id, { keepBlankInCstep: true });

    res.json({ ok: true, traveller: await writeReplyTraveller(req, traveller, member) });
  } catch (err: any) {
    console.error("[workspace.travellers CLAIM]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /:id/self-confirm — "Yes, that's me" for a BLANK-email profile ──
 *
 * The repair for the one case /claim cannot reach: a workspace leader created
 * the profile (roster entry or bulk import) and left the email blank, so
 * /claim's exact-email test can never pass and the employee has no route
 * forward at all — they can neither see nor edit a profile that is about them.
 *
 * NINE CONDITIONS, ALL of which must hold. Any single failure refuses. Five of
 * them (4-8) are data rules and live in services/travellerIdentity.service.ts,
 * shared with GET /visa/travellers/me/candidates so the tier that OFFERS this
 * button and the action behind it can never disagree. The four request-level
 * ones stay here, alongside every other gate in this router:
 *
 *   1. not SUPERADMIN            2. active member of this workspace
 *   3. session workspace only    9. explicit { confirm: true }
 *
 * Identity written is claimedBy (a User id) — the key routes/visa.ts actually
 * resolves on. linkedMemberId rides along for REQUESTER self-edit rights
 * (ensureTravellerWriteAccess), never as the identity key.
 *
 * See infra/design/visa-self-service-identity-2026-08-10.md.
 * ──────────────────────────────────────────────────────────────────────── */
router.post("/:id/self-confirm", async (req: any, res: any) => {
  try {
    // ── 1. Not SUPERADMIN. Same posture as /claim: this is a member
    // self-service action, and a SUPERADMIN has no member identity to
    // confirm AS.
    if (isSuperAdmin(req)) {
      return res.status(400).json({ error: "Self-confirm is a member self-service action" });
    }

    // ── 9. Explicit confirmation. Checked early and cheaply: this route
    // exists precisely BECAUSE the link is not inferrable, so it must never
    // fire off an incidental POST.
    if (req.body?.confirm !== true) {
      return res.status(400).json({ error: "confirm: true is required" });
    }

    // ── 2. Active member of this workspace.
    const customerId = req.workspace?.customerId;
    const member: any = await getActorMember(String(customerId), req.user?.email);
    if (!member || member.isActive === false) {
      return res.status(403).json({ error: "Not a member of this workspace" });
    }

    // ── 3. Session workspace context, fail loud (never a quiet empty read),
    // and the traveller resolved by {_id, workspaceId} — never by id alone.
    if (!requireWorkspaceContext(req, res)) return;
    const workspaceId = req.workspaceObjectId;

    const target: any = await TravellerProfile.findOne({ _id: req.params.id, workspaceId })
      .select("_id")
      .lean();
    if (!target) return res.status(404).json({ error: "Traveller not found" });

    // ── 4-8. The data guard: unclaimed on both keys, no contradicting email,
    // a non-blank member name, unambiguous across ALL active profiles
    // (claimed and unclaimed alike), and the server's OWN re-derived match
    // equal to the id supplied — the last of which is what stops :id being
    // walked as an enumeration oracle.
    const verdict = await evaluateNameUniqueSelfConfirm({
      workspaceId,
      callerEmail: req.user?.email,
      memberName: member.name,
      targetId: String(req.params.id),
    });

    if (!verdict.ok) {
      identityLogger.info("visa.identity.self_confirm.refused", {
        actorUserId: actorUserId(req),
        actorEmail: normalizeEmail(req.user?.email),
        workspaceId: String(workspaceId),
        travellerId: String(req.params.id),
        action: "self_confirm",
        outcome: "refused",
        code: verdict.code,
      });
      return res.status(verdict.status).json({ error: verdict.error, code: verdict.code });
    }

    // All nine hold — write the link. claimedBy is the identity;
    // linkedMemberId is the write-access key that rides along.
    const doc: any = await TravellerProfile.findOne({ _id: verdict.traveller._id, workspaceId });
    if (!doc) return res.status(404).json({ error: "Traveller not found" });
    doc.claimedBy = actorUserId(req);
    doc.claimedAt = new Date();
    doc.linkedMemberId = member._id;
    await doc.save();

    identityLogger.info("visa.identity.self_confirm.linked", {
      actorUserId: actorUserId(req),
      actorEmail: normalizeEmail(req.user?.email),
      workspaceId: String(workspaceId),
      travellerId: String(doc._id),
      action: "self_confirm",
      outcome: "linked",
      tier: "NAME_UNIQUE",
    });

    res.json({ ok: true, traveller: await writeReplyTraveller(req, doc, member) });
  } catch (err: any) {
    console.error("[workspace.travellers SELF-CONFIRM]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── PATCH /:id/link-member — the admin link ──────────────────────────────
 *
 * The action the audit found missing entirely: no admin-side "link this
 * traveller to this member" existed anywhere, so recovering an unclaimed
 * profile required a leader to EDIT ITS EMAIL so the employee could then
 * claim it. This is also the fallback every self-confirm refusal points at
 * ("ask your workspace leader to link you").
 *
 * GATE: a workspace leader for this workspace, OR an ops user holding
 * visaApplication at WRITE/FULL. Deliberately NOT requireRoles("ADMIN") —
 * its ROLE_ALIASES expand ADMIN to include TENANT_ADMIN, a SaaS-HRMS
 * tenant's OWN admin, who would then be able to link travellers inside
 * another customer's workspace. Same reasoning admin.visa.roster.ts's header
 * already records for refusing that helper.
 *
 * Body: { memberId, reassign? }.
 * ──────────────────────────────────────────────────────────────────────── */

/**
 * Ops-side half of the link-member gate: a live visaApplication grant at
 * WRITE or FULL. Mirrors admin.visa.ts's userCanBeAssignedVisaCases exactly
 * — never let someone link a traveller who could not open the visa console
 * that link is for.
 */
async function actorHasVisaOpsWriteGrant(req: any): Promise<boolean> {
  const userId = actorUserId(req);
  if (!userId) return false;
  const perm: any = await UserPermission.findOne({ userId: String(userId), status: "active" })
    .select("modules.visaApplication")
    .lean();
  const access = perm?.modules?.visaApplication?.access || "NONE";
  return hasAccess(access, "WRITE");
}

router.patch("/:id/link-member", async (req: any, res: any) => {
  try {
    // Membership first (SUPERADMIN passes with member === null), then the
    // narrower link gate.
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;
    const workspaceId = req.workspaceObjectId;

    const isLeader = isWorkspaceLeaderActor(req, gate.member);
    if (!isLeader && !(await actorHasVisaOpsWriteGrant(req))) {
      return res.status(403).json({
        error: "Only a workspace leader or visa ops can link a traveller to a member",
      });
    }

    const memberId = normStr(req.body?.memberId);
    if (!memberId || !mongoose.isValidObjectId(memberId)) {
      return res.status(400).json({ error: "memberId is required" });
    }
    const reassign = req.body?.reassign === true;

    // SESSION-scoped, never body-scoped.
    const traveller: any = await TravellerProfile.findOne({ _id: req.params.id, workspaceId });
    if (!traveller) return res.status(404).json({ error: "Traveller not found" });

    // SAME-TENANT — the critical check on this route. memberId is
    // caller-supplied, so resolving it by _id alone would let a leader link
    // one of their own travellers to a member of a DIFFERENT customer.
    // customerId comes from the session workspace, never the body.
    const customerId = req.workspace?.customerId;
    const target: any = await CustomerMember.findOne({
      _id: memberId,
      customerId: String(customerId),
      isActive: true,
    })
      .select("_id email name travelerId")
      .lean();
    if (!target) return res.status(404).json({ error: "Member not found in this workspace" });

    // NO-LOGIN MEMBER -> REFUSE, never auto-provision. Identity here is a
    // User id; a member with no account has nothing to write into claimedBy.
    // Minting one inline (ensureAuthUserForCustomer is right there) would
    // create a credential nobody asked for, outside the invite flow that owns
    // account creation and its emails. The refusal names the fix instead.
    const targetUser: any = await User.findOne({ email: normalizeEmail(target.email) })
      .select("_id")
      .lean();
    if (!targetUser) {
      return res.status(409).json({
        error: "That member hasn't been invited yet — invite them first, then link.",
        code: "member_has_no_login",
      });
    }

    // Already linked to SOMEONE ELSE -> 409, overridable ONLY by an explicit
    // reassign. Re-pointing an identity link is a real operation, but it must
    // never be the accidental default.
    const claimedByOther =
      traveller.claimedBy && String(traveller.claimedBy) !== String(targetUser._id);
    const linkedToOther =
      traveller.linkedMemberId && String(traveller.linkedMemberId) !== String(target._id);
    if ((claimedByOther || linkedToOther) && !reassign) {
      return res.status(409).json({
        error: "This traveller is already linked to a different person. Pass reassign: true to move it.",
        code: "already_linked",
      });
    }

    const previousClaimedBy = traveller.claimedBy ? String(traveller.claimedBy) : null;

    traveller.claimedBy = targetUser._id;
    traveller.claimedAt = new Date();
    traveller.linkedMemberId = target._id;
    // Audit §27: the link also gives the profile the login's email when it
    // has none, and one traveller id for the person — the member's, unless
    // another profile here holds it; a member with no id takes the profile's.
    // Same rule as POST /:id/claim. CSTEP ids are employee ids: untouched.
    // The login was found by the member's email just above, so that is the
    // linked login's address.
    if (!normalizeEmail(traveller.email) && normalizeEmail(target.email)) traveller.email = normalizeEmail(target.email);
    if (!(await isCstepWorkspace(workspaceId))) {
      const own = String(target.travelerId || "");
      if (own && own !== traveller.travelerId) {
        const held = await TravellerProfile.exists({ workspaceId, travelerId: own, _id: { $ne: traveller._id } });
        if (!held) traveller.travelerId = own;
      }
    }
    await traveller.save();
    if (!target.travelerId) await ensureMemberTravellerId(target._id, { keepBlankInCstep: true });

    identityLogger.info("visa.identity.link_member.linked", {
      actorUserId: actorUserId(req),
      actorEmail: normalizeEmail(req.user?.email),
      workspaceId: String(workspaceId),
      travellerId: String(traveller._id),
      action: "link_member",
      outcome: "linked",
      via: isLeader ? "workspace_leader" : "visa_ops_grant",
      targetMemberId: String(target._id),
      targetUserId: String(targetUser._id),
      reassigned: !!(claimedByOther || linkedToOther),
      previousClaimedBy,
    });

    res.json({ ok: true, traveller: await writeReplyTraveller(req, traveller, gate.member) });
  } catch (err: any) {
    console.error("[workspace.travellers LINK-MEMBER]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /auto-capture — passenger-step submit, not post-ticket ──────
 *
 * Fired by SBTPassengers.tsx when the user clicks Continue (Passengers ->
 * Seats), NOT after ticketing — the checkbox says "save for next time," not
 * "save if this booking completes," and the SBT session's ~13min TTL makes
 * re-entering lost passport details a worse failure mode than an occasional
 * stray profile from an abandoned booking (editable/deletable in
 * Travellers). Replaces the five post-ticket hooks that used to live in
 * sbt.flights.ts — this is the only capture entry point now.
 *
 * Same "system side effect, not a manage-travellers action" RBAC posture as
 * before: no requireRoles beyond the router-wide requireAuth/requireWorkspace
 * — any authenticated member can trigger capture for passengers on their own
 * in-progress booking.
 *
 * Fire-and-forget, same principle as the post-ticket hooks it replaces:
 * autoCaptureTravellersFromBooking is NOT awaited, so the write can never
 * delay the client's navigation to Seats. The frontend doesn't await this
 * endpoint's response either — see SBTPassengers.tsx.
 */
router.post("/auto-capture", (req: any, res: any) => {
  try {
    // CSTEP captures with a blank travelerId (an admin assigns the employee
    // id later) instead of minting one — resolved inside the same
    // fire-and-forget chain so the response is still never delayed.
    isCstepWorkspace(req.workspaceObjectId)
      .then((cstep) =>
        autoCaptureTravellersFromBooking({
          workspaceId: req.workspaceObjectId,
          customerId: req.workspace?.customerId,
          createdBy: actorUserId(req),
          passengers: req.body?.passengers,
          cstep,
        }),
      )
      .catch((err: any) => console.error("[auto-capture]", err?.message));
  } catch (err: any) {
    console.error("[auto-capture] failed synchronously", err?.message);
  }
  res.json({ accepted: true });
});

/* ── Bulk import — template / preview / commit / export ───────────────
 *
 * Real multer + ExcelJS triad (customerUsers.ts's version turned out to be
 * incomplete on inspection — its /bulk is CSV-only and it has no
 * template/download route at all; UserCreation.tsx's template buttons call
 * a route that doesn't exist). This one is genuinely complete: CSV via the
 * shared utils/csv.ts parser (same as customerUsers.ts's own CSV path),
 * XLSX via ExcelJS, template + export via ExcelJS.
 *
 * Two-step commit: preview (dryRun) never writes; commit re-parses the
 * SAME re-uploaded file and re-runs matching against LIVE data rather than
 * trusting the client's cached preview — correct even if the workspace's
 * traveller list changed between preview and commit.
 * ──────────────────────────────────────────────────────────────────── */

// Parsing, header mapping, cell coercion, the upload limits and the
// template/export writer live in utils/sheetImport.ts (shared with the CSTEP
// vendor import). What stays here is the traveller-specific part: the
// columns, the header map, and processBulkRows' per-row rules.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const TEMPLATE_COLUMNS = [
  "Title", "First Name", "Middle Name", "Last Name", "Gender", "Date of Birth",
  "Nationality", "Passport Number", "Passport Expiry", "Passport Issue Country",
  "Passport Issue Date", "Mobile", "Email", "Department",
  "Frequent Flyer Airline", "Frequent Flyer Number",
];

// CSTEP files lead with the employee id, which becomes the travelerId, and
// end with the traveller's two per-diem rates (₹/day, honoured only for a
// CSTEP Admin importer — see processBulkRows). Every other workspace's
// template is unchanged.
const CSTEP_TEMPLATE_COLUMNS = [
  "Employee ID", ...TEMPLATE_COLUMNS,
  PER_DIEM_RATE_LABELS.perDiemRateDomesticInr, PER_DIEM_RATE_LABELS.perDiemRateInternationalInr,
];

// Normalized header (lowercase, alphanumeric-only) -> internal field name.
// The template IS the contract — no fuzzy alias guessing beyond
// case/whitespace/punctuation tolerance.
const HEADER_FIELD_MAP: Record<string, string> = {
  title: "title",
  firstname: "firstName",
  middlename: "middleName",
  lastname: "lastName",
  gender: "gender",
  dateofbirth: "dob",
  nationality: "nationality",
  passportnumber: "passportNo",
  passportexpiry: "passportExpiry",
  passportissuecountry: "passportIssueCountry",
  passportissuedate: "passportIssueDate",
  mobile: "mobile",
  email: "email",
  // The CSV carries department NAMES, not ids — a spreadsheet author has
  // no way to know an ObjectId. Resolved to Department._id per row against
  // the importing workspace; an unmatched name REJECTS the row.
  department: "departmentName",
  frequentflyerairline: "ffAirline",
  frequentflyernumber: "ffNumber",
  // Read ONLY for a CSTEP workspace (processBulkRows' `cstep`); elsewhere
  // the column is ignored, exactly as an unknown column always was.
  employeeid: "employeeId",
  // CSTEP only, and only for a CSTEP Admin importer (processBulkRows'
  // `perDiemAdmin`). "Per Diem Domestic (₹/day)" normalises to
  // "perdiemdomesticday"; the bare "Per Diem Domestic" is accepted too.
  perdiemdomesticday: "perDiemRateDomesticInr",
  perdiemdomestic: "perDiemRateDomesticInr",
  perdieminternationalday: "perDiemRateInternationalInr",
  perdieminternational: "perDiemRateInternationalInr",
};

interface BulkRowOutcome extends SheetRowOutcome {
  firstName: string;
  lastName: string;
  email?: string;
  travelerId?: string;
  // CSTEP login auto-provisioning (additive) — set only on commit
  // (dryRun=false); a row can succeed as create/update even when no login
  // could be created/linked (e.g. no email on the row), so this never
  // fails the row itself — see ensureCstepTravellerLogin's doc comment.
  loginCreated?: boolean;
  loginNote?: string;
}

/** A per-diem cell, raw: an xlsx number stays a number, everything else is
 * read as text. */
function perDiemCell(v: any): any {
  return typeof v === "number" ? v : cellToString(v);
}

/**
 * Shared by preview (dryRun=true, no writes) and commit (dryRun=false).
 * Tier 1 (email) or Tier 2 (name+DOB past the conflict guard) matches
 * UPDATE the existing profile — only fields the row actually provides,
 * a blank cell never clears existing data. Anything weaker creates a new
 * profile with source: "BULK_IMPORT". Every row gets exactly one outcome,
 * so a partial/failed batch is never silent.
 */
async function processBulkRows(
  workspaceId: any,
  customerId: any,
  uid: string,
  rawRows: Record<string, any>[],
  dryRun: boolean,
  actorEmail?: string,
  cstep = false,
  // The importer is a CSTEP Admin: only then are the per-diem columns read.
  // For anyone else they are ignored (the row still imports) and the
  // outcome says so.
  perDiemAdmin = false,
  // Audit §23.1 piece 4: the upload's one "Give sign-in access" choice.
  // Outside CSTEP a row's login (and invite email) is made only when true.
  giveSignInAccess = false,
): Promise<BulkRowOutcome[]> {
  const outcomes: BulkRowOutcome[] = [];
  // CSTEP: employee id -> the row that took it, so a file can't use one twice.
  const employeeIdRows = new Map<string, number>();

  // ONE query per file at most, scoped to the importing workspace, and none
  // at all for a file whose Department column is absent or entirely blank —
  // which is every file uploaded before this column existed. Every row's
  // department name is matched against THIS map and nothing else, so a name
  // can never resolve against another tenant's departments.
  let departmentsByLowerName: Map<string, any> | null = null;
  const loadDepartments = async () => {
    if (!departmentsByLowerName) departmentsByLowerName = await loadDepartmentsByLowerName(workspaceId);
    return departmentsByLowerName;
  };

  await forEachSheetRow(rawRows, HEADER_FIELD_MAP, async (mapped, rowNumber) => {

    const firstName = cellToString(mapped.firstName);
    const lastName = cellToString(mapped.lastName);
    if (!firstName || !lastName) {
      outcomes.push({ rowNumber, firstName, lastName, action: "skip", reason: "Missing required First Name or Last Name" });
      return;
    }

    const email = cellToString(mapped.email).toLowerCase();
    if (email && !EMAIL_RE.test(email)) {
      outcomes.push({ rowNumber, firstName, lastName, email, action: "skip", reason: "Invalid email format" });
      return;
    }

    const dob = normalizeDateField(mapped.dob, "Date of Birth");
    if (dob.error) { outcomes.push({ rowNumber, firstName, lastName, email, action: "skip", reason: dob.error }); return; }
    const passportExpiry = normalizeDateField(mapped.passportExpiry, "Passport Expiry");
    if (passportExpiry.error) { outcomes.push({ rowNumber, firstName, lastName, email, action: "skip", reason: passportExpiry.error }); return; }
    const passportIssueDate = normalizeDateField(mapped.passportIssueDate, "Passport Issue Date");
    if (passportIssueDate.error) { outcomes.push({ rowNumber, firstName, lastName, email, action: "skip", reason: passportIssueDate.error }); return; }

    const nationality = cellToString(mapped.nationality);
    const passportIssueCountry = cellToString(mapped.passportIssueCountry);

    // DEPARTMENT — name -> Department._id, case-insensitive exact match
    // inside this workspace. Deliberately sits ABOVE the dryRun branch so
    // preview and commit reject identically: a name that fails here must
    // show up in the preview the user reads BEFORE committing, not for the
    // first time on commit.
    //
    // An unmatched name REJECTS the row. It does not auto-create the
    // department (that would let a typo mint a permanent org record), and
    // it does not import the traveller department-less (that silently
    // drops data the author explicitly supplied, and the row would look
    // like a success). The reason names the exact unmatched value so it
    // can be fixed in the sheet.
    const departmentName = cellToString(mapped.departmentName);
    let departmentId: any;
    if (departmentName) {
      const hit = (await loadDepartments()).get(departmentName.toLowerCase());
      if (!hit) {
        outcomes.push({
          rowNumber, firstName, lastName, email,
          action: "skip",
          reason: `Unknown department "${departmentName}" — it must already exist in this workspace. Add it under Master Data first, or correct the spelling.`,
        });
        return;
      }
      if (hit.ambiguous) {
        outcomes.push({
          rowNumber, firstName, lastName, email,
          action: "skip",
          reason: `Department "${departmentName}" matches more than one department in this workspace — rename one so the names differ by more than case.`,
        });
        return;
      }
      departmentId = hit._id;
    }

    const match = await findMatchingTraveller(workspaceId, {
      email, firstName, lastName, dob: dob.value, nationality, passportIssueCountry,
    });

    // CSTEP: the Employee ID column is the travelerId and is required on
    // every row. Same above-the-dryRun placement as Department, so preview
    // and commit refuse identically. An import can fill a BLANK id but never
    // rewrite one that is set — that is the re-map script's job.
    let employeeId = "";
    if (cstep) {
      employeeId = normalizeEmployeeId(cellToString(mapped.employeeId));
      const skip = (reason: string) => outcomes.push({ rowNumber, firstName, lastName, email, action: "skip", reason });
      const problem = employeeIdProblem(employeeId);
      if (problem) { skip(problem); return; }
      if (employeeIdRows.has(employeeId)) {
        skip(`Employee ID ${employeeId} is also used on row ${employeeIdRows.get(employeeId)} of this file`);
        return;
      }
      const existingId = match?.profile?.travelerId || "";
      if (existingId && existingId !== employeeId) {
        skip(`Matches ${[match!.profile.firstName, match!.profile.lastName].filter(Boolean).join(" ")}, whose employee id is ${existingId} — an import can't change it (use the CSTEP re-map)`);
        return;
      }
      const holder = await findTravelerIdHolder(workspaceId, employeeId, match?.profile?._id);
      if (holder) { skip(duplicateEmployeeIdMessage(employeeId, holder)); return; }
      employeeIdRows.set(employeeId, rowNumber);
    }

    // CSTEP per-diem rates — same above-the-dryRun placement, so a bad
    // value shows in the preview. Blank = leave the existing rate alone.
    const perDiemRates: Partial<Record<PerDiemRateField, number>> = {};
    let perDiemNote: string | undefined;
    if (cstep) {
      const supplied = PER_DIEM_RATE_FIELDS.filter((f) => perDiemCell(mapped[f]) !== "");
      if (supplied.length && !perDiemAdmin) {
        perDiemNote = "Per-diem columns ignored — only a CSTEP Admin can set per-diem rates.";
      } else {
        for (const field of supplied) {
          const parsed = parsePerDiemRate(perDiemCell(mapped[field]), PER_DIEM_RATE_LABELS[field]);
          if (parsed.error) {
            outcomes.push({ rowNumber, firstName, lastName, email, action: "skip", reason: parsed.error });
            return;
          }
          if (!parsed.blank) perDiemRates[field] = parsed.value;
        }
      }
    }
    const withPerDiemNote = (reason?: string) => [reason, perDiemNote].filter(Boolean).join(" ") || undefined;

    if (dryRun) {
      outcomes.push({
        rowNumber,
        firstName,
        lastName,
        email,
        action: match ? "update" : "create",
        travelerId: cstep ? employeeId : match?.profile?.travelerId,
        reason: withPerDiemNote(
          match
            ? `Matches existing traveller ${match.profile.travelerId} by ${match.tier === 1 ? "email" : "name + date of birth"} — will update, not duplicate.`
            : undefined,
        ),
      });
      return;
    }

    const title = cellToString(mapped.title);
    const middleName = cellToString(mapped.middleName);
    const gender = cellToString(mapped.gender);
    const passportNo = cellToString(mapped.passportNo);
    const mobile = cellToString(mapped.mobile);
    const ffAirline = cellToString(mapped.ffAirline);
    const ffNumber = cellToString(mapped.ffNumber);

    if (match) {
      const doc: any = match.profile;
      applyTravellerFields(doc, {
        title, firstName, middleName, lastName, gender,
        dob: dob.value, nationality,
        passportNo, passportExpiry: passportExpiry.value,
        passportIssueCountry, passportIssueDate: passportIssueDate.value,
        mobile, email,
      });
      // Same rule as every other bulk field: a blank cell never clears
      // existing data, so an unset Department column leaves the
      // traveller's current department alone.
      if (departmentId) doc.departmentId = departmentId;
      if (ffAirline || ffNumber) doc.frequentFlyer = [{ airline: ffAirline || undefined, number: ffNumber || undefined }];
      // Fills a blank id (checked above: a set one is never changed here).
      if (cstep) {
        doc.travelerId = employeeId;
        doc.employeeId = employeeId;
      }
      // Only the rates the row supplied — a blank cell keeps the stored one.
      for (const [field, value] of Object.entries(perDiemRates)) doc[field] = value;

      let loginCreated: boolean | undefined;
      let loginNote: string | undefined;
      // Never overwrite an existing claim — a matched (updated) profile may
      // already be linked to a different login via the explicit "Is this
      // you?" claim flow; only link if it's still unclaimed.
      if (email && !doc.claimedBy) {
        const fullName = [firstName, lastName].filter(Boolean).join(" ");
        const login = await ensureCstepTravellerLogin({ email, name: fullName, customerId, workspaceId, inviterEmail: actorEmail, createLogin: cstep || giveSignInAccess });
        if (login.userId) {
          doc.claimedBy = login.userId;
          doc.claimedAt = new Date();
          loginCreated = login.created;
        } else {
          loginNote = login.note;
        }
      } else if (!email) {
        loginNote = "No email — login not created";
      }

      try {
        await doc.save();
      } catch (err: any) {
        // The partial unique index catching a race the check above missed.
        if (!(cstep && err?.code === 11000)) throw err;
        outcomes.push({ rowNumber, firstName, lastName, email, action: "skip", reason: `Employee ID ${employeeId} is already used in this workspace` });
        return;
      }
      outcomes.push({ rowNumber, firstName, lastName, email, action: "update", travelerId: doc.travelerId, loginCreated, loginNote, reason: withPerDiemNote() });
    } else {
      // Non-CSTEP: one id per person (the member's, else the company's next
      // number) and the member link, found server-side by email.
      const assign = () => assignNewProfileTravellerId({ workspaceId, customerId, email });
      let linkedMemberId: any = null;
      let travelerId = employeeId;
      if (!cstep) ({ travelerId, linkedMemberId } = await assign());
      const bulkDoc: any = {
          workspaceId,
          travelerId,
          ...(linkedMemberId ? { linkedMemberId } : {}),
          ...(cstep ? { employeeId } : {}),
          departmentId: departmentId || null,
          title: title || undefined,
          firstName,
          middleName: middleName || undefined,
          lastName,
          gender: gender || undefined,
          dob: dob.value || undefined,
          nationality: nationality || undefined,
          passportNo: passportNo || undefined,
          passportExpiry: passportExpiry.value || undefined,
          passportIssueCountry: passportIssueCountry || undefined,
          passportIssueDate: passportIssueDate.value || undefined,
          mobile: mobile || undefined,
          email: email || undefined,
          frequentFlyer: ffAirline || ffNumber ? [{ airline: ffAirline || undefined, number: ffNumber || undefined }] : [],
          ...perDiemRates,
          createdBy: uid,
          source: "BULK_IMPORT",
      };
      let created: any;
      try {
        try {
          created = await TravellerProfile.create(bulkDoc);
        } catch (err: any) {
          if (cstep || err?.code !== 11000) throw err;
          bulkDoc.travelerId = (await assign()).travelerId; // taken meanwhile: the next free id
          created = await TravellerProfile.create(bulkDoc);
        }
      } catch (err: any) {
        if (!(cstep && err?.code === 11000)) throw err;
        outcomes.push({ rowNumber, firstName, lastName, email, action: "skip", reason: `Employee ID ${employeeId} is already used in this workspace` });
        return;
      }

      let loginCreated: boolean | undefined;
      let loginNote: string | undefined;
      if (email) {
        const fullName = [firstName, lastName].filter(Boolean).join(" ");
        const login = await ensureCstepTravellerLogin({ email, name: fullName, customerId, workspaceId, inviterEmail: actorEmail, createLogin: cstep || giveSignInAccess });
        if (login.userId) {
          created.claimedBy = login.userId;
          created.claimedAt = new Date();
          await created.save();
          loginCreated = login.created;
        } else {
          loginNote = login.note;
        }
      } else {
        loginNote = "No email — login not created";
      }

      outcomes.push({ rowNumber, firstName, lastName, email, action: "create", travelerId: created.travelerId, loginCreated, loginNote, reason: withPerDiemNote() });
    }
  });

  return outcomes;
}

async function requireBulkAccess(req: any, res: any): Promise<{ member: any | null } | null> {
  const gate = await requireActiveMember(req, res);
  if (!gate) return null;
  const { member } = gate;
  const role = normalizeRole(member?.role);
  const approverCanManage = role === "APPROVER" ? await getApproverCanManage(req.workspaceObjectId) : true;
  const bulkGate = ensureTravellerWriteAccess(actorUserId(req), member, approverCanManage, null, "bulk");
  if (!bulkGate.ok) {
    res.status((bulkGate as any).status).json({ error: (bulkGate as any).error });
    return null;
  }
  return { member };
}

/* ── GET /template/download ───────────────────────────────────────────── */

router.get("/template/download", async (req: any, res: any) => {
  try {
    const gate = await requireBulkAccess(req, res);
    if (!gate) return;

    const columns = (await isCstepWorkspace(req.workspaceObjectId)) ? CSTEP_TEMPLATE_COLUMNS : TEMPLATE_COLUMNS;
    await sendSheet(res, {
      format: req.query.format === "xlsx" ? "xlsx" : "csv",
      filename: "travellers-template",
      sheetName: "Travellers",
      columns,
    });
  } catch (err: any) {
    console.error("[workspace.travellers TEMPLATE]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /bulk/preview — dry run, no writes ──────────────────────────── */

router.post("/bulk/preview", sheetUpload.single("file"), async (req: any, res: any) => {
  try {
    const gate = await requireBulkAccess(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;

    const sheet = await readUploadedSheet(req.file);
    if (sheet.error !== undefined) return res.status(400).json({ error: sheet.error });
    const rawRows = sheet.rows;

    const workspaceId = req.workspaceObjectId;
    const customerId = req.workspace?.customerId;
    const uid = actorUserId(req);
    const cstep = await isCstepWorkspace(workspaceId);
    const results = await processBulkRows(workspaceId, customerId, uid, rawRows, true, undefined, cstep, cstep && isCstepAdmin(req));

    res.json({ ok: true, totalRows: results.length, maxRows: MAX_SHEET_ROWS, results });
  } catch (err: any) {
    console.error("[workspace.travellers BULK PREVIEW]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /bulk/commit — re-parses the re-uploaded file, writes for real */

router.post("/bulk/commit", sheetUpload.single("file"), async (req: any, res: any) => {
  try {
    const gate = await requireBulkAccess(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;

    const sheet = await readUploadedSheet(req.file);
    if (sheet.error !== undefined) return res.status(400).json({ error: sheet.error });
    const rawRows = sheet.rows;

    const workspaceId = req.workspaceObjectId;
    const customerId = req.workspace?.customerId;
    const uid = actorUserId(req);
    const cstep = await isCstepWorkspace(workspaceId);
    const giveSignInAccess = String(req.body?.giveSignInAccess ?? "").trim().toLowerCase() === "true";
    const results = await processBulkRows(workspaceId, customerId, uid, rawRows, false, req.user?.email, cstep, cstep && isCstepAdmin(req), giveSignInAccess);

    const created = results.filter((r) => r.action === "create").length;
    const updated = results.filter((r) => r.action === "update").length;
    const skipped = results.filter((r) => r.action === "skip").length;
    const loginsCreated = results.filter((r) => r.loginCreated).length;

    res.json({ ok: true, totalRows: results.length, created, updated, skipped, loginsCreated, results });
  } catch (err: any) {
    console.error("[workspace.travellers BULK COMMIT]", err.message);
    res.status(500).json({ error: err.message });
  }
});

/* ── GET /export/download — the workspace's own travellers, masked ───── */

router.get("/export/download", async (req: any, res: any) => {
  try {
    const gate = await requireActiveMember(req, res);
    if (!gate) return;
    if (!requireWorkspaceContext(req, res)) return;

    const workspaceId = req.workspaceObjectId;
    const cstep = await isCstepWorkspace(workspaceId);
    const docs = await TravellerProfile.find({ workspaceId, isActive: true })
      .select("travelerId title firstName middleName lastName gender dob nationality passportNo passportExpiry passportIssueCountry passportIssueDate mobile email frequentFlyer perDiemRateDomesticInr perDiemRateInternationalInr claimedBy linkedMemberId")
      .sort({ firstName: 1, lastName: 1 })
      .lean();

    // Full passport numbers stay SUPERADMIN-only here, and are logged per
    // traveller before the file is built (no log, no numbers). The DOB
    // follows the identity rule per row (services/identityPiiAccess.ts).
    const viewer = await resolveIdentityViewer(req, { member: gate.member });
    let full = isSuperAdmin(req);
    if (full) {
      const withPassport = (docs as any[]).filter((d) => d.passportNo);
      full = await recordIdentityAccess(
        viewer,
        withPassport.map((d) => ({
          basis: "SUPERADMIN" as const,
          subjectType: "TRAVELLER_PROFILE" as const,
          subjectId: String(d._id),
          workspaceId,
          surface: "GET /api/workspace/travellers/export/download",
          fields: d.dob ? ["passportNo", "dob"] : ["passportNo"],
        })),
      );
    }
    // DOBs: full for the caller's own row; full for a Workspace Leader /
    // staff with the identity grant only after one log row per traveller
    // (a SUPERADMIN's rows above already list "dob"). No log, no DOBs.
    const dobBasis = (d: any) => (d.dob ? identityBasisFor(viewer, d, "view") : null);
    let dobsLogged = full;
    if (!full) {
      const entries = (docs as any[])
        .filter((d) => { const b = dobBasis(d); return b && b !== "SELF"; })
        .map((d) => ({
          basis: dobBasis(d) as IdentityAccessEntry["basis"],
          subjectType: "TRAVELLER_PROFILE" as const,
          subjectId: String(d._id),
          workspaceId,
          surface: "GET /api/workspace/travellers/export/download",
          fields: ["dob"],
        }));
      dobsLogged = entries.length ? await recordIdentityAccess(viewer, entries) : true;
    }
    const dobFor = (d: any) => {
      const b = dobBasis(d);
      return b === "SELF" || (b && dobsLogged) ? d.dob : maskDateOfBirth(d.dob);
    };
    const rows = (docs as any[]).map((d) => [
      d.travelerId || "",
      d.title || "",
      d.firstName || "",
      d.middleName || "",
      d.lastName || "",
      d.gender || "",
      dobFor(d) || "",
      d.nationality || "",
      full ? d.passportNo || "" : maskTailId(d.passportNo) || "",
      d.passportExpiry || "",
      d.passportIssueCountry || "",
      d.passportIssueDate || "",
      d.mobile || "",
      d.email || "",
      d.frequentFlyer?.[0]?.airline || "",
      d.frequentFlyer?.[0]?.number || "",
      // CSTEP: the per-diem rates, blank when the traveller has none of
      // their own (settlement then uses the policy).
      ...(cstep ? PER_DIEM_RATE_FIELDS.map((f) => (typeof d[f] === "number" ? d[f] : "")) : []),
    ]);

    const columns = [
      cstep ? "Employee ID" : "Traveler ID", "Title", "First Name", "Middle Name", "Last Name", "Gender", "Date of Birth",
      "Nationality", "Passport", "Passport Expiry", "Passport Issue Country", "Passport Issue Date",
      "Mobile", "Email", "Frequent Flyer Airline", "Frequent Flyer Number",
      ...(cstep ? PER_DIEM_RATE_FIELDS.map((f) => PER_DIEM_RATE_LABELS[f]) : []),
    ];

    await sendSheet(res, {
      format: req.query.format === "xlsx" ? "xlsx" : "csv",
      filename: "travellers-export",
      sheetName: "Travellers",
      columns,
      rows,
      width: 18,
    });
  } catch (err: any) {
    console.error("[workspace.travellers EXPORT]", err.message);
    res.status(500).json({ error: err.message });
  }
});

export default router;
