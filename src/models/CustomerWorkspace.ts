import mongoose, { Schema, type Document, type Model } from "mongoose";
import { newWorkspaceSuppliers } from "../services/flightSuppliers/defaults.js";

/* ── Feature-flag shape ──────────────────────────────────────────── */
export interface WorkspaceFeatures {
  sbtEnabled: boolean;
  approvalFlowEnabled: boolean;
  approvalDirectEnabled: boolean;
  flightBookingEnabled: boolean;
  hotelBookingEnabled: boolean;
  visaEnabled: boolean;
  miceEnabled: boolean;
  forexEnabled: boolean;
  esimEnabled: boolean;
  payrollEnabled: boolean;
  performanceEnabled: boolean;
  attendanceEnabled: boolean;
  leaveEnabled: boolean;
  onboardingEnabled: boolean;
  analyticsEnabled: boolean;
  expenseBandEnabled: boolean;
  expensesEnabled?: boolean;
  // Cash advances (System B). Opt-in per workspace; REQUIRES expensesEnabled.
  // Schema default false; NOT auto-seeded by getDefaultFeaturesForPlan.
  advancesEnabled?: boolean;
  travelFormEnabled?: boolean;

  // Coarse-grained module flags (Phase 1 SaaS tiering)
  hrmsEnabled?: boolean;
  crmEnabled?: boolean;
  vouchersEnabled?: boolean;
  invoicesEnabled?: boolean;
  ticketsEnabled?: boolean;

  // CSTEP Travel & Claim Portal module master switch. SCHEMA DEFAULT false —
  // new module, not part of any tenant plan preset yet; granted only by
  // superadmin toggle.
  cstepEnabled?: boolean;

  // PlumConnect WhatsApp inbox (Slice 4b). SCHEMA DEFAULT false; not in any
  // plan preset; HOUSE is entitled by the requireFeature bypass.
  plumconnectEnabled?: boolean;

  // Plumtrips Rewards client view (loyalty Phase 2). VISIBILITY only: points
  // are earned whatever this says (services/loyalty.ts never reads it).
  // SCHEMA DEFAULT false; not in any plan preset — superadmin toggle only.
  loyaltyRewardsEnabled?: boolean;
  // Travel Policy module (docs/audits/travel-policy-audit.md, D5): the client
  // portal's Travel Policy tab + /api/workspace/travel-policy. SCHEMA DEFAULT
  // false; not in any plan preset — Workspace Manager toggle only. Plumtrips
  // staff can prepare a policy from Admin → Travel Policy while it is off.
  travelPolicyEnabled?: boolean;
  // Workspace projects (docs/audits/cstep-config-audit.md §8): the client
  // portal's Projects tab + /api/workspace/projects for the Workspace Leader.
  // SCHEMA DEFAULT false; Workspace Manager toggle only. Plumtrips staff manage
  // any workspace's projects from Admin → Projects whatever this says, and the
  // request form offers a workspace's projects whenever its published
  // workflow asks for one (project.mode) — this switch is client editing only.
  projectsEnabled?: boolean;
  // Request-form Holidays tab in an approval workspace (audit §23.1 item 9).
  // NO SCHEMA DEFAULT: missing means ON, so every workspace keeps the tab
  // until Workspace Manager turns it off. Only an explicit false hides it.
  holidaysEnabled?: boolean;
  // Partner revenue share dashboard (/api/my-bookings/revenue). SCHEMA
  // DEFAULT false; set only by routes/admin.partnerRevenue.ts when a partner
  // config is saved (= its `enabled`) or removed (false).
  revenueShareEnabled?: boolean;
  // Partner case tracker (/api/partner/cases): a partner workspace's view of
  // the leads it sent through its partner links. SCHEMA DEFAULT false; not in
  // any plan preset — set only from the Workspace Manager features toggle.
  partnerCasesEnabled?: boolean;
  // Approval live search: show the selling price (margin applied, never our
  // net) per flight fare / hotel room. SCHEMA DEFAULT false, no backfill;
  // read with === true (req.workspace is lean, so a missing key is OFF). Not
  // in any plan preset — set only from the Workspace Manager features toggle,
  // which audits each change (WorkspaceFeatureAudit).
  approvalFlightPricesEnabled?: boolean;
  approvalHotelPricesEnabled?: boolean;
}

