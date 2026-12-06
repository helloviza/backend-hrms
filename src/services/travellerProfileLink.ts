// apps/backend/src/services/travellerProfileLink.ts
//
// A login created LATER for someone who is already a traveller (audit §23.1
// piece 4). A traveller added without "Give sign-in access" has a profile and
// no login. When a login is later made for the same email in the same
// workspace (Admin › User Creation, single or bulk; the Permissions-page
// invite; a Team-tab /join accept), the profile is linked to it:
//
//   - exactly ONE active, unlinked profile with that email in the workspace →
//     claimedBy = the login (so the approval flow finds the person's profile
//     and its reporting manager), linkedMemberId = the member row;
//   - the member takes the profile's traveller id when it has none (the
//     traveller-id rule: one id per person). A member that already carries a
//     different id keeps it (existing ids never change) and it is logged;
//   - more than one such profile → nothing is linked; logged, for staff to
//     sort out by hand;
//   - a login that already claims a profile in the workspace is left alone
//     (two claimed profiles would stop its requests routing);
//   - a CSTEP workspace is skipped: it keeps today's behaviour (its travellers
//     always get their login when they are added).
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import TravellerProfile from "../models/TravellerProfile.js";
import User from "../models/User.js";
import logger from "../utils/logger.js";

const str = (v: any) => (v === null || v === undefined ? "" : String(v).trim());

export type ProfileLinkResult =
  | { linked: true; profileId: string; travelerId: string }
  | { linked: false; reason: "CSTEP" | "NO_WORKSPACE" | "ALREADY_CLAIMED" | "NO_PROFILE" | "SEVERAL_PROFILES" | "RACE" };

export async function linkLoginToUnlinkedProfile(p: {
  workspaceId?: any;
  customerId?: string;
  email: string;
  userId: any;
  /** Where the login was made, for the log. */
  where: string;
}): Promise<ProfileLinkResult> {
  const email = str(p.email).toLowerCase();
  const userId = mongoose.isValidObjectId(String(p.userId)) ? new mongoose.Types.ObjectId(String(p.userId)) : null;
  if (!email || !userId) return { linked: false, reason: "NO_PROFILE" };

  const ws: any =
    p.workspaceId && mongoose.isValidObjectId(String(p.workspaceId))
      ? await CustomerWorkspace.findById(p.workspaceId).select("_id customerId config.features.cstepEnabled").lean()
      : p.customerId
        ? await CustomerWorkspace.findOne({ customerId: str(p.customerId) }).select("_id customerId config.features.cstepEnabled").lean()
        : null;
  if (!ws) return { linked: false, reason: "NO_WORKSPACE" };
  if (ws.config?.features?.cstepEnabled === true) return { linked: false, reason: "CSTEP" };
  const workspaceId = ws._id;
  const customerId = str(p.customerId || ws.customerId);

  if (await TravellerProfile.exists({ workspaceId, isActive: { $ne: false }, claimedBy: userId })) {
    return { linked: false, reason: "ALREADY_CLAIMED" };
  }

  const unlinked = { workspaceId, email, isActive: { $ne: false }, $or: [{ claimedBy: null }, { claimedBy: { $exists: false } }] };
  const found: any[] = await TravellerProfile.find(unlinked).select("_id travelerId linkedMemberId").limit(2).lean();
  if (found.length === 0) return { linked: false, reason: "NO_PROFILE" };
  if (found.length > 1) {
    const all: any[] = await TravellerProfile.find(unlinked).select("_id travelerId").lean();
    logger.warn("[travellerLink] several unlinked profiles share this email — none linked", {
      where: p.where,
      workspaceId: String(workspaceId),
      email,
      userId: String(userId),
      profiles: all.map((x) => ({ id: String(x._id), travelerId: str(x.travelerId) })),
    });
    return { linked: false, reason: "SEVERAL_PROFILES" };
  }

  const profile = found[0];
  const member: any = customerId
    ? await CustomerMember.findOne({ customerId, email }).select("_id travelerId").lean()
    : null;

  const $set: Record<string, any> = { claimedBy: userId, claimedAt: new Date() };
  if (member && !profile.linkedMemberId) $set.linkedMemberId = member._id;
  // Only while still unlinked: a claim made meanwhile is never overwritten.
  const r = await TravellerProfile.updateOne(
    { _id: profile._id, $or: [{ claimedBy: null }, { claimedBy: { $exists: false } }] },
    { $set },
  );
  if (!r.modifiedCount) return { linked: false, reason: "RACE" };

  const profileId = str(profile.travelerId);
  if (member && profileId) {
    if (!str(member.travelerId)) {
      try {
        await CustomerMember.updateOne(
          { _id: member._id, $or: [{ travelerId: "" }, { travelerId: null }, { travelerId: { $exists: false } }] },
          { $set: { travelerId: profileId } },
        );
      } catch (err: any) {
        if (err?.code !== 11000) throw err;
        logger.warn("[travellerLink] the profile's traveller id is held by another member — member left blank", {
          where: p.where, customerId, email, travelerId: profileId,
        });
      }
    } else if (str(member.travelerId) !== profileId) {
      logger.warn("[travellerLink] member and profile ids differ — the member keeps its id", {
        where: p.where, customerId, email, memberTravelerId: str(member.travelerId), profileTravelerId: profileId,
      });
    }
  }

  logger.info("[travellerLink] profile linked to a new login", {
    where: p.where, workspaceId: String(workspaceId), email, userId: String(userId), profileId: String(profile._id),
  });
  return { linked: true, profileId: String(profile._id), travelerId: profileId };
}

/**
 * The other direction (audit §27): a profile just got an email (Travel Policy
 * traveller import) and a login for that email ALREADY exists in this
 * company. Links them under the same rules as above (exactly one unlinked
 * profile, a login that claims nothing, CSTEP skipped). Never creates a login
 * and never sends anything.
 *
 * The login lookup is routes/customerUsers.ts findWorkspaceLogin's (email,
 * officialEmail or personalEmail; this company or workspace), repeated here
 * because that module imports this one.
 */
export async function linkProfileEmailToExistingLoginSafe(p: {
  workspaceId: any;
  customerId?: string;
  email: string;
  where: string;
}): Promise<ProfileLinkResult | null> {
  try {
    const email = str(p.email).toLowerCase();
    if (!email) return { linked: false, reason: "NO_PROFILE" };
    const scope: any[] = [];
    if (p.customerId) scope.push({ customerId: str(p.customerId) }, { businessId: str(p.customerId) });
    if (p.workspaceId) scope.push({ workspaceId: p.workspaceId });
    if (!scope.length) return { linked: false, reason: "NO_WORKSPACE" };
    const login: any = await User.findOne({
      $and: [{ $or: [{ email }, { officialEmail: email }, { personalEmail: email }] }, { $or: scope }],
    })
      .select("_id")
      .lean();
    if (!login?._id) return { linked: false, reason: "NO_PROFILE" };
    return await linkLoginToUnlinkedProfile({ ...p, email, userId: login._id });
  } catch (err: any) {
    logger.error("[travellerLink] link from profile email failed", { where: p.where, email: p.email, error: err?.message });
    return null;
  }
}

/** The same, never failing the login it follows: an error is logged. */
export async function linkLoginToUnlinkedProfileSafe(p: Parameters<typeof linkLoginToUnlinkedProfile>[0]): Promise<ProfileLinkResult | null> {
  try {
    return await linkLoginToUnlinkedProfile(p);
  } catch (err: any) {
    logger.error("[travellerLink] link failed (login kept)", { where: p.where, email: p.email, error: err?.message });
    return null;
  }
}
