import express from 'express'
import mongoose from 'mongoose'
import { requireAuth } from '../middleware/auth.js'
import { requireSuperAdmin } from '../middleware/requireSuperAdmin.js'
import { requireAccessConsole, requireAccessConsoleWrite } from '../middleware/requireAccessConsole.js'
import { requireWorkspace } from '../middleware/requireWorkspace.js'
import { isSuperAdmin } from '../middleware/isSuperAdmin.js'
import { UserPermission, PermissionTier } from '../models/UserPermission.js'
import { isPermissionActive } from '../utils/permissionStatus.js'
import { LEVEL_TEMPLATES, LEVEL_METADATA } from '../config/levelTemplates.js'
import BillingPermission from '../models/BillingPermission.js'
import User from '../models/User.js'
import Customer from '../models/Customer.js'
import logger from '../utils/logger.js'
import { MODULE_GROUP_MAP } from '../utils/moduleGroups.js'
import CustomerWorkspace from '../models/CustomerWorkspace.js'
import { allowedModuleKeysFor } from '../utils/featureToModules.js'
import { syncMembershipFromUser } from '../services/workspaceMembership.service.js'
import { endUserSessions } from '../services/sessionRevocation.js'
import SbtRealBookingsAudit from '../models/SbtRealBookingsAudit.js'
import { hasReportingLine } from '../services/leaveReportingLine.js'
import { isCustomerUser } from '../middleware/requireWorkspace.js'

// The login a UserPermission row belongs to, for the role / SBT sync writes:
// by its userId (and workspace), never by bare email — duplicate-email User
// docs exist, and an email match could write roles onto another workspace's login.
function userSyncFilter(perm: any): Record<string, any> {
  if (perm?.userId && mongoose.isValidObjectId(String(perm.userId))) {
    return { _id: perm.userId }
  }
  const ws = perm?.workspaceId && mongoose.isValidObjectId(String(perm.workspaceId)) ? { workspaceId: perm.workspaceId } : {}
  return { email: String(perm?.email || '').toLowerCase(), ...ws }
}

// Shadow WorkspaceMembership write-through after a role sync — non-fatal.
async function syncMembershipForPermission(perm: any, source: string) {
  try {
    const u: any = await User.findOne(userSyncFilter(perm)).select('_id').lean()
    if (u) await syncMembershipFromUser(u._id, { source })
  } catch (err) {
    logger.warn(`[${source}] membership sync failed:`, err)
  }
}

const router = express.Router()

// Plumtrips/HOUSE internal workspace. The SBT module row in the Access Console
// drives the real User.sbtEnabled flag ONLY for this workspace — client/tenant
// grants are intentionally left untouched.
const HOUSE_WORKSPACE_ID = '69679a7628330a58d29f2254'

function levelToRole(code: string): string {
  switch (code) {
    case 'L1': return 'EMPLOYEE'
    case 'L2': return 'EMPLOYEE'
    case 'L3': return 'MANAGER'
    case 'L4': return 'MANAGER'
    case 'L5': return 'HR'
    case 'L6': return 'ADMIN'
    case 'L7': return 'ADMIN'
    case 'L8': return 'SUPERADMIN'
    case 'CUSTOMER_SBT': return 'CUSTOMER'
    case 'CUSTOMER_APPROVAL': return 'CUSTOMER'
    case 'VENDOR': return 'VENDOR'
    default: return 'EMPLOYEE'
  }
}

function levelToTier(code: string): PermissionTier {
  switch (code) {
    case 'L8': return 3
    case 'L5': case 'L6': case 'L7': return 2
    default: return 1
  }
}

function roleToRolesArray(hrmsAccessRole: string): string[] {
  switch (hrmsAccessRole) {
    case 'SUPERADMIN': return ['SUPERADMIN']
    case 'ADMIN':      return ['ADMIN']
    case 'HR':         return ['HR']
    case 'MANAGER':    return ['MANAGER']
    case 'CUSTOMER':   return ['CUSTOMER']
    case 'VENDOR':     return ['VENDOR']
    default:           return ['EMPLOYEE']
  }
}

