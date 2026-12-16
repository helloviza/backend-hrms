// apps/backend/src/services/workspaceLeaderRole.ts
//
// Make someone a Workspace Leader of a client company, or stop them being one.
// Who may ask is decided by routes/customerUsers.ts.
//
// The role lives in two places and BOTH must change:
//   • CustomerMember.role — this company's roster;
//   • the login's roles — User.roles for the person's own company, the
//     WorkspaceMembership for a company they joined as a second one.
// Every sign-in and token refresh rewrites the own-company roster role FROM
// User.roles (routes/auth.ts ensureWorkspaceAndLeader), so a roster-only
// change is undone at the next sign-in.
//
// Nothing else changes: no email, password, name, default approvers or travel
// desk list. A removal also ends the person's open sessions in that company
// (tokenVersion), because an access token carries the leader role.
import mongoose from "mongoose";
import User from "../models/User.js";
import CustomerMember from "../models/CustomerMember.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import WorkspaceLeaderAudit from "../models/WorkspaceLeaderAudit.js";
import { clearMembershipCache } from "../middleware/requireWorkspace.js";
import { activeUserFilter } from "../utils/userActiveStatus.js";
import { loginEnabledFilter } from "../utils/loginDisabled.js";
import { isOwnCompany } from "./activeMembership.js";
import { isStaffEmail } from "./actorNames.js";
import { isStaffActor, syncMembershipFromUser } from "./workspaceMembership.service.js";
import { HOUSE_WORKSPACE_ID } from "../middleware/requirePlatformAdmin.js";

const LEADER = "WORKSPACE_LEADER";
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());
const norm = (v: unknown) => str(v).toLowerCase();
const upper = (v: unknown) => str(v).toUpperCase();
const upperAll = (v: unknown): string[] => (Array.isArray(v) ? v : []).map(upper).filter(Boolean);

export class LeaderRoleError extends Error {
  constructor(public status: number, message: string, public code: string) {
    super(message);
  }
}

/**
 * A Plumtrips staff login. The workspace alone does not say so: promoted client
 * logins can still carry a leftover HOUSE workspaceId.
 */
const isPlumtripsLogin = (u: any) => isStaffEmail(norm(u.email)) || (str(u.workspaceId) === HOUSE_WORKSPACE_ID && isStaffActor(u));

type Target = { user: any; membership: any | null; second: boolean };

/** The login behind a roster row, and whether this is their second company. */
async function targetOf(customerId: string, workspaceId: unknown, email: string): Promise<Target> {
  const users: any[] = await User.find({ $or: [{ email }, { officialEmail: email }], ...activeUserFilter(), ...loginEnabledFilter() })
    .select("_id email customerId workspaceId roles role accountType userType hrmsAccessRole hrmsAccessLevel")
    .lean();
  if (!users.length) throw new LeaderRoleError(409, "This person has no active login yet", "NO_LOGIN");
  // The login whose sign-in email is the roster's email first.
  users.sort((a, b) => Number(norm(b.email) === email) - Number(norm(a.email) === email));
  for (const user of users) {
    const membership: any = workspaceId ? await WorkspaceMembership.findOne({ userId: user._id, workspaceId }).lean() : null;
    if (str(user.customerId) === customerId) return { user, membership, second: false };
    if (membership?.status === "ACTIVE") return { user, membership, second: !isOwnCompany(membership, user) };
    if (!str(user.customerId) && !!workspaceId && str(user.workspaceId) === str(workspaceId)) return { user, membership, second: false };
  }
  throw new LeaderRoleError(403, "This login belongs to another company", "OTHER_COMPANY");
}

/** Does this company have an active leader, other than `exceptMemberId`, who can sign in? */
async function hasOtherLeader(customerId: string, workspaceId: unknown, exceptMemberId: unknown): Promise<boolean> {
  const rows: any[] = await CustomerMember.find({ customerId, role: LEADER, isActive: { $ne: false }, _id: { $ne: exceptMemberId } })
    .select("email")
    .lean();
  for (const r of rows) {
    try {
      await targetOf(customerId, workspaceId, norm(r.email));
      return true;
    } catch (err) {
      if (!(err instanceof LeaderRoleError)) throw err;
    }
  }
  return false;
}

