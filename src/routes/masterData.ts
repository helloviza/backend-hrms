// apps/backend/src/routes/masterData.ts
import { Router, Request } from "express";
import { randomBytes } from "crypto";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import Onboarding from "../models/Onboarding.js";
import MasterData from "../models/MasterData.js";
import User from "../models/User.js";
import Vendor from "../models/Vendor.js";
import Customer, { normalizeCustomerLegalName } from "../models/Customer.js";
import Employee from "../models/Employee.js";
import DocumentModel from "../models/Document.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { ensureCustomerWorkspace } from "../services/customerWorkspace.service.js";
import {
  applyLegacyGstFields,
  assertCompanyChangeAllowed,
  ensureRegistrationFromOnboarding,
  preflightOnboardingGstin,
  sendGstRegistrationError,
} from "../services/gstRegistrations.js";
import { canManageGstRegistrations } from "../services/gstRegistrationAccess.js";
import { requireAuth } from "../middleware/auth.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { requireAnyPermission } from "../middleware/requirePermission.js";
import { scopedFindById } from "../middleware/scopedFindById.js";
import { validateObjectId } from "../middleware/validateObjectId.js";
import { sendMail } from "../utils/mailer.js";
import { sendCredentialsEmail } from "../utils/credentialsEmail.js";
import { sendOnboardingWelcomeEmail } from "../utils/onboardingWelcomeEmail.js";
import { sendEmployeeWelcomeEmail, sendClientWelcomeEmail } from "../utils/employeeWelcomeEmail.js";
import { issueSetPasswordLink, ONBOARDING_LINK_TTL_MS } from "../utils/setPasswordLink.js";
import { UserPermission } from "../models/UserPermission.js";
import CustomerMember from "../models/CustomerMember.js";
import { ensureMemberTravellerId } from "../utils/travelerId.js";
import { GST_STATE_CODES } from "../utils/gstDetection.js";
import { getCompanySettings } from "../models/CompanySettings.js";
import { isPlatformStaff } from "../middleware/requirePlatformAdmin.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";
import { promotePersonName, suggestLoginPersonName } from "../services/personNames.js";
import {
  GST_STATUSES,
  normalizeGstStatus,
  gstStatusFromForm,
  validateRegisteredGstin,
} from "../utils/customerGst.js";
import { resolveDefaultInvoiceLayout, type InvoiceLayout } from "../utils/invoiceLayout.js";


const router = Router();

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function isHrmsAdmin(currentUser: any): boolean {
  if (!currentUser) return false;
  const roles: string[] = [];

  if (Array.isArray(currentUser.roles)) roles.push(...currentUser.roles);
  if (currentUser.role) roles.push(currentUser.role);
  if (currentUser.hrmsAccessLevel) roles.push(currentUser.hrmsAccessLevel);
  if (currentUser.hrmsAccessRole) roles.push(currentUser.hrmsAccessRole);

  const upper = roles.map((r) => String(r).toUpperCase());
  return (
    upper.includes("ADMIN") ||
    upper.includes("SUPER_ADMIN") ||
    upper.includes("SUPERADMIN") ||
    upper.includes("HR_ADMIN")
  );
}

/* -------------------------------------------------------------------------- */
/* ✅ PASTE syncEmployeeRecord RIGHT HERE                                     */
/* -------------------------------------------------------------------------- */

/** Map an onboarding document `kind` (id|address|edu|offer|other) to a
 *  Document collection category. Falls back to OTHER for anything unknown. */
function mapOnboardingKindToCategory(kind: any): string {
  switch (String(kind || "").toLowerCase()) {
    case "id":
    case "address":
      return "IDENTITY";
    case "edu":
      return "EDUCATION";
    case "offer":
      return "EMPLOYMENT";
    default:
      return "OTHER";
  }
}

/** Per-record outcome of a document migration, used for backfill reporting. */
export type OnboardingDocMigrationResult = {
  skippedNoWorkspace: boolean; // true → user had no resolvable workspaceId
  total: number; // onboarding docs with a usable key that were considered
  migrated: number; // newly inserted (or "would insert" in dry-run)
  duplicates: number; // already present in Document collection (dedup)
  errors: number; // per-doc failures (logged, non-fatal)
};

/** Migrate an onboarding record's documents[] into the Document collection so
 *  they surface in the employee's Document Vault (/profile/team → Documents).
 *  Idempotent: dedups by { workspaceId, userId, key } so repeated promotions
 *  (incl. the alreadyExists path) and re-running the backfill never create
 *  duplicates. Downloads still go through the authorized presigned
 *  /documents/:id/url endpoint — bucket stays private.
 *
 *  Shared by the promotion path (POST /master-data/:id/promote-employee) and
 *  the one-shot backfill script (scripts/backfillOnboardingDocuments.ts).
 *  `dryRun` reports what would happen without writing; `onLog` receives a
 *  verbose per-document line. */
export async function migrateOnboardingDocuments({
  user,
  onboardingDoc,
  dryRun = false,
  onLog,
}: {
  user: any;
  onboardingDoc: any;
  dryRun?: boolean;
  onLog?: (msg: string) => void;
}): Promise<OnboardingDocMigrationResult> {
  const result: OnboardingDocMigrationResult = {
    skippedNoWorkspace: false,
    total: 0,
    migrated: 0,
    duplicates: 0,
    errors: 0,
  };

  const workspaceId =
    user?.workspaceId || user?.customerId || user?.businessId || null;
  // Document.workspaceId is required + DocumentVault filters by it; without a
  // workspace the migrated docs could never be matched, so skip safely.
  if (!user?._id || !workspaceId) {
    result.skippedNoWorkspace = true;
    return result;
  }

  const docs = Array.isArray(onboardingDoc?.documents)
    ? onboardingDoc.documents
    : [];

  for (const d of docs) {
    const key = d?.objectKey || d?.key || d?.Key || d?.path || d?.s3Key || "";
    if (!key) continue;
    result.total++;
    const name =
      d?.name || d?.filename || d?.originalName || key.split("/").pop() || "Document";

    try {
      if (dryRun) {
        const exists = await DocumentModel.exists({
          workspaceId,
          userId: user._id,
          key,
        });
        if (exists) {
          result.duplicates++;
          onLog?.(`    [dry-run] already present: ${key}`);
        } else {
          result.migrated++;
          onLog?.(`    [dry-run] would migrate: ${key} ("${name}")`);
        }
        continue;
      }

      const r = await DocumentModel.updateOne(
        { workspaceId, userId: user._id, key },
        {
          $setOnInsert: {
            workspaceId,
            userId: user._id,
            uploadedBy: user._id,
            category: mapOnboardingKindToCategory(d?.kind),
            name,
            key,
            contentType: d?.contentType || undefined,
            fileSize: d?.fileSize || undefined,
            verificationStatus: "PENDING",
          },
        },
        { upsert: true },
      );

      if ((r as any)?.upsertedCount > 0) {
        result.migrated++;
        onLog?.(`    migrated: ${key} ("${name}")`);
      } else {
        result.duplicates++;
        onLog?.(`    already present: ${key}`);
      }
    } catch (err) {
      result.errors++;
      console.error("[promote-employee] document migration failed:", key, err);
      onLog?.(`    ERROR: ${key} → ${(err as any)?.message || err}`);
    }
  }

  return result;
}

async function syncEmployeeRecord({
  user,
  onboardingDoc,
  form,
}: {
  user: any;
  onboardingDoc: any;
  form: any;
}) {
  if (!user?._id) return;

  const base: any = {
    name: user.name || user.fullName,
    fullName: user.name || user.fullName,
    email: user.email,
    phone: user.phone,

    employeeCode: user.employeeCode,
    employeeId: user.employeeCode,

    department: user.department || "",
    designation: user.designation || "",
    location: user.jobLocation || "",

    status: user.status || "ACTIVE",
    isActive: true,

    joiningDate:
      user.dateOfJoining ? new Date(user.dateOfJoining) : undefined,

    onboardingId: onboardingDoc._id,
    onboardingSnapshot: form,

    ownerId: user._id,
    workspaceId: user.workspaceId || user.customerId || user.businessId || null,
  };

  // Onboarding link, then owner, then email/code — and an email/code match is
  // only taken when that row is not tied to a different onboarding or owner,
  // so one employee's row is never overwritten with another's data.
  const belongsHere = (e: any) =>
    e &&
    (!e.onboardingId || String(e.onboardingId) === String(onboardingDoc._id)) &&
    (!e.ownerId || String(e.ownerId) === String(user._id));
  const existing =
    (await Employee.findOne({ onboardingId: onboardingDoc._id }).exec()) ||
    (await Employee.findOne({ ownerId: user._id }).exec()) ||
    [
      user.email ? await Employee.findOne({ email: user.email }).exec() : null,
      user.employeeCode ? await Employee.findOne({ employeeCode: user.employeeCode }).exec() : null,
    ].find(belongsHere) ||
    null;

  if (existing) {
    Object.assign(existing, base);
    await existing.save();
  } else {
    await Employee.create(base);
  }

  // Transfer onboarding documents into the employee's Document Vault.
  await migrateOnboardingDocuments({ user, onboardingDoc });
}

type PromoteConflict = { status: number; body: Record<string, any> };

function customerNameConflict(existing: any): PromoteConflict {
  const existingName = existing.legalName || existing.name || "this name";
  return {
    status: 409,
    body: {
      error: `A customer named "${existingName}" already exists${
        existing.customerCode ? ` (${existing.customerCode})` : ""
      } — link this contact to it instead of creating a new customer.`,
      code: "CUSTOMER_NAME_EXISTS",
      existingId: String(existing._id),
      existingName,
      existingCustomerCode: existing.customerCode || null,
    },
  };
}

/**
 * Turn a Mongo duplicate-key error into a 409 an admin can act on. Raw
 * E11000 text (index names, key values) must never reach the dialog.
 */
async function duplicateKeyConflict(err: any): Promise<PromoteConflict | null> {
  if (err?.code !== 11000) return null;
  const fields = Object.keys(err.keyPattern || err.keyValue || {});
  if (fields.includes("legalNameNormalized")) {
    const value = err.keyValue?.legalNameNormalized;
    const existing: any = value
      ? await Customer.findOne({ legalNameNormalized: value }).lean()
      : null;
    if (existing) return customerNameConflict(existing);
    return {
      status: 409,
      body: { error: "A customer with this business name already exists.", code: "CUSTOMER_NAME_EXISTS" },
    };
  }
  if (fields.includes("email")) {
    return {
      status: 409,
      body: { error: "A login with this email address already exists.", code: "EMAIL_IN_USE" },
    };
  }
  if (fields.includes("customerCode") || fields.includes("employeeCode")) {
    return {
      status: 409,
      body: { error: "Another record took the same code at the same moment — please try again.", code: "CODE_COLLISION" },
    };
  }
  return {
    status: 409,
    body: { error: "This record conflicts with an existing one.", code: "DUPLICATE_RECORD" },
  };
}

