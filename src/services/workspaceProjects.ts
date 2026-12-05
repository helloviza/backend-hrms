// apps/backend/src/services/workspaceProjects.ts
//
// Workspace projects (docs/audits/cstep-config-audit.md §6.1, §8): validation,
// saving, the APPROVER grant for a new lead, the request form's options, and
// the Excel import / export (keyed on Code; a blank cell never clears a value).
//
// A Project Lead is always a login in the workspace (an active membership):
// the approval step routes to them and they decide from their inbox. Saving
// someone as a lead grants them APPROVER (member role + login roles), with an
// audit row, so the Approver Inbox shows for them (decision P10).
import mongoose from "mongoose";
import WorkspaceProject, {
  MAX_PROJECT_LEADS,
  MAX_PROJECT_LOCATIONS,
  PROJECT_CODE_RX,
  type WorkspaceProjectDoc,
} from "../models/WorkspaceProject.js";
import WorkspaceProjectAudit from "../models/WorkspaceProjectAudit.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import User from "../models/User.js";
import { syncMembershipFromUser } from "./workspaceMembership.service.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();
const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const oid = (v: any) => (mongoose.Types.ObjectId.isValid(str(v)) ? new mongoose.Types.ObjectId(str(v)) : null);

export type ProjectActor = { id: string; name: string; email: string; kind: "CLIENT_ADMIN" | "PLUMTRIPS_STAFF" | "SCRIPT" };

export class ProjectError extends Error {
  constructor(
    public status: number,
    message: string,
    public problems: string[] = [],
    public code = "",
  ) {
    super(message);
  }
}

export function personLabel(u: AnyObj | null | undefined): string {
  return str([u?.firstName, u?.lastName].filter(Boolean).join(" ")) || str(u?.name) || norm(u?.email).split("@")[0] || "";
}

/** "Name — Location", the way the form and every email show a lead. */
export function leadLabel(l: { name?: string; email?: string; location?: string }): string {
  const name = str(l?.name) || norm(l?.email);
  return str(l?.location) ? `${name} — ${str(l.location)}` : name;
}

/* ───────────────────────── logins in the workspace ───────────────────────── */

export type WorkspaceLogin = { userId: string; email: string; name: string; phone: string };

/**
 * The active login with this email in this workspace, or null. A login counts
 * when it has an ACTIVE membership of the workspace, or (no membership row at
 * all) when the workspace is its own company. Deactivated users and members
 * are never a login here.
 */
export async function workspaceLoginByEmail(workspaceId: any, email: string): Promise<WorkspaceLogin | null> {
  const e = norm(email);
  const wsId = oid(workspaceId);
  if (!EMAIL_RX.test(e) || !wsId) return null;
  const users: any[] = await User.find({ email: new RegExp(`^${esc(e)}$`, "i") })
    .select("email name firstName lastName status workspaceId phone mobile")
    .lean()
    .exec();
  for (const u of users) {
    if (str(u.status).toUpperCase() === "INACTIVE") continue;
    const m: any = await WorkspaceMembership.findOne({ userId: u._id, workspaceId: wsId }).select("status").lean().exec();
    const ok = m ? m.status === "ACTIVE" : String(u.workspaceId || "") === String(wsId);
    if (ok) return { userId: String(u._id), email: norm(u.email), name: personLabel(u), phone: str(u.mobile || u.phone) };
  }
  return null;
}

async function loginById(workspaceId: any, userId: any): Promise<WorkspaceLogin | null> {
  const u: any = oid(userId) ? await User.findById(oid(userId)).select("email").lean().exec() : null;
  return u?.email ? workspaceLoginByEmail(workspaceId, u.email) : null;
}

/* ───────────────────────── input → document ───────────────────────── */

export type LeadInput = { email?: string; userId?: string; name?: string; phone?: string; location?: string; isActive?: boolean };
export type ProjectInput = {
  code?: string;
  name?: string;
  locations?: string[] | string;
  isActive?: boolean;
  leads?: LeadInput[];
  /** Emails or user ids. */
  members?: string[];
};

