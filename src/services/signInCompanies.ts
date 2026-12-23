// apps/backend/src/services/signInCompanies.ts
//
// The companies one password opens: a person's ACTIVE memberships in ACTIVE
// companies, any kind (STAFF / CUSTOMER / VENDOR). One User has one password
// for all of them, so setting it for one company sets it for every one.
//
// Used by the admin password guards (routes/password.ts admin-set,
// routes/customerUsers.ts ensureAuthUserForCustomer). A SUSPENDED or REMOVED
// membership, or one in a company that is no longer ACTIVE, opens nothing and
// is not counted. Not feature-flagged: this is a safety check, unlike the
// company switcher's list (services/workspaceSwitch.service.ts).
import mongoose from "mongoose";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import User from "../models/User.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { isHouseUser } from "../middleware/requirePlatformAdmin.js";

export type SignInCompany = { workspaceId: string; companyName: string };

export async function signInCompaniesOf(userId: unknown): Promise<SignInCompany[]> {
  if (!mongoose.isValidObjectId(String(userId ?? ""))) return [];
  const ms = (await WorkspaceMembership.find({ userId, status: "ACTIVE" }).select("workspaceId isDefault").lean()) as any[];
  if (!ms.length) return [];
  const wss = (await CustomerWorkspace.find({ _id: { $in: ms.map((m) => m.workspaceId) }, status: "ACTIVE" })
    .select("_id companyName name")
    .lean()) as any[];
  const byId = new Map(wss.map((w) => [String(w._id), w]));
  return ms
    .sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true))
    .map((m) => byId.get(String(m.workspaceId)))
    .filter(Boolean)
    .map((w: any) => ({ workspaceId: String(w._id), companyName: String(w.companyName || w.name || "Company") }));
}

/** The 409 a non-SuperAdmin admin gets for a person of several companies. */
export const MULTI_COMPANY_SELF_SERVICE_ONLY = {
  error: "This person signs in to more than one company, so their password can't be set by an admin. Ask them to use “Forgot password” on the sign-in page.",
  code: "MULTI_COMPANY_SELF_SERVICE_ONLY",
} as const;

/**
 * HOUSE SuperAdmin: the SUPERADMIN role AND a HOUSE account, read from the
 * caller's User document (the token alone is not trusted for HOUSE); the token
 * is the fallback only when the document cannot be read. The one actor that
 * may set the password of a person of several companies.
 */
export async function isHouseSuperAdmin(req: any): Promise<boolean> {
  if (!isSuperAdmin(req)) return false;
  const actorId = String(req.user?._id || req.user?.id || req.user?.sub || "");
  const actor = mongoose.isValidObjectId(actorId)
    ? await User.findById(actorId).select("workspaceId customerId businessId vendorId email").lean()
    : null;
  return isHouseUser(actor ?? req.user);
}
