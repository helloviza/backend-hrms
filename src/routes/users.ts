// apps/backend/src/routes/users.ts
import { Router, Request, Response, NextFunction } from "express";
import User from "../models/User.js";
import { Onboarding } from "../models/Onboarding.js";
import { requireAuth } from "../middleware/auth.js";
import { requirePermission, hasModulePermission } from "../middleware/requirePermission.js";
import { requireRoles } from "../middleware/roles.js";
import { clearMembershipCache, requireWorkspace } from "../middleware/requireWorkspace.js";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import { getActiveMembership, isActiveWorkspaceLeader, secondCompanyMembership } from "../services/activeMembership.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { isPlatformStaff, roleAssignmentRefusal } from "../middleware/requirePlatformAdmin.js";
import { scopedFindById } from "../middleware/scopedFindById.js";
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import { sendCredentialsEmail } from "../utils/credentialsEmail.js";
import { issueSetPasswordLink, ONBOARDING_LINK_TTL_MS } from "../utils/setPasswordLink.js";
import { s3 } from "../config/aws.js";
import { env } from "../config/env.js";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { stripTravelFields } from "../utils/stripTravelFields.js";
import { activeUserFilter } from "../utils/userActiveStatus.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";
import { renameUser } from "../services/personNames.js";
import { personName } from "../services/actorNames.js";
import { ONBOARDED_WITHOUT_ACCESS_FILTER } from "../services/pendingAccess.js";
import { canSeeSensitivePeopleData, refuseCustomerRole } from "../middleware/hrAccess.js";

const r = Router();

/** My Space accent swatch ids — the ONLY values POST /profile/update accepts. */
export const MY_SPACE_ACCENTS = new Set(["orange", "black", "navy", "plum", "terracotta", "emerald"]);
/** The accent a user who never picked one gets (the /profile/me dashboard primary). */
export const DEFAULT_MY_SPACE_ACCENT = "orange";

/**
 * Tenant isolation (multi-domain / multi-account safe)
 * We derive tenantId from JWT claims already present in your system.
 */
function resolveTenantId(req: any) {
  const u = req.user || {};
  // Prefer customer/business first, then vendor, else fallback
  return String(u.customerId || u.businessId || u.vendorId || "staff");
}

/**
 * In-memory cache for signed avatar URLs to reduce signing overhead.
 * Keyed by S3 object key.
 */
type CacheEntry = { url: string; expAt: number };
const AVATAR_URL_CACHE = new Map<string, CacheEntry>();

/**
 * Create a short-lived signed URL for S3 avatar key.
 * - Uses a small in-memory cache to reduce AWS signing calls.
 * - Falls back to empty string if key is missing.
 */
async function signAvatarUrl(key?: string) {
  if (!key) return "";

  const now = Date.now();
  const cached = AVATAR_URL_CACHE.get(key);
  if (cached && cached.expAt > now + 30_000) {
    // keep 30s safety buffer
    return cached.url;
  }

  const cmd = new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key });
  const url = await getSignedUrl(s3, cmd, { expiresIn: 900 }); // 15 minutes

  // cache for ~14 minutes (buffer before real expiry)
  AVATAR_URL_CACHE.set(key, { url, expAt: now + 14 * 60 * 1000 });
  return url;
}

/**
 * Best-effort delete an older avatar object.
 * Requires s3:DeleteObject on avatars/* (optional).
 */
async function tryDeleteOldAvatar(oldKey?: string) {
  if (!oldKey) return;
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: oldKey }));
  } catch {
    // ignore (no permission or already deleted)
  }
}

/* ─────────────── ROUTES ─────────────── */

/**
 * GET /api/users
 * List workspace-scoped users (for payroll, salary structure, etc.)
 *
 * Customer-role logins: 403 (every caller is a staff page: pickers, CRM,
 * tasks, salary structure). `ctc` only for HR / admin
 * (middleware/hrAccess.ts canSeeSensitivePeopleData).
 *
 * SUPERADMIN: may not have workspaceId in JWT. Resolves from
 * query param, x-workspace-id header, or falls back to the
 * first active workspace in the DB.
 */
