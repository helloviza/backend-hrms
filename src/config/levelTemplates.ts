import type { ModulePermission } from '../models/UserPermission.js'

// ── Shorthands ────────────────────────────────────────────────────────────────
const FULL_OWN:   ModulePermission = { access: 'FULL',  scope: 'OWN'       }
const FULL_ALL:   ModulePermission = { access: 'FULL',  scope: 'ALL'       }
const FULL_WS:    ModulePermission = { access: 'FULL',  scope: 'WORKSPACE' }
const FULL_TEAM:  ModulePermission = { access: 'FULL',  scope: 'TEAM'      }
const WRITE_OWN:  ModulePermission = { access: 'WRITE', scope: 'OWN'       }
const WRITE_ALL:  ModulePermission = { access: 'WRITE', scope: 'ALL'       }
const WRITE_WS:   ModulePermission = { access: 'WRITE', scope: 'WORKSPACE' }
const WRITE_TEAM: ModulePermission = { access: 'WRITE', scope: 'TEAM'      }
const READ_OWN:   ModulePermission = { access: 'READ',  scope: 'OWN'       }
const READ_ALL:   ModulePermission = { access: 'READ',  scope: 'ALL'       }
const READ_WS:    ModulePermission = { access: 'READ',  scope: 'WORKSPACE' }
const READ_TEAM:  ModulePermission = { access: 'READ',  scope: 'TEAM'      }
const NONE:       ModulePermission = { access: 'NONE',  scope: 'NONE'      }