// ── GET /api/permissions/my-access ──────────────────────────────────────────
// Open to all authenticated users. Fast path — called on every page load.
router.get('/my-access', requireAuth, async (req: any, res: any) => {
  try {
    if (isSuperAdmin(req)) {
      const allModules: Record<string, { access: string; scope: string }> = {}
      const moduleKeys = Object.keys(LEVEL_TEMPLATES['L8'])
      for (const k of moduleKeys) {
        allModules[k] = { access: 'FULL', scope: 'ALL' }
      }
      return res.json({
        isSuperAdmin: true,
        level: { code: 'L8', name: 'Super Admin' },
        modules: allModules,
        tier: 3,
        roleType: 'SUPERADMIN',
        status: 'active',
        grantedModules: [
          'bookings', 'billing', 'hrops',
          'payroll', 'reports', 'adminQueue',
          'people', 'access', 'onboarding',
        ],
      })
    }

    const userId = String(req.user?._id || req.user?.id || req.user?.sub || '')
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Not authenticated' })
    }

    const perm = await UserPermission.findOne({ userId }).lean()

    // A suspended / revoked row grants nothing — not even the roleType
    // SUPERADMIN synthesis below (audit F5). Rows with no status stay admitted.
    if (perm && !isPermissionActive(perm)) {
      return res.json({ notGranted: true, status: (perm as any).status })
    }

    if (!perm) {
      const userDoc = await User.findById(userId, 'roles').lean() as any
      const isExternal =
        userDoc?.roles?.includes('CUSTOMER') ||
        userDoc?.roles?.includes('VENDOR') ||
        userDoc?.roles?.includes('CLIENT') ||
        userDoc?.roles?.includes('WORKSPACE_LEADER') ||
        userDoc?.roles?.includes('REQUESTER') ||
        userDoc?.roles?.includes('APPROVER')

      if (isExternal) {
        const isWL = userDoc?.roles?.some(
          (r: string) => r.toUpperCase().replace(/[\s\-_]/g, '') === 'WORKSPACELEADER'
        )
        return res.json({
          tier: isWL ? 2 : 1,
          roleType: 'CLIENT',
          status: 'active',
          grantedModules: isWL
            ? ['bookings', 'billing', 'profile', 'access']
            : ['bookings', 'billing', 'profile'],
          source: 'auto',
        })
      }

      return res.json({ notGranted: true })
    }

    // TENANT_ADMIN / Workspace Admin: perm doc has roleType SUPERADMIN but
    // user.roles[] does not contain SUPERADMIN so isSuperAdmin(req) is false.
    // Treat these docs as full-access superadmin so PermissionGuard passes.
    if (perm.roleType === 'SUPERADMIN') {
      const allModules: Record<string, { access: string; scope: string }> = {}
      const moduleKeys = Object.keys(LEVEL_TEMPLATES['L8'] ?? {})
      // Fall back to the known module list if template is unavailable
      const keys = moduleKeys.length > 0 ? moduleKeys : [
        'myProfile', 'attendance', 'leaves', 'leaveApprovals', 'holidays',
        'holidayManagement', 'orgChart', 'policies', 'teamProfiles', 'teamPresence',
        'teamCalendar', 'hrWorkspace', 'onboarding', 'people', 'masterData',
        'payroll', 'payrollAdmin', 'adminQueue', 'manualBookings', 'invoices',
        'reports', 'companySettings', 'adminVouchers', 'voucherExtract',
        'analytics', 'workspaceSettings', 'accessConsole', 'sbt',
        'sbtSearch', 'sbtBookings', 'sbtRequest', 'approvals', 'travelSpend',
        'vendorProfile',
      ]
      for (const k of keys) {
        allModules[k] = { access: 'FULL', scope: 'ALL' }
      }
      // Invoice delete / reissue are per-person grants that a tenant admin
      // never holds by default (decision D9, docs/audits/invoice-reissue-audit.md);
      // the backend gate never reads this synthesised map, so the UI must not either.
      for (const k of ['invoiceDelete', 'invoiceReissue', 'gstRegistrations', 'travelPolicy', 'walletBillingMode']) {
        if (allModules[k]) allModules[k] = { access: 'NONE', scope: 'NONE' }
      }
      return res.json({
        isSuperAdmin: true,
        level: perm.level,
        modules: allModules,
        tier: 3,
        roleType: 'SUPERADMIN',
        status: 'active',
        grantedModules: perm.grantedModules,
      })
    }

    // For CUSTOMER_SBT / CUSTOMER_APPROVAL level grants that predate the
    // grantedModules field, backfill the customer module list so hasModule()
    // returns true for bookings/billing/profile on the frontend.
    const isCustomerLevel =
      perm.level?.code === 'CUSTOMER_SBT' || perm.level?.code === 'CUSTOMER_APPROVAL'
    if (isCustomerLevel && (!perm.grantedModules || perm.grantedModules.length === 0)) {
      const doc: any = { ...perm }
      doc.grantedModules = ['bookings', 'billing', 'profile']
      return res.json(doc)
    }

    // hasReports: someone is in this user's reporting line (direct or
    // indirect). The frontend shows Team Approvals for it, MANAGER role or
    // not. Staff only: a customer-role login never gets it.
    const hasReports = isCustomerUser(req.user) ? false : await hasReportingLine(userId)

    // Derive grantedModules from modules object for STAFF users so that
    // nav sections appear even when the DB doc's grantedModules array is empty.
    if (perm.universe === 'STAFF') {
      const modules = (perm.modules as any) || {}
      const existingGranted = perm.grantedModules || []
      const derived = new Set<string>(existingGranted)

      for (const [group, children] of Object.entries(MODULE_GROUP_MAP)) {
        const hasAny = children.some((child: string) => {
          const m = modules[child]
          return m?.access && m.access !== 'NONE'
        })
        if (hasAny) derived.add(group)
      }

      return res.json({ ...perm, grantedModules: Array.from(derived), hasReports })
    }

    return res.json({ ...perm, hasReports })
  } catch (err: any) {
    logger.error('[PERMISSION] my-access error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Error fetching access' })
  }
})

// ── GET /api/permissions/levels ─────────────────────────────────────────────
// Open to all authenticated users. Used by frontend dropdowns.
router.get('/levels', requireAuth, (_req: any, res: any) => {
  return res.json(LEVEL_METADATA)
})

// ── All management routes below: SuperAdmin OR TENANT_ADMIN (workspace-scoped) ─
// Per-endpoint handlers below MUST enforce workspaceId scoping for non-SuperAdmin
// callers using (req as any).isPlatformSuperAdmin.
router.use(requireAuth, requireAccessConsole, requireWorkspace)

// ── LEVEL CEILING FOR NON-SUPERADMIN CALLERS ────────────────────────────────
//
// /grant and /apply-template both sync the granted level onto the target
// User: levelToRole('L8') is 'SUPERADMIN' and roleToRolesArray writes
// roles: ['SUPERADMIN']. Nothing below restricted WHICH level a non-super
// caller may hand out, so a workspace-scoped caller could grant L8 to
// anyone in their own workspace -- themselves included -- and walk out a
// platform SuperAdmin.
//
// That hole predates the accessConsole door (any TENANT_ADMIN could already
// do it) but admitting permission holders would widen it, so it is closed
// here for every non-super caller at once. A platform SuperAdmin is minted
// by a platform SuperAdmin, never by a workspace-scoped one.
function refuseSuperAdminLevel(req: any, res: any, levelCode: string): boolean {
  if ((req as any).isPlatformSuperAdmin === true) return false
  if (levelToRole(String(levelCode)) !== 'SUPERADMIN') return false
  logger.warn(
    `[permissions] BLOCKED non-superadmin attempt to grant ${levelCode} (SUPERADMIN) by ${req.user?.email ?? req.user?._id}`
  )
  res.status(403).json({
    success: false,
    message: 'Only a platform SuperAdmin can grant SuperAdmin level',
  })
  return true
}

// ── GET /api/permissions/templates/:levelCode ────────────────────────────────
router.get('/templates/:levelCode', (req: any, res: any) => {
  const { levelCode } = req.params
  const template = LEVEL_TEMPLATES[levelCode]
  if (!template) {
    return res.status(404).json({ success: false, message: `No template for level: ${levelCode}` })
  }
  return res.json(template)
})

