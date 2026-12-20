// apps/backend/src/routes/auth.ts
import { Router } from "express";
import { isPlaceholderName, personName, resolveRealName } from "../services/actorNames.js";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { z } from "zod";

import User from "../models/User.js";
import { sendMail } from "../utils/mailer.js";
import { scopedFindById } from "../middleware/scopedFindById.js";
import { authLogger } from "../utils/logger.js";
import { issueSetPasswordLink, RESET_LINK_TTL_MS } from "../utils/setPasswordLink.js";
import SessionLog from "../models/SessionLog.js";
import Customer from "../models/Customer.js";
import Vendor from "../models/Vendor.js";

import mongoose from "mongoose";
import CustomerMember from "../models/CustomerMember.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import {
  resolveWorkspaceForUser,
  membershipSessionEnabled,
  verifySessionMembership,
  MEMBERSHIP_REVOKED_BODY,
} from "../middleware/requireWorkspace.js";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import { ensureCustomerWorkspace } from "../services/customerWorkspace.service.js";
import MasterData from "../models/MasterData.js";
import { UserPermission } from "../models/UserPermission.js";
import { INTERNAL_DOMAINS } from "../middleware/requirePlatformAdmin.js";
import { ensureMemberTravellerIdLogged } from "../utils/travelerId.js";
import TenantSetupProgress from "../models/TenantSetupProgress.js";
import { stripTravelFields } from "../utils/stripTravelFields.js";
import { signLogoUrl } from "../utils/signLogoUrl.js";
import { isUserActive } from "../utils/userActiveStatus.js";
import { findUserByLoginEmail } from "../utils/loginEmailLookup.js";
import { isLoginDisabled, loginEnabledFilter } from "../utils/loginDisabled.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";
import { isOwnCompany } from "../services/activeMembership.js";
import { houseSbtSessionFields } from "../services/houseSbt.js";
import {
  multiWorkspaceLoginEnabled,
  switchableCompanies,
  switchableCompany,
  companyCard,
  signPickToken,
  verifyPickToken,
  pickTokenMatchesUser,
  switchIneligibleReason,
  tokenIneligibleReason,
  secondCompanyClaims,
  overlaySecondCompany,
  type SwitchableCompany,
} from "../services/workspaceSwitch.service.js";

const r = Router();

/* ───────────────────────────────────────────────
 * Constants
 * ─────────────────────────────────────────────── */
const ACCESS_EXPIRES_IN = "30m";
const REFRESH_EXPIRES_IN = "7d";
const REFRESH_COOKIE_NAME = "refreshToken";

// Access token cookie (read by approvals.ts extractTokenFromReq)
const ACCESS_COOKIE_NAME = "hrms_accessToken";

// Demo Platform — impersonation refresh cookie. Carries the same isDemoUser/
// _demoImpersonation claims as the demo access token so /auth/refresh can
// re-mint a demo token instead of reverting to the rep's real identity.
const DEMO_REFRESH_COOKIE_NAME = "demoRefreshToken";

// Demo session lifetime — bounds how long impersonation can be sustained via
// the demoRefreshToken (cookie maxAge + JWT expiry kept in sync).
const DEMO_REFRESH_EXPIRES_IN = "2h";
const DEMO_REFRESH_MAXAGE_MS = 2 * 60 * 60 * 1000;

const isProd = process.env.NODE_ENV === "production";

/* ───────────────────────────────────────────────
 * Helpers
 * ─────────────────────────────────────────────── */
export function normalizeRoles(roles: string[] = []) {
  return roles
    .map((rr) => String(rr).trim().toUpperCase())
    .filter(Boolean)
    .map((rr) => (rr === "SUPER_ADMIN" ? "SUPERADMIN" : rr));
}

function normalizeEmail(email: string): string {
  return String(email || "").trim().toLowerCase();
}

function safeEnv(name: string) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function isValidObjectId(id: any) {
  return /^[a-fA-F0-9]{24}$/.test(String(id || "").trim());
}

function normStr(v: any) {
  return String(v ?? "").trim();
}

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function emailDomain(email: string) {
  const e = normalizeEmail(email);
  const at = e.lastIndexOf("@");
  return at >= 0 ? e.slice(at + 1) : "";
}

function authHeaderBearer(req: any): string | null {
  const auth = req.headers?.authorization;
  if (!auth || typeof auth !== "string") return null;
  if (!auth.startsWith("Bearer ")) return null;
  const parts = auth.split(" ");
  return parts[1] || null;
}

function extractAccessToken(req: any): string | null {
  // 1) Authorization: Bearer
  const b = authHeaderBearer(req);
  if (b) return b;

  // 2) Cookie
  const ck = req.cookies?.[ACCESS_COOKIE_NAME];
  if (ck && typeof ck === "string") return ck;

  return null;
}

function verifyAccessTokenOrThrow(token: string) {
  try {
    return jwt.verify(token, safeEnv("JWT_SECRET")) as any;
  } catch (err: any) {
    const name = err?.name || "JsonWebTokenError";
    const msg = err?.message || "Invalid token";
    const e: any = new Error(msg);
    e.name = name;
    e.original = err;
    throw e;
  }
}

function send401ForJwtError(res: any, err: any) {
  if (err?.name === "TokenExpiredError") {
    return res.status(401).json({
      error: "Token expired",
      hint: "Please login again (or refresh session) and retry.",
    });
  }
  return res.status(401).json({
    error: "Invalid token",
    hint: "Please login again and retry.",
  });
}

export function signAccessToken(params: {
  userId: string;
  email: string;
  roles: string[];
  workspaceId?: string | null;
  customerId?: string | null;
  vendorId?: string | null;
  businessId?: string | null;
  customerMemberRole?: string | null;
  // Demo Platform claims (optional, backward-compatible — existing callers don't pass these)
  isDemoUser?: boolean;
  demoImpersonation?: boolean;
  // Session membership (company switcher Phase 2) — see sessionMembershipFor.
  membership?: SessionMembership | null;
}) {
  const payload: any = {
    sub: String(params.userId),
    roles: normalizeRoles(params.roles || []),
    email: normalizeEmail(params.email || ""),
  };

  if (params.workspaceId) payload.workspaceId = String(params.workspaceId);
  if (params.customerId) payload.customerId = String(params.customerId);
  if (params.businessId) payload.businessId = String(params.businessId);
  if (params.vendorId) payload.vendorId = String(params.vendorId);
  if (params.customerMemberRole)
    payload.customerMemberRole = String(params.customerMemberRole).toUpperCase();

  if (params.isDemoUser) payload.isDemoUser = true;
  if (params.demoImpersonation) payload._demoImpersonation = true;

  if (params.membership) Object.assign(payload, params.membership);

  return jwt.sign(payload, safeEnv("JWT_SECRET"), { expiresIn: ACCESS_EXPIRES_IN });
}

function signRefresh(user: any, membership?: SessionMembership | null) {
  const payload: any = { sub: String(user._id) };
  if (membership) Object.assign(payload, membership);
  return jwt.sign(payload, safeEnv("JWT_REFRESH_SECRET"), {
    expiresIn: REFRESH_EXPIRES_IN,
  });
}

/* ───────────────────────────────────────────────
 * Session membership (company switcher Phase 2)
 * docs/audits/multi-workspace-login-audit.md §2.6, §8.2, §8.4
 *
 * Access and refresh tokens ALSO carry wsid / mid / mver of the user's
 * default ACTIVE WorkspaceMembership. Roles, customerId/businessId and
 * customerMemberRole are still derived exactly as before — the membership is
 * only stamped when its workspace is the one today's resolver gives those
 * very claims, so requireWorkspace's wsid path lands on the same workspace
 * the legacy path would. Any doubt (no row, not ACTIVE, a different
 * workspace, a DB error) mints a plain legacy token instead: never blocks.
 * ─────────────────────────────────────────────── */
type SessionMembership = { wsid: string; mid: string; mver: number };

