// apps/backend/src/services/approvalEmails/dispatch.ts
//
// notifyApproval(event, ctx): the only way the approval flows send email.
// Recipients come from the email map (map.ts) — roles resolved against the
// request as it is NOW — then the map-wide rules are applied (excluded roles,
// the actor, deactivated people, one copy per person), the recipients become
// people (events.ts resolvePeople), and each channel delivers the event: today
// email only (channels/email.ts: templates.ts + the outbox, which tries at
// once and retries a failure). The event layer (who, why, which actions) is
// channel-free, so WhatsApp plugs in later beside email (§24.7 item 2).
import { DISABLE_EMAILS } from "../../routes/approvals.security.js";
import { DESK_EMAIL } from "../actorNames.js";
import {
  activeLeaderEmails,
  inactiveEmails,
  proposalDeciders,
  proposalOpsEmails,
  requestDeciders,
  workspaceOf,
} from "../approvalDeciders.js";
import type { OutboxResult } from "../emailOutbox.js";
import type { MailAttachment } from "../../utils/mailer.js";
import { APPROVAL_EMAIL_MAP, type ApprovalEmailEvent, type EmailEventSpec, type EmailRole } from "./map.js";
import type { EmailCtx } from "./templates.js";
import { resolvePeople } from "./events.js";
import { deliverEmail } from "./channels/email.js";
import { isPartnerLeadCase, PARTNER_INTAKE_EMAIL } from "../partnerLeadCase.js";
import { hasWorkflow, linkRecipients } from "../approvalWorkflow/engine.js";
import { activeWorkflowFor } from "../approvalWorkflow/store.js";
import { eventEnabled } from "../approvalWorkflow/sender.js";

/** The WATCHING steps' people whose step lists this event (D9). */
function watchersFor(ar: AnyObj, event: string | undefined): string[] {
  if (!hasWorkflow(ar) || !event) return [];
  const out: string[] = [];
  for (const s of ar.workflow.steps || []) {
    if (s?.role !== "WATCHER" || s?.status !== "WATCHING") continue;
    if (!(s.watcherEvents || []).includes(event)) continue;
    for (const a of s.assignees || []) out.push(norm(a?.email));
  }
  return out;
}

type AnyObj = Record<string, any>;
const norm = (v: any) => String(v ?? "").trim().toLowerCase();

export type NotifyOpts = {
  /** `s3Key` attachments are read from S3 at send time (services/emailOutbox.ts). */
  attachments?: Array<MailAttachment & { s3Key?: string }>;
  /** History rows for the request: pushed only once the send succeeds / finally fails. */
  onSent?: AnyObj | null;
  onFailed?: AnyObj | null;
};

export type NotifyResult = {
  to: string[];
  cc: string[];
  results: OutboxResult[];
  /** True when every email of the event reached SMTP on the first try. */
  delivered: boolean;
  skipped?: "disabled" | "no-trigger" | "no-recipients" | "off-in-workflow";
};

async function resolveRole(role: EmailRole, spec: EmailEventSpec, ctx: EmailCtx, cache: Map<string, string[]>): Promise<string[]> {
  const ar = ctx.ar || {};
  const key = role === "deciders" ? `deciders:${spec.decidersOf || "request"}` : role;
  if (cache.has(key)) return cache.get(key)!;
  let out: string[] = [];
  switch (role) {
    case "requester":
      out = [norm(ar.frontlinerEmail)];
      break;
    case "approver":
      out = [norm(ar.managerEmail)];
      break;
    case "leaders":
      out = await activeLeaderEmails(await workspaceOf(ar), ar);
      break;
    case "deciders":
      out = spec.decidersOf === "proposal" ? await proposalDeciders(ar) : await requestDeciders(ar);
      break;
    case "asker":
      out = [norm(ctx.asker)];
      break;
    case "agent":
      out = [norm(ctx.agent?.email || ar?.meta?.adminAssigned?.agentEmail)];
      break;
    case "proposalStaff":
      out = proposalOpsEmails(ctx.proposal || {});
      break;
    case "desk":
      out = [norm(DESK_EMAIL)];
      break;
    case "watchers":
      out = watchersFor(ar, ctx.watcherEvent);
      break;
    case "travelAdmins":
      out = hasWorkflow(ar) ? (ar.workflow.travelAdminEmails || []).map(norm) : [];
      break;
    case "closureWatchers":
      // Booking done / documents ready: the watchers who follow the request to the end (§24.3 c).
      out = watchersFor(ar, "booking_done");
      break;
    case "deskAdmins":
      // Only for travel-desk moments (ctx.toDesk): never a request the travel admins never had.
      out = ctx.toDesk && hasWorkflow(ar) && ar.workflow.travelDesk?.enabled ? (ar.workflow.travelDesk.adminEmails || []).map(norm) : [];
      break;
    case "pendingApprover":
      out = hasWorkflow(ar) && ctx.wasPending ? [norm(ar.managerEmail)] : [];
      break;
    case "reportingManager":
      // The reporting-manager watcher step's people (§8 pass to another lead), whatever events it lists.
      out = hasWorkflow(ar)
        ? (ar.workflow.steps || [])
            .filter((s: AnyObj) => s?.type === "REPORTING_MANAGER" && s?.role === "WATCHER" && s?.status === "WATCHING")
            .flatMap((s: AnyObj) => (s.assignees || []).map((a: AnyObj) => a?.email))
        : [];
      break;
  }
  out = out.map(norm).filter(Boolean);
  cache.set(key, out);
  return out;
}