export type CleanProject = {
  code: string;
  name: string;
  locations: string[];
  isActive: boolean;
  leads: Array<{ userId: mongoose.Types.ObjectId; name: string; email: string; phone: string; location: string; isActive: boolean }>;
  memberUserIds: mongoose.Types.ObjectId[];
};

function cleanLocations(v: any, problems: string[]): string[] {
  const list = Array.isArray(v) ? v : str(v) ? str(v).split(/[;,\n]/) : [];
  const out: string[] = [];
  for (const raw of list) {
    const s = str(raw);
    if (!s) continue;
    if (s.length > 60) problems.push(`Location "${s.slice(0, 20)}…" is longer than 60 characters`);
    else if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  if (out.length > MAX_PROJECT_LOCATIONS) problems.push(`At most ${MAX_PROJECT_LOCATIONS} locations`);
  return out;
}

/**
 * Untrusted input → a clean project, every lead and member resolved to a
 * login in this workspace. `existing` is the stored project on an edit: the
 * code cannot change, and a lead's details missing from the input are kept.
 * Throws ProjectError(400) listing every problem.
 */
export async function cleanProjectInput(workspaceId: any, raw: ProjectInput, existing?: WorkspaceProjectDoc | null): Promise<CleanProject> {
  const problems: string[] = [];
  const code = str(raw.code ?? existing?.code).toUpperCase();
  if (!code) problems.push("Code is required");
  else if (!PROJECT_CODE_RX.test(code)) problems.push("Code: 1–40 of A–Z, 0–9, space . _ / -, starting with a letter or digit");
  if (existing && code !== existing.code) problems.push("The code of a project cannot be changed");
  const name = str(raw.name ?? existing?.name);
  if (!name) problems.push("Name is required");
  else if (name.length > 200) problems.push("Name: at most 200 characters");
  const locations = raw.locations === undefined ? [...(existing?.locations || [])] : cleanLocations(raw.locations, problems);
  const isActive = raw.isActive === undefined ? (existing ? existing.isActive !== false : true) : raw.isActive !== false;

  const rawLeads = raw.leads === undefined ? (existing?.leads || []).map((l) => ({ ...l, userId: String(l.userId) })) : raw.leads;
  if (!Array.isArray(rawLeads)) problems.push("leads: must be a list");
  const leads: CleanProject["leads"] = [];
  for (const [i, l] of (Array.isArray(rawLeads) ? rawLeads : []).entries()) {
    const at = `Lead ${i + 1}`;
    const email = norm(l?.email);
    const login = email ? await workspaceLoginByEmail(workspaceId, email) : l?.userId ? await loginById(workspaceId, l.userId) : null;
    if (!email && !l?.userId) {
      problems.push(`${at}: email is required`);
      continue;
    }
    if (!login) {
      problems.push(`${at}: ${email || "this person"} is not an active login in this workspace — invite them first`);
      continue;
    }
    if (leads.some((x) => String(x.userId) === login.userId)) {
      problems.push(`${at}: ${login.email} is listed twice`);
      continue;
    }
    const before = existing?.leads?.find((x) => String(x.userId) === login.userId);
    const phone = str(l?.phone ?? before?.phone ?? login.phone);
    const location = str(l?.location ?? before?.location);
    const leadName = str(l?.name) || str(before?.name) || login.name;
    if (phone.length > 30) problems.push(`${at}: phone is longer than 30 characters`);
    if (location.length > 60) problems.push(`${at}: location is longer than 60 characters`);
    if (leadName.length > 120) problems.push(`${at}: name is longer than 120 characters`);
    leads.push({
      userId: new mongoose.Types.ObjectId(login.userId),
      name: leadName,
      email: login.email,
      phone,
      location,
      isActive: l?.isActive === undefined ? (before ? before.isActive !== false : true) : l.isActive !== false,
    });
  }
  if (leads.length > MAX_PROJECT_LEADS) problems.push(`At most ${MAX_PROJECT_LEADS} Project Leads`);
  if (Array.isArray(rawLeads) && !problems.some((p) => p.startsWith("Lead ")) && !leads.some((l) => l.isActive)) {
    problems.push("Add at least one active Project Lead");
  }

  const memberUserIds: mongoose.Types.ObjectId[] = [];
  const rawMembers = raw.members === undefined ? (existing?.memberUserIds || []).map(String) : raw.members;
  if (!Array.isArray(rawMembers)) problems.push("members: must be a list");
  else
    for (const m of rawMembers) {
      const v = str(m);
      if (!v) continue;
      const login = v.includes("@") ? await workspaceLoginByEmail(workspaceId, v) : await loginById(workspaceId, v);
      if (!login) {
        problems.push(`Member ${v} is not an active login in this workspace`);
        continue;
      }
      if (!memberUserIds.some((x) => String(x) === login.userId)) memberUserIds.push(new mongoose.Types.ObjectId(login.userId));
    }

  if (problems.length) throw new ProjectError(400, "Some values are not valid", problems, "INVALID_PROJECT");
  return { code, name, locations, isActive, leads, memberUserIds };
}

/* ───────────────────────── APPROVER grant (P10) ───────────────────────── */

const DECIDING_ROLES = ["APPROVER", "WORKSPACE_LEADER"];

/**
 * Make sure a lead can see the Approver Inbox: their member role becomes
 * APPROVER (a Workspace Leader keeps theirs) and APPROVER joins their roles.
 * Returns true and writes an audit row only when something was granted.
 */
export async function grantApproverForLead(
  workspaceId: any,
  lead: { userId: any; email: string },
  actor: ProjectActor,
  project: { _id?: any; code: string },
): Promise<boolean> {
  const wsId = oid(workspaceId)!;
  const userId = oid(lead.userId);
  if (!userId) return false;
  const ws: any = await CustomerWorkspace.findById(wsId).select("customerId").lean().exec();
  const customerId = str(ws?.customerId);
  const emailRx = new RegExp(`^${esc(norm(lead.email))}$`, "i");
  const member: any = customerId ? await CustomerMember.findOne({ customerId, email: emailRx }).select("role").lean().exec() : null;
  const membership: any = await WorkspaceMembership.findOne({ userId, workspaceId: wsId }).select("memberRole roles").lean().exec();
  const user: any = await User.findById(userId).select("roles workspaceId").lean().exec();
  const memberRole = str(member?.role || membership?.memberRole).toUpperCase();
  const own = String(user?.workspaceId || "") === String(wsId);
  const loginRoles: string[] = ((own ? user?.roles : membership?.roles) || []).map((r: any) => str(r).toUpperCase());
  if (DECIDING_ROLES.includes(memberRole) && loginRoles.some((r) => DECIDING_ROLES.includes(r))) return false;

  if (member && !DECIDING_ROLES.includes(str(member.role).toUpperCase())) {
    await CustomerMember.updateOne({ _id: member._id }, { $set: { role: "APPROVER" } }).exec();
  }
  if (own) {
    await User.updateOne({ _id: userId }, { $addToSet: { roles: "APPROVER" } }).exec();
    await syncMembershipFromUser(userId, { source: "workspaceProjects:lead" });
  } else if (membership) {
    const set: AnyObj = DECIDING_ROLES.includes(str(membership.memberRole).toUpperCase()) ? {} : { memberRole: "APPROVER" };
    await WorkspaceMembership.updateOne({ _id: membership._id }, { $addToSet: { roles: "APPROVER" }, ...(Object.keys(set).length ? { $set: set } : {}) }).exec();
  }
  await WorkspaceProjectAudit.create({
    workspaceId: wsId,
    projectId: project._id || null,
    code: project.code,
    action: "APPROVER_GRANTED",
    subject: { userId: String(userId), email: norm(lead.email), memberRoleBefore: memberRole || null, reason: "Saved as a Project Lead" },
    actor,
  });
  return true;
}

/* ───────────────────────── save ───────────────────────── */

function diff(before: AnyObj | null, after: CleanProject): Array<{ field: string; from: unknown; to: unknown }> {
  const view = (p: AnyObj | null) =>
    p && {
      name: p.name,
      locations: p.locations || [],
      isActive: p.isActive !== false,
      leads: (p.leads || []).map((l: AnyObj) => ({ email: l.email, name: l.name, phone: l.phone, location: l.location, isActive: l.isActive !== false })),
      memberUserIds: (p.memberUserIds || []).map(String),
    };
  const a: AnyObj = view(before) || {};
  const b: AnyObj = view(after as any)!;
  return Object.keys(b)
    .filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]))
    .map((k) => ({ field: k, from: before ? a[k] : null, to: b[k] }));
}