r.get(
  "/",
  requireAuth,
  requireWorkspace,
  refuseCustomerRole,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      let workspaceId: mongoose.Types.ObjectId | null = req.workspaceObjectId || null;

      // SUPERADMIN fallback: resolve from query / header / first active workspace
      if (!workspaceId && isSuperAdmin(req)) {
        const explicit =
          (req.query as any).workspaceId ||
          req.headers["x-workspace-id"];
        if (explicit) {
          workspaceId = new mongoose.Types.ObjectId(String(explicit));
        } else {
          const ws = await CustomerWorkspace.findOne({ status: "ACTIVE" })
            .select("_id")
            .lean();
          if (ws) {
            console.warn(
              `[SUPERADMIN AUTO-RESOLVE] No workspaceId provided. ` +
              `Falling back to first active workspace: ${ws._id}. ` +
              `User: ${(req as any).user?.email}. Path: ${req.path}`
            );
            workspaceId = ws._id as mongoose.Types.ObjectId;
          }
        }
      }

      if (!workspaceId) {
        return res.status(400).json({ success: false, error: "workspaceId required" });
      }

      const { limit = "500", department, status, search } = req.query as any;

      const filter: any = { workspaceId };
      if (status !== "all") Object.assign(filter, activeUserFilter());
      if (department) filter.department = department;
      if (search) {
        filter.$or = [
          { name: { $regex: search, $options: "i" } },
          { firstName: { $regex: search, $options: "i" } },
          { lastName: { $regex: search, $options: "i" } },
          { email: { $regex: search, $options: "i" } },
        ];
      }

      const lim = Math.min(1000, Math.max(1, parseInt(limit, 10) || 500));

      const withPay = await canSeeSensitivePeopleData(req);
      const users = await User.find(filter)
        .select(
          withPay
            ? "_id name firstName lastName email employeeCode designation department status dateOfJoining ctc workspaceId"
            : "_id name firstName lastName email employeeCode designation department status dateOfJoining workspaceId",
        )
        .limit(lim)
        .sort({ name: 1 })
        .lean();

      return res.json({ success: true, users, total: users.length });
    } catch (err) {
      return next(err);
    }
  }
);

/**
 * GET /api/users/profile
 * Get current user profile
 *
 * ✅ Returns:
 * - avatarKey (source of truth)
 * - avatarUrl (short-lived signed URL for display)
 */
