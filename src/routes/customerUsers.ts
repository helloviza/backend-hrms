// apps/backend/src/routes/customerUsers.ts
import { Router } from "express";
import multer from "multer";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import ExcelJS from "exceljs";
import mongoose from "mongoose";

import { requireAuth } from "../middleware/auth.js";
import MasterData from "../models/MasterData.js";
import Customer from "../models/Customer.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import User from "../models/User.js";
import Onboarding from "../models/Onboarding.js";
import { ensureCustomerWorkspace } from "../services/customerWorkspace.service.js";
import { scopedFindById } from "../middleware/scopedFindById.js";

import { sendMail } from "../utils/mailer.js";
import { issueSetPasswordLink, ONBOARDING_LINK_TTL_MS } from "../utils/setPasswordLink.js";
import {
  INVITE_LINK_TTL_MS,
  buildInviteEmail,
  inviteContext,
  legacyInviteHtml,
  sendInviteEmail as sendInviteEmailNow,
} from "../services/inviteEmail.js";
import { isGenericDomain } from "../utils/blockedDomains.js";
import { getCustomerMemberRoleMap, resolveMemberRole } from "../utils/customerMemberRoles.js";
import { ensureMemberTravellerId } from "../utils/travelerId.js";
import { parseCsv as parseCsvRaw } from "../utils/csv.js";
import { activeUserFilter } from "../utils/userActiveStatus.js";
import { isHouseUser, isPlatformStaff } from "../middleware/requirePlatformAdmin.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import { renameUser, splitPersonName } from "../services/personNames.js";
import { toCanonical } from "../utils/phone.js";
import { LeaderRoleError, setWorkspaceLeader } from "../services/workspaceLeaderRole.js";
import { actorName as actorNameOf, personName } from "../services/actorNames.js";
import { linkLoginToUnlinkedProfileSafe } from "../services/travellerProfileLink.js";
import { isHouseSuperAdmin, signInCompaniesOf, MULTI_COMPANY_SELF_SERVICE_ONLY } from "../services/signInCompanies.js";
import { clearMembershipCache, MEMBERSHIP_REVOKED_BODY } from "../middleware/requireWorkspace.js";
import {
  isActiveWorkspaceLeader,
  secondCompanyMembers,
  secondCompanyMembership,
  sessionCompany,
} from "../services/activeMembership.js";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
});

/* =========================================================
 * Helpers
 * ======================================================= */
function normEmail(v: any) {
  return String(v || "").trim().toLowerCase();
}
function normStr(v: any) {
  const s = String(v ?? "").trim();
  return s || "";
}
function normRole(v: any) {
  return String(v || "").trim().toUpperCase();
}
function normBool(v: any) {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "y";
}
function emailDomain(email: string) {
  const e = normEmail(email);
  const at = e.lastIndexOf("@");
  return at >= 0 ? e.slice(at + 1) : "";
}
function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function normalizeDomain(input: any) {
  let s = String(input ?? "").trim().toLowerCase();
  if (!s) return "";
  s = s.replace(/^https?:\/\//, "");
  s = s.replace(/^www\./, "");
  s = s.replace(/\/.*$/, "");
  s = s.replace(/^@/, "");
  return s.trim();
}
function normalizeDigits(input: any) {
  return String(input ?? "").replace(/\D+/g, "");
}

/**
 * Turn "9876543210" into loose matcher:
 * 9\D*8\D*7\D*6... so it matches +91 98765-43210 etc.
 */
function digitsToLooseRegex(digits: string) {
  const d = normalizeDigits(digits);
  if (!d) return null;
  const pat = d.split("").map((ch) => `${ch}\\D*`).join("");
  return new RegExp(pat, "i");
}

function normalizeEmailList(input: any): string[] {
  if (!input) return [];
  if (Array.isArray(input)) return input.map((x) => normEmail(x)).filter(Boolean);

  const s = String(input).trim();
  if (!s) return [];

  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map((x) => normEmail(x)).filter(Boolean);
    } catch {
      // ignore
    }
  }

  return s
    .split(/[,\n\r\t ]+/g)
    .map((x) => normEmail(x))
    .filter(Boolean);
}

function normalizeDomainList(input: any): string[] {
  if (!input) return [];
  if (Array.isArray(input)) return input.map((x) => normalizeDomain(x)).filter(Boolean);

  const s = String(input).trim();
  if (!s) return [];

  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parsed.map((x) => normalizeDomain(x)).filter(Boolean);
    } catch {
      // ignore
    }
  }

  return s
    .split(/[,\n\r\t ]+/g)
    .map((x) => normalizeDomain(x))
    .filter(Boolean);
}

function collectRoles(u: any): string[] {
  const roles: string[] = [];
  if (Array.isArray(u?.roles)) roles.push(...u.roles);
  if (u?.role) roles.push(u.role);
  if (u?.accountType) roles.push(u.accountType);
  if (u?.userType) roles.push(u.userType);
  if (u?.hrmsAccessRole) roles.push(u.hrmsAccessRole);
  if (u?.hrmsAccessLevel) roles.push(u.hrmsAccessLevel);
  return roles.map((r) => String(r).trim().toUpperCase()).filter(Boolean);
}

/** L1 user: SBT Requestor or hrmsAccessRole L1. Blocked from all admin actions. */
function isL1Actor(u: any): boolean {
  if (!u) return false;
  if (u.sbtRole === "L1" && u.sbtEnabled === true) return true;
  const access = String(u.hrmsAccessRole || "").toUpperCase().replace(/[\s_-]/g, "");
  return access === "L1";
}

const PLUMTRIPS_WORKSPACE_ID = "69679a7628330a58d29f2254";

export function isStaffPrivileged(u: any) {
  const r = collectRoles(u);

  // Hard exclusion 1: TENANT_ADMIN/CLIENT_ADMIN are workspace-scoped
  // tenants, never platform staff. Closes cross-tenant leak from 765838d.
  if (
    r.includes("TENANT_ADMIN") ||
    r.includes("TENANTADMIN") ||
    r.includes("CLIENT_ADMIN") ||
    r.includes("CLIENTADMIN")
  ) {
    return false;
  }

  // Hard exclusion 2: explicit customer/vendor accountType. Defends
  // against misclassified users sitting in HOUSE workspace (e.g. seeded
  // demo accounts).
  const accountType = String(u?.accountType || "").toUpperCase();
  if (accountType === "CUSTOMER" || accountType === "VENDOR") {
    return false;
  }

  // Admit 1: HOUSE workspace membership. Any user in the Plumtrips
  // internal workspace (and not excluded above) is internal staff.
  // This admits Plumtrips ops/booking employees who carry only
  // EMPLOYEE markers.
  if (String(u?.workspaceId || "") === PLUMTRIPS_WORKSPACE_ID) {
    return true;
  }

  // Admit 2: explicit staff flags
  if (u?.staff === true) return true;
  if (u?.isStaff === true) return true;

  // Super Admin (never while impersonating a demo user).
  if (!u?._demoImpersonation && (r.includes("SUPERADMIN") || r.includes("SUPER_ADMIN") || u?.isSuperAdmin === true)) {
    return true;
  }

  // Admit 3: the role-token admit list — only for a HOUSE login. A customer
  // company's own ADMIN / HR (its workspaceId is not HOUSE) is never platform
  // staff: before this, it could pass ?customerId= of any company here.
  if (!isHouseUser(u)) return false;
  return (
    r.includes("STAFF") ||
    r.includes("INTERNAL") ||
    r.includes("DEV") ||
    r.includes("SYSTEM") ||
    r.includes("ADMIN") ||
    r.includes("SUPERADMIN") ||
    r.includes("SUPER_ADMIN") ||
    r.includes("HR") ||
    r.includes("HR_ADMIN")
  );
}

/** Plumtrips HR / Admin / SuperAdmin — the same people as the Permissions page. */
function isStaffAdmin(req: any): boolean {
  const roles = (Array.isArray(req.user?.roles) ? req.user.roles : [req.user?.role]).map((r: any) =>
    String(r || "").trim().toUpperCase().replace(/[\s\-_]/g, ""),
  );
  return isPlatformStaff(req) && roles.some((r: string) => ["ADMIN", "SUPERADMIN", "HR"].includes(r));
}

/**
 * A lower role typed for someone who is already a Workspace Leader would change
 * only the roster: their login keeps the leader role and the next sign-in puts
 * it back. Stopping a leader goes through PATCH /:id/leader.
 */
const LEADER_ROLE_KEPT = {
  error: "This person is a Workspace Leader. Plumtrips can change that with “Remove Workspace Leader” in User Creation.",
  code: "IS_WORKSPACE_LEADER",
};
async function wouldLowerLeader(customerId: string, email: string, role: string): Promise<boolean> {
  if (role === "WORKSPACE_LEADER") return false;
  return !!(await CustomerMember.exists({ customerId: String(customerId), email: normEmail(email), role: "WORKSPACE_LEADER" }));
}

const isActiveLeaderRow = (m: any) => !!m && m.isActive !== false && String(m.role || "").toUpperCase() === "WORKSPACE_LEADER";

async function getActorMember(customerId: string, actorEmail: string) {
  const email = normEmail(actorEmail);
  return CustomerMember.findOne({ customerId, email }).lean().exec();
}

/**
 * Workspace switch: strict must be TRUE for "manage users" actions
 */
function isUserCreationEnabled(ws: any): boolean {
  return (ws as any)?.userCreationEnabled === true;
}

/**
 * Effective allowlist:
 * Prefer new fields (userCreationAllowlist*). If empty, fallback to legacy (allowed*).
 */
function getEffectiveAllowlist(ws: any): { emails: string[]; domains: string[] } {
  const e1 = Array.isArray((ws as any)?.userCreationAllowlistEmails) ? (ws as any).userCreationAllowlistEmails : [];
  const d1 = Array.isArray((ws as any)?.userCreationAllowlistDomains) ? (ws as any).userCreationAllowlistDomains : [];

  const emails = (e1.length ? e1 : Array.isArray((ws as any)?.allowedEmails) ? (ws as any).allowedEmails : [])
    .map((x: any) => normEmail(x))
    .filter(Boolean);

  const domains = (d1.length ? d1 : Array.isArray((ws as any)?.allowedDomains) ? (ws as any).allowedDomains : [])
    .map((x: any) => normalizeDomain(x))
    .filter(Boolean);

  return {
    emails: Array.from(new Set(emails)),
    domains: Array.from(new Set(domains)),
  };
}

function isAllowlistConfigured(ws: any) {
  const { emails, domains } = getEffectiveAllowlist(ws);
  return emails.length > 0 || domains.length > 0;
}

/**
 * Actor whitelist gate for customer-side manage-users:
 * - Staff bypass
 * - Requester blocked always
 * - Leader/Approver must match allowlist email or domain
 * - If allowlist empty => deny by default (safe)
 */
function ensureUserCreationWhitelisted(actor: any, member: any, ws: any) {
  if (isStaffPrivileged(actor)) return { ok: true as const };

  // L1 users are always blocked from admin/workspace management
  if (isL1Actor(actor)) return { ok: false as const, status: 403, error: "L1 users cannot manage users" };

  const role = String(member?.role || "").toUpperCase();
  if (!role) return { ok: false as const, status: 403, error: "Not a member of this customer workspace" };
  if (role === "REQUESTER") return { ok: false as const, status: 403, error: "Requesters cannot manage users" };

  // WORKSPACE_LEADER owns the workspace — bypass allowlist + userCreationEnabled checks
  if (role === "WORKSPACE_LEADER") return { ok: true as const };

  if (!isUserCreationEnabled(ws)) {
    return {
      ok: false as const,
      status: 403,
      error: "User creation is disabled for this workspace. Contact HR/Admin.",
    };
  }

  const { emails, domains } = getEffectiveAllowlist(ws);
  if (emails.length === 0 && domains.length === 0) {
    return {
      ok: false as const,
      status: 403,
      error: "Your email/domain isn’t whitelisted for User Creation. Contact HR/Admin.",
    };
  }

  const actorEmail = normEmail(actor?.email || "");
  const actorDom = actorEmail ? emailDomain(actorEmail) : "";

  const emailOk = actorEmail && emails.includes(actorEmail);
  const domainOk = actorDom && domains.includes(actorDom);

  if (!emailOk && !domainOk) {
    return {
      ok: false as const,
      status: 403,
      error: "Your email/domain isn’t whitelisted for User Creation. Contact HR/Admin.",
    };
  }

  if (role === "APPROVER") {
    if ((ws as any)?.canApproverCreateUsers) return { ok: true as const };
    return { ok: false as const, status: 403, error: "Approvers cannot manage users in this workspace" };
  }

  return { ok: false as const, status: 403, error: "Access restricted" };
}

function emailAllowedByWorkspace(ws: any, invitedEmail: string) {
  const e = normEmail(invitedEmail);
  const d = emailDomain(e);
  const { emails, domains } = getEffectiveAllowlist(ws);
  if (emails.includes(e)) return true;
  if (d && domains.includes(d)) return true;
  return false;
}

async function validateEmailAccess(
  email: string,
  workspace: any
): Promise<{ allowed: boolean; reason?: string }> {
  const emailDom = email.split("@")[1]?.toLowerCase();
  const mode = workspace.accessMode || "INVITE_ONLY";

  switch (mode) {
    case "INVITE_ONLY":
      return { allowed: true };

    case "COMPANY_DOMAIN":
      if (!emailDom) return { allowed: false, reason: "Invalid email format" };
      if (isGenericDomain(emailDom)) {
        return {
          allowed: false,
          reason: "Generic email domains (Gmail, Hotmail etc.) are not allowed for company domain access. Use Email Allowlist mode instead.",
        };
      }
      {
        const domainAllowed = (workspace.allowedDomains || [])
          .map((d: string) => d.toLowerCase().trim())
          .includes(emailDom);
        if (!domainAllowed) {
          return {
            allowed: false,
            reason: `Email domain @${emailDom} is not in the company's allowed domains.`,
          };
        }
      }
      return { allowed: true };

    case "EMAIL_ALLOWLIST":
      {
        const emailAllowed = (workspace.allowedEmails || [])
          .map((e: string) => e.toLowerCase().trim())
          .includes(email.toLowerCase().trim());
        if (!emailAllowed) {
          return {
            allowed: false,
            reason: "This email is not in the workspace allowlist. Ask your Workspace Leader to add it.",
          };
        }
      }
      return { allowed: true };

    default:
      return { allowed: true };
  }
}

/**
 * Returns business record for a customerId from either:
 * - MasterData (_id)
 * - Onboarding (_id)
 */
async function getBusinessById(customerId: string): Promise<any | null> {
  const cid = normStr(customerId);
  if (!cid) return null;

  const md: any = (await MasterData.findOne({
    _id: cid,
    type: /business|customer/i,
  })
    .lean()
    .exec()) as any;

  if (md?._id) return { source: "MasterData", doc: md };

  const ob: any = (await Onboarding.findOne({
    _id: cid,
    type: /business|customer/i,
  })
    .lean()
    .exec()) as any;

  if (ob?._id) return { source: "Onboarding", doc: ob };

  return null;
}

function pickBusinessView(found: any | null) {
  if (!found?.doc) return null;
  const d = found.doc;

  const name =
    d?.name ||
    d?.companyName ||
    d?.businessName ||
    d?.inviteeName ||
    d?.fullName ||
    d?.contactName ||
    d?.title ||
    d?.payload?.name ||
    d?.payload?.companyName ||
    d?.payload?.businessName ||
    d?.payload?.inviteeName ||
    d?.payload?.fullName ||
    d?.payload?.title ||
    d?.email ||
    d?.officialEmail ||
    d?.payload?.email ||
    "";

  const email = d?.email || d?.officialEmail || d?.payload?.email || d?.payload?.officialEmail || "";
  const website = d?.website || d?.officialWebsite || d?.payload?.website || d?.payload?.officialWebsite || "";
  const domain = d?.domain || d?.payload?.domain || (email ? emailDomain(email) : "");

  return {
    id: String(d?._id || ""),
    source: found.source,
    name,
    email,
    website,
    domain,
    status: d?.status || "",
    type: d?.type || "",
    updatedAt: d?.updatedAt || null,

    // billing fields for invoice generation
    legalName:         d?.legalName         || "",
    companyName:       d?.companyName       || name || "",
    gstNumber:         d?.gstNumber         || "",
    gstin:             d?.gstin             || "",
    registeredAddress: d?.registeredAddress || "",
    phone:             d?.phone
                       || d?.contacts?.primaryPhone
                       || "",
    officialEmail:     d?.contacts?.officialEmail
                       || d?.officialEmail
                       || email
                       || "",
  };
}