// ── GET /api/permissions/list ────────────────────────────────────────────────
router.get('/list', async (req: any, res: any) => {
  try {
    const { universe, workspaceId, search, page = '1', limit = '50' } = req.query
    const filter: Record<string, any> = {}
    if (universe) filter.universe = universe
    if (workspaceId) filter.workspaceId = workspaceId
    if (search) filter.email = { $regex: String(search), $options: 'i' }

    // Source filter applies to everyone
    filter.source = { $in: ['onboarding', 'manual'] }

    // WorkspaceId + STAFF universe only for non-SuperAdmin (tenant admins)
    if (!isSuperAdmin(req)) {
      filter.workspaceId = String(req.workspaceObjectId)
      filter.universe = 'STAFF'
    }

    // Only show active and suspended grants (not revoked)
    filter.status = { $in: ['active', 'suspended'] }

    const pageNum = Math.max(1, parseInt(page as string, 10))
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)))

    const [docs, total] = await Promise.all([
      UserPermission.find(filter)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      UserPermission.countDocuments(filter),
    ])

    // Populate display names from User collection. sbtEnabled is included so the
    // Access Console SBT row can be seeded from the REAL field (User.sbtEnabled),
    // not the legacy UserPermission.modules.sbt — see AccessConsole openManage.
    const userIds = docs.map(d => d.userId)
    const users = await User.find(
      { _id: { $in: userIds } },
      { _id: 1, name: 1, firstName: 1, lastName: 1, email: 1, sbtEnabled: 1 }
    ).lean()

    const nameMap: Record<string, string> = {}
    const sbtMap: Record<string, boolean> = {}
    for (const u of users) {
      const id = String((u as any)._id)
      const name =
        (u as any).name ||
        [(u as any).firstName, (u as any).lastName].filter(Boolean).join(' ') ||
        (u as any).email ||
        ''
      nameMap[id] = name
      sbtMap[id] = (u as any).sbtEnabled === true
    }

    const result = docs.map(d => ({
      ...d,
      displayName: nameMap[d.userId] || d.email,
      sbtEnabled: sbtMap[d.userId] ?? false,
    }))

    return res.json({ data: result, total, page: pageNum, limit: limitNum })
  } catch (err: any) {
    logger.error('[PERMISSION] list error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Error listing permissions' })
  }
})

// ── POST /api/permissions/grant ──────────────────────────────────────────────
/* ── "SBT real bookings" (services/houseSbt.ts) ────────────────────────────────
 * modules.sbtRealBookings — HOUSE rows only. Off (NONE, every template's
 * default) = the person's OWN HOUSE Travelbox bookings are TEST bookings.
 *   - a non-HOUSE row is always forced to NONE;
 *   - only a platform SuperAdmin may turn it ON (it lets the person spend the
 *     HOUSE wallet / card for real); turning it off is open to any console
 *     writer, and Apply Template / revoke turn it off;
 *   - every change is written to SbtRealBookingsAudit (who, when, from → to).
 */
const REAL_KEY = 'sbtRealBookings'
const OFF = { access: 'NONE', scope: 'NONE' }
const realOn = (modules: any): boolean =>
  String(modules?.[REAL_KEY]?.access || 'NONE').toUpperCase() !== 'NONE'

/** Normalises modules[REAL_KEY] in place; 'REFUSED' once a 403 was sent. */
function settleRealBookings(req: any, res: any, modules: any, isHouseRow: boolean, before: boolean): boolean | 'REFUSED' {
  if (!isHouseRow || !modules[REAL_KEY]) modules[REAL_KEY] = { ...OFF }
  const after = realOn(modules)
  if (after && !before && (req as any).isPlatformSuperAdmin !== true) {
    res.status(403).json({ success: false, message: 'Only a Super Admin can allow real SBT bookings', code: 'REAL_BOOKINGS_SUPERADMIN_ONLY' })
    return 'REFUSED'
  }
  return after
}

async function auditRealBookings(req: any, perm: any, from: boolean, to: boolean, via: string): Promise<void> {
  if (from === to) return
  const actorEmail = String(req.user?.email || '')
  const actorId = String(req.user?._id || req.user?.id || req.user?.sub || '')
  try {
    await SbtRealBookingsAudit.create({
      userId: String(perm.userId), email: perm.email, workspaceId: String(perm.workspaceId || ''),
      from, to, via, actorId, actorEmail,
    })
  } catch (err: any) {
    logger.error('[PERMISSION] sbtRealBookings audit write failed', { userId: String(perm.userId), error: err?.message })
  }
  logger.info(`[PERMISSION] SBT REAL BOOKINGS ${perm.email}: ${from ? 'ON' : 'OFF'} → ${to ? 'ON' : 'OFF'} via ${via} by ${actorEmail || actorId}`)
}