// ── Module map type ───────────────────────────────────────────────────────────
type ModulesTemplate = {
  // HR & People
  myProfile:         ModulePermission
  attendance:        ModulePermission
  leaves:            ModulePermission
  leaveApprovals:    ModulePermission
  holidays:          ModulePermission
  holidayManagement: ModulePermission
  orgChart:          ModulePermission
  policies:          ModulePermission
  teamProfiles:      ModulePermission
  teamPresence:      ModulePermission
  teamCalendar:      ModulePermission
  hrWorkspace:       ModulePermission
  onboarding:        ModulePermission
  people:            ModulePermission
  masterData:        ModulePermission
  // Payroll
  payroll:           ModulePermission
  payrollAdmin:      ModulePermission
  // Bookings & Billing
  adminQueue:        ModulePermission
  manualBookings:    ModulePermission
  invoices:          ModulePermission
  reports:           ModulePermission
  companySettings:   ModulePermission
  adminVouchers:     ModulePermission
  voucherExtract:    ModulePermission
  // Admin & System
  analytics:         ModulePermission
  workspaceSettings: ModulePermission
  accessConsole:     ModulePermission
  sbt:               ModulePermission
  // HOUSE only: may this person's OWN HOUSE Travelbox bookings be REAL? Off =
  // TEST mode (services/houseSbt.ts). NONE in every template: granted per
  // person in the Access Console (the visaScreening posture); Apply Template
  // resets it to off, a level change keeps it.
  sbtRealBookings:   ModulePermission
  // Travel (Customer universe)
  sbtSearch:         ModulePermission
  sbtBookings:       ModulePermission
  sbtRequest:        ModulePermission
  approvals:         ModulePermission
  travelSpend:       ModulePermission
  // Vendor universe
  vendorProfile:     ModulePermission
  vendorManagement?: ModulePermission
  // Operations
  supportTickets:    ModulePermission
  tasks:             ModulePermission
  directCustomers:   ModulePermission
  // Sales CRM
  crmContacts?:      ModulePermission
  crmCompanies?:     ModulePermission
  leads?:            ModulePermission
  // CSTEP Travel & Claim Portal
  cstep:             ModulePermission
  // PlumConnect (Slice 7) — one capability per department line + one for
  // no-line (support / unrouted / system) threads. NONE everywhere below;
  // granted per-user in AccessConsole (the visaScreening posture).
  plumconnectPlumtrips: ModulePermission
  plumconnectHelloviza: ModulePermission
  plumconnectConcierge: ModulePermission
  plumconnectSupport:   ModulePermission
  // Visa Application (concierge console)
  visaApplication:   ModulePermission
  // Visa Screening (2026-08-12) — the authority to judge an applicant's
  // evidence, sibling to visaApplication rather than a tier above it.
  // DELIBERATELY NONE in every template below, including L6/L8: which
  // level(s) should carry it is an open product decision about how the ops
  // team is structured (see infra/audit/
  // visa-screening-authority-model-2026-08-12.md §"decision"). Introducing
  // the key without granting it is what makes step 1 a no-op at runtime.
  visaScreening:     ModulePermission
  // Consumer contact PII (2026-09-10) — the authority to read a consumer's
  // email and phone on a cross-consumer ops surface (the visa Master Sheet).
  // NONE in every template below on the visaScreening precedent, and for the
  // same reason: which level should be able to read the whole funnel's contact
  // list is a product decision about the ops team, not a property of seniority.
  // Granted PER-USER, so a level change can neither confer nor revoke it — and
  // off-boarding has to revoke it explicitly.
  consumerContactPII: ModulePermission
  // Traveller identity-document unmask (passport/visa numbers on ops surfaces).
  // NONE everywhere, per-user only — same posture as the two above.
  travellerIdentityPII: ModulePermission
  // Learning Hub training-progress report (2026-09-24) — org-wide completion
  // data, visible ONLY to whoever an admin grants it to, independent of
  // HR/people access. NONE everywhere, per-user only — same posture as the
  // three above; off-boarding revokes it explicitly.
  trainingReports: ModulePermission
  // Loyalty Points admin (2026-10-20) — per-user only, NONE everywhere below
  // (routes/admin.loyalty.ts: READ = view, FULL = edit / link / adjust).
  loyalty:           ModulePermission
  // Invoice "Delete invoice" / "Cancel for reissue" + "Release reservation"
  // (2026-11-05, routes/invoices.ts, services/invoiceReissue.ts) — per-user
  // only, NONE everywhere below; each also needs invoices WRITE.
  invoiceDelete:     ModulePermission
  invoiceReissue:    ModulePermission
  // Client GST registrations (2026-11-07, services/gstRegistrationAccess.ts):
  // add / edit / set default / deactivate / reactivate a company's GSTINs and
  // any GSTIN or GST state change on the legacy edit paths. Level only, HOUSE
  // staff only, per-user: NONE everywhere below.
  gstRegistrations:  ModulePermission
  // Client travel policies on behalf of a company (2026-11-19,
  // routes/travelPolicy.ts staff entry): READ = view, WRITE+ = edit/publish.
  // Level only, HOUSE staff only, per-user: NONE everywhere below.
  travelPolicy:      ModulePermission
  // SBT Business Wallet billing mode (Postpaid ⇄ Prepaid) and the company's
  // SBT invoicing settings (spec §3.6 / D-7, D-10; services/sbtWalletMode.ts):
  // FULL needed. Level only, HOUSE staff only, per-user: NONE everywhere below.
  walletBillingMode: ModulePermission
}

// ── L1 — Employee (base) ──────────────────────────────────────────────────────
const L1: ModulesTemplate = {
  myProfile:         FULL_OWN,
  attendance:        WRITE_OWN,
  leaves:            WRITE_OWN,
  leaveApprovals:    NONE,
  holidays:          READ_ALL,
  holidayManagement: NONE,
  orgChart:          READ_WS,
  policies:          READ_WS,
  teamProfiles:      NONE,
  teamPresence:      NONE,
  teamCalendar:      READ_WS,
  hrWorkspace:       NONE,
  onboarding:        NONE,
  people:            NONE,
  masterData:        NONE,
  payroll:           READ_OWN,
  payrollAdmin:      NONE,
  adminQueue:        NONE,
  manualBookings:    NONE,
  invoices:          NONE,
  reports:           NONE,
  companySettings:   NONE,
  adminVouchers:     NONE,
  voucherExtract:    NONE,
  analytics:         NONE,
  workspaceSettings: NONE,
  accessConsole:     NONE,
  sbt:               NONE,
  sbtRealBookings:   NONE,
  sbtSearch:         NONE,
  sbtBookings:       NONE,
  sbtRequest:        NONE,
  approvals:         NONE,
  travelSpend:       NONE,
  vendorProfile:     NONE,
  supportTickets:    NONE,
  tasks:             WRITE_OWN,
  directCustomers:   NONE,
  crmContacts:       NONE,
  crmCompanies:      NONE,
  leads:             NONE,
  cstep:             NONE,
  plumconnectPlumtrips: NONE,
  plumconnectHelloviza: NONE,
  plumconnectConcierge: NONE,
  plumconnectSupport:   NONE,
  visaApplication:   NONE,
  visaScreening:     NONE,
  consumerContactPII: NONE,
  travellerIdentityPII: NONE,
  trainingReports: NONE,
  loyalty:         NONE,
  invoiceDelete:   NONE,
  invoiceReissue:  NONE,
  gstRegistrations: NONE,
  travelPolicy: NONE,
  walletBillingMode: NONE,
}