/** Create (no id) or update a project. Grants APPROVER to every lead who lacks it. */
export async function saveProject(opts: {
  workspaceId: any;
  id?: string | null;
  input: ProjectInput;
  actor: ProjectActor;
  source?: "form" | "import";
}): Promise<{ project: WorkspaceProjectDoc; created: boolean; granted: string[] }> {
  const wsId = oid(opts.workspaceId)!;
  let existing: WorkspaceProjectDoc | null = null;
  if (opts.id) {
    existing = oid(opts.id) ? ((await WorkspaceProject.findOne({ _id: oid(opts.id), workspaceId: wsId }).lean().exec()) as any) : null;
    if (!existing) throw new ProjectError(404, "Project not found");
  }
  const clean = await cleanProjectInput(wsId, opts.input, existing);
  if (!existing) {
    const dupe = await WorkspaceProject.findOne({ workspaceId: wsId, code: clean.code }).select("_id").lean().exec();
    if (dupe) throw new ProjectError(409, `A project with code ${clean.code} already exists`, [], "DUPLICATE_CODE");
  }
  const changes = diff(existing, clean);
  const who = { id: opts.actor.id, name: opts.actor.name, kind: opts.actor.kind };
  let project: any;
  if (existing) {
    project = changes.length
      ? await WorkspaceProject.findOneAndUpdate({ _id: existing._id, workspaceId: wsId }, { $set: { ...clean, updatedBy: who } }, { new: true }).lean().exec()
      : existing;
  } else {
    project = (await WorkspaceProject.create({ workspaceId: wsId, ...clean, createdBy: who, updatedBy: who })).toObject();
  }
  if (!existing || changes.length) {
    await WorkspaceProjectAudit.create({
      workspaceId: wsId,
      projectId: project._id,
      code: clean.code,
      action: existing ? "UPDATED" : "CREATED",
      source: opts.source || "form",
      changes,
      actor: opts.actor,
    });
  }
  const granted: string[] = [];
  for (const l of clean.leads) {
    if (await grantApproverForLead(wsId, l, opts.actor, project)) granted.push(l.email);
  }
  return { project, created: !existing, granted };
}