router.post('/grant', requireAccessConsoleWrite, async (req: any, res: any) => {
  try {
    const { email, workspaceId, universe, levelCode, designation, modules: moduleOverrides } = req.body

    if (!email || !universe || !levelCode) {
      return res.status(400).json({ success: false, message: 'email, universe, and levelCode are required' })
    }

    const template = LEVEL_TEMPLATES[levelCode]
    if (!template) {
      return res.status(400).json({ success: false, message: `Unknown levelCode: ${levelCode}` })
    }
    if (refuseSuperAdminLevel(req, res, levelCode)) return

    const normalizedEmail = String(email).toLowerCase()
    const user = await User.findOne({
      $or: [{ email: normalizedEmail }, { officialEmail: normalizedEmail }],
    }).lean()

    if (!user) {
      return res.status(404).json({ success: false, message: `No user found with email: ${email}` })
    }

    // Tenant-admin scoping: enforce workspace boundary + STAFF universe.
    const isSuper = (req as any).isPlatformSuperAdmin === true
    if (!isSuper) {
      if (String((user as any).workspaceId) !== String(req.workspaceObjectId)) {
        return res.status(403).json({ success: false, message: 'Cannot grant access to users outside your workspace' })
      }
      if (universe !== 'STAFF') {
        return res.status(403).json({ success: false, message: 'Tenant admins can only grant STAFF access' })
      }
    }

    const userId = String((user as any)._id)
    const resolvedWorkspaceId = isSuper
      ? (workspaceId || String((user as any).workspaceId || 'global'))
      : String(req.workspaceObjectId)

    const levelMeta = LEVEL_METADATA.find(l => l.code === levelCode)
    const modules: Record<string, any> = moduleOverrides
      ? { ...template, ...moduleOverrides }
      : { ...template }

    // Stage 3: feature-flag gate. Strip module keys whose required feature
    // flags are not enabled on the caller's workspace. SuperAdmin bypasses;
    // HOUSE workspace bypass is handled inside allowedModuleKeysFor.
    if (!isSuper) {
      const workspace = await CustomerWorkspace.findById(req.workspaceObjectId)
      const allowed = allowedModuleKeysFor(workspace)
      const disallowed = Object.keys(modules).filter(k => !allowed.has(k))
      if (disallowed.length > 0) {
        logger.warn(
          `[permissions/grant] Stripped ${disallowed.length} disallowed module keys for tenant ${req.workspaceObjectId}: ${disallowed.join(', ')}`
        )
        for (const key of disallowed) {
          delete modules[key]
        }
      }
    }

    const adminEmail = String(req.user?.email || req.user?._id || 'unknown')

    // HOUSE-scoped: the SBT module row drives the real User.sbtEnabled flag.
    // Refuse to enable when the workspace is in approval flow (avoids a
    // nav-shows-but-book-fails half-state). Other workspaces are untouched.
    const isHouseGrant = String(resolvedWorkspaceId) === HOUSE_WORKSPACE_ID
    const priorGrant: any = await UserPermission.findOne({ userId }).select(`workspaceId status modules.${REAL_KEY}`).lean()
    const realBefore = !!priorGrant && priorGrant.status === 'active' &&
      String(priorGrant.workspaceId) === HOUSE_WORKSPACE_ID && realOn(priorGrant.modules)
    const realAfter = settleRealBookings(req, res, modules, isHouseGrant, realBefore)
    if (realAfter === 'REFUSED') return
    const grantSbtAccess = (modules as any).sbt?.access as string | undefined
    const grantEnableSbt = !!grantSbtAccess && grantSbtAccess !== 'NONE'
    if (isHouseGrant && grantEnableSbt) {
      const houseWs = await CustomerWorkspace.findById(HOUSE_WORKSPACE_ID).select('travelMode').lean()
      if ((houseWs as any)?.travelMode === 'APPROVAL_FLOW') {
        return res.status(409).json({ success: false, message: 'Cannot enable SBT. Company uses approval flow.', code: 'APPROVAL_FLOW_CONFLICT' })
      }
    }

    const saved = await UserPermission.findOneAndUpdate(
      { userId },
      {
        $set: {
          userId,
          email: normalizedEmail,
          workspaceId: resolvedWorkspaceId,
          universe,
          level: {
            code: levelCode,
            name: levelMeta?.name || levelCode,
            designation: designation || '',
          },
          modules,
          tier: levelToTier(levelCode),
          source: 'manual',
          grantedBy: adminEmail,
          grantedAt: new Date(),
        },
      },
      { upsert: true, new: true }
    )

    // Sync hrmsAccessRole to User doc — non-fatal
    const grantRole = levelToRole(levelCode)
    try {
      await User.findOneAndUpdate(
        { _id: userId }, // the login checked above — an email can match a second, other-workspace doc
        { $set: { hrmsAccessRole: grantRole, roles: roleToRolesArray(grantRole) } }
      )
    } catch (syncErr) {
      logger.warn('[permissions/grant] hrmsAccessRole sync failed:', syncErr)
    }

    // HOUSE-scoped: write the real SBT flag the booking/nav layer reads.
    // canRaiseRequest is coupled inverse to sbtEnabled for parity with
    // /workspace/permissions (a booker is not simultaneously a requestor).
    if (isHouseGrant) {
      try {
        await User.findOneAndUpdate(
          { _id: userId },
          { $set: { sbtEnabled: grantEnableSbt, canRaiseRequest: !grantEnableSbt } }
        )
      } catch (sbtErr) {
        logger.warn('[permissions/grant] HOUSE sbtEnabled sync failed:', sbtErr)
      }
    }

    await syncMembershipFromUser(userId, { source: 'permissions/grant' })
    await auditRealBookings(req, saved, realBefore, realAfter, 'grant')

    logger.info(`[PERMISSION] GRANT ${normalizedEmail} → ${levelCode} by ${adminEmail}`)
    return res.json({ success: true, data: saved })
  } catch (err: any) {
    logger.error('[PERMISSION] grant error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Error granting permission' })
  }
})

