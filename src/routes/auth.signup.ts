// apps/backend/src/routes/auth.signup.ts
import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import crypto from "crypto";
import { z } from "zod";
import mongoose from "mongoose";

import User from "../models/User.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import WorkspaceInvite from "../models/WorkspaceInvite.js";
import { INVITABLE_ROLES, SUPERADMIN_ONLY_INVITE_ROLES } from "./workspace.invites.js";
import { requireAuth } from "../middleware/auth.js";
import { resolveWorkspaceForUser } from "../middleware/requireWorkspace.js";
import { sendWelcomeEmail, sendEmailVerification } from "../services/email.service.js";
import { seedTaskAutomations } from "../services/taskAutomationSeed.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";
import CustomerMember from "../models/CustomerMember.js";
import { ensureMemberTravellerIdLogged } from "../utils/travelerId.js";
import { linkLoginToUnlinkedProfileSafe } from "../services/travellerProfileLink.js";
import SessionLog from "../models/SessionLog.js";
import { issuePasswordSession, canSignInAfterPasswordSet } from "./auth.js";

const r = Router();

/* ───────────────────────────────────────────────
 * Constants
 * ─────────────────────────────────────────────── */
const ACCESS_EXPIRES_IN = "30m";
const REFRESH_EXPIRES_IN = "7d";

/* ───────────────────────────────────────────────
 * Helpers
 * ─────────────────────────────────────────────── */
function safeEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}

function normalizeEmail(email: string): string {
  return String(email || "").trim().toLowerCase();
}

function normalizeRoles(roles: string[] = []): string[] {
  return roles
    .map((r) => String(r).trim().toUpperCase())
    .filter(Boolean)
    .map((r) => (r === "SUPER_ADMIN" ? "SUPERADMIN" : r));
}

