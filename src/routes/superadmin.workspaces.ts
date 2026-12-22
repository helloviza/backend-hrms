import { Router } from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import Customer from "../models/Customer.js";
import User from "../models/User.js";
import WorkspaceInvite from "../models/WorkspaceInvite.js";
import { UserPermission } from "../models/UserPermission.js";
import TenantSetupProgress from "../models/TenantSetupProgress.js";
import WorkspaceFeatureAudit from "../models/WorkspaceFeatureAudit.js";
import { userNames, nameOrUnknown, SYSTEM_NAME } from "../services/actorNames.js";
import { sendMail } from "../utils/mailer.js";
import {
  buildWelcomeEmailHtml,
  buildWelcomeEmailText,
} from "../utils/saasInviteEmail.js";
import logger, { sbtLogger } from "../utils/logger.js";
import { seedTaskAutomations } from "../services/taskAutomationSeed.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";
import { ONBOARDED_WITHOUT_ACCESS_FILTER } from "../services/pendingAccess.js";
import requireAuth from "../middleware/auth.js";
import { env } from "../config/env.js";
import {
  generateSlug,
  ensureUniqueSlug,
  provisionNewTenant,
} from "../services/tenantProvisioning.js";

import flightSuppliersRouter from "./superadmin.flightSuppliers.js";
import { flightBookingRefusal } from "../services/flightSuppliers/settings.js";

const router = Router();

// All routes require authentication
router.use(requireAuth);

// SUPERADMIN role check at router level
router.use((req: any, res, next) => {
  const roles = req.user?.roles || [];
  if (!roles.includes("SUPERADMIN")) return res.status(403).json({ error: "SUPERADMIN access required" });
  next();
});

// Flight suppliers: per workspace, and the defaults for new workspaces.
router.use(flightSuppliersRouter);

/* ── Helpers ─────────────────────────────────────────────────────── */

function slugify(str: string): string {
  return str
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function generateTempPassword(length = 12): string {
  return crypto.randomBytes(Math.ceil(length * 0.75)).toString("base64").slice(0, length);
}

/**
 * The feature names PUT /features accepts: every `config.features.<name>`
 * path on the CustomerWorkspace schema, read off the schema itself so a new
 * flag is toggleable the moment it is declared there.
 */
export const WORKSPACE_FEATURE_NAMES: ReadonlySet<string> = new Set(
  Object.keys(CustomerWorkspace.schema.paths)
    .filter((p) => p.startsWith("config.features."))
    .map((p) => p.slice("config.features.".length))
    .filter((name) => name && !name.includes(".")),
);

/**
 * Flags that read ON when the key is missing: each hides something every
 * workspace had before the flag existed, so only an explicit false turns it
 * off (holidaysEnabled: the request-form Holidays tab).
 */
export const MISSING_MEANS_ON: ReadonlySet<string> = new Set(["holidaysEnabled"]);

/**
 * A workspace's features as stored, one boolean per schema flag: a key missing
 * from the document is false — the way every backend gate reads the lean
 * workspace — never the schema default (approvalFlowEnabled defaults to true).
 * A MISSING_MEANS_ON flag reads true unless stored false.
 */
function storedFeatures(features: any): Record<string, boolean> {
  return Object.fromEntries(
    [...WORKSPACE_FEATURE_NAMES].map((name) => [
      name,
      MISSING_MEANS_ON.has(name) ? features?.[name] !== false : features?.[name] === true,
    ]),
  );
}

// Flags whose last change Workspace Manager shows under the switch.
const PRICE_FLAGS = ["approvalFlightPricesEnabled", "approvalHotelPricesEnabled"] as const;

type FeatureChange = { by: string; at: Date };

/**
 * workspace id → { flag → last change } for the price flags, in two queries.
 * `by` is the actor's profile name ("Unknown user" if they can't be named,
 * never an id), or "System" for a row with no actor.
 */
async function priceFlagChanges(workspaceIds: any[]): Promise<Map<string, Record<string, FeatureChange>>> {
  const out = new Map<string, Record<string, FeatureChange>>();
  if (!workspaceIds.length) return out;
  const latest = await WorkspaceFeatureAudit.aggregate([
    { $match: { workspaceId: { $in: workspaceIds }, feature: { $in: [...PRICE_FLAGS] } } },
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: { workspaceId: "$workspaceId", feature: "$feature" },
        actorId: { $first: "$actorId" },
        actorEmail: { $first: "$actorEmail" },
        at: { $first: "$createdAt" },
      },
    },
  ]);
  const names = await userNames(latest.flatMap((r: any) => [r.actorId, r.actorEmail]).filter(Boolean));
  for (const r of latest as any[]) {
    const hasActor = !!(r.actorId || r.actorEmail);
    const by = hasActor
      ? nameOrUnknown(names.get(String(r.actorId || "")), names.get(String(r.actorEmail || "").toLowerCase()), r.actorEmail)
      : SYSTEM_NAME;
    const key = String(r._id.workspaceId);
    out.set(key, { ...(out.get(key) || {}), [r._id.feature]: { by, at: r.at } });
  }
  return out;
}