// ── L2 — Senior Employee ──────────────────────────────────────────────────────
const L2: ModulesTemplate = {
  ...L1,
  teamProfiles: READ_TEAM,
  teamCalendar: READ_TEAM,
  crmContacts:  READ_OWN,
  crmCompanies: READ_OWN,
  leads:        WRITE_OWN,
}

// ── L3 — Team Leader ──────────────────────────────────────────────────────────
const L3: ModulesTemplate = {
  ...L2,
  leaveApprovals:  WRITE_TEAM,
  teamProfiles:    WRITE_TEAM,
  attendance:      READ_TEAM,
  teamPresence:    READ_TEAM,
  directCustomers: WRITE_OWN,
  crmContacts:     WRITE_OWN,
  crmCompanies:    READ_TEAM,
  leads:           WRITE_OWN,
}

// ── L4 — Manager ─────────────────────────────────────────────────────────────
const L4: ModulesTemplate = {
  ...L3,
  teamProfiles:   FULL_WS,
  leaveApprovals: FULL_TEAM,
  reports:        READ_TEAM,
  analytics:      READ_TEAM,
  tasks:          WRITE_TEAM,
  crmContacts:    WRITE_TEAM,
  crmCompanies:   WRITE_TEAM,
  leads:          WRITE_TEAM,
}

// ── L5 — HR ───────────────────────────────────────────────────────────────────
const L5: ModulesTemplate = {
  ...L4,
  hrWorkspace:       FULL_WS,
  holidayManagement: WRITE_WS,
  leaveApprovals:    FULL_WS,
  onboarding:        FULL_WS,
  people:            WRITE_WS,
  masterData:        WRITE_WS,
  payrollAdmin:      WRITE_WS,
  attendance:        FULL_WS,
  reports:           READ_WS,
  analytics:         READ_WS,
  workspaceSettings: READ_WS,
  tasks:             FULL_WS,
  directCustomers:   WRITE_TEAM,
  crmContacts:       WRITE_TEAM,
  crmCompanies:      WRITE_TEAM,
  leads:             WRITE_TEAM,
}

// ── L6 — Admin ────────────────────────────────────────────────────────────────
const L6: ModulesTemplate = {
  ...L5,
  adminQueue:        FULL_ALL,
  manualBookings:    FULL_ALL,
  invoices:          FULL_ALL,
  reports:           FULL_ALL,
  companySettings:   FULL_ALL,
  adminVouchers:     FULL_ALL,
  voucherExtract:    FULL_ALL,
  analytics:         FULL_ALL,
  workspaceSettings: FULL_WS,
  sbt:               FULL_WS,
  sbtRealBookings:   NONE,
  payrollAdmin:      FULL_WS,
  accessConsole:     NONE, // Admin cannot manage access — SuperAdmin only
  tasks:             FULL_WS,
  directCustomers:   FULL_WS,
  crmContacts:       WRITE_WS,
  crmCompanies:      WRITE_WS,
  leads:             WRITE_WS,
  cstep:             FULL_WS,
  plumconnectPlumtrips: NONE,
  plumconnectHelloviza: NONE,
  plumconnectConcierge: NONE,
  plumconnectSupport:   NONE,
  visaApplication:   FULL_WS,
  visaScreening:     NONE,
  consumerContactPII: NONE,
  travellerIdentityPII: NONE,
  trainingReports: NONE,
  loyalty:         NONE,
  invoiceDelete:   NONE,
  invoiceReissue:  NONE,
  gstRegistrations: NONE,
  travelPolicy: NONE,
  walletBillingMode: NONE,
}

