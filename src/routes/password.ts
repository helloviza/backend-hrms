// apps/backend/src/routes/password.ts
import { Router } from "express";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import User from "../models/User.js";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { requireAuth } from "../middleware/auth.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { findUserByLoginEmail } from "../utils/loginEmailLookup.js";
import { isLoginDisabled } from "../utils/loginDisabled.js";
import { isHouseSuperAdmin, signInCompaniesOf, MULTI_COMPANY_SELF_SERVICE_ONLY, type SignInCompany } from "../services/signInCompanies.js";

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

function validatePassword(pw: string): string | null {
  if (!pw || typeof pw !== "string") return "Password is required";
  if (pw.length < 8) return "Password must be at least 8 characters long";
  // You can add more rules (numbers/special chars) later if you want.
  return null;
}

// No dedicated audit model/collection exists in this codebase — the generic
// audit(tag) middleware (middleware/audit.ts) is a no-op stub that logs
// nothing anywhere it's used (separate finding, not fixed here). The one
// REAL, working persistence pattern already in production is a raw insert
// into the "workspaceauditlogs" collection (see routes/leaves.ts and
// workers/leaveAccrual.worker.ts). Reused here rather than inventing a new
// mechanism or silently leaving this unlogged.
async function writePasswordResetAudit(entry: {
  actorId: string;
  actorEmail?: string;
  targetUserId: string;
  targetEmail?: string;
  workspaceId: string;
  crossTenant: boolean;
  /** A person of several companies: every company the new password opens. */
  companies?: SignInCompany[];
}) {
  try {
    const auditLogCollection = mongoose.connection.collection("workspaceauditlogs");
    await auditLogCollection.insertOne({
      workspaceId: entry.workspaceId,
      event: "ADMIN_PASSWORD_RESET",
      runAt: new Date(),
      triggeredBy: entry.actorEmail || entry.actorId,
      status: "SUCCESS",
      details: {
        actorId: entry.actorId,
        actorEmail: entry.actorEmail || null,
        targetUserId: entry.targetUserId,
        targetEmail: entry.targetEmail || null,
        crossTenant: entry.crossTenant,
        ...(entry.companies ? { companies: entry.companies } : {}),
      },
    });
  } catch (err) {
    // Audit failure must never block or silently mask the reset from the
    // caller's perspective, but it must be loud in the server logs.
    console.error("[password] failed to write admin-reset audit record", err);
  }
}

/* -------------------------------------------------------------------------- */
/* POST /api/password/change  (self-service)                                  */
/* -------------------------------------------------------------------------- */

router.post("/change", requireAuth, async (req: any, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body as {
      currentPassword?: string;
      newPassword?: string;
    };

    if (!currentPassword || !newPassword) {
      return res
        .status(400)
        .json({ error: "Current password and new password are required" });
    }

    const pwError = validatePassword(newPassword);
    if (pwError) {
      return res.status(400).json({ error: pwError });
    }

    const userId = req.user?._id || req.user?.id || req.user?.sub;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorised" });
    }

    // Self password change — find by userId only (no workspace check needed)
    const user = await User.findById(userId).exec();
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    const ok = await bcrypt.compare(currentPassword, (user as any).passwordHash);
    if (!ok) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }

    const hash = await bcrypt.hash(newPassword, 10);
    (user as any).passwordHash = hash;
    (user as any).tempPassword = false; // the person chose this one
    await user.save();

    return res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});