async function ensureWorkspace(customerId: string) {
  const cid = normStr(customerId);
  // Shared with auth.ts's ensureWorkspaceAndLeader — see
  // services/customerWorkspace.service.ts. Creates the doc (with companyName
  // set from Customer.legalName) if it doesn't exist, or fetches it and
  // fills companyName once if it's still empty from before this fix.
  const ws: any = await ensureCustomerWorkspace(cid);

  // heal types (legacy + new) — runs even right after a fresh insert, but
  // is a harmless no-op there since the defaults are already normalized.
  const fixedDefaultApprovers = normalizeEmailList((ws as any).defaultApproverEmails);

  const fixedLegacyDomains = Array.isArray((ws as any).allowedDomains)
    ? (ws as any).allowedDomains.map((d: any) => normalizeDomain(d)).filter(Boolean)
    : normalizeDomainList((ws as any).allowedDomains);

  const fixedLegacyEmails = normalizeEmailList((ws as any).allowedEmails);

  const fixedNewDomains = Array.isArray((ws as any).userCreationAllowlistDomains)
    ? (ws as any).userCreationAllowlistDomains.map((d: any) => normalizeDomain(d)).filter(Boolean)
    : normalizeDomainList((ws as any).userCreationAllowlistDomains);

  const fixedNewEmails = normalizeEmailList((ws as any).userCreationAllowlistEmails);

  const before = JSON.stringify({
    defaultApproverEmails: (ws as any).defaultApproverEmails || [],
    allowedDomains: (ws as any).allowedDomains || [],
    allowedEmails: (ws as any).allowedEmails || [],
    userCreationAllowlistDomains: (ws as any).userCreationAllowlistDomains || [],
    userCreationAllowlistEmails: (ws as any).userCreationAllowlistEmails || [],
  });

  (ws as any).defaultApproverEmails = fixedDefaultApprovers;
  (ws as any).allowedDomains = fixedLegacyDomains;
  (ws as any).allowedEmails = fixedLegacyEmails;

  (ws as any).userCreationAllowlistDomains = fixedNewDomains;
  (ws as any).userCreationAllowlistEmails = fixedNewEmails;

  const after = JSON.stringify({
    defaultApproverEmails: fixedDefaultApprovers,
    allowedDomains: fixedLegacyDomains,
    allowedEmails: fixedLegacyEmails,
    userCreationAllowlistDomains: fixedNewDomains,
    userCreationAllowlistEmails: fixedNewEmails,
  });

  if (before !== after) await ws.save();
  return ws;
}

/**
 * Safe leader ensure:
 * ✅ Never auto-insert STAFF as leader
 * ✅ Only auto-create/promote leader when:
 *    - leader is missing AND
 *    - actor is customer-side AND
 *    - actor matches business email/domain OR matches effective allowlist
 */
async function ensureOwnerIsLeaderSafe(customerId: string, ws: any, actor: any, businessView: any | null) {
  const cid = normStr(customerId);
  const actorEmail = normEmail(actor?.email || "");

  // Staff: never auto-create leader; just return existing leader if present
  if (isStaffPrivileged(actor)) {
    const leader = await CustomerMember.findOne({
      customerId: cid,
      role: "WORKSPACE_LEADER",
      isActive: true,
    })
      .lean()
      .exec();
    return leader ? normEmail((leader as any).email) : "";
  }

  const leaderExists = await CustomerMember.findOne({
    customerId: cid,
    role: "WORKSPACE_LEADER",
    isActive: true,
  })
    .lean()
    .exec();
  if (leaderExists) return normEmail((leaderExists as any).email);

  // allow by workspace allowlist (legacy+new effective)
  const allowByWs = actorEmail ? emailAllowedByWorkspace(ws, actorEmail) : false;

  // allow by business identity
  const bizEmail = normEmail(businessView?.email || "");
  const bizDom = normalizeDomain(businessView?.domain || "");
  const actorDom = actorEmail ? emailDomain(actorEmail) : "";
  const allowByBiz = !!actorEmail && ((bizEmail && actorEmail === bizEmail) || (bizDom && actorDom && actorDom === bizDom));

  if (!allowByWs && !allowByBiz) return "";

  // Promote or create as leader (safe because we passed allow checks above)
  const actorName = await actorNameOf(actor);
  const now = new Date();
  const ownerExisted = !!(await CustomerMember.exists({ customerId: cid, email: actorEmail }));
  const ownerSetOnInsert: any = { invitedAt: now, createdBy: actorEmail };

  try {
    await CustomerMember.updateOne(
      { customerId: cid, email: actorEmail },
      {
        $set: {
          customerId: cid,
          email: actorEmail,
          role: "WORKSPACE_LEADER",
          isActive: true,
          name: actorName || "Workspace Leader",
          lastInviteAt: now,
        },
        $setOnInsert: ownerSetOnInsert,
      },
      { upsert: true },
    ).exec();
  } catch (err: any) {
    if (err?.code === 11000) {
      await CustomerMember.updateOne(
        { customerId: cid, email: actorEmail },
        {
          $set: {
            customerId: cid,
            email: actorEmail,
            role: "WORKSPACE_LEADER",
            isActive: true,
            name: actorName || "Workspace Leader",
            lastInviteAt: now,
          },
          $setOnInsert: ownerSetOnInsert,
        },
        { upsert: true },
      ).exec();
    } else {
      throw err;
    }
  }

  // One id per person, drawn only if this member has none (utils/travelerId.ts).
  await giveMemberTravellerId({ customerId: cid, email: actorEmail }, ownerExisted);

  return actorEmail;
}

/**
 * Give the member record found by `filter` its traveller id, if it has none.
 * `existedBefore`: the row was there before this request's upsert. Such a
 * row in a CSTEP company that is blank stays blank (it was left so on
 * purpose); a row this request inserted gets an id, as it always did.
 */
async function giveMemberTravellerId(filter: Record<string, any>, existedBefore: boolean): Promise<void> {
  const row: any = await CustomerMember.findOne(filter).select("_id travelerId").lean();
  if (row && !row.travelerId) await ensureMemberTravellerId(row._id, { keepBlankInCstep: existedBefore });
}

/** Append an approver to the end of the workspace's defaultApproverEmails (no-op if present). */
async function appendDefaultApprover(ws: any, email: string) {
  const list = normalizeEmailList((ws as any).defaultApproverEmails);
  if (!list.includes(email)) {
    (ws as any).defaultApproverEmails = [...list, email];
    await ws.save();
  }
}

async function ensureDefaultApproverFallback(ws: any, leaderEmail: string, actor?: any) {
  const list = normalizeEmailList((ws as any)?.defaultApproverEmails);
  if (list.length > 0) return list;

  // ✅ never set STAFF as default approver fallback
  if (isStaffPrivileged(actor)) return list;

  const leader = normEmail(leaderEmail);
  if (!leader) return list;

  (ws as any).defaultApproverEmails = [leader];
  await ws.save();
  return (ws as any).defaultApproverEmails;
}

/**
 * Robust resolver:
 * - STAFF can pass ?customerId or body.customerId
 * - customer-side uses token ids, membership fallback, or workspace allowlist fallback
 */
async function resolveCustomerId(req: any): Promise<string | null> {
  const actor = req.user || {};
  const actorEmail = normEmail(actor.email || "");
  const domain = actorEmail ? emailDomain(actorEmail) : "";

  if (isStaffPrivileged(actor)) {
    const q = normStr(req.query?.customerId);
    const b = normStr(req.body?.customerId);
    const c = b || q || normStr(actor.customerId) || normStr(actor.businessId);
    return c || null;
  }

  // Company switcher Phase 3c: a session in a SECOND company manages that
  // company; a revoked one manages none. Own company: unchanged below.
  const sc = await sessionCompany(req);
  if (sc.kind === "second") return sc.am.customerId || null;
  if (sc.kind === "revoked") return null;

  const cidFromToken = normStr(actor.customerId) || normStr(actor.businessId);
  if (cidFromToken) return cidFromToken;

  if (actorEmail) {
    const member = await CustomerMember.findOne({ email: actorEmail, isActive: true })
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()
      .exec();
    if ((member as any)?.customerId) return String((member as any).customerId);
  }

  // fallback by workspace allowlist (legacy + new)
  if (actorEmail) {
    const ors: any[] = [{ allowedEmails: actorEmail }, { userCreationAllowlistEmails: actorEmail }];
    if (domain) {
      ors.push({ allowedDomains: domain });
      ors.push({ userCreationAllowlistDomains: domain });
    }

    const ws: any = await CustomerWorkspace.findOne({ $or: ors })
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()
      .exec();
    if (ws?.customerId) return String(ws.customerId);
  }

  // fallback by MasterData matching email
  if (actorEmail) {
    const md: any = (await MasterData.findOne({
      type: /business|customer/i,
      $or: [
        { email: new RegExp(`^${escapeRegex(actorEmail)}$`, "i") },
        { officialEmail: new RegExp(`^${escapeRegex(actorEmail)}$`, "i") },
        { "payload.email": new RegExp(`^${escapeRegex(actorEmail)}$`, "i") },
      ],
    })
      .lean()
      .exec()) as any;

    if (md?._id) return String(md._id);
  }

  // fallback by Onboarding matching email
  if (actorEmail) {
    const ob: any = (await Onboarding.findOne({
      type: /business|customer/i,
      $or: [
        { email: new RegExp(`^${escapeRegex(actorEmail)}$`, "i") },
        { officialEmail: new RegExp(`^${escapeRegex(actorEmail)}$`, "i") },
        { "payload.email": new RegExp(`^${escapeRegex(actorEmail)}$`, "i") },
      ],
    })
      .lean()
      .exec()) as any;

    if (ob?._id) return String(ob._id);
  }

  return null;
}

/**
 * Company switcher Phase 3c — the caller as a Workspace Leader for the
 * WL-gated routes below. Own company (or a legacy token): the token's global
 * roles and customerId, exactly as before. A SECOND company: that
 * membership's roles and the session workspace's customerId. null = the
 * second-company session was revoked (answer 401).
 */
async function leaderScope(
  req: any,
  actorRoles: string[],
): Promise<{ isLeader: boolean; customerId: string; workspaceId: string | null } | null> {
  const sc = await sessionCompany(req);
  if (sc.kind === "revoked") return null;
  if (sc.kind === "second") {
    return {
      isLeader: isActiveWorkspaceLeader(sc.am),
      customerId: String(sc.am.customerId || ""),
      workspaceId: sc.am.workspaceId ? String(sc.am.workspaceId) : null,
    };
  }
  const actor = req.user || {};
  return {
    isLeader: actorRoles.some((r: string) => ["WORKSPACELEADER", "WORKSPACE_LEADER"].includes(r)),
    customerId: String(actor.customerId || actor.businessId || ""),
    workspaceId: null,
  };
}

/** The CustomerWorkspace _id of a company (for its second-company members). */
async function workspaceIdOf(scope: { customerId: string; workspaceId: string | null }): Promise<string | null> {
  if (scope.workspaceId) return scope.workspaceId;
  if (!scope.customerId) return null;
  const ws: any = await CustomerWorkspace.findOne({ customerId: scope.customerId }).select("_id").lean();
  return ws?._id ? String(ws._id) : null;
}

/* =========================================================
 * Email sending (best-effort, never blocks create)
 * ======================================================= */