// ── L7 — MIS / Reporting ──────────────────────────────────────────────────────
const L7: ModulesTemplate = {
  ...L1,
  reports:         FULL_ALL,
  analytics:       READ_ALL,
  manualBookings:  READ_ALL,
  invoices:        READ_ALL,
  adminVouchers:   READ_ALL,
  tasks:           FULL_WS,
  crmContacts:     READ_ALL,
  crmCompanies:    READ_ALL,
  leads:           READ_ALL,
  visaApplication: READ_ALL,
  visaScreening:   NONE,
  consumerContactPII: NONE,
  travellerIdentityPII: NONE,
  trainingReports: NONE,
  loyalty:         NONE,
  invoiceDelete:   NONE,
  invoiceReissue:  NONE,
  gstRegistrations: NONE,
  travelPolicy: NONE,
  walletBillingMode: NONE,
}

// ── L8 — Super Admin (display-only template) ──────────────────────────────────
const L8: ModulesTemplate = {
  myProfile:         FULL_ALL,
  attendance:        FULL_ALL,
  leaves:            FULL_ALL,
  leaveApprovals:    FULL_ALL,
  holidays:          FULL_ALL,
  holidayManagement: FULL_ALL,
  orgChart:          FULL_ALL,
  policies:          FULL_ALL,
  teamProfiles:      FULL_ALL,
  teamPresence:      FULL_ALL,
  teamCalendar:      FULL_ALL,
  hrWorkspace:       FULL_ALL,
  onboarding:        FULL_ALL,
  people:            FULL_ALL,
  masterData:        FULL_ALL,
  payroll:           FULL_ALL,
  payrollAdmin:      FULL_ALL,
  adminQueue:        FULL_ALL,
  manualBookings:    FULL_ALL,
  invoices:          FULL_ALL,
  reports:           FULL_ALL,
  companySettings:   FULL_ALL,
  adminVouchers:     FULL_ALL,
  voucherExtract:    FULL_ALL,
  analytics:         FULL_ALL,
  workspaceSettings: FULL_ALL,
  accessConsole:     FULL_ALL,
  sbt:               FULL_ALL,
  sbtRealBookings:   NONE,
  sbtSearch:         FULL_ALL,
  sbtBookings:       FULL_ALL,
  sbtRequest:        FULL_ALL,
  approvals:         FULL_ALL,
  travelSpend:       FULL_ALL,
  vendorProfile:     FULL_ALL,
  supportTickets:    FULL_ALL,
  tasks:             FULL_ALL,
  directCustomers:   FULL_ALL,
  crmContacts:       FULL_ALL,
  crmCompanies:      FULL_ALL,
  leads:             FULL_ALL,
  cstep:             FULL_WS,
  plumconnectPlumtrips: NONE,
  plumconnectHelloviza: NONE,
  plumconnectConcierge: NONE,
  plumconnectSupport:   NONE,
  visaApplication:   FULL_ALL,
  visaScreening:     NONE,
  consumerContactPII: NONE,
  travellerIdentityPII: NONE,
  trainingReports: NONE,
  loyalty:         NONE,
  invoiceDelete:   NONE,
  invoiceReissue:  NONE,
  gstRegistrations: NONE,
  travelPolicy: NONE,
  walletBillingMode: NONE,
}

