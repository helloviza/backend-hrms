import mongoose, { Document, Schema } from 'mongoose'

export type AccessLevel = 'NONE' | 'READ' | 'WRITE' | 'FULL'
export type ScopeLevel = 'NONE' | 'OWN' | 'TEAM' | 'WORKSPACE' | 'ALL'

export interface ModulePermission {
  access: AccessLevel
  scope: ScopeLevel
}

const modulePermissionSchema = new Schema<ModulePermission>(
  {
    access: { type: String, enum: ['NONE', 'READ', 'WRITE', 'FULL'], default: 'NONE' },
    scope: { type: String, enum: ['NONE', 'OWN', 'TEAM', 'WORKSPACE', 'ALL'], default: 'NONE' },
  },
  { _id: false }
)

export type PermissionStatus = 'active' | 'suspended' | 'revoked'
export type PermissionTier = 0 | 1 | 2 | 3
export type PermissionRoleType = 'EMPLOYEE' | 'CLIENT' | 'VENDOR' | 'SUPERADMIN'
export type PermissionSource = 'onboarding' | 'manual' | 'migration' | 'system'

export interface UserPermissionDoc extends Document {
  userId: string
  email: string
  workspaceId: string
  universe: 'STAFF' | 'CUSTOMER' | 'VENDOR'
  source: PermissionSource

  level: {
    code: string
    name: string
    designation: string
  }

  status: PermissionStatus
  tier: PermissionTier
  grantedModules: string[]
  roleType: PermissionRoleType

  suspendedAt: Date | null
  revokedAt: Date | null
  suspendReason: string
  revokeReason: string