async function sessionMembershipFor(
  user: any,
  claims: { roles: string[]; workspaceId?: string; customerId?: string; businessId?: string },
  // A membership the caller already verified (refresh of an mid token).
  verified?: any,
): Promise<SessionMembership | null> {
  if (!membershipSessionEnabled()) return null;
  const userId = String(user?._id || "");
  try {
    let m: any = verified ?? null;
    if (!m) {
      m = await WorkspaceMembership.findOne({ userId: user._id, isDefault: true }).lean();
      // Never written by Phase 1 (or created since): write it now, then continue.
      if (!m && !(await WorkspaceMembership.exists({ userId: user._id }))) {
        await syncMembershipFromUser(user._id, { source: "auth.session" });
        m = await WorkspaceMembership.findOne({ userId: user._id, isDefault: true }).lean();
      }
    }
    if (!m || m.status !== "ACTIVE") {
      authLogger.warn("Session minted without membership", { userId, reason: m ? `membership ${m.status}` : "no default membership" });
      return null;
    }

    // The workspace requireWorkspace's legacy path resolves for these claims
    // (requireAuth copies workspaceId into customerId/businessId when absent).
    const fallbackId = claims.customerId || claims.businessId || claims.workspaceId;
    const asRequest = {
      sub: userId,
      roles: normalizeRoles(claims.roles || []),
      workspaceId: claims.workspaceId,
      customerId: fallbackId,
      businessId: fallbackId,
    };
    const legacy: any = await resolveWorkspaceForUser(asRequest, "_id");
    if (!legacy || String(legacy._id) !== String(m.workspaceId)) {
      authLogger.warn("Session minted without membership", {
        userId,
        reason: "membership workspace differs from the legacy resolution",
        membershipWorkspaceId: String(m.workspaceId),
        legacyWorkspaceId: legacy ? String(legacy._id) : null,
      });
      return null;
    }

    return { wsid: String(m.workspaceId), mid: String(m._id), mver: Number(m.tokenVersion ?? 0) };
  } catch (err) {
    authLogger.error("Session membership lookup failed", { userId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/* ───────────────────────────────────────────────
 * Session claims (login, refresh, select / switch workspace)
 * ─────────────────────────────────────────────── */

/**
 * Today's claims for the company the User document describes, exactly as
 * login and refresh always built them (customer auto-link included).
 */
async function ownSessionClaims(user: any) {
  let built = await buildAuthSafeUser(user);

  // ✅ STAFF: never auto-link workspace leader
  if (!built.staff) {
    // Auto-link workspace + leader if customerId is ObjectId
    if (built.customerId && isValidObjectId(built.customerId)) {
      await ensureWorkspaceAndLeader({
        customerId: built.customerId,
        email: built.safe.email,
        // The stored person name (first + last); never the session's
        // email-local-part fallback. Empty → the roster name is left alone.
        name: personName(user),
        userRoles: user.roles || [],
      });

      if (!user.customerId) {
        user.customerId = built.customerId;
        user.businessId = built.customerId;
        await user.save();
      }

      // Rebuild so roles reflect member role immediately
      built = await buildAuthSafeUser(user);
    }
  }

  const claims = {
    userId: String(user._id),
    email: built.safe.email,
    roles: built.roles,
    // Staff users carry workspaceId in JWT (their workspaceId is reliable).
    // Customer users must not — their workspaceId on the User doc may be stale
    // or point to the wrong workspace. requireWorkspace resolves them via customerId.
    workspaceId: built.staff ? (user.workspaceId?.toString() || undefined) : undefined,
    customerId: built.staff ? undefined : built.customerId || undefined,
    businessId: built.staff ? undefined : built.customerId || undefined,
    vendorId: built.staff ? undefined : built.vendorId || undefined,
    customerMemberRole: built.staff ? undefined : built.customerMemberRole || undefined,
    isDemoUser: user.isDemoUser === true,
  };
  return { built, claims };
}

/**
 * Company switcher Phase 4: claims, token membership and session user for a
 * SECOND company (one the User document does not describe), minted from the
 * membership. null when that workspace is gone or not ACTIVE.
 */
async function secondCompanySession(user: any, m: any) {
  const ws: any = await CustomerWorkspace.findById(m.workspaceId).select("_id customerId status").lean();
  if (!ws || ws.status !== "ACTIVE") return null;
  const built = await buildAuthSafeUser(user);
  const claims = { userId: String(user._id), email: built.safe.email, ...secondCompanyClaims(m, ws) };
  const membership: SessionMembership = { wsid: String(ws._id), mid: String(m._id), mver: Number(m.tokenVersion ?? 0) };
  return { claims, membership, safe: overlaySecondCompany(built.safe, m, ws) };
}

/**
 * Mint and set the session for one chosen company (select-workspace /
 * switch-workspace). The own company goes through login's own path, so its
 * token is exactly what /login would have minted.
 */
async function issueCompanySession(req: any, res: any, user: any, target: SwitchableCompany, event: "LOGIN" | "WORKSPACE_SWITCH") {
  let accessToken: string;
  let refreshToken: string;
  let safe: any;
  let role: string | undefined;
  let wsid: string;
  if (isOwnCompany(target.membership, user)) {
    const { built, claims } = await ownSessionClaims(user);
    const membership = await sessionMembershipFor(user, claims);
    accessToken = signAccessToken({ ...claims, membership });
    refreshToken = signRefresh(user, membership);
    safe = built.safe;
    role = built.roles[0];
    wsid = membership?.wsid || String(target.workspace._id);
  } else {
    const second = await secondCompanySession(user, target.membership);
    if (!second) return null;
    accessToken = signAccessToken({ ...second.claims, membership: second.membership });
    refreshToken = signRefresh(user, second.membership);
    safe = second.safe;
    role = second.claims.roles[0];
    wsid = second.membership.wsid;
  }

  clearStaleRefreshCookies(res);
  setRefreshCookie(res, refreshToken);
  setAccessCookie(res, accessToken);

  authLogger.info(event === "LOGIN" ? "User login (company picked)" : "Workspace switch", {
    userId: user._id,
    workspaceId: wsid,
    ip: req.ip,
  });
  SessionLog.create({
    userId: user._id,
    email: normalizeEmail(user.email || ""),
    role,
    event,
    workspaceId: wsid,
    ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
    userAgent: req.headers["user-agent"],
    success: true,
  }).catch(() => {});

  return { accessToken, user: safe, workspaceId: wsid };
}

// Demo Platform — refresh token that carries impersonation claims. Signed with
// JWT_REFRESH_SECRET (same as the real refresh) but stores the full demo
// identity so /auth/refresh can re-mint a demo access token WITHOUT re-running
// buildAuthSafeUser (which would re-derive the target's real roles and could
// re-add SUPERADMIN). 2h life bounds the impersonation window
// (see DEMO_REFRESH_EXPIRES_IN).
export function signDemoRefresh(claims: {
  userId: string;
  email: string;
  roles: string[];
  workspaceId?: string | null;
  customerId?: string | null;
  businessId?: string | null;
  vendorId?: string | null;
  customerMemberRole?: string | null;
}) {
  const payload: any = {
    sub: String(claims.userId),
    email: claims.email,
    roles: Array.isArray(claims.roles) ? claims.roles : [],
    isDemoUser: true,
    demoImpersonation: true,
  };
  if (claims.workspaceId) payload.workspaceId = String(claims.workspaceId);
  if (claims.customerId) payload.customerId = String(claims.customerId);
  if (claims.businessId) payload.businessId = String(claims.businessId);
  if (claims.vendorId) payload.vendorId = String(claims.vendorId);
  if (claims.customerMemberRole)
    payload.customerMemberRole = String(claims.customerMemberRole);
  return jwt.sign(payload, safeEnv("JWT_REFRESH_SECRET"), {
    expiresIn: DEMO_REFRESH_EXPIRES_IN,
  });
}

function verifyRefresh(token: string) {
  return jwt.verify(token, safeEnv("JWT_REFRESH_SECRET"));
}

function cookieDomainOption() {
  // optional, keeps local dev safe
  const d = String(process.env.COOKIE_DOMAIN || "").trim();
  return d ? { domain: d } : {};
}

function setRefreshCookie(res: any, refreshToken: string) {
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/api/auth/refresh",
    maxAge: 7 * 24 * 60 * 60 * 1000,
    ...cookieDomainOption(),
  });
}

function clearRefreshCookie(res: any) {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/api/auth/refresh",
    ...cookieDomainOption(),
  });
}

// Demo Platform — demoRefreshToken cookie mirrors the real refresh cookie
// (path/HttpOnly/Secure/SameSite/domain) exactly, except the name and a 2h
// maxAge. Same path so it is sent to /api/auth/refresh and clearable elsewhere.
export function setDemoRefreshCookie(res: any, demoRefreshToken: string) {
  res.cookie(DEMO_REFRESH_COOKIE_NAME, demoRefreshToken, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/api/auth/refresh",
    maxAge: DEMO_REFRESH_MAXAGE_MS,
    ...cookieDomainOption(),
  });
}

export function clearDemoRefreshCookie(res: any) {
  res.clearCookie(DEMO_REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/api/auth/refresh",
    ...cookieDomainOption(),
  });
}