/**
 * The customer a promote should update, matched on the onboarding it came
 * from. Email is only a fallback for legacy customers that carry no
 * onboardingId at all: a customer created from a DIFFERENT onboarding is
 * never overwritten just because the contact email matches (a re-invited
 * contact's old stub was grabbed, renamed, and collided — ABC Cleantech).
 */
async function findCustomerForPromote(
  onboardingId: any,
  email: string,
): Promise<{ existing: any; conflict?: PromoteConflict }> {
  const byOnboarding = await Customer.findOne({ onboardingId }).exec();
  if (byOnboarding) return { existing: byOnboarding };

  const unlinked = (await Customer.find({ email }).exec()).filter(
    (c: any) => !c.onboardingId,
  );
  if (unlinked.length > 1) {
    return {
      existing: null,
      conflict: {
        status: 409,
        body: {
          error: `More than one existing customer uses ${email} — resolve the duplicates before promoting.`,
          code: "CUSTOMER_EMAIL_AMBIGUOUS",
          customerIds: unlinked.map((c: any) => String(c._id)),
        },
      },
    };
  }
  return { existing: unlinked[0] || null };
}

const NON_STAFF_ROLES = ["CUSTOMER", "VENDOR", "WORKSPACE_LEADER", "BUSINESS", "CLIENT"];

/**
 * The login an employee promote should update, onboarding link first. Email
 * (unique across all users) is a fallback only for a login that is not
 * already tied to a different onboarding and is not a client/vendor account —
 * overwriting either would hand someone else's login an employee identity.
 */
async function findUserForEmployeePromote(
  onboardingId: any,
  email: string,
  // Set for a customer company's admin: a login in any other workspace is
  // refused, never overwritten (unset for Plumtrips staff — unchanged).
  ownWorkspaceId?: any,
): Promise<{ existing: any; conflict?: PromoteConflict }> {
  const byOnboarding = await User.findOne({ onboardingId }).exec();
  const byEmail = await User.findOne({ email }).exec();
  const label = (u: any) => u.name || u.email;

  if (byOnboarding) {
    if (byEmail && String(byEmail._id) !== String(byOnboarding._id)) {
      return {
        existing: null,
        conflict: {
          status: 409,
          body: {
            error: `${email} already belongs to another login (${label(byEmail)}) — use a different official email.`,
            code: "EMAIL_IN_USE",
            existingUserId: String(byEmail._id),
          },
        },
      };
    }
    return { existing: byOnboarding };
  }

  if (!byEmail) return { existing: null };

  if (ownWorkspaceId && String(byEmail.workspaceId || "") !== String(ownWorkspaceId)) {
    return {
      existing: null,
      conflict: {
        status: 409,
        body: {
          error: `${email} already has a login in another workspace — use a different official email for this employee.`,
          code: "EMAIL_IN_OTHER_WORKSPACE",
        },
      },
    };
  }

  const otherOnboarding =
    byEmail.onboardingId && String(byEmail.onboardingId) !== String(onboardingId);
  const roles = [...(byEmail.roles || []), byEmail.role]
    .filter(Boolean)
    .map((r: any) => String(r).toUpperCase());
  const nonStaff = roles.some((r) => NON_STAFF_ROLES.includes(r) || r.startsWith("CUSTOMER_"));
  if (otherOnboarding || nonStaff) {
    return {
      existing: null,
      conflict: {
        status: 409,
        body: {
          error: nonStaff
            ? `${email} is already a client/vendor login (${label(byEmail)}) — use a different official email for this employee.`
            : `${email} already belongs to an employee promoted from a different onboarding (${label(byEmail)}${
                byEmail.employeeCode ? `, ${byEmail.employeeCode}` : ""
              }) — use a different official email or link to that employee.`,
          code: nonStaff ? "EMAIL_IN_USE" : "USER_FROM_OTHER_ONBOARDING",
          existingUserId: String(byEmail._id),
        },
      },
    };
  }
  return { existing: byEmail };
}

/**
 * Generate next employee code, starting from PTS001031.
 */
async function generateNextEmployeeCode(): Promise<string> {
  const lastDocs = await User.find({
    employeeCode: /^PTS\d{6}$/i,
  })
    .sort({ employeeCode: -1 })
    .limit(1)
    .lean()
    .exec();

  if (!lastDocs.length) {
    return "PTS001031";
  }

  const lastAny: any = lastDocs[0];
  const current = String(lastAny.employeeCode || "");
  const prefix = current.slice(0, 3) || "PTS";
  const numericPart = current.slice(3);
  const num = Number.parseInt(numericPart || "1031", 10) || 1031;
  const next = num + 1;

  return prefix + String(next).padStart(6, "0");
}

/**
 * Generate next Vendor code, starting from V_PTS00501.
 * Pattern: V_PTS + 5 digits (e.g. V_PTS00501).
 */
async function generateNextVendorCode(): Promise<string> {
  const lastDocs = await Vendor.find({
    vendorCode: /^V_PTS\d{5}$/i,
  })
    .sort({ vendorCode: -1 })
    .limit(1)
    .lean()
    .exec();

  if (!lastDocs.length) {
    return "V_PTS00501";
  }

  const last: any = lastDocs[0];
  const current = String(last.vendorCode || "");
  const prefix = current.slice(0, 5) || "V_PTS"; // "V_PTS"
  const numericPart = current.slice(5); // last 5 digits
  const num = Number.parseInt(numericPart || "0501", 10) || 501;
  const next = num + 1;

  return prefix + String(next).padStart(5, "0");
}

/**
 * Generate next Customer code, starting from B_PTS00801.
 * Pattern: B_PTS + 5 digits (e.g. B_PTS00801).
 */
async function generateNextCustomerCode(): Promise<string> {
  const lastDocs = await Customer.find({
    customerCode: /^B_PTS\d{5}$/i,
  })
    .sort({ customerCode: -1 })
    .limit(1)
    .lean()
    .exec();

  if (!lastDocs.length) {
    return "B_PTS00801";
  }

  const last: any = lastDocs[0];
  const current = String(last.customerCode || "");
  const prefix = current.slice(0, 5) || "B_PTS"; // "B_PTS"
  const numericPart = current.slice(5); // last 5 digits
  const num = Number.parseInt(numericPart || "0801", 10) || 801;
  const next = num + 1;

  return prefix + String(next).padStart(5, "0");
}

/**
 * Resolve workspaceObjectId from req, with SUPERADMIN fallback to first active workspace.
 */
async function resolveWorkspaceId(req: Request): Promise<mongoose.Types.ObjectId | null> {
  if ((req as any).workspaceObjectId) return (req as any).workspaceObjectId;

  if (isSuperAdmin(req)) {
    const explicit =
      (req.body as any)?.workspaceId ||
      (req.query as any)?.workspaceId ||
      req.headers["x-workspace-id"];
    if (explicit) return new mongoose.Types.ObjectId(String(explicit));

    // SUPERADMIN must provide explicit workspaceId — no auto-fallback
    return null;
  }

  return null;
}

/**
 * Canonical business `formPayload` builder — single source of truth shared by the
 * create, dead-invite take-over, and edit paths so the three can never drift again.
 *
 * Emits the exact shape the BusinessProfiles detail panel reads (the fp() accessors)
 * and that invite-completed records already store: flat address keys, gstNumber/panNumber
 * as the canonical tax keys (plus gstin/pan back-compat aliases so older readers keep
 * working), the phone under contacts.primaryPhone + keyContacts[0].mobile, and nested
 * keyContacts / signatory / bank objects.
 *
 * Merge semantics: when `existing` is supplied the result is a NON-DESTRUCTIVE MERGE — it
 * starts from existing.formPayload and overlays only meaningful incoming values. By default
 * an empty string ("") is treated as "leave blank" and never overwrites a populated key, so
 * create + take-over can't wipe data the new submission didn't include.
 *
 * `opts.overwriteWithEmpty` (default FALSE) flips that for the EDIT path: a value that was
 * SENT but cleared ("") then overwrites, so emptying a field in the edit form persists empty.
 * A key the form did NOT send at all (undefined / null) is STILL preserved regardless of the
 * flag — only an explicit "" can clear, never a not-sent field.
 */