export type WorkspacePlan = "trial" | "starter" | "growth" | "enterprise";
export type OnboardingStep =
  | "registered"
  | "plan_selected"
  | "workspace_configured"
  | "team_invited"
  | "complete";

export interface CustomerWorkspaceDocument extends Document {
  customerId: string;
  slug?: string;
  phone?: string;
  source?: "SUPERADMIN" | "SELF_SERVICE";

  // Tenant Type — set ONLY by SaaS HRMS signup path; absent for Travel workspaces
  tenantType?: "SAAS_HRMS";

  // Company identity
  companyName: string;
  companyLogo?: string;
  companyLogoKey?: string;
  themePreset?: "midnight" | "ivory" | "royal";
  gstNumber?: string;
  pan?: string;
  industry?: string;
  employeeCount?: string;
  address?: {
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    pincode?: string;
    country?: string;
  };

  // Existing (legacy / workspace resolution + invite gating)
  allowedDomains: string[];
  allowedEmails: string[];
  accessMode: "INVITE_ONLY" | "COMPANY_DOMAIN" | "EMAIL_ALLOWLIST";

  defaultApproverEmails: string[];
  canApproverCreateUsers: boolean;
  canApproverManageTravellers: boolean;
  userCreationEnabled: boolean;

  userCreationAllowlistEmails: string[];
  userCreationAllowlistDomains: string[];
  userCreationAllowlistUpdatedBy: string;
  userCreationAllowlistUpdatedAt?: Date;

  travelMode: "SBT" | "FLIGHTS_ONLY" | "HOTELS_ONLY" | "BOTH" | "APPROVAL_FLOW";

  config: {
    travelFlow: "SBT" | "APPROVAL_FLOW" | "APPROVAL_DIRECT" | "HYBRID";
    approval: {
      requireL2: boolean;
      requireL0: boolean;
      requireProposal: boolean;
    };
    tokenExpiryHours: number;
    features: WorkspaceFeatures;

    // Expense base currency (FX slice 0, 2026-09-16). The ONE currency every
    // expense total, cap, threshold, report and analytics figure for this
    // workspace is expressed in. Each Expense line freezes its conversion
    // into this currency at entry (Expense.amountBase). ISO-4217, uppercase.
    // Absent on every workspace created before this field existed → read as
    // "INR" everywhere (schema default + services/expenseFx.service.ts), so
    // no backfill is required for correctness.
    baseCurrency?: string;

    /** Policy Compliance: what counts as a domestic trip. Absent = "INDIA". Set from Travel Policy (audited). */
    policyDomesticBasis?: "INDIA" | "WORK_COUNTRY";

    // RETIRED (approval-engine sub-step 4, 2026-09-16): expenseEscalationThreshold,
    // seniorApproverId and advanceEscalationThreshold moved to
    // ExpenseApprovalPolicy.legacyEscalation (models/ExpenseApprovalPolicy.ts)
    // so the expense module has ONE settings home. Migrated by
    // scripts/migrate-expense-policy-thresholds-2026-09-16.ts; no longer read
    // from here by anything.

    // Visa approval gate (2026-08-10). false/absent = OFF, and OFF is the
    // schema default: a submitted visa request goes straight to the
    // Plumtrips concierge desk exactly as it always has. When true, submit
    // routes the request to the workspace's own approver first and ops
    // cannot see it until they approve. Opt-in per workspace precisely
    // because there are live workspaces submitting today — a universal gate
    // would change their behaviour on deploy. See
    // infra/design/visa-approval-flow-2026-08-10.md.
    visaApprovalRequired?: boolean;
  };

  // Subscription / billing
  plan: WorkspacePlan;
  planActivatedAt?: Date;
  planExpiresAt?: Date;
  trialEndsAt?: Date;
  razorpaySubscriptionId?: string;

  // Onboarding state machine
  onboardingStep: OnboardingStep;
  onboardingCompletedAt?: Date;

  // Account management
  accountManagerId?: Schema.Types.ObjectId;
  contractStartDate?: Date;
  contractEndDate?: Date;
  notes?: string;

  // Verification
  isEmailVerified: boolean;
  emailVerificationToken?: string;
  emailVerificationExpiry?: Date;

  // Payroll configuration
  payrollConfig?: {
    pfApplicable: boolean;
    pfBasis: string;
    pfCap: number;
    esiApplicable: boolean;
    esiGrossLimit: number;
    ptApplicable: boolean;
    ptState: string;
    payrollCycleDate: number;
    taxRegimeDefault: string;
    lopDeductionEnabled: boolean;
    payslipFooterNote: string;
  };