/* -------------------------------------------------------------------------- */
/* POST /api/password/admin-set                                               */
/*                                                                            */
/* HR/Admin/HR_ADMIN: a user of their own workspace only (requireWorkspace,   */
/* from their token). Refused (409) for a person who signs in to more than    */
/* one company: one password opens all of them (services/signInCompanies.ts). */
/*                                                                            */
/* HOUSE SuperAdmin (SUPERADMIN role + a HOUSE account, 2026-12-23): may set  */
/* ANY user's password, found by userId or email in any company;               */
/* targetWorkspaceId is optional and, when given, only narrows the lookup.    */
/* For a person of several companies the first call answers 409               */
/* MULTI_COMPANY_CONFIRM_REQUIRED with the companies and changes nothing (it  */
/* was a 200 until 2026-12-23, which stale clients took as success); the call */
/* repeated with                                                              */
/* confirmMultiCompany: true sets it.                                         */
/*                                                                            */
/* Any other SuperAdmin keeps the old rule: explicit targetWorkspaceId, a     */
/* user whose home is that workspace, and the 409 for several companies.      */
/* Never an inherited side effect of requireWorkspace's generic SUPERADMIN    */
/* body/query/header bypass, which this route does not trust.                 */
/* -------------------------------------------------------------------------- */

/** HOUSE SuperAdmin lookup: by userId, or by email across every company.
 *  With targetWorkspaceId the user must belong to it (home workspace, or a
 *  membership there that is not REMOVED). Several accounts matching the email
 *  on the deciding field is refused, never guessed. */
async function findAnyUser(
  { userId, email, workspaceId }: { userId?: string; email?: string; workspaceId?: mongoose.Types.ObjectId | null },
): Promise<{ user: any | null; ambiguous?: boolean }> {
  const belongs = async (u: any) => {
    if (!workspaceId) return true;
    if (String(u.workspaceId || "") === String(workspaceId)) return true;
    return !!(await WorkspaceMembership.exists({ userId: u._id, workspaceId, status: { $ne: "REMOVED" } }));
  };
  if (userId) {
    if (!mongoose.isValidObjectId(userId)) return { user: null };
    const u = await User.findById(userId).exec();
    return { user: u && (await belongs(u)) ? u : null };
  }
  // Login's order (utils/loginEmailLookup.ts): email, then officialEmail,
  // then personalEmail — the first field with a match decides, so it is the
  // account that signs in with this email. Two accounts on that field: refused.
  const e = String(email || "").trim().toLowerCase();
  if (!e) return { user: null };
  for (const field of ["email", "officialEmail", "personalEmail"] as const) {
    const inScope: any[] = [];
    for (const u of await User.find({ [field]: e }).limit(10).exec()) if (await belongs(u)) inScope.push(u);
    if (inScope.length > 1) return { user: null, ambiguous: true };
    if (inScope.length === 1) return { user: inScope[0] };
  }
  return { user: null };
}