function emailsDisabled(): boolean {
  const s = String(process.env.DISABLE_EMAILS ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "y";
}

function pickSendInviteFlag(body: any, fallback = true): boolean {
  // accept both sendInvite and sendInviteEmail
  if (body?.sendInvite !== undefined) return normBool(body.sendInvite);
  if (body?.sendInviteEmail !== undefined) return normBool(body.sendInviteEmail);
  return fallback;
}

type InviteParams = {
  to: string;
  customerId: string;
  inviterEmail: string;
  inviterUserId?: string;
  inviteeName?: string;
  /** The member role the invite is for; read from the member row when absent. */
  role?: string;
};

export async function trySendInviteEmailSafe(params: InviteParams) {
  if (emailsDisabled()) {
    return { inviteEmailSent: false, inviteEmailSkipped: true as const, inviteEmailError: "DISABLE_EMAILS enabled" };
  }
  try {
    await sendInviteEmail(params);
    return { inviteEmailSent: true, inviteEmailSkipped: false as const, inviteEmailError: null as string | null };
  } catch (e: any) {
    // IMPORTANT: do not throw — creation must succeed even if email fails
    console.warn("[customerUsers] invite email skipped due to mail error:", e?.message || e);
    return {
      inviteEmailSent: false,
      inviteEmailSkipped: false as const,
      inviteEmailError: String(e?.message || "mail failed"),
    };
  }
}

async function sendInviteEmail(params: InviteParams) {
  // The login this invite is for — same scoped lookup as
  // ensureAuthUserForCustomer, so an invite from one workspace can never
  // issue a set-password link for another workspace's user.
  const email = normEmail(params.to);
  const customerId = normStr(params.customerId);
  const user: any = await User.findOne({
    $or: [{ email }, { officialEmail: email }, { personalEmail: email }],
    customerId,
  })
    .select("_id name firstName lastName fullName")
    .lean()
    .exec();
  if (!user) throw new Error("No login for this email in this workspace");

  const member: any = await CustomerMember.findOne({ customerId, email }).select("role name").lean().exec();
  const ctx = await inviteContext({
    customerId,
    inviteeEmail: email,
    inviter: { email: params.inviterEmail, userId: params.inviterUserId },
  });

  // A CSTEP workspace keeps the email it has today (services/inviteEmail.ts).
  if (ctx.cstep) {
    const url = await issueSetPasswordLink(user._id, ONBOARDING_LINK_TTL_MS);
    const legacy = legacyInviteHtml(params.inviteeName ? normStr(params.inviteeName) : undefined, url);
    const r: any = await sendMail({ kind: "ONBOARDING", template: "customer.invite.cstep", to: params.to, subject: legacy.subject, html: legacy.html });
    if (r && r.ok === false) throw new Error(r.error || "mail failed");
    return;
  }

  const url = await issueSetPasswordLink(user._id, INVITE_LINK_TTL_MS);
  // The saved name (the login's, else the member row's), never "there".
  const inviteeName = personName(user) || normStr(member?.name) || normStr(params.inviteeName);
  const mail = buildInviteEmail({
    ctx,
    inviteeName,
    role: params.role || member?.role || "REQUESTER",
    url,
    expiresAt: new Date(Date.now() + INVITE_LINK_TTL_MS),
    action: "SET_PASSWORD",
  });
  await sendInviteEmailNow(params.to, mail);
}

type MemberRole = "WORKSPACE_LEADER" | "APPROVER" | "REQUESTER";

// Exported (alongside trySendInviteEmailSafe below) so routes/workspace.
// travellers.ts can reuse this exact account-creation machinery when a
// CSTEP traveller is added, instead of hand-rolling a parallel login-
// creation path — same idempotent lookup, same temp-password issuance,
// same invite email. Mirrors the existing cross-file reuse of
// isStaffPrivileged (see routes/billingProfiles.ts).
/**
 * Read-only: the login this company already has for an email (its customerId,
 * or its workspace), else null. Never creates, adopts or changes a login —
 * used where a login must NOT be made (a traveller added without "Give
 * sign-in access", audit §23.1 piece 4) but an existing one may be linked.
 */
export async function findWorkspaceLogin(params: { email: string; customerId: string; workspaceId?: any }): Promise<any | null> {
  const email = normEmail(params.email);
  if (!email) return null;
  const or = [{ email }, { officialEmail: email }, { personalEmail: email }];
  const scope: any[] = [{ customerId: String(params.customerId) }, { businessId: String(params.customerId) }];
  if (params.workspaceId) scope.push({ workspaceId: params.workspaceId });
  return User.findOne({ $and: [{ $or: or }, { $or: scope }] }).select("_id").lean().exec();
}

/** A password ensureAuthUserForCustomer would actually set (6+ characters). */
function setsPassword(p: string | null | undefined): boolean {
  return !!p && p.length >= 6;
}

/**
 * Bulk upload, before a row touches anything: would ensureAuthUserForCustomer
 * refuse this row's password (an existing person of several companies, the
 * actor not a HOUSE SuperAdmin)? Same account lookup it makes: this customer's
 * user first, else an account with no company yet.
 */
async function refusesMultiCompanyPassword(email: string, customerId: string, passwordPlain: string | null, mayReset: boolean): Promise<boolean> {
  if (mayReset || !setsPassword(passwordPlain)) return false;
  const e = normEmail(email);
  const byEmail = [{ email: e }, { officialEmail: e }, { personalEmail: e }];
  let existing: any = await User.findOne({ $or: byEmail, customerId }).select("_id customerId").lean().exec();
  if (!existing) {
    const globalMatch: any = await User.findOne({ $or: byEmail }).select("_id customerId").lean().exec();
    // Another company's account is refused by ensureAuthUserForCustomer
    // (conflict) and never gets the password; only one with no company is adopted.
    existing = globalMatch && !globalMatch.customerId ? globalMatch : null;
  }
  return !!existing && (await signInCompaniesOf(existing._id)).length > 1;
}

export async function ensureAuthUserForCustomer(params: {
  email: string;
  name?: string;
  customerId: string;
  workspaceId?: any; // CustomerWorkspace._id
  memberRole: MemberRole;
  passwordPlain?: string | null;
  managerUser?: any | null;
  /** HOUSE SuperAdmin only (services/signInCompanies.ts isHouseSuperAdmin):
   *  may set the password of an existing person of several companies. */
  mayResetMultiCompanyPassword?: boolean;
}) {
  const email = normEmail(params.email);
  const name = normStr(params.name || "");
  // One typed "full name" → first / last (it used to land whole in firstName).
  const person = splitPersonName(name);
  const roles = Array.from(new Set(["CUSTOMER", params.memberRole].map((x) => String(x).toUpperCase()).filter(Boolean)));

  const passwordPlain = setsPassword(params.passwordPlain) ? params.passwordPlain! : null;
  const finalPassword = passwordPlain || crypto.randomBytes(8).toString("hex");
  const passwordHash = await bcrypt.hash(finalPassword, 12);

  // Scoped-first: check the TARGET workspace by customerId before ever
  // looking globally. The User model has a field-level unique index on
  // email from its original scaffold AND a later compound
  // {workspaceId,email} unique index from the multi-tenancy refactor,
  // and both still exist in the schema — so it isn't certain which one is
  // actually enforced live. If email can legitimately repeat across
  // workspaces, a bare global $or match is non-deterministic (Mongo
  // returns whichever same-email doc it finds first) and could pick a
  // DIFFERENT workspace's user than the one this workspace actually owns.
  // Checking the target workspace first makes the legitimate "this person
  // already has an account here" case correct regardless of which index
  // interpretation is live.
  let user: any = await User.findOne({
    $or: [{ email }, { officialEmail: email }, { personalEmail: email }],
    customerId: params.customerId,
  }).exec();

  if (!user) {
    // No match owned by the target workspace — fall back to a global check
    // purely to detect a genuine cross-workspace conflict (or to adopt an
    // orphaned account with no customerId yet). This is where the original
    // fix lived; kept, but now only reached once the scoped match has
    // already come up empty.
    const globalMatch: any = await User.findOne({
      $or: [{ email }, { officialEmail: email }, { personalEmail: email }],
    }).exec();

    // SECURITY: an EXISTING match belonging to a different workspace must
    // never be silently absorbed and have its password/roles overwritten
    // just because a workspace leader elsewhere typed the same email. That
    // was a real cross-tenant password-set hole — a WORKSPACE_LEADER in
    // workspace A supplying `password` for an email that happens to
    // already be a real user in workspace B would reset B's user's
    // password here. Refuse instead of merging identities.
    if (globalMatch && globalMatch.customerId && String(globalMatch.customerId) !== String(params.customerId)) {
      return { user: null, created: false, tempPassword: null, conflict: true as const };
    }

    // Either no match anywhere, or a match with no customerId yet
    // (orphaned/staff-created account) — safe to adopt/create against.
    user = globalMatch;
  }

  if (!user) {
    user = await User.create({
      email,
      officialEmail: email,
      personalEmail: email,
      name: person.name || undefined,
      // No placeholder: an unnamed account shows its claimed traveller
      // profile's name, else its email (services/actorNames.ts) — never
      // "Workspace User" on requests and activity.
      firstName: person.firstName || undefined,
      lastName: person.lastName,
      roles,
      passwordHash,
      customerId: params.customerId,
      businessId: params.customerId,
      workspaceId: params.workspaceId,
      accountType: "CUSTOMER",
      userType: "CUSTOMER",
      hrmsAccessRole: "EMPLOYEE",
      hrmsAccessLevel: "EMPLOYEE",
      ...(params.managerUser?._id
        ? {
            managerId: params.managerUser._id,
            managerName: params.managerUser.name || params.managerUser.firstName || "",
            reportingL1: normEmail(params.managerUser.email || ""),
          }
        : {}),
    });
    await syncMembershipFromUser(user._id, { source: "customerUsers:ensureAuthUser:create" });
    return { user, created: true, tempPassword: finalPassword };
  }

  // One password opens every company the person signs in to: an existing
  // person of several (ACTIVE memberships in ACTIVE companies) never gets a
  // password from one company's add-member / bulk upload — only from a HOUSE
  // SuperAdmin. Refused before anything on the account changes.
  if (passwordPlain && !params.mayResetMultiCompanyPassword && (await signInCompaniesOf(user._id)).length > 1) {
    return { user: null, created: false, tempPassword: null, multiCompany: true as const };
  }

  const existingRoles = Array.isArray(user.roles) ? user.roles : [];
  user.roles = Array.from(new Set([...existingRoles, ...roles].map((x) => String(x).toUpperCase())));

  user.customerId = user.customerId || params.customerId;
  user.businessId = user.businessId || params.customerId;
  if (params.workspaceId && !user.workspaceId) user.workspaceId = params.workspaceId;
  user.accountType = user.accountType || "CUSTOMER";
  user.userType = user.userType || "CUSTOMER";

  // Only an unnamed login takes the typed name — never a `name` that
  // disagrees with a first name already on the account.
  if (person.name && !user.name && !user.firstName) user.name = person.name;
  if (person.firstName && !user.firstName) {
    user.firstName = person.firstName;
    if (!user.lastName) user.lastName = person.lastName;
  }

  if (passwordPlain) user.passwordHash = passwordHash;

  if (params.managerUser?._id) {
    user.managerId = params.managerUser._id;
    user.managerName = params.managerUser.name || params.managerUser.firstName || "";
    user.reportingL1 = normEmail(params.managerUser.email || "");
  }

  await user.save();
  await syncMembershipFromUser(user._id, { source: "customerUsers:ensureAuthUser:adopt" });
  return { user, created: false, tempPassword: passwordPlain ? finalPassword : null };
}

/* =========================================================
 * STAFF: Set Workspace Leader explicitly
 * ======================================================= */
/**
 * POST /api/customer/users/workspace/leader?customerId=<id>
 * STAFF-only: force set a leader for a workspace (helps unblock initial setups)
 * Body: { email, name?, seedAllowlist?: true|false, enableUserCreation?: true|false }
 *
 * Safety:
 * - By default, will also seed allowlist with leader email + leader domain if allowlist empty.
 * - Won’t set STAFF email as leader (must be a different email).
 */
router.post("/workspace/leader", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    if (!isStaffPrivileged(actor)) return res.status(403).json({ error: "Access restricted" });

    const actorEmail = normEmail(actor.email || "");
    const customerId = await resolveCustomerId(req);
    if (!customerId) return res.status(400).json({ error: "customerId is required (query or body)" });

    const ws: any = await ensureWorkspace(customerId);
    const business = pickBusinessView(await getBusinessById(customerId));

    const leaderEmail = normEmail(req.body?.email);
    const leaderName = normStr(req.body?.name || "Workspace Leader");

    if (!leaderEmail || !leaderEmail.includes("@")) return res.status(400).json({ error: "Valid leader email is required" });
    if (leaderEmail === actorEmail) {
      return res.status(400).json({ error: "Do not set STAFF email as workspace leader. Use customer-side leader email." });
    }

    const now = new Date();
    const leaderExisted = !!(await CustomerMember.exists({ customerId, email: leaderEmail }));

    const leaderSetOnInsert: any = {
      customerId,
      email: leaderEmail,
      invitedAt: now,
      createdBy: actorEmail,
    };

    let member: any;
    try {
      member = await CustomerMember.findOneAndUpdate(
        { customerId, email: leaderEmail },
        {
          $set: { name: leaderName || undefined, role: "WORKSPACE_LEADER", isActive: true, lastInviteAt: now },
          $setOnInsert: leaderSetOnInsert,
        },
        { upsert: true, new: true },
      ).exec();
    } catch (err: any) {
      if (err?.code === 11000) {
        member = await CustomerMember.findOneAndUpdate(
          { customerId, email: leaderEmail },
          {
            $set: { name: leaderName || undefined, role: "WORKSPACE_LEADER", isActive: true, lastInviteAt: now },
            $setOnInsert: leaderSetOnInsert,
          },
          { upsert: true, new: true },
        ).exec();
      } else {
        throw err;
      }
    }

    // One id per person, drawn only if this member has none (utils/travelerId.ts).
    await giveMemberTravellerId({ customerId, email: leaderEmail }, leaderExisted);

    // Ensure auth user exists for leader
    await ensureAuthUserForCustomer({
      email: leaderEmail,
      name: leaderName,
      customerId,
      workspaceId: ws._id,
      memberRole: "WORKSPACE_LEADER",
      passwordPlain: null,
      managerUser: null,
    });

    // Optional toggles
    const enableUserCreation = req.body?.enableUserCreation === undefined ? undefined : !!req.body.enableUserCreation;
    const seedAllowlist = req.body?.seedAllowlist === undefined ? true : !!req.body.seedAllowlist;

    if (enableUserCreation !== undefined) {
      ws.userCreationEnabled = enableUserCreation;
    }

    // Seed allowlist if empty (safe starter)
    if (seedAllowlist) {
      const eff = getEffectiveAllowlist(ws);
      const dom = emailDomain(leaderEmail);

      const emails = Array.from(new Set([...(eff.emails || []), leaderEmail].map(normEmail).filter(Boolean)));
      const domains = Array.from(new Set([...(eff.domains || []), dom].map(normalizeDomain).filter(Boolean)));

      const changed = JSON.stringify(eff) !== JSON.stringify({ emails, domains });
      if (changed) {
        ws.userCreationAllowlistEmails = emails;
        ws.userCreationAllowlistDomains = domains;
        ws.userCreationAllowlistUpdatedBy = actorEmail;
        ws.userCreationAllowlistUpdatedAt = new Date();

        // mirror legacy
        ws.allowedEmails = emails;
        ws.allowedDomains = domains;
      }
    }

    await ws.save();

    return res.json({
      ok: true,
      customerId,
      business,
      leader: {
        id: String((member as any)?._id || ""),
        email: leaderEmail,
        name: (member as any)?.name || leaderName,
        role: (member as any)?.role || "WORKSPACE_LEADER",
        isActive: (member as any)?.isActive === true,
      },
      workspace: {
        userCreationEnabled: ws.userCreationEnabled === true,
        canApproverCreateUsers: !!ws.canApproverCreateUsers,
        allowlistConfigured: isAllowlistConfigured(ws),
        allowlist: getEffectiveAllowlist(ws),
        allowlistUpdatedBy: ws.userCreationAllowlistUpdatedBy || "",
        allowlistUpdatedAt: ws.userCreationAllowlistUpdatedAt || null,
      },
    });
  } catch (err: any) {
    console.error("[customerUsers:setLeader] error", err);
    return res.status(500).json({ error: "Failed to set workspace leader", detail: err?.message });
  }
});

/* =========================================================
 * Workspace selectors (STAFF)
 * ======================================================= */

/**
 * GET /api/customer/users/workspace/resolve?domain=helloviza.com
 * STAFF-only helper to get customerId by domain (no .env)
 */
router.get("/workspace/resolve", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    if (!isStaffPrivileged(actor)) return res.status(403).json({ error: "Access restricted" });

    const domain = normalizeDomain(req.query?.domain || "");
    if (!domain) return res.status(400).json({ error: "domain is required" });

    const domEsc = escapeRegex(domain);
    const emailDomRe = new RegExp(`@${domEsc}$`, "i");
    const containsDomRe = new RegExp(domEsc, "i");

    // 1) Try MasterData matching domain
    const md: any = (await MasterData.findOne({
      type: /business|customer/i,
      $or: [
        { domain: new RegExp(`^${domEsc}$`, "i") },
        { website: containsDomRe },
        { officialWebsite: containsDomRe },
        { email: emailDomRe },
        { officialEmail: emailDomRe },
        { "payload.domain": new RegExp(`^${domEsc}$`, "i") },
        { "payload.website": containsDomRe },
        { "payload.officialWebsite": containsDomRe },
      ],
    })
      .lean()
      .exec()) as any;

    let customerId = md?._id ? String(md._id) : "";

    // 2) Try Onboarding matching domain/email domain/website
    let ob: any = null;
    if (!customerId) {
      ob = (await Onboarding.findOne({
        type: /business|customer/i,
        $or: [
          { domain: new RegExp(`^${domEsc}$`, "i") },
          { website: containsDomRe },
          { officialWebsite: containsDomRe },
          { email: emailDomRe },
          { officialEmail: emailDomRe },
          { "payload.domain": new RegExp(`^${domEsc}$`, "i") },
          { "payload.website": containsDomRe },
          { "payload.officialWebsite": containsDomRe },
        ],
      })
        .lean()
        .exec()) as any;

      if (ob?._id) customerId = String(ob._id);
    }

    // 3) Fallback: find any workspace with allowlist domain
    if (!customerId) {
      const wsAny: any = await CustomerWorkspace.findOne({
        $or: [{ allowedDomains: domain }, { userCreationAllowlistDomains: domain }],
      })
        .lean()
        .exec();
      if (wsAny?.customerId) customerId = String(wsAny.customerId);
    }

    if (!customerId) {
      return res.status(404).json({
        error: "Workspace not found for this domain",
        hint: "Ensure Business exists in MasterData or Onboarding, or a workspace allowlist contains this domain.",
        domain,
      });
    }

    const ws = await ensureWorkspace(customerId);

    const businessFound = md?._id
      ? { source: "MasterData", doc: md }
      : ob?._id
        ? { source: "Onboarding", doc: ob }
        : await getBusinessById(customerId);

    const biz = pickBusinessView(businessFound);

    return res.json({
      ok: true,
      domain,
      customerId,
      business: biz,
      workspace: {
        customerId: (ws as any).customerId,
        status: (ws as any).status,
        userCreationEnabled: (ws as any).userCreationEnabled === true,
        canApproverCreateUsers: !!(ws as any).canApproverCreateUsers,
        allowlist: {
          emails: getEffectiveAllowlist(ws).emails,
          domains: getEffectiveAllowlist(ws).domains,
          updatedBy: (ws as any).userCreationAllowlistUpdatedBy || "",
          updatedAt: (ws as any).userCreationAllowlistUpdatedAt || null,
        },
      },
    });
  } catch (err: any) {
    console.error("[customerUsers:workspaceResolve] error", err);
    res.status(500).json({ error: "Failed to resolve workspace", detail: err?.message });
  }
});

/**
 * GET /api/customer/users/workspace/search?q=helloviza
 * STAFF-only helper to search businesses and pick a customerId
 */
router.get("/workspace/search", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    if (!isStaffPrivileged(actor)) return res.status(403).json({ error: "Access restricted" });

    const q = normStr(req.query?.q || "");
    const result = await staffSearchBusinesses(q, req.workspaceObjectId);
    return res.json({ ok: true, q, rows: result.rows });
  } catch (err: any) {
    console.error("[customerUsers:workspaceSearch] error", err);
    res.status(500).json({ error: "Failed to search businesses", detail: err?.message });
  }
});

/**
 * GET /api/customer/users/workspace/search-mobile?q=9876543210
 * STAFF-only helper to search businesses by phone/mobile/whatsapp
 */
router.get("/workspace/search-mobile", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    if (!isStaffPrivileged(actor)) return res.status(403).json({ error: "Access restricted" });

    const qRaw = normStr(req.query?.q || "");
    const digits = normalizeDigits(qRaw);
    if (!digits || digits.length < 6) return res.json({ ok: true, q: qRaw, rows: [] });

    const last = digits.length > 10 ? digits.slice(-10) : digits;
    const re = digitsToLooseRegex(last);
    if (!re) return res.json({ ok: true, q: qRaw, rows: [] });

    const phoneOrs = [
      { phone: re },
      { mobile: re },
      { contactNo: re },
      { contactNumber: re },
      { whatsapp: re },
      { whatsappNumber: re },
      { "payload.phone": re },
      { "payload.mobile": re },
      { "payload.contactNo": re },
      { "payload.contactNumber": re },
      { "payload.whatsapp": re },
      { "payload.whatsappNumber": re },
    ];

    const mdRows: any[] = (await MasterData.find({ type: /business|customer/i, $or: phoneOrs })
      .sort({ updatedAt: -1, createdAt: -1 })
      .limit(25)
      .lean()
      .exec()) as any;

    const obRows: any[] = (await Onboarding.find({ type: /business|customer/i, $or: phoneOrs })
      .sort({ updatedAt: -1, createdAt: -1 })
      .limit(25)
      .lean()
      .exec()) as any;

    const merged = new Map<string, any>();
    for (const md of mdRows || []) {
      const view = pickBusinessView({ source: "MasterData", doc: md });
      if (view?.id) merged.set(view.id, view);
    }
    for (const ob of obRows || []) {
      const view = pickBusinessView({ source: "Onboarding", doc: ob });
      if (view?.id && !merged.has(view.id)) merged.set(view.id, view);
    }

    const out = Array.from(merged.values()).slice(0, 25);
    return res.json({ ok: true, q: qRaw, digits: last, rows: out });
  } catch (err: any) {
    console.error("[customerUsers:workspaceSearchMobile] error", err);
    res.status(500).json({ error: "Failed to search by mobile", detail: err?.message });
  }
});