/**
 * A fresh login must always win over whatever refresh cookie the browser
 * already holds for this origin — a prior person's session on a shared
 * machine, or a leftover demo-impersonation cookie (which /refresh checks
 * FIRST and would otherwise silently re-mint the previous identity right
 * after the new login's own post-login refresh). Clears every variant we
 * have ever issued under this name; the caller then sets the new one.
 */
function clearStaleRefreshCookies(res: any) {
  clearDemoRefreshCookie(res);
  // Legacy root-path variant (a root-scoped cookie is also sent to
  // /api/auth/refresh and, sorting after the current path-scoped one, is
  // what cookie-parser would fall back to once the current one is gone).
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/",
    ...cookieDomainOption(),
  });
}

function setAccessCookie(res: any, accessToken: string) {
  res.cookie(ACCESS_COOKIE_NAME, accessToken, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/api",
    maxAge: 30 * 60 * 1000,
    ...cookieDomainOption(),
  });
}

function clearAccessCookie(res: any) {
  res.clearCookie(ACCESS_COOKIE_NAME, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/api",
    ...cookieDomainOption(),
  });
}

/**
 * ✅ STAFF detector (prevents customer auto-link + customer role pollution)
 * Treat as STAFF if:
 * - hrmsAccessLevel/accountType/userType explicitly STAFF
 * - OR role claims include any internal Plumtrips role
 */
function isStaffActor(userLike: any): boolean {
  if (!userLike) return false;

  const lvl = String(userLike.hrmsAccessLevel || "").trim().toUpperCase();
  const at = String(userLike.accountType || "").trim().toUpperCase();
  const ut = String(userLike.userType || "").trim().toUpperCase();
  if (lvl === "STAFF" || at === "STAFF" || ut === "STAFF") return true;

  const roles = normalizeRoles(userLike.roles || []);
  return (
    roles.includes("SUPERADMIN") ||
    roles.includes("ADMIN") ||
    roles.includes("HR") ||
    roles.includes("HR_ADMIN") ||
    roles.includes("STAFF") ||
    roles.includes("TENANT_ADMIN") ||
    roles.includes("MANAGER") ||
    roles.includes("EMPLOYEE") ||
    roles.includes("LEAD") ||
    roles.includes("TEAM_LEAD") ||
    roles.includes("OWNER")
  );
}

/* =========================================================
 * MasterData Business resolver
 * ======================================================= */
function customerTypeClause() {
  const rx = /^(business|customer)$/i;
  return {
    $or: [
      { type: rx },
      { entityType: rx },
      { "payload.type": rx },
      { "payload.entityType": rx },
    ],
  };
}

async function findBusinessMasterDataByEmailOrOwner(params: {
  email: string;
  ownerId: string;
  userId?: string;
}) {
  const email = normalizeEmail(params.email);
  const ownerId = normStr(params.ownerId);
  const userId = normStr(params.userId || "");

  const or: any[] = [];

  if (email) {
    const rx = new RegExp(`^${escapeRegExp(email)}$`, "i");
    or.push(
      { email: rx },
      { officialEmail: rx },
      { official_email: rx },

      { "payload.email": rx },
      { "payload.officialEmail": rx },
      { "payload.primaryEmail": rx },
      { "payload.ownerEmail": rx },
      { "payload.createdByEmail": rx },
      { "payload.companyEmail": rx },
      { "payload.contactEmail": rx },
      { "payload.billingEmail": rx },
      { "payload.adminEmail": rx },

      { "payload.contact.email": rx },
      { "payload.contactEmail.email": rx }
    );
  }

  const ids = [ownerId, userId].filter(Boolean);
  for (const id of ids) {
    or.push(
      { ownerId: id },
      { "payload.ownerId": id },
      { "payload.createdBy": id },
      { "payload.userId": id }
    );
  }

  if (!or.length) return null;

  return MasterData.findOne({ $and: [customerTypeClause(), { $or: or }] })
    .sort({ updatedAt: -1, createdAt: -1 })
    .lean()
    .exec();
}

/* =========================================================
 * Ensure workspace + leader for customerId (ObjectId style)
 * ======================================================= */
async function ensureWorkspaceAndLeader(params: {
  customerId: string;
  email: string;
  name?: string;
  userRoles?: string[];
}) {
  const customerId = String(params.customerId || "").trim();
  const email = normalizeEmail(params.email);
  if (!isValidObjectId(customerId) || !email) return;

  // Shared with customerUsers.ts's ensureWorkspace — see
  // services/customerWorkspace.service.ts for why these were unified.
  // NOTE: this drops the old unconditional `$set: { updatedAt: new Date() }`
  // that ran on every login regardless of whether anything changed — that
  // looked like an incidental side effect of the original inline update
  // rather than a deliberate "last login" signal (nothing else reads
  // CustomerWorkspace.updatedAt that way), so it wasn't carried forward.
  // Flag if you want it back.
  await ensureCustomerWorkspace(customerId);

  // Derive member role from explicit DB roles — don't hardcode WORKSPACE_LEADER
  const dbRoles = (params.userRoles || []).map((r) => r.toUpperCase());
  const memberRole = dbRoles.includes("WORKSPACE_LEADER")
    ? "WORKSPACE_LEADER"
    : dbRoles.includes("APPROVER")
    ? "APPROVER"
    : "REQUESTER";

  const rx = new RegExp(`^${escapeRegExp(email)}$`, "i");
  const setFields: any = {
    role: memberRole,
    isActive: true,
    updatedAt: new Date(),
  };
  if (params.name) setFields.name = normStr(params.name);

  const authSetOnInsert: any = {
    customerId,
    email,
    invitedAt: new Date(),
    createdBy: "auth:auto-link",
  };

  // The traveller id is NOT drawn here: a sign-in must not use up a number.
  // It is given after the upsert, and only to a member that has none
  // (utils/travelerId.ts). A CSTEP member that was left blank on purpose stays
  // blank; a new one gets an id, as before.
  let inserted = false;
  try {
    const r = await CustomerMember.updateOne(
      { customerId, email: rx },
      { $setOnInsert: authSetOnInsert, $set: setFields },
      { upsert: true }
    ).exec();
    inserted = (r as any)?.upsertedCount > 0;
  } catch (err: any) {
    if (err?.code !== 11000) throw err;
    // A concurrent sign-in inserted the same member first: update that row.
    await CustomerMember.updateOne({ customerId, email: rx }, { $set: setFields }).exec();
  }
  const row: any = await CustomerMember.findOne({ customerId, email: rx }).select("_id travelerId").lean();
  if (row && !row.travelerId) {
    await ensureMemberTravellerIdLogged(row._id, "auth:auto-link", { keepBlankInCstep: !inserted });
  }
}

/* =========================================================
 * Customer/Vendor linking
 * ======================================================= */
async function findLinkedCustomerVendor(userId: any, email: string) {
  const e = normalizeEmail(email);

  const customer =
    (await Customer.findOne({ ownerId: userId }).lean()) ||
    (await Customer.findOne({
      $or: [{ email: e }, { officialEmail: e }, { official_email: e }],
    }).lean());

  const vendor =
    (await Vendor.findOne({ ownerId: userId }).lean()) ||
    (await Vendor.findOne({
      $or: [{ email: e }, { officialEmail: e }, { official_email: e }],
    }).lean());

  return { customer, vendor };
}

/**
 * The session user (login, refresh, /me) with a REAL display name: profile
 * name → claimed traveller profile → email local part — never the "Workspace
 * User" placeholder some accounts were created with. Header, chat and every
 * screen reading user.name / firstName get it. Session object only; the stored
 * account is fixed by scripts/backfill-placeholder-user-names.ts.
 */
async function buildAuthSafeUser(userDoc: any) {
  const built = await buildAuthSafeUserCore(userDoc);
  await applyRealName(built.safe);
  if (built.staff) built.safe = await applyHouseSbt(built.safe, userDoc);
  return built;
}

/**
 * Rule A (services/houseSbt.ts): a HOUSE member gets Travelbox, computed here
 * from the stored + resolved workspace — never stored, never the email domain
 * — plus the TEST banner hint unless they hold "SBT real bookings". Everyone
 * else keeps their stored sbtEnabled. A second company's session replaces
 * these in overlaySecondCompany.
 */
async function applyHouseSbt(safe: any, userDoc: any): Promise<any> {
  try {
    const base = userDoc?.toJSON ? userDoc.toJSON() : userDoc;
    const ws: any = await resolveWorkspaceForUser(base, "_id");
    const fields = await houseSbtSessionFields(base, ws?._id);
    if (!fields) return safe;
    return stripTravelFields({ ...safe, ...fields });
  } catch (err: any) {
    // Display only: never fails login. The /sbt/* guards decide on their own.
    console.error("[auth] HOUSE SBT resolution failed", err?.message || err);
    return safe;
  }
}

