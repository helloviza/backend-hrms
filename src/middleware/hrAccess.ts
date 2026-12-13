// apps/backend/src/middleware/hrAccess.ts
//
// Who may read a workspace's people data (staff lists, employee records,
// leave calendar, payroll totals), and which fields.
//
// Three tiers:
//   1. Customer-role callers (a travel client's CUSTOMER / WORKSPACE_LEADER /
//      REQUESTER / APPROVER login, per isCustomerUser) are not part of the
//      workspace's workforce. Staff lists, employee records, leave and payroll
//      are closed to them (403). The one client feature that lists people —
//      chat — gets only name, email and avatar, and never inside the Plumtrips
//      HOUSE workspace, where a customer login has no business seeing staff.
//   2. Staff (EMPLOYEE / MANAGER / …) see a directory: who someone is and where
//      they sit, never pay, bank, ID numbers or personal contact details.
//   3. HR / admin — an admin-ish role (the same list that gates employee
//      writes) or a `people` WRITE grant (L5 HR, L6 Admin, L8, tenant admin) —
//      see everything, as before.
//
// Security check 2026-12-13: two customer-role gmail logins resolved into the
// house workspace and could list every staff member's employee record.
import type { Request, Response, NextFunction } from "express";
import { isSuperAdmin } from "./isSuperAdmin.js";
import { isCustomerUser } from "./requireWorkspace.js";
import { hasModulePermission } from "./requirePermission.js";
import { HOUSE_WORKSPACE_ID } from "./requirePlatformAdmin.js";

export const HR_ADMIN_ROLES = [
  "ADMIN",
  "SUPERADMIN",
  "SUPER_ADMIN",
  "HR",
  "HR_MANAGER",
  "HR_ADMIN",
  "TENANT_ADMIN",
] as const;

function roleNames(user: any): string[] {
  return [
    ...(Array.isArray(user?.roles) ? user.roles : []),
    ...(user?.role ? [user.role] : []),
    ...(user?.hrmsAccessRole ? [user.hrmsAccessRole] : []),
    ...(user?.hrmsAccessLevel ? [user.hrmsAccessLevel] : []),
  ]
    .filter(Boolean)
    .map((r) => String(r).toUpperCase());
}

/** An admin-ish role name: the gate employee writes already use. */
export function hasHrAdminRole(user: any): boolean {
  if (!user) return false;
  const set = new Set<string>(HR_ADMIN_ROLES);
  return roleNames(user).some((r) => set.has(r));
}

/** A travel client's login (not the workspace's own workforce). SUPERADMIN never is. */
export function isCustomerRoleCaller(req: any): boolean {
  if (isSuperAdmin(req)) return false;
  return isCustomerUser(req?.user);
}

/** May see pay, bank, ID numbers and personal details of other people. */
export async function canSeeSensitivePeopleData(req: Request): Promise<boolean> {
  if (isSuperAdmin(req)) return true;
  const user: any = (req as any).user;
  if (isCustomerUser(user)) return false;
  if (hasHrAdminRole(user)) return true;
  return hasModulePermission(req, "people", "WRITE");
}

export function callerInHouseWorkspace(req: any): boolean {
  return String(req?.workspaceObjectId ?? req?.workspaceId ?? "") === HOUSE_WORKSPACE_ID;
}

export const STAFF_ONLY_BODY = {
  error: "This information is only available to company staff.",
  code: "STAFF_ONLY",
} as const;

/** Route guard: 403 for customer-role callers; everyone else continues. */
export function refuseCustomerRole(req: Request, res: Response, next: NextFunction): void {
  if (isCustomerRoleCaller(req)) {
    res.status(403).json(STAFF_ONLY_BODY);
    return;
  }
  next();
}

/** Route guard: HR / admin roles only (SUPERADMIN passes). */
export function requireHrAdminRole(req: Request, res: Response, next: NextFunction): void {
  if (isSuperAdmin(req) || (!isCustomerUser((req as any).user) && hasHrAdminRole((req as any).user))) {
    next();
    return;
  }
  res.status(403).json({ error: "Not authorized" });
}

/**
 * Fields of an employee row any staff member may see about a colleague:
 * identity, placement, reporting line, presence. Everything else in the
 * /api/employees row (pay, bank, statutory and ID numbers, personal contact,
 * addresses, emergency contacts, medical, disciplinary, documents, notes…)
 * is HR / admin only.
 */
export const EMPLOYEE_DIRECTORY_FIELDS = [
  "_id",
  "ownerId",
  "userId",
  "workspaceId",
  "name",
  "fullName",
  "firstName",
  "middleName",
  "lastName",
  "email",
  "officialEmail",
  "employeeCode",
  "department",
  "designation",
  "employeeType",
  "jobLocation",
  "dateOfJoining",
  "joiningDate",
  "reportingL1",
  "reportingL2",
  "reportingL3",
  "managerName",
  "managerUserId",
  "managerL2UserId",
  "managerL3UserId",
  "status",
  "isActive",
  "avatarKey",
  "avatarUrl",
  "photoUrl",
  "roles",
  "hrmsAccessRole",
  "relationshipManager",
  "inviteStatus",
] as const;

export function pickFields<T extends Record<string, any>>(row: T, fields: readonly string[]): Partial<T> {
  const out: Record<string, any> = {};
  for (const f of fields) if (row[f] !== undefined) out[f] = row[f];
  return out as Partial<T>;
}