r.get(
  "/profile",
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = (req as any).user?.sub;
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const user = await User.findById(userId).select("-passwordHash").lean();
      if (!user) return res.status(404).json({ error: "User not found" });

      const u: any = user;
      const avatarKey = u.avatarKey || "";
      const avatarUrl = avatarKey ? await signAvatarUrl(avatarKey) : "";

      res.json({
        // Identity
        _id:              u._id,
        email:            u.email,
        officialEmail:    u.officialEmail || "",
        roles:            u.roles || [],

        // Name
        name:             personName(u) || u.email?.split("@")[0] || "",
        firstName:        u.firstName || "",
        middleName:       u.middleName || "",
        lastName:         u.lastName || "",

        // Personal
        dateOfBirth:      u.dateOfBirth || null,
        gender:           u.gender || "",
        maritalStatus:    u.maritalStatus || "",
        nationality:      u.nationality || "",
        bloodGroup:       u.bloodGroup || "",

        // Contact
        phone:            u.phone || u.personalContact || "",
        personalContact:  u.personalContact || "",
        personalEmail:    u.personalEmail || "",

        // Address
        currentAddress:   u.currentAddress || "",
        permanentAddress: u.permanentAddress || "",

        // Emergency Contact
        emergencyContactName:     u.emergencyContactName || "",
        emergencyContactNumber:   u.emergencyContactNumber || "",
        emergencyContactRelation: u.emergencyContactRelation || "",

        // Identity Documents
        pan:              u.pan || "",
        aadhaar:          u.aadhaar || "",
        passportNumber:   u.passportNumber || "",
        passportExpiry:   u.passportExpiry || null,
        voterId:          u.voterId || "",
        disabilityStatus: u.disabilityStatus || "",

        // Employment
        department:         u.department || "",
        designation:        u.designation || "",
        employeeCode:       u.employeeCode || "",
        employeeType:       u.employeeType || "",
        dateOfJoining:      u.dateOfJoining || null,
        dateOfConfirmation: u.dateOfConfirmation || null,
        probationPeriod:    u.probationPeriod || "",
        contractStartDate:  u.contractStartDate || null,
        contractEndDate:    u.contractEndDate || null,
        exitDate:           u.exitDate || null,
        exitReason:         u.exitReason || "",
        jobLocation:        u.jobLocation || "",
        employmentStatus:   u.employmentStatus || "",
        shiftDetails:       u.shiftDetails || "",

        // Reporting Chain
        managerName:       u.managerName || u.reportingL1 || "",
        reportingL1:       u.reportingL1 || u.managerName || "",
        reportingL2:       u.reportingL2 || "",
        reportingL3:       u.reportingL3 || "",
        supervisorDetails: u.supervisorDetails || "",

        // Bank & Statutory
        bankName:          u.bankName || "",
        bankAccountNumber: u.bankAccountNumber || "",
        bankIfsc:          u.bankIfsc || "",
        pfNumber:          u.pfNumber || "",
        uanNumber:         u.uanNumber || "",
        esiNumber:         u.esiNumber || "",
        salaryPaymentMode: u.salaryPaymentMode || "",

        // Attendance & Leave
        attendanceNotes:           u.attendanceNotes || "",
        leaveHistoryNotes:         u.leaveHistoryNotes || "",
        wfhRecords:                u.wfhRecords || "",
        shiftPatterns:             u.shiftPatterns || "",
        timesheetDetails:          u.timesheetDetails || "",
        holidayCalendarReference:  u.holidayCalendarReference || "",
        leaveEntitlements:         u.leaveEntitlements || "",

        // Learning & Performance
        educationalQualifications: u.educationalQualifications || "",
        professionalCertifications: u.professionalCertifications || "",
        trainingHistory:           u.trainingHistory || "",
        skills:                    u.skills || "",
        performanceAppraisals:     u.performanceAppraisals || "",
        promotionsTransfers:       u.promotionsTransfers || "",
        disciplinaryRecords:       u.disciplinaryRecords || "",
        rewardsRecognition:        u.rewardsRecognition || "",
        employmentContracts:       u.employmentContracts || "",
        ndaOrNonCompete:           u.ndaOrNonCompete || "",
        backgroundVerification:    u.backgroundVerification || "",
        medicalHealthRecords:      u.medicalHealthRecords || "",
        workPermits:               u.workPermits || "",
        legalNotices:              u.legalNotices || "",

        // Avatar
        avatarKey,
        avatarUrl, // ✅ signed (use directly in <img src>)
        photoUrl:  u.photoUrl || avatarUrl || "",

        // HRMS Access
        hrmsAccessRole:  u.hrmsAccessRole || "EMPLOYEE",
        hrmsAccessLevel: u.hrmsAccessLevel || "EMPLOYEE",

        // My Space (audit H5): the SAME check POST /profile/update and
        // /profile/avatar/confirm enforce (requirePermission("people","WRITE")),
        // so the UI never offers an edit the server will refuse.
        canEditProfile: await hasModulePermission(req, "people", "WRITE"),
        mySpaceAccent:  u.mySpaceAccent || DEFAULT_MY_SPACE_ACCENT,
      });
    } catch (err) {
      next(err);
    }
  },
);

/**
 * PATCH /api/users/me/name  { firstName, lastName }
 * Every signed-in user may set their own name (customers included — no
 * "people" permission). Keeps name = first + last, copies it to their roster
 * rows and records a UserNameAudit row (services/personNames.ts).
 */