// ── VENDOR template ───────────────────────────────────────────────────────────
const VENDOR: ModulesTemplate = {
  myProfile:         NONE,
  attendance:        NONE,
  leaves:            NONE,
  leaveApprovals:    NONE,
  holidays:          NONE,
  holidayManagement: NONE,
  orgChart:          READ_WS,
  policies:          READ_WS,
  teamProfiles:      NONE,
  teamPresence:      NONE,
  teamCalendar:      NONE,
  hrWorkspace:       NONE,
  onboarding:        NONE,
  people:            NONE,
  masterData:        NONE,
  payroll:           NONE,
  payrollAdmin:      NONE,
  adminQueue:        NONE,
  manualBookings:    NONE,
  invoices:          NONE,
  reports:           NONE,
  companySettings:   NONE,
  adminVouchers:     NONE,
  voucherExtract:    NONE,
  analytics:         NONE,
  workspaceSettings: NONE,
  accessConsole:     NONE,
  sbt:               NONE,
  sbtRealBookings:   NONE,
  sbtSearch:         NONE,
  sbtBookings:       NONE,
  sbtRequest:        NONE,
  approvals:         NONE,
  travelSpend:       READ_OWN,
  vendorProfile:     FULL_OWN,
  supportTickets:    NONE,
  tasks:             NONE,
  directCustomers:   NONE,
  crmContacts:       NONE,
  crmCompanies:      NONE,
  leads:             NONE,
  cstep:             NONE,
  plumconnectPlumtrips: NONE,
  plumconnectHelloviza: NONE,
  plumconnectConcierge: NONE,
  plumconnectSupport:   NONE,
  visaApplication:   NONE,
  visaScreening:     NONE,
  consumerContactPII: NONE,
  travellerIdentityPII: NONE,
  trainingReports: NONE,
  loyalty:         NONE,
  invoiceDelete:   NONE,
  invoiceReissue:  NONE,
  gstRegistrations: NONE,
  travelPolicy: NONE,
  walletBillingMode: NONE,
}

// ── CUSTOMER_SBT template ─────────────────────────────────────────────────────
const CUSTOMER_SBT: ModulesTemplate = {
  myProfile:         NONE,
  attendance:        NONE,
  leaves:            NONE,
  leaveApprovals:    NONE,
  holidays:          NONE,
  holidayManagement: NONE,
  orgChart:          NONE,
  policies:          NONE,
  teamProfiles:      NONE,
  teamPresence:      NONE,
  teamCalendar:      NONE,
  hrWorkspace:       NONE,
  onboarding:        NONE,
  people:            NONE,
  masterData:        NONE,
  payroll:           NONE,
  payrollAdmin:      NONE,
  adminQueue:        NONE,
  manualBookings:    NONE,
  invoices:          NONE,
  reports:           NONE,
  companySettings:   NONE,
  adminVouchers:     NONE,
  voucherExtract:    NONE,
  analytics:         NONE,
  workspaceSettings: NONE,
  accessConsole:     NONE,
  sbt:               NONE,
  sbtRealBookings:   NONE,
  sbtSearch:         WRITE_OWN,
  sbtBookings:       READ_OWN,
  sbtRequest:        WRITE_OWN,
  approvals:         NONE,
  travelSpend:       READ_WS,
  vendorProfile:     NONE,
  supportTickets:    NONE,
  tasks:             NONE,
  directCustomers:   NONE,
  crmContacts:       NONE,
  crmCompanies:      NONE,
  leads:             NONE,
  cstep:             NONE,
  plumconnectPlumtrips: NONE,
  plumconnectHelloviza: NONE,
  plumconnectConcierge: NONE,
  plumconnectSupport:   NONE,
  visaApplication:   NONE,
  visaScreening:     NONE,
  consumerContactPII: NONE,
  travellerIdentityPII: NONE,
  trainingReports: NONE,
  loyalty:         NONE,
  invoiceDelete:   NONE,
  invoiceReissue:  NONE,
  gstRegistrations: NONE,
  travelPolicy: NONE,
  walletBillingMode: NONE,
}

