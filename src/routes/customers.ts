// apps/backend/src/routes/customers.ts
import { Router } from "express";
import { requireAuth } from "../middleware/auth.js";
import { requireAdmin } from "../middleware/rbac.js";
import { requirePlatformAdmin } from "../middleware/requirePlatformAdmin.js";
import { requireWorkspace, isCustomerUser, MEMBERSHIP_REVOKED_BODY } from "../middleware/requireWorkspace.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { secondCompanyMembers, sessionCompany } from "../services/activeMembership.js";
import { requireRoles } from "../middleware/roles.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import Customer from "../models/Customer.js";
import Vendor from "../models/Vendor.js";
import User from "../models/User.js";
import Employee from "../models/Employee.js";
import { scopedFindById } from "../middleware/scopedFindById.js";
import { validateObjectId } from "../middleware/validateObjectId.js";
import { getCompanySettings } from "../models/CompanySettings.js";
import { getCustomerMemberRoleMap, resolveMemberRole } from "../utils/customerMemberRoles.js";
import { GST_STATUSES, normalizeGstStatus, validateRegisteredGstin } from "../utils/customerGst.js";
import { resolveDefaultInvoiceLayout } from "../utils/invoiceLayout.js";
import { applyLegacyGstFields, sendGstRegistrationError } from "../services/gstRegistrations.js";
import { canManageGstRegistrations } from "../services/gstRegistrationAccess.js";

const router = Router();

const PLUMTRIPS_HOUSE_WORKSPACE_ID = "69679a7628330a58d29f2254";

/**
 * Plumtrips staff: SUPERADMIN, or a caller signed in to the HOUSE workspace
 * (each route's own role guard still applies). Staff manage every customer,
 * wherever the Customer row is stored — scoping them to HOUSE hid (and 404'd)
 * customers stored on their own workspace. Anyone else — including tenant
 * admins, which requireAdmin also admits — stays inside their own workspace.
 */
function isPlumtripsStaff(req: any): boolean {
  return isSuperAdmin(req) || String(req.workspaceId || req.workspaceObjectId || "") === PLUMTRIPS_HOUSE_WORKSPACE_ID;
}

/**
 * Top-level Customer schema path names (e.g. "address.street" → "address"),
 * computed once. Used to reject any PATCH body key that doesn't map to
 * anything the schema knows about — Mongoose's default strict mode silently
 * deletes such keys during $set casting (verified against
 * node_modules/mongoose/lib/helpers/query/castUpdate.js), which is exactly
 * how CIN, the four flat bank fields, and several aliases were discarded on
 * save while the endpoint still reported success. See
 * docs/audits/business-form-persistence-audit.md.
 */
const CUSTOMER_TOP_LEVEL_SCHEMA_KEYS = new Set(
  Object.keys(Customer.schema.paths).map((p) => p.split(".")[0]),
);

function findUnrecognizedCustomerFields(body: Record<string, any>): string[] {
  return Object.keys(body || {}).filter((k) => !CUSTOMER_TOP_LEVEL_SCHEMA_KEYS.has(k));
}