  modules: {
    // HR & People
    myProfile: ModulePermission
    attendance: ModulePermission
    leaves: ModulePermission
    leaveApprovals: ModulePermission
    holidays: ModulePermission
    holidayManagement: ModulePermission
    orgChart: ModulePermission
    policies: ModulePermission
    teamProfiles: ModulePermission
    teamPresence: ModulePermission
    teamCalendar: ModulePermission
    hrWorkspace: ModulePermission
    onboarding: ModulePermission
    people: ModulePermission
    masterData: ModulePermission

    // Payroll
    payroll: ModulePermission
    payrollAdmin: ModulePermission

    // Bookings & Billing
    adminQueue: ModulePermission
    manualBookings: ModulePermission
    invoices: ModulePermission
    creditnotes: ModulePermission
    reports: ModulePermission
    companySettings: ModulePermission
    adminVouchers: ModulePermission
    voucherExtract: ModulePermission

    // Admin & System
    analytics: ModulePermission
    workspaceSettings: ModulePermission
    accessConsole: ModulePermission
    sbt: ModulePermission
    /** HOUSE only: real (not TEST) own HOUSE Travelbox bookings — services/houseSbt.ts. Per person; NONE in every template. */
    sbtRealBookings: ModulePermission

    // Travel (Customer universe)
    sbtSearch: ModulePermission
    sbtBookings: ModulePermission
    sbtRequest: ModulePermission
    approvals: ModulePermission
    travelSpend: ModulePermission

    // Vendor universe
    vendorProfile: ModulePermission

    // Vendors module (staff managing vendor onboarding/pipeline/master data)
    vendorManagement: ModulePermission

    // Operations
    supportTickets: ModulePermission
    tasks: ModulePermission
    directCustomers: ModulePermission

    // Sales CRM
    leads?: ModulePermission
    crmContacts?: ModulePermission
    crmCompanies?: ModulePermission

    // CSTEP Travel & Claim Portal
    cstep: ModulePermission

    // PlumConnect inbox — PER-DEPARTMENT capabilities (Slice 7; replaces the
    // single `plumconnect` key of Slice 4b, which no code reads any more —
    // scripts/plumconnect-permission-lines-migrate.ts folds a legacy grant
    // into these). One {access, scope} per business line the Intent Engine
    // routes to (Conversation.businessLine: plumtrips | helloviza |
    // concierge) plus one for the threads that belong to NO line — support
    // conversations, lead threads the menu has not routed yet, and the
    // system kinds (expense bot / arrival / trip alerts). A conversation is
    // checked against exactly one of the four (services/plumconnect/
    // access.ts lineOfConversation): an agent can be FULL/ALL on helloviza
    // and NONE on plumtrips, and never sees a plumtrips thread.
    //   READ  = see the line's conversations in scope
    //   WRITE = reply / note / assign to self / resolve / reopen
    //   FULL  = (+ALL) reassign to others
    //   scope OWN = assigned to me, ALL = every conversation on that line
    // ADMIN/SUPERADMIN are FULL/ALL on all four by role. Dark-launch posture
    // like visaScreening: NONE in every level template, granted per-user in
    // AccessConsole (PLUMCONNECT group). Gated on the plumconnectEnabled
    // workspace feature (HOUSE bypasses requireFeature).
    plumconnectPlumtrips: ModulePermission
    plumconnectHelloviza: ModulePermission
    plumconnectConcierge: ModulePermission
    plumconnectSupport: ModulePermission

    // Visa Application (concierge console) — READ = view applications,
    // WRITE = work applications (concierge agent), FULL = manage fees and
    // rules (concierge lead). Not yet used by any route (see routes/visa.ts,
    // which gates on requireWorkspace + visaEnabled instead) — wired now so
    // it's grantable ahead of the concierge console phase.
    visaApplication: ModulePermission
    // Screening authority (2026-08-12) — a SIBLING capability to
    // visaApplication, deliberately not a higher tier on it. Screening is a
    // different job, not "more than WRITE": a screening officer judges the
    // applicant's evidence (accept/reject a document, raise and resolve a
    // discrepancy), while a concierge owns the customer relationship and the
    // coordination. Someone can legitimately hold either without the other.
    //
    // Granted to NO level template yet — see
    // infra/audit/visa-screening-authority-model-2026-08-12.md. The key
    // exists so it CAN be granted. RULED 2026-08-12: granted PER-USER,
    // independent of level — no level template carries it, so changing
    // someone's level will not revoke it and off-boarding must do so
    // explicitly. Nothing enforces it until VISA_SCREENING_ENFORCEMENT is
    // raised above "off" (config/visaScreening.ts).
    visaScreening: ModulePermission
    /**
     * consumerContactPII — the authority to SEE a consumer's contact
     * details on a cross-consumer ops surface, not the authority to reach
     * that surface at all.
     *
     * A SIBLING of visaApplication, on the visaScreening precedent, and
     * deliberately not a higher tier of it. visaApplication answers "may
     * this person work visa cases"; a concierge needs that at WRITE to do
     * their job and gets it. This answers the separate question "may this
     * person read the email address and phone number of every consumer who
     * ever touched the funnel" — a marketing-list-shaped power that a
     * caseworker does not need to work a case, and that someone can
     * legitimately hold without the other.
     *
     * Because it is separate, the Master Sheet MASKS BY DEFAULT: a reader
     * with visaApplication at FULL still sees i•••@gmail.com until this is
     * granted. If it were a tier of visaApplication, every concierge lead
     * would have been handed the whole contact list by a permission granted
     * for a different reason.
     *
     * Granted to NO level template — same posture and same reasoning as
     * visaScreening: which levels should carry it is a product decision
     * about the ops team, and a per-user grant means changing someone's
     * level cannot silently confer or revoke it. Off-boarding must revoke
     * it explicitly.
     */
    consumerContactPII: ModulePermission
    /**
     * travellerIdentityPII — the authority to SEE a traveller's identity
     * document numbers UNMASKED on a cross-tenant ops surface: the passport
     * number (and its echoes — MRZ line 2, the scan's document number, the
     * typed-vs-scan comparison) and visa numbers in the visa wallet.
     *
     * A SIBLING of manualBookings / visaApplication on the consumerContactPII
     * precedent, and deliberately not a tier of either. Those answer "may
     * this person work bookings / visa cases"; this answers the separate
     * question "may this person read another client's passport numbers in
     * full" — a document-dump-shaped power that neither job needs by
     * default. Because it is separate, every OPS / cross-tenant traveller
     * read MASKS BY DEFAULT (last-4 via maskTailId) and unmasks only for a
     * holder; SUPERADMIN bypasses, as everywhere.
     *
     * SCOPE, precisely: the HOUSE/ops surfaces only —
     * routes/admin.travellers.ts and routes/admin.visa.roster.ts. The
     * customer's OWN-workspace detail (routes/workspace.travellers.ts
     * GET /:id) stays unmasked for an active member: booking a colleague's
     * saved traveller needs the real number, and that is the member's own
     * data inside their own tenant, not a cross-tenant read.
     *
     * Granted to NO level template — same posture and reasoning as
     * visaScreening / consumerContactPII: per-user, so a level change can
     * neither confer nor revoke it, and off-boarding must revoke explicitly.
     * READ is the whole grant; there is no write path behind this key.
     */
    travellerIdentityPII: ModulePermission
    /**
     * trainingReports — the authority to SEE the org-wide Learning Hub
     * progress report (GET /api/training/report + /export,
     * routes/trainingReport.ts): every staff member's training status.
     *
     * A sibling on the consumerContactPII / travellerIdentityPII precedent,
     * deliberately NOT tied to `people`: the report is visible only to
     * whoever an admin explicitly grants it to in the Access Console,
     * whatever their HR access. HOUSE-only at the route (training is
     * HOUSE-only); SUPERADMIN bypasses, as everywhere.
     *
     * Granted to NO level template — per-user, so a level change can
     * neither confer nor revoke it, and off-boarding must revoke it
     * explicitly. READ is the whole grant; there is no write path.
     */
    trainingReports: ModulePermission
    /**
     * loyalty — Loyalty Points admin (routes/admin.loyalty.ts, HOUSE only):
     * READ views settings, accounts and ledgers; FULL changes settings, links
     * customers, reconciles and makes manual adjustments. Granted to NO level
     * template — per-user, on the trainingReports precedent.
     */
    loyalty: ModulePermission
    /**
     * invoiceDelete / invoiceReissue — "Delete invoice" and "Cancel for
     * reissue" + "Release reservation" on /admin/invoices
     * (services/invoiceReissue.ts). Any access above NONE grants the action;
     * each also requires invoices WRITE. Granted to NO level template.
     */
    invoiceDelete: ModulePermission
    invoiceReissue: ModulePermission
    /** Client GST registrations — services/gstRegistrationAccess.ts. Level only;
     * any access above NONE grants it; HOUSE staff only; no level template. */
    gstRegistrations: ModulePermission
    /** Client travel policies, staff entry (routes/travelPolicy.ts). Level only:
     * READ = view, WRITE+ = edit/publish; HOUSE staff only; no level template. */
    travelPolicy: ModulePermission
    /** SBT wallet billing mode + SBT invoicing settings (services/sbtWalletMode.ts).
     * Level only, FULL needed; HOUSE staff only; no level template. */
    walletBillingMode: ModulePermission
  }

