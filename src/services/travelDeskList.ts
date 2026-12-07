// apps/backend/src/services/travelDeskList.ts
//
// The live travel desk list (docs/audits/request-workflow-audit.md §28.4;
// decisions §28.8):
//   1. a live list per company (models/WorkspaceTravelDesk.ts), not the
//      workflow version's lists;
//   2. one list drives the travel desk AND the travel-admin FYI copies;
//   3. a person added sees the requests already waiting in the Travel desk
//      tab — no backlog emails;
//   4. removing the last person is refused.
//
// How "waiting requests follow the live list" works: every reader of the desk
// (isDeskAdmin / deskAdminsOf — actions, one-time email links, booking
// documents, GET /requests/:id — the Travel desk tab query, FYI recipients)
// reads the request's own snapshot (workflow.travelDesk.adminEmails,
// workflow.travelAdminEmails). A change here re-writes that snapshot on every
// OPEN request of the company, so all of them follow at once with no change
// to those checks. workflow.deskListRev makes an older change that lands late
// a no-op. Closed requests (booked / done, declined, cancelled) keep the
// list they had: their trail stays true.
//
// A workspace with no live list is untouched: requests keep the snapshot of
// the published workflow, as before.
import mongoose from "mongoose";
import ApprovalRequest from "../models/ApprovalRequest.js";
import User from "../models/User.js";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import WorkspaceTravelDesk, { type IDeskPerson } from "../models/WorkspaceTravelDesk.js";
import ApprovalWorkflowAudit from "../models/ApprovalWorkflowAudit.js";
import type { WorkflowActor } from "../models/ApprovalWorkflowVersion.js";
import { appendWorkflowAudit } from "./approvalWorkflow/store.js";
import { isStaffEmail } from "./actorNames.js";
import { personLabel, workspaceLoginByEmail } from "./workspaceProjects.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();
const oid = (v: any) => (mongoose.Types.ObjectId.isValid(str(v)) ? new mongoose.Types.ObjectId(str(v)) : null);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export class DeskListError extends Error {
  constructor(public status: number, message: string, public code = "") {
    super(message);
  }
}

/** Requests still in play: not decided yet, or approved and not booked / closed. */
export const OPEN_REQUEST = {
  $or: [{ status: { $in: ["pending", "on_hold"] } }, { status: "approved", adminState: { $nin: ["done", "cancelled"] } }],
};

/** History action written on each request waiting at the desk when the list changes. */
export const DESK_CHANGED_ACTION = "travel_desk_people_changed";

export type DeskList = { people: IDeskPerson[]; rev: number };

/** The company's live list, or null when it has none (the workflow's lists apply). */
export async function liveDeskList(workspaceId: any): Promise<DeskList | null> {
  const ws = oid(workspaceId);
  if (!ws) return null;
  const row: any = await WorkspaceTravelDesk.findOne({ workspaceId: ws }).lean().exec();
  return row ? { people: row.people || [], rev: Number(row.rev || 1) } : null;
}

export const emailsOf = (list: DeskList | null) => (list?.people || []).map((p) => norm(p.email)).filter(Boolean);

/**
 * At submit (services/approvalWorkflow/engine.ts buildWorkflowSnapshot): with
 * a live list, the new request snapshots it instead of the version's lists.
 * The version still decides whether the travel desk is on, and its options.
 */
export function withLiveDesk(snapshot: AnyObj, version: AnyObj, list: DeskList | null): AnyObj {
  if (!list) return snapshot;
  const emails = emailsOf(list);
  const out: AnyObj = { ...snapshot, travelAdminEmails: emails, deskListRev: list.rev };
  delete out.travelDesk;
  if (version?.travelDesk?.enabled && emails.length) {
    const o = version.travelDesk.options;
    out.travelDesk = { enabled: true, adminEmails: emails, ...(o?.edits || o?.split ? { options: { edits: !!o.edits, split: !!o.split } } : {}) };
  }
  return out;
}

/**
 * On arrival at the desk (services/travelDeskPhase.ts enterTravelDesk): bring
 * the request up to the live list first, in case a change landed between its
 * submit and now. Returns the emails now on its desk (null = no live list).
 */