router.post("/admin-set", requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isHrmsAdmin(req.user)) {
      return res
        .status(403)
        .json({ error: "Only HR/Admin can set passwords for other users" });
    }

    const { userId, email, newPassword, targetWorkspaceId, confirmMultiCompany } = req.body as {
      userId?: string;
      email?: string;
      newPassword?: string;
      targetWorkspaceId?: string;
      confirmMultiCompany?: boolean;
    };

    if (!userId && !email) {
      return res.status(400).json({ error: "userId or email is required" });
    }

    const pwError = validatePassword(newPassword || "");
    if (pwError) {
      return res.status(400).json({ error: pwError });
    }

    const actorIsSuperAdmin = isSuperAdmin(req);
    const actorIsHouseSuperAdmin = actorIsSuperAdmin && (await isHouseSuperAdmin(req));
    let effectiveWorkspaceId: mongoose.Types.ObjectId | null = null;
    let crossTenant = false;

    // An explicit target workspace must be a real, ACTIVE one.
    if (actorIsSuperAdmin && targetWorkspaceId) {
      const targetWs = mongoose.isValidObjectId(targetWorkspaceId)
        ? await CustomerWorkspace.findOne({ _id: targetWorkspaceId, status: "ACTIVE" }).select("_id").lean()
        : null;
      if (!targetWs) {
        return res.status(404).json({ error: "targetWorkspaceId is not a valid, active workspace" });
      }
      effectiveWorkspaceId = targetWs._id as mongoose.Types.ObjectId;
    }

    let user: any = null;
    if (actorIsHouseSuperAdmin) {
      const found = await findAnyUser({ userId, email, workspaceId: effectiveWorkspaceId });
      if (found.ambiguous) {
        return res.status(409).json({
          error: "More than one account matches this email. Reset it by user id, or name the company (targetWorkspaceId).",
          code: "AMBIGUOUS_USER",
        });
      }
      user = found.user;
      crossTenant = true; // logged as cross-tenant, like every SuperAdmin reset
    } else {
      if (actorIsSuperAdmin) {
        // Not a HOUSE account: the old rule — explicit target only. Do NOT
        // fall back to req.workspaceObjectId, which for a SUPERADMIN can be a
        // side effect of requireWorkspace's body/query/header bypass.
        if (!effectiveWorkspaceId) {
          return res.status(400).json({
            error: "SUPERADMIN must supply targetWorkspaceId explicitly to reset a password.",
          });
        }
        crossTenant = true;
      } else {
        // HR/Admin/HR_ADMIN: strictly the caller's own workspace, resolved
        // server-side by requireWorkspace from their token. targetWorkspaceId
        // in the body is ignored outright — no exceptions.
        effectiveWorkspaceId = req.workspaceObjectId;
      }
      // By email: the same email → officialEmail → personalEmail order as
      // login, inside the target workspace; an ambiguous match is a 404.
      user = userId
        ? await User.findOne({ _id: userId, workspaceId: effectiveWorkspaceId }).exec()
        : (
            await findUserByLoginEmail(String(email).toLowerCase(), {
              scope: { workspaceId: effectiveWorkspaceId },
              context: "password-admin-set",
            })
          ).user;
    }

    // A disabled login (utils/loginDisabled.ts) cannot be given a password —
    // same reply as a user that is not there.
    if (!user || isLoginDisabled(user)) {
      return res.status(404).json({ error: "User not found in the target workspace" });
    }

    // One password opens every company the person signs in to (ACTIVE
    // memberships in ACTIVE companies). A company admin may not set it for a
    // person of several; a HOUSE SuperAdmin may, after confirming the list.
    const companies = await signInCompaniesOf(user._id);
    if (companies.length > 1) {
      if (!actorIsHouseSuperAdmin) return res.status(409).json(MULTI_COMPANY_SELF_SERVICE_ONLY);
      if (confirmMultiCompany !== true) {
        // 409, never 2xx: nothing was set, and a client that only checks the
        // status (a stale tab, a script) must not read this as success — a
        // pre-release tab did exactly that with the old 200 reply (2026-12-23).
        // The body still carries confirmationRequired + companies for the
        // confirm dialog; lib/api.ts throwApiError keeps code and companies.
        const message = `This person signs in to ${companies.length} companies. The new password will apply to all of them.`;
        return res.status(409).json({
          ok: false,
          error: message,
          confirmationRequired: true,
          code: "MULTI_COMPANY_CONFIRM_REQUIRED",
          message,
          userId: String(user._id),
          email: user.email,
          companies,
        });
      }
    }

    const hash = await bcrypt.hash(String(newPassword), 10);
    (user as any).passwordHash = hash;
    await user.save();

    await writePasswordResetAudit({
      actorId: String(req.user?._id || req.user?.id || req.user?.sub || ""),
      actorEmail: req.user?.email,
      targetUserId: String(user._id),
      targetEmail: (user as any).email,
      workspaceId: String(effectiveWorkspaceId || user.workspaceId || ""),
      crossTenant,
      companies: companies.length > 1 ? companies : undefined,
    });

    // Never echo the new password back.
    return res.json({ ok: true, userId: String(user._id), ...(companies.length > 1 ? { companies } : {}) });
  } catch (err) {
    next(err);
  }
});

export default router;