async function applyRealName(safe: any) {
  if (!safe || typeof safe !== "object") return;
  try {
    const r = await resolveRealName(safe, { allowEmail: true });
    if (r.source === "none") return;
    if (r.source === "profile") {
      // Real values stay as stored; only placeholder (or empty) slots are filled.
      if (isPlaceholderName(safe.firstName) || !String(safe.firstName || "").trim()) {
        safe.firstName = r.firstName;
        if (!String(safe.lastName || "").trim()) safe.lastName = r.lastName;
      }
      if (isPlaceholderName(safe.name) || !String(safe.name || "").trim()) safe.name = r.name;
      if (isPlaceholderName(safe.fullName)) safe.fullName = r.name;
      return;
    }
    safe.firstName = r.firstName;
    safe.lastName = r.lastName;
    safe.name = r.name;
    safe.fullName = r.name;
  } catch (err: any) {
    // Display only: a failed lookup never fails login.
    console.error("[auth] display name resolution failed", err?.message || err);
  }
}

/** Does this user hold more than one (non-removed) WorkspaceMembership? */
async function holdsSeveralMemberships(userId: unknown): Promise<boolean> {
  if (!isValidObjectId(userId)) return false;
  try {
    return (await WorkspaceMembership.countDocuments({ userId: String(userId), status: { $ne: "REMOVED" } })) > 1;
  } catch {
    return false;
  }
}

export async function buildAuthSafeUserCore(userDoc: any) {
  const base = userDoc?.toJSON ? userDoc.toJSON() : userDoc;

  const email = normalizeEmail(base?.email || "");
  const userId = String(base?._id || "");

  const baseRoles = normalizeRoles(base.roles || []);
  const staff = isStaffActor({ ...base, roles: baseRoles });

  const { customer, vendor } = await findLinkedCustomerVendor(base._id, email);

  // Workspace member lookup (latest active membership) — ONLY for non-staff
  let member: any = null;
  if (!staff && email) {
    const rx = new RegExp(`^${escapeRegExp(email)}$`, "i");
    const activeMember = { $or: [{ isActive: { $exists: false } }, { isActive: true }] };
    // Company switcher Phase 4: a person of two companies has a member row in
    // each. The User document's own company keeps ITS row's role — not the
    // role of whichever company's row changed last. One-company users skip this.
    if (base?.customerId && (await holdsSeveralMemberships(base._id))) {
      member = await CustomerMember.findOne({ customerId: String(base.customerId), email: rx, ...activeMember }).lean().exec();
    }
    if (!member) {
      member = await CustomerMember.findOne({ email: rx, ...activeMember })
        .sort({ updatedAt: -1, createdAt: -1 })
        .lean()
        .exec();
    }
  }

  const set = new Set<string>(baseRoles);

  // Only add CUSTOMER/VENDOR links for non-staff
  if (!staff) {
    if (customer) set.add("CUSTOMER");
    if (vendor) set.add("VENDOR");

    let customerMemberRole: string | null = null;
    if (member?.customerId) {
      set.add("CUSTOMER");
      if (member?.role) {
        const mr = String(member.role).toUpperCase();
        customerMemberRole = mr;
      }
    }

    if (set.size === 0) set.add("EMPLOYEE");

    // Order: ensure CUSTOMER/VENDOR early, but keep all roles present
    const ordered: string[] = [];
    if (set.has("VENDOR")) ordered.push("VENDOR");
    if (set.has("CUSTOMER")) ordered.push("CUSTOMER");

    const priority = [
      "SUPERADMIN",
      "ADMIN",
      "HR",
      "HR_ADMIN",
      "STAFF",
      "MANAGER",
      "EMPLOYEE",
    ];
    for (const p of priority) if (set.has(p)) ordered.push(p);
    for (const rr of Array.from(set)) if (!ordered.includes(rr)) ordered.push(rr);

    const roles = ordered.filter(Boolean);

    // Resolve customerId (non-staff only)
    let rawCustomerId: any =
      (base?.customerId ? base.customerId : null) ||
      (member?.customerId ? member.customerId : null) ||
      (customer?._id ? customer._id : null) ||
      null;

    if (!rawCustomerId && email) {
      const md = await findBusinessMasterDataByEmailOrOwner({
        email,
        ownerId: String(base?.sub || ""),
        userId,
      });
      if (md?._id) rawCustomerId = md._id;
    }

    if (!rawCustomerId && email) {
      const domain = emailDomain(email);
      const ws: any = await CustomerWorkspace.findOne({
        $or: [
          { allowedEmails: email },
          ...(domain ? [{ allowedDomains: domain }] : []),
        ],
      })
        .sort({ updatedAt: -1, createdAt: -1 })
        .lean()
        .exec();

      if (ws?.customerId) rawCustomerId = ws.customerId;
    }

    const customerId = rawCustomerId ? String(rawCustomerId) : null;

    const vendorId =
      (base?.vendorId ? String(base.vendorId) : null) ||
      (vendor?._id ? String(vendor._id) : null);

    const hasCustomerRole = roles.includes("CUSTOMER");
    const hasVendorRole = roles.includes("VENDOR");

    const accountType =
      hasVendorRole || vendorId
        ? "VENDOR"
        : hasCustomerRole || customerId
        ? "CUSTOMER"
        : "EMPLOYEE";

    const safe: any = {
      ...base,
      roles,
      role: roles[0],
      accountType,
      userType: accountType,
      customerMemberRole: customerMemberRole || undefined,
    };

    if (customerId) {
      safe.customerId = customerId;
      if (!safe.businessId) safe.businessId = customerId;
    }
    if (vendorId) safe.vendorId = vendorId;

    // IMPORTANT: stop "Employee" labeling for Customer/Vendor accounts
    if (accountType === "CUSTOMER") {
      safe.hrmsAccessRole = "CUSTOMER";
      safe.hrmsAccessLevel = "CUSTOMER";
    }
    if (accountType === "VENDOR") {
      safe.hrmsAccessRole = "VENDOR";
      safe.hrmsAccessLevel = "VENDOR";
    }

    return {
      safe: stripTravelFields(safe),
      roles,
      customerId,
      vendorId,
      customerMemberRole: customerMemberRole || null,
      staff: false,
    };
  }

  // ───────────────────────────────────────────────
  // STAFF-safe path: never infer CUSTOMER/VENDOR/member roles
  // ───────────────────────────────────────────────
  if (set.size === 0) set.add("STAFF");

  const ordered: string[] = [];
  const priority = [
    "SUPERADMIN",
    "ADMIN",
    "HR",
    "HR_ADMIN",
    "STAFF",
    "MANAGER",
    "EMPLOYEE",
  ];
  for (const p of priority) if (set.has(p)) ordered.push(p);
  for (const rr of Array.from(set)) if (!ordered.includes(rr)) ordered.push(rr);

  const roles = ordered.filter(Boolean);

  const safe: any = {
    ...base,
    roles,
    role: roles[0],
    accountType: "STAFF",
    userType: "STAFF",
  };

  // Ensure STAFF labels remain STAFF (do not override to CUSTOMER)
  if (!safe.hrmsAccessLevel) safe.hrmsAccessLevel = "STAFF";
  if (!safe.hrmsAccessRole) {
    if (roles.includes("SUPERADMIN")) safe.hrmsAccessRole = "SUPER_ADMIN";
    else if (roles.includes("ADMIN")) safe.hrmsAccessRole = "ADMIN";
    else if (roles.includes("HR")) safe.hrmsAccessRole = "HR";
    else safe.hrmsAccessRole = "STAFF";
  }

  // Strip any accidental customer/vendor fields from stored doc
  delete safe.customerId;
  delete safe.businessId;
  delete safe.customerMemberRole;
  delete safe.vendorId;

  return {
    safe: stripTravelFields(safe),
    roles,
    customerId: null,
    vendorId: null,
    customerMemberRole: null,
    staff: true,
  };
}