// ── PATCH /api/permissions/update ────────────────────────────────────────────
router.patch('/update', requireAccessConsoleWrite, async (req: any, res: any) => {
  try {
    const { userId, modules: moduleChanges, level: levelChanges, levelCode: levelCodeBody, designation } = req.body

    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' })
    }

    const existing = await UserPermission.findOne({ userId })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Permission doc not found' })
    }

    // Tenant-admin scoping: existing doc must be in caller's workspace.
    const isSuper = (req as any).isPlatformSuperAdmin === true
    if (!isSuper && String(existing.workspaceId) !== String(req.workspaceObjectId)) {
      return res.status(403).json({ success: false, message: 'Cannot modify permissions outside your workspace' })
    }

    // Stage 3: feature-flag gate on incoming change-set only. Disallowed keys
    // already present on the existing doc (legacy grants) are preserved as-is.
    if (!isSuper && moduleChanges && typeof moduleChanges === 'object') {
      const workspace = await CustomerWorkspace.findById(req.workspaceObjectId)
      const allowed = allowedModuleKeysFor(workspace)
      for (const key of Object.keys(moduleChanges)) {
        if (!allowed.has(key)) {
          logger.warn(
            `[permissions/update] Stripped disallowed module key ${key} for tenant ${req.workspaceObjectId}`
          )
          delete (moduleChanges as any)[key]
        }
      }
    }

    const updRealBefore = existing.status === 'active' &&
      String(existing.workspaceId) === HOUSE_WORKSPACE_ID && realOn(existing.modules)
    if (moduleChanges) {
      for (const [key, val] of Object.entries(moduleChanges)) {
        ;(existing.modules as any)[key] = val
      }
    }
    const updRealAfter = settleRealBookings(req, res, existing.modules as any, String(existing.workspaceId) === HOUSE_WORKSPACE_ID, updRealBefore)
    if (updRealAfter === 'REFUSED') return
    existing.markModified(`modules.${REAL_KEY}`)

    // HOUSE-scoped: SBT module row drives the real User.sbtEnabled flag.
    // Computed from the merged doc so an explicit NONE disables SBT. Refuse to
    // enable under approval flow. Other workspaces are untouched.
    const isHouseUpd = String(existing.workspaceId) === HOUSE_WORKSPACE_ID
    const updSbtAccess = (existing.modules as any).sbt?.access as string | undefined
    const updEnableSbt = !!updSbtAccess && updSbtAccess !== 'NONE'
    if (isHouseUpd && updEnableSbt) {
      const houseWs = await CustomerWorkspace.findById(HOUSE_WORKSPACE_ID).select('travelMode').lean()
      if ((houseWs as any)?.travelMode === 'APPROVAL_FLOW') {
        return res.status(409).json({ success: false, message: 'Cannot enable SBT. Company uses approval flow.', code: 'APPROVAL_FLOW_CONFLICT' })
      }
    }

    // Accept levelCode as a top-level field (sent by AccessConsole frontend)
    const resolvedLevelCode = levelCodeBody || levelChanges?.code
    // This path syncs User.roles from the resolved level (see below), so it
    // is a third way to mint a SUPERADMIN and needs the same ceiling. The
    // sync runs on EVERY update — a designation or module edit too — from the
    // level the doc ends up with, so an L8 doc left in place would re-write
    // roles: ['SUPERADMIN'] (e.g. after that user's roles were lowered
    // elsewhere). Check the final level, not only a newly sent one.
    if (refuseSuperAdminLevel(req, res, resolvedLevelCode || existing.level?.code)) return
    if (resolvedLevelCode) {
      existing.level.code = resolvedLevelCode
      const levelMeta = LEVEL_METADATA.find(l => l.code === resolvedLevelCode)
      if (levelMeta) existing.level.name = levelMeta.name
      existing.tier = levelToTier(resolvedLevelCode)
    } else if (levelChanges) {
      if (levelChanges.name) existing.level.name = levelChanges.name
    }

    if (designation !== undefined) {
      existing.level.designation = designation
    }

    const adminEmail = String(req.user?.email || req.user?._id || 'unknown')
    existing.updatedBy = adminEmail
    existing.updatedAt = new Date()

    await existing.save()

    // Sync hrmsAccessRole to User doc — non-fatal
    const updateRole = levelToRole(existing.level.code)
    try {
      await User.findOneAndUpdate(
        userSyncFilter(existing),
        { $set: { hrmsAccessRole: updateRole, roles: roleToRolesArray(updateRole) } }
      )
    } catch (syncErr) {
      logger.warn('[permissions/update] hrmsAccessRole sync failed:', syncErr)
    }

    // HOUSE-scoped: write the real SBT flag the booking/nav layer reads.
    if (isHouseUpd) {
      try {
        await User.findOneAndUpdate(
          userSyncFilter(existing),
          { $set: { sbtEnabled: updEnableSbt, canRaiseRequest: !updEnableSbt } }
        )
      } catch (sbtErr) {
        logger.warn('[permissions/update] HOUSE sbtEnabled sync failed:', sbtErr)
      }
    }

    await syncMembershipForPermission(existing, 'permissions/update')
    await auditRealBookings(req, existing, updRealBefore, updRealAfter, 'update')

    logger.info(`[PERMISSION] UPDATE ${existing.email} by ${adminEmail}`)
    return res.json({ success: true, data: existing })
  } catch (err: any) {
    logger.error('[PERMISSION] update error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Error updating permission' })
  }
})

// ── PATCH /api/permissions/demo-access ───────────────────────────────────────
// Demo Platform — grant or revoke a STAFF user's ability to impersonate
// mapped demo seed users. Router-level gate is requireAccessConsole
// (too loose for this feature), so we re-gate with requireSuperAdmin here.
router.patch('/demo-access', requireSuperAdmin, async (req: any, res: any) => {
  try {
    const { userId, enabled, mappedSeedUsers } = req.body

    if (!userId || !mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ error: 'userId required and must be a valid ObjectId' })
    }

    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be boolean' })
    }

    if (enabled && !Array.isArray(mappedSeedUsers)) {
      return res.status(400).json({ error: 'mappedSeedUsers must be an array when enabled is true' })
    }

    // Validate target user exists and is a STAFF account.
    // Carve-out: a CUSTOMER-universe account may still receive demoAccess IFF
    // it is itself flagged isDemoUser===true (e.g. a demo seed sub-impersonating
    // other demo seeds). Console/data-driven — no hardcoded email list — so a
    // new customer-side granter needs only isDemoUser:true, not a code change.
    const targetRep: any = await User.findById(userId).lean()
    if (!targetRep) {
      return res.status(404).json({ error: 'User not found' })
    }
    const targetRepIsCustomer = targetRep.accountType === 'CUSTOMER' || targetRep.userType === 'CUSTOMER'
    const targetRepIsAllowlistedCustomerSeed =
      targetRepIsCustomer && targetRep.isDemoUser === true
    if (targetRepIsCustomer && !targetRepIsAllowlistedCustomerSeed) {
      return res.status(422).json({ error: 'Demo access can only be granted to STAFF users, not customer-side users' })
    }

    // If enabled, validate every mappedSeedUsers entry is a real demo user
    if (enabled && mappedSeedUsers.length > 0) {
      const seedUserDocs: any[] = await User.find(
        { _id: { $in: mappedSeedUsers.map((id: string) => new mongoose.Types.ObjectId(id)) } },
        { _id: 1, isDemoUser: 1, email: 1, accountType: 1, userType: 1 }
      ).lean()

      const invalidSeeds = seedUserDocs.filter((u: any) => !u.isDemoUser)
      if (invalidSeeds.length > 0) {
        return res.status(422).json({
          error: 'Some mapped users are not configured as demo seed users',
          invalidUserIds: invalidSeeds.map((u: any) => String(u._id)),
        })
      }

      if (seedUserDocs.length !== mappedSeedUsers.length) {
        return res.status(404).json({ error: 'Some mappedSeedUsers do not exist' })
      }
    }

    // Apply the update
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          'demoAccess.enabled': enabled,
          'demoAccess.mappedSeedUsers': enabled
            ? mappedSeedUsers.map((id: string) => new mongoose.Types.ObjectId(id))
            : [],
        },
      }
    )

    const adminEmail = String(req.user?.email || req.user?._id || 'unknown')
    logger.info(
      `[demo-access] Updated ${targetRep.email}: enabled=${enabled}, mappedSeedUsers count=${
        enabled ? mappedSeedUsers.length : 0
      }, by ${adminEmail}`
    )

    return res.json({
      ok: true,
      userId,
      demoAccess: {
        enabled,
        mappedSeedUsers: enabled ? mappedSeedUsers : [],
      },
    })
  } catch (err: any) {
    logger.error('[demo-access] error', { error: err.message })
    return res.status(500).json({ error: 'demo_access_update_failed', message: err.message })
  }
})