const LAST_LEADER = () =>
  new LeaderRoleError(409, "This is the company's only Workspace Leader. Make someone else a Workspace Leader first.", "LAST_LEADER");

export async function setWorkspaceLeader(p: {
  customerId: string;
  memberId: string;
  leader: boolean;
  via: "staff" | "workspace_leader";
  actor: { id?: string; email?: string };
}): Promise<{ changed: boolean; email: string; role: string }> {
  const customerId = str(p.customerId);
  const member: any = mongoose.isValidObjectId(p.memberId) ? await CustomerMember.findOne({ _id: p.memberId, customerId }).lean() : null;
  if (!member) throw new LeaderRoleError(404, "Member not found", "NOT_FOUND");
  const email = norm(member.email);
  const ws: any = await CustomerWorkspace.findOne({ customerId }).select("_id").lean();
  if (p.leader && member.isActive === false) {
    throw new LeaderRoleError(409, "This person is deactivated. Activate them first.", "MEMBER_INACTIVE");
  }

  const { user, membership, second } = await targetOf(customerId, ws?._id, email);
  if (p.leader && isPlumtripsLogin(user)) throw new LeaderRoleError(403, "Plumtrips staff can't be a client's Workspace Leader", "STAFF_LOGIN");

  const fromRole = upper(member.role);
  const loginRoles = upperAll(second ? membership.roles : user.roles);
  const loginIsLeader = loginRoles.includes(LEADER) || (second && upper(membership.memberRole) === LEADER);

  let toRole = LEADER;
  if (p.leader) {
    if (fromRole === LEADER && loginIsLeader) return { changed: false, email, role: LEADER };
  } else {
    if (fromRole !== LEADER && !loginIsLeader) return { changed: false, email, role: fromRole };
    if (!(await hasOtherLeader(customerId, ws?._id, member._id))) throw LAST_LEADER();
    // Back to what they were, as the next sign-in would derive it: an
    // Approver, unless they were made leader straight from Requester.
    const made: any = await WorkspaceLeaderAudit.findOne({ customerId, userId: user._id, action: "MADE" }).sort({ createdAt: -1 }).lean();
    toRole = made?.fromRole === "REQUESTER" && !loginRoles.includes("APPROVER") ? "REQUESTER" : "APPROVER";
  }

  await CustomerMember.updateOne({ _id: member._id }, { $set: { role: toRole } });
  if (!p.leader && !(await hasOtherLeader(customerId, ws?._id, member._id))) {
    // Two leaders removed at the same moment: put this one back.
    await CustomerMember.updateOne({ _id: member._id }, { $set: { role: fromRole } });
    throw LAST_LEADER();
  }

  const roles = Array.from(new Set([...loginRoles.filter((r) => r !== LEADER), toRole]));
  if (second) {
    await WorkspaceMembership.updateOne({ _id: membership._id }, { $set: { roles, memberRole: toRole } });
  } else {
    const $set: Record<string, unknown> = { roles };
    // promote-customer also stamps the role on these older fields.
    if (!p.leader) for (const k of ["hrmsAccessRole", "hrmsAccessLevel"]) if (upper(user[k]) === LEADER) $set[k] = "EMPLOYEE";
    await User.updateOne({ _id: user._id }, { $set, ...(!p.leader && upper(user.role) === LEADER ? { $unset: { role: 1 } } : {}) });
    await syncMembershipFromUser(user._id, { source: "workspaceLeaderRole" });
  }

  if (ws?._id) {
    if (!p.leader) await WorkspaceMembership.updateOne({ userId: user._id, workspaceId: ws._id }, { $inc: { tokenVersion: 1 } });
    const m: any = await WorkspaceMembership.findOne({ userId: user._id, workspaceId: ws._id }).select("_id").lean();
    if (m) clearMembershipCache(str(m._id));
  }

  await WorkspaceLeaderAudit.create({
    workspaceId: ws?._id,
    customerId,
    userId: user._id,
    email,
    action: p.leader ? "MADE" : "REMOVED",
    fromRole,
    toRole,
    secondCompany: second,
    via: p.via,
    actorId: str(p.actor.id),
    actorEmail: norm(p.actor.email),
  });
  return { changed: true, email, role: toRole };
}