/**
 * GET /api/customer/users/workspace/allowlists
 * STAFF-only: list workspaces + allowlists with business identification
 * Optional:
 *  - ?q=helloviza
 *  - ?onlyEnabled=1
 *  - ?onlyConfigured=1
 *  - ?limit=50 (max 200)
 */
router.get("/workspace/allowlists", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    if (!isStaffPrivileged(actor)) return res.status(403).json({ error: "Access restricted" });

    const q = normStr(req.query?.q || "");
    const onlyEnabled = normBool(req.query?.onlyEnabled);
    const onlyConfigured = normBool(req.query?.onlyConfigured);

    let limit = Number(req.query?.limit || 50);
    if (!Number.isFinite(limit) || limit <= 0) limit = 50;
    limit = Math.min(limit, 200);

    const bizSearch = q && q.length >= 2 ? await staffSearchBusinesses(q, req.workspaceObjectId) : { rows: [], ids: [] as string[] };

    const emailQ = normEmail(q);
    const domQ = normalizeDomain(q);

    const orWs: any[] = [];
    if (bizSearch.ids.length) orWs.push({ customerId: { $in: bizSearch.ids } });
    if (emailQ) {
      orWs.push({ allowedEmails: emailQ });
      orWs.push({ userCreationAllowlistEmails: emailQ });
    }
    if (domQ) {
      orWs.push({ allowedDomains: domQ });
      orWs.push({ userCreationAllowlistDomains: domQ });
    }

    const wsFilter: any = {};
    if (onlyEnabled) wsFilter.userCreationEnabled = true;
    if (orWs.length) wsFilter.$or = orWs;

    const workspaces: any[] = (await CustomerWorkspace.find(wsFilter)
      .sort({ updatedAt: -1, createdAt: -1 })
      .limit(limit)
      .lean()
      .exec()) as any;

    const rows = await Promise.all(
      (workspaces || []).map(async (ws) => {
        const customerId = String(ws.customerId || "");
        const biz = pickBusinessView(await getBusinessById(customerId));
        const eff = getEffectiveAllowlist(ws);

        return {
          customerId,
          business: biz,
          switches: {
            userCreationEnabled: ws.userCreationEnabled === true,
            canApproverCreateUsers: !!ws.canApproverCreateUsers,
          },
          allowlist: {
            emails: eff.emails,
            domains: eff.domains,
            updatedBy: ws.userCreationAllowlistUpdatedBy || "",
            updatedAt: ws.userCreationAllowlistUpdatedAt || null,
          },
          legacy: {
            allowedEmails: Array.isArray(ws.allowedEmails) ? ws.allowedEmails : [],
            allowedDomains: Array.isArray(ws.allowedDomains) ? ws.allowedDomains : [],
          },
          status: ws.status || "ACTIVE",
          updatedAt: ws.updatedAt || null,
        };
      }),
    );

    const filtered = onlyConfigured
      ? rows.filter((r) => (r.allowlist.emails?.length || 0) + (r.allowlist.domains?.length || 0) > 0)
      : rows;

    return res.json({ ok: true, q, count: filtered.length, limit, rows: filtered });
  } catch (err: any) {
    console.error("[customerUsers:workspaceAllowlists] error", err);
    res.status(500).json({ error: "Failed to list allowlists", detail: err?.message });
  }
});

/* =========================================================
 * Access / allowlist endpoints
 * ======================================================= */

/**
 * GET /api/customer/users/workspace/access
 */
router.get("/workspace/access", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");
    const customerId = await resolveCustomerId(req);

    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({
          ok: false,
          error: "Please set Customer ID first (Business id) to load the workspace.",
          hint: "Use /workspace/search or /workspace/resolve then pass ?customerId=<id>.",
        });
      }
      return res.status(400).json({ ok: false, error: "Customer workspace not found for this login" });
    }

    const ws: any = await ensureWorkspace(customerId);
    const business = pickBusinessView(await getBusinessById(customerId));

    const member = await getActorMember(customerId, actorEmail);
    const verdict = ensureUserCreationWhitelisted(actor, member, ws);

    return res.json({
      ok: true,
      customerId,
      actor: {
        email: actorEmail,
        staff: isStaffPrivileged(actor),
        memberRole: String(member?.role || ""),
        roles: actor?.roles || [],
      },
      workspace: {
        userCreationEnabled: (ws as any).userCreationEnabled === true,
        canApproverCreateUsers: !!(ws as any).canApproverCreateUsers,
        allowlistConfigured: isAllowlistConfigured(ws),
        allowlist: getEffectiveAllowlist(ws),
        allowlistUpdatedBy: (ws as any).userCreationAllowlistUpdatedBy || "",
        allowlistUpdatedAt: (ws as any).userCreationAllowlistUpdatedAt || null,
      },
      business,
      canManageUsers: verdict.ok === true,
      reason: verdict.ok ? "OK" : (verdict as any).error,
    });
  } catch (err: any) {
    console.error("[customerUsers:workspaceAccess] error", err);
    res.status(500).json({ ok: false, error: "Failed to resolve access", detail: err?.message });
  }
});

/**
 * GET /api/customer/users/workspace/allowlist
 */
router.get("/workspace/allowlist", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");
    const customerId = await resolveCustomerId(req);

    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({
          error: "Please set Customer ID first (Business id) to load the workspace.",
          hint: "Use /workspace/search or /workspace/resolve then pass ?customerId=<id>.",
        });
      }
      return res.status(400).json({ error: "Customer workspace not found for this login" });
    }

    const ws: any = await ensureWorkspace(customerId);

    if (!isStaffPrivileged(actor)) {
      const member = await getActorMember(customerId, actorEmail);
      const role = String(member?.role || "").toUpperCase();
      if (!role) return res.status(403).json({ error: "Not a member of this customer workspace" });
      if (role === "REQUESTER") return res.status(403).json({ error: "Requesters cannot manage users" });
    }

    const { emails, domains } = getEffectiveAllowlist(ws);

    res.json({
      ok: true,
      customerId,
      allowlist: {
        emails,
        domains,
        updatedBy: (ws as any).userCreationAllowlistUpdatedBy || "",
        updatedAt: (ws as any).userCreationAllowlistUpdatedAt || null,
      },
      switches: {
        userCreationEnabled: (ws as any).userCreationEnabled === true,
        canApproverCreateUsers: !!(ws as any).canApproverCreateUsers,
      },
    });
  } catch (err: any) {
    console.error("[customerUsers:getAllowlist] error", err);
    res.status(500).json({ error: "Failed to read allowlist", detail: err?.message });
  }
});

/**
 * POST /api/customer/users/workspace/allowlist
 * STAFF-only
 */
router.post("/workspace/allowlist", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    if (!isStaffPrivileged(actor)) return res.status(403).json({ error: "Access restricted" });

    const customerId = await resolveCustomerId(req);
    if (!customerId) {
      return res.status(400).json({
        error: "Please set Customer ID first (Business id) to load the workspace.",
      });
    }

    const ws: any = await ensureWorkspace(customerId);

    const emails = normalizeEmailList(req.body?.emails);
    const domains = normalizeDomainList(req.body?.domains);

    ws.userCreationAllowlistEmails = emails;
    ws.userCreationAllowlistDomains = domains;
    ws.userCreationAllowlistUpdatedBy = normEmail(actor.email || "");
    ws.userCreationAllowlistUpdatedAt = new Date();

    // Back-compat mirror (legacy fields)
    ws.allowedEmails = emails;
    ws.allowedDomains = domains;

    await ws.save();

    res.json({
      ok: true,
      customerId,
      allowlist: {
        emails,
        domains,
        updatedBy: ws.userCreationAllowlistUpdatedBy || "",
        updatedAt: ws.userCreationAllowlistUpdatedAt || null,
      },
    });
  } catch (err: any) {
    console.error("[customerUsers:setAllowlist] error", err);
    res.status(500).json({ error: "Failed to update allowlist", detail: err?.message });
  }
});

/* =========================================================
 * Routes
 * ======================================================= */

/**
 * GET /api/customer/users
 */
router.get("/", requireAuth, async (req: any, res) => {
  try {
    const customerId = await resolveCustomerId(req);
    const actor = req.user || {};

    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({
          error: "Please set Customer ID first (Business id) to load the workspace.",
          hint: "Use /api/customer/users/workspace/search?q=... OR /api/customer/users/workspace/resolve?domain=... then pass ?customerId=<id>.",
        });
      }
      return res.status(400).json({
        error: "Customer workspace not found for this login",
        hint: "Ensure token has customerId OR CustomerMember exists OR allowlist matches email/domain.",
        debug: { actorEmail: normEmail(req.user?.email), roles: req.user?.roles || [] },
      });
    }

    const ws: any = await ensureWorkspace(customerId);
    const actorEmail = normEmail(actor.email || "");

    const business = pickBusinessView(await getBusinessById(customerId));

    const leaderEmail = await ensureOwnerIsLeaderSafe(customerId, ws, actor, business);

    const member = await getActorMember(customerId, actorEmail);

    const wh = ensureUserCreationWhitelisted(actor, member, ws);
    if (!wh.ok) return res.status((wh as any).status || 403).json({ error: (wh as any).error });

    const rawRows = await CustomerMember.find({ customerId }).sort({ role: 1, email: 1 }).lean().exec();

    // Enrich rows with User._id, sbtEnabled, and sbtRole for admin SBT toggle
    const memberEmails = rawRows.map((r: any) => normEmail(r.email));
    const userLookup: Record<string, { userId: string; sbtEnabled: boolean; sbtRole: string | null; hrmsAccessRole: string | null }> = {};
    if (memberEmails.length) {
      const users = await User.find(
        { email: { $in: memberEmails } },
        { _id: 1, email: 1, sbtEnabled: 1, sbtRole: 1, hrmsAccessRole: 1 }
      ).lean().exec();
      for (const u of users as any[]) {
        userLookup[normEmail(u.email)] = {
          userId: String(u._id),
          sbtEnabled: u.sbtEnabled === true,
          sbtRole: u.sbtRole || null,
          hrmsAccessRole: u.hrmsAccessRole || null,
        };
      }
    }
    // Company switcher Phase 3c: a member who joined this company as a second
    // company shows that membership's SBT flags, not their User document's.
    for (const { user: u, membership: m } of await secondCompanyMembers(ws?._id)) {
      const e = normEmail(u.email);
      if (userLookup[e]) userLookup[e] = { ...userLookup[e], sbtEnabled: m.flags?.sbtEnabled === true, sbtRole: m.flags?.sbtRole || null };
    }
    const rows = rawRows.map((r: any) => {
      const lu = userLookup[normEmail(r.email)];
      return { ...r, userId: lu?.userId || null, sbtEnabled: lu?.sbtEnabled ?? false, sbtRole: lu?.sbtRole || null, hrmsAccessRole: lu?.hrmsAccessRole || null };
    });

    const eff = getEffectiveAllowlist(ws);

    res.json({
      ok: true,
      customerId,
      business,
      workspace: {
        customerId: (ws as any).customerId,
        status: (ws as any).status,

        allowedDomains: (ws as any).allowedDomains || [],
        allowedEmails: (ws as any).allowedEmails || [],

        defaultApproverEmails: normalizeEmailList((ws as any).defaultApproverEmails),
        canApproverCreateUsers: !!(ws as any).canApproverCreateUsers,
        userCreationEnabled: (ws as any).userCreationEnabled === true,
        accessMode: (ws as any).accessMode || "INVITE_ONLY",
        travelMode: (ws as any).travelMode || "APPROVAL_FLOW",

        userCreationAllowlistDomains: eff.domains,
        userCreationAllowlistEmails: eff.emails,
        userCreationAllowlistUpdatedBy: (ws as any).userCreationAllowlistUpdatedBy || "",
        userCreationAllowlistUpdatedAt: (ws as any).userCreationAllowlistUpdatedAt || null,
      },
      actor: {
        email: actorEmail,
        memberRole: String(member?.role || ""),
        roles: req.user?.roles || [],
        staff: isStaffPrivileged(actor),
        // Which Workspace Leader buttons to show; PATCH /:id/leader re-checks.
        canMakeLeader: isStaffAdmin(req) || (!isStaffPrivileged(actor) && isActiveLeaderRow(member)),
        canRemoveLeader: isStaffAdmin(req),
      },
      leaderEmail: leaderEmail || null,
      rows,
    });
  } catch (err: any) {
    console.error("[customerUsers:list] error", err);
    res.status(500).json({ error: "Failed to list customer users", detail: err?.message });
  }
});

/**
 * GET /api/customer/users/workspace/config
 */
router.get("/workspace/config", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");
    const customerId = await resolveCustomerId(req);

    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({
          error: "Please set Customer ID first (Business id) to load the workspace.",
          hint: "Use /workspace/search or /workspace/resolve then pass ?customerId=<id>.",
        });
      }
      return res.status(400).json({ error: "Customer workspace not found" });
    }

    const ws: any = await ensureWorkspace(customerId);
    const business = pickBusinessView(await getBusinessById(customerId));

    if (!isStaffPrivileged(actor)) {
      const member = await getActorMember(customerId, actorEmail);
      const role = String(member?.role || "").toUpperCase();
      if (!role) return res.status(403).json({ error: "Not a member of this customer workspace" });
      if (role === "REQUESTER") return res.status(403).json({ error: "Requesters cannot manage users" });
    }

    const leaderEmail = await ensureOwnerIsLeaderSafe(customerId, ws, actor, business);
    const defaults = await ensureDefaultApproverFallback(ws, leaderEmail, actor);
    const eff = getEffectiveAllowlist(ws);

    res.json({
      ok: true,
      customerId,
      config: {
        status: (ws as any).status,
        allowedDomains: (ws as any).allowedDomains || [],
        allowedEmails: (ws as any).allowedEmails || [],
        defaultApproverEmails: normalizeEmailList(defaults),
        canApproverCreateUsers: !!(ws as any).canApproverCreateUsers,
        userCreationEnabled: (ws as any).userCreationEnabled === true,
        accessMode: (ws as any).accessMode || "INVITE_ONLY",

        userCreationAllowlistEmails: eff.emails,
        userCreationAllowlistDomains: eff.domains,
        userCreationAllowlistUpdatedBy: (ws as any).userCreationAllowlistUpdatedBy || "",
        userCreationAllowlistUpdatedAt: (ws as any).userCreationAllowlistUpdatedAt || null,
      },
      business,
      leaderEmail: leaderEmail || null,
    });
  } catch (err: any) {
    console.error("[customerUsers:getWorkspaceConfig] error", err);
    res.status(500).json({ error: "Failed to read workspace config", detail: err?.message });
  }
});

/**
 * POST /api/customer/users/workspace/config
 */
router.post("/workspace/config", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");
    const customerId = await resolveCustomerId(req);

    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({
          error: "Please set Customer ID first (Business id) to load the workspace.",
          hint: "Use /workspace/search or /workspace/resolve then pass ?customerId=<id>.",
        });
      }
      return res.status(400).json({ error: "Customer workspace not found" });
    }

    const ws: any = await ensureWorkspace(customerId);
    const business = pickBusinessView(await getBusinessById(customerId));
    const leaderEmail = await ensureOwnerIsLeaderSafe(customerId, ws, actor, business);

    const member = await getActorMember(customerId, actorEmail);
    const isStaff = isStaffPrivileged(actor);

    if (!isStaff) {
      const role = String(member?.role || "").toUpperCase();
      if (role !== "WORKSPACE_LEADER") {
        return res.status(403).json({ error: "Access restricted" });
      }

      const wh = ensureUserCreationWhitelisted(actor, member, ws);
      if (!wh.ok) return res.status((wh as any).status || 403).json({ error: (wh as any).error });
    }

    const patch: any = {};

    if (isStaff) {
      if ("canApproverCreateUsers" in req.body) patch.canApproverCreateUsers = !!req.body.canApproverCreateUsers;
      if ("userCreationEnabled" in req.body) patch.userCreationEnabled = !!req.body.userCreationEnabled;

      if ("userCreationAllowlistEmails" in req.body || "emails" in req.body) {
        const emails = normalizeEmailList(req.body.userCreationAllowlistEmails ?? req.body.emails);
        patch.userCreationAllowlistEmails = emails;
        patch.allowedEmails = emails;
        patch.userCreationAllowlistUpdatedBy = actorEmail;
        patch.userCreationAllowlistUpdatedAt = new Date();
      }
      if ("userCreationAllowlistDomains" in req.body || "domains" in req.body) {
        const domains = normalizeDomainList(req.body.userCreationAllowlistDomains ?? req.body.domains);
        patch.userCreationAllowlistDomains = domains;
        patch.allowedDomains = domains;
        patch.userCreationAllowlistUpdatedBy = actorEmail;
        patch.userCreationAllowlistUpdatedAt = new Date();
      }

      if ("allowedDomains" in req.body) patch.allowedDomains = normalizeDomainList(req.body.allowedDomains);
      if ("allowedEmails" in req.body) patch.allowedEmails = normalizeEmailList(req.body.allowedEmails);
    }

    if ("defaultApproverEmails" in req.body) {
      patch.defaultApproverEmails = normalizeEmailList(req.body.defaultApproverEmails);
    }

    Object.assign(ws, patch);
    await ws.save();

    const defaults = await ensureDefaultApproverFallback(ws, leaderEmail, actor);
    const eff = getEffectiveAllowlist(ws);

    res.json({
      ok: true,
      customerId,
      config: {
        status: (ws as any).status,
        allowedDomains: (ws as any).allowedDomains || [],
        allowedEmails: (ws as any).allowedEmails || [],
        defaultApproverEmails: normalizeEmailList(defaults),
        canApproverCreateUsers: !!(ws as any).canApproverCreateUsers,
        userCreationEnabled: (ws as any).userCreationEnabled === true,
        accessMode: (ws as any).accessMode || "INVITE_ONLY",

        userCreationAllowlistEmails: eff.emails,
        userCreationAllowlistDomains: eff.domains,
        userCreationAllowlistUpdatedBy: (ws as any).userCreationAllowlistUpdatedBy || "",
        userCreationAllowlistUpdatedAt: (ws as any).userCreationAllowlistUpdatedAt || null,
      },
      business,
      leaderEmail: leaderEmail || null,
    });
  } catch (err: any) {
    console.error("[customerUsers:setWorkspaceConfig] error", err);
    res.status(500).json({ error: "Failed to update workspace config", detail: err?.message });
  }
});