/* ───────────────────────────────────────────────
 * REGISTER
 *
 * Creates a login for an email that already holds a non-revoked Access
 * Console permission row and has no account yet. The workspace comes from
 * that permission row and nowhere else:
 *   - a workspaceId in the body is accepted only if it is the row's own
 *     workspace; any other value is refused (403 WORKSPACE_MISMATCH);
 *   - the Plumtrips HOUSE workspace is never granted here (403), so this
 *     public route can't make anyone platform staff;
 *   - the row's workspace must be a real workspace (else 403);
 *   - a Plumtrips staff email domain is refused: its CUSTOMER token carries
 *     neither workspaceId nor customerId, so isHouseUser() would count it as
 *     HOUSE by domain. Staff logins are created by an admin, never here.
 * There is no hard-coded email bypass. Roles are always CUSTOMER.
 * ─────────────────────────────────────────────── */
export const REGISTER_HOUSE_WORKSPACE_ID = "69679a7628330a58d29f2254";

r.post("/register", async (req, res) => {
  try {
    const { email, password, firstName, lastName, workspaceId: bodyWsId } = req.body || {};

    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }

    const normalizedEmail = normalizeEmail(email);
    const refuse = () =>
      res.status(403).json({
        error: "You are not authorized to create an account. Please contact your administrator to request access.",
      });

    const domain = normalizedEmail.split("@")[1] || "";
    if (INTERNAL_DOMAINS.has(domain)) {
      authLogger.warn("Register refused: staff email domain");
      return refuse();
    }

    // A pre-existing permission grant is required — for every email.
    const permission: any = await UserPermission.findOne({
      email: normalizedEmail,
      status: { $ne: "revoked" },
    }).lean();
    if (!permission) return refuse();

    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) return res.status(400).json({ error: "User already exists" });

    // The workspace is the permission row's; the body may only repeat it.
    const grantWsId = String(permission.workspaceId || "");
    if (bodyWsId !== undefined && bodyWsId !== null && bodyWsId !== "" && String(bodyWsId) !== grantWsId) {
      authLogger.warn("Register refused: body workspaceId differs from the grant");
      return res.status(403).json({ error: "This workspace does not match your access grant.", code: "WORKSPACE_MISMATCH" });
    }
    if (grantWsId === REGISTER_HOUSE_WORKSPACE_ID) {
      authLogger.warn("Register refused: HOUSE workspace grant");
      return refuse();
    }
    const workspace: any = mongoose.isValidObjectId(grantWsId)
      ? await CustomerWorkspace.findById(grantWsId).select("_id").lean()
      : null;
    if (!workspace?._id) return refuse();

    // Never accept roles from request body — all self-registrations are CUSTOMER
    const finalRoles: string[] = ["CUSTOMER"];

    const passwordHash = await bcrypt.hash(password, 12);
    const user = await User.create({
      email: normalizedEmail,
      officialEmail: normalizedEmail,
      personalEmail: normalizedEmail,
      firstName,
      lastName,
      roles: finalRoles,
      passwordHash,
      workspaceId: workspace._id,
    });
    await syncMembershipFromUser(user._id, { source: "auth:register" });

    res.json({ id: user._id });
  } catch (err) {
    authLogger.error("Register failed", { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
    res.status(500).json({ error: "Server error" });
  }
});

/* ───────────────────────────────────────────────
 * LOGIN
 * ─────────────────────────────────────────────── */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => {
    const email = req.body?.email;
    if (email) return email.toString().toLowerCase();
    return ipKeyGenerator(req.ip || "unknown");
  },
  message: { error: "Too many login attempts for this account. Please try again in 15 minutes." },
  standardHeaders: true,
  legacyHeaders: false,
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

/**
 * The session a correct password earns: login's own path, shared so that a
 * person who has just chosen a password (set-password link, /join invite) is
 * signed in exactly as /login would sign them in. A person of two or more
 * companies gets the company pick instead (needsPick), as at /login.
 */
export async function issuePasswordSession(req: any, res: any, user: any, event: "LOGIN" | "PASSWORD_SET" | "INVITE_ACCEPT") {
  // Company switcher Phase 4 (MULTI_WORKSPACE_LOGIN): a person of two or
  // more companies picks one first. No session yet, only a short-lived pick
  // token for POST /auth/select-workspace. Everyone else: unchanged.
  const companies = await switchableCompanies(user);
  if (companies.length >= 2) {
    authLogger.info("Login needs a company pick", { userId: user._id, companies: companies.length, ip: req.ip, via: event });
    return {
      needsPick: true,
      pickToken: signPickToken(user),
      memberships: await Promise.all(companies.map((c) => companyCard(c))),
    };
  }

  const { built, claims } = await ownSessionClaims(user);
  const membership = await sessionMembershipFor(user, claims);
  const accessToken = signAccessToken({ ...claims, membership });
  const refreshToken = signRefresh(user, membership);

  clearStaleRefreshCookies(res);
  setRefreshCookie(res, refreshToken);
  setAccessCookie(res, accessToken);

  authLogger.info("User login", { userId: user._id, email: built.safe.email, role: built.roles[0], ip: req.ip, via: event });
  SessionLog.create({
    userId: user._id,
    email: built.safe.email,
    role: built.roles[0],
    event: "LOGIN",
    ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
    userAgent: req.headers["user-agent"],
    success: true,
  }).catch(() => {});

  return { accessToken, user: built.safe };
}

/**
 * May this login be signed in straight after choosing a password? The gates
 * /login applies before its password check: disabled, inactive, or an
 * internal login with no active UserPermission. A refusal is not an error:
 * the password is set, and the person meets /login's own answer there.
 */
export async function canSignInAfterPasswordSet(user: any): Promise<boolean> {
  if (!user || !user.passwordHash || isLoginDisabled(user) || !isUserActive(user)) return false;
  const roles: string[] = Array.isArray(user.roles) ? user.roles : [];
  const external = ["CUSTOMER", "VENDOR", "CLIENT", "WORKSPACE_LEADER", "REQUESTER", "APPROVER"].some((r) => roles.includes(r));
  const sa = roles.includes("SuperAdmin") || user.hrmsAccessRole === "SuperAdmin";
  if (external || sa) return true;
  const permission: any = await UserPermission.findOne({ email: normalizeEmail(user.email || "") }).lean();
  return !!permission && permission.status !== "revoked" && permission.status !== "suspended";
}

r.post("/login", loginLimiter, async (req, res) => {
  try {
    const result = loginSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({
        error: "Validation failed",
        fields: result.error.flatten().fieldErrors,
      });
    }
    const { email, password } = result.data;

    const normalizedEmail = normalizeEmail(email);

    // email first, then officialEmail, then personalEmail; an ambiguous
    // fallback is refused like an unknown address (utils/loginEmailLookup).
    const lookup = await findUserByLoginEmail(normalizedEmail, { context: "login" });
    const user: any = lookup.user;

    // A disabled login (utils/loginDisabled.ts) answers exactly like an
    // unknown address — before the status / permission gates, whose distinct
    // replies would otherwise say the account exists.
    if (!user || !user.passwordHash || isLoginDisabled(user)) {
      const reason = lookup.ambiguous
        ? "ambiguous_email"
        : user && isLoginDisabled(user)
        ? "login_disabled"
        : "user_not_found_or_no_password";
      authLogger.warn("Failed login attempt", { email: normalizedEmail, ip: req.ip, reason });
      SessionLog.create({
        email: normalizedEmail,
        event: "LOGIN_FAILED",
        ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
        userAgent: req.headers["user-agent"],
        success: false,
        failureReason: reason,
      }).catch(() => {});
      return res.status(400).json({ error: "Invalid credentials or password not set" });
    }

    // Deactivated account — canonical User.status (utils/userActiveStatus).
    // Sits ABOVE the SuperAdmin / external-user bypasses on purpose: those
    // only skip the UserPermission gate, and nothing may re-admit an
    // INACTIVE person. No token is issued.
    if (!isUserActive(user)) {
      authLogger.warn("Failed login attempt", { email: normalizedEmail, ip: req.ip, reason: "account_inactive" });
      SessionLog.create({
        userId: user._id,
        email: normalizedEmail,
        role: normalizeRoles(user.roles || [])[0],
        event: "LOGIN_FAILED",
        ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
        userAgent: req.headers["user-agent"],
        success: false,
        failureReason: "account_inactive",
      }).catch(() => {});
      return res.status(403).json({
        error: "This account has been deactivated. Please contact your administrator.",
        code: "ACCOUNT_INACTIVE",
      });
    }

    // SuperAdmin bypass — role-based or email-based
    const SUPERADMIN_EMAILS = [
      'admin@plumtrips.com',
      'imran.ali@plumtrips.com',
    ];
    const isSAEmail = SUPERADMIN_EMAILS.includes(normalizedEmail);

    const isSA =
      user.roles?.includes('SuperAdmin') ||
      user.hrmsAccessRole === 'SuperAdmin';

    const userRoles = user.roles || [];
    const isExternalUser =
      userRoles.includes('CUSTOMER') ||
      userRoles.includes('VENDOR') ||
      userRoles.includes('CLIENT') ||
      userRoles.includes('WORKSPACE_LEADER') ||
      userRoles.includes('REQUESTER') ||
      userRoles.includes('APPROVER');

    if (!isSA && !isSAEmail && !isExternalUser) {
      const permission = await UserPermission.findOne({
        email: normalizedEmail,
      }).lean();

      if (!permission) {
        return res.status(403).json({
          error: 'Your account has not been activated yet. Please contact your administrator.',
        });
      }

      if (permission.status === 'revoked') {
        return res.status(403).json({
          error: 'Your access to Plumbox has been revoked. Please contact your administrator.',
        });
      }

      if (permission.status === 'suspended') {
        return res.status(403).json({
          error: `Your account has been temporarily suspended.${permission.suspendReason ? ` Reason: ${permission.suspendReason}` : ''} Please contact your administrator.`,
        });
      }
    }

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) {
      authLogger.warn("Failed login attempt", { email: normalizedEmail, ip: req.ip, reason: "invalid_credentials" });
      SessionLog.create({
        userId: user._id,
        email: normalizedEmail,
        role: normalizeRoles(user.roles || [])[0],
        event: "LOGIN_FAILED",
        ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
        userAgent: req.headers["user-agent"],
        success: false,
        failureReason: "invalid_credentials",
      }).catch(() => {});
      return res.status(400).json({ error: "Invalid credentials" });
    }

    res.json(await issuePasswordSession(req, res, user, "LOGIN"));
  } catch (err) {
    authLogger.error("Login failed", { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
    res.status(500).json({ error: "Server error" });
  }
});