function buildBusinessFormPayload(
  body: any,
  existing?: any,
  opts?: { overwriteWithEmpty?: boolean },
): Record<string, any> {
  const b = body || {};
  const prev = (existing && existing.formPayload) || {};
  const out: Record<string, any> = { ...prev };
  const overwriteWithEmpty = !!opts?.overwriteWithEmpty;

  // Whether an incoming value should be written. undefined/null (not sent) never writes —
  // it preserves whatever exists. "" (sent but cleared) writes only under overwriteWithEmpty.
  const isMeaningful = (val: any) => {
    if (val === undefined || val === null) return false;
    if (typeof val === "string" && val.trim() === "") return overwriteWithEmpty;
    return true;
  };

  const set = (key: string, val: any) => {
    if (isMeaningful(val)) out[key] = val;
  };

  const companyName = b.companyName || b.name;
  const officialEmail = b.officialEmail || b.email;
  const mobile = b.contactMobile || b.phone;

  // ----- identity / tax -----
  set("legalName", b.legalName || b.companyName || b.name);
  set("companyName", companyName);
  set("officialEmail", officialEmail);
  set("gstNumber", b.gstNumber || b.gstin);
  set("gstin", b.gstin || b.gstNumber); // back-compat alias
  set("panNumber", b.panNumber || b.pan);
  set("pan", b.pan || b.panNumber); // back-compat alias
  set("cin", b.cin);
  set("gstRegisteredState", b.gstRegisteredState);
  // Staff-set GST status — kept on the form too so a not-yet-promoted record
  // carries it into promote (gstStatusFromForm).
  if (b.gstStatus !== undefined && b.gstStatus !== null && b.gstStatus !== "") {
    out.gstStatus = normalizeGstStatus(b.gstStatus);
  }
  set("entityType", b.entityType);
  set("industry", b.industry || b.segment);
  set("website", b.website);
  set("employeesCount", b.employeesCount);
  set("incorporationDate", b.incorporationDate);
  set("description", b.description);

  // ----- address (flat keys the panel reads, with structured address{} fallback) -----
  set("addressLine1", b.addressLine1 ?? b.address?.street);
  set("addressLine2", b.addressLine2 ?? b.address?.street2);
  set("city", b.city ?? b.address?.city);
  set("country", b.country ?? b.address?.country);
  set("pincode", b.pincode ?? b.address?.pincode);
  set("registeredAddress", b.registeredAddress);
  set("operationalAddress", b.operationalAddress);

  // ----- commercial -----
  set("creditLimit", b.creditLimit);
  set("paymentTerms", b.paymentTerms);

  // ----- nested: contacts.primaryPhone -----
  if (isMeaningful(mobile)) {
    out.contacts = { ...(out.contacts || {}), primaryPhone: mobile };
  }

  // ----- nested: keyContacts[0] (merge index 0, preserve existing designation etc.) -----
  const kcName = b.contactName;
  const kcEmail = b.contactEmail;
  const kcDesignation = b.contactDesignation;
  if (
    isMeaningful(kcName) ||
    isMeaningful(kcEmail) ||
    isMeaningful(mobile) ||
    isMeaningful(kcDesignation)
  ) {
    const existingKc = Array.isArray(out.keyContacts) ? out.keyContacts : [];
    const first = existingKc[0] || {};
    out.keyContacts = [
      {
        ...first,
        ...(isMeaningful(kcName) ? { name: kcName } : {}),
        ...(isMeaningful(kcDesignation) ? { designation: kcDesignation } : {}),
        ...(isMeaningful(kcEmail) ? { email: kcEmail } : {}),
        ...(isMeaningful(mobile) ? { mobile } : {}),
      },
      ...existingKc.slice(1),
    ];
  }

  // ----- nested: signatory (only when the form sends it; preserved otherwise) -----
  const sigName = b.signatoryName;
  const sigDesignation = b.signatoryDesignation;
  if (isMeaningful(sigName) || isMeaningful(sigDesignation)) {
    out.signatory = {
      ...(out.signatory || {}),
      ...(isMeaningful(sigName) ? { name: sigName } : {}),
      ...(isMeaningful(sigDesignation) ? { designation: sigDesignation } : {}),
    };
  }

  // ----- nested: bank (merge, non-destructive) -----
  // Prefer the nested b.bank.* shape (what saveBusiness() sends today, matching
  // Customer.bank / formPayload.bank) with a flat-key fallback for any other
  // caller still on the old shape.
  const bankName = b.bank?.bankName ?? b.bankName;
  const bankAccount = b.bank?.accountNumber ?? (b.bankAccountNumber || b.bankAccount);
  const bankIfsc = b.bank?.ifsc ?? b.bankIfsc;
  const bankBranch = b.bank?.branch ?? b.bankBranch;
  if (
    isMeaningful(bankName) ||
    isMeaningful(bankAccount) ||
    isMeaningful(bankIfsc) ||
    isMeaningful(bankBranch)
  ) {
    out.bank = {
      ...(out.bank || {}),
      ...(isMeaningful(bankName) ? { bankName } : {}),
      ...(isMeaningful(bankAccount) ? { accountNumber: bankAccount } : {}),
      ...(isMeaningful(bankIfsc) ? { ifsc: bankIfsc } : {}),
      ...(isMeaningful(bankBranch) ? { branch: bankBranch } : {}),
    };
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/* Routes – Master list                                                       */
/* -------------------------------------------------------------------------- */

/**
 * List approved onboardings (Master Data)
 */
// The HR / ops master list. Needs the master-data page's grant
// (vendorManagement) or the onboarding grant HR / Admin levels and tenant
// admins hold. It never returns onboarding invite tokens: a token opens the
// public onboarding form. Pages key records by `id` (the _id), which every
// follow-up route (/onboarding/:id/details, promote, services) accepts.
router.get("/", requireAuth, requireWorkspace, requireAnyPermission(["vendorManagement", "onboarding"], "READ"), async (req, res, next) => {
  try {
    const { type, status } = req.query as Record<string, string>;
    const wsFilter = isSuperAdmin(req)
      ? {}
      : { workspaceId: (req as any).workspaceObjectId };

    // --- Onboarding collection ---
    const obFilter: any = { status: { $in: ["approved", "submitted", "verified"] }, ...wsFilter };
    if (type && type !== "All") obFilter.type = new RegExp(`^${type}$`, "i");
    if (status && /inactive/i.test(status)) obFilter.isActive = false;
    // Absent = active (as the list renders it) — most onboardings predate
    // isActive persisting, and `true` alone would hide them all.
    else if (status && /active/i.test(status) && !/inactive/i.test(status)) obFilter.isActive = { $ne: false };

    const obDocs = await Onboarding.find(obFilter)
      .sort({ updatedAt: -1 })
      .lean()
      .exec();

    const obItems = obDocs.map((d: any) => ({
      id: String(d._id),
      name: d.name || d.inviteeName || "",
      inviteeName: d.inviteeName || "",
      email: d.email || d.inviteeEmail || "",
      type: d.type || "unknown",
      status: d.status || "approved",
      isActive: d.isActive !== false,
      updatedAt: d.updatedAt,
      submittedAt: d.submittedAt,
      source: "onboarding" as const,
    }));

    // --- MasterData collection ---
    const mdFilter: any = { ...wsFilter };
    if (type && type !== "All") mdFilter.type = new RegExp(`^${type}$`, "i");
    if (status && /inactive/i.test(status)) mdFilter.isActive = false;
    else if (status && /active/i.test(status) && !/inactive/i.test(status)) mdFilter.isActive = true;

    const mdDocs = await MasterData.find(mdFilter)
      .sort({ updatedAt: -1 })
      .lean()
      .exec();

    const mdItems = mdDocs.map((d: any) => ({
      id: String(d._id),
      name: d.name || d.companyName || d.businessName || d.contactName || "",
      inviteeName: d.inviteeName || "",
      email: d.email || d.officialEmail || d.personalEmail || "",
      type: d.type || "unknown",
      status: d.status || "Active",
      isActive: d.isActive !== false,
      updatedAt: d.updatedAt,
      submittedAt: d.submittedAt,
      source: "masterdata" as const,
    }));

    // --- Merge and sort by updatedAt descending ---
    const items = [...obItems, ...mdItems].sort((a, b) => {
      const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
      const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
      return tb - ta;
    });

    res.json({ items });
  } catch (err) {
    next(err);
  }
});

/**
 * Create a simple master record (Vendor / Business) directly from HRMS.
 * Used by "+ New Vendor" / "+ New Business" buttons.
 */
router.post("/", requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isHrmsAdmin(req.user)) {
      return res
        .status(403)
        .json({ error: "Only HR Admin / Admin can create master records" });
    }

    const workspaceId = await resolveWorkspaceId(req);
    if (!workspaceId) {
      return res.status(400).json({ error: "Workspace context required" });
    }

    const body = req.body || {};
    const rawType = String(body.type || "Vendor");
    const type = rawType.trim().toLowerCase();

    // A business created as REGISTERED needs a valid GSTIN; UNREGISTERED /
    // NOT_SET need none (same rule as the edit route).
    if ((type === "business" || type === "customer") && normalizeGstStatus(body.gstStatus) === "REGISTERED") {
      const gstErr = validateRegisteredGstin(body.gstNumber ?? body.gstin, body.panNumber ?? body.pan);
      if (gstErr) return res.status(400).json({ error: gstErr, code: "GSTIN_INVALID" });
    }

    const companyName =
      body.companyName ||
      body.businessName ||
      body.name ||
      "Unnamed Account";

    const emailRaw: string | undefined =
      body.officialEmail || body.email || body.contactEmail || undefined;
    const email =
      (emailRaw && String(emailRaw).trim().toLowerCase()) || undefined;

    const contactName = body.contactName || "";
    const contactEmail = body.contactEmail || "";
    const contactMobile = body.contactMobile || body.phone || "";

    const industry = body.industry || body.segment || "";
    const segment = body.segment || body.industry || "";

    const gstin = body.gstin || "";
    const pan = body.pan || "";

    const billingAddress = body.billingAddress || "";
    const creditLimit = body.creditLimit || "";
    const paymentTerms = body.paymentTerms || "";

    const isActive = body.isActive !== false;

    const payload: any = {
      type,
      companyName,
      businessName: companyName,
      name: companyName,
      officialEmail: email,
      email,
      contact: {
        name: contactName,
        email: contactEmail || email,
        mobile: contactMobile,
      },
      industry,
      segment,
      gstin,
      pan,
      billingAddress,
      creditLimit,
      paymentTerms,
    };

    // Field-set a manual master record writes. Shared by both the fresh-create
    // path and the dead-invite take-over path so they persist identically.
    const now = Date.now();
    const TEN_YEARS_MS = 10 * 365 * 24 * 60 * 60 * 1000;
    const isBusinessType = type === "business" || type === "customer";
    // `formPayload` is intentionally NOT part of manualFields: the take-over path
    // must MERGE it (never wipe a richer existing formPayload), so it is assigned
    // separately below in both the fresh-create and take-over branches.
    const manualFields: any = {
      type,
      status: "approved",
      isActive,
      source: "manual",
      expiresAt: new Date(now + TEN_YEARS_MS),
      name: companyName,
      companyName,
      businessName: companyName,
      email,
      officialEmail: email,
      contactName,
      contactEmail: contactEmail || email,
      contactMobile,
      industry,
      segment,
      gstin,
      pan,
      billingAddress,
      creditLimit,
      paymentTerms,
    };

    // Duplicate / dead-invite decision tree — same email + type + workspaceId.
    if (email) {
      const existing: any = await Onboarding.findOne({
        email,
        type,
        workspaceId,
      }).exec();

      if (existing) {
        const expiresMs = existing.expiresAt
          ? new Date(existing.expiresAt).getTime()
          : 0;
        const isDeadInvite =
          existing.status === "expired" ||
          (existing.status === "started" && expiresMs < now);
        // A manual record, or a completed/approved onboarding, is a genuine
        // existing business. (Legacy docs predate `source`, so this also keys
        // off status — a missing source never falsely qualifies as "real".)
        const isRealOrComplete =
          existing.source === "manual" ||
          ["submitted", "verified", "approved"].includes(existing.status);

        if (isRealOrComplete) {
          return res.status(409).json({
            error: "A business with this email already exists.",
            existingId: existing._id,
            token: existing.token,
          });
        }

        if (isDeadInvite) {
          // Take over the dead invite in place — no second row. Keeps the
          // existing _id, token, workspaceId; flips it into an approved manual
          // master record so it leaves the Pipeline's Expired column.
          Object.assign(existing, manualFields);
          // MERGE formPayload (never wholesale-replace) so converting a record
          // that already holds a richer formPayload keeps every field the new
          // submission didn't include. (Previously this clobbered it entirely.)
          existing.formPayload = isBusinessType
            ? buildBusinessFormPayload(body, existing)
            : { ...((existing.formPayload as any) || {}), ...payload };
          existing.markModified("formPayload");
          const saved = await existing.save();
          return res.json({
            ok: true,
            id: String(saved._id),
            type: saved.type,
          });
        }

        // An active, not-yet-expired invite — don't clobber a live invitation.
        // Phrasing deliberately avoids "already exists": BusinessProfiles.tsx
        // branches on /already exists/i and would otherwise swallow this message
        // behind its hardcoded "search for the existing record" alert. Without
        // that phrase it falls through to alert(err.message) and shows this text.
        return res.status(409).json({
          error:
            "An active invite is pending for this email — manage it from the Pipeline.",
          existingId: existing._id,
          token: existing.token,
        });
      }
    }

    const onboarding = await Onboarding.create({
      ...manualFields,
      // Fresh create has no prior doc → build the full canonical formPayload from
      // the submission so every field the form sends is persisted in the shape the
      // detail panel reads. Vendor keeps its existing generic payload shape.
      formPayload: isBusinessType ? buildBusinessFormPayload(body) : payload,
      workspaceId,
      token: randomBytes(20).toString("hex"),
    });

    return res.json({
      ok: true,
      id: String(onboarding._id),
      type: onboarding.type,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Toggle Active/Inactive state
 */
router.patch("/:id/status", validateObjectId("id"), requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isHrmsAdmin(req.user)) {
      return res.status(403).json({ error: "Only HR Admin / Admin can toggle status" });
    }

    const { id } = req.params;
    const { status } = req.body as { status: string };
    const isActive = !/inactive/i.test(status);

    const query: any = { _id: id };
    if (!isSuperAdmin(req) && req.workspaceObjectId) query.workspaceId = req.workspaceObjectId;
    const doc = await Onboarding.findOneAndUpdate(
      query,
      { isActive },
      { new: true },
    ).exec();

    if (!doc) return res.status(404).json({ error: "Record not found" });

    res.json({ ok: true, id, isActive });
  } catch (err) {
    next(err);
  }
});

/**
 * Generic PATCH – update Vendor / Business master fields.
 * This is what VendorProfiles.tsx & BusinessProfiles.tsx call.
 */
router.patch("/:id", validateObjectId("id"), requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isHrmsAdmin(req.user)) {
      return res
        .status(403)
        .json({ error: "Only HR Admin / Admin can edit master records" });
    }

    const { id } = req.params;
    const body = req.body || {};
    const workspaceId = await resolveWorkspaceId(req);
    const query: any = { _id: id };
    if (workspaceId) query.workspaceId = workspaceId;
    const onboardingDoc: any = await Onboarding.findOne(query).exec();
    if (!onboardingDoc) {
      return res.status(404).json({ error: "Master record not found" });
    }

    const originalType = String(onboardingDoc.type || body.type || "").toLowerCase();
    const isBusinessRecord = originalType === "business" || originalType === "customer";

    // ----- GST status + GSTIN validation (business records only) -----
    // Checked BEFORE anything is written. Only a REGISTERED company's GSTIN is
    // validated (format + check digit + PAN match when a PAN is set); an
    // UNREGISTERED (B2C) or NOT_SET company saves with no GSTIN, as before.
    const linkedCustomer: any = isBusinessRecord
      ? await Customer.findOne({ onboardingId: onboardingDoc._id }).exec()
      : null;
    let gstAdapted: Record<string, any> | null = null;
    let defaultInvoiceLayoutToWrite: InvoiceLayout | undefined;
    if (isBusinessRecord) {
      if (
        body.gstStatus !== undefined &&
        !(GST_STATUSES as readonly string[]).includes(String(body.gstStatus).trim().toUpperCase())
      ) {
        return res.status(400).json({ error: "GST status must be REGISTERED, UNREGISTERED or NOT_SET", code: "GST_STATUS_INVALID" });
      }
      const fp: any = onboardingDoc.formPayload || {};
      const effectiveStatus = normalizeGstStatus(body.gstStatus ?? linkedCustomer?.gstStatus ?? fp.gstStatus);
      const gstSent = body.gstNumber ?? body.gstin;
      // A company with GST registrations: its status rules (no Registered with
      // none active) are the service's, checked in applyLegacyGstFields below.
      const registrationsOwnStatus = gstSent === undefined && (linkedCustomer?.gstRegistrations?.length || 0) > 0;
      if (effectiveStatus === "REGISTERED" && !registrationsOwnStatus && (body.gstStatus !== undefined || gstSent !== undefined)) {
        // A blank field keeps the Customer's GSTIN (it is never wiped — see
        // the sync below), so that kept value is what must be valid.
        const gstToCheck = typeof gstSent === "string" && gstSent.trim()
          ? gstSent
          : linkedCustomer?.gstNumber || fp.gstNumber || fp.gstin;
        const panSent = body.panNumber ?? body.pan;
        const panToCheck = typeof panSent === "string" && panSent.trim() ? panSent : linkedCustomer?.panNumber || fp.panNumber || fp.pan;
        const gstErr = validateRegisteredGstin(gstToCheck, panToCheck);
        if (gstErr) return res.status(400).json({ error: gstErr, code: "GSTIN_INVALID" });
      }
      // "Default GST Registration (Bill From)" = which of OUR GSTINs bills this
      // client. Invoices read it from Customer.defaultSellerGstin, so it is
      // stored there (never in formPayload). "" = use our default profile. A
      // value must be an ACTIVE CompanySettings.gstProfile; checked before any
      // write. Plumtrips staff only, as on PATCH /customers/:id.
      if (typeof body.defaultSellerGstin === "string") {
        const sellerGstin = body.defaultSellerGstin.trim().toUpperCase();
        if (sellerGstin) {
          if (!isPlatformStaff(req)) {
            return res.status(403).json({ error: "Only Plumtrips staff can choose the Bill From GST registration.", code: "DEFAULT_SELLER_GSTIN_FORBIDDEN" });
          }
          if (!linkedCustomer) {
            return res.status(409).json({
              error: "Promote this business to a customer before choosing its Bill From GST registration.",
              code: "DEFAULT_SELLER_GSTIN_NOT_PROMOTED",
            });
          }
          const companySettings = await getCompanySettings();
          const activeGstins = new Set(
            ((companySettings.gstProfiles || []) as any[])
              .filter((p) => p.active)
              .map((p) => String(p.gstin).toUpperCase()),
          );
          if (!activeGstins.has(sellerGstin)) {
            return res.status(400).json({
              error: `defaultSellerGstin "${body.defaultSellerGstin}" does not match any active company GST registration`,
              code: "DEFAULT_SELLER_GSTIN_NOT_FOUND",
            });
          }
        }
        body.defaultSellerGstin = sellerGstin;
      }

      // "Default invoice layout" (what Generate preselects), stored on the
      // Customer. All-inclusive only for an Unregistered (B2C) client; a save
      // moving the client off Unregistered drops it back to Separate. Like
      // Bill From, only Plumtrips staff choose it.
      if (linkedCustomer) {
        const layout = resolveDefaultInvoiceLayout(
          isPlatformStaff(req) ? body.defaultInvoiceLayout : undefined,
          effectiveStatus,
          linkedCustomer.defaultInvoiceLayout,
        );
        if (layout.refused) return res.status(400).json(layout.refused);
        defaultInvoiceLayoutToWrite = layout.value;
      }

      // GST registrations (R2): a promoted company's GSTIN/state go through
      // services/gstRegistrations.ts, never the raw sync below. Runs on a copy
      // of the GST keys; whatever it leaves in that copy is what the sync may
      // still write (only the state of a company with no registrations).
      if (linkedCustomer) {
        gstAdapted = {};
        for (const k of ["gstNumber", "gstin", "gstRegisteredState", "gstStatus", "panNumber", "pan"]) {
          if (body[k] !== undefined) gstAdapted[k] = body[k];
        }
        try {
          await applyLegacyGstFields(linkedCustomer._id, gstAdapted, {
            actorId: String((req as any).user?._id || (req as any).user?.id || ""),
            source: "PATCH /master-data/:id",
          }, { canManageGst: await canManageGstRegistrations(req) });
        } catch (e) {
          if (sendGstRegistrationError(res, e)) return;
          throw e;
        }
      }

      // The legal name now reaches the Customer (invoices print it); refuse a
      // rename onto another company's name before anything is saved.
      if (linkedCustomer && typeof body.legalName === "string" && body.legalName.trim()) {
        const clash = await Customer.findOne({
          legalNameNormalized: normalizeCustomerLegalName({ legalName: body.legalName }),
          _id: { $ne: linkedCustomer._id },
        }).select("_id").lean();
        if (clash) {
          return res.status(409).json({ error: `Another company already has the legal name "${body.legalName.trim()}".`, code: "LEGAL_NAME_TAKEN" });
        }
      }
    }

    const companyName =
      body.companyName ||
      body.businessName ||
      body.name ||
      onboardingDoc.companyName ||
      onboardingDoc.businessName ||
      onboardingDoc.name ||
      "";

    const emailRaw: string | undefined =
      body.officialEmail ||
      body.email ||
      onboardingDoc.officialEmail ||
      onboardingDoc.email ||
      onboardingDoc.inviteeEmail ||
      undefined;
    const email =
      (emailRaw && String(emailRaw).trim().toLowerCase()) || undefined;

    const contactName =
      body.contactName ||
      onboardingDoc.contactName ||
      onboardingDoc.accountOwner ||
      (onboardingDoc.contact && onboardingDoc.contact.name) ||
      "";

    const contactEmail =
      body.contactEmail ||
      (onboardingDoc.contact && onboardingDoc.contact.email) ||
      onboardingDoc.contactEmail ||
      email ||
      "";

    const contactMobile =
      body.contactMobile ||
      (onboardingDoc.contact && onboardingDoc.contact.mobile) ||
      onboardingDoc.contactMobile ||
      onboardingDoc.phone ||
      "";

    const industry =
      body.industry ||
      body.segment ||
      onboardingDoc.industry ||
      onboardingDoc.segment ||
      "";

    const segment =
      body.segment ||
      body.industry ||
      onboardingDoc.segment ||
      onboardingDoc.industry ||
      "";

    const gstin = body.gstin || onboardingDoc.gstin || onboardingDoc.gstNumber;
    const pan =
      body.pan ||
      onboardingDoc.pan ||
      (onboardingDoc.tax && onboardingDoc.tax.pan) ||
      "";

    const billingAddress =
      body.billingAddress ||
      onboardingDoc.billingAddress ||
      (onboardingDoc.address && onboardingDoc.address.billing) ||
      "";

    const creditLimit =
      body.creditLimit || onboardingDoc.creditLimit || "";

    const paymentTerms =
      body.paymentTerms ||
      onboardingDoc.paymentTerms ||
      onboardingDoc.payment_terms ||
      "";

    const isActive =
      typeof body.isActive === "boolean" ? body.isActive : onboardingDoc.isActive;

    // ----- apply to onboarding doc top-level -----
    if (companyName) {
      onboardingDoc.name = companyName;
      onboardingDoc.companyName = companyName;
      onboardingDoc.businessName = companyName;
    }
    if (email) {
      onboardingDoc.email = email;
      onboardingDoc.officialEmail = email;
    }
    onboardingDoc.contactName = contactName;
    onboardingDoc.contactEmail = contactEmail;
    onboardingDoc.contactMobile = contactMobile;
    onboardingDoc.phone = contactMobile;

    onboardingDoc.industry = industry;
    onboardingDoc.segment = segment;

    onboardingDoc.gstin = gstin;
    onboardingDoc.pan = pan;
    onboardingDoc.billingAddress = billingAddress;
    onboardingDoc.creditLimit = creditLimit;
    onboardingDoc.paymentTerms = paymentTerms;
    onboardingDoc.isActive = isActive;

    // ----- also merge into payload for detail views -----
    const payload: any = { ...(onboardingDoc.payload || {}) };

    if (companyName) {
      payload.companyName = companyName;
      payload.businessName = companyName;
      payload.name = companyName;
    }
    if (email) {
      payload.officialEmail = email;
      payload.email = email;
      payload.companyEmail = email;
    }

    payload.contact = {
      ...(payload.contact || {}),
      name: contactName || (payload.contact && payload.contact.name),
      email: contactEmail || (payload.contact && payload.contact.email),
      mobile: contactMobile || (payload.contact && payload.contact.mobile),
    };

    payload.industry = industry || payload.industry;
    payload.segment = segment || payload.segment;
    payload.gstin = gstin || payload.gstin;
    payload.pan = pan || payload.pan;
    payload.billingAddress = billingAddress || payload.billingAddress;
    payload.creditLimit = creditLimit || payload.creditLimit;
    payload.paymentTerms = paymentTerms || payload.paymentTerms;
    payload.legalName = body.legalName || body.companyName || body.name || payload.legalName;

    onboardingDoc.payload = payload;

    // ----- also sync to formPayload (used by detail panel display) -----
    // Business/customer edits go through the unified canonical builder shared with
    // the create + take-over paths (non-destructive merge). Vendor edits keep their
    // exact existing behaviour — guarded so this change cannot regress them.
    if (originalType === "business" || originalType === "customer") {
      // EDIT owns the full form, so a cleared field ("") must persist empty —
      // overwriteWithEmpty:true. Fields the form never sends (undefined) are still
      // preserved. Create/take-over keep the default (false) non-destructive merge.
      onboardingDoc.formPayload = buildBusinessFormPayload(body, onboardingDoc, {
        overwriteWithEmpty: true,
      });
      onboardingDoc.markModified("formPayload");
    } else {
      if (!onboardingDoc.formPayload) {
        onboardingDoc.formPayload = {};
      }

      const syncToFormPayload: Record<string, any> = {
        legalName: body.legalName || body.companyName || body.name,
        companyName: body.companyName || body.name,
        gstNumber: body.gstNumber || body.gstin,
        panNumber: body.panNumber || body.pan,
        entityType: body.entityType,
        registeredAddress: body.registeredAddress,
        addressLine1: body.addressLine1,
        addressLine2: body.addressLine2,
        city: body.city,
        country: body.country,
        pincode: body.pincode,
        website: body.website,
        industry: body.industry,
        employeesCount: body.employeesCount,
        incorporationDate: body.incorporationDate,
        description: body.description,
        officialEmail: body.officialEmail || body.email,
        cin: body.cin,
        gstRegisteredState: body.gstRegisteredState,
      };

      Object.entries(syncToFormPayload).forEach(([key, val]) => {
        if (val !== undefined && val !== null) {
          onboardingDoc.formPayload[key] = val;
        }
      });

      // Mark formPayload as modified (Mongoose won't detect nested changes)
      onboardingDoc.markModified('formPayload');
    }

    const saved = await onboardingDoc.save();

    // ----- sync linked Vendor / Customer, if present -----
    if (originalType === "vendor") {
      const vendor = await Vendor.findOne({ onboardingId: saved._id }).exec();
      if (vendor) {
        if (companyName) vendor.name = companyName;
        if (email) vendor.email = email;
        if (contactMobile) vendor.phone = contactMobile;
        await vendor.save();
      }
    } else if (isBusinessRecord) {
      const customer = linkedCustomer;
      if (customer) {
        if (companyName) customer.name = companyName;
        if (email) customer.email = email;
        if (contactMobile) customer.phone = contactMobile;
        // F1: the fields invoice generation reads must follow a Business
        // Master edit. A non-empty value is written; an empty one never wipes
        // what the Customer already holds (the edit form shows the onboarding
        // copy, which can be blank while the Customer has the real value).
        // GSTIN: applied above through the registration service (R2).
        if (typeof body.legalName === "string" && body.legalName.trim()) {
          (customer as any).legalName = body.legalName.trim();
        }
        if (body.gstStatus !== undefined) {
          (customer as any).gstStatus = normalizeGstStatus(body.gstStatus);
        }
        // Only a company with no GST registrations still takes a typed state
        // (the adapter above removed it otherwise).
        if (gstAdapted?.gstRegisteredState) {
          (customer as any).gstRegisteredState = String(body.gstRegisteredState).trim();
          (customer as any).gstRegisteredStateCode = GST_STATE_CODES[String(body.gstRegisteredState).trim()] || "";
        }
        // Sync structured address to Customer.address.* — Business Master
        // sends the nested address{} shape; flat keys kept for other callers.
        const a = body.address && typeof body.address === "object" ? body.address : {};
        const line1 = body.addressLine1 ?? a.street;
        const line2 = body.addressLine2 ?? a.street2;
        const city = body.city ?? a.city;
        const country = body.country ?? a.country;
        const pincode = body.pincode ?? a.pincode;
        // Same rule as the GSTIN: a blank form field never wipes a value.
        const filled = (v: unknown) => typeof v === "string" && v.trim() !== "";
        if ([line1, line2, city, country, pincode, body.gstRegisteredState].some(filled)) {
          const existing = (customer as any).address || {};
          (customer as any).address = {
            street:  filled(line1)   ? line1   : (existing.street  || ""),
            street2: filled(line2)   ? line2   : (existing.street2 || ""),
            city:    filled(city)    ? city    : (existing.city    || ""),
            state:   body.gstRegisteredState || existing.state || "",
            country: filled(country) ? country : (existing.country || "India"),
            pincode: filled(pincode) ? pincode : (existing.pincode  || ""),
          };
        }
        if (body.registeredAddress) {
          (customer as any).registeredAddress = body.registeredAddress;
        }
        // Validated above. Unlike the GSTIN, "" is a real choice here ("use
        // our default"), so it is written — but only by staff (a tenant admin's
        // save never touches it).
        if (typeof body.defaultSellerGstin === "string" && isPlatformStaff(req)) {
          (customer as any).defaultSellerGstin = body.defaultSellerGstin;
        }
        if (defaultInvoiceLayoutToWrite) {
          (customer as any).defaultInvoiceLayout = defaultInvoiceLayoutToWrite;
        }
        await customer.save();
      }
    }

    return res.json({
      ok: true,
      id: String(saved._id),
    });
  } catch (err) {
    next(err);
  }
});