// ── CUSTOMER_APPROVAL template ────────────────────────────────────────────────
const CUSTOMER_APPROVAL: ModulesTemplate = {
  myProfile:         NONE,
  attendance:        NONE,
  leaves:            NONE,
  leaveApprovals:    NONE,
  holidays:          NONE,
  holidayManagement: NONE,
  orgChart:          NONE,
  policies:          NONE,
  teamProfiles:      NONE,
  teamPresence:      NONE,
  teamCalendar:      NONE,
  hrWorkspace:       NONE,
  onboarding:        NONE,
  people:            NONE,
  masterData:        NONE,
  payroll:           NONE,
  payrollAdmin:      NONE,
  adminQueue:        NONE,
  manualBookings:    NONE,
  invoices:          NONE,
  reports:           NONE,
  companySettings:   NONE,
  adminVouchers:     NONE,
  voucherExtract:    NONE,
  analytics:         NONE,
  workspaceSettings: NONE,
  accessConsole:     NONE,
  sbt:               NONE,
  sbtRealBookings:   NONE,
  sbtSearch:         NONE,
  sbtBookings:       NONE,
  sbtRequest:        NONE,
  approvals:         WRITE_OWN,
  travelSpend:       READ_WS,
  vendorProfile:     NONE,
  supportTickets:    NONE,
  tasks:             NONE,
  directCustomers:   NONE,
  crmContacts:       NONE,
  crmCompanies:      NONE,
  leads:             NONE,
  cstep:             NONE,
  plumconnectPlumtrips: NONE,
  plumconnectHelloviza: NONE,
  plumconnectConcierge: NONE,
  plumconnectSupport:   NONE,
  visaApplication:   NONE,
  visaScreening:     NONE,
  consumerContactPII: NONE,
  travellerIdentityPII: NONE,
  trainingReports: NONE,
  loyalty:         NONE,
  invoiceDelete:   NONE,
  invoiceReissue:  NONE,
  gstRegistrations: NONE,
  travelPolicy: NONE,
  walletBillingMode: NONE,
}

// ── TENANT_ADMIN template ─────────────────────────────────────────────────────
//
// The administrator of a self-service SaaS HRMS tenant — the account created by
// routes/saas.signup.ts and routes/signup.ts (both mounted PUBLIC, no auth) and
// by superadmin.workspaces.ts.
//
// WHY THIS TEMPLATE DID NOT EXIST BEFORE: all three of those call sites
// hand-rolled an identical inline object granting all 34 modules
// { access: "FULL", scope: "ALL" }. Nothing referenced levelTemplates at all,
// so the grant drifted free of the one place grants are supposed to be defined,
// and two of the three sites are reachable by anyone on the internet.
//
// TWO THINGS ARE WRONG WITH THAT GRANT, and this template fixes both:
//
//  1. scope ALL, not WORKSPACE. "ALL" is the cross-tenant breadth reserved for
//     Plumtrips' own staff. A tenant admin administers ONE workspace — their
//     own — so every module here is WORKSPACE-scoped.
//
//  2. Plumtrips-internal travel/billing modules granted at all. A SaaS HRMS
//     tenant runs their own HR: people, leave, payroll, policies. They are not
//     a Plumtrips travel-ops desk, so adminQueue / manualBookings / invoices /
//     adminVouchers / voucherExtract / directCustomers / CRM / visa / cstep are
//     NONE. `invoices` in particular is what let three self-signed-up accounts
//     read all 633 invoices across all 58 tenants.
//
// WHAT IS DELIBERATELY KEPT, and why removing it would be a regression:
//   - the full HR/People/Payroll set, at WORKSPACE — this is the product they
//     signed up for.
//   - accessConsole at WORKSPACE — they must be able to invite and grant their
//     own team. middleware/requireAccessConsole.ts admits them by their
//     TENANT_ADMIN *role*, and routes/permissions.ts then confines /list,
//     /grant and /update to their own workspace, so this is already bounded.
//   - the SBT/travel set at WORKSPACE — harmless, because every one of those
//     routes additionally sits behind requireFeature("sbtEnabled") on the
//     workspace. A tenant without the flag reaches none of them regardless.
const TENANT_ADMIN: ModulesTemplate = {
  // HR & People — the actual product.
  myProfile:         FULL_WS,
  attendance:        FULL_WS,
  leaves:            FULL_WS,
  leaveApprovals:    FULL_WS,
  holidays:          FULL_WS,
  holidayManagement: FULL_WS,
  orgChart:          FULL_WS,
  policies:          FULL_WS,
  teamProfiles:      FULL_WS,
  teamPresence:      FULL_WS,
  teamCalendar:      FULL_WS,
  hrWorkspace:       FULL_WS,
  onboarding:        FULL_WS,
  people:            FULL_WS,
  masterData:        FULL_WS,
  // Payroll — their own employees'.
  payroll:           FULL_WS,
  payrollAdmin:      FULL_WS,
  // Plumtrips travel-ops & billing — NOT theirs. This is the leak surface.
  adminQueue:        NONE,
  manualBookings:    NONE,
  invoices:          NONE,
  adminVouchers:     NONE,
  voucherExtract:    NONE,
  // Reporting on their own workspace is fine; cross-tenant is not.
  reports:           FULL_WS,
  companySettings:   FULL_WS,
  analytics:         FULL_WS,
  workspaceSettings: FULL_WS,
  accessConsole:     FULL_WS,
  // Travel self-booking — workspace-scoped AND feature-flagged behind
  // sbtEnabled, so this grants nothing to a tenant without the flag.
  sbt:               FULL_WS,
  sbtRealBookings:   NONE,
  sbtSearch:         FULL_WS,
  sbtBookings:       FULL_WS,
  sbtRequest:        FULL_WS,
  approvals:         FULL_WS,
  travelSpend:       FULL_WS,
  // Operations — own workspace only.
  supportTickets:    FULL_WS,
  tasks:             FULL_WS,
  // Plumtrips-internal books of record — never a tenant's.
  vendorProfile:     NONE,
  vendorManagement:  NONE,
  directCustomers:   NONE,
  crmContacts:       NONE,
  crmCompanies:      NONE,
  leads:             NONE,
  cstep:             NONE,
  plumconnectPlumtrips: NONE,
  plumconnectHelloviza: NONE,
  plumconnectConcierge: NONE,
  plumconnectSupport:   NONE,
  visaApplication:   NONE,
  visaScreening:     NONE,
  // Consumer (D2C/Helloviza) contact details. Plumtrips-internal like the
  // rest of this group, and this template is what PUBLIC signup self-grants
  // — so it is the one grant that must never be self-issuable. NONE matches
  // every other template in this file; no template grants it.
  consumerContactPII: NONE,
  travellerIdentityPII: NONE,
  trainingReports: NONE,
  loyalty:         NONE,
  invoiceDelete:   NONE,
  invoiceReissue:  NONE,
  gstRegistrations: NONE,
  travelPolicy: NONE,
  walletBillingMode: NONE,
}