/* ───────────────────────────────────────────────
 * REFRESH
 * ─────────────────────────────────────────────── */
r.post("/refresh", async (req, res) => {
  try {
    // Demo Platform — if an impersonation refresh cookie is present, re-mint a
    // demo access token preserving the impersonation claims, so a proactive
    // refresh never silently reverts to the rep's real (SUPERADMIN) identity.
    // Falls through to the normal path unchanged if absent or invalid.
    const demoRefresh =
      (req.cookies && req.cookies[DEMO_REFRESH_COOKIE_NAME]) || null;
    if (demoRefresh) {
      try {
        const dc: any = verifyRefresh(demoRefresh);
        if (dc?.demoImpersonation === true) {
          const demoAccessToken = signAccessToken({
            userId: String(dc.sub),
            email: dc.email,
            roles: Array.isArray(dc.roles) ? dc.roles : [],
            workspaceId: dc.workspaceId,
            customerId: dc.customerId,
            businessId: dc.businessId,
            vendorId: dc.vendorId,
            customerMemberRole: dc.customerMemberRole,
            isDemoUser: true,
            demoImpersonation: true,
          });
          setAccessCookie(res, demoAccessToken);
          return res.json({ accessToken: demoAccessToken });
        }
      } catch {
        // Invalid/expired demo refresh — fall through to the normal path.
      }
    }

    const token = (req.cookies && req.cookies[REFRESH_COOKIE_NAME]) || null;
    if (!token) return res.status(401).json({ error: "Missing refresh token" });

    const payload: any = verifyRefresh(token);

    // A refresh may bump a session's token, never change WHO the session is.
    // When the caller presents its current access token (expired is fine —
    // that is the normal refresh case), its subject must match the cookie's.
    // A mismatch means the cookie belongs to someone else (a stale cookie
    // from a prior person on this browser): refuse instead of silently
    // swapping the signed-in user. A caller with no access token (fresh
    // boot, deep link) is unaffected — the cookie alone still restores.
    const presented = authHeaderBearer(req);
    if (presented) {
      let current: any = null;
      try {
        current = jwt.verify(presented, safeEnv("JWT_SECRET"), { ignoreExpiration: true });
      } catch {
        current = null; // unverifiable/foreign token — no opinion, fall through
      }
      if (current?.sub && current._demoImpersonation !== true && String(current.sub) !== String(payload.sub)) {
        authLogger.warn("Refresh refused: refresh cookie belongs to a different user than the session", {
          sessionUserId: String(current.sub),
          cookieUserId: String(payload.sub),
          ip: req.ip,
        });
        return res.status(401).json({
          error: "This browser holds a sign-in for a different account. Please sign in again.",
          code: "SESSION_MISMATCH",
        });
      }
    }

    // NOTE: pre-auth lookup, workspace not yet available
    const user: any = await User.findById(payload.sub);
    // Disabled login: same reply as a deleted user, and the cookie goes.
    if (user && isLoginDisabled(user)) clearRefreshCookie(res);
    if (!user || isLoginDisabled(user)) return res.status(401).json({ error: "User not found" });

    // A refresh cookie outlives deactivation (7d). Refuse to mint a new
    // access token for an INACTIVE person — same gate as /login.
    if (!isUserActive(user)) {
      clearRefreshCookie(res);
      return res.status(403).json({
        error: "This account has been deactivated. Please contact your administrator.",
        code: "ACCOUNT_INACTIVE",
      });
    }

    // A membership-bound refresh re-mints only while that membership is still
    // ACTIVE, at the same tokenVersion, for the same workspace — read from the
    // DB, never requireWorkspace's cache. A legacy refresh (no mid) is
    // upgraded below to the default membership.
    let verifiedMembership: any = null;
    if (payload.mid && membershipSessionEnabled()) {
      const m: any = isValidObjectId(payload.mid) ? await WorkspaceMembership.findById(String(payload.mid)).lean() : null;
      const ok =
        !!m &&
        String(m.userId) === String(user._id) &&
        String(m.workspaceId) === String(payload.wsid || "") &&
        m.status === "ACTIVE" &&
        Number(m.tokenVersion ?? 0) === Number(payload.mver);
      if (!ok) {
        clearRefreshCookie(res);
        authLogger.warn("Refresh refused: membership no longer valid", {
          userId: String(user._id),
          mid: String(payload.mid),
          status: m?.status ?? null,
          ip: req.ip,
        });
        SessionLog.create({
          userId: user._id,
          email: normalizeEmail(user.email || ""),
          event: "TOKEN_REFRESH",
          ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
          userAgent: req.headers["user-agent"],
          success: false,
          failureReason: "membership_revoked",
        }).catch(() => {});
        return res.status(401).json(MEMBERSHIP_REVOKED_BODY);
      }
      verifiedMembership = m;
    }

    // Company switcher Phase 4: a session in a SECOND company re-mints that
    // company, never the User document's, or a switch would revert within 30
    // minutes (audit 2.2). With MULTI_WORKSPACE_LOGIN off it falls through to
    // the own company below (sessionMembershipFor drops the second mid).
    if (
      verifiedMembership &&
      multiWorkspaceLoginEnabled() &&
      !switchIneligibleReason(user) &&
      !isOwnCompany(verifiedMembership, user)
    ) {
      const second = await secondCompanySession(user, verifiedMembership);
      if (!second) {
        clearRefreshCookie(res);
        authLogger.warn("Refresh refused: second-company workspace no longer active", {
          userId: String(user._id),
          mid: String(verifiedMembership._id),
          ip: req.ip,
        });
        return res.status(401).json(MEMBERSHIP_REVOKED_BODY);
      }
      const secondAccess = signAccessToken({ ...second.claims, membership: second.membership });
      setRefreshCookie(res, signRefresh(user, second.membership));
      setAccessCookie(res, secondAccess);
      SessionLog.create({
        userId: user._id,
        email: second.claims.email,
        role: second.claims.roles[0],
        event: "TOKEN_REFRESH",
        workspaceId: second.membership.wsid,
        ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
        userAgent: req.headers["user-agent"],
        success: true,
      }).catch(() => {});
      return res.json({ accessToken: secondAccess, user: second.safe });
    }

    const { built, claims } = await ownSessionClaims(user);
    const membership = await sessionMembershipFor(user, claims, verifiedMembership);

    const newAccessToken = signAccessToken({ ...claims, membership });

    const newRefreshToken = signRefresh(user, membership);

    setRefreshCookie(res, newRefreshToken);
    setAccessCookie(res, newAccessToken);

    authLogger.info("Token refresh", { userId: user._id, email: built.safe.email });
    SessionLog.create({
      userId: user._id,
      email: built.safe.email,
      role: built.roles[0],
      event: "TOKEN_REFRESH",
      ipAddress: req.ip || req.headers["x-forwarded-for"] as string,
      userAgent: req.headers["user-agent"],
      success: true,
    }).catch(() => {});

    res.json({ accessToken: newAccessToken, user: built.safe });
  } catch (err) {
    authLogger.error("Refresh failed", { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
    res.status(401).json({ error: "Invalid or expired refresh token" });
  }
});

/* ───────────────────────────────────────────────
 * COMPANY SWITCHER (Phase 4) — docs/audits/multi-workspace-login-audit.md §8.2
 * All three answer 404 FEATURE_DISABLED unless MULTI_WORKSPACE_LOGIN=true.
 * ─────────────────────────────────────────────── */
const FEATURE_DISABLED_BODY = { error: "Not found", code: "FEATURE_DISABLED" };

function companyRefusal(res: any, status: number, code: string, error: string) {
  return res.status(status).json({ error, code });
}

/**
 * The caller of a session-bound switcher route: a verified access token whose
 * membership (if any) is still live, and an active User. Answers the 401/403
 * itself and returns null when the caller does not check out.
 */
async function switcherCaller(req: any, res: any): Promise<{ payload: any; user: any } | null> {
  const token = extractAccessToken(req);
  if (!token) {
    res.status(401).json({ error: "Missing token" });
    return null;
  }
  let payload: any;
  try {
    payload = verifyAccessTokenOrThrow(token);
  } catch (err: any) {
    send401ForJwtError(res, err);
    return null;
  }
  if (payload.mid && membershipSessionEnabled() && !(await verifySessionMembership(payload))) {
    res.status(401).json(MEMBERSHIP_REVOKED_BODY);
    return null;
  }
  const user: any = isValidObjectId(payload.sub) ? await User.findById(String(payload.sub)) : null;
  if (!user || isLoginDisabled(user)) {
    res.status(401).json({ error: "User not found" });
    return null;
  }
  if (!isUserActive(user)) {
    res.status(403).json({
      error: "This account has been deactivated. Please contact your administrator.",
      code: "ACCOUNT_INACTIVE",
    });
    return null;
  }
  return { payload, user };
}

/* POST /auth/select-workspace {pickToken, workspaceId} — second step of a
 * login that answered needsPick. Mints the session for that company.
 * A bad / expired pick token is a 400 PICK_EXPIRED, not a 401: the caller
 * holds no session yet, and the frontend client answers a 401 by refreshing
 * with whatever refresh cookie the browser still has. */
r.post("/select-workspace", async (req, res) => {
  try {
    if (!multiWorkspaceLoginEnabled()) return res.status(404).json(FEATURE_DISABLED_BODY);
    const { pickToken, workspaceId } = (req.body || {}) as { pickToken?: unknown; workspaceId?: unknown };

    const pick = verifyPickToken(pickToken);
    if (!pick) return companyRefusal(res, 400, "PICK_EXPIRED", "Your sign-in has expired. Please sign in again.");

    const user: any = isValidObjectId(pick.sub) ? await User.findById(pick.sub) : null;
    if (!user || isLoginDisabled(user) || !pickTokenMatchesUser(pick, user)) {
      return companyRefusal(res, 400, "PICK_EXPIRED", "Your sign-in has expired. Please sign in again.");
    }
    if (!isUserActive(user)) {
      return res.status(403).json({
        error: "This account has been deactivated. Please contact your administrator.",
        code: "ACCOUNT_INACTIVE",
      });
    }

    const target = await switchableCompany(user, workspaceId);
    if (!target) return companyRefusal(res, 403, "NOT_A_MEMBER", "You don't have access to that company.");

    const out = await issueCompanySession(req, res, user, target, "LOGIN");
    if (!out) return companyRefusal(res, 403, "WORKSPACE_INACTIVE", "That company is not available right now.");

    // The picker's "last used" hint for next time. Never isDefault.
    WorkspaceMembership.updateOne({ _id: target.membership._id }, { $set: { lastSelectedAt: new Date() } }).catch(() => {});

    res.json({ accessToken: out.accessToken, user: out.user, workspaceId: out.workspaceId });
  } catch (err) {
    authLogger.error("Select workspace failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "Server error" });
  }
});

/* POST /auth/switch-workspace {workspaceId} — move a live session to another
 * of the caller's companies: new access + refresh tokens for that membership. */
r.post("/switch-workspace", async (req, res) => {
  try {
    if (!multiWorkspaceLoginEnabled()) return res.status(404).json(FEATURE_DISABLED_BODY);
    const caller = await switcherCaller(req, res);
    if (!caller) return;
    const { payload, user } = caller;

    // SuperAdmin already picks any workspace; demo sessions and HOUSE staff
    // keep the one they have (audit 7.3).
    const why = tokenIneligibleReason(payload) || switchIneligibleReason(user);
    if (why) {
      authLogger.warn("Workspace switch refused", { userId: String(user._id), reason: why, ip: req.ip });
      return companyRefusal(res, 403, "SWITCH_NOT_ALLOWED", "This account cannot switch companies.");
    }

    const target = await switchableCompany(user, req.body?.workspaceId);
    if (!target) {
      authLogger.warn("Workspace switch refused", { userId: String(user._id), reason: "not a member", ip: req.ip });
      return companyRefusal(res, 403, "NOT_A_MEMBER", "You don't have access to that company.");
    }

    const out = await issueCompanySession(req, res, user, target, "WORKSPACE_SWITCH");
    if (!out) return companyRefusal(res, 403, "WORKSPACE_INACTIVE", "That company is not available right now.");

    res.json({ accessToken: out.accessToken, user: out.user, workspaceId: out.workspaceId });
  } catch (err) {
    authLogger.error("Switch workspace failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "Server error" });
  }
});

/* GET /auth/my-companies — the caller's switchable companies (ACTIVE
 * memberships), with the current one marked. The frontend renders a switcher
 * only when this lists two or more. */
r.get("/my-companies", async (req, res) => {
  try {
    if (!multiWorkspaceLoginEnabled()) return res.json({ enabled: false, companies: [], currentWorkspaceId: null });
    const caller = await switcherCaller(req, res);
    if (!caller) return;
    const { payload, user } = caller;
    if (tokenIneligibleReason(payload)) return res.json({ enabled: true, companies: [], currentWorkspaceId: null });

    const list = await switchableCompanies(user);
    // A legacy token (no wsid) is in the User's own company.
    const current =
      (payload.wsid && String(payload.wsid)) ||
      (list.find((c: SwitchableCompany) => isOwnCompany(c.membership, user))?.workspace._id?.toString() ?? null);
    const companies = await Promise.all(list.map((c) => companyCard(c, current)));
    res.json({ enabled: true, companies, currentWorkspaceId: current });
  } catch (err) {
    authLogger.error("My companies failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "Server error" });
  }
});

/* ───────────────────────────────────────────────
 * CURRENT USER
 * ─────────────────────────────────────────────── */
r.get("/me", async (req, res) => {
  try {
    const token = extractAccessToken(req);
    if (!token) return res.status(401).json({ error: "Missing token" });

    let payload: any;
    try {
      payload = verifyAccessTokenOrThrow(token);
    } catch (err: any) {
      return send401ForJwtError(res, err);
    }

    // NOTE: pre-auth lookup, workspace not yet available
    const user: any = await User.findById(payload.sub);
    if (!user) return res.status(404).json({ error: "User not found" });

    let { safe } = await buildAuthSafeUser(user);

    // Resolve workspace (best-effort — never block /me on workspace lookup failure)
    let workspaceData = null;
    let setupProgressData = null;

    // Membership session: the token's workspace, once the membership is re-checked.
    const membershipSession = !!payload.wsid && membershipSessionEnabled();
    if (membershipSession && !(await verifySessionMembership(payload))) {
      return res.status(401).json(MEMBERSHIP_REVOKED_BODY);
    }

    // Company switcher Phase 4: in a SECOND company the session user carries
    // that company's identity, roles and flags, as the token does.
    if (membershipSession && multiWorkspaceLoginEnabled() && !switchIneligibleReason(user)) {
      const m: any = await WorkspaceMembership.findById(String(payload.mid)).lean();
      if (m && !isOwnCompany(m, user)) {
        const ws: any = await CustomerWorkspace.findById(m.workspaceId).select("_id customerId status").lean();
        if (ws) safe = overlaySecondCompany(safe, m, ws);
      }
    }

    try {
      // Legacy token: shared resolver (middleware/requireWorkspace.ts) — same customer-first
      // branching requireWorkspace uses for every other authenticated request.
      // Previously this did a bare findById(user.workspaceId), which returns
      // the WRONG workspace for any customer whose User.workspaceId is stale
      // (still pointing at HOUSE from the promote-customer flow) instead of
      // resolving via their customerId like everywhere else does.
      // allowedDomains is selected so the frontend has a real (non-email, non-
      // generic) fallback to display when companyName is empty — see
      // resolveDisplayName in MyProfileCustomer.tsx.
      const select =
        "_id customerId slug companyName companyLogo companyLogoKey plan status source tenantType config onboardingStep trialEndsAt allowedDomains";
      const ws: any = membershipSession
        ? await CustomerWorkspace.findById(String(payload.wsid)).select(select).lean()
        : await resolveWorkspaceForUser(user, select);

      if (ws) {
        const logoKey = (ws as any).companyLogoKey as string | undefined;
        if (logoKey) {
          try {
            (ws as any).companyLogo = await signLogoUrl(logoKey);
          } catch (signErr) {
            console.error("[/auth/me] signLogoUrl failed:", signErr);
            (ws as any).companyLogo = "";
          }
        } else {
          (ws as any).companyLogo = "";
        }
        workspaceData = ws;

        // Only fetch setupProgress for SaaS HRMS tenants
        if ((ws as any).tenantType === "SAAS_HRMS") {
          const progress = await TenantSetupProgress.findOne({ workspaceId: ws._id }).lean();
          if (progress) {
            // Convert moduleProgress Map to plain object for JSON serialization
            const moduleProgressObj = (progress as any).moduleProgress instanceof Map
              ? Object.fromEntries((progress as any).moduleProgress)
              : (progress as any).moduleProgress || {};
            setupProgressData = {
              ...progress,
              moduleProgress: moduleProgressObj,
            };
          }
        }
      }
    } catch (err) {
      // Defensive: never block /me on workspace/progress fetch errors.
      console.error("[/auth/me] workspace/progress lookup failed:", err);
    }

    res.json({
      user: safe,
      workspace: workspaceData,
      setupProgress: setupProgressData,
    });
  } catch (err) {
    authLogger.error("Me endpoint error", { error: err instanceof Error ? err.message : String(err) });
    res.status(401).json({ error: "Invalid token" });
  }
});

/* ───────────────────────────────────────────────
 * CHANGE PASSWORD (self-service)
 * ─────────────────────────────────────────────── */
r.post("/change-password", async (req, res) => {
  try {
    const token = extractAccessToken(req);
    if (!token) return res.status(401).json({ error: "Missing token" });

    let payload: any;
    try {
      payload = verifyAccessTokenOrThrow(token);
    } catch (err: any) {
      return send401ForJwtError(res, err);
    }

    // NOTE: pre-auth lookup, workspace not yet available
    const user: any = await User.findById(payload.sub);
    if (!user) return res.status(404).json({ error: "User not found" });

    const { currentPassword, newPassword } = req.body || {};
    if (
      !currentPassword ||
      typeof currentPassword !== "string" ||
      !newPassword ||
      typeof newPassword !== "string"
    ) {
      return res.status(400).json({ error: "Current password and new password are required" });
    }

    if (newPassword.length < 8) {
      return res.status(400).json({ error: "New password must be at least 8 characters" });
    }

    if (!user.passwordHash) {
      return res.status(400).json({
        error: "Your account does not have a password set yet. Contact HR / Admin.",
      });
    }

    const ok = await bcrypt.compare(currentPassword, user.passwordHash);
    if (!ok) return res.status(400).json({ error: "Current password is incorrect" });

    user.passwordHash = await bcrypt.hash(newPassword, 12);
    user.tempPassword = false; // the person chose this one
    await user.save();

    res.json({ message: "Password updated successfully" });
  } catch (err: any) {
    authLogger.error("Change password error", { error: err?.message, stack: err?.stack });
    res.status(500).json({ error: "Failed to update password", detail: err?.message });
  }
});

/* ───────────────────────────────────────────────
 * ADMIN RESET PASSWORD — REMOVED (2026-07).
 * Was POST /admin/reset-password: looked up the target user by email with
 * NO workspace/tenant filter, gated only by isHrOrAdmin (which admitted
 * plain STAFF), never checked the caller's own password, returned the
 * plaintext new password in the response body, and auto-created a User
 * with a guessed workspaceId on a miss. Any HR/Admin/Staff in any
 * workspace could take over any account in any other workspace. Deleted
 * outright, not patched — see docs/audits (password-reset tenant-scoping
 * fix) for the full writeup. Every caller now uses
 * POST /api/password/admin-set (routes/password.ts), which is workspace-
 * scoped server-side from the caller's token, gated to ADMIN/SUPERADMIN/
 * HR_ADMIN only, and never echoes the password back.
 * ─────────────────────────────────────────────── */

/* ───────────────────────────────────────────────
 * FORGOT PASSWORD
 * ─────────────────────────────────────────────── */
const forgotPasswordSchema = z.object({
  email: z.string().email(),
});

r.post("/forgot-password", async (req, res) => {
  try {
    const result = forgotPasswordSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({
        error: "Validation failed",
        fields: result.error.flatten().fieldErrors,
      });
    }
    const { email } = result.data;

    const normalizedEmail = normalizeEmail(email);

    // Same account login would pick; ambiguous → treated as unknown.
    const { user } = await findUserByLoginEmail(normalizedEmail, { context: "forgot-password" });

    // Always return ok — never reveal whether the email exists, or that its
    // login is disabled (no link is issued for it either way).
    if (!user || isLoginDisabled(user)) return res.json({ ok: true });

    const resetLink = await issueSetPasswordLink(user._id, RESET_LINK_TTL_MS);

    await sendMail({
      template: "auth.forgot-password",
      to: normalizedEmail,
      subject: "Reset your Plumtrips password",
      kind: "CONFIRMATIONS",
      html: `
        <p>Hi${user.firstName ? ` ${user.firstName}` : ""},</p>
        <p>We received a request to reset your password. Click the link below to set a new password. This link expires in 1 hour.</p>
        <p><a href="${resetLink}">${resetLink}</a></p>
        <p>If you didn't request this, you can safely ignore this email.</p>
        <p>— Plumtrips</p>
      `,
    });

    res.json({ ok: true });
  } catch (err: any) {
    authLogger.error("Forgot password error", { error: err?.message, stack: err?.stack });
    res.status(500).json({ error: "Server error" });
  }
});

/* ───────────────────────────────────────────────
 * RESET PASSWORD
 * ─────────────────────────────────────────────── */
const resetPasswordSchema = z.object({
  token: z.string().min(1),
  newPassword: z.string().min(8, "Password must be at least 8 characters"),
});

r.post("/reset-password", async (req, res) => {
  try {
    const result = resetPasswordSchema.safeParse(req.body);
    if (!result.success) {
      return res.status(400).json({
        error: "Validation failed",
        fields: result.error.flatten().fieldErrors,
      });
    }
    const { token, newPassword } = result.data;

    const hash = crypto.createHash("sha256").update(token).digest("hex");

    const user: any = await User.findOne({
      resetTokenHash: hash,
      resetTokenExpiry: { $gt: new Date() },
      // a link issued before the login was disabled is dead too
      ...loginEnabledFilter(),
    });

    if (!user) {
      return res.status(400).json({ error: "Invalid or expired reset token" });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 12);
    user.tempPassword = false; // the person chose this one
    user.resetTokenHash = undefined;
    user.resetTokenExpiry = undefined;
    await user.save();

    // Signed in straight away, through /login's own path (accessToken +
    // refresh cookie, or the company pick). When /login's gates would refuse
    // this login, just { ok: true }: the person meets that answer at /login.
    if (!(await canSignInAfterPasswordSet(user))) return res.json({ ok: true, signedIn: false });
    const session: any = await issuePasswordSession(req, res, user, "PASSWORD_SET");
    res.json({ ok: true, signedIn: !!session.accessToken, ...session });
  } catch (err: any) {
    authLogger.error("Reset password error", { error: err?.message, stack: err?.stack });
    res.status(500).json({ error: "Server error" });
  }
});

/* ───────────────────────────────────────────────
 * LOGOUT
 * ─────────────────────────────────────────────── */
r.post("/logout", (_req, res) => {
  clearRefreshCookie(res);
  clearStaleRefreshCookies(res);
  clearAccessCookie(res);
  res.json({ ok: true });
});

/* ───────────────────────────────────────────────
 * CLEAR SESSION (escape hatch for stuck sessions)
 * ─────────────────────────────────────────────── */
r.get("/clear-session", (_req, res) => {
  clearRefreshCookie(res);
  clearAccessCookie(res);
  res.json({ ok: true, message: "Session cleared" });
});

export default r;
