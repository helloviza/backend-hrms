// apps/backend/src/utils/permissionStatus.ts
//
// Only an ACTIVE UserPermission row grants anything (privilege audit F5).
// Rows written before the status field existed have none and stay admitted —
// the same `!status || status === 'active'` rule requireAccessConsole and
// approvals' readCapability already apply. Kept out of models/UserPermission
// so the many tests that mock that model need no change.

/** Spread into a UserPermission query: { userId, ...ACTIVE_PERMISSION_FILTER }. */
export const ACTIVE_PERMISSION_FILTER = { status: { $in: [null, "", "active"] } } as const;

/** The same rule for a row already in hand. */
export function isPermissionActive(perm: { status?: unknown } | null | undefined): boolean {
  const s = String(perm?.status ?? "").trim().toLowerCase();
  return !s || s === "active";
}
