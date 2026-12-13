// apps/backend/src/routes/employees.ts
import { Router } from "express";
import mongoose from "mongoose";
import multer from "multer";
import bcrypt from "bcryptjs";
import { requireAuth } from "../middleware/auth.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { isPlatformStaff, roleAssignmentRefusal } from "../middleware/requirePlatformAdmin.js";
import User from "../models/User.js";
import Employee from "../models/Employee.js";
import WorkspaceInvite from "../models/WorkspaceInvite.js";
import { scopedFindById } from "../middleware/scopedFindById.js";
import { validateObjectId } from "../middleware/validateObjectId.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { sendEmployeeInvite } from "../services/email.service.js";
import { UserPermission } from "../models/UserPermission.js";
import { LEVEL_TEMPLATES } from "../config/levelTemplates.js";
import { sendCredentialsEmail } from "../utils/credentialsEmail.js";
import { issueSetPasswordLink, ONBOARDING_LINK_TTL_MS } from "../utils/setPasswordLink.js";
import { parseCsv } from "../utils/csv.js";
import * as XLSX from "xlsx";
import crypto from "crypto";
import { s3 } from "../config/aws.js";
import { env } from "../config/env.js";
import { HeadObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  activeEmployeeFilter,
  applyEmploymentStatusCoupling,
  inactiveEmployeeFilter,
  isTerminalEmploymentStatus,
  isUserActive,
  normalizeUserStatus,
  setUserActiveStatus,
  USER_STATUS_ACTIVE,
  USER_STATUS_INACTIVE,
} from "../utils/userActiveStatus.js";
import { collectPendingWork, summarizePendingWork } from "../services/pendingWork.service.js";
import { syncMembershipFromUser } from "../services/workspaceMembership.service.js";
import { actorName } from "../services/actorNames.js";
import logger from "../utils/logger.js";
import {
  EMPLOYEE_DIRECTORY_FIELDS,
  canSeeSensitivePeopleData,
  pickFields,
  refuseCustomerRole,
} from "../middleware/hrAccess.js";

const router = Router();

const bulkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (_req, file, cb) => {
    const ok =
      /\.(csv|xlsx|xls)$/i.test(file.originalname || "") ||
      /text\/csv|spreadsheet|excel/i.test(file.mimetype || "");
    cb(null, ok);
  },
});

type AnyUser = any;

/**
 * Generate next employee code, starting from PTS001031
 * PTS001031 is considered the 1st employee.
 */
async function generateNextEmployeeCode(): Promise<string> {
  const PREFIX = "PTS";
  const START_NUM = 1031; // 001031 → first employee
  const re = /^PTS(\d{6})$/;

  const docs: AnyUser[] = await User.find({
    employeeCode: { $regex: /^PTS\d{6}$/ },
  })
    .select("employeeCode")
    .lean()
    .exec();

  let max = 0;
  for (const d of docs) {
    const code = (d as any).employeeCode || "";
    const m = re.exec(code);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!Number.isNaN(n) && n > max) {
        max = n;
      }
    }
  }

  const next = max === 0 ? START_NUM : max + 1;
  const suffix = String(next).padStart(6, "0");
  return `${PREFIX}${suffix}`;
}

function isAdminish(user: any): boolean {
  if (!user) return false;

  const roles: string[] = [
    ...(Array.isArray(user.roles) ? user.roles : []),
    ...(user.role ? [user.role] : []),
    ...(user.hrmsAccessRole ? [user.hrmsAccessRole] : []),
    ...(user.hrmsAccessLevel ? [user.hrmsAccessLevel] : []),
  ]
    .filter(Boolean)
    .map((r) => String(r).toUpperCase());

  return roles.some((r) =>
    ["ADMIN", "SUPERADMIN", "SUPER_ADMIN", "HR", "HR_MANAGER", "HR_ADMIN", "TENANT_ADMIN"].includes(r)
  );
}

/** Who is acting, for the UserStatusAudit row. */
function actorOf(req: any): { actorId: string | null; actorEmail: string | null } {
  const id = String(req.user?._id || req.user?.id || req.user?.sub || "");
  return {
    actorId: mongoose.Types.ObjectId.isValid(id) ? id : null,
    actorEmail: req.user?.email ? String(req.user.email).toLowerCase() : null,
  };
}

/**
 * Resolve `:id` (Employee id first — what /profile/team holds — then User id)
 * to the target User, tenant-scoped. Shared by PATCH /:id/status and
 * GET /:id/pending-work so both refuse cross-tenant identically (404, never
 * confirming existence).
 */
async function resolveStatusTarget(req: any, id: string) {
  const wsScope = !isSuperAdmin(req) && req.workspaceObjectId ? { workspaceId: req.workspaceObjectId } : {};
  const employeeDoc = await Employee.findOne({ _id: id, ...wsScope }).select("_id ownerId workspaceId").lean();
  const userId = (employeeDoc as any)?.ownerId ?? id;
  const targetUser = await User.findOne({ _id: userId, ...wsScope }).select("_id status email workspaceId").lean();
  return { employeeDoc: employeeDoc as any, targetUser: targetUser as any, wsScope };
}

function sanitise(user: AnyUser) {
  if (!user) return user;
  const obj = user.toObject ? user.toObject() : { ...user };
  delete (obj as any).passwordHash;
  // The reset-token hash is a credential: never hand it to the client (the
  // /profile/team form would also PUT it back on its next save).
  delete (obj as any).resetTokenHash;
  delete (obj as any).resetTokenExpiry;
  delete (obj as any).__v;
  return obj;
}

/** ObjectId → string for JSON payloads; "" when unset. */
function idOrEmpty(v: any): string {
  return v ? String(v) : "";
}

/** Human label for a resolved manager, mirroring expenseAdmin's employeeNameOf. */
function reportingDisplayName(...docs: any[]): string {
  for (const d of docs) {
    if (!d || typeof d !== "object") continue;
    const full = [d.firstName, d.lastName].filter(Boolean).join(" ").trim();
    const label = full || d.fullName || d.name || "";
    if (label) return String(label);
  }
  for (const d of docs) {
    if (d?.email) return String(d.email);
  }
  return "";
}

/**
 * Resolve a picked reporting-manager candidate into BOTH id-spaces.
 *
 * The /profile/team picker is fed by GET /api/employees, whose rows are
 * EMPLOYEE documents — so the id it sends is an `Employee._id`. But
 * `User.managerId` refs User while `Employee.managerId` refs Employee, and a
 * person's id is not the same in the two collections. Resolving the
 * counterpart here (via `Employee.ownerId`, falling back to a same-workspace
 * email match) is what keeps the two id-spaces from being conflated.
 *
 * Accepts an id from either space, so a value stored by another surface (e.g.
 * expense-admin writes a User id) round-trips through a save unharmed.
 *
 * `workspaceId` is the SUBJECT's workspace: a manager must always live in the
 * same tenant as the employee they manage, including for SUPERADMIN callers.
 * The gate is applied to the resolved USER (and to an Employee row only when
 * it is actually stamped with a workspace) — see wsKey / sameOrUnstampedWs.
 * Returns null when the id resolves to nobody in that workspace.
 */
/** workspaceId as stored on a doc → canonical hex string ("" when absent).
 *  Employee rows written before workspace stamping carry no value, and one
 *  legacy row carried it as a STRING — so the workspace check compares
 *  normalised strings rather than trusting the stored type. */
function wsKey(v: any): string {
  return v ? String(v) : "";
}

export async function resolveManagerRefs(
  rawId: any,
  workspaceId: any
): Promise<{ userId: any; employeeId: any; displayName: string } | null> {
  const id = String(rawId ?? "").trim();
  if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;

  const oid = new mongoose.Types.ObjectId(id);
  const wsFilter: any = workspaceId ? { workspaceId } : {};
  const subjectWs = wsKey(workspaceId);
  const empFields = "_id email ownerId fullName name firstName lastName workspaceId";
  const userFields = "_id email name firstName lastName";

  // A doc's stored workspace is acceptable when it is absent (legacy row) or
  // equals the subject's — never when it names ANOTHER workspace.
  const sameOrUnstampedWs = (doc: any) => !subjectWs || !wsKey(doc?.workspaceId) || wsKey(doc.workspaceId) === subjectWs;

  // Employee id-space first — that is what the picker sends. Looked up by id
  // alone: the workspace gate is enforced on the OWNER USER below, so a legacy
  // Employee row with a missing / string-typed workspaceId cannot reject a
  // manager who genuinely lives in the subject's workspace. A row stamped
  // with a different workspace is still rejected outright.
  let employeeDoc: any = await Employee.findOne({ _id: oid }).select(empFields).lean();
  if (employeeDoc && !sameOrUnstampedWs(employeeDoc)) return null;
  let userDoc: any = null;

  if (employeeDoc) {
    if (employeeDoc.ownerId) {
      userDoc = await User.findOne({ _id: employeeDoc.ownerId, ...wsFilter })
        .select(userFields)
        .lean();
    }
    if (!userDoc && employeeDoc.email) {
      userDoc = await User.findOne({ email: employeeDoc.email, ...wsFilter })
        .select(userFields)
        .lean();
    }
  } else {
    // User id-space — a value written by another surface, or a prior save.
    userDoc = await User.findOne({ _id: oid, ...wsFilter }).select(userFields).lean();
    if (userDoc) {
      const candidates: any[] = await Employee.find({
        $or: [
          { ownerId: userDoc._id },
          ...(userDoc.email ? [{ email: userDoc.email }] : []),
        ],
      })
        .select(empFields)
        .lean();
      employeeDoc = candidates.find(sameOrUnstampedWs) ?? null;
    }
  }

  // No User doc means no join key we can store on User.managerId.
  if (!userDoc) return null;

  return {
    userId: userDoc._id,
    employeeId: employeeDoc?._id ?? null,
    displayName: reportingDisplayName(userDoc, employeeDoc),
  };
}

/**
 * The three reporting levels: join key on User, and the denormalised display
 * string that every existing read site renders.
 */
const REPORTING_LEVELS = [
  { idKey: "managerId", nameKey: "reportingL1" },
  { idKey: "managerL2Id", nameKey: "reportingL2" },
  { idKey: "managerL3Id", nameKey: "reportingL3" },
] as const;

/**
 * GET /api/employees
 * List HRMS employees with search, filtering, and pagination.
 * Query params: search, department, designation, status (active|inactive|all), page, limit
 *
 * Customer-role logins: 403. HR / admin (admin-ish role or a `people` WRITE
 * grant): the full record, as before. Every other staff member: the directory
 * fields only (middleware/hrAccess.ts) — never pay, bank, ID numbers or
 * personal details of colleagues.
 */
