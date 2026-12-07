// apps/backend/src/services/requestTrailReport.ts
//
// §28 C: the travel request report (docs/audits/request-workflow-audit.md
// §28.7, decisions §28.8 5–6). One builder for the Workspace Leader's report,
// the staff report and the Excel export, so the rules live in one tested place:
//
// - status in plain words, the current step and who it is pending with;
// - created / approved / sent to the travel desk / booked dates (G3: derived
//   from the steps, the desk meta and the history, never one stored field);
// - time per step in CALENDAR hours, shown as "1d 4h" (decision 6);
// - the full trail: every history row (who = resolved name, never an id),
//   step routing, desk arrival, clarifications and the emails from the
//   permanent RequestEmailLog (§28 A).
//
// NO MONEY, FOR ANYONE (decision 5). The row and event shapes are built from a
// whitelist of fields, never by copying a document, and every free text goes
// through stripPriceText. requestTrailReport.test.ts seeds a request full of
// prices and fails if any money key or currency figure reaches the JSON or the
// workbook.
//
// Customer viewers (the Workspace Leader) additionally never see staff-only
// history rows or delivery bookkeeping, staff actors are "Plumtrips Travel
// Desk", the ops agent is never named, emails are customer-audience only with
// Plumtrips recipients removed, and SMTP errors are never shown.
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import ApprovalRequest from "../models/ApprovalRequest.js";
import RequestEmailLog from "../models/RequestEmailLog.js";
import { STAFF_ONLY_HISTORY_ACTIONS, stripPriceText } from "../routes/approvals.security.js";
import { CUSTOMER_HIDDEN_ACTIONS, plainActivity } from "./activityText.js";
import { TRAVEL_DESK_NAME, isStaffEmail, resolveActors, userNames } from "./actorNames.js";
import { caseCode } from "./approvalEmails/links.js";
import { APPROVAL_EMAIL_MAP } from "./approvalEmails/map.js";