/* ───────────────────────── reading ───────────────────────── */

export function projectView(p: AnyObj, members?: Map<string, { email: string; name: string }>) {
  return {
    _id: String(p._id),
    code: p.code,
    name: p.name,
    locations: p.locations || [],
    isActive: p.isActive !== false,
    leads: (p.leads || []).map((l: AnyObj) => ({
      userId: String(l.userId),
      name: l.name,
      email: l.email,
      phone: l.phone || "",
      location: l.location || "",
      isActive: l.isActive !== false,
      label: leadLabel(l),
    })),
    members: (p.memberUserIds || []).map((id: any) => ({ userId: String(id), ...(members?.get(String(id)) || { email: "", name: "" }) })),
    updatedAt: p.updatedAt,
    updatedBy: p.updatedBy?.name || "",
  };
}

async function memberDirectory(projects: AnyObj[]) {
  const ids = Array.from(new Set(projects.flatMap((p) => (p.memberUserIds || []).map(String))));
  const users: any[] = ids.length
    ? await User.find({ _id: { $in: ids.map((i) => new mongoose.Types.ObjectId(i)) } }).select("email name firstName lastName").lean().exec()
    : [];
  return new Map(users.map((u) => [String(u._id), { email: norm(u.email), name: personLabel(u) }]));
}