router.get("/", requireAuth, requireWorkspace, refuseCustomerRole, async (req: any, res, next) => {
  try {
    const fullRecord = await canSeeSensitivePeopleData(req);
    const search = String(req.query.search || "").trim();
    const department = String(req.query.department || "").trim();
    const designation = String(req.query.designation || "").trim();
    const statusParam = String(req.query.status || "active").toLowerCase();
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    const limit = req.query.rmEligible === "true"
      ? 200
      : Math.min(100, Math.max(1, parseInt(String(req.query.limit || "50"), 10)));

    const filter: any = {};
    // SUPERADMIN sees all employees across workspaces
    if (!isSuperAdmin(req) && req.workspaceObjectId) filter.workspaceId = req.workspaceObjectId;

    // Canonical active/inactive — utils/userActiveStatus. The Employee row
    // carries both mirrors (status + isActive); the helper honours both.
    if (statusParam === "inactive") {
      Object.assign(filter, inactiveEmployeeFilter());
    } else if (statusParam !== "all") {
      Object.assign(filter, activeEmployeeFilter());
    }
    if (department) filter.department = department;
    if (designation) filter.designation = designation;
    if (req.query.rmEligible === "true") filter["relationshipManager.isEligible"] = true;
    if (search) {
      filter.$or = [
        { name: { $regex: search, $options: "i" } },
        { fullName: { $regex: search, $options: "i" } },
        { email: { $regex: search, $options: "i" } },
        { employeeCode: { $regex: search, $options: "i" } },
      ];
    }

    const [employees, total] = await Promise.all([
      Employee.find(filter)
        .sort({ employeeCode: 1, createdAt: 1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
      Employee.countDocuments(filter),
    ]);

    const emails = employees.map((e: any) => e.email).filter(Boolean);
    const users = await User.find({ email: { $in: emails } })
      .select("-passwordHash -resetTokenHash -resetTokenExpiry")
      .lean();

    const userMap = new Map(users.map((u: any) => [u.email, u]));

    // Look up pending invites for invite status badges
    const pendingInvites = req.workspaceObjectId
      ? await WorkspaceInvite.find({
          workspaceId: req.workspaceObjectId,
          status: "pending",
          expiresAt: { $gt: new Date() },
        })
          .select("email")
          .lean()
      : [];
    const pendingEmails = new Set(pendingInvites.map((i: any) => i.email));

    const enriched = employees.map((e: any) => ({
      ...e,
      roles: userMap.get(e.email)?.roles || ["EMPLOYEE"],
      hrmsAccessRole: userMap.get(e.email)?.hrmsAccessRole || "EMPLOYEE",
      // Canonical active/inactive comes from User.status (utils/
      // userActiveStatus); the Employee mirrors are the fallback for a row
      // with no User behind it. `User.isActive` is NOT a schema field — the
      // old `userMap.get(e.email)?.isActive` read was always undefined.
      status: userMap.has(e.email) ? normalizeUserStatus(userMap.get(e.email)?.status) : e.status,
      isActive: userMap.has(e.email)
        ? isUserActive(userMap.get(e.email))
        : e.isActive !== false && String(e.status || "").toUpperCase() !== USER_STATUS_INACTIVE,
      avatarKey: userMap.get(e.email)?.avatarKey || "",
      avatarUrl: userMap.get(e.email)?.avatarUrl || "",
      firstName: userMap.get(e.email)?.firstName || e.firstName || "",
      lastName:  userMap.get(e.email)?.lastName  || e.lastName  || "",
      name:      userMap.get(e.email)?.name      || e.fullName  || e.name || "",
      // ── PERSONAL ─────────────────────────────────────────────────
      middleName:               userMap.get(e.email)?.middleName               || e.middleName               || "",
      dateOfBirth:              userMap.get(e.email)?.dateOfBirth              || e.dateOfBirth              || "",
      gender:                   userMap.get(e.email)?.gender                   || e.gender                   || "",
      maritalStatus:            userMap.get(e.email)?.maritalStatus            || e.maritalStatus            || "",
      nationality:              userMap.get(e.email)?.nationality              || e.nationality              || "",
      bloodGroup:               userMap.get(e.email)?.bloodGroup               || e.bloodGroup               || "",
      permanentAddress:         userMap.get(e.email)?.permanentAddress         || e.permanentAddress         || "",
      currentAddress:           userMap.get(e.email)?.currentAddress           || e.currentAddress           || "",
      phone:                    userMap.get(e.email)?.phone                    || e.phone                    || "",
      personalContact:          userMap.get(e.email)?.personalContact          || e.personalContact          || "",
      personalEmail:            userMap.get(e.email)?.personalEmail            || e.personalEmail            || "",
      emergencyContactName:     userMap.get(e.email)?.emergencyContactName     || e.emergencyContactName     || "",
      emergencyContactNumber:   userMap.get(e.email)?.emergencyContactNumber   || e.emergencyContactNumber   || "",
      emergencyContactRelation: userMap.get(e.email)?.emergencyContactRelation || e.emergencyContactRelation || "",
      photoUrl:                 userMap.get(e.email)?.photoUrl                 || e.photoUrl                 || "",
      pan:                      userMap.get(e.email)?.pan                      || e.pan                      || "",
      aadhaar:                  userMap.get(e.email)?.aadhaar                  || e.aadhaar                  || "",
      passportNumber:           userMap.get(e.email)?.passportNumber           || e.passportNumber           || "",
      passportExpiry:           userMap.get(e.email)?.passportExpiry           || e.passportExpiry           || "",
      voterId:                  userMap.get(e.email)?.voterId                  || e.voterId                  || "",
      disabilityStatus:         userMap.get(e.email)?.disabilityStatus         || e.disabilityStatus         || "",
      // ── EMPLOYMENT ───────────────────────────────────────────────
      officialEmail:            userMap.get(e.email)?.officialEmail            || e.officialEmail            || "",
      employeeCode:             userMap.get(e.email)?.employeeCode             || e.employeeCode             || "",
      department:               userMap.get(e.email)?.department               || e.department               || "",
      designation:              userMap.get(e.email)?.designation              || e.designation              || "",
      employeeType:             userMap.get(e.email)?.employeeType             || e.employeeType             || "",
      dateOfJoining:            userMap.get(e.email)?.dateOfJoining            || e.dateOfJoining            || "",
      dateOfConfirmation:       userMap.get(e.email)?.dateOfConfirmation       || e.dateOfConfirmation       || "",
      reportingL1:              userMap.get(e.email)?.reportingL1              || e.reportingL1              || "",
      reportingL2:              userMap.get(e.email)?.reportingL2              || e.reportingL2              || "",
      reportingL3:              userMap.get(e.email)?.reportingL3              || e.reportingL3              || "",
      managerName:              userMap.get(e.email)?.managerName              || e.managerName              || "",
      // Reporting-line join keys from the USER document, so the /profile/team
      // picker can tell a mapped row from a legacy typed name. Named
      // *UserId to stay clear of the spread `e.managerId` above, which is this
      // row's own Employee-space link — same word, different collection.
      managerUserId:            idOrEmpty(userMap.get(e.email)?.managerId),
      managerL2UserId:          idOrEmpty(userMap.get(e.email)?.managerL2Id),
      managerL3UserId:          idOrEmpty(userMap.get(e.email)?.managerL3Id),
      jobLocation:              userMap.get(e.email)?.jobLocation              || e.jobLocation              || "",
      employmentStatus:         userMap.get(e.email)?.employmentStatus         || e.employmentStatus         || "",
      shiftDetails:             userMap.get(e.email)?.shiftDetails             || e.shiftDetails             || "",
      probationPeriod:          userMap.get(e.email)?.probationPeriod          || e.probationPeriod          || "",
      contractStartDate:        userMap.get(e.email)?.contractStartDate        || e.contractStartDate        || "",
      contractEndDate:          userMap.get(e.email)?.contractEndDate          || e.contractEndDate          || "",
      exitDate:                 userMap.get(e.email)?.exitDate                 || e.exitDate                 || "",
      exitReason:               userMap.get(e.email)?.exitReason               || e.exitReason               || "",
      supervisorDetails:        userMap.get(e.email)?.supervisorDetails        || e.supervisorDetails        || "",
      // ── BANK & STATUTORY ─────────────────────────────────────────
      bankName:                 userMap.get(e.email)?.bankName                 || e.bankName                 || "",
      bankAccountNumber:        userMap.get(e.email)?.bankAccountNumber        || e.bankAccountNumber        || "",
      bankIfsc:                 userMap.get(e.email)?.bankIfsc                 || e.bankIfsc                 || "",
      pfNumber:                 userMap.get(e.email)?.pfNumber                 || e.pfNumber                 || "",
      uanNumber:                userMap.get(e.email)?.uanNumber                || e.uanNumber                || "",
      esiNumber:                userMap.get(e.email)?.esiNumber                || e.esiNumber                || "",
      salaryPaymentMode:        userMap.get(e.email)?.salaryPaymentMode        || e.salaryPaymentMode        || "",
      // ── ATTENDANCE & LEAVE ───────────────────────────────────────
      attendanceNotes:          userMap.get(e.email)?.attendanceNotes          || e.attendanceNotes          || "",
      wfhRecords:               userMap.get(e.email)?.wfhRecords               || e.wfhRecords               || "",
      shiftPatterns:            userMap.get(e.email)?.shiftPatterns            || e.shiftPatterns            || "",
      timesheetDetails:         userMap.get(e.email)?.timesheetDetails         || e.timesheetDetails         || "",
      holidayCalendarReference: userMap.get(e.email)?.holidayCalendarReference || e.holidayCalendarReference || "",
      leaveEntitlements:        userMap.get(e.email)?.leaveEntitlements        || e.leaveEntitlements        || "",
      leaveHistoryNotes:        userMap.get(e.email)?.leaveHistoryNotes        || e.leaveHistoryNotes        || "",
      // ── LEARNING & PERFORMANCE ───────────────────────────────────
      educationalQualifications:  userMap.get(e.email)?.educationalQualifications  || e.educationalQualifications  || "",
      professionalCertifications: userMap.get(e.email)?.professionalCertifications || e.professionalCertifications || "",
      trainingHistory:            userMap.get(e.email)?.trainingHistory            || e.trainingHistory            || "",
      skills:                     userMap.get(e.email)?.skills                     || e.skills                     || "",
      performanceAppraisals:      userMap.get(e.email)?.performanceAppraisals      || e.performanceAppraisals      || "",
      promotionsTransfers:        userMap.get(e.email)?.promotionsTransfers        || e.promotionsTransfers        || "",
      disciplinaryRecords:        userMap.get(e.email)?.disciplinaryRecords        || e.disciplinaryRecords        || "",
      rewardsRecognition:         userMap.get(e.email)?.rewardsRecognition         || e.rewardsRecognition         || "",
      employmentContracts:        userMap.get(e.email)?.employmentContracts        || e.employmentContracts        || "",
      ndaOrNonCompete:            userMap.get(e.email)?.ndaOrNonCompete            || e.ndaOrNonCompete            || "",
      backgroundVerification:     userMap.get(e.email)?.backgroundVerification     || e.backgroundVerification     || "",
      medicalHealthRecords:       userMap.get(e.email)?.medicalHealthRecords       || e.medicalHealthRecords       || "",
      workPermits:                userMap.get(e.email)?.workPermits                || e.workPermits                || "",
      legalNotices:               userMap.get(e.email)?.legalNotices               || e.legalNotices               || "",
      // ── ASSETS / NOTES / MISC (Assets tab) ───────────────────────
      companyAssets:        userMap.get(e.email)?.companyAssets        || (e as any).companyAssets        || "",
      assetReturnRecords:   userMap.get(e.email)?.assetReturnRecords   || (e as any).assetReturnRecords   || "",
      employeeNotes:        userMap.get(e.email)?.employeeNotes        || (e as any).employeeNotes        || "",
      portalAccessDetails:  userMap.get(e.email)?.portalAccessDetails  || (e as any).portalAccessDetails  || "",
      bankLoanDetails:      userMap.get(e.email)?.bankLoanDetails      || (e as any).bankLoanDetails      || "",
      travelExpenseRecords: userMap.get(e.email)?.travelExpenseRecords || (e as any).travelExpenseRecords || "",
      exitInterviewDetails: userMap.get(e.email)?.exitInterviewDetails || (e as any).exitInterviewDetails || "",
      documentRepository:   userMap.get(e.email)?.documentRepository   || (e as any).documentRepository   || "",
      // ── TAX (Bank tab — distinct from Personal tab `pan`) ────────
      taxPan:               userMap.get(e.email)?.taxPan               || (e as any).taxPan               || "",
      hasLogin: userMap.has(e.email),
      activatedByAdmin: userMap.get(e.email)?.activatedByAdmin || false,
      tempPassword: userMap.get(e.email)?.tempPassword || false,
      lastLoginAt: userMap.get(e.email)?.lastLoginAt || null,
      inviteStatus: userMap.get(e.email)?.lastLoginAt
        ? "ACTIVE"
        : pendingEmails.has(e.email)
          ? "INVITE_PENDING"
          : "NOT_INVITED",
    }));

    const flattened = enriched.map((e: any) => {
      const snap = e.onboardingSnapshot || {};

      return {
        ...e,
        firstName: e.firstName || "",
        lastName: e.lastName || "",
        name: e.fullName || [e.firstName, e.lastName].filter(Boolean).join(" ") || e.name || "",
        personalContact: e.personalContact || snap.contact?.personalMobile || e.phone || "",
        personalEmail: e.personalEmail || snap.contact?.personalEmail || "",
        officialEmail: e.officialEmail || e.email || "",
        emergencyContactName: e.emergencyContactName || snap.emergency?.name || "",
        emergencyContactNumber: e.emergencyContactNumber || snap.emergency?.mobile || "",
        emergencyContactRelation: e.emergencyContactRelation || snap.emergency?.relationship || "",
        pan: e.pan || snap.ids?.pan || "",
        aadhaar: e.aadhaar || snap.ids?.aadhaar || "",
        voterId: e.voterId || snap.ids?.voterId || "",
        passportNumber: e.passportNumber || snap.ids?.passport || "",
        dateOfBirth: e.dateOfBirth || snap.dateOfBirth || "",
        gender: e.gender || snap.gender || "",
        maritalStatus: e.maritalStatus || snap.employment?.maritalStatus || "",
        currentAddress: e.currentAddress || snap.address?.current || "",
        permanentAddress: e.permanentAddress || snap.address?.permanent || "",
        bankAccountNumber: e.bankAccountNumber || snap.bank?.accountNumber || "",
        bankName: e.bankName || snap.bank?.bankName || "",
        ifsc: e.ifsc || snap.bank?.ifsc || "",
        bankBranch: e.bankBranch || snap.bank?.branch || "",
        highestDegree: e.highestDegree || snap.education?.highestDegree || "",
        institution: e.institution || snap.education?.institution || "",
        joiningDate: e.joiningDate || snap.employment?.dateOfJoining || "",
      };
    });

    return res.json({
      employees: fullRecord
        ? flattened
        : flattened.map((e: any) => pickFields(e, EMPLOYEE_DIRECTORY_FIELDS)),
      total,
      page,
      limit,
      pages: Math.ceil(total / limit),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/employees/bulk-update
 * Bulk update department, designation, or status for selected employees.
 */
router.post("/bulk-update", requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isAdminish(req.user)) {
      return res.status(403).json({ error: "Only admins can bulk update employees" });
    }

    const { userIds, updates } = req.body || {};
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({ error: "userIds array is required" });
    }
    if (!updates || typeof updates !== "object") {
      return res.status(400).json({ error: "updates object is required" });
    }

    const $set: any = {};
    if (updates.department !== undefined) $set.department = String(updates.department).trim();
    if (updates.designation !== undefined) $set.designation = String(updates.designation).trim();
    // Active/inactive is NOT part of $set — it goes through the single
    // (de)activation write path below so User + Employee mirrors stay in step.
    const statusUpdate = updates.status !== undefined ? normalizeUserStatus(updates.status) : undefined;

    if (Object.keys($set).length === 0 && statusUpdate === undefined) {
      return res.status(400).json({ error: "No valid updates provided" });
    }

    // Update User records — SUPERADMIN can update across workspaces
    const wsScope = !isSuperAdmin(req) && req.workspaceObjectId ? { workspaceId: req.workspaceObjectId } : {};
    const selfId = String(req.user?._id || req.user?.id || req.user?.sub || "");
    if (statusUpdate === USER_STATUS_INACTIVE && userIds.map(String).includes(selfId)) {
      return res.status(400).json({ error: "You cannot deactivate your own account." });
    }

    let updated = 0;
    if (Object.keys($set).length > 0) {
      const userResult = await User.updateMany(
        { _id: { $in: userIds }, ...wsScope },
        { $set },
      );
      updated = userResult.modifiedCount;

      // Also update Employee records (by ownerId match)
      await Employee.updateMany(
        { ownerId: { $in: userIds }, ...wsScope },
        { $set },
      );
    }

    if (statusUpdate !== undefined) {
      for (const id of userIds) {
        if (!mongoose.Types.ObjectId.isValid(String(id))) continue;
        const r = await setUserActiveStatus({
          userId: String(id),
          workspaceId: isSuperAdmin(req) ? null : req.workspaceObjectId,
          status: statusUpdate,
          audit: { trigger: "bulk_update", ...actorOf(req) },
        });
        if (r.userMatched) updated += 1;
      }
    }

    return res.json({ updated });
  } catch (err) {
    next(err);
  }
});

/**
 * Bulk-import column dictionary. Order here defines column order in the Excel
 * template. Aliases let HR upload mildly different header casings/snake_case
 * variants without manual normalization.
 */
const BULK_COLUMNS: Array<{ field: string; aliases: string[] }> = [
  // ── Core identity (8) ──
  { field: "email",           aliases: ["email", "Email", "EMAIL", "officialEmail", "official_email"] },
  { field: "firstName",       aliases: ["firstName", "first_name", "FirstName", "firstname"] },
  { field: "lastName",        aliases: ["lastName", "last_name", "LastName", "lastname"] },
  { field: "phone",           aliases: ["phone", "Phone", "PHONE", "mobile", "Mobile"] },
  { field: "personalEmail",   aliases: ["personalEmail", "personal_email", "PersonalEmail"] },
  { field: "personalContact", aliases: ["personalContact", "personal_contact", "personalMobile", "personal_mobile"] },
  { field: "name",            aliases: ["name", "Name", "fullName", "full_name"] },
  { field: "middleName",      aliases: ["middleName", "middle_name", "MiddleName"] },

  // ── Employment (10) ──
  { field: "employeeCode",       aliases: ["employeeCode", "employee_code", "EmployeeCode", "empCode"] },
  { field: "designation",        aliases: ["designation", "Designation", "jobTitle", "job_title"] },
  { field: "department",         aliases: ["department", "Department"] },
  { field: "dateOfJoining",      aliases: ["dateOfJoining", "date_of_joining", "DateOfJoining", "DOJ", "doj", "joiningDate", "joining_date"] },
  { field: "employeeType",       aliases: ["employeeType", "employee_type", "EmployeeType", "employmentType", "employment_type"] },
  { field: "employmentStatus",   aliases: ["employmentStatus", "employment_status", "EmploymentStatus"] },
  { field: "jobLocation",        aliases: ["jobLocation", "job_location", "JobLocation", "location", "Location"] },
  { field: "hrmsAccessRole",     aliases: ["hrmsAccessRole", "hrms_access_role", "HrmsAccessRole", "accessRole"] },
  { field: "dateOfConfirmation", aliases: ["dateOfConfirmation", "date_of_confirmation", "DateOfConfirmation"] },
  { field: "probationPeriod",    aliases: ["probationPeriod", "probation_period", "ProbationPeriod"] },

  // ── Reporting (3) ──
  { field: "managerEmail", aliases: ["managerEmail", "manager_email", "ManagerEmail", "reportingManagerEmail"] },
  { field: "reportingL1",  aliases: ["reportingL1", "reporting_l1", "ReportingL1", "managerName", "manager_name"] },
  { field: "reportingL2",  aliases: ["reportingL2", "reporting_l2", "ReportingL2"] },

  // ── Personal (6) ──
  { field: "dateOfBirth",      aliases: ["dateOfBirth", "date_of_birth", "DateOfBirth", "DOB", "dob"] },
  { field: "gender",           aliases: ["gender", "Gender"] },
  { field: "maritalStatus",    aliases: ["maritalStatus", "marital_status", "MaritalStatus"] },
  { field: "nationality",      aliases: ["nationality", "Nationality"] },
  { field: "bloodGroup",       aliases: ["bloodGroup", "blood_group", "BloodGroup"] },
  { field: "disabilityStatus", aliases: ["disabilityStatus", "disability_status", "DisabilityStatus"] },

  // ── Identity documents (4) ──
  { field: "pan",            aliases: ["pan", "PAN", "Pan", "panNumber", "pan_number"] },
  { field: "aadhaar",        aliases: ["aadhaar", "Aadhaar", "AADHAAR", "aadhar", "Aadhar", "aadhaarNumber"] },
  { field: "voterId",        aliases: ["voterId", "voter_id", "VoterId", "VoterID"] },
  { field: "passportNumber", aliases: ["passportNumber", "passport_number", "PassportNumber", "passport"] },

  // ── Bank (4) ──
  { field: "bankName",          aliases: ["bankName", "bank_name", "BankName"] },
  { field: "bankAccountNumber", aliases: ["bankAccountNumber", "bank_account_number", "BankAccountNumber", "accountNumber", "account_number"] },
  { field: "bankIfsc",          aliases: ["bankIfsc", "bank_ifsc", "BankIfsc", "ifsc", "IFSC", "Ifsc"] },
  { field: "bankBranch",        aliases: ["bankBranch", "bank_branch", "BankBranch", "branch", "Branch"] },

  // ── Address (2) ──
  { field: "currentAddress",   aliases: ["currentAddress", "current_address", "CurrentAddress"] },
  { field: "permanentAddress", aliases: ["permanentAddress", "permanent_address", "PermanentAddress"] },

  // ── Emergency contact (3) ──
  { field: "emergencyContactName",     aliases: ["emergencyContactName", "emergency_contact_name", "EmergencyContactName"] },
  { field: "emergencyContactNumber",   aliases: ["emergencyContactNumber", "emergency_contact_number", "EmergencyContactNumber"] },
  { field: "emergencyContactRelation", aliases: ["emergencyContactRelation", "emergency_contact_relation", "EmergencyContactRelation"] },

  // ── Education (2) ──
  { field: "highestDegree", aliases: ["highestDegree", "highest_degree", "HighestDegree"] },
  { field: "institution",   aliases: ["institution", "Institution", "school", "college", "university"] },

  // ── Statutory (3) ──
  { field: "pfNumber",  aliases: ["pfNumber", "pf_number", "PfNumber", "PF"] },
  { field: "uanNumber", aliases: ["uanNumber", "uan_number", "UanNumber", "UAN"] },
  { field: "esiNumber", aliases: ["esiNumber", "esi_number", "EsiNumber", "ESI"] },
];

const COLUMN_ALIASES: Record<string, string[]> = Object.fromEntries(
  BULK_COLUMNS.map((c) => [c.field, c.aliases]),
);

/**
 * Fields on User schema that we set during bulk import.
 * managerEmail is resolved to managerId in pass 2 and not written directly.
 * email/officialEmail/hrmsAccessRole/hrmsAccessLevel are set explicitly
 * outside this list.
 */
const USER_BULK_WRITE_FIELDS = [
  "firstName", "middleName", "lastName", "name", "phone",
  "personalEmail", "personalContact",
  "department", "designation", "employeeCode", "employeeType", "employmentStatus",
  "jobLocation",
  "dateOfJoining", "dateOfConfirmation", "probationPeriod",
  "reportingL1", "reportingL2",
  "dateOfBirth", "gender", "maritalStatus", "nationality", "bloodGroup", "disabilityStatus",
  "pan", "aadhaar", "voterId", "passportNumber",
  "bankName", "bankAccountNumber", "bankIfsc", "bankBranch",
  "currentAddress", "permanentAddress",
  "emergencyContactName", "emergencyContactNumber", "emergencyContactRelation",
  "highestDegree", "institution",
  "pfNumber", "uanNumber", "esiNumber",
];

function getCol(row: Record<string, string>, fieldName: string): string {
  const aliases = COLUMN_ALIASES[fieldName] || [fieldName];
  for (const alias of aliases) {
    const v = (row as any)[alias];
    if (v !== undefined && v !== null && String(v).trim() !== "") {
      return String(v).trim();
    }
  }
  return "";
}

/**
 * GET /api/employees/bulk/template
 * Returns an Excel workbook with a header row, two example rows, and a Notes sheet
 * describing each column. Admin-only.
 */
router.get(
  "/bulk/template",
  requireAuth,
  requireWorkspace,
  async (req: any, res, next) => {
    try {
      if (!isAdminish(req.user)) return res.status(403).json({ error: "Forbidden" });

      const wb = XLSX.utils.book_new();

      const headers = BULK_COLUMNS.map((c) => c.field);
      const sample1: Record<string, string> = {
        email: "rohan.sharma@plumtrips.com", firstName: "Rohan", lastName: "Sharma",
        phone: "9876543210", personalEmail: "rohan.personal@gmail.com", personalContact: "9988776655",
        name: "Rohan Sharma", middleName: "",
        employeeCode: "PTS001031", designation: "Software Engineer", department: "Engineering",
        dateOfJoining: "2026-04-01", employeeType: "Permanent", employmentStatus: "Active",
        jobLocation: "Mumbai", hrmsAccessRole: "EMPLOYEE",
        dateOfConfirmation: "2026-07-01", probationPeriod: "3 months",
        managerEmail: "priya.iyer@plumtrips.com", reportingL1: "Priya Iyer", reportingL2: "",
        dateOfBirth: "1995-08-15", gender: "Male", maritalStatus: "Single",
        nationality: "Indian", bloodGroup: "B+", disabilityStatus: "",
        pan: "ABCDE1234F", aadhaar: "123456789012", voterId: "", passportNumber: "M9876543",
        bankName: "HDFC Bank", bankAccountNumber: "50100123456789", bankIfsc: "HDFC0001234", bankBranch: "Andheri East",
        currentAddress: "Flat 12, Andheri West, Mumbai 400058", permanentAddress: "Same as current",
        emergencyContactName: "Anita Sharma", emergencyContactNumber: "9123456780", emergencyContactRelation: "Mother",
        highestDegree: "B.Tech", institution: "IIT Bombay",
        pfNumber: "MH/PUN/12345/678", uanNumber: "100123456789", esiNumber: "1234567890",
      };
      const sample2: Record<string, string> = {
        email: "priya.iyer@plumtrips.com", firstName: "Priya", lastName: "Iyer",
        phone: "9876543211", personalEmail: "priya.personal@gmail.com", personalContact: "9988776644",
        name: "Priya Iyer", middleName: "",
        employeeCode: "PTS001032", designation: "HR Manager", department: "HR",
        dateOfJoining: "2026-03-15", employeeType: "Permanent", employmentStatus: "Active",
        jobLocation: "Bengaluru", hrmsAccessRole: "HR",
        dateOfConfirmation: "2026-06-15", probationPeriod: "3 months",
        managerEmail: "", reportingL1: "", reportingL2: "",
        dateOfBirth: "1990-12-10", gender: "Female", maritalStatus: "Married",
        nationality: "Indian", bloodGroup: "O+", disabilityStatus: "",
        pan: "FGHIJ5678K", aadhaar: "987654321012", voterId: "", passportNumber: "P1234567",
        bankName: "ICICI Bank", bankAccountNumber: "002701123456", bankIfsc: "ICIC0000027", bankBranch: "Indiranagar",
        currentAddress: "23, Indiranagar 5th Stage, Bengaluru 560038",
        permanentAddress: "23, Indiranagar 5th Stage, Bengaluru 560038",
        emergencyContactName: "Ravi Iyer", emergencyContactNumber: "9123456790", emergencyContactRelation: "Spouse",
        highestDegree: "MBA HR", institution: "XLRI Jamshedpur",
        pfNumber: "KA/BLR/54321/123", uanNumber: "100987654321", esiNumber: "9876543210",
      };
      const data: any[][] = [
        headers,
        headers.map((h) => sample1[h] ?? ""),
        headers.map((h) => sample2[h] ?? ""),
      ];
      const ws = XLSX.utils.aoa_to_sheet(data);
      ws["!cols"] = headers.map((h) => {
        if (h === "email" || h === "personalEmail" || h === "managerEmail") return { wch: 32 };
        if (h === "currentAddress" || h === "permanentAddress") return { wch: 40 };
        if (h === "emergencyContactName" || h === "emergencyContactRelation") return { wch: 22 };
        return { wch: 18 };
      });
      XLSX.utils.book_append_sheet(wb, ws, "Employees");

      const notes: any[][] = [["Column", "Required?", "Description"]];
      const sep = (label: string) => notes.push(["", "", `── ${label} ──`]);
      const add = (col: string, req: string, desc: string) => notes.push([col, req, desc]);

      sep("Core identity");
      add("email", "Yes", "Employee's official email — must be unique within workspace");
      add("firstName", "Yes", "First name");
      add("lastName", "No", "Last name");
      add("phone", "No", "Mobile number (10 digits, no country code)");
      add("personalEmail", "No", "Personal/private email address");
      add("personalContact", "No", "Personal mobile number");
      add("name", "No", "Full name (auto-derived from firstName + lastName if blank)");
      add("middleName", "No", "Middle name");

      notes.push(["", "", ""]);
      sep("Employment");
      add("employeeCode", "No", "Internal employee code (auto-generated if blank)");
      add("designation", "No", "Job title");
      add("department", "No", "Department name (e.g. Engineering, HR, Sales)");
      add("dateOfJoining", "No", "ISO date format YYYY-MM-DD");
      add("employeeType", "No", "Permanent / Contract / Intern / Consultant");
      add("employmentStatus", "No", "Active / Probation / Resigned / Terminated");
      add("jobLocation", "No", "Office location or city");
      add("hrmsAccessRole", "No", "EMPLOYEE (default), MANAGER, or HR");
      add("dateOfConfirmation", "No", "ISO date YYYY-MM-DD — confirmation after probation");
      add("probationPeriod", "No", "Probation duration (e.g. '3 months', '6 months')");

      notes.push(["", "", ""]);
      sep("Reporting");
      add("managerEmail", "No", "Email of reporting manager. Resolved to managerId after import. If manager not found, row still succeeds and a warning is logged.");
      add("reportingL1", "No", "L1 manager name (display string)");
      add("reportingL2", "No", "L2 manager name (display string)");

      notes.push(["", "", ""]);
      sep("Personal");
      add("dateOfBirth", "No", "ISO date YYYY-MM-DD");
      add("gender", "No", "Male / Female / Other");
      add("maritalStatus", "No", "Single / Married / Divorced / Widowed");
      add("nationality", "No", "Country of nationality");
      add("bloodGroup", "No", "A+, A-, B+, B-, O+, O-, AB+, AB-");
      add("disabilityStatus", "No", "Disability status if applicable");

      notes.push(["", "", ""]);
      sep("Identity documents");
      add("pan", "No", "10 chars uppercase alphanumeric (Indian PAN)");
      add("aadhaar", "No", "12 digits, no spaces (Indian Aadhaar)");
      add("voterId", "No", "Voter ID number");
      add("passportNumber", "No", "Passport number");

      notes.push(["", "", ""]);
      sep("Bank");
      add("bankName", "No", "Bank name");
      add("bankAccountNumber", "No", "Account number");
      add("bankIfsc", "No", "11-char IFSC code (e.g. HDFC0001234)");
      add("bankBranch", "No", "Branch name (kept on profile snapshot)");

      notes.push(["", "", ""]);
      sep("Address");
      add("currentAddress", "No", "Current residential address (full)");
      add("permanentAddress", "No", "Permanent address (full)");

      notes.push(["", "", ""]);
      sep("Emergency contact");
      add("emergencyContactName", "No", "Emergency contact full name");
      add("emergencyContactNumber", "No", "Emergency contact phone number");
      add("emergencyContactRelation", "No", "Relation (e.g. Spouse, Parent, Sibling)");

      notes.push(["", "", ""]);
      sep("Education");
      add("highestDegree", "No", "Highest degree completed (e.g. B.Tech, M.Sc, MBA)");
      add("institution", "No", "Name of college/university");

      notes.push(["", "", ""]);
      sep("Statutory");
      add("pfNumber", "No", "Provident Fund number");
      add("uanNumber", "No", "Universal Account Number");
      add("esiNumber", "No", "ESI number");

      const notesWs = XLSX.utils.aoa_to_sheet(notes);
      notesWs["!cols"] = [{ wch: 26 }, { wch: 12 }, { wch: 80 }];
      XLSX.utils.book_append_sheet(wb, notesWs, "Notes");

      const buf: Buffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader("Content-Disposition", 'attachment; filename="employees-template.xlsx"');
      return res.send(buf);
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/employees/bulk
 * Bulk-create HRMS employees from a CSV or Excel (.xlsx/.xls) upload
 * (multipart/form-data, field `file`).
 *
 * Columns: see BULK_COLUMNS above (45 columns).
 *   Required: email, firstName
 *   All others optional. Header aliases (snake_case / TitleCase / common
 *   variants) are accepted via getCol().
 *
 * Per-row behavior:
 *   - Idempotent on (email, workspaceId) — re-uploading the same file updates
 *     existing rows instead of creating duplicates.
 *   - Each row creates/updates a User, an Employee doc, and a UserPermission
 *     (L1/Employee template) — same triple as the single-create endpoint.
 *   - Each row is wrapped in try/catch; one bad row does not abort the batch.
 *
 * Manager resolution: managerEmail is resolved to managerId in a second pass
 * (after every row is upserted) so a manager listed later in the same file
 * can still be referenced. Unresolved managerEmails surface as warnings (not
 * errors); the row itself still imports.
 *
 * Limits: 5MB upload, 500 rows.
 * Tenant isolation: workspaceId is taken from req.workspaceObjectId, never
 * from the request body.
 */
router.post(
  "/bulk",
  requireAuth,
  requireWorkspace,
  bulkUpload.single("file"),
  async (req: any, res, next) => {
    try {
      if (!isAdminish(req.user)) {
        return res.status(403).json({ error: "Only admins can bulk-import employees" });
      }
      if (!req.file?.buffer) {
        return res.status(400).json({ error: "CSV or Excel file required (field name: 'file')" });
      }
      if (!req.workspaceObjectId) {
        return res.status(400).json({ error: "Workspace context required" });
      }

      const filename = String(req.file.originalname || "").toLowerCase();
      const mime = String(req.file.mimetype || "").toLowerCase();
      const isExcel =
        filename.endsWith(".xlsx") ||
        filename.endsWith(".xls") ||
        mime.includes("spreadsheet") ||
        mime.includes("excel");

      let rows: Record<string, string>[];

      if (isExcel) {
        // raw:true keeps numbers as numbers (so 12-digit Aadhaar / 14-digit
        // bank accounts don't get clobbered into "5.01001E+13" scientific
        // notation by SheetJS' string formatter). cellDates:true returns
        // date cells as Date instances which we then ISO-format below.
        const wb = XLSX.read(req.file.buffer, { type: "buffer", cellDates: true });
        const sheetName = wb.SheetNames[0];
        const sheet = sheetName ? wb.Sheets[sheetName] : undefined;
        if (!sheet) {
          return res.status(400).json({ error: "Excel file has no sheets" });
        }
        const json = XLSX.utils.sheet_to_json<Record<string, any>>(sheet, {
          raw: true,
          defval: "",
        });
        rows = json.map((row) => {
          const out: Record<string, string> = {};
          for (const [key, val] of Object.entries(row)) {
            let str: string;
            if (val instanceof Date) {
              const yyyy = val.getFullYear();
              const mm = String(val.getMonth() + 1).padStart(2, "0");
              const dd = String(val.getDate()).padStart(2, "0");
              str = `${yyyy}-${mm}-${dd}`;
            } else if (val === null || val === undefined) {
              str = "";
            } else {
              str = String(val);
            }
            out[String(key).trim()] = str.trim();
          }
          return out;
        });
      } else {
        const csvText = req.file.buffer.toString("utf-8");
        rows = parseCsv(csvText).rows;
      }

      if (rows.length === 0) {
        return res.status(400).json({ error: isExcel ? "Excel file is empty" : "CSV is empty" });
      }
      if (rows.length > 500) {
        return res.status(400).json({ error: "Max 500 rows per upload" });
      }

      const workspaceId = req.workspaceObjectId;
      const workspaceIdStr = String(workspaceId);
      const grantedBy = req.user?.email || String(req.user?._id || "system");

      const results = {
        imported: 0,
        updated: 0,
        skipped: 0,
        errors: [] as Array<{ row: number; email: string; reason: string }>,
        warnings: [] as Array<{ row: number; email: string; reason: string }>,
      };

      // One random, never-shown password per import (hashed once). New
      // accounts can't sign in with it; they set their own via Forgot
      // password or an admin grant-access link. No shared default password.
      const tempPasswordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);

      const VALID_ROLES = new Set(["EMPLOYEE", "MANAGER", "HR"]);
      const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      // ── Pre-flight: collect every email referenced (subjects + managers) and
      // build an emailToUserId map for the workspace. The map gets updated
      // after each Pass-1 upsert so a manager created earlier in the same
      // file is still resolvable in Pass 2.
      const lookupEmails = new Set<string>();
      for (const row of rows) {
        const e = getCol(row, "email").toLowerCase();
        const me = getCol(row, "managerEmail").toLowerCase();
        if (e) lookupEmails.add(e);
        if (me) lookupEmails.add(me);
      }
      const emailToUserId = new Map<string, string>();
      if (lookupEmails.size > 0) {
        const existing = await User.find({
          workspaceId,
          email: { $in: [...lookupEmails] },
        }).select("_id email").lean();
        for (const u of existing as any[]) {
          if (u?.email) emailToUserId.set(String(u.email).toLowerCase(), String(u._id));
        }
      }

      // ── Pass 1: upsert User + Employee + UserPermission for each row.
      // managerId is intentionally deferred to Pass 2 so forward references
      // (manager listed below subject) still resolve.
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const rowNum = i + 2; // header is row 1

        const email = getCol(row, "email").toLowerCase();

        try {
          if (!email) {
            results.errors.push({ row: rowNum, email: "", reason: "Missing email" });
            results.skipped++;
            continue;
          }
          if (!EMAIL_RE.test(email)) {
            results.errors.push({ row: rowNum, email, reason: "Invalid email format" });
            results.skipped++;
            continue;
          }

          const firstName = getCol(row, "firstName");
          if (!firstName) {
            results.errors.push({ row: rowNum, email, reason: "Missing firstName" });
            results.skipped++;
            continue;
          }
          const lastName = getCol(row, "lastName");

          // Build a payload of only User-schema fields with non-empty values.
          const userExtras: Record<string, string> = {};
          for (const f of USER_BULK_WRITE_FIELDS) {
            const v = getCol(row, f);
            if (v) userExtras[f] = v;
          }
          const fullName =
            getCol(row, "name") ||
            [firstName, lastName].filter(Boolean).join(" ");
          userExtras.firstName = firstName;
          if (lastName) userExtras.lastName = lastName;
          userExtras.name = fullName;

          // Mirror reportingL1 → managerName (existing single-create convention)
          const reportingL1 = getCol(row, "reportingL1");
          if (reportingL1) (userExtras as any).managerName = reportingL1;

          const rawRole = getCol(row, "hrmsAccessRole").toUpperCase() || "EMPLOYEE";
          const finalRole = VALID_ROLES.has(rawRole) ? rawRole : "EMPLOYEE";

          const phone = userExtras.phone || "";
          const department = userExtras.department || "";
          const designation = userExtras.designation || "";
          const dateOfJoining = userExtras.dateOfJoining || "";
          const employeeCode = userExtras.employeeCode || "";

          // ── Upsert User (scoped by email + workspaceId for tenant isolation) ──
          let user: any = await User.findOne({ email, workspaceId }).exec();
          const isNew = !user;

          if (!user) {
            user = await User.create({
              email,
              officialEmail: email,
              workspaceId,
              passwordHash: tempPasswordHash,
              tempPassword: true,
              status: "ACTIVE",
              roles: finalRole === "EMPLOYEE" ? ["EMPLOYEE"] : ["EMPLOYEE", finalRole],
              role: finalRole,
              hrmsAccessRole: finalRole,
              hrmsAccessLevel: finalRole,
              activatedByAdmin: true,
              ...userExtras,
            });
          } else {
            // Non-destructive update: only overwrite fields the row supplied.
            Object.assign(user, userExtras);
            // hrmsAccessRole on existing rows is only changed when the import
            // explicitly provided one (not when defaulted).
            if (getCol(row, "hrmsAccessRole")) {
              user.hrmsAccessRole = finalRole;
              user.hrmsAccessLevel = finalRole;
              user.roles =
                finalRole === "EMPLOYEE" ? ["EMPLOYEE"] : ["EMPLOYEE", finalRole];
              user.markModified("roles");
            }
            await user.save();
          }
          await syncMembershipFromUser(user._id, { source: "employees:bulk" });

          // Track this email's user id for Pass 2 manager resolution.
          emailToUserId.set(email, String(user._id));

          // ── Upsert Employee doc (lean schema — minimal subset only) ──
          // The Employee model is intentionally lean (see models/Employee.ts).
          // Identity / bank / address / education / statutory / personal fields
          // live on User and are merged into the read response by the list
          // endpoint via userMap. Expanding Employee to mirror those fields is
          // tracked separately as a schema-expansion ticket; for now User is
          // canonical and Mongoose strict mode would silently drop any fields
          // we tried to write here that don't exist on the schema.
          await Employee.updateOne(
            { email, workspaceId },
            {
              $set: {
                email,
                workspaceId,
                ownerId: user._id,
                name: fullName,
                fullName,
                firstName,
                lastName,
                phone: phone || undefined,
                department: department || undefined,
                designation: designation || undefined,
                joiningDate: dateOfJoining || undefined,
                employeeCode: employeeCode || undefined,
                // Mirror the canonical User.status (utils/userActiveStatus) —
                // a hard-coded ACTIVE here would silently reactivate the
                // Employee row of a deactivated person on every re-import.
                status: normalizeUserStatus(user.status),
                isActive: normalizeUserStatus(user.status) === USER_STATUS_ACTIVE,
              },
            },
            { upsert: true }
          );

          // Terminal Employment Status on the sheet → deactivate through the
          // one write path (value-based; no-op if already inactive). Runs
          // after the Employee upsert so the mirror it stamps is the final one.
          await applyEmploymentStatusCoupling({
            userId: user._id,
            workspaceId,
            employmentStatus: user.employmentStatus,
            currentStatus: user.status,
            audit: { trigger: "bulk_import", ...actorOf(req) },
          });

          // ── Auto-create UserPermission (L1/Employee template) if missing ──
          const existingPerm = await UserPermission.findOne({
            userId: String(user._id),
          }).lean();
          if (!existingPerm) {
            await UserPermission.create({
              userId: String(user._id),
              email,
              workspaceId: workspaceIdStr,
              universe: "STAFF",
              level: { code: "L1", name: "Employee", designation: designation || "" },
              modules: { ...LEVEL_TEMPLATES["L1"] },
              tier: 1,
              roleType: "EMPLOYEE",
              source: "system",
              status: "active",
              grantedBy,
              grantedAt: new Date(),
            });
          }

          if (isNew) results.imported++;
          else results.updated++;
        } catch (err: any) {
          console.error("[employees:bulk]", rowNum, email, err?.message);
          results.errors.push({
            row: rowNum,
            email,
            reason: err?.message || "Unknown error",
          });
          results.skipped++;
        }
      }

      // ── Pass 2: resolve managerEmail → managerId (User.managerId always;
      // Employee.managerId only when the manager has an Employee record, since
      // that field refs the Employee collection).
      const managerEmployeeIds = new Map<string, string>();
      const resolvableManagerEmails = new Set<string>();
      for (const row of rows) {
        const me = getCol(row, "managerEmail").toLowerCase();
        if (me && emailToUserId.has(me)) resolvableManagerEmails.add(me);
      }
      if (resolvableManagerEmails.size > 0) {
        const empDocs = await Employee.find({
          workspaceId,
          email: { $in: [...resolvableManagerEmails] },
        }).select("_id email").lean();
        for (const e of empDocs as any[]) {
          if (e?.email) managerEmployeeIds.set(String(e.email).toLowerCase(), String(e._id));
        }
      }

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const rowNum = i + 2;
        const email = getCol(row, "email").toLowerCase();
        const managerEmail = getCol(row, "managerEmail").toLowerCase();
        if (!email || !managerEmail) continue;
        // Self-manager guard
        if (managerEmail === email) {
          results.warnings.push({
            row: rowNum,
            email,
            reason: `managerEmail "${managerEmail}" equals subject email — managerId not set`,
          });
          continue;
        }
        const managerUserId = emailToUserId.get(managerEmail);
        if (!managerUserId) {
          results.warnings.push({
            row: rowNum,
            email,
            reason: `managerEmail "${managerEmail}" not found in workspace or batch — managerId not set`,
          });
          continue;
        }
        try {
          await User.updateOne(
            { email, workspaceId },
            { $set: { managerId: managerUserId } }
          );
          const managerEmployeeId = managerEmployeeIds.get(managerEmail);
          if (managerEmployeeId) {
            await Employee.updateOne(
              { email, workspaceId },
              { $set: { managerId: managerEmployeeId } }
            );
          }
        } catch (err: any) {
          console.error("[employees:bulk:pass2]", rowNum, email, err?.message);
          results.warnings.push({
            row: rowNum,
            email,
            reason: `managerId update failed: ${err?.message || "unknown error"}`,
          });
        }
      }

      return res.json({ ok: true, ...results, total: rows.length });
    } catch (err) {
      next(err);
    }
  }
);

/**
 * POST /api/employees
 * Create a new HRMS employee record.
 * - Requires Admin / SuperAdmin.
 * - officialEmail/email is mandatory.
 * - If a user already exists with same email, we update that record instead.
 */
router.post("/", requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isAdminish(req.user)) {
      return res.status(403).json({ error: "Only admins can create employees" });
    }

    const body = req.body || {};
    const officialEmail: string = String(
      body.officialEmail || body.email || body.personalEmail || ""
    )
      .trim()
      .toLowerCase();

    if (!officialEmail) {
      return res
        .status(400)
        .json({ error: "Official email is required for employee" });
    }

    // A terminal Employment Status means the person has LEFT — creating an
    // active employee with it is a data-entry error, not a state to support
    // (decision Q3, 2026-09-16). Historical leavers come in via bulk-import.
    if (isTerminalEmploymentStatus(body.employmentStatus)) {
      return res.status(400).json({
        error: `Employment Status "${String(body.employmentStatus).trim()}" marks a departed employee — it cannot be used when creating one. Create the employee as Active, or deactivate them from their profile.`,
        code: "TERMINAL_EMPLOYMENT_STATUS_ON_CREATE",
      });
    }

    // Every role-like field, raw: the helper flattens arrays and catches every
    // spelling of SUPERADMIN (only a Super Admin may assign it).
    const roleRefusal = roleAssignmentRefusal(req, [body.roles, body.role, body.hrmsAccessRole, body.hrmsAccessLevel]);
    if (roleRefusal) return res.status(403).json({ error: roleRefusal });

    // Try to find existing user by company email — scoped to workspace to prevent cross-tenant contamination
    let user: AnyUser | null = await User.findOne({ email: officialEmail, workspaceId: req.workspaceObjectId }).exec();

    const fullName: string =
      body.name ||
      [body.firstName, body.middleName, body.lastName].filter(Boolean).join(" ");

    let employeeCode: string =
      body.employeeCode ||
      (user as any)?.employeeCode ||
      (await generateNextEmployeeCode());

    const hrmsAccessRole: string =
      body.hrmsAccessRole || (user as any)?.hrmsAccessRole || "EMPLOYEE";

    // Build common fields – whitelist allowed fields
    const ALLOWED_EMPLOYEE_FIELDS = [
      "firstName", "middleName", "lastName", "name",
      "phone", "personalContact", "personalEmail", "personalEmailId",
      "department", "designation", "dateOfJoining", "dateOfBirth",
      "employmentType", "employeeType", "employmentStatus",
      "reportingManager", "reportingL1", "managerName",
      "jobLocation", "gender", "maritalStatus",
      "currentAddress", "permanentAddress",
      "pan", "aadhaar", "voterId", "passportNumber",
      "bankAccountNumber", "bankName", "ifsc", "bankBranch",
      "highestDegree", "institution",
      "emergencyContactName", "emergencyContactNumber", "emergencyContactRelation",
      "sendInvite",
    ] as const;
    const commonFields: any = {};
    for (const field of ALLOWED_EMPLOYEE_FIELDS) {
      if (body[field] !== undefined) commonFields[field] = body[field];
    }
    // Always set these derived fields
    commonFields.name = fullName || undefined;
    commonFields.firstName = body.firstName || undefined;
    commonFields.middleName = body.middleName || undefined;
    commonFields.lastName = body.lastName || undefined;
    commonFields.employeeCode = employeeCode;
    commonFields.department = body.department || undefined;
    commonFields.designation = body.designation || undefined;
    commonFields.managerName = body.reportingL1 || body.managerName || undefined;
    commonFields.jobLocation = body.jobLocation || undefined;
    commonFields.employmentStatus = body.employmentStatus || undefined;
    commonFields.employeeType = body.employeeType || undefined;
    commonFields.hrmsAccessRole = hrmsAccessRole;
    commonFields.officialEmail = officialEmail;
    commonFields.email = officialEmail;
    commonFields.personalEmail = body.personalEmail || body.personalEmailId || undefined;
    commonFields.workspaceId = req.workspaceObjectId;

    if (user) {
      // UPDATE existing user
      Object.assign(user, commonFields);
      const saved = await user.save();

      // Create UserPermission if this user doesn't have one yet
      try {
        const existingPerm = await UserPermission.findOne({ userId: String(user._id) }).lean();
        if (!existingPerm) {
          await UserPermission.create({
            userId: String(user._id),
            email: officialEmail,
            workspaceId: String(req.workspaceObjectId),
            universe: "STAFF",
            level: { code: "L1", name: "Employee", designation: "" },
            modules: { ...LEVEL_TEMPLATES["L1"] },
            tier: 1,
            roleType: "EMPLOYEE",
            source: "system",
            status: "active",
            grantedBy: req.user?.email || String(req.user?._id || "system"),
            grantedAt: new Date(),
          });
        }
      } catch (permErr: any) {
        console.error("[POST /employees] UserPermission create for existing user failed:", permErr?.message);
      }

      return res.json(sanitise(saved));
    }

    // CREATE new user – we must provide a passwordHash. Random and never
    // shown; the employee sets their own via the emailed 72h link below.
    const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString("hex"), 10);

    const payload: any = {
      ...commonFields,
      roles:
        Array.isArray(body.roles) && body.roles.length
          ? body.roles
          : ["EMPLOYEE"],
      role: body.role || "EMPLOYEE",
      passwordHash,
      status: "ACTIVE",
    };

    const created = await User.create(payload);
    await syncMembershipFromUser(created._id, { source: "employees:create", invitedBy: req.user?.sub });

    // ── Auto-create UserPermission with L1 (Employee) defaults ──
    try {
      const existingPerm = await UserPermission.findOne({ userId: String(created._id) }).lean();
      if (!existingPerm) {
        await UserPermission.create({
          userId: String(created._id),
          email: officialEmail,
          workspaceId: String(req.workspaceObjectId),
          universe: "STAFF",
          level: { code: "L1", name: "Employee", designation: "" },
          modules: { ...LEVEL_TEMPLATES["L1"] },
          tier: 1,
          roleType: "EMPLOYEE",
          source: "system",
          status: "active",
          grantedBy: req.user?.email || String(req.user?._id || "system"),
          grantedAt: new Date(),
        });
      }
    } catch (permErr: any) {
      console.error("[POST /employees] UserPermission auto-create failed:", permErr?.message);
    }

    // ── Send welcome email with a set-password link ──
    try {
      const loginUrl = String(process.env.FRONTEND_ORIGIN || "http://localhost:5173").replace(/\/+$/, "");
      await sendCredentialsEmail({
        to: officialEmail,
        name: fullName || officialEmail,
        officialEmail,
        setPasswordUrl: await issueSetPasswordLink(created._id, ONBOARDING_LINK_TTL_MS),
        loginUrl,
        employeeCode: (created as any).employeeCode || employeeCode || "",
        workspaceId: req.workspaceObjectId,
      });
    } catch (emailErr: any) {
      console.error("[POST /employees] welcome email failed:", emailErr?.message);
    }

    // ── Optional: send workspace invite ──
    let inviteSent = false;
    if (body.sendInvite && officialEmail && req.workspaceObjectId) {
      try {
        // Check for existing pending invite
        const existingInvite = await WorkspaceInvite.findOne({
          workspaceId: req.workspaceObjectId,
          email: officialEmail,
          status: "pending",
          expiresAt: { $gt: new Date() },
        });

        if (!existingInvite) {
          const token = crypto.randomBytes(32).toString("hex");
          const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

          await WorkspaceInvite.create({
            workspaceId: req.workspaceObjectId,
            email: officialEmail,
            name: fullName || undefined,
            role: hrmsAccessRole,
            department: body.department || undefined,
            designation: body.designation || undefined,
            invitedBy: req.user._id ?? req.user.id ?? req.user.sub,
            token,
            expiresAt,
            status: "pending",
          });

          const workspace = await CustomerWorkspace.findById(req.workspaceObjectId).select("companyName").lean();
          const inviteUrl = `https://plumbox.plumtrips.com/join?token=${token}`;
          await sendEmployeeInvite(officialEmail, {
            companyName: (workspace as any)?.companyName || "your company",
            inviterName: (await actorName(req.user)) || req.user.email || "HR",
            inviteUrl,
            expiresAt,
          });
          inviteSent = true;
        }
      } catch (inviteErr: any) {
        console.error("[POST /employees] invite send failed:", inviteErr?.message);
      }
    }

    return res.status(201).json({ ...sanitise(created), inviteSent, inviteEmail: officialEmail });
  } catch (err) {
    next(err);
  }
});