r.patch("/me/name", requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = (req as any).user?.sub;
    if (!userId || !mongoose.isValidObjectId(userId)) return res.status(401).json({ error: "Unauthorized" });
    const out = await renameUser({
      userId,
      input: { firstName: req.body?.firstName, lastName: req.body?.lastName },
      actor: (req as any).user,
      via: "self",
    });
    if (!out.ok) return res.status(out.status || 400).json({ error: out.error });
    res.json({ ok: true, user: out.user });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/users/profile/update
 * Update profile fields (no upload here)
 *
 * ✅ Supports updating profile basics.
 * ✅ If you pass avatarKey, it will validate & save it (optional convenience).
 */
r.post(
  "/profile/update",
  requireAuth,
  // uiThemePreset is a personal UI preference (e.g. the /dashboard/travel-spend
  // palette picker), not an HR-managed field — any authenticated user may set
  // it on their own account without the "people" module permission the other
  // fields on this route require. Every other field still needs it, unchanged.
  (req: Request, res: Response, next: NextFunction) => {
    const bodyKeys = Object.keys(req.body || {});
    // mySpaceAccent (My Space swatch picker) is the same kind of personal UI
    // preference, kept in its own field so it never clobbers uiThemePreset.
    const isThemeOnly =
      bodyKeys.length > 0 && bodyKeys.every((k) => k === "uiThemePreset" || k === "mySpaceAccent");
    if (isThemeOnly) return next();
    return requirePermission("people", "WRITE")(req, res, next);
  },
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = (req as any).user?.sub;
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const { name, phone, department, jobLocation, avatarKey, uiThemePreset, mySpaceAccent } = req.body || {};

      const $set: any = {};
      if (mySpaceAccent !== undefined) {
        if (!MY_SPACE_ACCENTS.has(String(mySpaceAccent))) {
          return res.status(400).json({ error: "Invalid mySpaceAccent" });
        }
        $set.mySpaceAccent = String(mySpaceAccent);
      }
      if (name !== undefined) $set.name = name;
      if (phone !== undefined) $set.phone = phone;
      if (department !== undefined) $set.department = department;
      if (jobLocation !== undefined) $set.jobLocation = jobLocation;
      if (uiThemePreset !== undefined) $set.uiThemePreset = uiThemePreset;

      // Optional: allow avatarKey update via this endpoint too
      if (avatarKey) {
        const tenantId = resolveTenantId(req);
        const expectedPrefix = `avatars/${tenantId}/${userId}/`;
        if (!String(avatarKey).startsWith(expectedPrefix)) {
          return res.status(403).json({ error: "Forbidden" });
        }

        // ensure object exists (better error)
        try {
          await s3.send(
            new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: avatarKey }),
          );
        } catch {
          return res.status(404).json({ error: "Avatar object not found on S3" });
        }

        $set.avatarKey = avatarKey;
        $set.avatarUpdatedAt = new Date();
        // legacy field: do not store signed urls
        $set.avatarUrl = "";
      }

      const updated = await User.findByIdAndUpdate(userId, { $set }, { new: true })
        .select("-passwordHash")
        .lean();

      if (!updated) return res.status(404).json({ error: "User not found" });

      // attach signed avatar url for convenience
      const out: any = updated;
      out.avatarUrl = out.avatarKey ? await signAvatarUrl(out.avatarKey) : "";

      res.json(stripTravelFields(out));
    } catch (err) {
      next(err);
    }
  },
);

/**
 * POST /api/users/profile/avatar/confirm
 * Body: { key: "avatars/<tenantId>/<userId>/..." }
 *
 * Frontend flow:
 * 1) POST /api/uploads/presign-avatar-upload -> { key, uploadUrl }
 * 2) PUT file to S3 using uploadUrl
 * 3) POST /api/users/profile/avatar/confirm -> saves avatarKey & returns signed avatarUrl
 */