  // Attendance configuration
  attendanceConfig?: {
    workingDays: string[];
    shiftStart: string;
    shiftEnd: string;
    graceMinutes: number;
    halfDayHours: number;
    minHoursForPresent: number;
  };

  // SBT Business Wallet — a CREDIT LINE per company (services/sbtWallet.ts):
  // available = creditLimit − used. Bookings raise `used`; cancellation
  // refunds, payments received and credit adjustments lower it. No monthly
  // reset. Every move is an SBTWalletLedger row.
  sbtOfficialBooking?: {
    enabled: boolean;
    creditLimit?: number;
    used?: number;
    /** The ≥80% usage email went out; cleared once usage drops below 80%. */
    usageAlertSent?: boolean;
    lastPaymentAt?: Date | null;
    /** Set by scripts/migrate-wallet-credit-line.ts. */
    creditLineMigratedAt?: Date | null;
    /**
     * POSTPAID (absent = POSTPAID, today's credit line) or PREPAID: the company
     * spends only what it paid in — the credit limit is held at 0, so a booking
     * passes only while `used` is negative (an advance). The limit in force when
     * the company went Prepaid waits in prepaidSavedLimit and comes back on the
     * switch to Postpaid. Changed only by services/sbtWalletMode.ts (audited as
     * an SBTWalletLedger MODE_CHANGE row). docs/specs/sbt-to-manual-booking-spec.md §3.6.
     */
    billingMode?: "POSTPAID" | "PREPAID";
    prepaidSavedLimit?: number | null;
    /** LEGACY (monthly model) — read only by the migration. */
    monthlyLimit: number;
    currentMonthSpend: number;
    lastResetMonth: string;
  };

  /**
   * Who Manual Booking invoices are made out to by default (traveller billing,
   * docs/audits/traveller-billing-audit.md §7). Absent = COMPANY = as before.
   * TRAVELLER: a booking needs a bill-to on it (ManualBooking.billTo, set by
   * staff) before it can be invoiced. Saved only by PUT
   * /api/superadmin/workspaces/:id/billing-mode.
   */
  billingMode?: "COMPANY" | "TRAVELLER";

  /** SBT invoicing settings (spec §3.7, D-10: staff only). */
  sbtBilling?: {
    /** A Personal (Razorpay) booking may be invoiced to the company. Default OFF. */
    allowPersonalInvoiceToCompany?: boolean;
    updatedBy?: string;
    updatedAt?: Date;
  };

  // Admin user (set after first user creation during self-service signup)
  adminUserId?: Schema.Types.ObjectId;

  // Legacy orphan flag (migration)
  _isLegacyOrphan?: boolean;

  // Demo Platform — workspace flagged as demo (seed data, hidden from real reports)
  isDemo?: boolean;

  /**
   * Which flight suppliers this workspace uses ({ TBO: true, BONTON: false }).
   * NEVER selected by default: a supplier must not reach a customer reply, and
   * whole workspaces / `config` do (GET /workspace/config). Read and changed
   * only through services/flightSuppliers/settings.ts (rules + audit log).
   */
  flightSuppliers?: Record<string, boolean>;

  status: "ACTIVE" | "INACTIVE" | "DELETED";
  createdAt?: Date;
  updatedAt?: Date;
}

/* ── Static methods ──────────────────────────────────────────────── */
export interface CustomerWorkspaceModel extends Model<CustomerWorkspaceDocument> {
  getDefaultFeaturesForPlan(plan: string): Partial<WorkspaceFeatures>;
}

/* ── Schema ──────────────────────────────────────────────────────── */