/**
 * POST /api/employees/:id/avatar/confirm
 * Saves an uploaded S3 avatar key to a specific employee's User record.
 * Requires Admin / HR. Called after frontend PUT-to-S3 presign flow.
 * Body: { key: "avatars/..." }
 * Returns: { avatarKey, avatarUrl }
 */
router.post("/:id/avatar/confirm", validateObjectId("id"), requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isAdminish(req.user)) {
      return res.status(403).json({ error: "Only admins or HR can update employee avatars" });
    }

    const { id } = req.params;
    const { key } = req.body || {};
    if (!key || typeof key !== "string" || !key.startsWith("avatars/")) {
      return res.status(400).json({ error: "key is required and must begin with avatars/" });
    }

    // Resolve employee → user
    const empQuery: any = { _id: id };
    if (!isSuperAdmin(req) && req.workspaceObjectId) empQuery.workspaceId = req.workspaceObjectId;
    const employeeDoc = await Employee.findOne(empQuery).exec();
    const userId = employeeDoc?.ownerId ?? id;
    const existing: AnyUser | null = isSuperAdmin(req)
      ? await User.findById(userId)
      : await scopedFindById(User, userId, req.workspaceObjectId);
    if (!existing) {
      return res.status(404).json({ error: "Employee not found" });
    }

    // Verify object exists in S3 before committing
    try {
      await s3.send(new HeadObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
    } catch {
      return res.status(404).json({ error: "Avatar object not found on S3" });
    }

    await User.findByIdAndUpdate(userId, {
      $set: { avatarKey: key, avatarUpdatedAt: new Date(), avatarUrl: "" },
    });

    const cmd = new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key });
    const avatarUrl = await getSignedUrl(s3, cmd, { expiresIn: env.PRESIGN_TTL || 3600 });

    res.json({ avatarKey: key, avatarUrl });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /api/employees/:id
 * Update an existing employee record.
 * - Requires Admin / HR.
 * - Does not allow direct passwordHash changes here.
 */