  grantedBy: string
  grantedAt: Date
  updatedBy?: string
  updatedAt?: Date
}

const modulesSchema = new Schema(
  {
    // HR & People
    myProfile: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    attendance: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    leaves: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    leaveApprovals: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    holidays: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    holidayManagement: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    orgChart: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    policies: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    teamProfiles: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    teamPresence: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    teamCalendar: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    hrWorkspace: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    onboarding: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    people: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    masterData: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // Payroll
    payroll: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    payrollAdmin: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // Bookings & Billing
    adminQueue: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    manualBookings: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    invoices: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    creditnotes: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    reports: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    companySettings: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    adminVouchers: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    voucherExtract: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // Admin & System
    analytics: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    workspaceSettings: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    accessConsole: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    sbt: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    sbtRealBookings: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // Travel (Customer universe)
    sbtSearch: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    sbtBookings: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    sbtRequest: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    approvals: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    travelSpend: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // Vendor universe
    vendorProfile: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // Vendors module (staff managing vendor onboarding/pipeline/master data)
    vendorManagement: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // Operations
    supportTickets: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    tasks: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'OWN' }) },
    directCustomers: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'OWN' }) },

    // Sales CRM
    leads: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    crmContacts: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    crmCompanies: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // CSTEP Travel & Claim Portal
    cstep: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    // PlumConnect — per department (Slice 7). See the interface comment.
    plumconnectPlumtrips: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    plumconnectHelloviza: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    plumconnectConcierge: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    plumconnectSupport:   { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },

    // Visa Application (concierge console)
    visaApplication: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    visaScreening: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    consumerContactPII: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    travellerIdentityPII: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    trainingReports: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    loyalty: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    invoiceDelete: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    invoiceReissue: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    gstRegistrations: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    travelPolicy: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
    walletBillingMode: { type: modulePermissionSchema, default: () => ({ access: 'NONE', scope: 'NONE' }) },
  },
  { _id: false }
)

const userPermissionSchema = new Schema<UserPermissionDoc>(
  {
    userId: { type: String, required: true },
    email: { type: String, required: true, lowercase: true },
    workspaceId: { type: String, required: true },
    universe: { type: String, enum: ['STAFF', 'CUSTOMER', 'VENDOR'], required: true },

    level: {
      code: { type: String, required: true },
      name: { type: String, required: true },
      designation: { type: String, default: '' },
    },

    modules: { type: modulesSchema, default: () => ({}) },

    status: {
      type: String,
      enum: ['active', 'suspended', 'revoked'],
      default: 'active',
    },
    tier: {
      type: Number,
      enum: [0, 1, 2, 3],
      default: 0,
    },
    grantedModules: { type: [String], default: [] },
    roleType: {
      type: String,
      enum: ['EMPLOYEE', 'CLIENT', 'VENDOR', 'SUPERADMIN'],
      default: 'EMPLOYEE',
    },
    suspendedAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    suspendReason: { type: String, default: '' },
    revokeReason: { type: String, default: '' },

    source: {
      type: String,
      enum: ['onboarding', 'manual', 'migration', 'system'],
      default: 'manual',
    },

    grantedBy: { type: String, required: true },
    grantedAt: { type: Date, required: true, default: () => new Date() },
    updatedBy: { type: String },
    updatedAt: { type: Date },
  },
  { timestamps: false }
)

userPermissionSchema.index({ userId: 1 }, { unique: true })
userPermissionSchema.index({ email: 1 })
userPermissionSchema.index({ workspaceId: 1 })
userPermissionSchema.index({ universe: 1 })

export const UserPermission = mongoose.model<UserPermissionDoc>('UserPermission', userPermissionSchema)

export const ACCESS_LEVELS: AccessLevel[] = ['NONE', 'READ', 'WRITE', 'FULL']

/**
 * Returns true if `actual` access level is >= `required` access level.
 */
export function hasAccess(actual: AccessLevel, required: AccessLevel): boolean {
  return ACCESS_LEVELS.indexOf(actual) >= ACCESS_LEVELS.indexOf(required)
}