/* -------------------------------------------------------------------------- */
/* Promotion routes                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Promote an approved Employee-type onboarding record into a real HRMS User.
 */
router.post(
  "/:id/promote-employee",
  requireAuth,
  requireWorkspace,
  async (req: any, res, next) => {
    try {
      if (!isHrmsAdmin(req.user)) {
        return res
          .status(403)
          .json({ error: "Only HR Admin / Admin can promote employees" });
      }

      const { id } = req.params;

      const workspaceId = await resolveWorkspaceId(req);
      const query: any = { _id: id };
      if (workspaceId) query.workspaceId = workspaceId;
      const onboardingDoc: any = await Onboarding.findOne(query).exec();
      if (!onboardingDoc) {
        return res.status(404).json({ error: "Onboarding record not found" });
      }

      const type = String(onboardingDoc.type || "").toLowerCase();
      if (type !== "employee") {
        return res.status(400).json({
          error: "Only Employee-type records can be promoted to HRMS users",
        });
      }

      // Read structured form payload (employee onboarding form)
      const form =
        onboardingDoc.formPayload ||
        onboardingDoc.payload ||
        onboardingDoc.extras_json ||
        {};
      const address = form.address || {};
      const contact = form.contact || {};
      const emergency = form.emergency || {};
      const ids = form.ids || {};
      const bank = form.bank || {};
      const education = form.education || {};
      const employment = form.employment || {};

      // prefer official email coming from MasterData popup (req.body)
      const bodyOfficialRaw: string | undefined =
        (req.body &&
          (req.body.officialEmail ||
            req.body.official_email ||
            req.body.email)) ||
        undefined;

      // Previous logic (onboarding emails), now used only as fallback
      const onboardingEmailRaw: string | undefined =
        onboardingDoc.officialEmail ||
        onboardingDoc.workEmail ||
        onboardingDoc.email ||
        onboardingDoc.inviteeEmail ||
        contact.companyEmail ||
        contact.workEmail ||
        undefined;

      const emailRaw: string | undefined = bodyOfficialRaw || onboardingEmailRaw;
      const email =
        (emailRaw && String(emailRaw).trim().toLowerCase()) || undefined;

      if (!email) {
        return res.status(400).json({
          error: "Official company email is required to promote employee",
        });
      }

      const userMatch = await findUserForEmployeePromote(
        onboardingDoc._id,
        email,
        isPlatformStaff(req) ? undefined : workspaceId,
      );
      if (userMatch.conflict) {
        return res.status(userMatch.conflict.status).json(userMatch.conflict.body);
      }
      let existingUser: any = userMatch.existing;

      // Decide employee code
      let employeeCode =
        (existingUser && existingUser.employeeCode) ||
        (onboardingDoc as any).employeeCode ||
        (req.body as any)?.employeeCode ||
        (await generateNextEmployeeCode());

      // Common base fields (from onboarding header)
      const baseName =
        onboardingDoc.name ||
        onboardingDoc.inviteeName ||
        form.fullName ||
        `${onboardingDoc.firstName || ""} ${
          onboardingDoc.lastName || ""
        }`.trim();

      const firstName =
        onboardingDoc.firstName ||
        (typeof form.fullName === "string"
          ? form.fullName.split(" ")[0]
          : undefined);

      const lastName =
        onboardingDoc.lastName ||
        (typeof form.fullName === "string"
          ? form.fullName.split(" ").slice(1).join(" ")
          : undefined);

      const payload: any = {
        // core identity
        name: baseName || undefined,
        firstName: firstName || undefined,
        lastName: lastName || undefined,

        // official + login email – both from the chosen company email
        officialEmail: email,
        email, // schema lowercases this field

        personalEmail:
          contact.personalEmail || onboardingDoc.personalEmail || undefined,
        phone: contact.personalMobile || onboardingDoc.phone || undefined,
        personalContact: contact.personalMobile || undefined,

        // HR flags / roles
        employeeCode,
        department: onboardingDoc.department || form.department || "",
        designation: onboardingDoc.designation || form.designation || "",
        managerName:
          onboardingDoc.managerName ||
          form.reportingL1 ||
          form.managerName ||
          "",
        jobLocation:
          onboardingDoc.workLocation ||
          onboardingDoc.location ||
          onboardingDoc.baseLocation ||
          form.jobLocation ||
          "",
        role: "EMPLOYEE",
        roles: ["EMPLOYEE"],
        hrmsAccessLevel: "EMPLOYEE",
        hrmsAccessRole: "EMPLOYEE",
        employmentStatus:
          employment.employmentStatus || onboardingDoc.employmentStatus || "",
        employeeType:
          employment.employeeType || onboardingDoc.employeeType || "",

        // personal details
        dateOfBirth: form.dateOfBirth || "",
        gender: form.gender || "",
        maritalStatus: employment.maritalStatus || form.maritalStatus || "",
        nationality: form.nationality || "",
        bloodGroup: form.bloodGroup || "",

        permanentAddress: address.permanent || "",
        currentAddress: address.current || "",

        emergencyContactName: emergency.name || "",
        emergencyContactRelation: emergency.relationship || "",
        emergencyContactNumber: emergency.mobile || "",

        pan: ids.pan || "",
        aadhaar: ids.aadhaar || "",

        passportNumber: form.passportNumber || "",
        passportExpiry: form.passportExpiry || "",
        voterId: form.voterId || "",
        disabilityStatus: form.disabilityStatus || "",

        // bank / payroll
        bankAccountNumber: bank.accountNumber || "",
        bankName: bank.bankName || "",
        bankIfsc: bank.ifsc || "",

        dateOfJoining:
          employment.dateOfJoining || onboardingDoc.dateOfJoining || "",
        // basic education snapshot
        educationalQualifications: education.highestDegree
          ? `${education.highestDegree} – ${education.institution || ""} (${
              education.year || ""
            })`.trim()
          : "",

        onboardingId: onboardingDoc._id,
        status: "ACTIVE",
      };

      if (existingUser) {
  if (!existingUser.workspaceId && (workspaceId || req.workspaceObjectId)) {
    existingUser.workspaceId = workspaceId || req.workspaceObjectId;
  }
  Object.assign(existingUser, payload);
  const saved = await existingUser.save();
  await syncEmployeeRecord({
  user: saved,
  onboardingDoc,
  form,
});


  (onboardingDoc as any).employeeCode = employeeCode;
  (onboardingDoc as any).linkedUserId = saved._id;

  // Welcome is owned by approval (/onboarding/:token/decision); this only
  // fills in for an onboarding whose approval never sent one. No credentials
  // here — the login already exists.
  if (!(onboardingDoc as any).welcomeEmailSent) {
    try {
      const loginUrl = (process.env.FRONTEND_ORIGIN || "https://plumbox.plumtrips.com").replace(/\/+$/, "") + "/login";
      await sendEmployeeWelcomeEmail({
        name: baseName || "Employee",
        email: email!,
        loginUrl,
        effectiveDate: new Date(
          employment.dateOfJoining ||
          onboardingDoc.dateOfJoining ||
          Date.now()
        ),
        workspaceId: saved.workspaceId,
      });
    } catch (empEmailErr) {
      console.error("[promote-employee] welcome email failed:", empEmailErr);
    }
    (onboardingDoc as any).welcomeEmailSent = true;
  }

  // Auto-create UserPermission at Tier 0
  try {
    await UserPermission.findOneAndUpdate(
      { email: email.toLowerCase() },
      {
        $setOnInsert: {
          userId:     String(saved._id),
          email:      email.toLowerCase(),
          workspaceId: String(workspaceId || req.workspaceObjectId),
          universe:   'STAFF' as const,
          level: {
            code:        'L1',
            name:        'Employee',
            designation: (req.body as any)?.jobTitle || 'Employee',
          },
          status:        'active',
          tier:          0,
          roleType:      'EMPLOYEE',
          grantedModules: [],
          modules:       {},
          source:        'onboarding',
          grantedBy:     'system',
          grantedAt:     new Date(),
        },
      },
      { upsert: true, new: true },
    )
  } catch (permErr) {
    console.warn('[promote-employee] UserPermission upsert failed:', permErr)
  }

  await onboardingDoc.save();
  await syncMembershipFromUser(saved._id, { source: "masterData:promote-employee:adopt" });

  return res.json({
    ok: true,
    alreadyExists: true,
    employeeCode,
    user: saved,
  });
}

      const tempPassword =
        "HRMS-" +
        Math.random().toString(36).slice(2) +
        Date.now().toString(36);
      const passwordHash = await bcrypt.hash(tempPassword, 10);

      const newPayload: any = {
        ...payload,
        passwordHash,
        workspaceId: workspaceId || req.workspaceObjectId,
      };

      const user = await User.create(newPayload);
      await syncMembershipFromUser(user._id, { source: "masterData:promote-employee" });
      await syncEmployeeRecord({
  user,
  onboardingDoc,
  form,
});


(onboardingDoc as any).employeeCode = employeeCode;
(onboardingDoc as any).linkedUserId = user._id;

// Always sent: this email is the ONLY delivery of the new login's
// set-password link. Gating it on welcomeEmailSent (already true once approval
// sent its welcome) would leave the employee with an account they can't open.
{
  try {
    const loginUrl = (process.env.FRONTEND_ORIGIN || "https://plumbox.plumtrips.com").replace(/\/+$/, "") + "/login";
    const setPasswordUrl = await issueSetPasswordLink(user._id, ONBOARDING_LINK_TTL_MS);
    await sendEmployeeWelcomeEmail({
      name: baseName || "Employee",
      email: email!,
      loginUrl,
      effectiveDate: new Date(
        employment.dateOfJoining ||
        onboardingDoc.dateOfJoining ||
        Date.now()
      ),
      setPasswordUrl,
      workspaceId: user.workspaceId,
    });
  } catch (empEmailErr) {
    console.error("[promote-employee] welcome email failed:", empEmailErr);
  }
  (onboardingDoc as any).welcomeEmailSent = true;
}

// Auto-create UserPermission at Tier 0
try {
  await UserPermission.findOneAndUpdate(
    { email: email.toLowerCase() },
    {
      $setOnInsert: {
        userId:     String(user._id),
        email:      email.toLowerCase(),
        workspaceId: String(workspaceId || req.workspaceObjectId),
        universe:   'STAFF' as const,
        level: {
          code:        'L1',
          name:        'Employee',
          designation: (req.body as any)?.jobTitle || 'Employee',
        },
        status:        'active',
        tier:          0,
        roleType:      'EMPLOYEE',
        grantedModules: [],
        modules:       {},
        source:        'onboarding',
        grantedBy:     'system',
        grantedAt:     new Date(),
      },
    },
    { upsert: true, new: true },
  )
} catch (permErr) {
  console.warn('[promote-employee] UserPermission upsert failed:', permErr)
}

await onboardingDoc.save();

return res.json({
  ok: true,
  employeeCode,
  user,
});
    } catch (err) {
      const conflict = await duplicateKeyConflict(err);
      if (conflict) return res.status(conflict.status).json(conflict.body);
      next(err);
    }
  },
);