const CustomerWorkspaceSchema = new Schema<CustomerWorkspaceDocument>(
  {
    customerId: { type: String, required: true, index: true, unique: true },
    slug: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
      trim: true,
      lowercase: true,
    },

    // ── Company identity ──
    companyName: { type: String, trim: true, default: "" },
    companyLogo: { type: String },
    companyLogoKey: { type: String },
    themePreset: {
      type: String,
      enum: ["midnight", "ivory", "royal"],
      required: false,
    },
    gstNumber: { type: String, trim: true },
    pan: { type: String, trim: true },
    industry: { type: String, trim: true },
    employeeCount: { type: String, trim: true },
    address: {
      line1: { type: String },
      line2: { type: String },
      city: { type: String },
      state: { type: String },
      pincode: { type: String },
      country: { type: String, default: "India" },
    },

    // ── Access gating ──
    allowedDomains: { type: [String], default: [] },
    allowedEmails: { type: [String], default: [] },
    accessMode: {
      type: String,
      enum: ["INVITE_ONLY", "COMPANY_DOMAIN", "EMAIL_ALLOWLIST"],
      default: "INVITE_ONLY",
    },

    defaultApproverEmails: { type: [String], default: [] },
    canApproverCreateUsers: { type: Boolean, default: true },
    // Default ON — travellers are lower-risk than user/role management, and
    // the point of Traveller Profiles is removing booking friction for
    // whoever actually books (see docs/prd/traveller-profiles.md §2.2).
    canApproverManageTravellers: { type: Boolean, default: true },
    userCreationEnabled: { type: Boolean, default: false, index: true },

    userCreationAllowlistEmails: { type: [String], default: [] },
    userCreationAllowlistDomains: { type: [String], default: [] },
    userCreationAllowlistUpdatedBy: { type: String, default: "" },
    userCreationAllowlistUpdatedAt: { type: Date },

    travelMode: {
      type: String,
      enum: ["SBT", "FLIGHTS_ONLY", "HOTELS_ONLY", "BOTH", "APPROVAL_FLOW"],
      default: "APPROVAL_FLOW",
    },

    config: {
      travelFlow: {
        type: String,
        enum: ["SBT", "APPROVAL_FLOW", "APPROVAL_DIRECT", "HYBRID"],
        default: "APPROVAL_FLOW",
      },
      approval: {
        requireL2: { type: Boolean, default: true },
        requireL0: { type: Boolean, default: false },
        requireProposal: { type: Boolean, default: true },
      },
      tokenExpiryHours: { type: Number, default: 12 },
      // Expense base currency — SCHEMA DEFAULT "INR"; lean reads of legacy docs
      // get the same default from getWorkspaceBaseCurrency(). Only changeable
      // while the workspace has zero expenses (routes/expenseAdmin.ts).
      baseCurrency: { type: String, trim: true, uppercase: true, default: "INR" },
      policyDomesticBasis: { type: String, enum: ["INDIA", "WORK_COUNTRY"], default: "INDIA" },
      // expenseEscalationThreshold / seniorApproverId / advanceEscalationThreshold:
      // RETIRED — see ExpenseApprovalPolicy.legacyEscalation (sub-step 4).
      // Visa approval gate — SCHEMA DEFAULT false. Every existing workspace
      // reads false without a backfill, which is the whole point.
      visaApprovalRequired: { type: Boolean, default: false },
      features: {
        sbtEnabled: { type: Boolean, default: false },
        approvalFlowEnabled: { type: Boolean, default: true },
        approvalDirectEnabled: { type: Boolean, default: false },
        flightBookingEnabled: { type: Boolean, default: false },
        hotelBookingEnabled: { type: Boolean, default: false },
        visaEnabled: { type: Boolean, default: false },
        miceEnabled: { type: Boolean, default: false },
        forexEnabled: { type: Boolean, default: false },
        esimEnabled: { type: Boolean, default: false },
        payrollEnabled: { type: Boolean, default: false },
        performanceEnabled: { type: Boolean, default: false },
        attendanceEnabled: { type: Boolean, default: true },
        leaveEnabled: { type: Boolean, default: true },
        onboardingEnabled: { type: Boolean, default: false },
        analyticsEnabled: { type: Boolean, default: false },
        expenseBandEnabled: { type: Boolean, default: false },
        // Expenses module master switch. SCHEMA DEFAULT false — new workspaces
        // are gated off until granted by plan default or superadmin toggle. A
        // backfill sets this true on every pre-existing workspace before the
        // route gate ships (see scripts/backfill-expenses-feature.ts).
        expensesEnabled: { type: Boolean, default: false },
        // Cash advances (System B). Opt-in per workspace, gated BEHIND
        // expensesEnabled by the route mount. SCHEMA DEFAULT false and NOT seeded
        // by getDefaultFeaturesForPlan — granted only by superadmin toggle.
        advancesEnabled: { type: Boolean, default: false },
        travelFormEnabled: { type: Boolean, default: false },

        // Coarse-grained module flags (Phase 1 SaaS tiering)
        hrmsEnabled: { type: Boolean, default: true },
        crmEnabled: { type: Boolean, default: false },
        vouchersEnabled: { type: Boolean, default: false },
        invoicesEnabled: { type: Boolean, default: false },
        ticketsEnabled: { type: Boolean, default: false },
        // CSTEP Travel & Claim Portal master switch. SCHEMA DEFAULT false —
        // gated off until granted by superadmin toggle. Not enabled in any
        // tenant plan preset (see getDefaultFeaturesForPlan below).
        cstepEnabled: { type: Boolean, default: false },
        plumconnectEnabled: { type: Boolean, default: false },
        // Plumtrips Rewards client view — visibility only, see the interface.
        loyaltyRewardsEnabled: { type: Boolean, default: false },
        travelPolicyEnabled: { type: Boolean, default: false },
        projectsEnabled: { type: Boolean, default: false },
        // Missing = on (see the interface): deliberately no default.
        holidaysEnabled: { type: Boolean },
        // Approval live-search prices — see the interface.
        approvalFlightPricesEnabled: { type: Boolean, default: false },
        approvalHotelPricesEnabled: { type: Boolean, default: false },
        revenueShareEnabled: { type: Boolean, default: false },
        partnerCasesEnabled: { type: Boolean, default: false },
      },
    },

    // ── Subscription / billing ──
    plan: {
      type: String,
      enum: ["trial", "starter", "growth", "enterprise"],
      default: "trial",
    },
    planActivatedAt: { type: Date },
    planExpiresAt: { type: Date },
    trialEndsAt: { type: Date },
    razorpaySubscriptionId: { type: String },

    // ── Onboarding state machine ──
    onboardingStep: {
      type: String,
      enum: ["registered", "plan_selected", "workspace_configured", "team_invited", "complete"],
      default: "registered",
    },
    onboardingCompletedAt: { type: Date },

    // ── Account management ──
    accountManagerId: { type: Schema.Types.ObjectId, ref: "User" },
    contractStartDate: { type: Date },
    contractEndDate: { type: Date },
    notes: { type: String },

    // ── Verification ──
    isEmailVerified: { type: Boolean, default: false },
    emailVerificationToken: { type: String },
    emailVerificationExpiry: { type: Date },

    // ── Payroll configuration ──
    payrollConfig: {
      pfApplicable: { type: Boolean, default: true },
      pfBasis: { type: String, enum: ['CAPPED', 'ACTUAL'], default: 'CAPPED' },
      pfCap: { type: Number, default: 15000 },
      esiApplicable: { type: Boolean, default: true },
      esiGrossLimit: { type: Number, default: 21000 },
      ptApplicable: { type: Boolean, default: true },
      ptState: { type: String, default: 'Karnataka' },
      payrollCycleDate: { type: Number, default: 25 },
      taxRegimeDefault: { type: String, enum: ['OLD', 'NEW'], default: 'NEW' },
      lopDeductionEnabled: { type: Boolean, default: true },
      payslipFooterNote: { type: String, default: '' },
    },

    // ── Attendance configuration ──
    attendanceConfig: {
      workingDays: { type: [String], default: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'] },
      shiftStart: { type: String, default: '09:30' },
      shiftEnd: { type: String, default: '18:30' },
      graceMinutes: { type: Number, default: 15 },
      halfDayHours: { type: Number, default: 4.5 },
      minHoursForPresent: { type: Number, default: 2 },
    },

    // ── SBT Official Booking (per-workspace TBO wallet) ──
    sbtOfficialBooking: {
      enabled: { type: Boolean, default: false },
      // Credit line (no default: a company has no credit until Plumtrips sets a limit).
      creditLimit: { type: Number },
      used: { type: Number },
      usageAlertSent: { type: Boolean },
      lastPaymentAt: { type: Date },
      creditLineMigratedAt: { type: Date },
      // No default: absent = POSTPAID (services/sbtWalletMode.ts billingModeOf).
      billingMode: { type: String, enum: ["POSTPAID", "PREPAID"] },
      prepaidSavedLimit: { type: Number },
      // LEGACY monthly model — kept for the migration; nothing else reads them.
      monthlyLimit: { type: Number, default: 100000 },
      currentMonthSpend: { type: Number, default: 0 },
      lastResetMonth: { type: String, default: '' },
    },

    // Traveller billing (see the interface). No default: absent = COMPANY.
    billingMode: { type: String, enum: ["COMPANY", "TRAVELLER"] },

    // SBT invoicing settings (staff only). No defaults: absent = OFF.
    sbtBilling: {
      allowPersonalInvoiceToCompany: { type: Boolean },
      updatedBy: { type: String },
      updatedAt: { type: Date },
    },

    phone: { type: String, trim: true, default: "" },
    source: {
      type: String,
      enum: ["SUPERADMIN", "SELF_SERVICE"],
      default: "SUPERADMIN",
    },

    tenantType: {
      type: String,
      enum: ["SAAS_HRMS"],
      required: false,
      index: true,
    },

    // ── Admin user (set after signup) ──
    adminUserId: { type: Schema.Types.ObjectId, ref: "User" },

    // ── Migration flag ──
    _isLegacyOrphan: { type: Boolean },

    // ── Demo Platform ──
    isDemo: { type: Boolean, default: false, index: true },

    // See the interface. One key per supplier in services/flightSuppliers/registry.ts.
    flightSuppliers: { type: Schema.Types.Mixed, default: undefined, select: false },

    status: { type: String, default: "ACTIVE", index: true },
  },
  { timestamps: true },
);