type AnyObj = Record<string, any>;
const str = (v: any) => (v == null ? "" : String(v)).trim();
const lower = (v: any) => str(v).toLowerCase();
const clean = (v: any, max = 1000) => stripPriceText(str(v)).slice(0, max);
const at = (v: any): Date | null => {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export type Viewer = { staff: boolean };

/* ───────────────────────── status ───────────────────────── */

export const REPORT_STATUSES = [
  { key: "awaiting_approval", label: "Awaiting approval" },
  { key: "clarification", label: "Needs clarification" },
  { key: "at_desk", label: "At your travel desk" },
  { key: "with_plumtrips", label: "With Plumtrips" },
  { key: "booked", label: "Booked" },
  { key: "declined", label: "Declined" },
  { key: "withdrawn", label: "Withdrawn" },
  { key: "cancelled", label: "Cancelled" },
] as const;
export type StatusKey = (typeof REPORT_STATUSES)[number]["key"];
const STATUS_LABEL = Object.fromEntries(REPORT_STATUSES.map((s) => [s.key, s.label])) as Record<StatusKey, string>;

export function statusKeyOf(ar: AnyObj): StatusKey {
  const status = lower(ar?.status);
  const admin = lower(ar?.adminState);
  if (ar?.meta?.revoked) return "withdrawn";
  if (status === "declined") return "declined";
  if (status === "pending" && str(ar?.stage).toUpperCase() === "REQUEST_NEEDS_CLARIFICATION") return "clarification";
  if (status === "pending" || status === "on_hold") return "awaiting_approval";
  if (admin === "client_desk") return "at_desk";
  if (admin === "done") return "booked";
  if (admin === "cancelled") return "cancelled";
  return "with_plumtrips";
}

/* ───────────────────────── durations ───────────────────────── */

/** Calendar time as "1d 4h" / "5h 20m" / "35m" / "0m" (decision 6). */
export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  const mins = Math.floor(ms / 60000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/* ───────────────────────── facts from one request ───────────────────────── */

const hist = (ar: AnyObj): AnyObj[] => (Array.isArray(ar?.history) ? ar.history : []);
const steps = (ar: AnyObj): AnyObj[] => (Array.isArray(ar?.workflow?.steps) ? ar.workflow.steps : []);
const approverSteps = (ar: AnyObj) => steps(ar).filter((s) => str(s?.role).toUpperCase() !== "WATCHER" && str(s?.status).toUpperCase() !== "WATCHING");
const lastAt = (ar: AnyObj, actions: string[]) => {
  let out: Date | null = null;
  for (const h of hist(ar)) if (actions.includes(str(h?.action))) out = at(h?.at) || out;
  return out;
};

const APPROVED_ACTIONS = ["approved", "email_approved", "auto_approved"];
const BOOKED_ACTIONS = ["admin_done", "travel_desk_booked", "email_travel_desk_booked"];
const CLOSED_ACTIONS = ["admin_cancelled", "admin_closed", "revoked", "declined", "email_declined"];

export type KeyDates = { created: Date | null; approved: Date | null; sentToDesk: Date | null; sentToPlumtrips: Date | null; booked: Date | null; closed: Date | null };

/** G3: one place for the dates a report needs. */
export function datesOf(ar: AnyObj): KeyDates {
  const status = lower(ar?.status);
  const created = at(ar?.createdAt) || at(hist(ar).find((h) => h?.action === "submitted")?.at);
  let approved: Date | null = null;
  if (status === "approved") {
    const decided = approverSteps(ar)
      .filter((s) => ["APPROVED", "AUTO_PASSED", "SKIPPED"].includes(str(s?.status).toUpperCase()))
      .map((s) => at(s?.decidedAt))
      .filter(Boolean) as Date[];
    approved = decided.length ? new Date(Math.max(...decided.map((d) => d.getTime()))) : lastAt(ar, APPROVED_ACTIONS);
  }
  const desk = ar?.meta?.travelDesk || {};
  const sentToDesk = at(desk.since);
  const sentToPlumtrips = at(desk.sentAt);
  const booked = at(desk.bookedAt) || lastAt(ar, BOOKED_ACTIONS);
  const key = statusKeyOf(ar);
  const closed =
    key === "booked"
      ? booked
      : ["declined", "withdrawn", "cancelled"].includes(key)
      ? at(desk.withdrawnAt) || lastAt(ar, CLOSED_ACTIONS) || at(ar?.updatedAt)
      : null;
  return { created, approved, sentToDesk, sentToPlumtrips, booked: key === "booked" ? booked : null, closed };
}

export type Timing = { label: string; start: string | null; end: string | null; ms: number | null; text: string; open: boolean };

/**
 * Time per step (calendar hours): each approval step (routed → decided), the
 * client's travel desk (arrived → sent / booked / withdrawn), Plumtrips
 * (approved or sent → booked / closed), and the total. An open step runs to `now`.
 */
export function timingsOf(ar: AnyObj, now = new Date()): Timing[] {
  const out: Timing[] = [];
  const push = (label: string, s: Date | null, e: Date | null, open: boolean) => {
    if (!s) return;
    const end = e || (open ? now : null);
    const ms = end ? Math.max(0, end.getTime() - s.getTime()) : null;
    out.push({ label, start: iso(s), end: iso(e), ms, text: fmtDuration(ms), open: open && !e });
  };
  const key = statusKeyOf(ar);
  const live = !["booked", "declined", "withdrawn", "cancelled"].includes(key);
  for (const s of approverSteps(ar)) {
    const st = str(s?.status).toUpperCase();
    if (!s?.routedAt || st === "WAITING") continue;
    push(str(s.label) || "Approval", at(s.routedAt), at(s.decidedAt), st === "PENDING" && live);
  }
  if (!approverSteps(ar).length) {
    // Requests outside a workflow: one approval leg, submitted → decided.
    const d = datesOf(ar);
    const decided = d.approved || (["declined", "withdrawn"].includes(key) ? d.closed : null);
    push("Approval", d.created, decided, key === "awaiting_approval" || key === "clarification");
  }
  const d = datesOf(ar);
  const desk = ar?.meta?.travelDesk || {};
  if (d.sentToDesk) push("Your travel desk", d.sentToDesk, d.sentToPlumtrips || at(desk.bookedAt) || at(desk.withdrawnAt) || (key === "at_desk" ? null : d.closed), key === "at_desk");
  const plumStart = d.sentToDesk ? d.sentToPlumtrips : d.approved;
  if (plumStart && !(d.sentToDesk && at(desk.bookedAt) && !d.sentToPlumtrips)) {
    push("Plumtrips", plumStart, key === "booked" ? d.booked : key === "with_plumtrips" ? null : d.closed, key === "with_plumtrips");
  }
  push("Total", d.created, d.closed, live);
  return out;
}

/* ───────────────────────── list rows ───────────────────────── */

const SERVICE_LABEL: Record<string, string> = { flight: "Flight", hotel: "Hotel", cab: "Cab", car: "Cab", visa: "Visa", forex: "Forex", insurance: "Insurance", train: "Train", bus: "Bus", holiday: "Holiday", esim: "eSIM" };
export function servicesOf(ar: AnyObj): string[] {
  const out: string[] = [];
  for (const it of Array.isArray(ar?.cartItems) ? ar.cartItems : []) {
    const t = lower(it?.type);
    const label = SERVICE_LABEL[t] || (t ? t.charAt(0).toUpperCase() + t.slice(1) : "");
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

export type ReportRow = {
  id: string;
  code: string;
  requester: { name: string; email: string };
  project: { code: string; name: string } | null;
  lead: string;
  purpose: string;
  services: string[];
  status: { key: StatusKey; label: string };
  currentStep: string;
  pendingWith: string;
  dates: { created: string | null; approved: string | null; sentToDesk: string | null; booked: string | null };
  timings: Timing[];
  /** The whole request, calendar time ("elapsed": a key named "total" reads as money). */
  elapsed: string;
};

/** Every email address a row's "pending with" may need a name for. */
function peopleKeysOf(ar: AnyObj): string[] {
  const out: string[] = [str(ar?.frontlinerId), lower(ar?.frontlinerEmail)];
  for (const s of steps(ar)) for (const a of Array.isArray(s?.assignees) ? s.assignees : []) out.push(lower(a?.email));
  for (const e of ar?.workflow?.travelDesk?.adminEmails || []) out.push(lower(e));
  return out.filter(Boolean);
}

function nameOf(names: Map<string, string>, email: string, fallback = ""): string {
  const n = names.get(lower(email));
  return n && !n.includes("@") ? n : fallback || email;
}

export function rowOf(ar: AnyObj, names: Map<string, string>, viewer: Viewer, now = new Date()): ReportRow {
  const key = statusKeyOf(ar);
  const cur = steps(ar)[Number(ar?.workflow?.currentStep)] || approverSteps(ar).find((s) => str(s?.status).toUpperCase() === "PENDING");
  const requesterName = nameOf(names, str(ar?.frontlinerEmail), names.get(str(ar?.frontlinerId)) || str(ar?.frontlinerName));
  let currentStep = "";
  let pendingWith = "—";
  if (key === "awaiting_approval") {
    currentStep = str(cur?.label) || "Approval";
    const who = (Array.isArray(cur?.assignees) ? cur.assignees : []).map((a: AnyObj) => nameOf(names, a?.email, str(a?.name)));
    pendingWith = who.length ? who.join(", ") : str(ar?.managerName) || nameOf(names, str(ar?.managerEmail)) || "—";
  } else if (key === "clarification") {
    currentStep = "Clarification";
    pendingWith = requesterName;
  } else if (key === "at_desk") {
    currentStep = "Travel desk";
    const desk = (ar?.workflow?.travelDesk?.adminEmails || []).map((e: string) => nameOf(names, e));
    pendingWith = `Travel desk: ${desk.join(", ") || "—"}`;
  } else if (key === "with_plumtrips") {
    currentStep = "Booking";
    const agent = str(ar?.meta?.adminAssigned?.agentName);
    pendingWith = viewer.staff && agent ? `Plumtrips (${agent})` : "Plumtrips";
  }
  const d = datesOf(ar);
  const timings = timingsOf(ar, now);
  const project = ar?.project && (str(ar.project.code) || str(ar.project.name)) ? { code: str(ar.project.code), name: str(ar.project.name) } : null;
  return {
    id: String(ar._id),
    code: caseCode(ar),
    requester: { name: requesterName, email: lower(ar?.frontlinerEmail) },
    project,
    lead: str(ar?.project?.leadName),
    purpose: clean(ar?.workflow?.purpose?.text || ar?.workflow?.purpose?.code || "", 300),
    services: servicesOf(ar),
    status: { key, label: STATUS_LABEL[key] },
    currentStep: clean(currentStep, 200),
    pendingWith: clean(pendingWith, 500),
    dates: { created: iso(d.created), approved: iso(d.approved), sentToDesk: iso(d.sentToDesk), booked: iso(d.booked) },
    timings,
    elapsed: timings.find((t) => t.label === "Total")?.text || "",
  };
}

/* ───────────────────────── the list ───────────────────────── */

export type ReportFilters = { from?: string; to?: string; project?: string; status?: string; person?: string };
export const REPORT_ROW_CAP = 2000;

/** Only the fields the report reads: never cartItems' prices or other money. */
const LIST_FIELDS =
  "_id ticketId workspaceId frontlinerId frontlinerEmail frontlinerName managerEmail managerName status adminState stage createdAt updatedAt " +
  "cartItems.type project.code project.name project.leadName project.projectId meta.revoked meta.travelDesk meta.adminAssigned.agentName " +
  "workflow.currentStep workflow.steps workflow.purpose workflow.travelDesk.adminEmails history.action history.at history.userEmail history.userName history.actorName history.by";

/** IST calendar day "YYYY-MM-DD" → the instant it starts (end = next day's start). */
function istDayStart(day: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const d = new Date(`${day}T00:00:00+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function listFilterOf(workspaceId: mongoose.Types.ObjectId, f: ReportFilters): AnyObj {
  const q: AnyObj = { workspaceId };
  const from = f.from ? istDayStart(f.from) : null;
  const toStart = f.to ? istDayStart(f.to) : null;
  if (from || toStart) {
    q.createdAt = {};
    if (from) q.createdAt.$gte = from;
    if (toStart) q.createdAt.$lt = new Date(toStart.getTime() + 86400000);
  }
  if (f.project && mongoose.isValidObjectId(f.project)) q["project.projectId"] = new mongoose.Types.ObjectId(f.project);
  return q;
}

/** Person filter: requester, any step assignee, a desk person, or anyone who acted (name or email, case-insensitive). */
export function involves(ar: AnyObj, names: Map<string, string>, person: string): boolean {
  const p = lower(person);
  if (!p) return true;
  const hay: string[] = [lower(ar?.frontlinerEmail), lower(ar?.frontlinerName), lower(names.get(lower(ar?.frontlinerEmail)))];
  // A step's people only once it reached them; the desk people only once the request reached the desk.
  for (const s of steps(ar)) {
    if (!s?.routedAt) continue;
    for (const a of Array.isArray(s?.assignees) ? s.assignees : []) hay.push(lower(a?.email), lower(a?.name), lower(names.get(lower(a?.email))));
  }
  if (ar?.meta?.travelDesk?.since) for (const e of ar?.workflow?.travelDesk?.adminEmails || []) hay.push(lower(e), lower(names.get(lower(e))));
  for (const h of hist(ar)) hay.push(lower(h?.userEmail), lower(h?.userName), lower(h?.actorName));
  return hay.some((v) => v && v.includes(p));
}

export async function reportRows(workspaceId: mongoose.Types.ObjectId, f: ReportFilters, viewer: Viewer, now = new Date()) {
  const docs: AnyObj[] = await ApprovalRequest.find(listFilterOf(workspaceId, f))
    .select(LIST_FIELDS)
    .sort({ createdAt: -1 })
    .limit(REPORT_ROW_CAP + 1)
    .lean()
    .exec();
  const truncated = docs.length > REPORT_ROW_CAP;
  const list = docs.slice(0, REPORT_ROW_CAP);
  const names = await userNames(list.flatMap(peopleKeysOf));
  let rows = list.filter((ar) => involves(ar, names, str(f.person))).map((ar) => rowOf(ar, names, viewer, now));
  if (f.status && (STATUS_LABEL as AnyObj)[f.status]) rows = rows.filter((r) => r.status.key === f.status);
  return { rows, truncated };
}

/* ───────────────────────── the trail ───────────────────────── */

const ACTION_LABEL: Record<string, string> = {
  submitted: "Submitted",
  edited: "Edited",
  approved: "Approved",
  email_approved: "Approved (email link)",
  declined: "Declined",
  email_declined: "Declined (email link)",
  clarification_requested: "Question asked",
  email_clarification_requested: "Question asked (email link)",
  clarification_replied: "Requester replied",
  resubmitted: "Resubmitted",
  revoked: "Withdrawn by requester",
  auto_approved: "Auto-approved",
  booking_started: "Booking started",
  admin_under_process: "Booking started",
  admin_on_hold: "On hold with Plumtrips",
  admin_cancelled: "Cancelled",
  admin_closed: "Closed without booking",
  admin_done: "Booked by Plumtrips",
  admin_assigned: "Assigned to Plumtrips travel desk",
  admin_auto_assigned: "Assigned to an agent (automatic)",
  admin_reassigned: "Reassigned to another agent",
  admin_unassigned: "Unassigned",
  resend_email: "Approval email resent",
  project_selected: "Project chosen",
  passed_to_lead: "Passed to another project lead",
  email_passed_to_lead: "Passed to another project lead (email link)",
  travel_desk_waiting: "Waiting for the travel desk",
  travel_desk_sent: "Sent to Plumtrips by the travel desk",
  email_travel_desk_sent: "Sent to Plumtrips by the travel desk (email link)",
  travel_desk_split: "Split by the travel desk",
  email_travel_desk_split: "Split by the travel desk (email link)",
  travel_desk_booked: "Booked by the travel desk",
  email_travel_desk_booked: "Booked by the travel desk (email link)",
  travel_desk_people_changed: "Travel desk people changed",
};
export const actionLabel = (a: string) => ACTION_LABEL[a] || (a ? (a.charAt(0).toUpperCase() + a.slice(1)).replace(/_/g, " ") : "");

export type TrailEvent = { at: string | null; kind: "action" | "routed" | "desk" | "clarification" | "email"; label: string; who: string; comment: string; document?: string };
export type TrailEmail = { at: string | null; event: string; label: string; to: string[]; cc: string[]; subject: string; status: string; error?: string };

const EMAIL_LABEL = (event: string) => str((APPROVAL_EMAIL_MAP as AnyObj)[event]?.label) || actionLabel(event);

/** Emails for the trail: customers see customer-audience mail to their own people only. */
export function emailsFor(rows: AnyObj[], viewer: Viewer): TrailEmail[] {
  const out: TrailEmail[] = [];
  for (const r of rows) {
    const audience = str(r?.audience) || "staff";
    if (!viewer.staff && audience !== "customer") continue;
    const keep = (list: any) => (Array.isArray(list) ? list.map(lower).filter((e: string) => e && (viewer.staff || !isStaffEmail(e))) : []);
    const to = keep(r?.to);
    const cc = keep(r?.cc);
    if (!viewer.staff && !to.length && !cc.length) continue;
    const status = str(r?.status).toUpperCase();
    out.push({
      at: iso(at(r?.sentAt) || at(r?.failedAt) || at(r?.queuedAt)),
      event: str(r?.event),
      label: EMAIL_LABEL(str(r?.event)),
      to,
      cc,
      subject: clean(r?.subject, 300),
      status: status === "SENT" ? "Sent" : status === "FAILED" ? "Failed" : "Pending",
      ...(viewer.staff && str(r?.lastError) ? { error: clean(r.lastError, 300) } : {}),
    });
  }
  return out;
}

const HIDDEN_FOR_CUSTOMER = (a: string) => STAFF_ONLY_HISTORY_ACTIONS.has(a) || CUSTOMER_HIDDEN_ACTIONS.has(a);

export async function trailOf(ar: AnyObj, viewer: Viewer, names: Map<string, string>): Promise<{ events: TrailEvent[]; emails: TrailEmail[] }> {
  const events: TrailEvent[] = [];
  // History rows, names resolved in one lookup (never an id).
  const rows = hist(ar)
    .filter((h) => h && str(h.action))
    .filter((h) => viewer.staff || !HIDDEN_FOR_CUSTOMER(str(h.action)))
    .map((h) => ({ action: str(h.action), at: h.at, by: h.by, userEmail: h.userEmail, userName: h.userName, actorId: h.actorId, actorName: h.actorName, actorKind: h.actorKind, comment: h.comment, assigneeName: h.assigneeName }));
  try {
    await resolveActors(rows);
  } catch {
    for (const r of rows) r.actorName = str(r.actorName) || str(r.userName) || "Unknown user";
  }
  let sawDeskWaiting = false;
  for (const h of rows) {
    const action = h.action;
    if (action === "travel_desk_waiting") sawDeskWaiting = true;
    let who = str(h.actorName);
    if (!viewer.staff && h.actorKind === "staff") who = TRAVEL_DESK_NAME;
    let comment = "";
    let document: string | undefined;
    if (action === "admin_assigned" && !viewer.staff) {
      // Customers learn only that it was assigned (approvals.security.ts).
      who = TRAVEL_DESK_NAME;
    } else {
      const plain = plainActivity(h.comment);
      comment = clean(plain.text);
      if (plain.documentName) document = clean(plain.documentName, 200);
      if (viewer.staff && str(h.assigneeName) && /assign/.test(action)) comment = [comment, `Agent: ${str(h.assigneeName)}`].filter(Boolean).join(" — ");
    }
    events.push({ at: iso(at(h.at)), kind: "action", label: actionLabel(action), who: clean(who, 200), comment, ...(document ? { document } : {}) });
  }
  // Step routing (G2): when each approval step reached its people.
  for (const s of approverSteps(ar)) {
    const when = at(s?.routedAt);
    if (!when) continue;
    const who = (Array.isArray(s?.assignees) ? s.assignees : []).map((a: AnyObj) => nameOf(names, a?.email, str(a?.name))).join(", ");
    const note = str(s?.routingNote);
    events.push({ at: iso(when), kind: "routed", label: `Sent for approval: ${clean(s?.label, 120) || "Approval"}`, who: clean(who, 500), comment: clean(note, 300) });
  }
  // Desk arrival on requests from before the desk-arrival history row (§28 A).
  const since = at(ar?.meta?.travelDesk?.since);
  if (since && !sawDeskWaiting) {
    const desk = (ar?.workflow?.travelDesk?.adminEmails || []).map((e: string) => nameOf(names, e)).join(", ");
    events.push({ at: iso(since), kind: "desk", label: "Waiting for the travel desk", who: clean(desk, 500), comment: "" });
  }
  // Clarification texts (the question and the reply themselves).
  for (const c of Array.isArray(ar?.clarifications) ? ar.clarifications : []) {
    const kind = str(c?.kind) === "reply" ? "Reply" : "Question";
    events.push({ at: iso(at(c?.at)), kind: "clarification", label: kind, who: clean(str(c?.byName) || nameOf(names, str(c?.byEmail)), 200), comment: clean(c?.text) });
  }
  const logRows: AnyObj[] = await RequestEmailLog.find({ workspaceId: ar.workspaceId, requestId: ar._id })
    .select("event audience to cc subject status sentAt failedAt queuedAt lastError")
    .sort({ queuedAt: 1 })
    .lean()
    .exec();
  const emails = emailsFor(logRows, viewer);
  for (const e of emails) {
    events.push({ at: e.at, kind: "email", label: `Email: ${e.label}`, who: [...e.to, ...e.cc].join(", "), comment: e.status === "Sent" ? "" : e.status });
  }
  // A step is routed a few ms before the history row of the action that routed it
  // ("Submitted", "Approved") is written: show it just after that action.
  const t = (e: TrailEvent) => (e.at ? Date.parse(e.at) : 0);
  const sortAt = new Map<TrailEvent, number>();
  for (const e of events) {
    let k = t(e);
    if (e.kind === "routed") {
      const cause = events.find((x) => x.kind === "action" && t(x) >= k && t(x) - k <= 2000);
      if (cause) k = t(cause) + 0.5;
    }
    sortAt.set(e, k);
  }
  events.sort((a, b) => sortAt.get(a)! - sortAt.get(b)!);
  return { events, emails };
}

/** One request's report row plus its trail, inside the given workspace only. */
export async function requestTrail(workspaceId: mongoose.Types.ObjectId, id: string, viewer: Viewer, now = new Date()) {
  if (!mongoose.isValidObjectId(id)) return null;
  const ar: AnyObj | null = await ApprovalRequest.findOne({ _id: id, workspaceId })
    .select(`${LIST_FIELDS} clarifications history.comment history.actorId history.actorKind history.assigneeName`)
    .lean()
    .exec();
  if (!ar) return null;
  const names = await userNames([...peopleKeysOf(ar), ...(ar.clarifications || []).map((c: AnyObj) => lower(c?.byEmail))]);
  const row = rowOf(ar, names, viewer, now);
  const { events, emails } = await trailOf(ar, viewer, names);
  return { request: row, events, emails };
}

/* ───────────────────────── Excel ───────────────────────── */

const fmtIst = (v: string | null) =>
  v ? new Date(v).toLocaleString("en-GB", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "";

export async function reportWorkbook(workspaceId: mongoose.Types.ObjectId, f: ReportFilters, viewer: Viewer, now = new Date()) {
  const { rows, truncated } = await reportRows(workspaceId, f, viewer, now);
  const wb = new ExcelJS.Workbook();
  wb.creator = "Plumtrips";
  const req = wb.addWorksheet("Requests");
  req.columns = [
    { header: "Request", key: "code", width: 16 },
    { header: "Requester", key: "requester", width: 24 },
    { header: "Project", key: "project", width: 28 },
    { header: "Project lead", key: "lead", width: 20 },
    { header: "Purpose", key: "purpose", width: 30 },
    { header: "Services", key: "services", width: 18 },
    { header: "Status", key: "status", width: 20 },
    { header: "Current step", key: "step", width: 18 },
    { header: "Pending with", key: "pending", width: 30 },
    { header: "Created (IST)", key: "created", width: 20 },
    { header: "Approved (IST)", key: "approved", width: 20 },
    { header: "Sent to travel desk (IST)", key: "desk", width: 22 },
    { header: "Booked (IST)", key: "booked", width: 20 },
    { header: "Time per step", key: "timings", width: 50 },
    { header: "Total time", key: "elapsed", width: 12 },
  ];
  for (const r of rows) {
    req.addRow({
      code: r.code,
      requester: r.requester.name,
      project: r.project ? [r.project.code, r.project.name].filter(Boolean).join(" — ") : "",
      lead: r.lead,
      purpose: r.purpose,
      services: r.services.join(", "),
      status: r.status.label,
      step: r.currentStep,
      pending: r.pendingWith === "—" ? "" : r.pendingWith,
      created: fmtIst(r.dates.created),
      approved: fmtIst(r.dates.approved),
      desk: fmtIst(r.dates.sentToDesk),
      booked: fmtIst(r.dates.booked),
      timings: r.timings.filter((t) => t.label !== "Total").map((t) => `${t.label}: ${t.text}${t.open ? " (so far)" : ""}`).join("; "),
      elapsed: r.elapsed,
    });
  }
  if (truncated) req.addRow({ code: `Only the newest ${REPORT_ROW_CAP} requests are included: narrow the dates for the rest.` });
  req.getRow(1).font = { bold: true };
  req.views = [{ state: "frozen", ySplit: 1 }];

  const trail = wb.addWorksheet("Trail");
  trail.columns = [
    { header: "Request", key: "code", width: 16 },
    { header: "When (IST)", key: "at", width: 20 },
    { header: "What", key: "label", width: 40 },
    { header: "Who", key: "who", width: 30 },
    { header: "Comment", key: "comment", width: 60 },
  ];
  const mail = wb.addWorksheet("Emails");
  mail.columns = [
    { header: "Request", key: "code", width: 16 },
    { header: "When (IST)", key: "at", width: 20 },
    { header: "Email", key: "label", width: 40 },
    { header: "To", key: "to", width: 40 },
    { header: "Cc", key: "cc", width: 30 },
    { header: "Status", key: "status", width: 10 },
  ];
  // The trail per request: one query per request keeps each one workspace-scoped.
  for (const r of rows) {
    const t = await requestTrail(workspaceId, r.id, viewer, now);
    if (!t) continue;
    for (const e of t.events.filter((x) => x.kind !== "email")) trail.addRow({ code: r.code, at: fmtIst(e.at), label: e.label, who: e.who, comment: [e.comment, e.document ? `Document: ${e.document}` : ""].filter(Boolean).join(" — ") });
    for (const e of t.emails) mail.addRow({ code: r.code, at: fmtIst(e.at), label: e.label, to: e.to.join(", "), cc: e.cc.join(", "), status: e.status });
  }
  for (const ws of [trail, mail]) {
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: "frozen", ySplit: 1 }];
  }
  return { buffer: Buffer.from(await wb.xlsx.writeBuffer()), rows: rows.length, truncated };
}