/**
 * GET /api/master-data/:id/login-person
 * The person the promote dialog pre-fills as the new login's name (customer:
 * key contact with the login email → first key contact → signatory → invitee;
 * vendor: contact person → invitee). "" when unknown — never the company.
 * Same gate as the promote routes.
 */
router.get(
  "/:id/login-person",
  requireAuth,
  requireWorkspace,
  async (req: any, res, next) => {
    try {
      if (!isHrmsAdmin(req.user) || !isPlatformStaff(req)) {
        return res.status(403).json({ error: "Only Plumtrips staff can promote" });
      }
      const workspaceId = await resolveWorkspaceId(req);
      const query: any = { _id: req.params.id };
      if (workspaceId) query.workspaceId = workspaceId;
      const doc: any = await Onboarding.findOne(query).lean().exec();
      if (!doc) return res.status(404).json({ error: "Onboarding record not found" });

      const type = String(doc.type || "").toLowerCase();
      const kind = type === "vendor" ? "vendor" : type === "business" || type === "customer" ? "customer" : null;
      if (!kind) return res.status(400).json({ error: "Only Business/Customer or Vendor records have a login person" });

      const form = doc.formPayload || doc.payload || doc.extras_json || {};
      // The same default login email the promote routes use.
      const email = String(
        doc.email || doc.inviteeEmail || (kind === "customer" ? form.billingEmail : form.companyEmail) || form.contactEmail || "",
      ).trim().toLowerCase();
      const companyNames = [
        doc.companyName, doc.businessName, doc.name,
        form.legalName, form.companyName, form.businessName, form.customerName, form.vendorName,
      ];
      const s = suggestLoginPersonName({ kind, onboarding: doc, form, email, companyNames });
      res.json({ ok: true, email, personName: s.name, source: s.source });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * Promote Vendor-type onboarding into real Vendor record.
 */
router.post(
  "/:id/promote-vendor",
  requireAuth,
  requireWorkspace,
  async (req: any, res, next) => {
    try {
      if (!isHrmsAdmin(req.user)) {
        return res
          .status(403)
          .json({ error: "Only HR Admin / Admin can promote vendors" });
      }
      // Creates / rewrites Plumtrips' own vendor records (matched by email
      // across every workspace): Plumtrips staff only.
      if (!isPlatformStaff(req)) {
        return res.status(403).json({ error: "Only Plumtrips staff can promote vendors" });
      }

      const { id } = req.params;
      const workspaceId = await resolveWorkspaceId(req);
      const query: any = { _id: id };
      if (workspaceId) query.workspaceId = workspaceId;
      const onboardingDoc: any = await Onboarding.findOne(query).exec();
      if (!onboardingDoc) {
        return res
          .status(404)
          .json({ error: "Onboarding record not found for vendor" });
      }

      const type = String(onboardingDoc.type || "").toLowerCase();
      if (type !== "vendor") {
        return res.status(400).json({
          error: "Only Vendor-type records can be promoted to Vendor profiles",
        });
      }

      const form =
        onboardingDoc.formPayload ||
        onboardingDoc.payload ||
        onboardingDoc.extras_json ||
        {};

      const headerName =
        onboardingDoc.businessName ||
        onboardingDoc.name ||
        onboardingDoc.inviteeName ||
        "";
      const formName =
        form.businessName || form.companyName || form.vendorName || "";
      const name =
        String(headerName || formName || "").trim() || "Unnamed Vendor";

      const emailRaw: string | undefined =
        (req.body &&
          (req.body.officialEmail ||
            req.body.official_email ||
            req.body.email)) ||
        onboardingDoc.email ||
        onboardingDoc.inviteeEmail ||
        form.contactEmail ||
        form.companyEmail ||
        undefined;

      const email =
        (emailRaw && String(emailRaw).trim().toLowerCase()) || undefined;

      if (!email) {
        return res
          .status(400)
          .json({ error: "Vendor email is required to promote vendor" });
      }

      const phone =
        onboardingDoc.phone || form.contactMobile || form.phone || "";

      const baDirect = Array.isArray(onboardingDoc.businessAssociations)
        ? onboardingDoc.businessAssociations
        : [];
      const baForm = Array.isArray(form.businessAssociations)
        ? form.businessAssociations
        : [];
      const businessAssociations = (baDirect.length ? baDirect : baForm).map(
        (v: any) => String(v).toUpperCase(),
      );

      let existingVendor: any = await Vendor.findOne({
        $or: [{ onboardingId: onboardingDoc._id }, { email }],
      }).exec();

      let vendorCode =
        (existingVendor && existingVendor.vendorCode) ||
        (onboardingDoc as any).vendorCode ||
        (await generateNextVendorCode());

      const base: any = {
  name,
  email,
  phone,
  vendorCode,
  businessAssociations,
  status: "APPROVED",
  onboardingId: onboardingDoc._id,

  // 🔐 IMPORTANT – snapshot like Customer
  onboardingSnapshot: form,
};


      let vendor: any;
      if (existingVendor) {
        Object.assign(existingVendor, base);
        vendor = await existingVendor.save();
      } else {
        // Check if Vendor already exists for this email + workspace
        const dupVendor = await Vendor.findOne({ email, workspaceId }).lean();
        if (dupVendor) {
          return res.status(409).json({
            error: "Vendor already exists for this email",
            vendorId: dupVendor._id,
          });
        }
        vendor = await Vendor.create(base);
      }

      (onboardingDoc as any).vendorCode = vendorCode;
(onboardingDoc as any).linkedVendorId = vendor._id;

// 🔒 Send welcome email only once
if (!(onboardingDoc as any).welcomeEmailSent) {
  await sendOnboardingWelcomeEmail({
    to: email,
    counterpartyName: name,
    effectiveDate: new Date().toISOString().slice(0, 10),
    relationshipType: "Vendor",
  });

  (onboardingDoc as any).welcomeEmailSent = true;
}

await onboardingDoc.save();

// Create User account + UserPermission for vendor
if (email) {
  let vendorUser: any = await User.findOne({ email: email.toLowerCase() }).lean()

  if (!vendorUser) {
    const tempPassword =
      'PLMX-' + Math.random().toString(36).slice(2, 10).toUpperCase()
    const passwordHash = await bcrypt.hash(tempPassword, 10)

    // A PERSON, as for promote-customer: dialog value, else the form's
    // contact person / invitee; never the company.
    const person = promotePersonName(req.body, {
      kind: 'vendor',
      onboarding: onboardingDoc,
      form,
      email,
      companyNames: [name, form.companyName, form.businessName, form.vendorName],
    })

    vendorUser = await User.create({
      email:          email.toLowerCase(),
      ...(person.name ? person : {}),
      passwordHash,
      roles:          ['VENDOR'],
      role:           'VENDOR',
      hrmsAccessRole: 'VENDOR',
      status:         'ACTIVE',
      workspaceId:    workspaceId || req.workspaceObjectId,
      tempPassword:   true,
    })
    await syncMembershipFromUser(vendorUser._id, { source: 'masterData:promote-vendor' })

    try {
      await sendClientWelcomeEmail({
        to:             email,
        firstName:      (vendorUser as any).firstName,
        companyName:    form.companyName || name,
        setPasswordUrl: await issueSetPasswordLink((vendorUser as any)._id, ONBOARDING_LINK_TTL_MS),
        loginUrl:       'https://plumbox.plumtrips.com',
      })
    } catch (emailErr) {
      console.warn('[promote-vendor] Welcome email failed:', emailErr)
    }
  }

  try {
    await UserPermission.findOneAndUpdate(
      { email: email.toLowerCase() },
      {
        $setOnInsert: {
          userId:     String((vendorUser as any)._id),
          email:      email.toLowerCase(),
          workspaceId: String(workspaceId || req.workspaceObjectId),
          universe:   'VENDOR' as const,
          level: {
            code:        'VENDOR',
            name:        'Vendor',
            designation: 'Vendor Partner',
          },
          status:        'active',
          tier:          1,
          roleType:      'VENDOR',
          grantedModules: ['profile', 'myServices'],
          modules:       {},
          source:        'onboarding',
          grantedBy:     'system',
          grantedAt:     new Date(),
        },
      },
      { upsert: true, new: true },
    )
  } catch (permErr) {
    console.warn('[promote-vendor] UserPermission upsert failed:', permErr)
  }

  await Vendor.findByIdAndUpdate(vendor._id, {
    linkedUserId: String((vendorUser as any)._id),
  })
}

return res.json({
  ok: true,
  alreadyExists: !!existingVendor,
  vendorCode,
  vendor,
});
    } catch (err) {
      next(err);
    }
  },
);

/**
 * Promote Business-type onboarding into real Customer record.
 * (We treat "Business" as "Customer" in HRMS).
 */
router.post(
  "/:id/promote-customer",
  requireAuth,
  requireWorkspace,
  async (req: any, res, next) => {
    try {
      if (!isHrmsAdmin(req.user)) {
        return res
          .status(403)
          .json({ error: "Only HR Admin / Admin can promote customers" });
      }
      // Creates / rewrites Plumtrips' own customer records (matched by email
      // across every workspace): Plumtrips staff only.
      if (!isPlatformStaff(req)) {
        return res.status(403).json({ error: "Only Plumtrips staff can promote customers" });
      }

      const { id } = req.params;
      const workspaceId = await resolveWorkspaceId(req);
      const query: any = { _id: id };
      if (workspaceId) query.workspaceId = workspaceId;
      const onboardingDoc: any = await Onboarding.findOne(query).exec();
      if (!onboardingDoc) {
        return res
          .status(404)
          .json({ error: "Onboarding record not found for customer" });
      }

      const rawType = String(onboardingDoc.type || "").toLowerCase();
      if (rawType !== "business" && rawType !== "customer") {
        return res.status(400).json({
          error:
            "Only Business/Customer-type records can be promoted to Customer profiles",
        });
      }

      const form =
        onboardingDoc.formPayload ||
        onboardingDoc.payload ||
        onboardingDoc.extras_json ||
        {};

      // The company, never the contact person: onboarding.name (set at submit,
      // or by a Master Data edit) first, then the submitted form's legal name —
      // which also covers onboardings submitted before `name` persisted. The
      // invitee's own name is only a last resort for a form with no company.
      const headerName =
        onboardingDoc.companyName ||
        onboardingDoc.businessName ||
        onboardingDoc.name ||
        "";
      const formName =
        form.legalName ||
        form.companyName ||
        form.businessName ||
        form.customerName ||
        form.accountName ||
        "";
      const name =
        String(headerName || formName || onboardingDoc.inviteeName || "").trim() ||
        "Unnamed Customer";

      const emailRaw: string | undefined =
        (req.body &&
          (req.body.officialEmail ||
            req.body.official_email ||
            req.body.email)) ||
        onboardingDoc.email ||
        onboardingDoc.inviteeEmail ||
        form.billingEmail ||
        form.contactEmail ||
        undefined;

      const email =
        (emailRaw && String(emailRaw).trim().toLowerCase()) || undefined;

      if (!email) {
        return res.status(400).json({
          error: "Customer email is required to promote customer",
        });
      }

      // Invite-less / DIRECT provisioning: pass sendEmail:false to skip all email
      // dispatch — User/Customer/UserPermission/CustomerMember are still created and
      // the generated tempPassword is returned below for out-of-band handover.
      const sendEmail = req.body?.sendEmail !== false;
      let generatedTempPassword: string | undefined;

      const phone =
        onboardingDoc.phone ||
        form.contactMobile ||
        form.phone ||
        form.billingPhone ||
        "";

      const segment =
        form.segment ||
        form.customerSegment ||
        onboardingDoc.segment ||
        "CUSTOMER";

      const customerMatch = await findCustomerForPromote(onboardingDoc._id, email);
      if (customerMatch.conflict) {
        return res.status(customerMatch.conflict.status).json(customerMatch.conflict.body);
      }
      let existingCustomer: any = customerMatch.existing;

      // GST registrations (R2): the form's GSTIN becomes the company's default
      // registration after the Customer exists. Checked HERE, before any write,
      // so an invalid GSTIN (format, check digit, PAN, state code, on another
      // company, or not among a re-promoted company's registrations) refuses the
      // promote instead of leaving a half-promoted customer.
      const promoteForm = {
        ...form,
        gstNumber: form.gstNumber || onboardingDoc.gstNumber || onboardingDoc.gstin || "",
        panNumber: form.panNumber || onboardingDoc.pan || "",
        gstStatus: gstStatusFromForm(form),
      };
      try {
        if (existingCustomer) {
          await assertCompanyChangeAllowed(existingCustomer._id, {
            gstStatus: form.gstStatus ? promoteForm.gstStatus : undefined,
            panNumber: promoteForm.panNumber || undefined,
          });
        }
        const gstPre = await preflightOnboardingGstin(existingCustomer?._id || null, promoteForm);
        if (gstPre && !gstPre.ok) {
          return res.status(422).json({ error: gstPre.error, code: gstPre.code, ...(gstPre.otherCompany ? { otherCompany: gstPre.otherCompany } : {}) });
        }
      } catch (e) {
        if (sendGstRegistrationError(res, e)) return;
        throw e;
      }

      let customerCode =
        (existingCustomer && existingCustomer.customerCode) ||
        (onboardingDoc as any).customerCode ||
        (await generateNextCustomerCode());

      const base: any = {
  // Core identity
  name,
  legalName:
    form.legalName ||
    form.companyName ||
    name,

  email,
  phone,

  // Classification
  customerCode,
  type: "CUSTOMER",
  status: "ACTIVE",
  segment,

  // Business details
  industry:
    form.industry ||
    onboardingDoc.industry ||
    "",

  website:
    form.website ||
    "",

  // Tax identifiers. The GSTIN is NOT written here: it becomes the default
  // GST registration (services/gstRegistrations.ts) once the Customer exists,
  // which also sets gstNumber as its mirror.
  panNumber:
    form.panNumber ||
    onboardingDoc.pan ||
    "",

  // "Not registered" / URP → UNREGISTERED, a GSTIN → REGISTERED, else NOT_SET.
  gstStatus: gstStatusFromForm(form),

  // Addresses
  registeredAddress:
    form.registeredAddress ||
    "",

  operationalAddress:
    form.operationalAddress ||
    "",

  // Banking
  bank: form.bank || {},

  // Contacts
  contacts: {
    primaryPhone:
      form.contacts?.primaryPhone ||
      phone,
    officialEmail:
      form.officialEmail ||
      email,
  },

  keyContacts:
    Array.isArray(form.keyContacts)
      ? form.keyContacts
      : [],

  // Compliance / metadata
  incorporationDate:
    form.incorporationDate ||
    null,

  entityType:
    form.entityType ||
    "UNKNOWN",

  employeesCount:
    form.employeesCount ||
    "",

  description:
    form.description ||
    "",

  // Link back
  onboardingId: onboardingDoc._id,

  // 🔐 Optional but HIGHLY recommended
  onboardingSnapshot: form,

  workspaceId: workspaceId || String(req.workspaceObjectId),
};


      // Same key the Customer pre-save hook writes into the unique index, on
      // BOTH paths, excluding the record being updated — a check on any other
      // field (it used to normalize the invitee's name) lets E11000 through.
      const nameClash = await Customer.findOne({
        legalNameNormalized: normalizeCustomerLegalName(base),
        ...(existingCustomer ? { _id: { $ne: existingCustomer._id } } : {}),
      }).lean();
      if (nameClash) {
        const conflict = customerNameConflict(nameClash);
        return res.status(conflict.status).json(conflict.body);
      }

      // An existing login with this email may only be linked here if it
      // already belongs to THIS customer (a re-promotion). Anyone else's
      // account — staff, or another company's user — used to be moved into
      // the new tenant and have its roles rewritten. Checked before any
      // write, so a refusal leaves no half-promoted customer behind.
      {
        const existingLogin: any = await User.findOne({ email: email.toLowerCase() })
          .select("_id workspaceId customerId")
          .lean();
        if (existingLogin) {
          const ownWs: any = existingCustomer
            ? await CustomerWorkspace.findOne({ customerId: String(existingCustomer._id) }).select("_id").lean()
            : null;
          const belongsHere =
            !!existingCustomer &&
            (String(existingLogin.customerId || "") === String(existingCustomer._id) ||
              (!!ownWs && String(existingLogin.workspaceId || "") === String(ownWs._id)));
          if (!belongsHere) {
            return res.status(409).json({
              error:
                "This email already has a Plumbox login in another company. Use a different contact email for this customer.",
              code: "EMAIL_IN_OTHER_WORKSPACE",
            });
          }
        }
      }

      let customer: any;
      if (existingCustomer) {
        Object.assign(existingCustomer, {
          ...base,
          // A status staff already set on the customer stands unless the form
          // itself carries an explicit one.
          ...(existingCustomer.gstStatus && !form.gstStatus ? { gstStatus: existingCustomer.gstStatus } : {}),
          workspaceId: workspaceId || String(req.workspaceObjectId),
        });
        customer = await existingCustomer.save();
      } else {
        // Check if Customer already exists for this email + workspace
        const dupCustomer = await Customer.findOne({ email, workspaceId }).lean();
        if (dupCustomer) {
          return res.status(409).json({
            error: "Customer already exists for this email",
            customerId: dupCustomer._id,
          });
        }

        customer = await Customer.create(base);
      }

      // The new tenant's own CustomerWorkspace does not exist yet at this point —
      // previously it was only ever created lazily on the client's first login
      // (ensureCustomerWorkspace, via auth.ts), leaving Customer.workspaceId
      // stamped with the PROMOTING ADMIN's own workspace (HOUSE) until then —
      // and forever, for any promoted customer who never logs in. Resolve/create
      // it here, eagerly, and stamp its _id onto the Customer we just created or
      // updated. ensureCustomerWorkspace is idempotent (upsert keyed by
      // customerId), so this is also safe — and self-healing — on re-promotion
      // of an existing customer.
      const tenantWorkspace = await ensureCustomerWorkspace(String(customer._id));
      if (String(customer.workspaceId || "") !== String(tenantWorkspace._id)) {
        customer.workspaceId = tenantWorkspace._id;
        await customer.save();
      }

      // Default GST registration from the form (validated above). After the
      // workspace exists, so its GSTIN mirror is written too.
      try {
        await ensureRegistrationFromOnboarding(customer._id, promoteForm, {
          actorId: String((req as any).user?._id || (req as any).user?.id || ""),
          source: "POST /master-data/:id/promote-customer",
        }, { strict: true });
      } catch (e) {
        if (sendGstRegistrationError(res, e)) return;
        throw e;
      }

      (onboardingDoc as any).customerCode = customerCode;
(onboardingDoc as any).linkedCustomerId = customer._id;

// Welcome is owned by approval (/onboarding/:token/decision); promote only
// fills in when approval never sent one. The temp-password email for a new
// login (sendClientWelcomeEmail, below) is separate and not gated on this.
// Crash-safe: a mailer failure must never abort promotion.
if (sendEmail && !(onboardingDoc as any).welcomeEmailSent) {
  try {
    await sendOnboardingWelcomeEmail({
      to: email,
      counterpartyName: name,
      effectiveDate: new Date().toISOString().slice(0, 10),
      relationshipType: "Customer",
    });
    (onboardingDoc as any).welcomeEmailSent = true;
  } catch (welcomeEmailErr) {
    console.warn('[promote-customer] Welcome email failed:', welcomeEmailErr);
  }
}

await onboardingDoc.save();

// Create User account + UserPermission for business client
// Is this the onboarding submitter?
const isPrimaryContact =
  !!emailRaw &&
  (emailRaw === onboardingDoc.email || emailRaw === onboardingDoc.inviteeEmail)

// Assign role based on whether they initiated the onboarding
const customerRole = isPrimaryContact ? 'WORKSPACE_LEADER' : 'CUSTOMER'
const customerMemberRole = isPrimaryContact ? 'WORKSPACE_LEADER' : 'CUSTOMER_L1'

if (email) {
  let clientUser: any = await User.findOne({ email: email.toLowerCase() }).lean()

  if (clientUser) {
    // Upgrade existing CUSTOMER to WORKSPACE_LEADER if they are the primary contact
    if (isPrimaryContact && (clientUser as any).role === 'CUSTOMER') {
      await User.findByIdAndUpdate(
        (clientUser as any)._id,
        {
          $set: {
            role:               'WORKSPACE_LEADER',
            hrmsAccessRole:     'WORKSPACE_LEADER',
            customerMemberRole: 'WORKSPACE_LEADER',
            roles:              ['CUSTOMER', 'WORKSPACE_LEADER'],
          },
        },
      )
      // Also sync CustomerMember role
      await CustomerMember.findOneAndUpdate(
        {
          email: emailRaw,
          customerId: String(customer._id),
        },
        { $set: { role: customerRole } },
        { new: true },
      )
    }

    // An existing login is never moved to another workspace here. The
    // ownership check above already refused anyone outside this customer;
    // the old "self-healing" $set of User.workspaceId is gone because it also
    // moved staff and other companies' users. Customer users resolve their
    // workspace by customerId (resolveWorkspaceForUser), not this field.
  } else {
    const tempPassword =
      'PLMX-' + Math.random().toString(36).slice(2, 10).toUpperCase()
    generatedTempPassword = tempPassword
    const passwordHash = await bcrypt.hash(tempPassword, 10)

    // The login is a PERSON: the name typed in the promote dialog, else the
    // onboarding's key contact / signatory / invitee. Never the company —
    // unknown stays empty (services/personNames.ts).
    const person = promotePersonName(req.body, {
      kind: 'customer',
      onboarding: onboardingDoc,
      form,
      email,
      companyNames: [name, form.legalName, form.companyName, form.businessName, customer.legalName, customer.name],
    })

    clientUser = await User.create({
      email:              email.toLowerCase(),
      officialEmail:      email.toLowerCase(),
      ...(person.name ? person : {}),
      customerId:         String(customer._id),
      businessId:         String(customer._id),
      passwordHash,
      roles:              [customerRole],
      role:               customerRole,
      hrmsAccessRole:     customerRole,
      customerMemberRole: customerMemberRole,
      status:             'ACTIVE',
      workspaceId:        tenantWorkspace._id,
      tempPassword:       true,
    })

    if (sendEmail) {
      try {
        await sendClientWelcomeEmail({
          to:             email,
          firstName:      (clientUser as any).firstName,
          companyName:    customer.legalName || customer.name || name,
          setPasswordUrl: await issueSetPasswordLink((clientUser as any)._id, ONBOARDING_LINK_TTL_MS),
          loginUrl:       'https://plumbox.plumtrips.com',
        })
      } catch (emailErr) {
        console.warn('[promote-customer] Welcome email failed:', emailErr)
      }
    }

    // Create/update CustomerMember for new user
    const promoteExisted = !!(await CustomerMember.exists({ email: emailRaw, customerId: String(customer._id) }));
    const promoteSetOnInsert: any = {};
    try {
      // NOTE: CustomerMember has no workspaceId schema field at all — writing
      // it here was always a silent no-op, on this line before this change and
      // after it (see docs — blast-radius check confirmed nothing reads it;
      // customerId, required + uniquely indexed, is this model's real and
      // already-correct tenant scope). Removed rather than "fixed" since
      // there's no value to correct, only a write to a field that isn't real.
      await CustomerMember.findOneAndUpdate(
        { email: emailRaw, customerId: String(customer._id) },
        {
          $set: {
            role:        customerRole,
            customerId:  String(customer._id),
            email:       emailRaw,
            userId:      String((clientUser as any)._id),
          },
          $setOnInsert: promoteSetOnInsert,
        },
        { upsert: true, new: true },
      );
    } catch (err: any) {
      if (err?.code === 11000) {
        await CustomerMember.findOneAndUpdate(
          { email: emailRaw, customerId: String(customer._id) },
          {
            $set: {
              role:        customerRole,
              customerId:  String(customer._id),
              email:       emailRaw,
              userId:      String((clientUser as any)._id),
            },
            $setOnInsert: promoteSetOnInsert,
          },
          { upsert: true, new: true },
        );
      } else {
        throw err;
      }
    }
    // One id per person, drawn only if this member has none (utils/travelerId.ts).
    const promoteRow: any = await CustomerMember.findOne({ email: emailRaw, customerId: String(customer._id) }).select("_id travelerId").lean();
    if (promoteRow && !promoteRow.travelerId) {
      await ensureMemberTravellerId(promoteRow._id, { keepBlankInCstep: promoteExisted });
    }
  }
  await syncMembershipFromUser((clientUser as any)._id, { source: 'masterData:promote-customer' })

  try {
    await UserPermission.findOneAndUpdate(
      { email: email.toLowerCase() },
      {
        $setOnInsert: {
          userId:     String((clientUser as any)._id),
          email:      email.toLowerCase(),
          workspaceId: String(tenantWorkspace._id),
          universe:   'CUSTOMER' as const,
          level: {
            code:        'CUSTOMER_APPROVAL',
            name:        'Business Client',
            designation: 'Client',
          },
          status:        'active',
          tier:          1,
          roleType:      'CLIENT',
          grantedModules: ['profile', 'myBookings', 'myInvoices'],
          modules:       {},
          source:        'onboarding',
          grantedBy:     'system',
          grantedAt:     new Date(),
        },
      },
      { upsert: true, new: true },
    )
  } catch (permErr) {
    console.warn('[promote-customer] UserPermission upsert failed:', permErr)
  }

  await Customer.findByIdAndUpdate(customer._id, {
    linkedUserId: String((clientUser as any)._id),
  })
}

return res.json({
  ok: true,
  alreadyExists: !!existingCustomer,
  customerCode,
  customer,
  // Invite-less provisioning: hand credentials over out-of-band when email skipped.
  ...(sendEmail === false && generatedTempPassword
    ? { tempPassword: generatedTempPassword }
    : {}),
});
    } catch (err) {
      const conflict = await duplicateKeyConflict(err);
      if (conflict) return res.status(conflict.status).json(conflict.body);
      next(err);
    }
  },
);

export default router;