// ── GET /api/permissions/demo-access/:userId ─────────────────────────────────
// Demo Platform — read the current demoAccess config for a user so the
// admin UI can pre-populate Step 4 when editing. SuperAdmin-only.
router.get('/demo-access/:userId', requireSuperAdmin, async (req: any, res: any) => {
  try {
    const { userId } = req.params
    if (!userId || !mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ error: 'invalid_user_id' })
    }
    const u: any = await User.findById(userId, { demoAccess: 1, isDemoUser: 1 }).lean()
    if (!u) return res.status(404).json({ error: 'not_found' })
    return res.json({
      enabled: u.demoAccess?.enabled === true,
      mappedSeedUsers: (u.demoAccess?.mappedSeedUsers || []).map((id: any) => String(id)),
      isDemoUser: u.isDemoUser === true,
    })
  } catch (err: any) {
    logger.error('[demo-access GET] error', { error: err.message })
    return res.status(500).json({ error: 'fetch_failed' })
  }
})

// ── GET /api/permissions/demo-seed-users ─────────────────────────────────────
// Demo Platform — populates the admin UI checkbox list of all possible
// demo seed users in the system. SuperAdmin-only.
router.get('/demo-seed-users', requireSuperAdmin, async (_req: any, res: any) => {
  try {
    const users: any[] = await User.find(
      { isDemoUser: true },
      { _id: 1, email: 1, name: 1, firstName: 1, lastName: 1, customerId: 1, accountType: 1 }
    ).lean()

    const customerIds = [
      ...new Set(users.map((u: any) => u.customerId).filter(Boolean)),
    ]
    const customers: any[] = await Customer.find(
      { _id: { $in: customerIds } },
      { _id: 1, name: 1 }
    ).lean()
    const customerNameMap = new Map(customers.map((c: any) => [String(c._id), c.name]))

    return res.json({
      users: users.map((u: any) => ({
        _id: String(u._id),
        email: u.email,
        name:
          u.name ||
          `${u.firstName ?? ''} ${u.lastName ?? ''}`.trim() ||
          u.email,
        customerName: customerNameMap.get(String(u.customerId)) || 'Unknown',
      })),
    })
  } catch (err: any) {
    logger.error('[demo-seed-users] error', { error: err.message })
    return res.status(500).json({ error: 'fetch_failed' })
  }
})

// ── POST /api/permissions/apply-template ─────────────────────────────────────
router.post('/apply-template', requireAccessConsoleWrite, async (req: any, res: any) => {
  try {
    const { userId, levelCode } = req.body

    if (!userId || !levelCode) {
      return res.status(400).json({ success: false, message: 'userId and levelCode are required' })
    }

    const template = LEVEL_TEMPLATES[levelCode]
    if (!template) {
      return res.status(400).json({ success: false, message: `Unknown levelCode: ${levelCode}` })
    }

    if (refuseSuperAdminLevel(req, res, levelCode)) return

    const existing = await UserPermission.findOne({ userId })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Permission doc not found' })
    }

    // Tenant-admin scoping: existing doc must be in caller's workspace.
    const isSuper = (req as any).isPlatformSuperAdmin === true
    if (!isSuper && String(existing.workspaceId) !== String(req.workspaceObjectId)) {
      return res.status(403).json({ success: false, message: 'Cannot apply template outside your workspace' })
    }

    const levelMeta = LEVEL_METADATA.find(l => l.code === levelCode)

    // Stage 3: feature-flag gate. Filter the resolved template to only modules
    // grantable for the caller's workspace. SuperAdmin and HOUSE bypass.
    const modulesToApply: Record<string, any> = { ...template }
    if (!isSuper) {
      const workspace = await CustomerWorkspace.findById(req.workspaceObjectId)
      const allowed = allowedModuleKeysFor(workspace)
      const disallowed = Object.keys(modulesToApply).filter(k => !allowed.has(k))
      if (disallowed.length > 0) {
        logger.warn(
          `[permissions/apply-template] Stripped ${disallowed.length} disallowed module keys for tenant ${req.workspaceObjectId}: ${disallowed.join(', ')}`
        )
        for (const key of disallowed) {
          delete modulesToApply[key]
        }
      }
    }

    // The template's NONE: Apply Template turns "SBT real bookings" off.
    const tplRealBefore = existing.status === 'active' &&
      String(existing.workspaceId) === HOUSE_WORKSPACE_ID && realOn(existing.modules)
    modulesToApply[REAL_KEY] = { ...OFF }
    existing.modules = modulesToApply as any
    existing.level.code = levelCode
    existing.level.name = levelMeta?.name || levelCode
    existing.tier = levelToTier(levelCode)
    // designation intentionally preserved

    // HOUSE-scoped: applying a template sets the SBT module per the level,
    // which drives the real User.sbtEnabled flag. Refuse to enable under
    // approval flow. Other workspaces are untouched.
    const isHouseTpl = String(existing.workspaceId) === HOUSE_WORKSPACE_ID
    const tplSbtAccess = (modulesToApply as any).sbt?.access as string | undefined
    const tplEnableSbt = !!tplSbtAccess && tplSbtAccess !== 'NONE'
    if (isHouseTpl && tplEnableSbt) {
      const houseWs = await CustomerWorkspace.findById(HOUSE_WORKSPACE_ID).select('travelMode').lean()
      if ((houseWs as any)?.travelMode === 'APPROVAL_FLOW') {
        return res.status(409).json({ success: false, message: 'Cannot enable SBT. Company uses approval flow.', code: 'APPROVAL_FLOW_CONFLICT' })
      }
    }

    const adminEmail = String(req.user?.email || req.user?._id || 'unknown')
    existing.source = 'manual'
    existing.updatedBy = adminEmail
    existing.updatedAt = new Date()

    await existing.save()

    // Sync hrmsAccessRole to User doc — non-fatal
    const templateRole = levelToRole(levelCode)
    try {
      await User.findOneAndUpdate(
        userSyncFilter(existing),
        { $set: { hrmsAccessRole: templateRole, roles: roleToRolesArray(templateRole) } }
      )
    } catch (syncErr) {
      logger.warn('[permissions/apply-template] hrmsAccessRole sync failed:', syncErr)
    }

    // HOUSE-scoped: write the real SBT flag the booking/nav layer reads.
    if (isHouseTpl) {
      try {
        await User.findOneAndUpdate(
          userSyncFilter(existing),
          { $set: { sbtEnabled: tplEnableSbt, canRaiseRequest: !tplEnableSbt } }
        )
      } catch (sbtErr) {
        logger.warn('[permissions/apply-template] HOUSE sbtEnabled sync failed:', sbtErr)
      }
    }

    await syncMembershipForPermission(existing, 'permissions/apply-template')
    await auditRealBookings(req, existing, tplRealBefore, false, 'apply-template')

    logger.info(`[PERMISSION] TEMPLATE ${existing.email} → ${levelCode} by ${adminEmail}`)
    return res.json({ success: true, data: existing })
  } catch (err: any) {
    logger.error('[PERMISSION] apply-template error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Error applying template' })
  }
})