r.post(
  "/profile/avatar/confirm",
  requireAuth,
  requirePermission("people", "WRITE"),
  requireWorkspace,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = (req as any).user?.sub;
      if (!userId) return res.status(401).json({ error: "Unauthorized" });

      const { key } = req.body || {};
      if (!key || typeof key !== "string") {
        return res.status(400).json({ error: "key is required" });
      }

      const tenantId = resolveTenantId(req);
      const expectedPrefix = `avatars/${tenantId}/${userId}/`;

      // tenant + user isolation
      if (!key.startsWith(expectedPrefix)) {
        return res.status(403).json({ error: "Forbidden" });
      }

      // ensure object exists (nicer UX)
      try {
        await s3.send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
      } catch {
        return res.status(404).json({ error: "Avatar object not found on S3" });
      }

      // load current user to optionally delete old avatar object
      const current = await User.findOne({ _id: userId, workspaceId: (req as any).workspaceObjectId }).select("avatarKey").lean();
      const oldKey = (current as any)?.avatarKey || "";

      await User.findByIdAndUpdate(userId, {
        $set: {
          avatarKey: key,
          avatarUpdatedAt: new Date(),
          avatarUrl: "", // legacy local/signed url must not be stored
        },
      });

      // best-effort cleanup old avatar
      if (oldKey && oldKey !== key) {
        await tryDeleteOldAvatar(oldKey);
        AVATAR_URL_CACHE.delete(oldKey);
      }

      const avatarUrl = await signAvatarUrl(key);
      res.json({ avatarKey: key, avatarUrl });
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────── POST /create-staff (mounted at /api/admin/create-staff) ─────────────── */

r.post(
  "/create-staff",
  requireAuth,
  requireWorkspace,
  requireRoles("ADMIN", "SUPERADMIN"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { name, email, password, role, department, phone } = req.body as {
        name?: string;
        email?: string;
        password?: string;
        role?: string;
        department?: string;
        phone?: string;
      };

      if (!name || !email || !password || !role) {
        return res.status(400).json({ error: "name, email, password and role are required." });
      }
      const roleRefusal = roleAssignmentRefusal(req, role);
      if (roleRefusal) return res.status(403).json({ error: roleRefusal });
      if (password.length < 6) {
        return res.status(400).json({ error: "Password must be at least 6 characters." });
      }

      const existing = await User.findOne({ email: email.trim().toLowerCase() });
      if (existing) {
        return res.status(409).json({ error: "A user with this email already exists." });
      }

      const hashed = await bcrypt.hash(password, 10);

      const newUser = await User.create({
        name: name.trim(),
        email: email.trim().toLowerCase(),
        passwordHash: hashed,
        roles: [role.toUpperCase()],
        ...(department ? { department: department.trim() } : {}),
        ...(phone ? { phone: phone.trim() } : {}),
        isActive: true,
        workspaceId: (req as any).workspaceObjectId,
      });
      await syncMembershipFromUser(newUser._id, { source: "users:admin-create", invitedBy: (req as any).user?.sub });

      return res.status(201).json({
        success: true,
        user: {
          _id: newUser._id,
          name: newUser.name,
          email: newUser.email,
          roles: newUser.roles,
        },
      });
    } catch (err) {
      next(err);
    }
  },
);

/* ─────────────── GET /admin/onboarded-without-access ─────────────── */

// Who counts as "onboarded without access": services/pendingAccess.ts (one
// definition shared with grant-access Path A and the SuperAdmin user list).

r.get(
  "/admin/onboarded-without-access",
  requireAuth,
  requireWorkspace,
  requireRoles("ADMIN", "SUPERADMIN", "HR"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const users = await User.find({
        ...ONBOARDED_WITHOUT_ACCESS_FILTER,
        workspaceId: (req as any).workspaceObjectId,
      })
        .select("name email officialEmail roles employeeCode createdAt tempPassword activatedByAdmin")
        .lean();

      res.json(users);
    } catch (err) {
      next(err);
    }
  }
);