/**
 * GET /api/employees/:id/pending-work
 *
 * The pre-deactivation guard's single data source (read-only). Everything
 * still open on this person, in three sections — awaitingAction (will
 * stall), owned (will be orphaned), standing (roles to reassign) — plus
 * `flags` for anything the User ↔ Employee join could not resolve. Admin
 * only; `:id` resolves exactly like PATCH /:id/status and refuses
 * cross-tenant with 404.
 */
router.get("/:id/pending-work", validateObjectId("id"), requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isAdminish(req.user)) {
      return res.status(403).json({ error: "Only admins can view pending work" });
    }
    const { employeeDoc, targetUser } = await resolveStatusTarget(req, req.params.id);
    if (!targetUser) {
      return res.status(404).json({ error: "Employee not found" });
    }
    const report = await collectPendingWork({
      userId: targetUser._id,
      workspaceId: targetUser.workspaceId ?? (isSuperAdmin(req) ? null : req.workspaceObjectId),
    });
    return res.json({
      ...report,
      employeeId: employeeDoc ? String(employeeDoc._id) : null,
      email: targetUser.email,
      currentStatus: normalizeUserStatus(targetUser.status),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/employees/:id/status   { status: "ACTIVE" | "INACTIVE", acknowledgedPendingWork?: boolean }
 *
 * THE admin (de)activation action. `:id` is an Employee id (what /profile/team
 * holds) or, as a fallback, a User id. Writes the canonical User.status and
 * mirrors it onto the Employee row through setUserActiveStatus — the only
 * place that write happens. Login, /auth/refresh, Team Presence, CRM reps,
 * attendance, payroll and every "active employee" list read that flag.
 *
 * Tenant-scoped: a tenant admin can only flip users in their own workspace.
 * Nothing historical is touched — bookings, attendance, invoices and audit
 * rows still resolve the person by id.
 */
router.patch("/:id/status", validateObjectId("id"), requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isAdminish(req.user)) {
      return res.status(403).json({ error: "Only admins can change employee status" });
    }

    const raw = String(req.body?.status ?? "").trim().toUpperCase();
    if (raw !== "ACTIVE" && raw !== USER_STATUS_INACTIVE) {
      return res.status(400).json({ error: "status must be ACTIVE or INACTIVE" });
    }
    const status = normalizeUserStatus(raw);

    const { id } = req.params;
    const { employeeDoc, targetUser } = await resolveStatusTarget(req, id);
    if (!targetUser) {
      return res.status(404).json({ error: "Employee not found" });
    }

    const selfId = String(req.user?._id || req.user?.id || req.user?.sub || "");
    if (status === USER_STATUS_INACTIVE && String(targetUser._id) === selfId) {
      return res.status(400).json({ error: "You cannot deactivate your own account." });
    }

    // Scope the mirror write to the SUBJECT's workspace, never the caller's
    // (a SUPERADMIN may be acting on another tenant).
    const subjectWs = targetUser.workspaceId ?? (isSuperAdmin(req) ? null : req.workspaceObjectId);

    // Deactivation is ADVISORY on pending work: the guard is the UI modal fed
    // by GET /:id/pending-work; here we only record what was open at the
    // moment the admin proceeded, so the audit row answers "what stalled?".
    let pendingWorkSnapshot = null;
    if (status === USER_STATUS_INACTIVE && isUserActive(targetUser)) {
      pendingWorkSnapshot = summarizePendingWork(
        await collectPendingWork({ userId: targetUser._id, workspaceId: subjectWs }),
      );
    }

    const result = await setUserActiveStatus({
      userId: targetUser._id,
      workspaceId: subjectWs,
      status,
      audit: {
        trigger: "explicit",
        ...actorOf(req),
        acknowledgedPendingWork: req.body?.acknowledgedPendingWork === true,
        pendingWorkSnapshot,
      },
    });

    return res.json({
      ok: true,
      userId: result.userId,
      employeeId: employeeDoc ? String(employeeDoc._id) : null,
      status: result.status,
      changed: result.changed,
      employeeMirrorsUpdated: result.employeeMirrorsUpdated,
      pendingWorkTotals: pendingWorkSnapshot?.totals ?? null,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PUT /employees/:id — the ONLY User paths a profile save may write through
 * the generic copy (privilege audit F2, 2026-11-30). This replaced a blacklist
 * that left the reset-token hash, demo-impersonation rights, login closure,
 * WhatsApp identity, SBT / billing flags etc. writable by any admin.
 *
 * Built from what /profile/team (TeamProfiles.tsx) edits and round-trips,
 * plus the HR-data block of models/User.ts. Anything else in the body is
 * ignored (debug-logged by name only). Handled explicitly in the route, not
 * here: email / officialEmail / personalEmail, employeeCode (unique per
 * workspace), managerId / managerL2Id / managerL3Id (validated), and
 * hrmsAccessRole (F1-checked, synced into roles).
 */
const PUT_EMPLOYEE_USER_FIELDS: readonly string[] = [
  // Name & job
  "name", "firstName", "middleName", "lastName",
  "department", "designation", "employeeType", "employmentStatus", "jobLocation",
  "reportingL1", "reportingL2", "reportingL3", "managerName",
  // Contact & personal
  "phone", "personalContact", "photoUrl",
  "dateOfBirth", "gender", "maritalStatus", "nationality", "bloodGroup",
  "permanentAddress", "currentAddress", "address",
  "emergencyContactName", "emergencyContactNumber", "emergencyContactRelation",
  // Identity documents
  "pan", "aadhaar", "passportNumber", "passportExpiry", "voterId", "disabilityStatus",
  // Employment dates & terms
  "dateOfJoining", "dateOfConfirmation", "shiftDetails", "probationPeriod",
  "contractStartDate", "contractEndDate", "exitDate", "exitReason", "supervisorDetails",
  // Compensation, bank & payroll
  "salaryStructure", "payGrade", "ctc",
  "bankName", "bankAccountNumber", "bankIfsc", "bankBranch",
  "taxPan", "tanOrTdsDetails", "pfNumber", "esiNumber", "professionalTaxNumber", "uanNumber",
  "salaryPaymentMode", "salaryComponents", "payrollCycle", "bonusDetails", "overtimeDetails",
  "leaveEncashmentPolicy", "deductions", "investmentDeclarationsLegacy",
  "taxRegimePreference", "taxFormRecords",
  // Attendance & leave notes
  "attendanceNotes", "leaveEntitlements", "leaveHistoryNotes", "wfhRecords",
  "shiftPatterns", "timesheetDetails", "holidayCalendarReference",
  // Education, skills & HR records
  "educationalQualifications", "highestDegree", "institution", "professionalCertifications",
  "trainingHistory", "skills", "performanceAppraisals", "promotionsTransfers",
  "disciplinaryRecords", "rewardsRecognition", "employmentContracts", "ndaOrNonCompete",
  "backgroundVerification", "medicalHealthRecords", "workPermits", "legalNotices",
  "companyAssets", "assetReturnRecords", "employeeNotes", "portalAccessDetails",
  "bankLoanDetails", "travelExpenseRecords", "exitInterviewDetails", "documentRepository",
  // Role-like, checked by roleAssignmentRefusal above the copy
  "hrmsAccessLevel",
];

/** Super Admin only: moving a person between companies or changing their
 *  persona (decision 2026-11-30, after audit F2). Ignored — like any other
 *  non-whitelisted field — for everyone else, HOUSE ADMIN / HR included. */
const PUT_EMPLOYEE_PLATFORM_FIELDS: readonly string[] = [
  "workspaceId", "customerId", "businessId", "vendorId", "accountType", "userType",
];

/** Body keys the route reads itself (explicit handling / Employee doc /
 *  request flags) — not "ignored", so not logged as such. */
const PUT_EMPLOYEE_HANDLED_KEYS = new Set([
  "email", "officialEmail", "personalEmail", "employeeCode",
  "managerId", "managerL2Id", "managerL3Id", "managerL1",
  "hrmsAccessRole", "relationshipManager", "acknowledgedPendingWork",
]);

router.put("/:id", validateObjectId("id"), requireAuth, requireWorkspace, async (req: any, res, next) => {
  try {
    if (!isAdminish(req.user)) {
      return res.status(403).json({ error: "Only admins can edit employees" });
    }

    const { id } = req.params;
    const body = { ...(req.body || {}) };

    // The role-like fields this route can write: hrmsAccessRole (synced into
    // roles below) and hrmsAccessLevel (whitelisted copy). roles / role are
    // stripped before any write, so they are not checked — the profile form
    // round-trips the GET row's roles, which would refuse an ordinary save of
    // a Super Admin's profile. Applies to every caller: only a Super Admin may
    // assign SUPERADMIN, HOUSE staff included.
    const refusal = roleAssignmentRefusal(req, [body.hrmsAccessRole, body.hrmsAccessLevel]);
    if (refusal) return res.status(403).json({ error: refusal });

    // First try to find by Employee doc to get ownerId
    const empQuery: any = { _id: id };
    if (!isSuperAdmin(req) && req.workspaceObjectId) empQuery.workspaceId = req.workspaceObjectId;
    let employeeDoc = await Employee.findOne(empQuery).exec();

    // Fallback for docs with missing workspaceId (SuperAdmin only)
    if (!employeeDoc && isSuperAdmin(req)) {
      employeeDoc = await Employee.findOne({ _id: id }).exec();
    }

    const userId = employeeDoc?.ownerId ?? id;
    const existing: AnyUser | null = isSuperAdmin(req)
      ? await User.findById(userId)
      : await scopedFindById(User, userId, req.workspaceObjectId);
    if (!existing) {
      return res.status(404).json({ error: "Employee not found" });
    }

    const officialEmail: string = String(
      body.officialEmail || body.email || existing.email || ""
    )
      .trim()
      .toLowerCase();

    if (!officialEmail) {
      return res
        .status(400)
        .json({ error: "Official email is required for employee" });
    }

    existing.email = officialEmail;
    (existing as any).officialEmail = officialEmail;

    if (body.personalEmail) {
      (existing as any).personalEmail = body.personalEmail;
    }

    if (body.employeeCode) {
      // Unique within the person's workspace (audit F2). Only checked when it
      // CHANGES, so a legacy duplicate never blocks an unrelated profile save.
      const code = String(body.employeeCode).trim();
      if (code && code !== String(existing.employeeCode ?? "").trim()) {
        const clash = await User.exists({
          _id: { $ne: existing._id },
          workspaceId: (existing as any).workspaceId ?? req.workspaceObjectId,
          employeeCode: code,
        });
        if (clash) {
          return res.status(409).json({ error: `Employee ID ${code} is already used by another person in this company.`, code: "EMPLOYEE_CODE_TAKEN" });
        }
      }
      existing.employeeCode = code || existing.employeeCode;
    }

    /* Whitelisted copy (audit F2). Only PUT_EMPLOYEE_USER_FIELDS — plus, for
     * a Super Admin, PUT_EMPLOYEE_PLATFORM_FIELDS — reach the User doc.
     * Everything else is ignored, not refused: the /profile/team form PUTs its
     * whole state back, which after one save is the full User doc. */
    const writable = new Set<string>([
      ...PUT_EMPLOYEE_USER_FIELDS,
      ...(isSuperAdmin(req) ? PUT_EMPLOYEE_PLATFORM_FIELDS : []),
    ]);
    const safeBody: Record<string, any> = {};
    const ignored: string[] = [];
    for (const [k, v] of Object.entries(body)) {
      if (writable.has(k)) safeBody[k] = v;
      else if (!PUT_EMPLOYEE_HANDLED_KEYS.has(k)) ignored.push(k);
    }
    if (ignored.length) {
      // Names only — never values (bank, PAN, tokens …).
      logger.debug(`[PUT /employees/:id] ignored fields not editable here: ${ignored.sort().join(", ")}`);
    }

    Object.assign(existing, safeBody);

    /* ── Reporting lines ──────────────────────────────────────────────────
     * managerId / managerL2Id / managerL3Id are the join keys; reportingL1-3
     * and managerName are the denormalised display strings, refreshed here
     * from the resolved user so every existing read site keeps working.
     *
     * Only a level actually PRESENT in the body is touched, and when an id is
     * supplied it wins over any display string sent alongside it.
     * A manager must be in the SUBJECT's workspace and cannot be the subject.
     */
    const managerScopeWs = (existing as any).workspaceId || req.workspaceObjectId;
    const subjectUserId = String(existing._id);
    const subjectEmployeeId = employeeDoc ? String(employeeDoc._id) : "";

    // undefined = L1 untouched; null = cleared; else the manager's Employee id.
    let l1EmployeeId: any;

    for (const level of REPORTING_LEVELS) {
      if (!(level.idKey in body)) continue;

      const raw = (body as any)[level.idKey];

      /* Clearing is an EXPLICIT null only. The /profile/team form PUTs its whole
       * state back on every save, so an unmapped row round-trips `""` here —
       * treating that as "clear" would wipe the legacy typed name in
       * reportingL* on a save that never touched the reporting section. */
      if (raw === undefined || String(raw).trim() === "") continue;

      if (raw === null) {
        (existing as any)[level.idKey] = null;
        (existing as any)[level.nameKey] = "";
        if (level.idKey === "managerId") {
          existing.managerName = "";
          l1EmployeeId = null;
        }
        continue;
      }

      if (!mongoose.Types.ObjectId.isValid(String(raw))) {
        return res.status(400).json({ error: `Invalid ${level.idKey}` });
      }

      const resolved = await resolveManagerRefs(raw, managerScopeWs);
      if (!resolved) {
        return res.status(400).json({
          error: `${level.idKey} must be a user in this workspace.`,
        });
      }
      if (
        String(resolved.userId) === subjectUserId ||
        (subjectEmployeeId && String(resolved.employeeId || "") === subjectEmployeeId)
      ) {
        return res.status(400).json({ error: "A user can't be their own manager." });
      }

      (existing as any)[level.idKey] = resolved.userId;
      (existing as any)[level.nameKey] = resolved.displayName;
      if (level.idKey === "managerId") {
        existing.managerName = resolved.displayName;
        l1EmployeeId = resolved.employeeId;
      }
    }

    // Legacy name-only callers (bulk paths, older clients) and unmapped rows:
    // keep reportingL1 ⇄ managerName in step whenever no id actually drove L1
    // above (l1EmployeeId stays undefined in exactly that case).
    if (l1EmployeeId === undefined) {
      if (safeBody.reportingL1 !== undefined) {
        existing.managerName = safeBody.reportingL1;
      }
      if (safeBody.managerName !== undefined && !safeBody.reportingL1) {
        existing.reportingL1 = safeBody.managerName;
      }
      if (body.managerL1 !== undefined) {
        existing.reportingL1 = body.managerL1;
        existing.managerName = body.managerL1;
      }
    }

    // Sync roles AFTER Object.assign so nothing can overwrite them
    if (body.hrmsAccessRole) {
      const canonical = String(body.hrmsAccessRole).toUpperCase();
      existing.hrmsAccessRole = canonical;
      existing.roles =
        canonical === "EMPLOYEE" ? ["EMPLOYEE"] : ["EMPLOYEE", canonical];
      existing.markModified("roles");
    }

    const saved = await existing.save();
    if (body.hrmsAccessRole) await syncMembershipFromUser(existing._id, { source: "employees:update-role" });

    // Employment Status coupling (value-based): a terminal value left on an
    // ACTIVE user deactivates them through the one write path — even when
    // this save only touched an unrelated field. Snapshot what is open so
    // the audit row records it; the UI has already shown the guard.
    const coupling = await applyEmploymentStatusCoupling({
      userId: existing._id,
      workspaceId: (existing as any).workspaceId ?? req.workspaceObjectId,
      employmentStatus: (existing as any).employmentStatus,
      currentStatus: (existing as any).status,
      audit: {
        ...actorOf(req),
        acknowledgedPendingWork: req.body?.acknowledgedPendingWork === true,
        pendingWorkSnapshot: isTerminalEmploymentStatus((existing as any).employmentStatus) && isUserActive(existing as any)
          ? summarizePendingWork(await collectPendingWork({
              userId: existing._id,
              workspaceId: (existing as any).workspaceId ?? req.workspaceObjectId,
            }))
          : null,
      },
    });
    if (coupling?.changed) {
      (saved as any).status = coupling.status;
    }

    // Update Employee doc for fields that live on Employee schema
    const employeeFields: any = {};

    if (body.relationshipManager !== undefined) {
      employeeFields.relationshipManager = body.relationshipManager;
    }

    // Mirror the primary reporting line into Employee.managerId — the join key
    // the HR org chart and the attendance team view actually read. That field
    // refs Employee, so this is the manager's EMPLOYEE id (resolved above), not
    // their User id. A manager with no Employee record cannot be represented in
    // that id-space, so the link is cleared rather than left pointing at a
    // stale predecessor.
    if (l1EmployeeId !== undefined) {
      employeeFields.managerId = l1EmployeeId;
    }

    if (employeeDoc && Object.keys(employeeFields).length > 0) {
      await Employee.findByIdAndUpdate(
        employeeDoc._id,
        { $set: employeeFields },
        { new: true }
      );
    }

    res.json(sanitise(saved));
  } catch (err) {
    next(err);
  }
});

export default router;