// ── POST /api/permissions/revoke ─────────────────────────────────────────────
router.post('/revoke', requireAccessConsoleWrite, async (req: any, res: any) => {
  try {
    const { userId } = req.body
    if (!userId) {
      return res.status(400).json({ success: false, message: 'userId is required' })
    }

    const existing = await UserPermission.findOne({ userId })
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Permission doc not found' })
    }

    // Tenant-admin scoping: existing doc must be in caller's workspace.
    const isSuper = (req as any).isPlatformSuperAdmin === true
    if (!isSuper && String(existing.workspaceId) !== String(req.workspaceObjectId)) {
      return res.status(403).json({ success: false, message: 'Cannot revoke access outside your workspace' })
    }

    const target: any = await User.findOne(userSyncFilter(existing)).select('_id roles').lean()

    // Never yourself (audit F5): checked against the row AND the login it syncs to.
    const callerIds = [req.user?._id, req.user?.id, req.user?.sub].filter(Boolean).map(String)
    if (callerIds.includes(String(existing.userId)) || (target && callerIds.includes(String(target._id)))) {
      return res.status(403).json({ success: false, message: 'You cannot revoke your own access' })
    }

    // A SuperAdmin's access is revoked only by a platform SuperAdmin — the
    // same ceiling as granting L8 (refuseSuperAdminLevel).
    const targetIsSuper =
      levelToRole(String(existing.level?.code || '')) === 'SUPERADMIN' ||
      String((existing as any).roleType || '').toUpperCase() === 'SUPERADMIN' ||
      (Array.isArray(target?.roles) && target.roles.map((r: any) => String(r).toUpperCase()).includes('SUPERADMIN'))
    if (targetIsSuper && !isSuper) {
      return res.status(403).json({ success: false, message: 'Only a platform SuperAdmin can revoke SuperAdmin access' })
    }

    await UserPermission.deleteOne({ _id: existing._id })
    // The row — and with it "SBT real bookings" — is gone.
    await auditRealBookings(req, existing, existing.status === 'active' &&
      String(existing.workspaceId) === HOUSE_WORKSPACE_ID && realOn(existing.modules), false, 'revoke')

    // Back to a plain employee (decision 2026-11-30, audit F5): the role the
    // grant synced onto the User goes, and so do the HOUSE SBT flags the grant
    // set (sbtEnabled + its inverse canRaiseRequest, back to their defaults).
    // Customer / vendor rows keep their persona roles — only the row goes.
    const isStaffRow = !['CUSTOMER', 'VENDOR'].includes(String((existing as any).universe || 'STAFF').toUpperCase())
    if (target && isStaffRow) {
      const isHouseRow = String(existing.workspaceId) === HOUSE_WORKSPACE_ID
      await User.updateOne(
        { _id: target._id },
        {
          $set: {
            roles: ['EMPLOYEE'],
            hrmsAccessRole: 'EMPLOYEE',
            hrmsAccessLevel: 'EMPLOYEE',
            ...(isHouseRow ? { sbtEnabled: false, canRaiseRequest: true } : {}),
          },
        },
      )
      await syncMembershipForPermission(existing, 'permissions/revoke')
    }

    // …and the current session ends now: the next /auth/refresh (and API call)
    // with a token minted before this is refused — services/sessionRevocation.ts.
    const sessionsEnded = target ? await endUserSessions(target._id) : 0

    const adminEmail = String(req.user?.email || req.user?._id || 'unknown')
    logger.info(`[PERMISSION] REVOKE ${existing.email} by ${adminEmail} (roles reset: ${!!(target && isStaffRow)}, memberships bumped: ${sessionsEnded})`)

    return res.json({ success: true })
  } catch (err: any) {
    logger.error('[PERMISSION] revoke error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Error revoking permission' })
  }
})

// ── GET /api/permissions/search-users ────────────────────────────────────────
router.get('/search-users', async (req: any, res: any) => {
  try {
    const { q } = req.query
    if (!q || String(q).trim().length < 1) {
      return res.json([])
    }

    const term = String(q).trim()
    const regex = { $regex: term, $options: 'i' }

    const filter: Record<string, any> = {
      $or: [{ email: regex }, { officialEmail: regex }, { name: regex }],
    }

    // Tenant-admin scoping: restrict User search to caller's workspace.
    const isSuper = (req as any).isPlatformSuperAdmin === true
    if (!isSuper) {
      filter.workspaceId = req.workspaceObjectId
    }

    const users = await User.find(
      filter,
      { _id: 1, name: 1, firstName: 1, lastName: 1, email: 1, workspaceId: 1 }
    )
      .limit(20)
      .lean()

    if (users.length === 0) return res.json([])

    const userIds = users.map(u => String((u as any)._id))
    const permDocs = await UserPermission.find(
      { userId: { $in: userIds } },
      { userId: 1, level: 1 }
    ).lean()

    const permMap: Record<string, string> = {}
    for (const p of permDocs) {
      permMap[p.userId] = p.level?.code || ''
    }

    const result = users.map(u => {
      const id = String((u as any)._id)
      return {
        userId: id,
        email: (u as any).email || '',
        name:
          (u as any).name ||
          [(u as any).firstName, (u as any).lastName].filter(Boolean).join(' ') ||
          (u as any).email ||
          '',
        workspaceId: String((u as any).workspaceId || ''),
        currentLevel: permMap[id] || null,
      }
    })

    return res.json(result)
  } catch (err: any) {
    logger.error('[PERMISSION] search-users error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Error searching users' })
  }
})

