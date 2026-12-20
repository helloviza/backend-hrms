// apps/backend/src/routes/saas.signup.ts
// SaaS HRMS self-service signup — separate from Travel workspace signup (auth.signup.ts / signup.ts)
import { Router } from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { z } from "zod";

import User from "../models/User.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { UserPermission } from "../models/UserPermission.js";
import { sendMail } from "../utils/mailer.js";
import { buildEmailShell, escapeHtml } from "./approvals.email.js";
import { generateSlug, ensureUniqueSlug, provisionNewTenant } from "../services/tenantProvisioning.js";
import { LEVEL_TEMPLATES } from "../config/levelTemplates.js";
import { env } from "../config/env.js";
import TenantSetupProgress from "../models/TenantSetupProgress.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";

const r = Router();

const SaasSignupSchema = z.object({
  companyName: z.string().min(2, "Company name is required"),
  adminEmail: z.string().email("Valid email is required"),
  adminName: z.string().min(1, "Admin name is required"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  industry: z.string().optional(),
  employeeCount: z.string().optional(),
});

/* ───────────────────────────────────────────────
 * POST /api/saas/signup
 * ─────────────────────────────────────────────── */
r.post("/signup", async (req, res) => {
  try {
    const parse = SaasSignupSchema.safeParse(req.body);
    if (!parse.success) {
      return res.status(400).json({ error: "Validation failed", details: parse.error.flatten() });
    }

    const { companyName, adminEmail, adminName, password, industry, employeeCount } = parse.data;
    const normalizedEmail = adminEmail.toLowerCase().trim();

    // 1. Check email uniqueness across all workspaces
    const exists = await User.exists({ email: normalizedEmail });
    if (exists) {
      return res.status(409).json({ error: "An account with this email already exists." });
    }

    // 2. Generate slug and customerId (slug + 6-char hex, same pattern as auth.signup.ts)
    const baseSlug = generateSlug(companyName.trim());
    const slug = await ensureUniqueSlug(baseSlug, CustomerWorkspace);
    const customerId = `${slug}-${crypto.randomBytes(3).toString("hex")}`;

    // 3. Hash password
    const passwordHash = await bcrypt.hash(password, 12);

    // 4. Default features for trial
    const features = CustomerWorkspace.getDefaultFeaturesForPlan("trial");

    // 5. Create workspace — tenantType: "SAAS_HRMS" is the key differentiator from Travel workspaces
    const trialEndsAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const workspace = await CustomerWorkspace.create({
      customerId,
      slug,
      companyName: companyName.trim(),
      industry: industry || undefined,
      employeeCount: employeeCount || undefined,
      tenantType: "SAAS_HRMS",
      plan: "trial",
      trialEndsAt,
      status: "ACTIVE",
      source: "SELF_SERVICE",
      onboardingStep: "registered",
      accessMode: "INVITE_ONLY",
      "config.features": features,
    });

    // 6. Create admin user
    const user = await User.create({
      workspaceId: workspace._id,
      email: normalizedEmail,
      name: adminName.trim(),
      passwordHash,
      roles: ["TENANT_ADMIN", "WORKSPACE_LEADER"],
      hrmsAccessRole: "L0",
      hrmsAccessLevel: "L0",
      accountType: "STAFF",
      status: "ACTIVE",
    });
    await syncMembershipFromUser(user._id, { source: "saas.signup" });

    // 7. Create UserPermission from the TENANT_ADMIN template.
    //
    // This endpoint is mounted PUBLIC (server.ts: "fully public — no
    // requireAuth"), so whatever it grants is self-granted by anyone on the
    // internet who fills in the form. It used to hand out all 34 modules at
    // { access: "FULL", scope: "ALL" } — including `invoices`, which let three
    // self-signed-up accounts read every invoice of every tenant.
    //
    // The grant now comes from config/levelTemplates.ts like every other
    // grant in the system, rather than being hand-rolled here. See that
    // template for what is included and excluded and why.
    const allModules = [
      "dashboard", "employees", "leaves", "attendance",
      "payroll", "onboarding", "vendors", "customers",
      "reports", "analytics", "settings", "permissions",
      "profile", "myBookings", "myInvoices", "sbt",
      "billing", "access",
    ];

    await UserPermission.create({
      userId: user._id.toString(),
      email: normalizedEmail,
      workspaceId: workspace._id.toString(),
      // universe stays STAFF deliberately. It does NOT mean "Plumtrips
      // employee" — it is the population this person administers, and three
      // consumers depend on it being STAFF for this account: permissions.ts
      // derives their nav from it (:166), and /list and the holders query
      // force universe:'STAFF' for any non-SuperAdmin caller (:251, :935), so
      // flipping it would erase the tenant admin from their own Access
      // Console while closing no hole. Isolation is enforced by SCOPE, below.
      universe: "STAFF",
      level: { code: "TENANT_ADMIN", name: "Workspace Admin" },
      tier: 3,
      // NOT "SUPERADMIN". GET /api/permissions/me short-circuits on
      // roleType === 'SUPERADMIN' (routes/permissions.ts:124-150) and answers
      // with isSuperAdmin:true plus EVERY module synthesised at FULL/ALL,
      // ignoring what is stored here entirely. Left as SUPERADMIN, the
      // frontend would still render the full platform nav — Invoices included
      // — and the stored grant below would be decorative.
      roleType: "EMPLOYEE",
      grantedModules: allModules,
      modules: LEVEL_TEMPLATES.TENANT_ADMIN,
      grantedBy: user._id.toString(),
      source: "system",
      status: "active",
    });

    // 8. Set adminUserId and save
    workspace.adminUserId = user._id as any;
    await workspace.save();

    // 9. Initialize TenantSetupProgress for this new SaaS HRMS tenant
    await TenantSetupProgress.create({
      workspaceId: workspace._id,
      tenantType: "SAAS_HRMS",
      currentStage: "WELCOME",
      lastActivityAt: new Date(),
    });

    // 10. Fire-and-forget tenant provisioning (collections, S3 folder,
    //     default LeavePolicy + Departments + Indian holidays).
    //     Failure is logged but never fails the signup — admin can
    //     re-run provisioning manually if anything is missing.
    provisionNewTenant(
      workspace._id.toString(),
      workspace.customerId,
      slug,
    ).catch((err) =>
      console.error(
        "[saas.signup] provisionNewTenant failed for workspace",
        workspace._id.toString(),
        err,
      ),
    );

    // 11. Welcome email (non-blocking)
    const loginUrl = String(env.FRONTEND_ORIGIN || "https://plumbox.plumtrips.com");
    const emailContent = `
      <p>Hi ${escapeHtml(adminName.trim())},</p>
      <p>Your <strong>Plumtrips HRMS</strong> workspace for <strong>${escapeHtml(companyName.trim())}</strong> is ready.</p>
      <table width="100%" cellpadding="0" cellspacing="0" style="font-family:Arial,sans-serif;margin:16px 0;">
        <tr><td style="padding:8px 0;border-bottom:1px solid #f0f4f8;">
          <span style="color:#64748b;font-size:13px;">Login URL</span><br/>
          <span style="font-size:14px;color:#4f46e5;">${escapeHtml(loginUrl)}</span>
        </td></tr>
      </table>
      <div style="margin-top:24px;text-align:center;">
        <a href="${loginUrl}"
           style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;
                  padding:12px 28px;border-radius:8px;font-weight:700;font-size:14px;">
          Go to Dashboard
        </a>
      </div>
    `;
    const html = buildEmailShell(emailContent, {
      title: "Welcome to Plumtrips HRMS",
      badgeText: "ACTIVE",
      badgeColor: "#10b981",
    });
    sendMail({
      template: "saas.signup.welcome",
      kind: "ONBOARDING",
      to: normalizedEmail,
      subject: "Welcome to Plumtrips HRMS — Your workspace is ready",
      html,
    }).catch(() => {});

    // 12. Return response
    return res.status(201).json({
      success: true,
      workspaceId: workspace._id.toString(),
      userId: user._id.toString(),
      redirect: "/login",
    });
  } catch (err: any) {
    console.error("[saas.signup] POST /signup error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default r;