// ── Exports ───────────────────────────────────────────────────────────────────

export const LEVEL_TEMPLATES: Record<string, ModulesTemplate> = {
  L1,
  L2,
  L3,
  L4,
  L5,
  L6,
  L7,
  L8,
  VENDOR,
  CUSTOMER_SBT,
  CUSTOMER_APPROVAL,
  TENANT_ADMIN,
  // The signup routes historically wrote level.code "L0" for this account.
  // Alias it so an existing L0 doc resolves to the same template rather than
  // to `undefined` (which callers spread into `{}` = no modules at all).
  L0: TENANT_ADMIN,
}

export interface LevelMetadata {
  code: string
  name: string
  description: string
}

export const LEVEL_METADATA: LevelMetadata[] = [
  { code: 'L1', name: 'Employee',        description: 'Basic staff access' },
  { code: 'L2', name: 'Senior Employee', description: 'Basic staff access with team visibility' },
  { code: 'L3', name: 'Team Leader',     description: 'Can manage team attendance and leave approvals' },
  { code: 'L4', name: 'Manager',         description: 'Full team management with reporting access' },
  { code: 'L5', name: 'HR',              description: 'HR workspace, onboarding, payroll, and people ops' },
  { code: 'L6', name: 'Admin',           description: 'Full operational access including billing and bookings' },
  { code: 'L7', name: 'MIS / Reporting', description: 'Read-only reporting and analytics access' },
  { code: 'L8', name: 'Super Admin',     description: 'Unrestricted access to all modules (bypasses DB lookup)' },
  { code: 'VENDOR',            name: 'Vendor',            description: 'Vendor profile and limited workspace visibility' },
  { code: 'CUSTOMER_SBT',      name: 'Customer (SBT)',    description: 'Self-booking tool access for travel customers' },
  { code: 'CUSTOMER_APPROVAL', name: 'Customer (Approver)', description: 'Travel approval and spend visibility' },
]