/**
 * PATCH /api/customer/users/workspace/access-mode
 * Update workspace access mode (Admin, WL, or Staff)
 */
router.patch("/workspace/access-mode", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");
    const customerId = await resolveCustomerId(req);

    if (!customerId) {
      return res.status(400).json({ error: "Customer workspace not found" });
    }

    const ws: any = await ensureWorkspace(customerId);

    if (isL1Actor(actor)) {
      return res.status(403).json({ error: "L1 users cannot manage workspace settings" });
    }

    if (!isStaffPrivileged(actor)) {
      const member = await getActorMember(customerId, actorEmail);
      const role = String(member?.role || "").toUpperCase();
      if (role !== "WORKSPACE_LEADER") {
        return res.status(403).json({ error: "Only Admin, Staff, or Workspace Leader can change access mode" });
      }
    }

    const { accessMode, allowedDomains, allowedEmails } = req.body;

    if (!accessMode || !["INVITE_ONLY", "COMPANY_DOMAIN", "EMAIL_ALLOWLIST"].includes(accessMode)) {
      return res.status(400).json({ error: "accessMode must be INVITE_ONLY | COMPANY_DOMAIN | EMAIL_ALLOWLIST" });
    }

    if (accessMode === "COMPANY_DOMAIN") {
      const domains = normalizeDomainList(allowedDomains);
      if (!domains.length) {
        return res.status(400).json({
          error: "At least one domain is required for Company Domain mode",
          code: "DOMAINS_REQUIRED",
        });
      }
      for (const domain of domains) {
        if (isGenericDomain(domain)) {
          return res.status(400).json({
            error: `"${domain}" is a generic email domain and cannot be used as a company domain. Switch to Email Allowlist mode for individual email access.`,
            code: "GENERIC_DOMAIN_BLOCKED",
          });
        }
      }
      ws.allowedDomains = domains;
      ws.userCreationAllowlistDomains = domains;
    }

    if (accessMode === "EMAIL_ALLOWLIST") {
      const emails = normalizeEmailList(allowedEmails);
      if (!emails.length) {
        return res.status(400).json({
          error: "At least one email is required for Email Allowlist mode",
          code: "EMAILS_REQUIRED",
        });
      }
      ws.allowedEmails = emails;
      ws.userCreationAllowlistEmails = emails;
    }

    ws.accessMode = accessMode;
    ws.userCreationAllowlistUpdatedBy = actorEmail;
    ws.userCreationAllowlistUpdatedAt = new Date();
    await ws.save();

    res.json({
      ok: true,
      customerId,
      accessMode: ws.accessMode,
      allowedDomains: ws.allowedDomains || [],
      allowedEmails: ws.allowedEmails || [],
    });
  } catch (err: any) {
    console.error("[customerUsers:setAccessMode] error", err);
    res.status(500).json({ error: "Failed to update access mode", detail: err?.message });
  }
});

/**
 * GET /api/customer/users/template/download
 *
 * UserCreation.tsx's "CSV Template" / "Excel Template" buttons called this
 * route while it didn't exist (404). Headers below are exactly the keys
 * mapRawRowsForBulk() reads off an uploaded row, so a template filled in
 * as-is round-trips through /bulk (which accepts both CSV and XLSX) without
 * any header guessing.
 */
const USER_TEMPLATE_COLUMNS = [
  "email", "name", "role", "approverEmail", "password", "setAsDefaultApprover",
];
// No per-row "sendInvite": invites are one choice for the whole upload (the
// "Send invites now" option, multipart field sendInvites). A blank column used
// to mean "no email", silently (audit §23.1 I-4).

function csvEscape(v: any): string {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get("/template/download", requireAuth, async (req: any, res) => {
  try {
    const format = req.query.format === "xlsx" ? "xlsx" : "csv";

    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", 'attachment; filename="customer_users_template.csv"');
      return res.send(USER_TEMPLATE_COLUMNS.map(csvEscape).join(",") + "\n");
    }

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Users");
    sheet.columns = USER_TEMPLATE_COLUMNS.map((h) => ({ header: h, width: 22 }));
    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
    headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF00477F" } };
    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="customer_users_template.xlsx"');
    res.send(buffer);
  } catch (err: any) {
    console.error("[customerUsers:template/download]", err.message);
    res.status(500).json({ error: "Failed to build template", detail: err?.message });
  }
});

/**
 * POST /api/customer/users/bulk
 * Accepts CSV or XLSX (same ExcelJS-based sheet reader as the traveller
 * bulk import in workspace.travellers.ts).
 */
router.post("/bulk", requireAuth, upload.single("file"), async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");

    const customerId = await resolveCustomerId(req);
    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({
          error: "Please set Customer ID first (Business id) to load the workspace.",
        });
      }
      return res.status(400).json({ error: "Customer workspace not found for this login" });
    }

    const ws: any = await ensureWorkspace(customerId);
    const business = pickBusinessView(await getBusinessById(customerId));

    const leaderEmail = await ensureOwnerIsLeaderSafe(customerId, ws, actor, business);

    const member = await getActorMember(customerId, actorEmail);
    const wh = ensureUserCreationWhitelisted(actor, member, ws);
    if (!wh.ok) return res.status((wh as any).status || 403).json({ error: (wh as any).error });

    if (!req.file?.buffer) return res.status(400).json({ error: "Missing file" });

    const rawRows = await parseUploadedRowsForBulk(req.file);
    const rows = mapRawRowsForBulk(rawRows);
    if (!rows.length) return res.status(400).json({ error: "File is empty" });
    // HOUSE SuperAdmin only: may set the password of an existing person of
    // several companies (services/signInCompanies.ts).
    const mayResetMultiCompanyPassword = await isHouseSuperAdmin(req);

    await ensureDefaultApproverFallback(ws, leaderEmail, actor);

    // One choice for the whole upload: "Send invites now" (multipart field
    // sendInvites). Absent = no emails; the response says who wasn't invited.
    const sendInvitesNow = normBool(req.body?.sendInvites ?? req.query?.sendInvites ?? false);

    const results: any[] = [];
    for (const row of rows) {
      const email = normEmail(row.email);
      const name = normStr(row.name);
      const role = normRole(row.role || "REQUESTER") as MemberRole;

      if (!email) {
        results.push({ ok: false, error: "Missing email", row: { name: row.name, role: row.role } });
        continue;
      }
      if (!["WORKSPACE_LEADER", "APPROVER", "REQUESTER"].includes(role)) {
        results.push({ ok: false, error: "Invalid role", email, role });
        continue;
      }
      if (!isStaffPrivileged(actor) && role === "WORKSPACE_LEADER") {
        results.push({ ok: false, error: "Only Admin/HR can create Workspace Leader accounts", email, role });
        continue;
      }
      if (await wouldLowerLeader(customerId, email, role)) {
        results.push({ ok: false, error: LEADER_ROLE_KEPT.error, email, role });
        continue;
      }
      if (!isStaffPrivileged(actor)) {
        const accessCheck = await validateEmailAccess(email, ws);
        if (!accessCheck.allowed) {
          results.push({ ok: false, error: accessCheck.reason || "Email/domain not allowed", email, domain: emailDomain(email) });
          continue;
        }
      }

      let managerUser: any = null;
      const approverEmail = normEmail(row.approverEmail || "");
      if (role === "REQUESTER") {
        if (approverEmail) {
          const approverMember = await CustomerMember.findOne({
            customerId,
            email: approverEmail,
            isActive: true,
            role: { $in: ["APPROVER", "WORKSPACE_LEADER"] },
          })
            .lean()
            .exec();

          if (!approverMember) {
            results.push({ ok: false, error: "Invalid approverEmail", email, approverEmail });
            continue;
          }

          managerUser = await User.findOne({
            $or: [{ email: approverEmail }, { officialEmail: approverEmail }, { personalEmail: approverEmail }],
          }).exec();
        }

        if (!managerUser) {
          const defaults = normalizeEmailList((ws as any).defaultApproverEmails);

          if (isStaffPrivileged(actor) && defaults.length === 0) {
            results.push({
              ok: false,
              error: "Approver not configured",
              email,
              hint: "As staff, set defaultApproverEmails first OR provide approverEmail per row.",
            });
            continue;
          }

          const pick = defaults[0] ? normEmail(defaults[0]) : leaderEmail;
          if (!pick) {
            results.push({
              ok: false,
              error: "Approver not configured",
              email,
              hint: "Set defaultApproverEmails first OR provide approverEmail per row.",
            });
            continue;
          }

          managerUser = await User.findOne({
            $or: [{ email: pick }, { officialEmail: pick }, { personalEmail: pick }],
          }).exec();
        }
      }

      // A password for an existing person of several companies: refused
      // before this row writes anything (HOUSE SuperAdmin excepted).
      if (await refusesMultiCompanyPassword(email, customerId, row.password ? String(row.password) : null, mayResetMultiCompanyPassword)) {
        results.push({ ok: false, email, ...MULTI_COMPANY_SELF_SERVICE_ONLY });
        continue;
      }

      const now = new Date();
      const bulkExisted = !!(await CustomerMember.exists({ customerId, email }));
      const bulkSetOnInsert: any = { customerId, email, invitedAt: now, createdBy: actorEmail };

      let memberDoc: any;
      try {
        memberDoc = await CustomerMember.findOneAndUpdate(
          { customerId, email },
          {
            $set: { name: name || undefined, role, isActive: true, lastInviteAt: now },
            $setOnInsert: bulkSetOnInsert,
          },
          { upsert: true, new: true },
        ).exec();
      } catch (err: any) {
        if (err?.code === 11000) {
          memberDoc = await CustomerMember.findOneAndUpdate(
            { customerId, email },
            {
              $set: { name: name || undefined, role, isActive: true, lastInviteAt: now },
              $setOnInsert: bulkSetOnInsert,
            },
            { upsert: true, new: true },
          ).exec();
        } else {
          throw err;
        }
      }

      // One id per person, drawn only if this member has none (utils/travelerId.ts).
      await giveMemberTravellerId({ customerId, email }, bulkExisted);

      const passwordPlain = row.password ? String(row.password) : null;
      const { user, created } = await ensureAuthUserForCustomer({
        email,
        name,
        customerId,
        workspaceId: ws._id,
        memberRole: role,
        passwordPlain,
        managerUser,
        mayResetMultiCompanyPassword,
      });
      // A traveller added earlier without sign-in access: link their profile.
      if (created && user) {
        await linkLoginToUnlinkedProfileSafe({ workspaceId: ws._id, customerId, email, userId: user._id, where: "customerUsers:bulk" });
      }

      const setAsDefaultApprover = normBool(row.setAsDefaultApprover);
      if (role === "APPROVER" && setAsDefaultApprover) {
        await appendDefaultApprover(ws, email);
      }

      await ensureDefaultApproverFallback(ws, leaderEmail, actor);

      const inviteStatus = sendInvitesNow
        ? await trySendInviteEmailSafe({ to: email, customerId, inviterEmail: actorEmail, inviterUserId: actor?.sub || actor?.id, inviteeName: name, role })
        : { inviteEmailSent: false, inviteEmailSkipped: true as const, inviteEmailError: null as string | null };

      results.push({
        ok: true,
        email,
        role,
        memberId: String((memberDoc as any)?._id || ""),
        authUserId: String(user?._id || ""),
        createdAuthUser: created,
        // Never a temporary password in the response (audit §23.1 I-4): the
        // person sets their own from the invite (now, or Reinvite later).
        ...inviteStatus,
      });
    }

    const invited = results.filter((r) => r.ok && r.inviteEmailSent).length;
    res.json({
      ok: true,
      customerId,
      count: results.length,
      sendInvites: sendInvitesNow,
      invited,
      notInvited: results.filter((r) => r.ok).length - invited,
      results,
    });
  } catch (err: any) {
    console.error("[customerUsers:bulk] error", err);
    res.status(500).json({ error: "Failed bulk import", detail: err?.message });
  }
});

/**
 * POST /api/customer/users
 */
