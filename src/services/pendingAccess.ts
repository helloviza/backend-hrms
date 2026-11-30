// apps/backend/src/services/pendingAccess.ts
//
// "Onboarded but has no working login yet": never set a password of their
// own (tempPassword stays true until /auth/reset-password or a grant) and
// never activated by an admin. ONE definition, used by
//   • GET  /api/users/admin/onboarded-without-access (the Grant Access modal list),
//   • POST /api/users/admin/grant-access Path A (the refusal), and
//   • GET  /api/superadmin/users (WorkspaceManager's `pendingAccess` flag),
// so a screen can only offer people the grant will accept — and the grant can
// never reach an active login (privilege audit F3: re-granting an active user
// reset their password, overwrote their roles and mailed the link to a
// body-supplied address = account takeover).

export const ONBOARDED_WITHOUT_ACCESS_FILTER = {
  tempPassword: true,
  activatedByAdmin: { $ne: true },
  roles: { $in: ["EMPLOYEE", "MANAGER", "HR"] },
} as const;