/* ─────────────── POST /admin/grant-access ─────────────── */

// Emails a newly activated staff login its 72h set-password link. Fire and
// forget, like the credentials email it replaces — never fails the grant.
function sendStaffSetPasswordEmail(user: any, to: string, workspaceId: unknown) {
  const loginUrl = (process.env.FRONTEND_ORIGIN || "https://plumbox.plumtrips.com").replace(/\/+$/, "") + "/login";
  issueSetPasswordLink(user._id, ONBOARDING_LINK_TTL_MS)
    .then((setPasswordUrl) =>
      sendCredentialsEmail({
        to,
        name: user.name || user.email,
        officialEmail: to,
        setPasswordUrl,
        loginUrl,
        employeeCode: user.employeeCode || undefined,
        workspaceId,
      }),
    )
    .catch((err) => console.error("[grant-access] credentials email failed:", err));
}

r.post(
  "/admin/grant-access",
  requireAuth,
  requireWorkspace,
  requireRoles("ADMIN", "SUPERADMIN", "HR"),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Any `password` in the body (older clients) is ignored: the login gets
      // a random password nobody sees and sets its own via the emailed link.
      const { userId, onboardingId, role, officialEmail } = req.body as {
        userId?: string;
        onboardingId?: string;
        role?: string;
        officialEmail?: string;
      };

      if (!role) {
        return res.status(400).json({ error: "role is required." });
      }
      const roleRefusal = roleAssignmentRefusal(req, role);
      if (roleRefusal) return res.status(403).json({ error: roleRefusal });

      const hashed = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);

      // HOUSE/Plumtrips internal: SBT is on by default for newly activated
      // STAFF accounts (excluding external personas). Scoped to the HOUSE
      // workspace only — client/tenant activations are unaffected.
      const HOUSE_WORKSPACE_ID = "69679a7628330a58d29f2254";
      const EXTERNAL_ROLES = new Set(["CUSTOMER", "VENDOR", "WORKSPACELEADER", "REQUESTER"]);
      const normRole = String(role).trim().toUpperCase().replace(/[\s\-_]/g, "");
      const isHouseActivation = String((req as any).workspaceObjectId) === HOUSE_WORKSPACE_ID;
      const houseStaffDefaultSbt = isHouseActivation && !EXTERNAL_ROLES.has(normRole);

      const activation = {
        passwordHash: hashed,
        roles: [role.toUpperCase()],
        tempPassword: false,
        activatedByAdmin: true,
        isActive: true,
        activatedAt: new Date(),
        // sbtEnabled=true → canRaiseRequest=false (parity with permissions path)
        ...(houseStaffDefaultSbt ? { sbtEnabled: true, canRaiseRequest: false } : {}),
      };

      // Path A: grant access to an existing User doc (from tempPassword flow)
      if (userId) {
        const me = (req as any).user;
        const callerIds = [me?._id, me?.id, me?.sub].filter(Boolean).map(String);
        if (callerIds.includes(String(userId))) {
          return res.status(403).json({ error: "You cannot grant access to your own account.", code: "GRANT_ACCESS_SELF" });
        }
        const target = await scopedFindById(User, userId, (req as any).workspaceObjectId);
        if (!target) return res.status(404).json({ error: "User not found." });
        // Same filter as GET /admin/onboarded-without-access, run against
        // this one user: anyone it would not list already has (or had) a
        // working login. Re-sending a link is forgot-password's job.
        const eligible = await User.exists({
          _id: target._id,
          workspaceId: (req as any).workspaceObjectId,
          ...ONBOARDED_WITHOUT_ACCESS_FILTER,
        });
        if (!eligible) {
          return res.status(409).json({
            error: "This person already has a working login. Ask them to use “Forgot password” instead.",
            code: "ALREADY_HAS_ACCESS",
          });
        }
        // The link goes to the address on file. The body may only supply one
        // when the person has none yet.
        const storedOfficial = String((target as any).officialEmail ?? "").trim();
        const bodyOfficial = String(officialEmail ?? "").trim().toLowerCase();
        Object.assign(target, activation, ...(!storedOfficial && bodyOfficial ? [{ officialEmail: bodyOfficial }] : []));
        await (target as any).save();
        sendStaffSetPasswordEmail(target, (target as any).officialEmail || (target as any).email, (req as any).workspaceObjectId);
        return res.json({
          success: true,
          user: { _id: target._id, name: (target as any).name, email: (target as any).email, roles: (target as any).roles },
        });
      }

      // Path B: create from onboarding doc (no User exists yet)
      if (!onboardingId) {
        return res.status(400).json({ error: "userId or onboardingId is required." });
      }

      const onboarding = await (Onboarding as any).findOne({ _id: onboardingId, workspaceId: (req as any).workspaceObjectId }).lean();
      if (!onboarding) {
        return res.status(404).json({ error: "Onboarding record not found." });
      }

      const email = (onboarding as any).email?.trim().toLowerCase();
      if (!email) {
        return res.status(400).json({ error: "Onboarding record has no email." });
      }

      const o = onboarding as any;
      const payload = o.formPayload || {};
      const name =
        o.inviteeName ||
        payload.name ||
        payload.fullName ||
        [payload.firstName, payload.lastName].filter(Boolean).join(" ") ||
        email;

      const existing = await User.findOne({ email, workspaceId: (req as any).workspaceObjectId });
      if (existing) {
        Object.assign(existing, activation, ...(officialEmail ? [{ officialEmail }] : []));
        await (existing as any).save();
        await syncMembershipFromUser(existing._id, { source: "users:grant-access" });
        sendStaffSetPasswordEmail(existing, officialEmail || (existing as any).email, (req as any).workspaceObjectId);
        return res.json({
          success: true,
          user: { _id: existing._id, name: (existing as any).name, email: (existing as any).email, roles: (existing as any).roles },
        });
      }

      const newUser = await User.create({ name, email, isActive: true, ...activation, ...(officialEmail && { officialEmail }), workspaceId: (req as any).workspaceObjectId });
      await syncMembershipFromUser(newUser._id, { source: "users:grant-access", invitedBy: (req as any).user?.sub });
      sendStaffSetPasswordEmail(newUser, (newUser as any).officialEmail || (newUser as any).email, (req as any).workspaceObjectId);

      return res.status(201).json({
        success: true,
        user: {
          _id: newUser._id,
          name: (newUser as any).name,
          email: (newUser as any).email,
          roles: (newUser as any).roles,
        },
      });
    } catch (err) {
      next(err);
    }
  }
);