export async function listProjects(workspaceId: any) {
  const rows: any[] = await WorkspaceProject.find({ workspaceId: oid(workspaceId) }).sort({ isActive: -1, code: 1 }).lean().exec();
  const dir = await memberDirectory(rows);
  return rows.map((p) => projectView(p, dir));
}

export async function getProject(workspaceId: any, id: string) {
  const p: any = oid(id) ? await WorkspaceProject.findOne({ _id: oid(id), workspaceId: oid(workspaceId) }).lean().exec() : null;
  if (!p) throw new ProjectError(404, "Project not found");
  return projectView(p, await memberDirectory([p]));
}

export async function listProjectAudit(workspaceId: any, projectId?: string) {
  const filter: AnyObj = { workspaceId: oid(workspaceId) };
  if (projectId && oid(projectId)) filter.projectId = oid(projectId);
  const rows: any[] = await WorkspaceProjectAudit.find(filter).sort({ createdAt: -1 }).limit(200).lean().exec();
  return rows.map((r) => ({
    _id: String(r._id),
    code: r.code,
    action: r.action,
    source: r.source,
    changes: r.changes,
    subject: r.subject,
    actor: { name: r.actor?.name || "", kind: r.actor?.kind || "" },
    at: r.createdAt,
  }));
}

/* ───────────────────────── the request form ───────────────────────── */

export type ProjectOption = {
  projectId: string;
  code: string;
  name: string;
  locations: string[];
  /** Active leads other than the requester, as the form lists them. */
  leads: Array<{ userId: string; name: string; location: string; label: string }>;
  /** The requester is this project's only active lead (their request goes up their line). */
  requesterIsOnlyLead: boolean;
};

const leadIsUsable = async (workspaceId: any, l: AnyObj) => l.isActive !== false && !!(await workspaceLoginByEmail(workspaceId, l.email));

/**
 * The active projects a requester may pick: everyone when a project has no
 * members, else its members and its leads. Leads listed are active, still a
 * login in the workspace, and never the requester.
 */
export async function projectOptionsFor(workspaceId: any, requester: { id: string; email: string }): Promise<ProjectOption[]> {
  const rows: any[] = await WorkspaceProject.find({ workspaceId: oid(workspaceId), isActive: true }).sort({ code: 1 }).lean().exec();
  const me = str(requester.id);
  const myEmail = norm(requester.email);
  const out: ProjectOption[] = [];
  for (const p of rows) {
    const isLead = (p.leads || []).some((l: AnyObj) => String(l.userId) === me || norm(l.email) === myEmail);
    const members = (p.memberUserIds || []).map(String);
    if (members.length && !members.includes(me) && !isLead) continue;
    const usable: AnyObj[] = [];
    for (const l of p.leads || []) if (await leadIsUsable(workspaceId, l)) usable.push(l);
    const others = usable.filter((l) => String(l.userId) !== me && norm(l.email) !== myEmail);
    if (!others.length && !isLead) continue; // nobody to route to: not offered
    out.push({
      projectId: String(p._id),
      code: p.code,
      name: p.name,
      locations: p.locations || [],
      leads: others.map((l) => ({ userId: String(l.userId), name: l.name || l.email, location: l.location || "", label: leadLabel(l) })),
      requesterIsOnlyLead: !others.length,
    });
  }
  return out;
}

/* ───────────────────────── Excel import / export ───────────────────────── */

export const IMPORT_MAX_ROWS = 500;
const LEAD_FIELDS = ["Name", "Email", "Phone", "Location"] as const;
export const PROJECT_COLUMNS = [
  "Code",
  "Name",
  "Locations",
  "Active",
  ...Array.from({ length: MAX_PROJECT_LEADS }, (_, i) => LEAD_FIELDS.map((f) => `Lead ${i + 1} ${f}`)).flat(),
  "Members",
];

