// apps/backend/src/middleware/roleAssignmentRefusal.test.ts
//
// roleAssignmentRefusal is the role ceiling shared by POST /api/employees,
// PUT /api/employees/:id, /api/users/create-staff and
// /api/users/admin/grant-access. Decision 2026-11-30 (privilege audit F1):
// ONLY a Super Admin may ever assign SUPERADMIN — not HOUSE ADMIN, not HR.
// Everything else HOUSE staff could assign before stays assignable, and the
// tenant ceiling is unchanged.
import { describe, it, expect } from "vitest";
import { HOUSE_WORKSPACE_ID, isSuperAdminRoleName, roleAssignmentRefusal } from "./requirePlatformAdmin.js";

const TENANT_WS = "66aa00000000000000000099";

const superAdmin = () => ({ user: { roles: ["SUPERADMIN"], workspaceId: HOUSE_WORKSPACE_ID } });
const houseAdmin = () => ({ user: { roles: ["ADMIN"], workspaceId: HOUSE_WORKSPACE_ID }, workspaceObjectId: HOUSE_WORKSPACE_ID });
const houseHr = () => ({ user: { roles: ["HR"], workspaceId: HOUSE_WORKSPACE_ID }, workspaceObjectId: HOUSE_WORKSPACE_ID });
const tenantAdmin = () => ({ user: { roles: ["TENANT_ADMIN"], workspaceId: TENANT_WS }, workspaceObjectId: TENANT_WS });

const SA_SPELLINGS: unknown[] = [
  "SUPERADMIN",
  "SUPER_ADMIN",
  "super admin",
  "SuperAdmin",
  "super-admin",
  "superadmin",
  " Super.Admin ",
  ["SUPERADMIN"],
  ["EMPLOYEE", "SUPERADMIN"],
  ["EMPLOYEE", ["MANAGER", "super_admin"]],
  "EMPLOYEE,SUPERADMIN",
  [undefined, null, "HR", "SuperAdmin"],
];

describe("isSuperAdminRoleName", () => {
  it.each(["SUPERADMIN", "SUPER_ADMIN", "super admin", "SuperAdmin", "super-admin"])("matches %j", (r) => {
    expect(isSuperAdminRoleName(r)).toBe(true);
  });
  it.each(["ADMIN", "SUPER", "SUPERADMINX", "TENANT_ADMIN", "", null])("does not match %j", (r) => {
    expect(isSuperAdminRoleName(r)).toBe(false);
  });
});

describe("roleAssignmentRefusal — SUPERADMIN is Super Admin only", () => {
  it.each(SA_SPELLINGS)("Super Admin may assign %j", (roles) => {
    expect(roleAssignmentRefusal(superAdmin(), roles)).toBeNull();
  });

  it.each(SA_SPELLINGS)("HOUSE ADMIN is refused %j", (roles) => {
    expect(roleAssignmentRefusal(houseAdmin(), roles)).toMatch(/only a super admin/i);
  });

  it.each(SA_SPELLINGS)("HOUSE HR is refused %j", (roles) => {
    expect(roleAssignmentRefusal(houseHr(), roles)).toMatch(/only a super admin/i);
  });

  it.each(SA_SPELLINGS)("tenant admin is refused %j", (roles) => {
    expect(roleAssignmentRefusal(tenantAdmin(), roles)).not.toBeNull();
  });

  it("an isSuperAdmin flag on the token counts as Super Admin", () => {
    expect(roleAssignmentRefusal({ user: { roles: ["ADMIN"], isSuperAdmin: true } }, "SUPERADMIN")).toBeNull();
  });

  it("demo impersonation never counts as Super Admin", () => {
    const req = { user: { roles: ["SUPERADMIN"], _demoImpersonation: true, workspaceId: HOUSE_WORKSPACE_ID } };
    expect(roleAssignmentRefusal(req, "SUPERADMIN")).toMatch(/only a super admin/i);
  });

  it("an HR / ADMIN DB field on the caller does not make it a Super Admin", () => {
    const req = { user: { roles: ["HR"], hrmsAccessRole: "SUPERADMIN", hrmsAccessLevel: "SUPERADMIN", workspaceId: HOUSE_WORKSPACE_ID } };
    expect(roleAssignmentRefusal(req, "SUPERADMIN")).toMatch(/only a super admin/i);
  });
});

describe("roleAssignmentRefusal — everything else unchanged", () => {
  const HOUSE_ROLES = ["EMPLOYEE", "MANAGER", "HR", "HR_ADMIN", "ADMIN", "OPS", "STAFF", "FINANCE", "TENANT_ADMIN"];

  it.each(HOUSE_ROLES)("HOUSE ADMIN may still assign %s", (r) => {
    expect(roleAssignmentRefusal(houseAdmin(), r)).toBeNull();
  });

  it.each(HOUSE_ROLES)("HOUSE HR may still assign %s", (r) => {
    expect(roleAssignmentRefusal(houseHr(), r)).toBeNull();
  });

  it("HOUSE staff may still assign a mixed list without SUPERADMIN", () => {
    expect(roleAssignmentRefusal(houseAdmin(), ["EMPLOYEE", "ADMIN", "OPS", undefined, ""])).toBeNull();
  });

  it("empty / missing roles are not a refusal", () => {
    expect(roleAssignmentRefusal(houseHr(), undefined)).toBeNull();
    expect(roleAssignmentRefusal(houseHr(), [])).toBeNull();
    expect(roleAssignmentRefusal(tenantAdmin(), [undefined, null, ""])).toBeNull();
  });

  it.each(["EMPLOYEE", "MANAGER", "HR", "HR_MANAGER", "ADMIN", "FINANCE", "TENANT_ADMIN", "workspace-leader", "APPROVER"])(
    "tenant admin may still assign %s",
    (r) => {
      expect(roleAssignmentRefusal(tenantAdmin(), r)).toBeNull();
    },
  );

  it.each(["OPS", "STAFF", "INTERNAL", "SYSTEM"])("tenant admin is still refused %s with the old message", (r) => {
    expect(roleAssignmentRefusal(tenantAdmin(), ["EMPLOYEE", r])).toBe(`Only Plumtrips can assign the role ${r}`);
  });
});