router.post("/", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");

    const customerId = await resolveCustomerId(req);
    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({
          error: "Please set Customer ID first (Business id) to load the workspace.",
          hint: "Use /workspace/search or /workspace/resolve then pass ?customerId=<id>.",
        });
      }
      return res.status(400).json({ error: "Customer workspace not found for this login" });
    }

    const ws: any = await ensureWorkspace(customerId);
    const business = pickBusinessView(await getBusinessById(customerId));

    const leaderEmail = await ensureOwnerIsLeaderSafe(customerId, ws, actor, business);

    const member = await getActorMember(customerId, actorEmail);
    const wh = ensureUserCreationWhitelisted(actor, member, ws);
    if (!wh.ok) return res.status((wh as any).status || 403).json({ error: (wh as any).error });

    const email = normEmail(req.body?.email);
    const name = normStr(req.body?.name);
    const role = normRole(req.body?.role) as MemberRole;
    const sbtRole = req.body?.sbtRole ? normStr(req.body.sbtRole).toUpperCase() : null;
    const sbtAssignedBookerId = normStr(req.body?.sbtAssignedBookerId) || null;

    if (!email) return res.status(400).json({ error: "email is required" });
    if (!role || !["WORKSPACE_LEADER", "APPROVER", "REQUESTER"].includes(role)) {
      return res.status(400).json({ error: "role must be WORKSPACE_LEADER | APPROVER | REQUESTER" });
    }

    // WORKSPACE_LEADER cannot change their own role
    const actorMemberRole = String(member?.role || "").toUpperCase();
    if (actorMemberRole === "WORKSPACE_LEADER" && !isStaffPrivileged(actor) && email === actorEmail) {
      return res.status(403).json({
        error: "You cannot modify your own role. Contact Plumtrips Admin.",
        code: "SELF_MODIFICATION_DENIED",
      });
    }

    // WORKSPACE_LEADER cannot create users with elevated roles
    if (!isStaffPrivileged(actor) && role === "WORKSPACE_LEADER") {
      return res.status(403).json({
        error: "Only Admin/HR can create Workspace Leader accounts.",
        code: "ELEVATED_ROLE_DENIED",
      });
    }
    if (await wouldLowerLeader(customerId, email, role)) return res.status(409).json(LEADER_ROLE_KEPT);

    if (!isStaffPrivileged(actor)) {
      const accessCheck = await validateEmailAccess(email, ws);
      if (!accessCheck.allowed) {
        return res.status(400).json({
          error: accessCheck.reason || "Email/domain not allowed for this workspace",
          code: "EMAIL_ACCESS_DENIED",
          email,
          domain: emailDomain(email),
        });
      }
    }

    // SBT role validation
    if (sbtRole && !["L1", "L2", "BOTH"].includes(sbtRole)) {
      return res.status(400).json({ error: "sbtRole must be L1, L2, or BOTH" });
    }

    if (sbtRole && (sbtRole === "L1" || sbtRole === "BOTH") && sbtAssignedBookerId) {
      const booker = await User.findOne({
        _id: sbtAssignedBookerId,
        customerId,
      }).lean().exec();
      if (!booker) {
        return res.status(400).json({ error: "Assigned booker not found in this workspace" });
      }
      const bookerSbtRole = String((booker as any).sbtRole || "").toUpperCase();
      const bookerRoles = Array.isArray((booker as any).roles) ? (booker as any).roles.map((r: any) => String(r).toUpperCase()) : [];
      const isValidBooker = ["L2", "BOTH"].includes(bookerSbtRole) || bookerRoles.includes("WORKSPACE_LEADER");
      if (!isValidBooker) {
        return res.status(400).json({ error: "Assigned booker must have SBT role L2, BOTH, or be a Workspace Leader" });
      }
    }

    const requestedApproverEmail = normEmail(req.body?.approverEmail || "");
    let managerUser: any = null;

    if (role === "REQUESTER") {
      if (requestedApproverEmail) {
        const approverMember = await CustomerMember.findOne({
          customerId,
          email: requestedApproverEmail,
          isActive: true,
          role: { $in: ["APPROVER", "WORKSPACE_LEADER"] },
        })
          .lean()
          .exec();

        if (!approverMember) {
          return res.status(400).json({
            error: "Invalid approverEmail (must be an Approver or Workspace Leader in this workspace)",
          });
        }

        managerUser = await User.findOne({
          $or: [
            { email: requestedApproverEmail },
            { officialEmail: requestedApproverEmail },
            { personalEmail: requestedApproverEmail },
          ],
        }).exec();
      }

      if (!managerUser) {
        const defaults = normalizeEmailList((ws as any).defaultApproverEmails);

        if (isStaffPrivileged(actor) && defaults.length === 0) {
          return res.status(400).json({
            error: "Approver not configured",
            hint:
              "As staff, set workspace defaultApproverEmails first (POST /api/customer/users/workspace/config with defaultApproverEmails) OR pass approverEmail in this request.",
          });
        }

        const pick = defaults && defaults[0] ? normEmail(defaults[0]) : leaderEmail;
        if (!pick) {
          return res.status(400).json({
            error: "Approver not configured",
            hint: "Set workspace defaultApproverEmails first OR pass approverEmail.",
          });
        }

        managerUser = await User.findOne({
          $or: [{ email: pick }, { officialEmail: pick }, { personalEmail: pick }],
        }).exec();
      }
    }

    const passwordPlain = req.body?.password ? String(req.body.password) : null;
    const ensured = await ensureAuthUserForCustomer({
      email,
      name,
      customerId,
      workspaceId: ws._id,
      memberRole: role,
      passwordPlain,
      managerUser,
      mayResetMultiCompanyPassword: await isHouseSuperAdmin(req),
    });

    // Checked BEFORE the CustomerMember upsert: a refused add must leave no
    // member row behind — login's customer resolution reads CustomerMember by
    // email, so an orphan row here could later pull the other company's user
    // into this workspace.
    if ((ensured as any).conflict) {
      return res.status(409).json({
        error: "A user with this email already exists in a different workspace.",
        code: "CROSS_WORKSPACE_EMAIL_CONFLICT",
      });
    }
    // An existing person of several companies: their one password is not
    // set from here (services/signInCompanies.ts), also checked before the upsert.
    if ((ensured as any).multiCompany) return res.status(409).json(MULTI_COMPANY_SELF_SERVICE_ONLY);

    const now = new Date();
    const postExisted = !!(await CustomerMember.exists({ customerId, email }));
    const postSetOnInsert: any = { customerId, email, invitedAt: now, createdBy: actorEmail };

    let up: any;
    try {
      up = await CustomerMember.findOneAndUpdate(
        { customerId, email },
        {
          $set: { name: name || undefined, role, isActive: true, lastInviteAt: now },
          $setOnInsert: postSetOnInsert,
        },
        { upsert: true, new: true },
      ).exec();
    } catch (err: any) {
      if (err?.code === 11000) {
        up = await CustomerMember.findOneAndUpdate(
          { customerId, email },
          {
            $set: { name: name || undefined, role, isActive: true, lastInviteAt: now },
            $setOnInsert: postSetOnInsert,
          },
          { upsert: true, new: true },
        ).exec();
      } else {
        throw err;
      }
    }

    // One id per person, drawn only if this member has none (utils/travelerId.ts).
    await giveMemberTravellerId({ customerId, email }, postExisted);

    const { user, created, tempPassword } = ensured;
    // A traveller added earlier without sign-in access: link their profile.
    if (created && user) {
      await linkLoginToUnlinkedProfileSafe({ workspaceId: ws._id, customerId, email, userId: user._id, where: "customerUsers:create" });
    }

    // Apply SBT fields if provided
    if (sbtRole && user) {
      user.sbtRole = sbtRole;
      user.sbtEnabled = true;
      if (sbtAssignedBookerId) user.sbtAssignedBookerId = sbtAssignedBookerId;
      await user.save();
    }
    // Again after the member row + SBT fields (the helper ran before both).
    if (user) await syncMembershipFromUser(user._id, { source: "customerUsers:create", invitedBy: actor.sub || actor.id });

    const setAsDefaultApprover = normBool(req.body?.setAsDefaultApprover);
    if (role === "APPROVER" && setAsDefaultApprover) {
      await appendDefaultApprover(ws, email);
    }

    await ensureDefaultApproverFallback(ws, leaderEmail, actor);

    const sendInvite = pickSendInviteFlag(req.body, true);
    const inviteStatus = sendInvite
      ? await trySendInviteEmailSafe({ to: email, customerId, inviterEmail: actorEmail, inviterUserId: actor?.sub || actor?.id, inviteeName: name, role })
      : { inviteEmailSent: false, inviteEmailSkipped: true as const, inviteEmailError: "sendInvite=false" };

    res.json({
      ok: true,
      customerId,
      member: up,
      authUser: {
        id: String(user?._id || ""),
        email: user?.email,
        roles: user?.roles || [],
        customerId: user?.customerId,
        managerId: user?.managerId ? String(user.managerId) : null,
        managerName: user?.managerName || null,
        reportingL1: user?.reportingL1 || null,
      },
      createdAuthUser: created,
      tempPassword: passwordPlain ? null : tempPassword,
      ...inviteStatus,
    });
  } catch (err: any) {
    console.error("[customerUsers:create] error", err);
    res.status(500).json({ error: "Failed to create customer user", detail: err?.message });
  }
});

/**
 * PATCH /api/customer/users/:id/form-tier  (set per-member form tier)
 * Only WORKSPACE_LEADER or staff admin.
 */
router.patch("/:id/form-tier", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");

    const customerId = await resolveCustomerId(req);
    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({ error: "Please set Customer ID first (Business id) to load the workspace." });
      }
      return res.status(400).json({ error: "Customer workspace not found for this login" });
    }

    const member = await getActorMember(customerId, actorEmail);
    const actorRole = String(member?.role || "").toUpperCase();
    if (actorRole !== "WORKSPACE_LEADER" && !isStaffPrivileged(actor)) {
      return res.status(403).json({ error: "Only WORKSPACE_LEADER or Admin can change form tier." });
    }

    const { formTier } = req.body;
    if (!["standard", "relaxed"].includes(formTier)) {
      return res.status(400).json({ error: "formTier must be 'standard' or 'relaxed'" });
    }

    const id = normStr(req.params?.id);
    if (!id) return res.status(400).json({ error: "id is required" });

    const updated = await CustomerMember.findOneAndUpdate(
      { _id: id, customerId },
      { $set: { formTier } },
      { new: true }
    ).lean().exec();

    if (!updated) return res.status(404).json({ error: "Member not found" });
    res.json({ ok: true, member: updated });
  } catch (err: any) {
    console.error("[customerUsers:form-tier] error", err);
    res.status(500).json({ error: "Failed to update form tier", detail: err?.message });
  }
});

/**
 * PATCH /api/customer/users/:id  (activate/deactivate)
 */
router.patch("/:id", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");

    const customerId = await resolveCustomerId(req);
    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({ error: "Please set Customer ID first (Business id) to load the workspace." });
      }
      return res.status(400).json({ error: "Customer workspace not found for this login" });
    }

    const ws: any = await ensureWorkspace(customerId);
    const business = pickBusinessView(await getBusinessById(customerId));

    await ensureOwnerIsLeaderSafe(customerId, ws, actor, business);

    const member = await getActorMember(customerId, actorEmail);
    const wh = ensureUserCreationWhitelisted(actor, member, ws);
    if (!wh.ok) return res.status((wh as any).status || 403).json({ error: (wh as any).error });

    const id = normStr(req.params?.id);
    const active = req.body?.active === undefined ? undefined : !!req.body.active;

    if (!id) return res.status(400).json({ error: "id is required" });
    if (active === undefined) return res.status(400).json({ error: "active is required" });

    // WORKSPACE_LEADER cannot deactivate/modify themselves
    const actorRole = String(member?.role || "").toUpperCase();
    if (actorRole === "WORKSPACE_LEADER" && !isStaffPrivileged(actor)) {
      const target: any = await CustomerMember.findOne({ _id: id, customerId }).lean().exec();
      if (target && normEmail(target.email) === actorEmail) {
        return res.status(403).json({
          error: "You cannot modify your own account. Contact Plumtrips Admin.",
          code: "SELF_MODIFICATION_DENIED",
        });
      }
    }

    const updated = await CustomerMember.findOneAndUpdate({ _id: id, customerId }, { $set: { isActive: active } }, { new: true })
      .lean()
      .exec();

    if (!updated) return res.status(404).json({ error: "Member not found" });
    res.json({ ok: true, member: updated });
  } catch (err: any) {
    console.error("[customerUsers:patch] error", err);
    res.status(500).json({ error: "Failed to update user", detail: err?.message });
  }
});

/**
 * PATCH /api/customer/users/:id/name            :id = the CustomerMember row
 * PATCH /api/customer/users/user/:userId/name   by login (the client-portal Team tab)
 * Body { firstName, lastName }. Renames that person's login (User first /
 * last / name + their roster rows, audited — services/personNames.ts
 * renameUser). Allowed: Plumtrips staff for any company; that company's
 * active Workspace Leader for its own people (never a Plumtrips staff login).
 */
/**
 * Who may change a company member's login (name, mobile): Plumtrips staff for
 * any company; that company's active Workspace Leader for its own people
 * (never a Plumtrips staff login). Responds and returns null when refused.
 */
async function companyLoginFor(
  req: any,
  res: any,
  findMember: (customerId: string) => Promise<any>,
  what: string,
): Promise<{ actor: any; staff: boolean; customerId: string; m: any; target: any } | null> {
  const actor = req.user || {};
  const actorEmail = normEmail(actor.email || "");
  const staff = isStaffPrivileged(actor);

  const customerId = await resolveCustomerId(req);
  if (!customerId) {
    res.status(400).json({
      error: staff ? "Please set Customer ID first (Business id) to load the workspace." : "Customer workspace not found for this login",
    });
    return null;
  }
  if (!staff) {
    const me: any = await getActorMember(customerId, actorEmail);
    if (!me || me.isActive === false || String(me.role || "").toUpperCase() !== "WORKSPACE_LEADER") {
      res.status(403).json({ error: `Only your Workspace Leader or Plumtrips can change other people's ${what}` });
      return null;
    }
  }
  const m: any = await findMember(customerId);
  if (!m) {
    res.status(404).json({ error: "Member not found" });
    return null;
  }
  const email = normEmail(m.email);
  const ws: any = await CustomerWorkspace.findOne({ customerId }).select("_id").lean();
  const target: any = await User.findOne({ $or: [{ email }, { officialEmail: email }] })
    .select("_id email customerId workspaceId roles accountType mobile")
    .lean();
  if (!target) {
    res.status(409).json({ error: "This person has no login yet", code: "NO_LOGIN" });
    return null;
  }
  const belongs =
    String(target.customerId || "") === String(customerId) ||
    (!!ws && String(target.workspaceId || "") === String(ws._id)) ||
    (!!ws && !!(await WorkspaceMembership.exists({ userId: target._id, workspaceId: ws._id, status: "ACTIVE" })));
  if (!belongs) {
    res.status(403).json({ error: "This login belongs to another company" });
    return null;
  }
  if (!staff && isStaffPrivileged(target)) {
    res.status(403).json({ error: `Plumtrips staff ${what} can't be changed here` });
    return null;
  }
  return { actor, staff, customerId, m, target };
}

/**
 * PATCH /api/customer/users/user/:userId/mobile   { mobile } ("" clears it)
 * The login's optional mobile (User.mobile, utils/phone.ts canonical). Stored
 * UNVERIFIED: nothing is ever sent to it until it is verified; a changed
 * number is unverified again. Same people as a rename.
 */
async function setCompanyMemberMobile(req: any, res: any, findMember: (customerId: string) => Promise<any>) {
  try {
    const raw = normStr(req.body?.mobile);
    const mobile = raw ? toCanonical(raw) : "";
    if (mobile === null) return res.status(400).json({ error: "Enter a mobile number with its country code, or 10 digits for India", code: "INVALID_MOBILE" });
    const who = await companyLoginFor(req, res, findMember, "mobile numbers");
    if (!who) return;
    const { target, actor, staff } = who;
    if (String(target.mobile || "") === mobile) return res.json({ ok: true, userId: String(target._id), mobile, verified: false, changed: false });
    await User.updateOne(
      { _id: target._id },
      mobile
        ? { $set: { mobile, mobileVerifiedAt: null, mobileSetAt: new Date(), mobileSetBy: `${staff ? "staff" : "workspace_leader"}:${normEmail(actor.email || "")}` } }
        : { $unset: { mobile: 1, mobileVerifiedAt: 1 }, $set: { mobileSetAt: new Date(), mobileSetBy: `${staff ? "staff" : "workspace_leader"}:${normEmail(actor.email || "")}` } },
    );
    res.json({ ok: true, userId: String(target._id), mobile, verified: false, changed: true });
  } catch (err: any) {
    console.error("[customerUsers:mobile] error", err);
    res.status(500).json({ error: "Failed to update the mobile number" });
  }
}

async function renameCompanyMember(req: any, res: any, findMember: (customerId: string) => Promise<any>) {
  try {
    const who = await companyLoginFor(req, res, findMember, "names");
    if (!who) return;
    const { actor, staff, customerId, m, target } = who;

    const out = await renameUser({
      userId: target._id,
      input: { firstName: req.body?.firstName, lastName: req.body?.lastName },
      actor,
      via: staff ? "staff" : "workspace_leader",
      customerId,
    });
    if (!out.ok) return res.status(out.status || 400).json({ error: out.error });
    res.json({ ok: true, user: out.user, member: { _id: String(m._id), name: out.user?.name } });
  } catch (err: any) {
    console.error("[customerUsers:rename] error", err);
    res.status(500).json({ error: "Failed to update the name" });
  }
}

router.patch("/:id/name", requireAuth, (req: any, res) =>
  renameCompanyMember(req, res, async (customerId) => {
    const id = normStr(req.params?.id);
    if (!mongoose.isValidObjectId(id)) return null;
    return CustomerMember.findOne({ _id: id, customerId }).lean().exec();
  }),
);

/** The roster row of login :userId in this company (Team page routes). */
const memberByUserId = (req: any) => async (customerId: string) => {
  const userId = normStr(req.params?.userId);
  if (!mongoose.isValidObjectId(userId)) return null;
  const u: any = await User.findById(userId).select("email officialEmail").lean();
  if (!u) return null;
  const emails = [normEmail(u.email), normEmail(u.officialEmail || "")].filter(Boolean);
  return CustomerMember.findOne({ customerId, email: { $in: emails } }).lean().exec();
};

router.patch("/user/:userId/name", requireAuth, (req: any, res) => renameCompanyMember(req, res, memberByUserId(req)));

router.patch("/user/:userId/mobile", requireAuth, (req: any, res) => setCompanyMemberMobile(req, res, memberByUserId(req)));

/**
 * PATCH /api/customer/users/:id/leader   { leader: boolean }   :id = the CustomerMember row
 * true  — make this member a Workspace Leader: Plumtrips HR / Admin /
 *         SuperAdmin for any company, or that company's active Workspace Leader.
 * false — stop them being one: Plumtrips only, and never the last leader.
 * No email. Audited (services/workspaceLeaderRole.ts).
 */
router.patch("/:id/leader", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const leader = req.body?.leader;
    if (typeof leader !== "boolean") return res.status(400).json({ error: "leader must be true or false" });

    const customerId = await resolveCustomerId(req);
    if (!customerId) return res.status(400).json({ error: "Customer workspace not found" });

    const staff = isStaffAdmin(req);
    if (!staff) {
      // Read from the roster, never the token: a leader removed a minute ago is refused.
      const allowed = leader && !isStaffPrivileged(actor) && isActiveLeaderRow(await getActorMember(customerId, actor.email));
      if (!allowed) {
        return res.status(403).json({
          error: leader
            ? "Only your Workspace Leader or Plumtrips can make someone a Workspace Leader"
            : "Only Plumtrips can remove a Workspace Leader",
          code: "NOT_ALLOWED",
        });
      }
    }

    const out = await setWorkspaceLeader({
      customerId,
      memberId: normStr(req.params?.id),
      leader,
      via: staff ? "staff" : "workspace_leader",
      actor: { id: String(actor.sub || actor._id || actor.id || ""), email: actor.email },
    });
    res.json({ ok: true, ...out });
  } catch (err: any) {
    if (err instanceof LeaderRoleError) return res.status(err.status).json({ error: err.message, code: err.code });
    console.error("[customerUsers:leader] error", err);
    res.status(500).json({ error: "Failed to change the Workspace Leader" });
  }
});