/** normalizeHeader(column) → field key. */
export const PROJECT_HEADER_MAP: Record<string, string> = Object.fromEntries(
  PROJECT_COLUMNS.map((c) => [c.toLowerCase().replace(/[^a-z0-9]/g, ""), c]),
);

export async function exportRows(workspaceId: any): Promise<string[][]> {
  const rows: any[] = await WorkspaceProject.find({ workspaceId: oid(workspaceId) }).sort({ code: 1 }).lean().exec();
  const dir = await memberDirectory(rows);
  return rows.map((p) => [
    p.code,
    p.name,
    (p.locations || []).join("; "),
    p.isActive !== false ? "Yes" : "No",
    ...Array.from({ length: MAX_PROJECT_LEADS }, (_, i) => {
      const l = (p.leads || [])[i];
      return l ? [l.name || "", l.email || "", l.phone || "", l.location || ""] : ["", "", "", ""];
    }).flat(),
    (p.memberUserIds || []).map((id: any) => dir.get(String(id))?.email || "").filter(Boolean).join("; "),
  ]);
}

function yesNo(v: string): boolean | undefined | "bad" {
  const s = v.toLowerCase();
  if (!s) return undefined;
  if (["yes", "y", "true", "1", "active"].includes(s)) return true;
  if (["no", "n", "false", "0", "inactive"].includes(s)) return false;
  return "bad";
}

export type ImportOutcome = { rowNumber: number; code: string; action: "create" | "update" | "skip"; reason?: string; granted?: string[] };

/**
 * One import pass. dryRun = the preview (nothing written); otherwise the
 * commit, which re-runs every row against live data. A blank cell never
 * clears a value: blank Lead columns keep the leads, blank Members keep the
 * members. Any Lead email given replaces the lead list with the row's leads.
 */
export async function importProjects(opts: {
  workspaceId: any;
  rows: Array<{ mapped: Record<string, string>; rowNumber: number }>;
  actor: ProjectActor;
  dryRun: boolean;
}): Promise<{ outcomes: ImportOutcome[]; created: number; updated: number; skipped: number }> {
  const wsId = oid(opts.workspaceId)!;
  const outcomes: ImportOutcome[] = [];
  const seen = new Set<string>();
  for (const { mapped, rowNumber } of opts.rows) {
    const cell = (k: string) => str(mapped[k]);
    const code = cell("Code").toUpperCase();
    const skip = (reason: string) => outcomes.push({ rowNumber, code, action: "skip", reason });
    if (!code) {
      skip("Code is required");
      continue;
    }
    if (seen.has(code)) {
      skip(`Code ${code} appears more than once in the file`);
      continue;
    }
    seen.add(code);
    const active = yesNo(cell("Active"));
    if (active === "bad") {
      skip('Active must be "Yes" or "No"');
      continue;
    }
    const leadsGiven = Array.from({ length: MAX_PROJECT_LEADS }, (_, i) => i + 1).filter((n) => LEAD_FIELDS.some((f) => cell(`Lead ${n} ${f}`)));
    const input: ProjectInput = {
      code,
      ...(cell("Name") ? { name: cell("Name") } : {}),
      ...(cell("Locations") ? { locations: cell("Locations") } : {}),
      ...(active !== undefined ? { isActive: active } : {}),
      ...(cell("Members") ? { members: cell("Members").split(/[;,\s]+/).filter(Boolean) } : {}),
    };
    if (leadsGiven.length) {
      input.leads = leadsGiven.map((n) => ({
        email: cell(`Lead ${n} Email`),
        ...(cell(`Lead ${n} Name`) ? { name: cell(`Lead ${n} Name`) } : {}),
        ...(cell(`Lead ${n} Phone`) ? { phone: cell(`Lead ${n} Phone`) } : {}),
        ...(cell(`Lead ${n} Location`) ? { location: cell(`Lead ${n} Location`) } : {}),
      }));
    }
    const existing: any = await WorkspaceProject.findOne({ workspaceId: wsId, code }).lean().exec();
    try {
      if (opts.dryRun) {
        await cleanProjectInput(wsId, input, existing);
        outcomes.push({ rowNumber, code, action: existing ? "update" : "create" });
      } else {
        const r = await saveProject({ workspaceId: wsId, id: existing ? String(existing._id) : null, input, actor: opts.actor, source: "import" });
        outcomes.push({ rowNumber, code, action: r.created ? "create" : "update", ...(r.granted.length ? { granted: r.granted } : {}) });
      }
    } catch (e: any) {
      if (e instanceof ProjectError) skip(e.problems.length ? e.problems.join("; ") : e.message);
      else throw e;
    }
  }
  const count = (a: ImportOutcome["action"]) => outcomes.filter((o) => o.action === a).length;
  return { outcomes, created: count("create"), updated: count("update"), skipped: count("skip") };
}