/**
 * Partner lead cases (meta.source PARTNER_LINK): "booking done" (and a later
 * "documents ready") carries the
 * student's tickets and vouchers, so it goes to the student alone
 * (meta.partnerLead.contact.email) — never the partner's Workspace Leaders,
 * never the Partner Intake placeholder. Keyed on a field no other request has.
 */
function partnerStudentRecipients(event: ApprovalEmailEvent, ctx: EmailCtx): { to: string[]; cc: string[] } | null {
  if ((event !== "booking_done" && event !== "documents_ready") || !isPartnerLeadCase(ctx.ar)) return null;
  const student = norm(ctx.ar?.meta?.partnerLead?.contact?.email);
  return { to: student && student !== norm(PARTNER_INTAKE_EMAIL) ? [student] : [], cc: [] };
}

/** Who gets this event, after every map rule. Exported for tests and the renderer. */
export async function recipientsFor(event: ApprovalEmailEvent, ctx: EmailCtx): Promise<{ to: string[]; cc: string[] }> {
  const student = partnerStudentRecipients(event, ctx);
  if (student) return student;
  const spec: EmailEventSpec = APPROVAL_EMAIL_MAP[event];
  const cache = new Map<string, string[]>();
  const gather = async (roles: EmailRole[]) => (await Promise.all(roles.map((r) => resolveRole(r, spec, ctx, cache)))).flat();

  const excluded = new Set(await gather(spec.exclude));
  if (spec.excludeActor && ctx.actorEmail) excluded.add(norm(ctx.actorEmail));
  // Already on another email of the same moment (e.g. the closure), so no second copy.
  for (const e of ctx.alsoExclude || []) excluded.add(norm(e));
  // The Partner Intake system user requests and approves every partner lead
  // case; it is a placeholder, never a mailbox.
  excluded.add(norm(PARTNER_INTAKE_EMAIL));
  const desk = norm(DESK_EMAIL);

  const uniq = (list: string[]) => Array.from(new Set(list)).filter((e) => e && !excluded.has(e));
  let to = uniq(await gather(spec.to));
  let cc = uniq(await gather(spec.cc)).filter((e) => !to.includes(e));

  // Approval workflow (D3): a request decision LINK goes to the current step's
  // assignees only — never a Workspace Leader, a watcher or anyone else the
  // roles above named. The question's answer still reaches the step.
  if (spec.link === "decision-request" && hasWorkflow(ctx.ar)) {
    const allowed = linkRecipients(ctx.ar);
    to = to.filter((e) => allowed.includes(e));
    if (!to.length && event === "clarification_answered") to = allowed.filter((e) => !excluded.has(e));
    cc = [];
  }

  const dead = await inactiveEmails([...to, ...cc].filter((e) => e !== desk));
  to = to.filter((e) => !dead.has(e));
  cc = cc.filter((e) => !dead.has(e));
  return { to, cc };
}

export async function notifyApproval(event: ApprovalEmailEvent, ctx: EmailCtx, opts: NotifyOpts = {}): Promise<NotifyResult> {
  const spec: EmailEventSpec = APPROVAL_EMAIL_MAP[event];
  if (!spec.trigger) return { to: [], cc: [], results: [], delivered: false, skipped: "no-trigger" };
  if (DISABLE_EMAILS) return { to: [], cc: [], results: [], delivered: false, skipped: "disabled" };
  // Approval workflow: the workspace switched this FYI event off (decision-link events can't be).
  if (hasWorkflow(ctx.ar) && !eventEnabled(await activeWorkflowFor(ctx.ar.workspaceId), event)) {
    return { to: [], cc: [], results: [], delivered: false, skipped: "off-in-workflow" };
  }

  // Event layer: who hears (roles → emails, every map rule applied), then
  // the same people as Person records any channel can address.
  const { to, cc } = await recipientsFor(event, ctx);
  if (!to.length) return { to, cc, results: [], delivered: false, skipped: "no-recipients" };
  const people = new Map((await resolvePeople([...to, ...cc])).map((p) => [p.email, p]));
  const asPeople = (list: string[]) => list.map((e) => people.get(e) || { email: e, userId: "", name: "", waId: "" });

  // Channel layer: email for everyone today (channelsFor); WhatsApp later.
  const results: OutboxResult[] = await deliverEmail({
    event,
    spec,
    ctx,
    to: asPeople(to),
    cc: asPeople(cc),
    attachments: opts.attachments,
    onSent: opts.onSent,
    onFailed: opts.onFailed,
  });
  return { to, cc, results, delivered: results.every((r) => r.ok) };
}

/** Fire an event without letting a mail or lookup problem fail the caller. */
export async function notifySafely(event: ApprovalEmailEvent, ctx: EmailCtx, opts: NotifyOpts = {}): Promise<NotifyResult | null> {
  try {
    return await notifyApproval(event, ctx, opts);
  } catch (err: any) {
    console.error("[approval-emails] notify failed", { event, requestId: String(ctx.ar?._id || ""), error: err?.message });
    return null;
  }
}