// ── GET /api/permissions/holders/:moduleKey ─────────────────────────────────
// "Who currently holds this capability?"
//
// This exists because of a cost the visaScreening ruling explicitly accepted
// (infra/audit/visa-screening-authority-model-2026-08-12.md): the capability
// is granted PER-USER, not by level template, so no template documents who
// holds it. Without this endpoint the only answer to "who are our screeners?"
// is a database query, and an off-boarding step that nobody can see is an
// off-boarding step that gets skipped. Generic by module key rather than
// visa-specific — every per-user grant has the same visibility problem.
//
// Read-only. Granting and revoking go through /grant and /update, which
// already accept `modules` overrides; this adds no new write path.
router.get('/holders/:moduleKey', async (req: any, res: any) => {
  try {
    const { moduleKey } = req.params
    const minAccess = String(req.query.minAccess || 'WRITE').toUpperCase()

    // The key is interpolated into a query path, so it is whitelisted against
    // the known module set rather than trusted. Without this, a caller could
    // probe arbitrary document paths via `modules.<anything>.access`.
    const knownModules = Object.keys(LEVEL_TEMPLATES['L8'] ?? {})
    if (!knownModules.includes(moduleKey)) {
      return res.status(400).json({ success: false, message: `Unknown module key: ${moduleKey}` })
    }
    if (!['READ', 'WRITE', 'FULL'].includes(minAccess)) {
      return res.status(400).json({ success: false, message: `Invalid minAccess: ${minAccess}` })
    }

    // hasAccess is an ordering, not a set membership test, so expand the
    // minimum into the tiers that satisfy it rather than matching one value.
    const ORDER = ['NONE', 'READ', 'WRITE', 'FULL']
    const satisfying = ORDER.slice(ORDER.indexOf(minAccess))

    const filter: Record<string, any> = {
      status: 'active',
      [`modules.${moduleKey}.access`]: { $in: satisfying },
    }

    // Tenant-admin scoping mirrors /list: a tenant admin sees holders inside
    // their own workspace only. SuperAdmin sees every holder, which is the
    // point — screening officers are our own ops staff, not a tenant's.
    const isSuper = (req as any).isPlatformSuperAdmin === true || isSuperAdmin(req)
    if (!isSuper) {
      filter.workspaceId = String(req.workspaceObjectId)
      filter.universe = 'STAFF'
    }

    const docs = await UserPermission.find(filter, {
      userId: 1, email: 1, level: 1, workspaceId: 1, [`modules.${moduleKey}`]: 1,
    })
      .limit(200)
      .lean()

    const users = await User.find(
      { _id: { $in: docs.map(d => d.userId) } },
      { _id: 1, name: 1, firstName: 1, lastName: 1, email: 1 }
    ).lean()

    const nameMap: Record<string, string> = {}
    for (const u of users) {
      nameMap[String((u as any)._id)] =
        (u as any).name ||
        [(u as any).firstName, (u as any).lastName].filter(Boolean).join(' ') ||
        (u as any).email ||
        ''
    }

    const holders = docs.map(d => ({
      userId: d.userId,
      email: d.email,
      name: nameMap[d.userId] || d.email,
      levelCode: (d as any).level?.code || null,
      workspaceId: String((d as any).workspaceId || ''),
      access: (d as any).modules?.[moduleKey]?.access || 'NONE',
      scope: (d as any).modules?.[moduleKey]?.scope || 'NONE',
    }))

    return res.json({ success: true, moduleKey, minAccess, total: holders.length, holders })
  } catch (err: any) {
    logger.error('[PERMISSION] holders error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Error listing holders' })
  }
})

// ── POST /api/permissions/migrate ────────────────────────────────────────────
// One-time migration from BillingPermission → UserPermission.
// Does NOT delete BillingPermission docs.
// SuperAdmin-only (router-level gate allows TENANT_ADMIN; explicit re-gate here).
router.post('/migrate', requireSuperAdmin, async (req: any, res: any) => {
  const summary = { migrated: 0, skipped: 0, errors: [] as string[] }

  try {
    const billingDocs = await BillingPermission.find({}).lean()

    for (const bp of billingDocs) {
      try {
        // Resolve user
        let user = await User.findById(bp.userId).lean().catch(() => null)
        if (!user) {
          user = await User.findOne({ email: bp.email }).lean()
        }
        if (!user) {
          summary.errors.push(`User not found for userId=${bp.userId} email=${bp.email}`)
          summary.skipped++
          continue
        }

        const userId = String((user as any)._id)

        // Map BillingPermission.pages to module permissions
        const pages: string[] = Array.isArray(bp.pages) ? bp.pages : []
        const billingModules: Record<string, { access: string; scope: string }> = {}
        if (pages.includes('manualBookings')) billingModules['manualBookings'] = { access: 'WRITE', scope: 'OWN' }
        if (pages.includes('invoices'))       billingModules['invoices']       = { access: 'FULL',  scope: 'ALL' }
        if (pages.includes('reports'))        billingModules['reports']        = { access: 'READ',  scope: 'OWN' }
        if (pages.includes('companySettings')) billingModules['companySettings'] = { access: 'FULL', scope: 'ALL' }

        const existing = await UserPermission.findOne({ userId })

        if (existing) {
          // Merge billing modules into existing doc without overwriting other permissions
          for (const [key, val] of Object.entries(billingModules)) {
            ;(existing.modules as any)[key] = val
          }
          existing.updatedBy = 'migration'
          existing.updatedAt = new Date()
          await existing.save()
        } else {
          // Create new doc using L1 template + billing overrides
          const l1 = { ...LEVEL_TEMPLATES['L1'] }
          const modules = { ...l1, ...billingModules }
          await UserPermission.create({
            userId,
            email: String((user as any).email || bp.email).toLowerCase(),
            workspaceId: bp.workspaceId || String((user as any).workspaceId || 'global'),
            universe: 'STAFF',
            level: { code: 'L1', name: 'Employee', designation: '' },
            modules,
            grantedBy: 'migration',
            grantedAt: new Date(),
          })
        }

        summary.migrated++
      } catch (rowErr: any) {
        summary.errors.push(`userId=${bp.userId}: ${rowErr.message}`)
        summary.skipped++
      }
    }

    logger.info('[PERMISSION] MIGRATE complete', summary)
    return res.json({ success: true, ...summary })
  } catch (err: any) {
    logger.error('[PERMISSION] migrate error', { error: err.message })
    return res.status(500).json({ success: false, message: 'Migration failed', error: err.message })
  }
})

export default router