function slugify(str: string): string {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function signAccessToken(params: {
  userId: string;
  email: string;
  roles: string[];
  customerId?: string | null;
  businessId?: string | null;
}): string {
  const payload: any = {
    sub: String(params.userId),
    roles: normalizeRoles(params.roles || []),
    email: normalizeEmail(params.email || ""),
  };
  if (params.customerId) payload.customerId = String(params.customerId);
  if (params.businessId) payload.businessId = String(params.businessId);
  return jwt.sign(payload, safeEnv("JWT_SECRET"), { expiresIn: ACCESS_EXPIRES_IN });
}

function signRefresh(user: any): string {
  return jwt.sign({ sub: String(user._id) }, safeEnv("JWT_REFRESH_SECRET"), {
    expiresIn: REFRESH_EXPIRES_IN,
  });
}

function frontendOrigin(): string {
  return String(process.env.FRONTEND_ORIGIN || "http://localhost:5173").replace(/\/$/, "");
}

/* ───────────────────────────────────────────────
 * Validation schemas
 * ─────────────────────────────────────────────── */
const SignupSchema = z.object({
  companyName: z.string().min(2, "Company name is required"),
  industry: z.string().optional(),
  employeeCount: z.string().optional(),
  adminName: z.string().min(1, "Admin name is required"),
  email: z.string().email("Valid email is required"),
  phone: z.string().optional(),
  password: z.string().min(8, "Password must be at least 8 characters"),
});

const AcceptInviteSchema = z.object({
  token: z.string().min(1, "Invite token is required"),
  name: z.string().min(1, "Name is required"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  phone: z.string().optional(),
});

/* ───────────────────────────────────────────────
 * POST /signup
 * ─────────────────────────────────────────────── */
r.post("/signup", async (req, res) => {
  try {
    const parse = SignupSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({ error: "Validation failed", details: parse.error.flatten() });
    }

    const { companyName, industry, employeeCount, adminName, email, phone, password } = parse.data;
    const normalizedEmail = normalizeEmail(email);

    // 1. Check email uniqueness
    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }

    // 2. Generate customerId: slugify(companyName) + '-' + 6 random hex chars
    const customerId =
      slugify(companyName) + "-" + crypto.randomBytes(3).toString("hex");

    // 3. Resolve default features for trial plan
    const features = CustomerWorkspace.getDefaultFeaturesForPlan("trial");

    // 4. Create CustomerWorkspace
    const trialEndsAt = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
    const workspace = await CustomerWorkspace.create({
      customerId,
      companyName,
      industry: industry || undefined,
      employeeCount: employeeCount || undefined,
      status: "ACTIVE",
      plan: "trial",
      trialEndsAt,
      onboardingStep: "registered",
      accessMode: "INVITE_ONLY",
      config: {
        features,
      },
    });

    // Seed default task automations for this workspace
    seedTaskAutomations(workspace._id.toString()).catch(() => {});

    // 5. Create admin User
    const passwordHash = bcrypt.hashSync(password, 10);
    const user = await User.create({
      workspaceId: workspace._id,
      roles: ["WORKSPACE_ADMIN"],
      name: adminName,
      email: normalizedEmail,
      phone: phone || undefined,
      passwordHash,
      status: "ACTIVE",
    });
    await syncMembershipFromUser(user._id, { source: "auth.signup:register" });

    // 6. Generate email verification token (24h expiry)
    const emailVerificationToken = crypto.randomBytes(32).toString("hex");
    const emailVerificationExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
    workspace.emailVerificationToken = emailVerificationToken;
    workspace.emailVerificationExpiry = emailVerificationExpiry;
    await workspace.save();

    // 7. Send welcome email (non-blocking — errors are swallowed inside sendWelcomeEmail)
    const verifyUrl = `${frontendOrigin()}/verify-email?token=${emailVerificationToken}`;
    sendWelcomeEmail(normalizedEmail, {
      adminName,
      companyName,
      verifyUrl,
    }).catch(() => {
      // already swallowed by email.service safeSend, but belt-and-suspenders
    });

    // 8. Sign JWT access + refresh tokens
    const token = signAccessToken({
      userId: String(user._id),
      email: normalizedEmail,
      roles: ["WORKSPACE_ADMIN"],
      customerId: workspace.customerId,
      businessId: workspace.customerId,
    });
    const refreshToken = signRefresh(user);

    // 9. Return response
    return res.status(201).json({
      success: true,
      token,
      refreshToken,
      workspace: {
        id: String(workspace._id),
        customerId: workspace.customerId,
        companyName: workspace.companyName,
        plan: workspace.plan,
        onboardingStep: workspace.onboardingStep,
      },
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        role: "WORKSPACE_ADMIN",
      },
    });
  } catch (err: any) {
    console.error("[auth.signup] POST /signup error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/* ───────────────────────────────────────────────
 * GET /verify-email?token=XXX
 * ─────────────────────────────────────────────── */
r.get("/verify-email", async (req, res) => {
  try {
    const token = String(req.query.token || "").trim();
    if (!token) {
      return res.status(400).json({ error: "Missing verification token." });
    }

    const workspace = await CustomerWorkspace.findOne({
      emailVerificationToken: token,
      emailVerificationExpiry: { $gt: new Date() },
    });

    if (!workspace) {
      return res
        .status(400)
        .json({ error: "Verification token is invalid or has expired." });
    }

    workspace.isEmailVerified = true;
    workspace.emailVerificationToken = undefined;
    workspace.emailVerificationExpiry = undefined;
    await workspace.save();

    return res.json({ success: true, message: "Email verified successfully." });
  } catch (err: any) {
    console.error("[auth.signup] GET /verify-email error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/* ───────────────────────────────────────────────
 * POST /resend-verification  (authenticated)
 * ─────────────────────────────────────────────── */
r.post("/resend-verification", requireAuth, async (req: any, res) => {
  try {
    const userId = req.user?.sub || req.user?._id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: "User not found." });
    }

    // Same hand-rolled findById(user.workspaceId) drift that caused the
    // /auth/me bug — resolve the correct _id via the shared customer-first
    // resolver, then re-fetch a mutable (non-lean) document for the .save()
    // below (the shared resolver always returns .lean() plain objects).
    const resolvedWs: any = await resolveWorkspaceForUser(user, "_id");
    if (!resolvedWs) {
      return res.status(404).json({ error: "Workspace not found." });
    }
    const workspace = await CustomerWorkspace.findById(resolvedWs._id);
    if (!workspace) {
      return res.status(404).json({ error: "Workspace not found." });
    }

    if (workspace.isEmailVerified) {
      return res.status(400).json({ error: "Email is already verified." });
    }

    // Regenerate token + expiry
    const emailVerificationToken = crypto.randomBytes(32).toString("hex");
    const emailVerificationExpiry = new Date(Date.now() + 24 * 60 * 60 * 1000);
    workspace.emailVerificationToken = emailVerificationToken;
    workspace.emailVerificationExpiry = emailVerificationExpiry;
    await workspace.save();

    const verifyUrl = `${frontendOrigin()}/verify-email?token=${emailVerificationToken}`;
    sendEmailVerification(user.email, {
      name: user.name || user.email,
      verifyUrl,
    }).catch(() => {});

    return res.json({ success: true, message: "Verification email resent." });
  } catch (err: any) {
    console.error("[auth.signup] POST /resend-verification error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/* ───────────────────────────────────────────────
 * GET /invite-preview?token=XXX  (public)
 * ─────────────────────────────────────────────── */
r.get("/invite-preview", async (req, res) => {
  try {
    const token = String(req.query.token || "").trim();
    if (!token) {
      return res.status(400).json({ error: "Missing invite token." });
    }

    // "accepted" too, so a person whose first accept never signed them in can
    // finish on the same link (POST /accept-invite decides whether they may).
    const invite = await WorkspaceInvite.findOne({
      token,
      status: { $in: ["pending", "accepted"] },
      expiresAt: { $gt: new Date() },
    });

    if (!invite) {
      return res.status(404).json({ error: "Invite not found, already used, or expired." });
    }

    const workspace = await CustomerWorkspace.findById(invite.workspaceId).select(
      "companyName status",
    );
    if (!workspace || workspace.status !== "ACTIVE") {
      return res.status(404).json({ error: "Workspace not found or inactive." });
    }

    const inviter = await User.findById(invite.invitedBy).select("name email");
    const inviterName = inviter?.name || inviter?.email || "Someone";

    return res.json({
      companyName: workspace.companyName,
      inviterName,
      role: invite.role,
      expiresAt: invite.expiresAt,
      accepted: invite.status === "accepted",
      // the address the link was emailed to: the holder already knows it
      email: invite.email,
    });
  } catch (err: any) {
    console.error("[auth.signup] GET /invite-preview error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

/**
 * The company member row for a /join login (audit §23.1 I-2). Paths A–E
 * (User Creation, the Permissions invite, a traveller's login) write it when
 * they make the login; /join only wrote the User, so the person was a weaker
 * member until a later sign-in filled it in. Now the accept writes it too:
 *   - role: APPROVER for an APPROVER invite, else REQUESTER (EMPLOYEE, MANAGER,
 *     HR, ADMIN and REQUESTER invites all raise requests; a Workspace Leader is
 *     never invited this way)
 *   - the login gets the company's customerId / businessId, as /login does
 *   - a traveller id, as every member writer does
 * A CSTEP workspace is left as it is (returns false): its Team-tab people are
 * set up the way they always were.
 */
export async function writeJoinMember(p: { workspace: any; user: any; inviteRole: string }): Promise<boolean> {
  const ws = p.workspace;
  const customerId = String(ws?.customerId || "").trim();
  if (!customerId || ws?.config?.features?.cstepEnabled === true) return false;
  const email = normalizeEmail(p.user?.email);
  if (!email) return false;
  const role = String(p.inviteRole || "").toUpperCase() === "APPROVER" ? "APPROVER" : "REQUESTER";
  const name = String(p.user?.name || "").trim();

  // As the Permissions invite does: the invite's role, active. A row already
  // there (a roster entry made before the login) is updated, not duplicated,
  // and keeps its traveller id. (Every sign-in re-derives the role from the
  // login's roles anyway — auth.ts ensureWorkspaceAndLeader.)
  const $set: Record<string, any> = { role, isActive: true };
  if (name) $set.name = name;
  try {
    await CustomerMember.updateOne(
      { customerId, email },
      { $set, $setOnInsert: { invitedAt: new Date(), createdBy: "auth.signup:invite-accept" } },
      { upsert: true },
    );
  } catch (err: any) {
    if (err?.code !== 11000) throw err;
    await CustomerMember.updateOne({ customerId, email }, { $set });
  }
  const row: any = await CustomerMember.findOne({ customerId, email }).select("_id travelerId").lean();
  if (row && !row.travelerId) await ensureMemberTravellerIdLogged(row._id, "auth.signup:invite-accept");
  // A traveller added earlier without sign-in access: link their profile.
  await linkLoginToUnlinkedProfileSafe({ workspaceId: ws?._id, customerId, email, userId: p.user._id, where: "auth.signup:invite-accept" });

  if (!p.user.customerId) {
    await User.updateOne({ _id: p.user._id }, { $set: { customerId, businessId: customerId } });
    p.user.customerId = customerId;
    p.user.businessId = customerId;
  }
  return true;
}

/**
 * Sign an invitee in straight after the accept, through /login's own session
 * path. `token` mirrors `accessToken` for callers of the old response shape.
 * Empty when /login's gates would refuse the login: the password is set and
 * the person meets that answer at /login.
 */
async function signInInvitee(req: any, res: any, invite: any, user: any) {
  if (!(await canSignInAfterPasswordSet(user))) return { signedIn: false };
  const session: any = await issuePasswordSession(req, res, user, "INVITE_ACCEPT");
  await WorkspaceInvite.updateOne({ _id: invite._id }, { $set: { sessionIssuedAt: new Date() } });
  return session.accessToken ? { signedIn: true, ...session, token: session.accessToken } : { signedIn: false, ...session };
}

/**
 * The same link, opened again after an accept that created the login. Only
 * for THE login this invite created (acceptedUserId; for an accept made before
 * that field existed, a login in the invite's workspace created within five
 * minutes of the accept). Then:
 *   - the password matches → sign in (the first answer was lost);
 *   - the login has never been signed in → the link holder (who created it)
 *     chooses the password again, then is signed in;
 *   - otherwise → already used: sign in or use Forgot password.
 * Every refusal is the same generic answer as an unknown token.
 */
async function retryAcceptedInvite(req: any, res: any, invite: any, body: { name: string; password: string; phone?: string }) {
  const used = () =>
    res.status(400).json({
      error: "This invite has already been used. Sign in with the password you chose, or use Forgot password.",
    });
  const user: any = await User.findOne({ email: normalizeEmail(invite.email) });
  if (!user) return used();
  const createdByThisInvite = invite.acceptedUserId
    ? String(invite.acceptedUserId) === String(user._id)
    : String(user.workspaceId || "") === String(invite.workspaceId) &&
      !!invite.acceptedAt &&
      !!user.createdAt &&
      Math.abs(new Date(user.createdAt).getTime() - new Date(invite.acceptedAt).getTime()) < 5 * 60_000;
  if (!createdByThisInvite) return used();

  const samePassword = !!user.passwordHash && (await bcrypt.compare(String(body.password), user.passwordHash));
  if (!samePassword) {
    const everSignedIn =
      !!invite.sessionIssuedAt || !!(await SessionLog.exists({ userId: user._id, event: "LOGIN", success: true }));
    if (everSignedIn) return used();
    user.passwordHash = bcrypt.hashSync(String(body.password), 10);
    user.tempPassword = false;
    if (!String(user.name || "").trim() && body.name) user.name = body.name;
    if (!user.phone && body.phone) user.phone = body.phone;
    await user.save();
  }
  if (!invite.acceptedUserId) await WorkspaceInvite.updateOne({ _id: invite._id }, { $set: { acceptedUserId: user._id } });
  // A login made by an accept before the member row was written gets it now.
  const ws: any = await CustomerWorkspace.findById(invite.workspaceId).select("customerId config.features.cstepEnabled").lean();
  await writeJoinMember({ workspace: ws, user, inviteRole: String(invite.role || "") });

  const session = await signInInvitee(req, res, invite, user);
  if (!(session as any).signedIn && !(session as any).needsPick) return used();
  return res.json({ success: true, retried: true, role: invite.role, ...session });
}

/* ───────────────────────────────────────────────
 * POST /accept-invite  (public)
 * ─────────────────────────────────────────────── */
r.post("/accept-invite", async (req, res) => {
  try {
    const parse = AcceptInviteSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({ error: "Validation failed", details: parse.error.flatten() });
    }

    const { token, name, password, phone } = parse.data;

    // 1. Find the non-expired invite. "accepted" is looked at too: a person
    // whose accept created the login but who never got signed in (the page
    // used to read the wrong token field and show "No token received") can
    // come back to the same link — see retryAcceptedInvite.
    const invite = await WorkspaceInvite.findOne({
      token,
      status: { $in: ["pending", "accepted"] },
      expiresAt: { $gt: new Date() },
    });

    if (!invite) {
      return res
        .status(400)
        .json({ error: "Invite token is invalid, already used, or expired." });
    }
    if (invite.status === "accepted") {
      return retryAcceptedInvite(req, res, invite, { name, password, phone });
    }

    // 2. Check workspace is ACTIVE
    const workspace = await CustomerWorkspace.findById(invite.workspaceId);
    if (!workspace || workspace.status !== "ACTIVE") {
      return res.status(400).json({ error: "Workspace is not active." });
    }

    // 2b. The new login gets roles: [invite.role] verbatim — refuse any role an
    // invite may not confer (an invite stored before the /send allow-list
    // could carry SUPERADMIN).
    const inviteRole = String(invite.role || "").toUpperCase();
    if (!INVITABLE_ROLES.has(inviteRole)) {
      console.warn("[auth.signup] accept-invite refused: role not invitable", {
        inviteId: String(invite._id),
        role: inviteRole,
      });
      return res
        .status(400)
        .json({ error: "Invite token is invalid, already used, or expired." });
    }
    // ADMIN / HR reach beyond the workspace (see SUPERADMIN_ONLY_INVITE_ROLES):
    // honour such an invite only if a SuperAdmin sent it. Covers invites a
    // tenant admin sent before /send started refusing them.
    if (SUPERADMIN_ONLY_INVITE_ROLES.has(inviteRole)) {
      const inviter: any = mongoose.isValidObjectId(String(invite.invitedBy))
        ? await User.findById(invite.invitedBy).select("roles").lean()
        : null;
      const inviterRoles = (Array.isArray(inviter?.roles) ? inviter.roles : []).map((r: unknown) =>
        String(r).toUpperCase().replace(/[\s\-_]/g, ""),
      );
      if (!inviterRoles.includes("SUPERADMIN")) {
        console.warn("[auth.signup] accept-invite refused: ADMIN/HR invite not sent by a SuperAdmin", {
          inviteId: String(invite._id),
          role: inviteRole,
        });
        return res
          .status(400)
          .json({ error: "Invite token is invalid, already used, or expired." });
      }
    }

    // 3. This path only ever CREATES a login — an existing account is never
    // touched (its password is not set here). Same answer whoever owns the
    // email, so the link is not an account-existence oracle.
    const normalizedEmail = normalizeEmail(invite.email);
    const existingUser = await User.findOne({
      $or: [
        { email: normalizedEmail },
        { officialEmail: normalizedEmail },
        { personalEmail: normalizedEmail },
      ],
    });
    if (existingUser) {
      return res.status(409).json({
        error: "This invite can't be used to create a new login. If you already have a Plumbox login, sign in instead.",
      });
    }

    // 3b. Claim the invite atomically, so one token creates at most one login.
    const claimed = await WorkspaceInvite.findOneAndUpdate(
      { _id: invite._id, status: "pending" },
      { $set: { status: "accepted", acceptedAt: new Date() } },
    );
    if (!claimed) {
      return res
        .status(400)
        .json({ error: "Invite token is invalid, already used, or expired." });
    }

    // 4. Create User
    const passwordHash = bcrypt.hashSync(password, 10);
    let user;
    try {
      user = await User.create({
        workspaceId: workspace._id,
        roles: [inviteRole],
        name,
        email: normalizedEmail,
        phone: phone || undefined,
        passwordHash,
        status: "ACTIVE",
      });
    } catch (createErr) {
      // No login was made — give the invite back so the link still works.
      await WorkspaceInvite.updateOne(
        { _id: invite._id, status: "accepted" },
        { $set: { status: "pending" }, $unset: { acceptedAt: 1 } },
      );
      throw createErr;
    }
    // The member row first, so the membership sync and the sign-in see it.
    await writeJoinMember({ workspace, user, inviteRole });
    await syncMembershipFromUser(user._id, { source: "auth.signup:invite-accept" });
    await WorkspaceInvite.updateOne({ _id: invite._id }, { $set: { acceptedUserId: user._id } });

    // 6. Sign the person in exactly as /login would (refresh cookie included).
    const session = await signInInvitee(req, res, invite, user);

    return res.status(201).json({
      success: true,
      workspace: {
        id: String(workspace._id),
        customerId: workspace.customerId,
        companyName: workspace.companyName,
        plan: workspace.plan,
        onboardingStep: workspace.onboardingStep,
      },
      role: invite.role,
      user: { id: String(user._id), name: user.name, email: user.email, role: invite.role },
      // accessToken + the session user (or needsPick), when sign-in is allowed
      ...session,
    });
  } catch (err: any) {
    console.error("[auth.signup] POST /accept-invite error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default r;