export async function refreshDeskFromLive(ar: AnyObj): Promise<string[] | null> {
  const list = await liveDeskList(ar?.workspaceId);
  if (!list || !ar?.workflow?.travelDesk?.enabled) return null;
  const emails = emailsOf(list);
  if (!emails.length) return null;
  await ApprovalRequest.updateOne(
    { _id: ar._id, workspaceId: ar.workspaceId, $and: [revBelow(list.rev)] },
    { $set: { "workflow.travelDesk.adminEmails": emails, "workflow.travelAdminEmails": emails, "workflow.deskListRev": list.rev } },
  ).exec();
  ar.workflow.travelDesk.adminEmails = emails;
  ar.workflow.travelAdminEmails = emails;
  ar.workflow.deskListRev = list.rev;
  return emails;
}

const revBelow = (rev: number) => ({ $or: [{ "workflow.deskListRev": { $exists: false } }, { "workflow.deskListRev": { $lt: rev } }] });

/**
 * Copy the list onto every open request of the company that is behind `rev`.
 * `change` (a person added / removed) also writes a history row on each
 * request waiting at the desk, so the trail explains who may act now.
 */
export async function syncOpenRequests(
  workspaceId: mongoose.Types.ObjectId,
  list: DeskList,
  change?: { comment: string; actor: WorkflowActor },
): Promise<{ waiting: number; open: number }> {
  const emails = emailsOf(list);
  // workspaceId stays top-level (the scope plugin reads it there); the rest goes in $and.
  const base = { "workflow.steps": { $exists: true }, ...OPEN_REQUEST };
  let waiting = 0;
  if (change) {
    const r = await ApprovalRequest.updateMany(
      { workspaceId, $and: [base, { adminState: "client_desk", "workflow.travelDesk.enabled": true }, revBelow(list.rev)] },
      {
        $push: {
          history: {
            action: DESK_CHANGED_ACTION,
            at: new Date(),
            by: change.actor.email || change.actor.id || "",
            userName: change.actor.name,
            userEmail: change.actor.email,
            actorId: change.actor.id,
            actorName: change.actor.name,
            actorKind: change.actor.kind === "PLUMTRIPS_STAFF" ? "staff" : change.actor.kind === "SCRIPT" ? "system" : "customer",
            comment: change.comment,
          },
        },
      },
    ).exec();
    waiting = r.modifiedCount || 0;
  }
  // Desk on: both lists. Desk off: the FYI list only.
  const withDesk = await ApprovalRequest.updateMany(
    { workspaceId, $and: [base, { "workflow.travelDesk.enabled": true }, revBelow(list.rev)] },
    { $set: { "workflow.travelDesk.adminEmails": emails, "workflow.travelAdminEmails": emails, "workflow.deskListRev": list.rev } },
  ).exec();
  const fyiOnly = await ApprovalRequest.updateMany(
    { workspaceId, $and: [base, revBelow(list.rev)] },
    { $set: { "workflow.travelAdminEmails": emails, "workflow.deskListRev": list.rev } },
  ).exec();
  return { waiting, open: (withDesk.modifiedCount || 0) + (fyiOnly.modifiedCount || 0) };
}

/** Requests of the company waiting at its travel desk now. */
export async function waitingAtDesk(workspaceId: mongoose.Types.ObjectId): Promise<number> {
  return ApprovalRequest.countDocuments({ workspaceId, status: "approved", adminState: "client_desk" }).exec();
}

/* ───────────────────────── who can be added ───────────────────────── */

export type DeskCandidate = { userId: string; email: string; name: string };

/**
 * Active logins of the company, never a Plumtrips staff address: an ACTIVE
 * membership of the workspace, or (no membership row) a user whose own
 * company it is. Optional text filter on name / email; at most `limit`.
 */