/* ───────────────────────── a request's project (submit / preview) ───────────────────────── */

export type ProjectMode = "OFF" | "OPTIONAL" | "REQUIRED";
export type RequestProjectSnapshot = {
  projectId: string;
  code: string;
  name: string;
  leadUserId: string;
  leadName: string;
  leadLocation: string;
};

/** "SOL-01 — Solar Training" */
export const projectTitle = (p: { code?: string; name?: string } | null | undefined) =>
  [str(p?.code), str(p?.name)].filter(Boolean).join(" — ");

/**
 * The project and lead sent with a request, checked against what the form
 * offers this requester (projectOptionsFor): the project is active and theirs
 * to pick, and the lead is one of its active leads other than them. A project
 * with exactly one lead takes that lead without asking (as the form shows it).
 * mode OFF ignores the input. Returns the snapshot to store, or the refusal.
 */
export async function checkProjectPick(
  mode: ProjectMode,
  workspaceId: any,
  requester: { id: string; email: string },
  raw: any,
): Promise<{ ok: true; project: RequestProjectSnapshot | null } | { ok: false; error: string; code: string }> {
  if (mode === "OFF") return { ok: true, project: null };
  const projectId = str(raw?.projectId);
  if (!projectId) {
    return mode === "REQUIRED" ? { ok: false, error: "Choose the project for this trip.", code: "PROJECT_REQUIRED" } : { ok: true, project: null };
  }
  const options = await projectOptionsFor(workspaceId, requester);
  const opt = options.find((o) => o.projectId === projectId);
  if (!opt) return { ok: false, error: "Choose a project from the list.", code: "PROJECT_NOT_AVAILABLE" };
  let leadUserId = str(raw?.leadUserId);
  if (!opt.leads.length) leadUserId = "";
  else if (!leadUserId && opt.leads.length === 1) leadUserId = opt.leads[0].userId;
  else if (!leadUserId) return { ok: false, error: "Choose the project lead to approve this request.", code: "PROJECT_LEAD_REQUIRED" };
  const lead = opt.leads.find((l) => l.userId === leadUserId);
  if (leadUserId && !lead) return { ok: false, error: "Choose one of this project's leads.", code: "PROJECT_LEAD_NOT_AVAILABLE" };
  return {
    ok: true,
    project: {
      projectId: opt.projectId,
      code: opt.code,
      name: opt.name,
      leadUserId,
      leadName: lead?.name || "",
      leadLocation: lead?.location || "",
    },
  };
}

/** The history line for a request's project: "Project SOL-01 — Solar Training · Project Lead: Ivan India — India". */
export function projectHistoryText(p: { code?: string; name?: string; leadName?: string; leadLocation?: string } | null | undefined): string {
  if (!p) return "";
  const lead = str(p.leadName) ? leadLabel({ name: p.leadName, location: p.leadLocation }) : "";
  return `Project ${projectTitle(p)}${lead ? ` · Project Lead: ${lead}` : " · no lead chosen (the requester is the project's only lead)"}`;
}