router.get("/", requireAuth, requireWorkspace, requireAdmin, async (_req: any, res, next) => {
  try {
    const custFilter = isPlumtripsStaff(_req) ? {} : { workspaceId: _req.workspaceObjectId };
    const docs = await Customer.find(custFilter)
      .sort({ updatedAt: -1 })
      .lean()
      .exec();

    res.json({
      items: docs.map((c: any) => ({
        id: String(c._id),
        name: c.name,
        email: c.email,
        type: "Business",
        status: c.status || "ACTIVE",
        isActive: c.status !== "INACTIVE",
        customerCode: c.customerCode,
        onboardingId: c.onboardingId,
        updatedAt: c.updatedAt,
        submittedAt: c.createdAt,
        phone: c.phone || c.mobile || "",
        mobile: c.mobile || "",
        gstNumber: c.gstNumber || "",
        gstStatus: normalizeGstStatus(c.gstStatus),
        // Business Profiles' "Bill From" select shows this for every record;
        // the onboarding detail it loads for promoted records doesn't carry it.
        defaultSellerGstin: c.defaultSellerGstin || "",
        defaultInvoiceLayout: c.defaultInvoiceLayout || "SEPARATE",
        legalName: c.legalName || c.name,
        website: c.website || "",
        address: c.address || {},
        subType: c.subType || "",
        source: c.source || "",
        workspaceId: c.workspaceId || "",
        customerType: c.customerType || "BUSINESS",
      })),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/customers/admin/all
 * Admin: list all customers + vendors with accountTeam info.
 */
router.get(
  "/admin/all",
  requireAuth,
  requireWorkspace,
  requireRoles("ADMIN", "SUPERADMIN") as any,
  async (_req: any, res, next) => {
    try {
      const allFilter = isPlumtripsStaff(_req) ? {} : { workspaceId: _req.workspaceObjectId };
      const customers = await Customer.find(allFilter).sort({ updatedAt: -1 }).lean().exec();
      const vendors = await Vendor.find(allFilter).sort({ updatedAt: -1 }).lean().exec();

      const items = [
        ...customers.map((c: any) => ({
          id: String(c._id),
          name: c.name || c.legalName || "",
          email: c.email || "",
          type: "Customer" as const,
          status: c.status || "ACTIVE",
          accountTeam: c.accountTeam || null,
        })),
        ...vendors.map((v: any) => ({
          id: String(v._id),
          name: v.name || "",
          email: v.email || "",
          type: "Vendor" as const,
          status: v.status || "NEW",
          accountTeam: v.accountTeam || null,
        })),
      ];

      res.json({ items });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * GET /api/customers/account-team
 * Returns the account team for the calling customer/vendor user.
 */
router.get("/account-team", requireAuth, async (req: any, res, next) => {
  try {
    const user = req.user || {};
    const customerId = user.customerId || user.businessId;
    const email = (user.email || "").toLowerCase();

    // Try Customer first
    let record: any = null;
    if (customerId) {
      record = await Customer.findById(customerId).lean().exec();
    }
    if (!record && email) {
      record = await Customer.findOne({ email }).lean().exec();
    }
    // Try Vendor
    if (!record && customerId) {
      record = await Vendor.findById(customerId).lean().exec();
    }
    if (!record && email) {
      record = await Vendor.findOne({ email }).lean().exec();
    }

    if (!record) {
      return res.json({ accountTeam: null });
    }

    res.json({ accountTeam: record.accountTeam || null });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/customers/workspace-members
 * Returns all users in the same customer workspace (same customerId).
 */
router.get("/workspace-members", requireAuth, async (req: any, res) => {
  try {
    // Company switcher Phase 3c: a session in a SECOND company lists that
    // company's members; own company reads the User document as before.
    const sc = await sessionCompany(req);
    if (sc.kind === "revoked") return res.status(401).json(MEMBERSHIP_REVOKED_BODY);

    const userId = String(req.user._id || req.user.id);
    const user = sc.kind === "second"
      ? { customerId: sc.am.customerId }
      : await User.findById(userId, "customerId workspaceId").lean() as any;

    if (!user?.customerId) {
      return res.json({ ok: true, members: [] });
    }

    const members = await User.find(
      { customerId: user.customerId, isActive: { $ne: false } },
      "name firstName lastName email roles role bandNumber",
    ).lean();

    // CustomerMember.role, not the nonexistent User.customerMemberRole —
    // see utils/customerMemberRoles.ts for why. Same helper Workspace
    // Permissions uses, so the two screens can't show different roles for
    // the same member again.
    const roleMap = await getCustomerMemberRoleMap(String(user.customerId));

    const mapped = (members as any[]).map((m) => ({
      userId: String(m._id),
      name:
        m.name ||
        `${m.firstName || ""} ${m.lastName || ""}`.trim() ||
        m.email,
      email: m.email,
      role: resolveMemberRole(roleMap, m.email, m.roles, m.role),
      bandNumber: m.bandNumber ?? null,
    }));

    // Plus people who joined this company as a second company (their User
    // document describes another one), with that membership's role and band.
    const wsId = sc.kind === "second"
      ? sc.am.workspaceId
      : ((await CustomerWorkspace.findOne({ customerId: String(user.customerId) }).select("_id").lean()) as any)?._id;
    const listed = new Set(mapped.map((m) => m.userId));
    for (const { user: u, membership: m } of await secondCompanyMembers(wsId)) {
      if (listed.has(String(u._id))) continue;
      mapped.push({
        userId: String(u._id),
        name: u.name || `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.email,
        email: u.email,
        role: resolveMemberRole(roleMap, u.email, m.roles, m.memberRole),
        bandNumber: m.flags?.bandNumber ?? null,
      });
    }

    // The optional login mobile (unverified; never used to send) is shown to
    // the company's Workspace Leader only — the Team page's Mobile column.
    const viewer = String(req.user?.email || "").trim().toLowerCase();
    const viewerIsLeader = mapped.some((m) => String(m.email || "").toLowerCase() === viewer && m.role === "WORKSPACE_LEADER");
    if (viewerIsLeader) {
      const mobiles = new Map(
        ((await User.find({ _id: { $in: mapped.map((m) => m.userId) } }).select("mobile mobileVerifiedAt").lean()) as any[]).map((u) => [
          String(u._id),
          { mobile: String(u.mobile || ""), mobileVerified: !!u.mobileVerifiedAt },
        ]),
      );
      return res.json({ ok: true, members: mapped.map((m) => ({ ...m, ...(mobiles.get(m.userId) || { mobile: "", mobileVerified: false }) })) });
    }

    return res.json({ ok: true, members: mapped });
  } catch {
    return res.status(500).json({ error: "Failed to fetch members" });
  }
});

/**
 * GET /api/customers/:id
 * Returns the full Customer document by _id.
 * No role check — a CUSTOMER user needs to read their own record.
 *
 * Scope is resolved the same way resolveWorkspaceForUser does it (see
 * requireWorkspace.ts): staff/admin/SUPERADMIN may load ANY customer record
 * (they already effectively could, since every staff caller happened to
 * resolve to the same internal workspace as most Customer.workspaceId values —
 * this just makes that explicit instead of accidental). A customer-portal
 * user may load ONLY their own record, resolved from their JWT customerId —
 * NOT by comparing against the target document's Customer.workspaceId field,
 * which is unreliable (see docs/audits/company-data-mismatch-audit.md) and
 * is exactly what caused this to silently 404 for real customers while
 * looking fine to staff.
 */
router.get("/:id", validateObjectId("id"), requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    const { id } = req.params;
    const user = req.user;

    if (!isSuperAdmin(req) && isCustomerUser(user)) {
      const ownCustomerId = String(user?.customerId ?? user?.businessId ?? "");
      if (!ownCustomerId || ownCustomerId !== String(id)) {
        return res.status(404).json({ error: "Customer not found" });
      }
    }

    const customer = await Customer.findOne({ _id: id }).lean().exec();
    if (!customer) {
      return res.status(404).json({ error: "Customer not found" });
    }
    return res.json({ ok: true, customer });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/customers/:id/account-team
 * Admin assigns account team members to a customer or vendor.
 */
router.patch(
  "/:id/account-team",
  validateObjectId("id"),
  requireAuth,
  requireWorkspace,
  requireRoles("ADMIN", "SUPERADMIN", "HR") as any,
  async (req: any, res, next) => {
    try {
      const { id } = req.params;
      const { accountManager, escalationManager, supportContact } =
        req.body || {};

      async function resolveContact(input: any) {
        if (!input?.userId) return null;

        // 1. Try User collection directly (in case a User _id was passed)
        let u: any = await User.findOne({ _id: input.userId, workspaceId: req.workspaceObjectId })
          .select("name fullName firstName lastName email phone mobile contactNo personalContact")
          .lean()
          .exec();

        // 2. If not found, try Employee collection → then find linked User by email
        if (!u) {
          const emp: any = await Employee.findOne({ _id: input.userId, workspaceId: req.workspaceObjectId })
            .select("email officialEmail companyEmail")
            .lean()
            .exec();
          if (emp) {
            const empEmail = (emp.officialEmail || emp.companyEmail || emp.email || "").toLowerCase();
            if (empEmail) {
              // Same workspace as the Employee row it came from — never another company's login.
              u = await User.findOne({ email: empEmail, ...(req.workspaceObjectId ? { workspaceId: req.workspaceObjectId } : {}) })
                .select("name fullName firstName lastName email phone mobile contactNo personalContact")
                .lean()
                .exec();
            }
          }
        }

        if (!u) return null;

        return {
          userId: u._id,
          name:
            u.name ||
            u.fullName ||
            [u.firstName, u.lastName].filter(Boolean).join(" ") ||
            "",
          email: u.email || "",
          phone: u.phone || u.mobile || u.contactNo || u.personalContact || "",
        };
      }

      const team: any = {};
      if (accountManager) team.accountManager = await resolveContact(accountManager);
      if (escalationManager) team.escalationManager = await resolveContact(escalationManager);
      if (supportContact) team.supportContact = await resolveContact(supportContact);

      // Try Customer (workspace-scoped)
      const acctQuery: any = { _id: id };
      if (!isPlumtripsStaff(req) && req.workspaceObjectId) acctQuery.workspaceId = req.workspaceObjectId;

      let doc: any = await Customer.findOneAndUpdate(
        acctQuery,
        { $set: { accountTeam: team } },
        { new: true },
      )
        .lean()
        .exec();

      // Fallback to Vendor
      if (!doc) {
        doc = await Vendor.findOneAndUpdate(
          acctQuery,
          { $set: { accountTeam: team } },
          { new: true },
        )
          .lean()
          .exec();
      }

      if (!doc) {
        return res.status(404).json({ error: "Customer/Vendor not found" });
      }

      res.json({ ok: true, accountTeam: (doc as any).accountTeam });
    } catch (err) {
      next(err);
    }
  },
);

// ── PATCH /api/customers/:id ─────────────────────────────────────────────────
// Generic field update for Zoho-imported business records (no onboarding doc).
// requireRoles below already restricts this handler to staff (ADMIN/SUPERADMIN/HR) —
// no CUSTOMER-portal caller can ever reach it. Staff may edit ANY customer record
// (same "staff = platform-wide" scope as GET /:id above), so the update is no
// longer additionally scoped by the target document's (unreliable) workspaceId
// field — see docs/audits/company-data-mismatch-audit.md for why that equality
// check only ever "worked" by accident.
router.patch(
  "/:id",
  validateObjectId("id"),
  requireAuth,
  requireWorkspace,
  requireRoles("ADMIN", "SUPERADMIN", "HR") as any,
  // Edits ANY company's record: Plumtrips staff only (requireRoles' ADMIN
  // alias also admits a customer company's TENANT_ADMIN / WORKSPACE_ADMIN).
  requirePlatformAdmin as any,
  async (req: any, res, next) => {
    try {
      const { id } = req.params;

      // A save that didn't persist must never report success. Reject up
      // front — before any write — rather than silently letting Mongoose's
      // strict-mode cast drop the offending keys and returning {ok:true}
      // regardless (see docs/audits/business-form-persistence-audit.md).
      if (req.body && ("gstRegistrations" in req.body || "gstRegistrationsRev" in req.body)) {
        return res.status(400).json({
          error: "GST registrations are edited through /api/customers/:id/gst-registrations.",
          code: "USE_GST_REGISTRATIONS",
        });
      }

      const unrecognized = findUnrecognizedCustomerFields(req.body || {});
      if (unrecognized.length > 0) {
        return res.status(400).json({
          error: "UNRECOGNIZED_FIELDS",
          message:
            `These submitted fields don't match any Customer schema path and would be ` +
            `silently discarded rather than saved: ${unrecognized.join(", ")}`,
          unrecognizedFields: unrecognized,
        });
      }

      // Multi-GST: defaultSellerGstin, if provided, must match an ACTIVE
      // company gstProfile. Empty/absent is valid (means global default).
      // Not re-validated against later deactivation — resolveSellerGstProfile
      // falls through safely for a stale value.
      if (typeof req.body.defaultSellerGstin === "string" && req.body.defaultSellerGstin.trim() !== "") {
        const gstin = req.body.defaultSellerGstin.trim().toUpperCase();
        const companySettings = await getCompanySettings();
        const activeGstins = new Set(
          ((companySettings.gstProfiles || []) as any[])
            .filter((p) => p.active)
            .map((p) => String(p.gstin).toUpperCase()),
        );
        if (!activeGstins.has(gstin)) {
          return res.status(400).json({
            error: "DEFAULT_SELLER_GSTIN_NOT_FOUND",
            message: `defaultSellerGstin "${req.body.defaultSellerGstin}" does not match any active company GST registration`,
          });
        }
        req.body.defaultSellerGstin = gstin;
      }

      // GST status: REGISTERED needs a valid GSTIN (format + check digit +
      // PAN match when a PAN is set); UNREGISTERED (B2C) / NOT_SET need none
      // and nothing is deleted. Checked only when this save touches GST.
      const gstSent = req.body.gstNumber ?? req.body.gstin;
      if (req.body.gstStatus !== undefined || gstSent !== undefined) {
        if (
          req.body.gstStatus !== undefined &&
          !(GST_STATUSES as readonly string[]).includes(String(req.body.gstStatus).trim().toUpperCase())
        ) {
          return res.status(400).json({ error: "GST status must be REGISTERED, UNREGISTERED or NOT_SET", code: "GST_STATUS_INVALID" });
        }
        if (req.body.gstStatus !== undefined) req.body.gstStatus = normalizeGstStatus(req.body.gstStatus);
        const current: any = await Customer.findById(id).select("gstStatus gstNumber panNumber gstRegistrations._id").lean();
        const status = normalizeGstStatus(req.body.gstStatus ?? current?.gstStatus);
        // A company with GST registrations: its status rules (no Registered
        // with none active) are the service's, checked in applyLegacyGstFields.
        const registrationsOwnStatus = gstSent === undefined && (current?.gstRegistrations?.length || 0) > 0;
        if (status === "REGISTERED" && !registrationsOwnStatus) {
          const panSent = req.body.panNumber ?? req.body.pan;
          const gstErr = validateRegisteredGstin(
            gstSent !== undefined ? gstSent : current?.gstNumber,
            typeof panSent === "string" && panSent.trim() ? panSent : current?.panNumber,
          );
          if (gstErr) return res.status(400).json({ error: gstErr, code: "GSTIN_INVALID" });
          if (typeof gstSent === "string") req.body.gstNumber = gstSent.trim().toUpperCase();
        }
      }

      // Default invoice layout: All-inclusive only for an Unregistered (B2C)
      // client; moving a client off Unregistered drops it back to Separate.
      if (req.body.defaultInvoiceLayout !== undefined || req.body.gstStatus !== undefined) {
        const current: any = await Customer.findById(id).select("gstStatus defaultInvoiceLayout").lean();
        const layout = resolveDefaultInvoiceLayout(
          req.body.defaultInvoiceLayout,
          normalizeGstStatus(req.body.gstStatus ?? current?.gstStatus),
          current?.defaultInvoiceLayout,
        );
        if (layout.refused) return res.status(400).json(layout.refused);
        if (layout.value) req.body.defaultInvoiceLayout = layout.value;
        else delete req.body.defaultInvoiceLayout;
      }

      // GST registrations (R2): the company GSTIN and its state are owned by
      // services/gstRegistrations.ts. A GSTIN sent here becomes the default
      // registration through the service; nothing below $sets it raw.
      let gstForForm: string | undefined;
      try {
        gstForForm = await applyLegacyGstFields(
          id,
          req.body,
          { actorId: String(req.user?._id || req.user?.id || ""), source: "PATCH /customers/:id" },
          { canManageGst: await canManageGstRegistrations(req) },
        );
      } catch (e) {
        if (sendGstRegistrationError(res, e)) return;
        throw e;
      }

      const updated = await Customer.findOneAndUpdate(
        { _id: id },
        { $set: { ...req.body, updatedAt: new Date() } },
        { new: true },
      ).lean();

      if (!updated) {
        return res.status(404).json({ error: "Customer not found" });
      }
      if (gstForForm !== undefined) req.body.gstNumber = gstForForm; // onboarding form copy below

      // Sync to Onboarding formPayload if onboardingId exists
      if ((updated as any).onboardingId) {
        try {
          const syncFields: Record<string, any> = {};

          // Legal name — sent as name/companyName
          if (req.body.companyName !== undefined || req.body.name !== undefined) {
            syncFields["formPayload.legalName"] = req.body.companyName || req.body.name;
          }

          // GST — canonical field is gstNumber; gstin kept as a fallback for
          // any caller still on the old alias.
          const gstIn = req.body.gstNumber ?? req.body.gstin;
          if (gstIn !== undefined) {
            syncFields["formPayload.gstNumber"] = gstIn;
          }

          // PAN — canonical field is panNumber; pan kept as a fallback.
          const panIn = req.body.panNumber ?? req.body.pan;
          if (panIn !== undefined) {
            syncFields["formPayload.panNumber"] = panIn;
          }

          // Official email — canonical field is email; officialEmail kept as
          // a fallback for any caller still on the old alias.
          const officialEmailIn = req.body.email ?? req.body.officialEmail;
          if (officialEmailIn !== undefined) {
            syncFields["formPayload.officialEmail"] = officialEmailIn;
          }

          // Direct field mappings (same name), with a nested req.body.address.*
          // fallback for the address fields now that the flat top-level
          // addressLine1/city/country/pincode keys are no longer sent.
          const directFields = [
            "registeredAddress",
            "entityType",
            "industry",
            "website",
            "employeesCount",
            "incorporationDate",
            "description",
          ];
          directFields.forEach((f) => {
            if (req.body[f] !== undefined) {
              syncFields[`formPayload.${f}`] = req.body[f];
            }
          });

          const addressFieldMap: Record<string, string> = {
            addressLine1: "street",
            addressLine2: "street2",
            city: "city",
            country: "country",
            pincode: "pincode",
          };
          Object.entries(addressFieldMap).forEach(([formPayloadKey, addressKey]) => {
            const val = req.body.address?.[addressKey] ?? req.body[formPayloadKey];
            if (val !== undefined) {
              syncFields[`formPayload.${formPayloadKey}`] = val;
            }
          });

          // Bank — sent nested today (req.body.bank.*), flat keys kept as a
          // fallback for any other caller still on the old shape.
          const bodyBank = req.body.bank || {};
          const bankNameIn = bodyBank.bankName ?? req.body.bankName;
          const bankAccountIn = bodyBank.accountNumber ?? req.body.bankAccountNumber;
          const bankIfscIn = bodyBank.ifsc ?? req.body.bankIfsc;
          const bankBranchIn = bodyBank.branch ?? req.body.bankBranch;
          if (bankNameIn !== undefined) {
            syncFields["formPayload.bank.bankName"] = bankNameIn;
          }
          if (bankAccountIn !== undefined) {
            syncFields["formPayload.bank.accountNumber"] = bankAccountIn;
          }
          if (bankIfscIn !== undefined) {
            syncFields["formPayload.bank.ifsc"] = bankIfscIn;
          }
          if (bankBranchIn !== undefined) {
            syncFields["formPayload.bank.branch"] = bankBranchIn;
          }

          if (Object.keys(syncFields).length > 0) {
            const { default: Onboarding } = await import("../models/Onboarding.js");
            await Onboarding.findByIdAndUpdate((updated as any).onboardingId, { $set: syncFields });
            console.log(
              "[PATCH /customers/:id] synced",
              Object.keys(syncFields).length,
              "fields to Onboarding",
              (updated as any).onboardingId,
            );
          }
        } catch (err) {
          console.error("[PATCH /customers/:id] onboarding sync failed:", err);
        }
      }

      return res.json({ ok: true, customer: updated });
    } catch (err) {
      next(err);
    }
  },
);

export default router;