/**
 * POST /api/customer/users/:id/reinvite
 */
router.post("/:id/reinvite", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    const actorEmail = normEmail(actor.email || "");

    const customerId = await resolveCustomerId(req);
    if (!customerId) {
      if (isStaffPrivileged(actor)) {
        return res.status(400).json({ error: "Please set Customer ID first (Business id) to load the workspace." });
      }
      return res.status(400).json({ error: "Customer workspace not found for this login" });
    }

    const ws: any = await ensureWorkspace(customerId);
    const business = pickBusinessView(await getBusinessById(customerId));

    await ensureOwnerIsLeaderSafe(customerId, ws, actor, business);

    const member = await getActorMember(customerId, actorEmail);
    const wh = ensureUserCreationWhitelisted(actor, member, ws);
    if (!wh.ok) return res.status((wh as any).status || 403).json({ error: (wh as any).error });

    const id = normStr(req.params?.id);
    if (!id) return res.status(400).json({ error: "id is required" });

    const m: any = await CustomerMember.findOne({ _id: id, customerId }).lean().exec();
    if (!m) return res.status(404).json({ error: "Member not found" });

    const inviteStatus = await trySendInviteEmailSafe({
      to: normEmail(m.email),
      customerId,
      inviterEmail: actorEmail,
      inviterUserId: actor?.sub || actor?.id,
      inviteeName: m.name,
      role: m.role,
    });

    await CustomerMember.updateOne({ _id: id }, { $set: { lastInviteAt: new Date() } }).exec();

    res.json({ ok: true, ...inviteStatus });
  } catch (err: any) {
    console.error("[customerUsers:reinvite] error", err);
    res.status(500).json({ error: "Failed to reinvite", detail: err?.message });
  }
});

/**
 * PATCH /api/customer/users/workspace/travel-mode
 * Staff-only: set company-level travel mode and bulk-update User.sbtEnabled
 */
router.patch("/workspace/travel-mode", requireAuth, async (req: any, res) => {
  try {
    const actor = req.user || {};
    if (!isStaffPrivileged(actor)) {
      return res.status(403).json({ error: "Access restricted" });
    }

    const travelMode = normStr(req.body?.travelMode);
    const validModes = ["SBT", "FLIGHTS_ONLY", "HOTELS_ONLY", "BOTH", "APPROVAL_FLOW"];
    if (!validModes.includes(travelMode)) {
      return res.status(400).json({ error: `travelMode must be one of: ${validModes.join(", ")}` });
    }

    const customerId = normStr(req.body?.customerId) || (await resolveCustomerId(req));
    if (!customerId) {
      return res.status(400).json({ error: "customerId is required" });
    }

    const ws: any = await ensureWorkspace(customerId);
    ws.travelMode = travelMode;
    await ws.save();

    // Bulk-update users based on travel mode
    const members = await CustomerMember.find({ customerId }).lean().exec();
    const memberEmails = members
      .filter((m: any) => !!m.email)
      .map((m: any) => normEmail(m.email));

    let updatedCount = 0;
    if (memberEmails.length) {
      if (travelMode === "APPROVAL_FLOW") {
        // Disable SBT for all users when switching to approval flow
        const result = await User.updateMany(
          { email: { $in: memberEmails } },
          { $set: { sbtEnabled: false } }
        );
        updatedCount = result.modifiedCount ?? 0;
      } else {
        // For SBT modes: enable SBT and set sbtBookingType based on mode
        const sbtBookingTypeMap: Record<string, string> = {
          FLIGHTS_ONLY: "flight",
          HOTELS_ONLY: "hotel",
          BOTH: "both",
          SBT: "both",
        };
        const bookingType = sbtBookingTypeMap[travelMode] || "both";

        // Enable SBT for all users
        const result = await User.updateMany(
          { email: { $in: memberEmails } },
          { $set: { sbtEnabled: true, sbtBookingType: bookingType } }
        );
        updatedCount = result.modifiedCount ?? 0;
      }
    }

    res.json({ ok: true, travelMode, updatedCount });
  } catch (err: any) {
    console.error("[customerUsers:travel-mode] error", err);
    res.status(500).json({ error: "Failed to update travel mode", detail: err?.message });
  }
});

/* =========================================================
 * GET /workspace/available-bookers — L2/BOTH/WL users for "Reporting To" dropdown
 * ======================================================= */
router.get("/workspace/available-bookers", requireAuth, async (req: any, res: any) => {
  try {
    const actor = req.user || {};
    const actorRoles = (Array.isArray(actor.roles) ? actor.roles : [actor.role])
      .map((r: any) => String(r || "").trim().toUpperCase().replace(/[\s\-_]/g, ""));
    const isAdmin = isPlatformStaff(req) && actorRoles.some((r: string) => ["ADMIN", "SUPERADMIN", "HR"].includes(r));
    const scope = await leaderScope(req, actorRoles);
    if (!scope) return res.status(401).json(MEMBERSHIP_REVOKED_BODY);
    const isLeader = scope.isLeader;

    if (!isAdmin && !isLeader) {
      return res.status(403).json({ error: "Access denied" });
    }

    let customerId = "";
    if (isLeader && !isAdmin) {
      customerId = scope.customerId;
      if (!customerId) return res.status(403).json({ error: "No workspace linked to your account" });
    } else {
      customerId = String(req.query.customerId || "").trim();
      if (!customerId) return res.status(400).json({ error: "customerId query param is required for admin" });
    }

    const users = await User.find({
      customerId,
      $or: [
        { sbtRole: { $in: ["L2", "BOTH"] } },
        { roles: "WORKSPACE_LEADER" },
      ],
      ...activeUserFilter(),
    })
      .select("name email sbtRole roles")
      .lean();

    // Company switcher Phase 3c: people who joined this company as a second
    // company qualify on that membership's sbtRole / roles.
    const seen = new Set(users.map((u: any) => String(u._id)));
    for (const { user: u, membership: m } of await secondCompanyMembers(
      await workspaceIdOf({ customerId, workspaceId: isLeader && !isAdmin ? scope.workspaceId : null }),
    )) {
      if (seen.has(String(u._id))) continue;
      const sbtRole = m.flags?.sbtRole ?? null;
      const leader = (m.roles || []).includes("WORKSPACE_LEADER");
      if (sbtRole === "L2" || sbtRole === "BOTH" || leader) (users as any[]).push({ _id: u._id, name: u.name, email: u.email, sbtRole, roles: m.roles || [] });
    }

    const bookers = users.map((u: any) => {
      const uRoles = (Array.isArray(u.roles) ? u.roles : []).map((r: any) => String(r || "").toUpperCase().replace(/[\s\-_]/g, ""));
      return {
        _id: String(u._id),
        name: u.name || "",
        email: u.email || "",
        sbtRole: u.sbtRole || null,
        isWorkspaceLeader: uRoles.includes("WORKSPACELEADER"),
      };
    });

    res.json({ ok: true, bookers });
  } catch (err: any) {
    console.error("[customerUsers:workspace/available-bookers] error", err);
    res.status(500).json({ error: "Failed to load available bookers", detail: err?.message });
  }
});

/* =========================================================
 * GET /workspace/permissions — list users with permission fields
 * ======================================================= */
router.get("/workspace/permissions", requireAuth, async (req: any, res: any) => {
  try {
    const actor = req.user || {};
    const actorRoles = (Array.isArray(actor.roles) ? actor.roles : [actor.role])
      .map((r: any) => String(r || "").trim().toUpperCase().replace(/[\s\-_]/g, ""));
    const isAdmin = isPlatformStaff(req) && actorRoles.some((r: string) => ["ADMIN", "SUPERADMIN", "HR"].includes(r));
    const scope = await leaderScope(req, actorRoles);
    if (!scope) return res.status(401).json(MEMBERSHIP_REVOKED_BODY);
    const isLeader = scope.isLeader;

    if (!isAdmin && !isLeader) {
      return res.status(403).json({ error: "Access denied" });
    }

    let customerId = "";

    if (isLeader && !isAdmin) {
      customerId = scope.customerId;
      if (!customerId) return res.status(403).json({ error: "No workspace linked to your account" });
    } else {
      customerId = String(req.query.customerId || "").trim();
      if (!customerId) return res.status(400).json({ error: "customerId query param is required for admin" });
    }

    const ws: any = await CustomerWorkspace.findOne({ customerId }).select("travelMode allowedDomains config.travelFlow").lean();

    const users = await User.find({ customerId })
      .select("name email roles role status sbtEnabled sbtRole sbtAssignedBookerId canRaiseRequest canViewBilling canManageUsers")
      .lean();

    const memberRoleMap = await getCustomerMemberRoleMap(customerId);

    const rows = users.map((u: any) => {
      return {
        _id: u._id,
        name: u.name || "",
        email: u.email || "",
        role: resolveMemberRole(memberRoleMap, u.email, u.roles, u.role),
        isActive: (u.status || "ACTIVE").toUpperCase() === "ACTIVE",
        sbtEnabled: u.sbtEnabled ?? false,
        sbtRole: u.sbtRole || null,
        sbtAssignedBookerId: u.sbtAssignedBookerId || null,
        canRaiseRequest: u.canRaiseRequest ?? true,
        canViewBilling: u.canViewBilling ?? false,
        canManageUsers: u.canManageUsers ?? false,
        isWorkspaceLeader:
          memberRoleMap.get(u.email) === "WORKSPACE_LEADER" ||
          u.roles?.includes("WORKSPACE_LEADER") ||
          u.role === "WORKSPACE_LEADER",
      };
    });

    // Company switcher Phase 3c: people who joined this company as a second
    // company, with that membership's role and flags (their User document
    // describes another company).
    const listed = new Set(rows.map((r: any) => String(r._id)));
    for (const { user: u, membership: m } of await secondCompanyMembers(
      ws?._id ? String(ws._id) : await workspaceIdOf({ customerId, workspaceId: null }),
    )) {
      if (listed.has(String(u._id))) continue;
      const f = m.flags || {};
      rows.push({
        _id: u._id,
        name: u.name || "",
        email: u.email || "",
        role: resolveMemberRole(memberRoleMap, u.email, m.roles, m.memberRole),
        isActive: true,
        sbtEnabled: f.sbtEnabled ?? false,
        sbtRole: f.sbtRole || null,
        sbtAssignedBookerId: f.sbtAssignedBookerId || null,
        canRaiseRequest: f.canRaiseRequest ?? true,
        canViewBilling: f.canViewBilling ?? false,
        canManageUsers: f.canManageUsers ?? false,
        isWorkspaceLeader: memberRoleMap.get(u.email) === "WORKSPACE_LEADER" || (m.roles || []).includes("WORKSPACE_LEADER"),
      });
    }

    res.json({
      workspace: {
        customerId,
        travelMode: ws?.config?.travelFlow || ws?.travelMode || "APPROVAL_FLOW",
        allowedDomains: ws?.allowedDomains || [],
        totalUsers: rows.length,
      },
      rows,
    });
  } catch (err: any) {
    console.error("[customerUsers:workspace/permissions GET] error", err);
    res.status(500).json({ error: "Failed to load permissions", detail: err?.message });
  }
});

/**
 * Company switcher Phase 3c — PATCH /workspace/permissions/:userId for a
 * target who joined the leader's company as a second company. The same rules
 * as the User-document path below, applied to that membership's flags: the
 * company's travel mode, the booker's company, sbtEnabled ⇄ canRaiseRequest.
 */
async function patchSecondCompanyPermission(
  req: any,
  res: any,
  x: { actor: any; permission: string; value: any; targetMembership: any; customerId: string },
) {
  const { permission, value, targetMembership: tm } = x;
  const ws: any = await CustomerWorkspace.findById(tm.workspaceId).select("travelMode").lean();
  if (permission === "sbtEnabled" && value === true && ws?.travelMode === "APPROVAL_FLOW") {
    return res.status(409).json({
      error: "Cannot enable SBT. Company uses approval flow.",
      code: "APPROVAL_FLOW_CONFLICT",
    });
  }

  const $set: any = {};
  if (permission === "sbtAssignedBookerId") {
    if (value) {
      if (String(value) === String(req.params.userId)) {
        return res.status(400).json({ error: "Cannot assign user as their own booker" });
      }
      const booker: any = await User.findOne({ _id: value }).select("sbtRole customerId roles").lean();
      if (!booker) return res.status(400).json({ error: "Assigned booker user not found" });
      // The booker's role and company in THIS company: their User document
      // when it is this company, else their membership of it.
      const bm = String(booker.customerId || "") === x.customerId ? null : await secondCompanyMembership(booker, tm.workspaceId);
      if (String(booker.customerId || "") !== x.customerId && !bm) {
        return res.status(400).json({ error: "Assigned booker must belong to the same company" });
      }
      const bRole = bm ? bm.flags?.sbtRole : booker.sbtRole;
      const bRoles = (bm ? bm.roles : booker.roles) || [];
      const bIsWL = bRoles.map((r: any) => String(r || "").toUpperCase().replace(/[\s\-_]/g, "")).includes("WORKSPACELEADER");
      if (bRole !== "L2" && bRole !== "BOTH" && !bIsWL) {
        return res.status(400).json({ error: "Assigned booker must have SBT role L2 or BOTH, or be a Workspace Leader" });
      }
      $set["flags.sbtAssignedBookerId"] = value;
    } else {
      $set["flags.sbtAssignedBookerId"] = null;
    }
  } else if (permission === "sbtRole") {
    $set["flags.sbtRole"] = value;
    if (value === "L2" || value === null) $set["flags.sbtAssignedBookerId"] = null;
  } else {
    $set[`flags.${permission}`] = value;
    if (permission === "sbtEnabled" && value === true) $set["flags.canRaiseRequest"] = false;
    if (permission === "sbtEnabled" && value === false) $set["flags.canRaiseRequest"] = true;
  }

  const updated: any = await WorkspaceMembership.findByIdAndUpdate(tm._id, { $set }, { new: true }).select("flags").lean();
  clearMembershipCache(String(tm._id));

  console.info("Permission changed", {
    changedBy: String(x.actor.sub || x.actor.id || x.actor._id || x.actor.email || ""),
    targetUserId: req.params.userId,
    membershipId: String(tm._id),
    permission,
    value,
  });

  const f = updated?.flags || {};
  return res.json({
    sbtEnabled: f.sbtEnabled ?? false,
    sbtRole: f.sbtRole || null,
    sbtAssignedBookerId: f.sbtAssignedBookerId || null,
    canRaiseRequest: f.canRaiseRequest ?? true,
    canViewBilling: f.canViewBilling ?? false,
    canManageUsers: f.canManageUsers ?? false,
  });
}

/* =========================================================
 * PATCH /workspace/permissions/:userId — toggle a single permission
 * ======================================================= */
