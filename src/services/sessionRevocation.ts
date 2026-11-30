// apps/backend/src/services/sessionRevocation.ts
//
// End a staff login's open sessions NOW, using the membership token version
// ("mver") the session tokens already carry (routes/auth.ts
// sessionMembershipFor):
//
//   • every access + refresh token minted for a membership carries
//     { mid, wsid, mver = WorkspaceMembership.tokenVersion at mint time };
//   • requireWorkspace (every /api request) and /auth/refresh only accept the
//     token while that membership is ACTIVE at the SAME tokenVersion;
//   • so `$inc tokenVersion` makes every outstanding token for that membership
//     stale: the next /auth/refresh is refused (401 MEMBERSHIP_REVOKED, cookie
//     cleared) and so is the next API call (the per-request check reads a
//     ≤60s cache, cleared here so it is immediate on this instance).
//
// All of the user's memberships are bumped: a revoke strips the User's global
// roles, so no company session minted with the old roles may live on.
// A fresh login mints a new token at the new version.
import mongoose from "mongoose";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import { clearMembershipCache } from "../middleware/requireWorkspace.js";

export async function endUserSessions(userId: unknown): Promise<number> {
  if (!userId || !mongoose.isValidObjectId(String(userId))) return 0;
  const uid = new mongoose.Types.ObjectId(String(userId));
  const rows = await WorkspaceMembership.find({ userId: uid }).select("_id").lean();
  if (!rows.length) return 0;
  await WorkspaceMembership.updateMany({ userId: uid }, { $inc: { tokenVersion: 1 } });
  for (const r of rows) clearMembershipCache(String((r as any)._id));
  return rows.length;
}