/* ── GET /workspaces ─────────────────────────────────────────────── */

router.get("/workspaces", async (req: any, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, parseInt(req.query.limit as string) || 100);
    const { search, plan, status } = req.query as Record<string, string>;

    const filter: Record<string, any> = {};
    if (search) filter.companyName = { $regex: search, $options: "i" };
    if (plan) filter.plan = plan;
    if (status) filter.status = status;

    const [workspaces, total] = await Promise.all([
      CustomerWorkspace.find(filter)
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      CustomerWorkspace.countDocuments(filter),
    ]);

    const wsIds = workspaces.map((ws: any) => ws._id);

    // Batch: user counts per workspace
    const userCounts = await User.aggregate([
      { $match: { workspaceId: { $in: wsIds } } },
      { $group: { _id: "$workspaceId", count: { $sum: 1 } } },
    ]);
    const userCountMap = new Map(userCounts.map((u: any) => [String(u._id), u.count as number]));
    const changesByWs = await priceFlagChanges(wsIds);

    // Batch: admin user per workspace — keyed by customerId, not workspaceId.
    // User.workspaceId can be stale/inconsistent; customerId is always correct.
    const allCustomerIds = workspaces
      .map((ws: any) => String(ws.customerId))
      .filter(Boolean);

    const adminUsers = await User.find({
      customerId: { $in: allCustomerIds },
      roles: { $in: [
        "WORKSPACE_ADMIN", "ADMIN", "SUPERADMIN",
        "WORKSPACE_LEADER",
      ]},
    })
      .select("customerId name firstName lastName email roles")
      .sort({ createdAt: 1 })
      .lean();

    const adminByCustomerId = new Map<string, any>();
    for (const u of adminUsers) {
      const cid = String((u as any).customerId);
      if (!adminByCustomerId.has(cid)) adminByCustomerId.set(cid, u);
    }

    const workspacesWithCounts = workspaces.map((ws: any) => {
      const admin = adminByCustomerId.get(String(ws.customerId));
      const adminName = admin
        ? (admin.firstName && admin.lastName ? `${admin.firstName} ${admin.lastName}` : admin.name || admin.email)
        : "—";
      return {
        ...ws,
        companyName: ws.companyName
          || ws.name
          || (ws.allowedDomains?.length ? ws.allowedDomains[0].split(".")[0] : null)
          || (ws.allowedEmails?.length ? ws.allowedEmails[0].split("@")[1]?.split(".")[0] : null)
          || `Workspace ${ws.createdAt ? new Date(ws.createdAt).toLocaleDateString("en-IN", { month: "short", year: "numeric" }) : ""}`.trim(),
        adminName,
        adminEmail: admin?.email || "—",
        features: storedFeatures(ws.config?.features),
        featureChanges: changesByWs.get(String(ws._id)) || {},
        userCount: userCountMap.get(String(ws._id)) || 0,
      };
    });

    // Fix B: Customer docs with no matching CustomerWorkspace
    // Link: CustomerWorkspace.customerId === String(Customer._id)
    const existingWsCustomerIds = new Set(
      workspaces.map((ws: any) => ws.customerId as string)
        .concat(await CustomerWorkspace.distinct("customerId") as string[])
    );

    const allCustomers = await Customer.find({})
      .select("_id name companyName email adminEmails allowedDomains createdAt status")
      .sort({ createdAt: -1 })
      .lean();

    const orphanCustomers = (allCustomers as any[])
      .filter((c) => !existingWsCustomerIds.has(String(c._id)))
      .map((c) => ({
        _id: String(c._id),
        customerId: String(c._id),
        companyName: c.companyName || c.name || "—",
        adminEmail: (Array.isArray(c.adminEmails) && c.adminEmails[0]) || c.email || "—",
        adminName: "—",
        plan: "—",
        status: c.status || "ACTIVE",
        userCount: 0,
        features: {},
        createdAt: c.createdAt,
        hasWorkspace: false as const,
      }));

    // Merge CustomerWorkspace rows + orphan Customer rows into one sorted list
    const allWorkspaces = [
      ...workspacesWithCounts,
      ...orphanCustomers,
    ].sort((a: any, b: any) => {
      const da = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const db = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      return db - da;
    });

    res.json({ workspaces: allWorkspaces, total: allWorkspaces.length, page, limit });
  } catch (err: any) {
    logger.error("GET /workspaces failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /workspaces ────────────────────────────────────────────── */

router.post("/workspaces", async (req: any, res) => {
  try {
    const {
      companyName,
      industry,
      employeeCount,
      adminEmail,
      adminName,
      plan,
      features,
      notes,
      phone,
      trainingTime,
      trainingMethod,
    } = req.body as {
      companyName: string;
      industry?: string;
      employeeCount?: string;
      adminEmail: string;
      adminName: string;
      plan: "trial" | "starter" | "growth" | "enterprise";
      features?: Record<string, boolean>;
      notes?: string;
      phone?: string;
      trainingTime?: string;
      trainingMethod?: string;
    };

    if (!companyName || !adminEmail || !adminName || !plan) {
      return res.status(400).json({ error: "companyName, adminEmail, adminName and plan are required" });
    }

    const normalizedEmail = adminEmail.toLowerCase().trim();

    // Prevent collision with existing accounts (parity with /api/saas/signup)
    const exists = await User.exists({ email: normalizedEmail });
    if (exists) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }

    // Generate workspace slug + customerId (slug + 6-char hex, same pattern as saas.signup.ts)
    const baseSlug = generateSlug(companyName);
    const slug = await ensureUniqueSlug(baseSlug, CustomerWorkspace);
    const customerId = `${slug}-${crypto.randomBytes(3).toString("hex")}`;

    // Resolve features for the plan, then apply any overrides
    const defaultFeatures = CustomerWorkspace.getDefaultFeaturesForPlan(plan);
    const mergedFeatures = { ...defaultFeatures, ...(features || {}) };

    const trialEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const workspace = await CustomerWorkspace.create({
      customerId,
      slug,
      companyName,
      industry,
      employeeCount,
      tenantType: "SAAS_HRMS",
      plan,
      trialEndsAt,
      notes,
      phone: phone || "",
      source: "SUPERADMIN",
      status: "ACTIVE",
      accessMode: "INVITE_ONLY",
      onboardingStep: "registered",
      "config.features": mergedFeatures,
    });

    // Seed default task automations for this workspace
    seedTaskAutomations(workspace._id.toString()).catch(() => {});

    // Generate temp password and hash it
    const tempPassword = generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 12);

    const adminUser = await User.create({
      workspaceId: workspace._id,
      customerId,
      email: normalizedEmail,
      name: adminName,
      passwordHash,
      roles: ["TENANT_ADMIN", "WORKSPACE_LEADER"],
      role: "TENANT_ADMIN",
      hrmsAccessRole: "ADMIN",
      hrmsAccessLevel: "ADMIN",
      accountType: "STAFF",
      status: "ACTIVE",
      tempPassword: true,
    });
    await syncMembershipFromUser(adminUser._id, { source: "superadmin.workspaces:create", invitedBy: req.user?.sub || req.user?.id });

    // Full HRMS module access — mirrors saas.signup.ts:90-127
    const fullAccess = { access: "FULL", scope: "ALL" } as const;
    const allModules = [
      "dashboard", "employees", "leaves", "attendance",
      "payroll", "onboarding", "vendors", "customers",
      "reports", "analytics", "settings", "permissions",
      "profile", "myBookings", "myInvoices", "sbt",
      "billing", "access",
    ];
    const tenantAdminModules = {
      myProfile: fullAccess, attendance: fullAccess, leaves: fullAccess,
      leaveApprovals: fullAccess, holidays: fullAccess, holidayManagement: fullAccess,
      orgChart: fullAccess, policies: fullAccess, teamProfiles: fullAccess,
      teamPresence: fullAccess, teamCalendar: fullAccess, hrWorkspace: fullAccess,
      onboarding: fullAccess, people: fullAccess, masterData: fullAccess,
      payroll: fullAccess, payrollAdmin: fullAccess,
      adminQueue: fullAccess, manualBookings: fullAccess, invoices: fullAccess,
      reports: fullAccess, companySettings: fullAccess, adminVouchers: fullAccess,
      voucherExtract: fullAccess,
      analytics: fullAccess, workspaceSettings: fullAccess, accessConsole: fullAccess,
      sbt: fullAccess, sbtSearch: fullAccess, sbtBookings: fullAccess,
      sbtRequest: fullAccess, approvals: fullAccess, travelSpend: fullAccess,
      vendorProfile: fullAccess,
    };

    await UserPermission.create({
      userId: adminUser._id.toString(),
      email: normalizedEmail,
      workspaceId: workspace._id.toString(),
      universe: "STAFF",
      level: { code: "L0", name: "Workspace Admin" },
      tier: 3,
      roleType: "SUPERADMIN",
      grantedModules: allModules,
      modules: tenantAdminModules,
      grantedBy: adminUser._id.toString(),
      source: "system",
      status: "active",
    });

    // Link admin user back to the workspace
    workspace.adminUserId = adminUser._id as any;
    await workspace.save();

    // Phase 4 onboarding wizard hook — first-login redirect reads this row
    await TenantSetupProgress.create({
      workspaceId: workspace._id,
      tenantType: "SAAS_HRMS",
      currentStage: "WELCOME",
      lastActivityAt: new Date(),
    });

    // Polished welcome email with temp credentials
    const loginUrl = `${String(env.FRONTEND_ORIGIN || "https://plumbox.plumtrips.com")}/login`;
    const html = buildWelcomeEmailHtml({
      adminName,
      companyName,
      loginUrl,
      loginEmail: normalizedEmail,
      tempPassword,
      trainingTime,
      trainingMethod,
    });
    const text = buildWelcomeEmailText({
      adminName,
      companyName,
      loginUrl,
      loginEmail: normalizedEmail,
      tempPassword,
      trainingTime,
      trainingMethod,
    });

    const emailResult = await sendMail({
      template: "workspace.welcome",
      kind: "WELCOME",
      to: normalizedEmail,
      subject: `Welcome to Plumtrips HRMS — Your ${companyName} workspace is ready`,
      html,
      text,
    });

    // Fire-and-forget provisioning — never blocks the response
    provisionNewTenant(
      workspace._id.toString(),
      workspace.customerId,
      slug,
    ).catch((err) =>
      sbtLogger.error("[TENANT PROVISION ERROR]", { err }),
    );

    return res.status(201).json({
      success: true,
      workspace: {
        _id: workspace._id,
        companyName: workspace.companyName,
        slug: workspace.slug,
        customerId: workspace.customerId,
        plan: workspace.plan,
        status: workspace.status,
      },
      admin: {
        email: normalizedEmail,
        name: adminName,
        tempPassword,
      },
      emailSent: !!emailResult.ok,
      message: emailResult.ok
        ? "Workspace created and welcome email sent"
        : "Workspace created — email failed, share credentials manually",
    });
  } catch (err: any) {
    logger.error("POST /workspaces failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── GET /workspaces/:workspaceId ────────────────────────────────── */

router.get("/workspaces/:workspaceId", async (req, res) => {
  try {
    const workspace = await CustomerWorkspace.findById(req.params.workspaceId).lean();
    if (!workspace) return res.status(404).json({ error: "Workspace not found" });

    const [userCount, inviteCount, changesByWs] = await Promise.all([
      User.countDocuments({ workspaceId: workspace._id }),
      WorkspaceInvite.countDocuments({ workspaceId: workspace._id }),
      priceFlagChanges([workspace._id]),
    ]);

    const admin = await User.findOne({
      workspaceId: workspace._id,
      $or: [{ roles: { $in: ["WORKSPACE_ADMIN", "ADMIN", "SUPERADMIN"] } }],
    })
      .select("name firstName lastName email")
      .sort({ createdAt: 1 })
      .lean();

    const adminName = admin
      ? ((admin as any).firstName && (admin as any).lastName
          ? `${(admin as any).firstName} ${(admin as any).lastName}`
          : (admin as any).name || (admin as any).email)
      : "—";

    const wsFlat = {
      ...(workspace as any),
      companyName: (workspace as any).companyName
        || (workspace as any).name
        || ((workspace as any).allowedDomains?.length ? (workspace as any).allowedDomains[0].split(".")[0] : null)
        || ((workspace as any).allowedEmails?.length ? (workspace as any).allowedEmails[0].split("@")[1]?.split(".")[0] : null)
        || `Workspace ${(workspace as any).createdAt ? new Date((workspace as any).createdAt).toLocaleDateString("en-IN", { month: "short", year: "numeric" }) : ""}`.trim(),
      adminName,
      adminEmail: (admin as any)?.email || "—",
      features: storedFeatures((workspace as any).config?.features),
      featureChanges: changesByWs.get(String(workspace._id)) || {},
    };
    res.json({ workspace: wsFlat, userCount, inviteCount });
  } catch (err: any) {
    logger.error("GET /workspaces/:workspaceId failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── PUT /workspaces/:workspaceId ────────────────────────────────── */

router.put("/workspaces/:workspaceId", async (req, res) => {
  try {
    const ALLOWED_FIELDS = [
      "status", "name", "config", "travelMode",
      "allowedDomains", "plan", "notes", "phone",
    ];
    const safeUpdate: Record<string, any> = {};
    for (const key of ALLOWED_FIELDS) {
      if (req.body[key] !== undefined) {
        safeUpdate[key] = req.body[key];
      }
    }

    if (safeUpdate.config?.features?.flightBookingEnabled === true) {
      const refused = await flightBookingRefusal(req.params.workspaceId);
      if (refused) return res.status(refused.status).json({ error: refused.error, code: refused.code });
    }

    const workspace = await CustomerWorkspace.findByIdAndUpdate(
      req.params.workspaceId,
      { $set: safeUpdate },
      { new: true, runValidators: true },
    );
    if (!workspace) return res.status(404).json({ error: "Workspace not found" });
    res.json({ workspace });
  } catch (err: any) {
    logger.error("PUT /workspaces/:workspaceId failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── PUT /workspaces/:workspaceId/features ───────────────────────── */

router.put("/workspaces/:workspaceId/features", async (req: any, res) => {
  try {
    const { feature, enabled } = req.body as { feature: string; enabled: boolean };
    if (!feature || typeof enabled !== "boolean") {
      return res.status(400).json({ error: "feature (string) and enabled (boolean) are required" });
    }
    // Only a declared config.features flag: an unknown name would add a stray
    // key, a dotted one would write a nested path.
    if (typeof feature !== "string" || !WORKSPACE_FEATURE_NAMES.has(feature)) {
      return res.status(400).json({ error: "Unknown feature" });
    }

    const before: any = await CustomerWorkspace.findById(req.params.workspaceId).select("config.features").lean();
    if (!before) return res.status(404).json({ error: "Workspace not found" });
    const stored = (name: string) => {
      const v = before.config?.features?.[name];
      return typeof v === "boolean" ? v : null;
    };

    // Flight booking needs a supplier to sell from.
    if (feature === "flightBookingEnabled" && enabled) {
      const refused = await flightBookingRefusal(req.params.workspaceId);
      if (refused) return res.status(refused.status).json({ error: refused.error, code: refused.code });
    }

    const $set: Record<string, any> = { [`config.features.${feature}`]: enabled };

    // Keep travelFlow in sync when toggling approval/SBT features
    if (feature === "approvalFlowEnabled" && enabled) {
      $set["config.features.sbtEnabled"] = false;
      $set["config.travelFlow"] = "APPROVAL_FLOW";
    } else if (feature === "approvalDirectEnabled" && enabled) {
      $set["config.features.approvalFlowEnabled"] = true;
      $set["config.features.sbtEnabled"] = false;
      $set["config.travelFlow"] = "APPROVAL_DIRECT";
    } else if (feature === "sbtEnabled" && enabled) {
      $set["config.features.approvalFlowEnabled"] = false;
      $set["config.features.approvalDirectEnabled"] = false;
      $set["config.travelFlow"] = "SBT";
    }

    // Lean: a hydrated document fills missing keys with schema defaults.
    const workspace: any = await CustomerWorkspace.findByIdAndUpdate(
      req.params.workspaceId,
      { $set },
      { new: true },
    ).lean();
    if (!workspace) return res.status(404).json({ error: "Workspace not found" });

    // One audit row for the flag clicked, plus one per linked flag the write
    // actually changed (stored value differs), marked linkedTo the clicked one.
    // The toggle is saved by now: a failed audit write is logged, never a 500.
    const actorId = String(req.user?._id || req.user?.sub || "");
    const actor = {
      actorId: mongoose.isValidObjectId(actorId) ? actorId : undefined,
      actorEmail: req.user?.email || undefined,
    };
    const auditRows = Object.entries($set)
      .filter(([path]) => path.startsWith("config.features."))
      .map(([path, to]) => ({ name: path.slice("config.features.".length), to: to as boolean }))
      .filter(({ name, to }) => name === feature || stored(name) !== to)
      .map(({ name, to }) => ({
        workspaceId: workspace._id,
        feature: name,
        from: stored(name),
        to,
        ...(name === feature ? {} : { linkedTo: feature }),
        ...actor,
      }));
    try {
      await WorkspaceFeatureAudit.insertMany(auditRows);
    } catch (auditErr: any) {
      logger.error("Workspace feature audit write failed (toggle saved)", {
        workspaceId: req.params.workspaceId,
        feature,
        enabled,
        rows: auditRows.map((r) => ({ feature: r.feature, from: r.from, to: r.to })),
        err: auditErr?.message,
      });
    }

    logger.info("SUPERADMIN toggled workspace feature", {
      workspaceId: req.params.workspaceId,
      customerId: workspace.customerId,
      feature,
      enabled,
      changedBy: (req as any).user?._id,
    });

    // Two-layer SBT access model: when SuperAdmin enables a Travel flow on a
    // SAAS_HRMS tenant, propagate matching user-level grants to the workspace
    // TENANT_ADMIN/WORKSPACE_LEADER so they can actually use the flow and
    // delegate access to employees. Disabling never clears user state
    // (Option B — preserve grants across re-enable). HOUSE tenants are
    // untouched: their nav uses isHouseTenant bypass instead.
    let userPropagation: {
      applied: boolean;
      feature: string;
      updatedUsers: number;
      userFields: string[];
      skipped?: string;
    } = {
      applied: false,
      feature,
      updatedUsers: 0,
      userFields: [],
    };

    try {
      if (workspace.tenantType !== "SAAS_HRMS") {
        userPropagation.skipped = "non-saas-tenant";
      } else if (!enabled) {
        userPropagation.skipped = "disable-preserves-user-state";
      } else {
        let userSet: Record<string, any> | null = null;
        if (feature === "sbtEnabled") {
          userSet = { sbtEnabled: true, sbtRole: "BOTH", canManageUsers: true };
        } else if (feature === "approvalFlowEnabled" || feature === "approvalDirectEnabled") {
          userSet = { canRaiseRequest: true, canManageUsers: true };
        }

        if (userSet) {
          const result = await User.updateMany(
            {
              workspaceId: workspace._id,
              roles: { $in: ["TENANT_ADMIN", "WORKSPACE_LEADER"] },
            },
            { $set: userSet },
          );
          userPropagation = {
            applied: true,
            feature,
            updatedUsers: (result as any).modifiedCount ?? (result as any).nModified ?? 0,
            userFields: Object.keys(userSet),
          };
        } else {
          userPropagation.skipped = "feature-has-no-user-level-grants";
        }
      }
    } catch (propErr: any) {
      logger.error("User-level propagation failed (workspace toggle preserved)", {
        workspaceId: req.params.workspaceId,
        feature,
        enabled,
        err: propErr?.message,
      });
      userPropagation = {
        applied: false,
        feature,
        updatedUsers: 0,
        userFields: [],
        skipped: `error: ${propErr?.message || "unknown"}`,
      };
    }

    let featureChanges: Record<string, FeatureChange> = {};
    try {
      featureChanges = (await priceFlagChanges([workspace._id])).get(String(workspace._id)) || {};
    } catch (err: any) {
      logger.error("Price flag last-change lookup failed (toggle saved)", { workspaceId: req.params.workspaceId, err: err?.message });
    }

    res.json({
      success: true,
      workspace: {
        _id: workspace._id,
        config: { features: storedFeatures(workspace.config?.features) },
        featureChanges,
      },
      userPropagation,
    });
  } catch (err: any) {
    logger.error("PUT /workspaces/:workspaceId/features failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── PUT /workspaces/:workspaceId/official-booking ─────────────── */

/* ── PUT /workspaces/:workspaceId/billing-mode ───────────────────── */
//
// Traveller billing (docs/audits/traveller-billing-audit.md §7): who Manual
// Booking invoices are made out to — COMPANY (the default, = absent) or
// TRAVELLER (each booking then needs a bill-to set by staff before it can be
// invoiced). Workspace Manager only. One WorkspaceFeatureAudit row per change,
// feature "billingModeTraveller" (from/to = was/is TRAVELLER; from null = the
// field was absent). Existing invoices are never touched.
router.put("/workspaces/:workspaceId/billing-mode", async (req: any, res) => {
  try {
    const mode = String(req.body?.billingMode ?? "").toUpperCase();
    if (mode !== "COMPANY" && mode !== "TRAVELLER") {
      return res.status(400).json({ error: "billingMode must be COMPANY or TRAVELLER" });
    }
    if (!mongoose.isValidObjectId(req.params.workspaceId)) return res.status(404).json({ error: "Workspace not found" });
    const before: any = await CustomerWorkspace.findById(req.params.workspaceId).select("billingMode").lean();
    if (!before) return res.status(404).json({ error: "Workspace not found" });
    const from = before.billingMode === "TRAVELLER" ? true : before.billingMode === "COMPANY" ? false : null;
    const to = mode === "TRAVELLER";
    if ((before.billingMode ?? "COMPANY") === mode && before.billingMode !== undefined) {
      return res.json({ success: true, billingMode: mode, unchanged: true });
    }
    await CustomerWorkspace.updateOne({ _id: before._id }, { $set: { billingMode: mode } });

    const actorId = String(req.user?._id || req.user?.sub || "");
    try {
      await WorkspaceFeatureAudit.create({
        workspaceId: before._id,
        feature: "billingModeTraveller",
        from,
        to,
        actorId: mongoose.isValidObjectId(actorId) ? actorId : undefined,
        actorEmail: req.user?.email || undefined,
      });
    } catch (auditErr: any) {
      logger.error("Workspace billing-mode audit write failed (mode saved)", {
        workspaceId: req.params.workspaceId, billingMode: mode, err: auditErr?.message,
      });
    }
    logger.info("SUPERADMIN set workspace billing mode", {
      workspaceId: req.params.workspaceId, billingMode: mode, changedBy: req.user?._id,
    });
    res.json({ success: true, billingMode: mode });
  } catch (err: any) {
    logger.error("PUT /workspaces/:workspaceId/billing-mode failed");
    res.status(500).json({ error: err.message });
  }
});

router.put("/workspaces/:workspaceId/official-booking", async (req: any, res) => {
  try {
    const { enabled, monthlyLimit } = req.body as { enabled?: boolean; monthlyLimit?: number };

    // Only the switch here: the credit limit changes on the Business Wallets
    // page (ledger entry + reason). A limit sent from here is ignored.
    void monthlyLimit;
    const update: Record<string, any> = {};
    if (typeof enabled === "boolean") update["sbtOfficialBooking.enabled"] = enabled;

    const workspace = await CustomerWorkspace.findByIdAndUpdate(
      req.params.workspaceId,
      { $set: update },
      { new: true, runValidators: false },
    ).select("sbtOfficialBooking").lean();

    if (!workspace) return res.status(404).json({ error: "Workspace not found" });

    logger.info("SUPERADMIN updated official booking config", {
      workspaceId: req.params.workspaceId,
      enabled,
      monthlyLimit,
      changedBy: req.user?._id,
    });

    res.json({ success: true, sbtOfficialBooking: (workspace as any).sbtOfficialBooking });
  } catch (err: any) {
    logger.error("PUT /workspaces/:workspaceId/official-booking failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── POST /workspaces/:workspaceId/reset-spend ───────────────────── */

// Retired: the Business Wallet is a credit line with no monthly spend to reset.
// Balances move only through ledger entries (Business Wallets page: payment
// received, adjustment with a reason).
router.post("/workspaces/:workspaceId/reset-spend", (_req: any, res) => {
  res.status(410).json({
    error: "The Business Wallet no longer resets monthly. Record a payment or an adjustment on the Business Wallets page.",
    code: "RESET_RETIRED",
  });
});

/* ── POST /workspaces/:workspaceId/impersonate ───────────────────── */

router.post("/workspaces/:workspaceId/impersonate", async (req: any, res) => {
  try {
    const { reason } = req.body as { reason?: string };
    if (!reason || !reason.trim()) {
      return res.status(400).json({ error: "reason is required" });
    }

    const workspace = await CustomerWorkspace.findById(req.params.workspaceId).lean();
    if (!workspace) return res.status(404).json({ error: "Workspace not found" });

    // Find an admin user for this workspace to use as JWT sub
    const adminUser = await User.findOne({
      workspaceId: req.params.workspaceId,
      roles: { $in: ["ADMIN", "WORKSPACE_LEADER"] },
    }).select("_id").lean();

    if (!adminUser) return res.status(404).json({ error: "No admin user found for workspace" });

    const token = jwt.sign(
      {
        sub: String(adminUser._id),
        customerId: workspace.customerId,
        roles: ["SUPERADMIN"],
        _impersonating: true,
      },
      env.JWT_SECRET,
      { expiresIn: "1h" },
    );

    logger.info("SUPERADMIN impersonated workspace", {
      impersonatedBy: (req as any).user?._id,
      workspaceId: workspace._id,
      customerId: workspace.customerId,
      companyName: workspace.companyName,
      reason,
    });

    res.json({ token });
  } catch (err: any) {
    logger.error("POST /workspaces/:workspaceId/impersonate failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── DELETE /workspaces/:workspaceId ─────────────────────────────── */

router.delete("/workspaces/:workspaceId", async (req, res) => {
  try {
    const workspace = await CustomerWorkspace.findByIdAndUpdate(
      req.params.workspaceId,
      { $set: { status: "DELETED" } },
      { new: true },
    );
    if (!workspace) return res.status(404).json({ error: "Workspace not found" });
    res.json({ success: true, workspaceId: workspace._id, status: workspace.status });
  } catch (err: any) {
    logger.error("DELETE /workspaces/:workspaceId failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── GET /stats ──────────────────────────────────────────────────── */

router.get("/stats", async (_req, res) => {
  try {
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const in7Days = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const [
      totalWorkspaces,
      activeWorkspaces,
      trialWorkspaces,
      totalUsers,
      createdThisMonth,
      trialsExpiringSoon,
      topWorkspaces,
      planBreakdown,
    ] = await Promise.all([
        // Total non-deleted workspaces
        CustomerWorkspace.countDocuments({ status: { $ne: "DELETED" } }),

        // Active workspaces (by status, not plan)
        CustomerWorkspace.countDocuments({ status: "ACTIVE" }),

        // Trial workspaces: status ACTIVE + plan is trial or missing
        CustomerWorkspace.countDocuments({
          status: "ACTIVE",
          $or: [{ plan: "trial" }, { plan: { $exists: false } }, { plan: null }],
        }),

        // Total users across all workspaces
        User.countDocuments({ workspaceId: { $exists: true, $ne: null } }),

        // Workspaces created this month
        CustomerWorkspace.countDocuments({ createdAt: { $gte: startOfMonth } }),

        // Trials expiring in next 7 days
        CustomerWorkspace.countDocuments({
          status: "ACTIVE",
          plan: "trial",
          trialEndsAt: { $gte: now, $lte: in7Days },
        }),

        // Top 5 workspaces by user count
        User.aggregate([
          { $match: { workspaceId: { $exists: true } } },
          { $group: { _id: "$workspaceId", userCount: { $sum: 1 } } },
          { $sort: { userCount: -1 } },
          { $limit: 5 },
          {
            $lookup: {
              from: "customerworkspaces",
              localField: "_id",
              foreignField: "_id",
              as: "workspace",
            },
          },
          { $unwind: { path: "$workspace", preserveNullAndEmptyArrays: false } },
          {
            $project: {
              _id: "$workspace._id",
              customerId: "$workspace.customerId",
              companyName: "$workspace.companyName",
              plan: "$workspace.plan",
              userCount: 1,
            },
          },
        ]),

        // Plan breakdown (for reference)
        CustomerWorkspace.aggregate([
          { $match: { status: { $ne: "DELETED" } } },
          { $group: { _id: "$plan", count: { $sum: 1 } } },
        ]),
      ]);

    res.json({
      totalWorkspaces,
      activeWorkspaces,
      trialWorkspaces,
      totalUsers,
      createdThisMonth,
      trialsExpiringSoon,
      topWorkspaces,
      planBreakdown,
    });
  } catch (err: any) {
    logger.error("GET /stats failed");
    res.status(500).json({ error: err.message });
  }
});

/* ── GET /users ──────────────────────────────────────────────────── */

router.get("/users", async (req, res) => {
  try {
    const page = parseInt(req.query.page as string) || 1;
    const limit = parseInt(req.query.limit as string) || 20;
    const search = (req.query.search as string) || "";
    const workspaceId = (req.query.workspace as string) || "";

    const filter: any = {};
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
      ];
    }
    if (workspaceId) {
      filter.workspaceId = new mongoose.Types.ObjectId(workspaceId);
    }

    const total = await User.countDocuments(filter);
    const users = await User.find(filter)
      .select(
        "name email roles sbtRole workspaceId status lastLoginAt createdAt isActive officialEmail sbtEnabled activatedByAdmin",
      )
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();

    // Enrich with workspace name
    const wsIds = [
      ...new Set(
        users
          .map((u: any) => u.workspaceId?.toString())
          .filter(Boolean),
      ),
    ];
    const workspaces = await CustomerWorkspace.find({ _id: { $in: wsIds } })
      .select("companyName")
      .lean();
    const wsMap: Record<string, string> = Object.fromEntries(
      workspaces.map((w: any) => [w._id.toString(), w.companyName || "Unknown"]),
    );

    // pendingAccess: no working login yet, by the SAME rule grant-access
    // enforces (services/pendingAccess.ts) — WorkspaceManager shows its
    // "Grant Access" button only for these. Never re-implemented client-side.
    const pendingIds = new Set(
      (
        await User.find({ _id: { $in: users.map((u: any) => u._id) }, ...ONBOARDED_WITHOUT_ACCESS_FILTER })
          .select("_id")
          .lean()
      ).map((u: any) => String(u._id)),
    );

    return res.json({
      users: users.map((u: any) => ({
        ...u,
        workspaceName: wsMap[u.workspaceId?.toString() || ""] || "No workspace",
        pendingAccess: pendingIds.has(String(u._id)),
      })),
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    });
  } catch (err: any) {
    logger.error("GET /users failed");
    res.status(500).json({ error: err.message });
  }
});

export default router;