router.patch("/workspace/permissions/:userId", requireAuth, async (req: any, res: any) => {
  try {
    const actor = req.user || {};

    // L1 users are always blocked from workspace management
    if (isL1Actor(actor)) {
      return res.status(403).json({ error: "L1 users cannot manage workspace permissions" });
    }

    const actorRoles = (Array.isArray(actor.roles) ? actor.roles : [actor.role])
      .map((r: any) => String(r || "").trim().toUpperCase().replace(/[\s\-_]/g, ""));
    const isAdmin = isPlatformStaff(req) && actorRoles.some((r: string) => ["ADMIN", "SUPERADMIN", "HR"].includes(r));
    const scope = await leaderScope(req, actorRoles);
    if (!scope) return res.status(401).json(MEMBERSHIP_REVOKED_BODY);
    const isLeader = scope.isLeader;

    if (!isAdmin && !isLeader) {
      return res.status(403).json({ error: "Access denied" });
    }

    const { permission, value } = req.body || {};
    const validPerms = ["sbtEnabled", "canRaiseRequest", "canViewBilling", "canManageUsers", "sbtRole", "sbtAssignedBookerId"];
    if (!validPerms.includes(permission)) {
      return res.status(400).json({ error: "Invalid permission" });
    }

    // Validate value types
    if (["sbtEnabled", "canRaiseRequest", "canViewBilling", "canManageUsers"].includes(permission)) {
      if (typeof value !== "boolean") {
        return res.status(400).json({ error: "Invalid value — must be boolean" });
      }
    }
    if (permission === "sbtRole") {
      if (value !== null && value !== "L1" && value !== "L2" && value !== "BOTH") {
        return res.status(400).json({ error: "Invalid sbtRole — must be L1, L2, BOTH, or null" });
      }
    }
    if (permission === "sbtAssignedBookerId") {
      if (value !== null && typeof value !== "string") {
        return res.status(400).json({ error: "Invalid sbtAssignedBookerId" });
      }
    }

    const targetUser: any = await User.findOne({ _id: req.params.userId })
      .select("customerId email roles")
      .lean();
    if (!targetUser) return res.status(404).json({ error: "User not found" });

    // Company switcher Phase 3c: a target who joined the leader's company as a
    // SECOND company is managed there — on that membership, never on their
    // User document (which holds another company's settings).
    let targetMembership: any = null;

    // WORKSPACE_LEADER scoped checks
    if (isLeader && !isAdmin) {
      const actorCustomerId = scope.customerId;
      const targetCustomerId = String(targetUser.customerId || "");
      if (actorCustomerId && actorCustomerId !== targetCustomerId) {
        targetMembership = await secondCompanyMembership(targetUser, await workspaceIdOf(scope));
      }
      if (!actorCustomerId || (actorCustomerId !== targetCustomerId && !targetMembership)) {
        return res.status(403).json({ error: "You can only manage users in your own company" });
      }

      // Prevent self-modification of ANY permission
      const actorId = String(actor.sub || actor.id || actor._id || "");
      if (actorId === String(req.params.userId)) {
        return res.status(403).json({
          error: "You cannot modify your own permissions. Contact Plumtrips Admin.",
          code: "SELF_MODIFICATION_DENIED",
        });
      }

      // WORKSPACE_LEADER cannot grant admin/HR roles (not applicable here but guard anyway)
      const targetRoles = (Array.isArray(targetUser.roles) ? targetUser.roles : [])
        .map((r: string) => String(r).toUpperCase().replace(/[\s\-_]/g, ""));
      if (targetRoles.some((r: string) => ["ADMIN", "SUPERADMIN", "HR"].includes(r))) {
        return res.status(403).json({ error: "Cannot modify permissions for admin/HR users" });
      }
    }

    if (targetMembership) {
      return patchSecondCompanyPermission(req, res, { actor, permission, value, targetMembership, customerId: scope.customerId });
    }

    // If enabling SBT, check travelMode conflict
    if (permission === "sbtEnabled" && value === true) {
      const cid = String(targetUser.customerId || "");
      if (cid) {
        const ws: any = await CustomerWorkspace.findOne({ customerId: cid }).select("travelMode").lean();
        if (ws?.travelMode === "APPROVAL_FLOW") {
          return res.status(409).json({
            error: "Cannot enable SBT. Company uses approval flow.",
            code: "APPROVAL_FLOW_CONFLICT",
          });
        }
      }
    }

    // Build update
    const $set: any = {};

    if (permission === "sbtAssignedBookerId") {
      if (value) {
        // Validate: target booker must have sbtRole L2/BOTH or be WORKSPACE_LEADER, same customerId, not self
        const booker: any = await User.findOne({ _id: value }).select("sbtRole customerId roles").lean();
        if (!booker) return res.status(400).json({ error: "Assigned booker user not found" });
        const bookerRoles = (Array.isArray(booker.roles) ? booker.roles : []).map((r: any) => String(r || "").toUpperCase().replace(/[\s\-_]/g, ""));
        const bookerIsWL = bookerRoles.includes("WORKSPACELEADER");
        if (booker.sbtRole !== "L2" && booker.sbtRole !== "BOTH" && !bookerIsWL) {
          return res.status(400).json({ error: "Assigned booker must have SBT role L2 or BOTH, or be a Workspace Leader" });
        }
        if (String(booker.customerId) !== String(targetUser.customerId)) {
          return res.status(400).json({ error: "Assigned booker must belong to the same company" });
        }
        if (String(value) === String(req.params.userId)) {
          return res.status(400).json({ error: "Cannot assign user as their own booker" });
        }
        $set.sbtAssignedBookerId = value;
      } else {
        $set.sbtAssignedBookerId = null;
      }
    } else if (permission === "sbtRole") {
      $set.sbtRole = value;
      // Clear assigned booker if role is set to L2 or null (no longer a requestor)
      if (value === "L2" || value === null) {
        $set.sbtAssignedBookerId = null;
      }
    } else {
      $set[permission] = value;
      // sbtEnabled ON → canRaiseRequest OFF (and vice versa)
      if (permission === "sbtEnabled" && value === true) {
        $set.canRaiseRequest = false;
      }
      if (permission === "sbtEnabled" && value === false) {
        $set.canRaiseRequest = true;
      }
    }

    const updated: any = await User.findByIdAndUpdate(req.params.userId, { $set }, { new: true })
      .select("sbtEnabled sbtRole sbtAssignedBookerId canRaiseRequest canViewBilling canManageUsers")
      .lean();
    await syncMembershipFromUser(req.params.userId, { source: "customerUsers:workspace/permissions" });

    console.info("Permission changed", {
      changedBy: String(actor.sub || actor.id || actor._id || actor.email || ""),
      targetUserId: req.params.userId,
      permission,
      value,
    });

    res.json({
      sbtEnabled: updated?.sbtEnabled ?? false,
      sbtRole: updated?.sbtRole || null,
      sbtAssignedBookerId: updated?.sbtAssignedBookerId || null,
      canRaiseRequest: updated?.canRaiseRequest ?? true,
      canViewBilling: updated?.canViewBilling ?? false,
      canManageUsers: updated?.canManageUsers ?? false,
    });
  } catch (err: any) {
    console.error("[customerUsers:workspace/permissions PATCH] error", err);
    res.status(500).json({ error: "Failed to update permission", detail: err?.message });
  }
});

/* =========================================================
 * POST /workspace/invite — add/invite a user to a workspace
 * Allowed: ADMIN / SUPERADMIN / HR  OR  WORKSPACE_LEADER for their own workspace
 * ======================================================= */
router.post("/workspace/invite", requireAuth, async (req: any, res: any) => {
  try {
    const { email, role, customerId } = req.body;

    if (!email || !customerId) {
      return res.status(400).json({ error: "Email and customerId are required" });
    }

    const callerRoles: string[] = (Array.isArray(req.user?.roles) ? req.user.roles : [req.user?.role])
      .map((r: any) => String(r || "").trim().toUpperCase().replace(/[\s\-_]/g, ""));

    const isAdmin = isPlatformStaff(req) && callerRoles.some((r) => ["ADMIN", "SUPERADMIN", "HR"].includes(r));
    // Company switcher Phase 3c: in a SECOND company, leadership and "own
    // workspace" are that membership's; own company reads the User as before.
    const sc = await sessionCompany(req);
    if (sc.kind === "revoked") return res.status(401).json(MEMBERSHIP_REVOKED_BODY);
    const isLeader = sc.kind === "second" ? isActiveWorkspaceLeader(sc.am) : callerRoles.some((r) => r === "WORKSPACELEADER");

    if (!isAdmin && !isLeader) {
      return res.status(403).json({ error: "Not authorized" });
    }

    // WORKSPACE_LEADER may only invite into their own workspace
    if (isLeader && !isAdmin) {
      const ownCustomerId = sc.kind === "second"
        ? sc.am.customerId
        : (await User.findById(req.user._id || req.user.id, "customerId").lean() as any)?.customerId;
      if (String(ownCustomerId) !== String(customerId)) {
        return res.status(403).json({ error: "Cannot manage other workspaces" });
      }
    }

    const memberRole: MemberRole = (String(role || "REQUESTER").toUpperCase() as MemberRole) === "APPROVER"
      ? "APPROVER"
      : "REQUESTER";

    if (await wouldLowerLeader(customerId, email, memberRole)) return res.status(409).json(LEADER_ROLE_KEPT);

    const wsForInvite: any = await ensureWorkspace(customerId);
    const { user: targetUser, conflict, created: targetCreated } = await ensureAuthUserForCustomer({
      email,
      customerId,
      workspaceId: wsForInvite._id,
      memberRole,
    });
    if (conflict || !targetUser) {
      return res.status(409).json({
        error: "This email already has a login in another workspace. Use a different email, or contact PlumTrips support.",
        code: "EMAIL_IN_OTHER_WORKSPACE",
      });
    }

    const inviteMember: any = await CustomerMember.findOneAndUpdate(
      { email: normEmail(email), customerId },
      { $set: { role: memberRole, customerId, email: normEmail(email), userId: String(targetUser._id), isActive: true } },
      { upsert: true, new: true },
    );
    // This route used to leave every member it created without an id. Now
    // only a CSTEP company's members stay blank here, as they always have.
    if (inviteMember && !inviteMember.travelerId) {
      await ensureMemberTravellerId(inviteMember._id, { keepBlankInCstep: true });
    }
    // Again after the member row (the helper ran before it).
    await syncMembershipFromUser(targetUser._id, { source: "customerUsers:workspace/invite", invitedBy: req.user?.sub || req.user?.id });
    // A traveller added earlier without sign-in access: link their profile.
    if (targetCreated) {
      await linkLoginToUnlinkedProfileSafe({ workspaceId: wsForInvite._id, customerId, email: normEmail(email), userId: targetUser._id, where: "customerUsers:workspace/invite" });
    }

    // An invited APPROVER joins defaultApproverEmails ONLY when the inviter
    // ticked "Also make them a default approver" (setAsDefaultApprover: true,
    // a real boolean). It used to happen silently for every APPROVER, so any
    // request with no resolvable approver could land with them (audit §23.1
    // I-6, item 13). Appended, so an existing first default keeps its place.
    if (memberRole === "APPROVER" && req.body?.setAsDefaultApprover === true) {
      await appendDefaultApprover(wsForInvite, normEmail(email));
    }

    const emailResult = await trySendInviteEmailSafe({
      to: normEmail(email),
      customerId,
      inviterEmail: normEmail(req.user?.email || ""),
      inviterUserId: req.user?.sub || req.user?.id,
      inviteeName: targetUser?.name || targetUser?.firstName || undefined,
      role: memberRole,
    });

    return res.json({ ok: true, ...emailResult });
  } catch (err: any) {
    console.error("[customerUsers:workspace/invite POST] error", err);
    res.status(500).json({ error: "Failed to invite user", detail: err?.message });
  }
});

/* =========================================================
 * GET /export/download — XLSX export of all workspace members
 * ======================================================= */
router.get("/export/download", requireAuth, async (req: any, res) => {
  try {
    const customerId = await resolveCustomerId(req);
    if (!customerId) {
      return res.status(400).json({ error: "Customer workspace not found for this login" });
    }

    const members = await CustomerMember.find({ customerId }).sort({ role: 1, email: 1 }).lean().exec();

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Team Members");

    sheet.columns = [
      { header: "Name",        key: "name",       width: 25 },
      { header: "Email",       key: "email",      width: 30 },
      { header: "Role",        key: "role",       width: 20 },
      { header: "Department",  key: "department", width: 20 },
      { header: "SBT Access",  key: "sbtEnabled", width: 12 },
      { header: "SBT Role",    key: "sbtRole",    width: 12 },
      { header: "Form Tier",   key: "formTier",   width: 12 },
      { header: "Traveler ID", key: "travelerId", width: 15 },
      { header: "Active",      key: "isActive",   width: 10 },
      { header: "Joined",      key: "createdAt",  width: 20 },
    ];

    for (const m of members as any[]) {
      sheet.addRow({
        name:       m.name       || "",
        email:      m.email      || "",
        role:       m.role       || "",
        department: m.department || "",
        sbtEnabled: m.sbtEnabled ? "Yes" : "No",
        sbtRole:    m.sbtRole    || "",
        formTier:   m.formTier   || "standard",
        travelerId: m.travelerId || "",
        isActive:   m.isActive !== false ? "Yes" : "No",
        createdAt:  m.createdAt ? new Date(m.createdAt).toLocaleDateString("en-IN") : "",
      });
    }

    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFFFF" } };
    headerRow.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF00477F" } };

    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="team-members-${Date.now()}.xlsx"`);
    return res.send(buffer);
  } catch (err: any) {
    console.error("[customerUsers:export/download]", err.message);
    res.status(500).json({ error: "Failed to export members", detail: err?.message });
  }
});

export default router;

/* =========================================================
 * Shared staff business search (MasterData + Onboarding)
 * ======================================================= */
async function staffSearchBusinesses(q: string, wsId?: any) {
  const query = normStr(q || "");
  if (query === undefined || query === null) return { rows: [] as any[], ids: [] as string[] };

  const wsFilter = wsId ? { workspaceId: wsId } : {};

  // Short / empty query → return most recent businesses (preload)
  if (query.length < 2) {
    const custRecent: any[] = await Customer.find({
      ...wsFilter,
      status: { $in: ["ACTIVE", "Active", "active"] },
    }).sort({ name: 1 }).limit(200).lean().exec();

    const rows = (custRecent || []).map((c: any) => ({
      id:                String(c._id),
      source:            "Customer",
      name:              c.name || c.legalName || c.email || "",
      email:             c.email || "",
      domain:            c.email ? emailDomain(c.email) : "",
      status:            c.status || "",
      type:              c.type || "",
      customerType:      c.customerType || "BUSINESS",
      updatedAt:         c.updatedAt || null,
      legalName:         c.legalName         || "",
      companyName:       c.companyName       || c.name || "",
      gstNumber:         c.gstNumber         || "",
      registeredAddress: c.registeredAddress || [c.address?.street, c.address?.city, c.address?.state, c.address?.pincode].filter(Boolean).join(', ') || "",
      address:           c.address           || {},
      mobile:            c.mobile            || c.phone || "",
      phone:             c.phone || c.contacts?.primaryPhone || "",
      officialEmail:     c.contacts?.officialEmail || c.email || "",
    }));

    return { rows, ids: rows.map((r: any) => String(r.id)) };
  }

  const qEsc = escapeRegex(query);
  const re = new RegExp(qEsc, "i");

  const custRows: any[] = (await Customer.find({
    ...wsFilter,
    $or: [
      { name: re },
      { legalName: re },
      { email: re },
      { customerCode: re },
    ],
  })
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(25)
    .lean()
    .exec()) as any;

  const rows = (custRows || []).map((c: any) => ({
    id:                String(c._id),
    source:            "Customer",
    name:              c.name || c.legalName || c.email || "",
    email:             c.email || "",
    domain:            c.email ? emailDomain(c.email) : "",
    status:            c.status || "",
    type:              c.type || "",
    customerType:      c.customerType || "BUSINESS",
    updatedAt:         c.updatedAt || null,
    legalName:         c.legalName         || "",
    companyName:       c.legalName         || c.name || "",
    gstNumber:         c.gstNumber         || "",
    gstin:             c.gstNumber         || "",
    registeredAddress: c.registeredAddress || "",
    phone:             c.phone || c.contacts?.primaryPhone || "",
    officialEmail:     c.contacts?.officialEmail || c.email || "",
  }));

  const ids = rows.map((r: any) => String(r.id)).filter(Boolean);

  return { rows, ids };
}

/* =========================================================
 * Travel-flavored CSV adapter — delegates raw parsing to the
 * shared util and projects each row into the Travel column shape
 * (email, name, role, approverEmail, password, sendInvite,
 * setAsDefaultApprover) that the /workspace/users/bulk handler
 * expects. Keeps the original tolerant header aliases.
 * ======================================================= */
// Raw rows -> the field shape /bulk works with, regardless of whether they
// came from a CSV or an XLSX sheet (see parseUploadedRowsForBulk below).
function mapRawRowsForBulk(rawRows: Array<Record<string, any>>): Array<Record<string, string>> {
  return rawRows.map((row) => ({
    email: row.email || row.Email || row.EMAIL || "",
    name: row.name || row.Name || row.fullName || row.FullName || "",
    role: row.role || row.Role || "",
    approverEmail: row.approverEmail || row.ApproverEmail || row.managerEmail || row.ManagerEmail || "",
    password: row.password || row.Password || "",
    setAsDefaultApprover: row.setAsDefaultApprover || row.SetAsDefaultApprover || "",
  }));
}

// Same CSV-vs-XLSX sniffing + sheet-to-rows reading as
// workspace.travellers.ts's parseUploadedRows.
async function parseUploadedRowsForBulk(file: any): Promise<Record<string, any>[]> {
  const name = String(file?.originalname || "").toLowerCase();
  const looksCsv = name.endsWith(".csv") || file?.mimetype === "text/csv";
  if (looksCsv) {
    const { rows } = parseCsvRaw(file.buffer.toString("utf8"));
    return rows;
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(file.buffer);
  const sheet = workbook.worksheets[0];
  if (!sheet) return [];

  const headers: string[] = [];
  sheet.getRow(1).eachCell({ includeEmpty: false }, (cell: any, colNumber: number) => {
    headers[colNumber - 1] = String(cell.value ?? "").trim();
  });

  const rows: Record<string, any>[] = [];
  for (let r = 2; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    if (row.cellCount === 0) continue;
    const obj: Record<string, any> = {};
    let hasValue = false;
    headers.forEach((h, idx) => {
      if (!h) return;
      const raw = row.getCell(idx + 1).value;
      const v = raw === null || raw === undefined
        ? ""
        : String((raw as any)?.text ?? (raw as any)?.result ?? raw).trim();
      if (v) hasValue = true;
      obj[h] = v;
    });
    if (hasValue) rows.push(obj);
  }
  return rows;
}