r.patch("/admin/users/:id/sbt", requireAuth, requireWorkspace, async (req: any, res: any) => {
  try {
    const actor = req.user || {};
    const actorRoles = (Array.isArray(actor.roles) ? actor.roles : [actor.role]).map((r: any) =>
      String(r || "").trim().toUpperCase().replace(/[\s\-_]/g, "")
    );
    // The "anyone" branch is Plumtrips staff only: a customer company's own
    // ADMIN / HR falls to the leader rules below (own company only).
    const isAdmin = isPlatformStaff(req) && actorRoles.some((r: string) => ["ADMIN", "SUPERADMIN", "HR"].includes(r));
    // Company switcher Phase 3c: in a SECOND company, leadership and the
    // caller's company are that membership's; own company reads as before.
    const am = actor.mid ? await getActiveMembership(req) : null;
    const second = am?.source === "membership" ? am : null;
    const isLeader = second
      ? isActiveWorkspaceLeader(second)
      : actorRoles.some((r: string) => ["WORKSPACELEADER", "WORKSPACE_LEADER"].includes(r));

    if (!isAdmin && !isLeader) {
      return res.status(403).json({ error: "Access denied" });
    }

    const { sbtEnabled, sbtBookingType } = req.body;

    // Step 1: find by ID only — no workspaceId filter (CUSTOMER users have a
    // CustomerWorkspace._id as their workspaceId, not a staff workspace _id)
    const targetUser: any = await User.findById(req.params.id).lean();
    if (!targetUser) return res.status(404).json({ error: "User not found" });

    // A target who joined the leader's company as a SECOND company is managed
    // on that membership, never on their User document (another company's).
    let targetMembership: any = null;

    // Step 2: authorization check for WORKSPACE_LEADER callers
    if (isLeader && !isAdmin) {
      const actorCustomerId = second ? String(second.customerId || "") : String(actor.customerId || actor.businessId || "");
      const targetCustomerId = String(targetUser.customerId || "");
      if (actorCustomerId && actorCustomerId !== targetCustomerId) {
        targetMembership = await secondCompanyMembership(targetUser, req.workspaceObjectId);
      }

      // Cannot modify users outside their own company
      if (!actorCustomerId || (actorCustomerId !== targetCustomerId && !targetMembership)) {
        return res.status(403).json({ error: "You can only manage users in your own company" });
      }

      // Cannot modify their own SBT
      const actorId = String(actor.sub || actor.id || actor._id || "");
      const targetId = String(req.params.id);
      const actorEmail = String(actor.email || "").trim().toLowerCase();
      const targetEmail = String(targetUser.email || "").trim().toLowerCase();
      if ((actorId && actorId === targetId) || (actorEmail && actorEmail === targetEmail)) {
        return res.status(403).json({
          error: "You cannot modify your own permissions. Contact Plumtrips Admin.",
          code: "SELF_MODIFICATION_DENIED",
        });
      }
    }
    // Staff admins (ADMIN/SUPERADMIN/HR) can update anyone — no additional check needed

    if (targetMembership) {
      if (sbtEnabled) {
        const ws: any = await CustomerWorkspace.findById(targetMembership.workspaceId).select("travelMode").lean();
        if (ws?.travelMode === "APPROVAL_FLOW") {
          return res.status(409).json({
            error: "Cannot enable SBT for this user. Company travel mode is set to Approval Flow.",
            code: "APPROVAL_FLOW_CONFLICT",
          });
        }
      }
      const $set: any = {};
      if (sbtEnabled !== undefined) $set["flags.sbtEnabled"] = sbtEnabled;
      if (sbtBookingType !== undefined) $set["flags.sbtBookingType"] = sbtBookingType;
      const m: any = await WorkspaceMembership.findByIdAndUpdate(targetMembership._id, { $set }, { new: true }).select("flags").lean();
      clearMembershipCache(String(targetMembership._id));
      return res.json({
        success: true,
        user: {
          _id: targetUser._id,
          name: targetUser.name,
          email: targetUser.email,
          sbtEnabled: m?.flags?.sbtEnabled,
          sbtBookingType: m?.flags?.sbtBookingType,
        },
      });
    }

    // If enabling SBT, check workspace travelMode for conflicts
    if (sbtEnabled) {
      if (targetUser?.customerId) {
        const CustomerWorkspace = (await import("../models/CustomerWorkspace.js")).default;
        const ws: any = await CustomerWorkspace.findOne({ customerId: targetUser.customerId })
          .select("travelMode")
          .lean();
        if (ws?.travelMode === "APPROVAL_FLOW") {
          return res.status(409).json({
            error: "Cannot enable SBT for this user. Company travel mode is set to Approval Flow.",
            code: "APPROVAL_FLOW_CONFLICT",
          });
        }
      }
    }

    const user = await User.findByIdAndUpdate(
      req.params.id,
      { sbtEnabled, sbtBookingType },
      { new: true }
    ).select("name email sbtEnabled sbtBookingType");
    if (!user) return res.status(404).json({ error: "User not found" });
    await syncMembershipFromUser(user._id, { source: "users:admin-sbt" });
    res.json({ success: true, user });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

export default r;