/* ── New workspaces start with the platform's default flight suppliers ── */

CustomerWorkspaceSchema.pre("save", async function () {
  if (!this.isNew || this.get("flightSuppliers")) return;
  this.set("flightSuppliers", await newWorkspaceSuppliers(this.get("isDemo") === true));
});

// The upserts that may create a workspace (customerWorkspace.service.ts and others).
CustomerWorkspaceSchema.pre("findOneAndUpdate", async function () {
  if (this.getOptions().upsert !== true) return;
  const update = this.getUpdate() as Record<string, any> | null;
  if (!update || Array.isArray(update)) return;
  if (update.flightSuppliers || update.$set?.flightSuppliers || update.$setOnInsert?.flightSuppliers) return;
  const isDemo = (update.$setOnInsert?.isDemo ?? update.$set?.isDemo ?? update.isDemo) === true;
  this.setUpdate({ ...update, $setOnInsert: { ...(update.$setOnInsert || {}), flightSuppliers: await newWorkspaceSuppliers(isDemo) } });
});

/* ── Plan-to-features mapping ────────────────────────────────────── */

CustomerWorkspaceSchema.statics.getDefaultFeaturesForPlan = (
  plan: string,
): Partial<WorkspaceFeatures> => {
  const base: Partial<WorkspaceFeatures> = {
    approvalFlowEnabled: true,
    attendanceEnabled: true,
    leaveEnabled: true,
    hrmsEnabled: true,
  };
  const plans: Record<string, Partial<WorkspaceFeatures>> = {
    trial: { ...base },
    starter: {
      ...base,
      sbtEnabled: true,
      flightBookingEnabled: true,
      hotelBookingEnabled: true,
      crmEnabled: true,
      vouchersEnabled: true,
      invoicesEnabled: true,
      ticketsEnabled: true,
    },
    growth: {
      ...base,
      sbtEnabled: true,
      flightBookingEnabled: true,
      hotelBookingEnabled: true,
      payrollEnabled: true,
      performanceEnabled: true,
      analyticsEnabled: true,
      expensesEnabled: true,
      crmEnabled: true,
      vouchersEnabled: true,
      invoicesEnabled: true,
      ticketsEnabled: true,
    },
    enterprise: {
      ...base,
      sbtEnabled: true,
      flightBookingEnabled: true,
      hotelBookingEnabled: true,
      payrollEnabled: true,
      performanceEnabled: true,
      analyticsEnabled: true,
      expensesEnabled: true,
      visaEnabled: true,
      miceEnabled: true,
      forexEnabled: true,
      onboardingEnabled: true,
      esimEnabled: true,
      crmEnabled: true,
      vouchersEnabled: true,
      invoicesEnabled: true,
      ticketsEnabled: true,
    },
  };
  return plans[plan] || plans.trial;
};

const CustomerWorkspace: CustomerWorkspaceModel =
  (mongoose.models.CustomerWorkspace as CustomerWorkspaceModel) ||
  mongoose.model<CustomerWorkspaceDocument, CustomerWorkspaceModel>(
    "CustomerWorkspace",
    CustomerWorkspaceSchema,
  );

export default CustomerWorkspace;