export async function deskCandidates(workspaceId: mongoose.Types.ObjectId, q = "", limit = 20): Promise<DeskCandidate[]> {
  const memberships: any[] = await WorkspaceMembership.find({ workspaceId }).select("userId status").lean().exec();
  const active = memberships.filter((m) => m.status === "ACTIVE").map((m) => str(m.userId));
  const notActive = new Set(memberships.filter((m) => m.status !== "ACTIVE").map((m) => str(m.userId)));
  const text = str(q);
  const match = text
    ? { $or: ["email", "name", "firstName", "lastName"].map((k) => ({ [k]: { $regex: esc(text), $options: "i" } })) }
    : {};
  const users: any[] = await User.find({
    $and: [
      { $or: [{ _id: { $in: active.filter((i) => oid(i)).map((i) => oid(i)) } }, { workspaceId }] },
      { status: { $ne: "INACTIVE" } },
      match,
    ],
  })
    .select("email name firstName lastName status workspaceId")
    .limit(200)
    .lean()
    .exec();
  const out: DeskCandidate[] = [];
  for (const u of users) {
    const id = str(u._id);
    const email = norm(u.email);
    if (!email || isStaffEmail(email)) continue;
    if (!active.includes(id) && notActive.has(id)) continue; // own company, but the membership was deactivated
    out.push({ userId: id, email, name: personLabel(u) || email });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out.slice(0, limit);
}

/* ───────────────────────── reads ───────────────────────── */

export async function deskListView(workspaceId: mongoose.Types.ObjectId, workflow: AnyObj | null) {
  const list = await liveDeskList(workspaceId);
  const fromWorkflow = Array.from(
    new Set([...(workflow?.travelDesk?.adminEmails || []), ...(workflow?.email?.travelAdminEmails || [])].map(norm).filter(Boolean)),
  );
  return {
    live: !!list,
    deskEnabled: !!workflow?.travelDesk?.enabled,
    hasWorkflow: !!workflow,
    people: (list?.people || []).map((p) => ({
      userId: p.userId,
      email: p.email,
      name: p.name || p.email,
      addedAt: p.addedAt,
      addedBy: p.addedBy?.name || p.addedBy?.email || "",
      addedByKind: p.addedBy?.kind || "",
    })),
    // Not live yet: who the workflow names today (set by Plumtrips).
    workflowPeople: list ? [] : fromWorkflow,
    waiting: await waitingAtDesk(workspaceId),
  };
}

export async function deskAudit(workspaceId: mongoose.Types.ObjectId) {
  const rows: any[] = await ApprovalWorkflowAudit.find({
    workspaceId,
    action: { $in: ["DESK_LIST_CREATED", "DESK_PERSON_ADDED", "DESK_PERSON_REMOVED"] },
  })
    .sort({ createdAt: -1 })
    .limit(200)
    .lean()
    .exec();
  return rows.map((r) => ({
    at: r.createdAt,
    action: r.action,
    summary: r.summary,
    reason: r.reason || "",
    by: r.actor?.name || r.actor?.email || "",
    byKind: r.actor?.kind || "",
  }));
}

/* ───────────────────────── changes ───────────────────────── */

const actorLine = (a: WorkflowActor) => (a.kind === "PLUMTRIPS_STAFF" ? `${a.name || a.email} (Plumtrips)` : a.name || a.email);

function notLive(): never {
  throw new DeskListError(
    409,
    "This company's travel desk is still set in its approval workflow. Ask Plumtrips to switch it to the live list first.",
    "NOT_LIVE",
  );
}

/** Add an active login of the company. No emails are sent (§28.8 3). */
export async function addDeskPerson(opts: { workspaceId: mongoose.Types.ObjectId; email?: string; userId?: string; actor: WorkflowActor }) {
  const { workspaceId, actor } = opts;
  let email = norm(opts.email);
  if (!email && oid(opts.userId)) {
    const u: any = await User.findById(oid(opts.userId)).select("email").lean().exec();
    email = norm(u?.email);
  }
  if (!email) throw new DeskListError(400, "Pick a person to add.", "PERSON_REQUIRED");
  if (isStaffEmail(email)) throw new DeskListError(400, "A Plumtrips address cannot be on a client's travel desk.", "STAFF_ADDRESS");
  const login = await workspaceLoginByEmail(workspaceId, email);
  if (!login) throw new DeskListError(400, `${email} is not an active login in this company.`, "NOT_ACTIVE_LOGIN");

  const before = await liveDeskList(workspaceId);
  if (!before) notLive();
  const person: IDeskPerson = {
    userId: login.userId,
    email: login.email,
    name: login.name || login.email,
    addedAt: new Date(),
    addedBy: { id: actor.id, name: actor.name, email: actor.email, kind: actor.kind },
  };
  const row: any = await WorkspaceTravelDesk.findOneAndUpdate(
    { workspaceId, "people.email": { $ne: login.email } },
    { $push: { people: person }, $inc: { rev: 1 } },
    { new: true },
  )
    .lean()
    .exec();
  if (!row) throw new DeskListError(409, `${person.name} is already on the travel desk.`, "ALREADY_ON_DESK");
  const list: DeskList = { people: row.people, rev: row.rev };
  const synced = await syncOpenRequests(workspaceId, list, { comment: `Travel desk changed by ${actorLine(actor)}: ${person.name} added`, actor });
  await appendWorkflowAudit({
    workspaceId,
    action: "DESK_PERSON_ADDED",
    summary: `Added ${person.name} (${person.email}) to the travel desk; ${synced.waiting} waiting request${synced.waiting === 1 ? "" : "s"} now also with them`,
    changes: [{ field: "travelDesk.people", from: emailsOf(before), to: emailsOf(list) }],
    actor,
  });
  return { person, waiting: synced.waiting };
}

/** Remove a person; refused for the last one (§28.8 4). They lose the waiting requests and their email links at once. */
export async function removeDeskPerson(opts: { workspaceId: mongoose.Types.ObjectId; userId: string; reason?: string; actor: WorkflowActor }) {
  const { workspaceId, actor } = opts;
  const before = await liveDeskList(workspaceId);
  if (!before) notLive();
  const person = before!.people.find((p) => p.userId === str(opts.userId));
  if (!person) throw new DeskListError(404, "That person is not on the travel desk.", "NOT_ON_DESK");
  // Atomic: only while someone else stays on the list.
  const row: any = await WorkspaceTravelDesk.findOneAndUpdate(
    { workspaceId, "people.userId": person.userId, "people.1": { $exists: true } },
    { $pull: { people: { userId: person.userId } }, $inc: { rev: 1 } },
    { new: true },
  )
    .lean()
    .exec();
  if (!row) {
    const waiting = await waitingAtDesk(workspaceId);
    throw new DeskListError(
      409,
      `${person.name || person.email} is the only person on the travel desk. Add someone else first` +
        (waiting ? `; ${waiting} request${waiting === 1 ? " is" : "s are"} waiting at the desk.` : "."),
      "LAST_PERSON",
    );
  }
  const list: DeskList = { people: row.people, rev: row.rev };
  const reason = str(opts.reason).slice(0, 500);
  const synced = await syncOpenRequests(workspaceId, list, {
    comment: `Travel desk changed by ${actorLine(actor)}: ${person.name || person.email} removed`,
    actor,
  });
  await appendWorkflowAudit({
    workspaceId,
    action: "DESK_PERSON_REMOVED",
    summary: `Removed ${person.name || person.email} (${person.email}) from the travel desk; ${synced.waiting} waiting request${synced.waiting === 1 ? "" : "s"} stay with the others`,
    changes: [{ field: "travelDesk.people", from: emailsOf(before), to: emailsOf(list) }],
    reason,
    actor,
  });
  return { person, waiting: synced.waiting };
}

/**
 * Make the live list (scripts/travel-desk-list-migrate.ts). `people` must all
 * be active logins of the company. Refused if the company already has one.
 */
export async function createDeskList(opts: { workspaceId: mongoose.Types.ObjectId; emails: string[]; actor: WorkflowActor; reason?: string }) {
  const { workspaceId, actor } = opts;
  if (await liveDeskList(workspaceId)) throw new DeskListError(409, "This company already has a live travel desk list.", "ALREADY_LIVE");
  const people: IDeskPerson[] = [];
  const problems: string[] = [];
  for (const e of Array.from(new Set(opts.emails.map(norm).filter(Boolean)))) {
    if (isStaffEmail(e)) {
      problems.push(`${e}: a Plumtrips address`);
      continue;
    }
    const login = await workspaceLoginByEmail(workspaceId, e);
    if (!login) {
      problems.push(`${e}: not an active login in this company`);
      continue;
    }
    people.push({
      userId: login.userId,
      email: login.email,
      name: login.name || login.email,
      addedAt: new Date(),
      addedBy: { id: actor.id, name: actor.name, email: actor.email, kind: actor.kind },
    });
  }
  if (problems.length) throw new DeskListError(400, `Cannot make the list: ${problems.join("; ")}`, "BAD_PEOPLE");
  if (!people.length) throw new DeskListError(400, "Cannot make an empty travel desk list.", "EMPTY");
  const row: any = (await WorkspaceTravelDesk.create({ workspaceId, people, rev: 1 })).toObject();
  const list: DeskList = { people: row.people, rev: row.rev };
  const synced = await syncOpenRequests(workspaceId, list);
  await appendWorkflowAudit({
    workspaceId,
    action: "DESK_LIST_CREATED",
    summary: `Travel desk moved to a live list: ${people.map((p) => p.name).join(", ")}; ${synced.open} open request${synced.open === 1 ? "" : "s"} synced`,
    changes: [{ field: "travelDesk.people", from: [], to: emailsOf(list) }],
    reason: str(opts.reason),
    actor,
  });
  return { people, synced };
}
