// apps/backend/src/services/approvalEmails/templates.ts
//
// Subject + HTML for every event in the email map (map.ts). Pure: no
// database, no sending — services/approvalEmails/dispatch.ts resolves the
// recipients, and src/scripts/render-approval-emails.ts renders every event to
// files for review.
//
// Every email is the one layout (layout.ts) in the same order — header, hero,
// summary strip, trip summary, note, itinerary, buttons, expiry box, footer —
// so each template below only says WHAT goes in it.
//
// Customer-facing output is price-free (stripPriceText on all free text),
// HTML-escaped, names people (never ids) and shows staff as "Plumtrips Travel
// Desk". Each email with decision links states when they expire.
import type { MailKind } from "../../utils/mailer.js";
import { stripPriceText } from "../../routes/approvals.security.js";
import { escapeHtml, sanitizeAdminCommentForEmail } from "../../routes/approvals.email.js";
import { TRAVEL_DESK_NAME } from "../actorNames.js";
import {
  caseCode,
  decisionLinkUrl,
  deciderInboxUrl,
  deciderProposalsUrl,
  linkExpiryText,
  myRequestsUrl,
  proposalViewUrl,
  staffCaseUrl,
} from "./links.js";
import {
  buttonGroup,
  card,
  expiryBox,
  factsGrid,
  itinerary,
  noteBox,
  requestHeading,
  renderLayout,
  sectionLabel,
  summaryStrip,
  type Fact,
  type Hero,
  type ItineraryRow,
} from "./layout.js";
import { safe, serviceOf, SERVICE_LABEL, tripModel, type TripModel } from "./tripModel.js";
import { isPartnerLeadCase } from "../partnerLeadCase.js";
import type { ApprovalEmailEvent } from "./map.js";
import { hasWorkflow, stepClaim } from "../approvalWorkflow/engine.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();

export type ProposalDecision = "APPROVED" | "DECLINED" | "CHANGES_REQUESTED";

/** Everything a template may need. Only `ar` is always present. */
export type EmailCtx = {
  /** The ApprovalRequest (lean object or document). */
  ar: AnyObj;
  proposal?: AnyObj | null;
  /** Who acted — dropped from FYI recipients. Empty when ops recorded it on behalf. */
  actorEmail?: string;
  /** The name customers see for whoever acted (already TRAVEL_DESK_NAME for staff). */
  actorName?: string;
  /** Decline reason, question, change note… (free text, customer-visible). */
  reason?: string;
  decision?: ProposalDecision;
  /** request_reminder / proposal_reminder: 1, 2 or 3. */
  reminderNo?: number;
  /** clarification_answered: who asked (the reply goes back to them). */
  asker?: string;
  question?: string;
  reply?: string;
  edited?: boolean;
  /** ops_new_case: who auto-allocation assigned it to, if anyone. */
  assignedToName?: string;
  /** case_assigned */
  agent?: { name: string; email: string };
  assignWhy?: string;
  assignNote?: string;
  /** One line per item (route and dates), for staff emails. */
  tripLines?: string[];
  /** booking_done, documents_ready */
  doneComment?: string;
  attachmentNames?: string[];
  /** email_send_failed_alert */
  failure?: { event: string; subject: string; to: string[]; cc: string[]; attempts: number; error: string };
  /** For a stable "expires by" line in rendered samples. */
  now?: Date;
  /** Approval workflow: a Workspace Leader decided instead of the step's approver (D3). */
  override?: { reason: string; stepLabel: string };
  /** request_step_pending: the step that was just approved. */
  stepLabel?: string;
  /** request_watcher_fyi: which moment this is (D9, D13). */
  watcherEvent?: "submitted" | "approved" | "declined" | "sent_to_plumtrips" | "booking_done" | "withdrawn" | "cancelled";
  /** travel_desk_pending: one-time action links for this recipient (P6 ActionToken), when issued. */
  deskLinks?: Record<string, { send: string; booked: string }>;
  /** request_withdrawn / request_cancelled_fyi: the request was still waiting for a decision (D13). */
  wasPending?: boolean;
  /** A travel-desk moment (§24.3 b): the request's travel admins (role deskAdmins) are addressed. */
  toDesk?: boolean;
  /** People already on another email of this moment (e.g. the closure): never sent this one too. */
  alsoExclude?: string[];
  /**
   * The workspace person this email is from under sender mode ACTOR, when it
   * is not `actorEmail` (which also drops them from the recipients). Unset:
   * actorEmail, else the requester for the events the requester caused.
   */
  sender?: { name: string; email: string } | null;
  /** request_passed_to_lead / request_passed_fyi: the lead(s) the request was with before. */
  passedFrom?: string;
  /** booking_done (§25 B): who booked what, one row per requested service (opt-in requests only). */
  serviceRows?: Array<{ label: string; text: string }>;
  /**
   * documents_ready / booking_done, a request with several services
   * (completion ALL_SERVICES_BOOKED): the service(s) just booked and `done`
   * of `total` booked; `remaining` still to book (empty once all are booked).
   */
  serviceProgress?: { booked: string[]; done: number; total: number; remaining: string[] };
};

export type Rendered = { subject: string; html: string; kind: MailKind };

const customerName = (ar: AnyObj) => str(ar?.customerName) || "your company";
const requesterName = (ar: AnyObj) => str(ar?.frontlinerName) || str(ar?.frontlinerEmail).split("@")[0] || "the requester";

/* ───────────────────────── shared pieces ───────────────────────── */

/** "trip to Mumbai", "forex request", "event in Goa" — escaped. */
function thing(t: TripModel): string {
  if (!t.destination) return escapeHtml(t.noun);
  if (t.noun === "trip") return `trip to ${safe(t.destination)}`;
  if (t.noun === "event") return `event in ${safe(t.destination)}`;
  return escapeHtml(t.noun);
}
/** "Asha Rao's trip" — escaped. */
const theirs = (ar: AnyObj, t: TripModel) => `${safe(requesterName(ar))}'s ${escapeHtml(t.noun)}`;
/** "Your trip to Mumbai" — escaped. */
const yours = (t: TripModel) => `Your ${thing(t)}`;

function strip(ar: AnyObj, t: TripModel) {
  return summaryStrip([
    { icon: "i-workspace.png", label: "Workspace", value: safe(customerName(ar)) },
    { icon: "i-user.png", label: "Requested by", value: safe(requesterName(ar)) },
    { icon: "i-items.png", label: "Items", value: t.itemsLabel },
  ]);
}

const requestNote = (ar: AnyObj) => noteBox("Request note", safe(ar?.comments));

function viewButton(href: string) {
  return buttonGroup({ label: "View request", href });
}

/** Standard body: strip, trip summary, notes, itinerary, then whatever comes after. */
function body(ar: AnyObj, t: TripModel, href: string, opts: { notes?: string[]; after?: string[]; itineraryRows?: ItineraryRow[]; itineraryLabel?: string } = {}) {
  return [
    strip(ar, t),
    // No items: the request number still shows, in its own heading.
    t.summaryHtml || card(requestHeading("Request", caseCode(ar))),
    ...(opts.notes || []),
    itinerary(opts.itineraryRows || t.itinerary, href, opts.itineraryLabel),
    ...(opts.after || []),
  ];
}

function doc(opts: { title: string; preheader: string; hero: Hero; blocks: string[]; staff?: boolean }) {
  return renderLayout({
    title: opts.title,
    preheader: opts.preheader,
    hero: opts.hero,
    blocks: opts.blocks,
    footer: opts.staff ? "staff" : "customer",
  });
}

/** A titled card of label / value facts (staff case details, the failure alert). */
function factsCard(label: string, facts: Fact[]) {
  return card(`${sectionLabel(escapeHtml(label))}<div style="height:6px;line-height:6px;font-size:0;">&nbsp;</div>${factsGrid(facts)}`);
}

/* ───────────────────────── request phase ───────────────────────── */

function approverRequestHtml(event: ApprovalEmailEvent, ctx: EmailCtx, recipient: string): string {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const id = String(ar?._id || "");
  const who = safe(requesterName(ar));
  // Workflow requests: every link is bound to the step it decides.
  const step = stepClaim(ar);
  const approveUrl = decisionLinkUrl("request", id, recipient, null, "approve", step);

  const hero: Hero =
    event === "request_step_pending"
      ? { badge: "Approval needed", tone: "orange", headline: `${theirs(ar, t)} needs your approval`, instruction: `${safe(ctx.actorName) || "The previous approver"} approved the ${escapeHtml(str(ctx.stepLabel).toLowerCase() || "previous step")}${ctx.override ? " (Workspace Leader override)" : ""}. It now needs your decision.` }
      : event === "request_reminder"
      ? { badge: `Reminder ${ctx.reminderNo || 1} of 3`, tone: "orange", headline: `${theirs(ar, t)} is still waiting for your approval`, instruction: "Please approve, decline or ask a question below." }
      : event === "request_resubmitted"
      ? { badge: "Resubmitted", tone: "orange", headline: `${theirs(ar, t)} is back for your approval`, instruction: `${who} edited and resubmitted it after it was declined.` }
      : event === "clarification_answered"
      ? { badge: "Approval needed", tone: "orange", headline: `${who} answered your question`, instruction: `Review the reply${ctx.edited ? " and the edited request" : ""}, then approve, decline or ask again.` }
      : event === "request_resent"
      ? { badge: "Approval needed", tone: "orange", headline: `${theirs(ar, t)} needs your approval`, instruction: `${who} sent this request to you again. Please review it and take action.` }
      : event === "request_passed_to_lead"
      ? { badge: "Passed to you", tone: "orange", headline: `${theirs(ar, t)} needs your approval`, instruction: `${safe(ctx.actorName) || "A project lead"} passed it to you as a lead of this project. Please review it and take action.` }
      : { badge: "Approval needed", tone: "orange", headline: `${theirs(ar, t)} needs your approval`, instruction: "Please review the details below and take action." };

  const notes =
    event === "clarification_answered"
      ? [noteBox("Your question", safe(ctx.question)), noteBox(`${requesterName(ar)}'s reply${ctx.edited ? " (request edited)" : ""}`, safe(ctx.reply)), ...purposeNotes(ar)]
      : [requestNote(ar), ...routingNotes(ar), ...purposeNotes(ar), ...(event === "request_step_pending" ? overrideNotes(ctx) : [])];

  const buttons = approveUrl
    ? buttonGroup({ label: "Approve request", href: approveUrl, glyph: "&#10003;" }, [
        { label: "Decline", href: decisionLinkUrl("request", id, recipient, null, "decline", step), style: "danger", glyph: "&#10005;" },
        { label: "Ask a question", href: decisionLinkUrl("request", id, recipient, null, "clarify", step), style: "warn" },
      ])
    : buttonGroup({ label: "Open Plumbox to decide", href: deciderInboxUrl() });

  return doc({
    title: "Approval needed",
    preheader: `${requesterName(ar)}'s travel request needs your decision — approve, decline or ask a question.`,
    hero,
    blocks: body(ar, t, deciderInboxUrl(), { notes, after: [buttons, approveUrl ? expiryBox(linkExpiryText(ctx.now)) : ""] }),
  });
}

function submitConfirmationHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const approver = str(ar?.managerName) && str(ar?.managerName) !== "Approver" ? str(ar.managerName) : "your approver";
  return doc({
    title: "Request received",
    preheader: `Your travel request ${caseCode(ar)} is with ${approver} for approval.`,
    hero: {
      badge: "Submitted",
      tone: "blue",
      headline: `${yours(t)} has been sent for approval`,
      instruction: hasWorkflow(ar)
        ? `It's with ${safe(approver)} now. We'll email you as soon as it's decided.`
        : `It's with ${safe(approver)} now; a Workspace Leader may also decide. We'll email you as soon as it's decided.`,
    },
    blocks: body(ar, t, myRequestsUrl(), { notes: [requestNote(ar), ...purposeNotes(ar)], after: [viewButton(myRequestsUrl())] }),
  });
}

function autoApprovedHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const direct = ar?.meta?.travelFlow === "APPROVAL_DIRECT";
  return doc({
    title: "Request approved",
    preheader: `Your travel request ${caseCode(ar)} is approved.`,
    hero: {
      badge: "Auto-approved",
      tone: "blue",
      headline: `${yours(t)} is approved`,
      instruction: `As a Workspace Leader, nobody else needs to approve it. The ${TRAVEL_DESK_NAME} will now ${direct ? "book it" : "prepare a proposal for you"}.`,
    },
    blocks: body(ar, t, myRequestsUrl(), { after: [viewButton(myRequestsUrl())] }),
  });
}

function requestApprovedHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const direct = ar?.meta?.travelFlow === "APPROVAL_DIRECT";
  const by = safe(ctx.actorName) || "Your approver";
  return doc({
    title: "Request approved",
    preheader: `Your travel request ${caseCode(ar)} was approved.`,
    hero: {
      badge: "Approved",
      tone: "green",
      headline: `${yours(t)} is approved`,
      instruction: `${by} approved it${ctx.override ? " (Workspace Leader override)" : ""}. ${
        str(ar?.adminState) === "client_desk"
          ? "Your company's travel desk will now book it, or send it to Plumtrips to book."
          : `The ${TRAVEL_DESK_NAME} will now ${direct ? "book it" : "prepare a proposal for you"}.`
      }`,
    },
    blocks: body(ar, t, myRequestsUrl(), { notes: [...overrideNotes(ctx), ...projectNotes(ar)], after: [viewButton(myRequestsUrl())] }),
  });
}

/** D3: a Workspace Leader decided instead of the step's approver — always said, with the reason. */
function overrideNotes(ctx: EmailCtx): string[] {
  if (!ctx.override) return [];
  return [noteBox(`Workspace Leader override (instead of the ${str(ctx.override.stepLabel).toLowerCase() || "approver"})`, safe(ctx.override.reason))];
}

function requestDeclinedHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const by = safe(ctx.actorName) || "Your approver";
  return doc({
    title: "Request declined",
    preheader: `Your travel request ${caseCode(ar)} was declined.`,
    hero: {
      badge: "Declined",
      tone: "red",
      headline: `${yours(t)} was declined`,
      instruction: `${by} declined it${ctx.override ? " (Workspace Leader override)" : ""}. You can edit and resubmit it from My Requests.`,
    },
    blocks: body(ar, t, myRequestsUrl(), {
      notes: [...(ctx.override ? overrideNotes(ctx) : [noteBox("Reason", safe(ctx.reason))]), ...projectNotes(ar)],
      after: [viewButton(myRequestsUrl())],
    }),
  });
}

function clarificationAskedHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const by = safe(ctx.actorName) || "Your approver";
  return doc({
    title: "A question about your request",
    preheader: `${str(ctx.actorName) || "Your approver"} needs more information before deciding.`,
    hero: {
      badge: "Needs your reply",
      tone: "orange",
      headline: `${by} has a question about your ${escapeHtml(t.noun)}`,
      instruction: "Reply from My Requests — you can also edit the request first. Your reply goes back to whoever asked.",
    },
    blocks: body(ar, t, myRequestsUrl(), { notes: [noteBox("Question", safe(ctx.reason)), ...projectNotes(ar)], after: [viewButton(myRequestsUrl())] }),
  });
}

/** FYI to the other deciders: request approved/declined, or a proposal decision. */
function decisionFyiHtml(event: ApprovalEmailEvent, ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const isProposal = event === "proposal_decision_fyi";
  const outcome: "approved" | "declined" | "changes" =
    isProposal ? (ctx.decision === "APPROVED" ? "approved" : ctx.decision === "DECLINED" ? "declined" : "changes") : event === "request_approved_fyi" ? "approved" : "declined";
  const subject = isProposal ? `${theirs(ar, t)} proposal` : theirs(ar, t);
  const headline =
    outcome === "approved" ? `${subject} was approved` : outcome === "declined" ? `${subject} was declined` : `${subject} was sent back for changes`;
  const by = safe(ctx.actorName) || "An approver";
  const href = isProposal ? deciderProposalsUrl() : deciderInboxUrl();
  return doc({
    title: isProposal ? "Proposal decided" : "Request decided",
    preheader: `${str(ctx.actorName) || "An approver"} decided ${caseCode(ar)}. No action is needed from you.`,
    hero: {
      badge: outcome === "approved" ? "Approved" : outcome === "declined" ? "Declined" : "Changes requested",
      tone: outcome === "approved" ? "green" : outcome === "declined" ? "red" : "blue",
      headline,
      instruction: `Decided by ${by}${ctx.override ? " (Workspace Leader override)" : ""}. No action is needed from you.`,
    },
    blocks: body(ar, t, href, {
      notes: [...(ctx.override ? overrideNotes(ctx) : [noteBox("Note", safe(ctx.reason))]), ...(isProposal ? [] : projectNotes(ar))],
      after: [viewButton(href)],
    }),
  });
}

/**
 * Approval workflow FYI — the watcher (e.g. the reporting manager: D9) or the
 * client's travel admins (D1). Never a decision link: a watcher can view the
 * request but cannot approve or decline it.
 */
function workflowFyiHtml(event: ApprovalEmailEvent, ctx: EmailCtx, recipient = "") {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const forAdmins = event === "request_travel_admin_fyi";
  // D13: the approver who no longer needs to decide, and the travel admins of a cancelled case.
  const forApprover = event === "request_withdrawn";
  const forCancel = event === "request_cancelled_fyi";
  // §25 D: the approver hears what the travel desk sent to Plumtrips, with its edits.
  const forDeskApprover = event === "travel_desk_sent_approver";
  // §8: passed to another lead of the project — the requester and the reporting manager hear.
  const forPassed = event === "request_passed_fyi";
  const toRequester = !!recipient && str(recipient).toLowerCase() === str(ar?.frontlinerEmail).toLowerCase();
  const moment = forAdmins ? "approved" : forApprover ? "withdrawn" : forCancel ? "cancelled" : forDeskApprover ? "sent_to_plumtrips" : forPassed ? "passed" : ctx.watcherEvent || "submitted";
  const by = safe(ctx.actorName) || "the approver";
  const step = (ar?.workflow?.steps || []).find((s: AnyObj) => s?.role === "WATCHER" && s?.status === "WATCHING");
  const as = step
    ? `${safe(requesterName(ar))}'s ${escapeHtml(String(step.label || "").replace(/\s*\(FYI\)\s*$/i, "").toLowerCase())}`
    : "a watcher";
  const lines: Record<string, { badge: string; tone: Hero["tone"]; headline: string; instruction: string }> = {
    submitted: {
      badge: "For your information",
      tone: "blue",
      headline: `${theirs(ar, t)} was sent for approval`,
      instruction: `It is with ${safe(str(ar?.managerName) || "the approver")}.`,
    },
    approved: {
      badge: "Approved",
      tone: "green",
      headline: `${theirs(ar, t)} was approved`,
      instruction: `${by} approved it${ctx.override ? " (Workspace Leader override)" : ""}. ${
        str(ar?.adminState) === "client_desk" ? "It is now with your company's travel desk." : `The ${TRAVEL_DESK_NAME} will now book it.`
      }`,
    },
    sent_to_plumtrips: {
      badge: "Sent to Plumtrips",
      tone: "blue",
      headline: `${theirs(ar, t)} was sent to Plumtrips`,
      instruction: `${by} sent it from your travel desk to the ${TRAVEL_DESK_NAME}, who will book it.`,
    },
    declined: {
      badge: "Declined",
      tone: "red",
      headline: `${theirs(ar, t)} was declined`,
      instruction: `${by} declined it${ctx.override ? " (Workspace Leader override)" : ""}.`,
    },
    booking_done: {
      badge: "Booked",
      tone: "green",
      headline: `${theirs(ar, t)} is booked`,
      instruction: bookedByClient(ar) ? "Your company's travel desk booked it." : `The ${TRAVEL_DESK_NAME} has finished booking it.`,
    },
    withdrawn: {
      badge: "Withdrawn",
      tone: "red",
      headline: `${theirs(ar, t)} was withdrawn`,
      instruction: `${safe(requesterName(ar))} withdrew it before it was ${ctx.toDesk ? "booked" : "decided"}.`,
    },
    cancelled: {
      badge: "Cancelled",
      tone: "red",
      headline: `${theirs(ar, t)} was cancelled`,
      instruction: `The ${TRAVEL_DESK_NAME} cancelled it${ctx.wasPending ? " before it was decided" : ""}.`,
    },
    passed: {
      badge: "Passed to another lead",
      tone: "blue",
      headline: `${theirs(ar, t)} is now with ${safe(str(ar?.project?.leadName) || str(ar?.managerName) || "another project lead")}`,
      instruction: `${by} passed it on from ${safe(ctx.passedFrom) || "the previous lead"}.`,
    },
  };
  const l = lines[moment] || lines.submitted;
  // request_cancelled_fyi is one email per recipient: the approver it was
  // waiting on reads the approver line, the travel admins the admin line.
  const toPendingApprover = forCancel && !!ctx.wasPending && !!recipient && str(recipient).toLowerCase() === str(ar?.managerEmail).toLowerCase();
  const note = forPassed && toRequester
    ? "It still needs a decision; you will hear once it is approved or declined."
    : forDeskApprover
    ? "You approved this request. Your company's travel desk has now sent it to Plumtrips — what they added or changed is below. No action is needed."
    : forAdmins || (forCancel && !toPendingApprover)
    ? "You get this as a travel admin for your company. No action is needed."
    : forApprover && ctx.toDesk
    ? "You no longer need to book it or send it to Plumtrips."
    : forApprover || toPendingApprover
    ? "You no longer need to approve or decline it."
    : `You are copied as ${as}, for information only. You can view the request, but you cannot approve or decline it.`;
  const reasonText = str(ctx.reason);
  const notes = [
    ...(ctx.override
      ? overrideNotes(ctx)
      : moment === "declined" || ((moment === "withdrawn" || moment === "cancelled" || moment === "passed") && reasonText)
      ? [noteBox("Reason", safe(reasonText))]
      : []),
    ...notNeededNotes(ar, moment),
    ...(moment === "sent_to_plumtrips" ? deskEditNotes(ar) : []),
    ...purposeNotes(ar),
  ];
  return doc({
    title: forAdmins ? "Request approved" : forApprover ? "Request withdrawn" : forCancel ? "Request cancelled" : forPassed ? "Passed to another lead" : "For your information",
    preheader: `${caseCode(ar)}: ${l.headline.replace(/<[^>]+>/g, "")}. No action is needed from you.`,
    hero: { badge: l.badge, tone: l.tone, headline: l.headline, instruction: `${l.instruction} ${note}` },
    blocks: body(ar, t, deciderInboxUrl(), { notes, after: [viewButton(deciderInboxUrl())] }),
  });
}

/**
 * "Mark done (rest not needed)" (D11): the requested services the Travel Desk
 * did not book because they were no longer needed, with its note. Booked FYIs only.
 */
function notNeededNotes(ar: AnyObj, moment: string): string[] {
  const pb = ar?.meta?.partlyBooked;
  const list: string[] = Array.isArray(pb?.notNeeded) ? pb.notNeeded.map(str).filter(Boolean) : [];
  if (moment !== "booking_done" || !list.length) return [];
  const names = list.map((s) => s.charAt(0) + s.slice(1).toLowerCase()).join(", ");
  return [noteBox("Not booked (not needed)", safe(str(pb?.notNeededNote) ? `${names} — ${pb.notNeededNote}` : names))];
}

/**
 * D15 / F6: why the request reached this approver when it is not the step's
 * own person (e.g. "Routed to fallback: no department head set"). Approval
 * workflow only; nothing when the step resolved normally.
 */
function routingNotes(ar: AnyObj): string[] {
  if (!ar?.workflow || !Array.isArray(ar.workflow.steps)) return [];
  const i = Number(ar.workflow.currentStep);
  const step = Number.isInteger(i) && i >= 0 ? ar.workflow.steps[i] : null;
  const note = str(step?.routingNote);
  if (!step || step.role !== "APPROVER" || !note) return [];
  return [noteBox("Why this came to you", safe(note))];
}

/**
 * The trip's purpose (approval workflow, D8) and its workspace project with
 * the project lead it is with (cstep-config-audit §8) — no block at all for
 * what a request does not have.
 */
function purposeNotes(ar: AnyObj): string[] {
  const p = ar?.workflow?.purpose;
  const pr = ar?.project;
  return [
    ...(p?.code ? [noteBox("Purpose of travel", safe(p.text ? `${p.code} — ${p.text}` : p.code))] : []),
    ...(pr?.code ? [noteBox("Project", safe(projectLine(pr)))] : []),
  ];
}

/**
 * The same Purpose + Project block as the approval-needed email, for the
 * emails that follow a decision or a booking — only when the request has a
 * workspace project (QC 2026-12-06): a request without one reads as before.
 */
function projectNotes(ar: AnyObj): string[] {
  return ar?.project?.code ? purposeNotes(ar) : [];
}

/** Several services: "1 of 2 services booked — more to follow" / "All 2 services booked". */
function progressText(p: EmailCtx["serviceProgress"]): string {
  if (!p || p.total < 2) return "";
  return p.done >= p.total ? `All ${p.total} services booked` : `${p.done} of ${p.total} services booked — more to follow`;
}
const partial = (p: EmailCtx["serviceProgress"]) => !!p && p.total > 1 && p.done < p.total;
const allBooked = (p: EmailCtx["serviceProgress"]) => !!p && p.total > 1 && p.done >= p.total;

/** "SOL-01 — Solar Training · Project Lead: Uma States (US)" */
function projectLine(pr: AnyObj): string {
  const title = [str(pr?.code), str(pr?.name)].filter(Boolean).join(" — ");
  const lead = str(pr?.leadName) ? `${str(pr.leadName)}${str(pr?.leadLocation) ? ` (${str(pr.leadLocation)})` : ""}` : "";
  return lead ? `${title} · Project Lead: ${lead}` : title;
}

/* ───────────────────────── ops (staff) ───────────────────────── */

function flowFact(ar: AnyObj): Fact {
  return { label: "Flow", value: ar?.meta?.travelFlow === "APPROVAL_DIRECT" ? "Flow 3 — book directly" : "Flow 2 — proposal first" };
}

function deskNewCaseHtml(event: ApprovalEmailEvent, ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const noAgent = event === "ops_no_agent";
  const cancelled = event === "ops_customer_cancelled";
  const approval = ar?.meta?.selfApproved
    ? "Auto-approved (requester is a Workspace Leader)"
    : `Approved by ${safe(str(ctx.actorName) || str(ar?.approvedByName) || "the approver")}`;
  const assignment = noAgent
    ? "No agent available — auto-allocation found nobody"
    : ctx.assignedToName
    ? `Auto-assigned to ${safe(ctx.assignedToName)}`
    : "Unassigned (auto-allocation is off)";
  const hero: Hero = cancelled
    ? { badge: "Cancelled", tone: "red", headline: `${theirs(ar, t)} was cancelled by the customer`, instruction: "Stop any booking work and release holds." }
    : noAgent
    ? { badge: "No agent available", tone: "blue", headline: `Nobody is free to take ${theirs(ar, t)}`, instruction: "Assign it by hand from the ops queue." }
    : { badge: "New case", tone: "blue", headline: `New case: ${theirs(ar, t)}${t.destination ? ` to ${safe(t.destination)}` : ""}`, instruction: ctx.assignedToName ? `Auto-assigned to ${safe(ctx.assignedToName)}.` : "Unassigned — pick it up from the queue." };
  const facts: Fact[] = cancelled
    ? [flowFact(ar)]
    : [flowFact(ar), { label: "Approval", value: approval }, { label: "Assignment", value: assignment }];
  const href = staffCaseUrl(ar?._id);
  return doc({
    title: cancelled ? "Customer cancelled" : noAgent ? "Unassigned case" : "New case",
    preheader: `${caseCode(ar)} — ${customerName(ar)}`,
    hero,
    staff: true,
    blocks: body(ar, t, href, {
      notes: cancelled ? [noteBox("Reason", safe(ctx.reason))] : [requestNote(ar), ...deskEditNotes(ar), ...purposeNotes(ar)],
      after: [factsCard("Case", facts), viewButton(href)],
    }),
  });
}

function assigneeHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const agent = ctx.agent || { name: "", email: "" };
  const href = staffCaseUrl(ar?._id);
  return doc({
    title: "Case assigned to you",
    preheader: `${caseCode(ar)} — ${customerName(ar)} is assigned to you.`,
    hero: {
      badge: "Case assigned",
      tone: "blue",
      headline: `${theirs(ar, t)}${t.destination ? ` to ${safe(t.destination)}` : ""} is yours`,
      instruction: `Hi ${safe(agent.name) || "there"}, this case is assigned to you on the ${TRAVEL_DESK_NAME}.`,
    },
    staff: true,
    blocks: body(ar, t, href, {
      notes: [requestNote(ar), noteBox("Note from the assigner", escapeHtml(str(ctx.assignNote)))],
      after: [
        factsCard("Case", [flowFact(ar), { label: "Why you", value: escapeHtml(str(ctx.assignWhy) || "Assigned by a colleague") }]),
        viewButton(href),
      ],
    }),
  });
}

function deskProposalOutcomeHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const p = ctx.proposal || {};
  const d = ctx.decision;
  const href = staffCaseUrl(ar?._id);
  const headline =
    d === "APPROVED" ? `${theirs(ar, t)} proposal was approved` : d === "DECLINED" ? `${theirs(ar, t)} proposal was declined` : `${theirs(ar, t)} proposal needs changes`;
  const next = d === "APPROVED" ? "Start the booking." : d === "DECLINED" ? "Talk to the customer; send a revised proposal if wanted." : "Revise the proposal and submit it again.";
  return doc({
    title: "Proposal outcome",
    preheader: `${caseCode(ar)} — proposal ${d === "APPROVED" ? "approved" : d === "DECLINED" ? "declined" : "changes requested"}`,
    hero: {
      badge: d === "APPROVED" ? "Approved" : d === "DECLINED" ? "Declined" : "Changes requested",
      tone: d === "APPROVED" ? "green" : d === "DECLINED" ? "red" : "orange",
      headline,
      instruction: next,
    },
    staff: true,
    blocks: body(ar, t, href, {
      notes: [noteBox(d === "CHANGES_REQUESTED" ? "Changes asked for" : "Note", escapeHtml(str(ctx.reason)))],
      after: [
        factsCard("Case", [
          { label: "Proposal", value: p?.version ? `v${escapeHtml(String(p.version))}` : "—" },
          { label: "Decided by", value: escapeHtml(str(ctx.actorName) || "—") },
        ]),
        viewButton(href),
      ],
    }),
  });
}

export function buildSendFailureAlertHtml(f: {
  event: string;
  subject: string;
  to: string[];
  cc: string[];
  attempts: number;
  error: string;
  caseCode: string;
  customerName: string;
  requestId: string;
}) {
  const facts: Fact[] = [
    { label: "Request", value: escapeHtml(f.caseCode || "—") },
    { label: "Customer", value: escapeHtml(f.customerName || "—") },
    { label: "Email", value: escapeHtml(f.event) },
    { label: "Subject", value: escapeHtml(f.subject) },
    { label: "To", value: escapeHtml(f.to.join(", ")) },
    ...(f.cc.length ? [{ label: "CC", value: escapeHtml(f.cc.join(", ")) }] : []),
    { label: "Tries", value: escapeHtml(String(f.attempts)) },
    { label: "Last error", value: escapeHtml(f.error) },
  ];
  return doc({
    title: "Email not delivered",
    preheader: `${f.caseCode || "Approval flow"}: "${f.subject}" could not be delivered.`,
    hero: {
      badge: "Email failure",
      tone: "blue",
      headline: "An approval email could not be delivered",
      instruction: "Nobody listed below has it. Reach them another way if it matters; it's also under “Email failures” on the ops queue.",
    },
    staff: true,
    blocks: [factsCard("Failed email", facts), f.requestId ? viewButton(staffCaseUrl(f.requestId)) : ""],
  });
}

/* ───────────────────────── proposal phase ───────────────────────── */

function lineLabel(li: AnyObj): string {
  const m = li?.meta || {};
  const origin = str(m.origin || li?.from || li?.origin);
  const dest = str(m.destination || li?.to || li?.destination);
  const raw = str(m.tripType || li?.tripType).toLowerCase();
  const tripType = raw === "oneway" ? "One way" : raw === "roundtrip" ? "Round trip" : "";
  if (origin && dest) return `${origin} → ${dest}${tripType ? ` (${tripType})` : ""}`;
  return str(li?.title || li?.description || li?.name || li?.category) || "Travel service";
}

/** The proposal's options as itinerary rows: no prices, every text stripped AND escaped. */
export function proposalOptionRows(p: AnyObj): ItineraryRow[] {
  const options = (Array.isArray(p?.options) ? p.options : [])
    .slice()
    .sort((a: any, b: any) => Number(a?.optionNo || 0) - Number(b?.optionNo || 0));
  return options.map((opt: AnyObj) => {
    const lines: AnyObj[] = Array.isArray(opt?.lineItems) ? opt.lineItems : [];
    const first = lines[0] ? serviceOf(lines[0]) : "other";
    return {
      service: SERVICE_LABEL[first] ? first : "other",
      title: `Option ${escapeHtml(String(opt?.optionNo || ""))} — ${safe(opt?.title) || "Option"}`,
      lines: [
        ...(str(opt?.notes) ? [safe(opt.notes)] : []),
        ...lines.map((li) => {
          const qty = Number(li?.qty || 1);
          return `${safe(lineLabel(li))}${qty > 1 ? ` × ${escapeHtml(String(qty))}` : ""}`;
        }),
      ].filter(Boolean),
    };
  });
}

function proposalApprovalHtml(event: ApprovalEmailEvent, ctx: EmailCtx, recipient: string) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const p = ctx.proposal || {};
  const pid = String(p?._id || "");
  const approveUrl = decisionLinkUrl("proposal", pid, recipient, null, "approve");
  const reminder = event === "proposal_reminder";
  const buttons = approveUrl
    ? buttonGroup({ label: "Approve proposal", href: approveUrl, glyph: "&#10003;" }, [
        { label: "Request changes", href: decisionLinkUrl("proposal", pid, recipient, null, "request_changes"), style: "warn" },
        { label: "Decline", href: decisionLinkUrl("proposal", pid, recipient, null, "decline"), style: "danger", glyph: "&#10005;" },
      ])
    : buttonGroup({ label: "Open Plumbox to decide", href: deciderProposalsUrl() });
  const rows = proposalOptionRows(p);
  return doc({
    title: "Proposal approval needed",
    preheader: `The ${TRAVEL_DESK_NAME} sent a proposal for ${requesterName(ar)}'s request — approve, request changes or decline.`,
    hero: {
      badge: reminder ? `Reminder ${ctx.reminderNo || 1} of 3` : "Proposal approval needed",
      tone: "orange",
      headline: reminder ? `${theirs(ar, t)} proposal is still waiting for your approval` : `${theirs(ar, t)} proposal needs your approval`,
      instruction: `Review the option${rows.length === 1 ? "" : "s"} below, then approve, request changes or decline. The first decision counts.`,
    },
    blocks: body(ar, t, deciderProposalsUrl(), {
      itineraryRows: rows.length ? rows : [{ service: "other", title: "No options", lines: [] }],
      itineraryLabel: `Proposal${p?.version ? ` v${String(p.version)}` : ""} — options`,
      after: [buttons, approveUrl ? expiryBox(linkExpiryText(ctx.now)) : ""],
    }),
  });
}

function proposalReadyHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const href = proposalViewUrl(ctx.proposal?._id);
  return doc({
    title: "Your proposal is ready",
    preheader: `The ${TRAVEL_DESK_NAME} has prepared a proposal for your request ${caseCode(ar)}.`,
    hero: {
      badge: "Proposal ready",
      tone: "orange",
      headline: `${yours(t)} has a proposal`,
      instruction: `The ${TRAVEL_DESK_NAME} prepared it; your approver or a Workspace Leader will decide. We'll email you the outcome.`,
    },
    blocks: body(ar, t, href, { after: [viewButton(href)] }),
  });
}

function proposalOutcomeHtml(event: ApprovalEmailEvent, ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const by = safe(ctx.actorName) || "Your approver";
  const c =
    event === "proposal_approved"
      ? { title: "Proposal approved", badge: "Approved", tone: "green" as const, headline: `The proposal for your ${thing(t)} was approved`, instruction: `The ${TRAVEL_DESK_NAME} will now book it. Your tickets and vouchers will come by email.`, note: "" }
      : event === "proposal_declined"
      ? { title: "Proposal declined", badge: "Declined", tone: "red" as const, headline: `The proposal for your ${thing(t)} was declined`, instruction: `${by} declined it. The ${TRAVEL_DESK_NAME} will be in touch about next steps.`, note: "Reason" }
      : { title: "Changes requested", badge: "Changes requested", tone: "blue" as const, headline: `Changes were requested on the proposal for your ${thing(t)}`, instruction: `${by} asked for changes. The ${TRAVEL_DESK_NAME} will revise it and send it for approval again.`, note: "What to change" };
  return doc({
    title: c.title,
    preheader: `${c.title} — ${caseCode(ar)}`,
    hero: { badge: c.badge, tone: c.tone, headline: c.headline, instruction: c.instruction },
    blocks: body(ar, t, myRequestsUrl(), { notes: c.note ? [noteBox(c.note, safe(ctx.reason))] : [], after: [viewButton(myRequestsUrl())] }),
  });
}

/* ───────────────────────── booking ───────────────────────── */

function progressHtml(event: ApprovalEmailEvent, ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const c =
    event === "booking_started"
      ? { title: "Booking in progress", badge: "Booking started", tone: "blue" as const, headline: `We're booking your ${thing(t)}`, instruction: "You'll get your tickets and vouchers by email when it's done.", note: "Note" }
      : event === "booking_on_hold"
      ? { title: "Booking on hold", badge: "On hold", tone: "blue" as const, headline: `${yours(t)} is on hold`, instruction: `The ${TRAVEL_DESK_NAME} paused the booking for now and will continue as soon as it can.`, note: "Why" }
      : { title: "Request cancelled", badge: "Cancelled", tone: "red" as const, headline: `${yours(t)} was cancelled`, instruction: `The ${TRAVEL_DESK_NAME} cancelled this request.`, note: "Reason" };
  return doc({
    title: c.title,
    preheader: `${c.title} — ${caseCode(ar)}`,
    hero: { badge: c.badge, tone: c.tone, headline: c.headline, instruction: c.instruction },
    blocks: body(ar, t, myRequestsUrl(), {
      notes: [noteBox(c.note, safe(ctx.reason)), ...(event === "booking_started" ? projectNotes(ar) : [])],
      after: [viewButton(myRequestsUrl())],
    }),
  });
}

/** Approval workflow travel desk: the client's travel admin booked it ("Booked by us"), not Plumtrips. */
const bookedByClient = (ar: AnyObj) => str(ar?.meta?.travelDesk?.state) === "BOOKED";

/**
 * travel_desk_pending (§24.3 b): the request is approved and waits for the
 * client's travel admin — book it yourselves, or send it to Plumtrips. One
 * email per admin; P6 one-time action links when issued, else the inbox.
 */
function travelDeskPendingHtml(ctx: EmailCtx, recipient = "") {
  const ar = ctx.ar;
  const t = tripModel(ar);
  const inbox = `${deciderInboxUrl()}?tab=travel_desk`;
  const links = ctx.deskLinks?.[str(recipient).toLowerCase()];
  const buttons = links
    ? buttonGroup({ label: "Send to Plumtrips", href: links.send }, [{ label: "Booked by us", href: links.booked, style: "warn" }])
    : viewButton(inbox);
  return doc({
    title: "Ready for your travel desk",
    preheader: `${caseCode(ar)} is approved. Book it yourselves, or send it to Plumtrips.`,
    hero: {
      badge: "Approved",
      tone: "green",
      headline: `${theirs(ar, t)} is approved`,
      instruction: `${safe(ctx.actorName) || "The approver"} approved it. Book it yourselves and record the booking reference, or send it to the ${TRAVEL_DESK_NAME} to book.`,
    },
    blocks: body(ar, t, inbox, {
      notes: purposeNotes(ar),
      after: [buttons, links ? expiryBox(linkExpiryText(ctx.now)) : ""],
    }),
  });
}

/**
 * §25 A: what the client's travel admin added when sending it to Plumtrips —
 * the note, and the preference changes / added services / services not
 * needed. Nothing when they added nothing (every other email unchanged).
 */
function deskEditNotes(ar: AnyObj): string[] {
  const td = ar?.meta?.travelDesk || {};
  const out: string[] = [];
  if (str(td.note)) out.push(noteBox("Travel desk note", safe(td.note)));
  const list: string[] = Array.isArray(td.changes) ? td.changes.map((c: AnyObj) => str(c?.text)).filter(Boolean) : [];
  if (list.length) out.push(noteBox("Travel desk changes", list.map((t) => safe(t)).join("<br>")));
  return out;
}

/** travel_desk_sent: the requester hears their travel desk sent it to Plumtrips. */
function travelDeskSentHtml(ctx: EmailCtx) {
  const ar = ctx.ar;
  const t = tripModel(ar);
  return doc({
    title: "Sent to Plumtrips",
    preheader: `${caseCode(ar)} was sent to the ${TRAVEL_DESK_NAME} for booking.`,
    hero: {
      badge: "Sent to Plumtrips",
      tone: "blue",
      headline: `${yours(t)} is with the ${TRAVEL_DESK_NAME}`,
      instruction: `${safe(ctx.actorName) || "Your travel desk"} sent it to the ${TRAVEL_DESK_NAME}, who will book it and send you the tickets.`,
    },
    blocks: body(ar, t, myRequestsUrl(), { notes: [...deskEditNotes(ar), ...purposeNotes(ar)], after: [viewButton(myRequestsUrl())] }),
  });
}

function bookingDoneHtml(ctx: EmailCtx) {
  // A partner lead case goes to the student, who has no login: their own name
  // as the requester, and no links to the (login-only) request page.
  const student = isPartnerLeadCase(ctx.ar);
  const ar = student ? { ...ctx.ar, frontlinerName: str(ctx.ar?.meta?.partnerLead?.contact?.name) || "you", frontlinerEmail: "" } : ctx.ar;
  const href = student ? "" : myRequestsUrl();
  const t = tripModel(ar);
  const files = (ctx.attachmentNames || []).map(str).filter(Boolean);
  const docs = files.length
    ? card(`${sectionLabel("Attached to this email")}<div style="height:6px;line-height:6px;font-size:0;">&nbsp;</div>${factsGrid(
        files.map((f, i) => ({ label: `Document ${i + 1}`, value: escapeHtml(f) })),
      )}`)
    : "";
  // Several services: the closure says they are all booked (the earlier documents emails said "X of Y").
  const all = allBooked(ctx.serviceProgress) ? `${progressText(ctx.serviceProgress)}. ` : "";
  return doc({
    title: "Booking processed",
    preheader: `${all}Your booking ${caseCode(ar)} is done.${files.length ? " Your documents are attached." : ""}`,
    hero: {
      badge: all ? "All booked" : "Booked",
      tone: "green",
      headline: `${yours(t)} is booked`,
      instruction: all + (bookedByClient(ar)
        ? `${safe(str(ar?.meta?.travelDesk?.bookedBy?.name)) || "Your company's travel desk"} booked it.${files.length ? " The tickets and vouchers are attached to this email." : ""}`
        : files.length ? "Your tickets and vouchers are attached to this email." : `The ${TRAVEL_DESK_NAME} has completed your booking.`),
    },
    blocks: body(ar, t, href, {
      notes: [
        bookedByClient(ar)
          ? noteBox("Booking reference", safe(str(ar?.meta?.travelDesk?.reference)))
          : noteBox(`Message from the ${TRAVEL_DESK_NAME}`, safe(sanitizeAdminCommentForEmail(ctx.doneComment))),
        ...projectNotes(ar),
      ],
      after: [
        // §25 B: who booked what — one row per requested service.
        ctx.serviceRows?.length ? factsCard("Who booked what", ctx.serviceRows.map((r) => ({ label: escapeHtml(r.label), value: escapeHtml(r.text) }))) : "",
        docs,
        href ? viewButton(href) : "",
      ],
    }),
  });
}

/**
 * Documents added after "Booking processed" went out: only the new files, no
 * prices and no link (a partner student has no login; customers have the
 * documents in their request already).
 */
function documentsReadyHtml(ctx: EmailCtx) {
  const student = isPartnerLeadCase(ctx.ar);
  const ar = student ? { ...ctx.ar, frontlinerName: str(ctx.ar?.meta?.partnerLead?.contact?.name) || "you", frontlinerEmail: "" } : ctx.ar;
  const t = tripModel(ar);
  const files = (ctx.attachmentNames || []).map(str).filter(Boolean);
  const docs = files.length
    ? card(`${sectionLabel("Attached to this email")}<div style="height:6px;line-height:6px;font-size:0;">&nbsp;</div>${factsGrid(
        files.map((f, i) => ({ label: `Document ${i + 1}`, value: escapeHtml(f) })),
      )}`)
    : "";
  const p = ctx.serviceProgress;
  const attached = `${files.length === 1 ? "It is" : "They are"} attached to this email.`;
  // Several services (QC 2026-12-06): which one is booked, "X of Y services booked — more to follow", what is still to book.
  const hero: Hero = partial(p)
    ? {
        badge: `${p!.done} of ${p!.total} booked`,
        tone: "green",
        headline: `Your ${escapeHtml(p!.booked.join(" and ").toLowerCase())} ${p!.booked.length > 1 ? "are" : "is"} booked`,
        instruction: `${escapeHtml(progressText(p))}.${p!.remaining.length ? ` Still to book: ${escapeHtml(p!.remaining.join(", "))}.` : ""} The documents for what is booked are attached to this email; the rest follow as each service is booked.`,
      }
    : allBooked(p)
    ? {
        badge: "All booked",
        tone: "green",
        headline: `Your documents for your ${thing(t)} are ready`,
        instruction: `${escapeHtml(progressText(p))}. The ${TRAVEL_DESK_NAME} has added ${files.length === 1 ? "a document" : "documents"} to your booking. ${attached}`,
      }
    : {
        badge: "Documents",
        tone: "green",
        headline: `Your documents for your ${thing(t)} are ready`,
        instruction: `The ${TRAVEL_DESK_NAME} has added ${files.length === 1 ? "a document" : "documents"} to your booking. ${attached}`,
      };
  return doc({
    title: "Documents ready",
    preheader: partial(p) || allBooked(p) ? `${progressText(p)} — your documents for ${caseCode(ar)} are attached.` : `Your documents for ${caseCode(ar)} are attached.`,
    hero,
    blocks: body(ar, t, "", { notes: projectNotes(ar), after: [docs] }),
  });
}

/* ───────────────────────── subjects ───────────────────────── */

function subjectFor(event: ApprovalEmailEvent, ctx: EmailCtx): string {
  const ar = ctx.ar;
  const code = caseCode(ar);
  const cust = str(ar?.customerName) || "Workspace";
  const verbP = ctx.decision === "APPROVED" ? "approved" : ctx.decision === "DECLINED" ? "declined" : "sent back for changes";
  switch (event) {
    case "request_step_pending":
    case "request_submitted_approver":
    case "request_submitted_leaders":
    case "request_resent":
    case "request_passed_to_lead":
      return `Approval Needed — ${cust} (${code})`;
    case "request_passed_fyi":
      return `Passed to another project lead — ${requesterName(ar)}'s travel request — ${code}`;
    case "request_resubmitted":
      return `Approval Needed (Resubmitted) — ${cust} (${code})`;
    case "request_reminder":
      return `Reminder ${ctx.reminderNo || 1} of 3: Approval Needed — ${cust} (${code})`;
    case "clarification_answered":
      return `Reply received — Approval Needed — ${cust} (${code})`;
    case "request_submitted_confirmation":
      return `We've received your travel request — ${code}`;
    case "request_auto_approved":
      return `Request Approved — ${code}`;
    case "request_approved":
      return `Request approved — ${cust} (${code})`;
    case "request_approved_fyi":
      return `Request approved — ${code}`;
    case "request_declined":
      return `Your Travel Request Has Been Declined — ${code}`;
    case "request_declined_fyi":
      return `Request declined — ${code}`;
    case "clarification_asked":
      return `Your approver has a question — ${code}`;
    case "ops_new_case":
      return `New case — ${code} — ${cust}`;
    case "ops_no_agent":
      return `Unassigned — no agent available — ${code} — ${cust}`;
    case "ops_customer_cancelled":
      return `Customer cancelled — ${code} — ${cust}`;
    case "case_assigned":
      return `Assigned to you — ${code} — ${cust}`;
    case "proposal_submitted":
      return `Proposal Approval Needed — ${code}`;
    case "proposal_reminder":
      return `Reminder ${ctx.reminderNo || 1} of 3: Proposal Approval Needed — ${code}`;
    case "proposal_ready":
      return `Your travel proposal is ready — ${code}`;
    case "proposal_approved":
      return `Your Travel Proposal Has Been Approved — ${code}`;
    case "proposal_declined":
      return `Your Travel Proposal Has Been Declined — ${code}`;
    case "proposal_changes_requested":
      return `Changes requested on your travel proposal — ${code}`;
    case "proposal_decision_fyi":
      return `Proposal ${verbP} — ${code}`;
    case "ops_proposal_outcome":
      return `Proposal ${ctx.decision === "CHANGES_REQUESTED" ? "changes requested" : verbP} — ${code} — ${cust}`;
    case "booking_started":
      return `Booking in progress — ${code}`;
    case "booking_on_hold":
      return `Your booking is on hold — ${code}`;
    case "booking_cancelled":
      return `Booking Update — Request Cancelled — ${code}`;
    case "request_watcher_fyi": {
      const state = {
        submitted: "was submitted",
        approved: "was approved",
        sent_to_plumtrips: "was sent to Plumtrips",
        declined: "was declined",
        booking_done: "is booked",
        withdrawn: "was withdrawn",
        cancelled: "was cancelled",
      }[ctx.watcherEvent || "submitted"];
      return `FYI: ${requesterName(ar)}'s travel request ${state} — ${code}`;
    }
    case "request_travel_admin_fyi":
      return `Approved — ${requesterName(ar)}'s travel request — ${code}`;
    case "travel_desk_pending":
      return `Ready for your travel desk — ${requesterName(ar)}'s travel request — ${code}`;
    case "travel_desk_sent":
      return `Sent to Plumtrips for booking — ${code}`;
    case "travel_desk_sent_approver":
      return `FYI: ${requesterName(ar)}'s travel request was sent to Plumtrips — ${code}`;
    case "request_withdrawn":
      return `Withdrawn — ${requesterName(ar)}'s travel request — ${code}`;
    case "request_cancelled_fyi":
      return `Cancelled — ${requesterName(ar)}'s travel request — ${code}`;
    case "booking_done":
      return allBooked(ctx.serviceProgress)
        ? `Your Booking has been Processed — ${progressText(ctx.serviceProgress).toLowerCase()} — ${cust} (${code})`
        : `Your Booking has been Processed — ${cust} (${code})`;
    case "documents_ready": {
      // Several services: "Your travel documents — Flight booked (1 of 2 services booked — more to follow) — …"
      const p = ctx.serviceProgress;
      if (partial(p)) return `Your travel documents — ${p!.booked.join(", ")} booked (${progressText(p)}) — ${cust} (${code})`;
      if (allBooked(p)) return `Your travel documents — ${progressText(p).toLowerCase()} — ${cust} (${code})`;
      return `Your travel documents — ${cust} (${code})`;
    }
    case "email_send_failed_alert":
      return `Email not delivered — ${code} — ${ctx.failure?.subject || ""}`;
  }
}

const KIND: Partial<Record<ApprovalEmailEvent, MailKind>> = {
  request_step_pending: "REQUESTS",
  request_passed_to_lead: "REQUESTS",
  request_passed_fyi: "APPROVALS",
  request_watcher_fyi: "APPROVALS",
  request_travel_admin_fyi: "APPROVALS",
  travel_desk_pending: "APPROVALS",
  travel_desk_sent: "APPROVALS",
  travel_desk_sent_approver: "APPROVALS",
  request_withdrawn: "APPROVALS",
  request_cancelled_fyi: "APPROVALS",
  request_submitted_approver: "REQUESTS",
  request_submitted_leaders: "REQUESTS",
  request_resent: "REQUESTS",
  request_resubmitted: "REQUESTS",
  request_reminder: "REQUESTS",
  clarification_answered: "REQUESTS",
  proposal_submitted: "REQUESTS",
  proposal_reminder: "REQUESTS",
  request_approved_fyi: "APPROVALS",
  request_declined_fyi: "APPROVALS",
  proposal_decision_fyi: "APPROVALS",
  request_auto_approved: "APPROVALS",
  request_approved: "APPROVALS",
  case_assigned: "APPROVALS",
  ops_new_case: "NOTIFICATIONS",
  ops_no_agent: "NOTIFICATIONS",
  ops_customer_cancelled: "NOTIFICATIONS",
  ops_proposal_outcome: "NOTIFICATIONS",
  email_send_failed_alert: "NOTIFICATIONS",
};

/** Subject, HTML and From-identity of one event for one recipient. */
export function renderApprovalEmail(event: ApprovalEmailEvent, ctx: EmailCtx, recipient = ""): Rendered {
  let html = "";
  switch (event) {
    case "request_step_pending":
    case "request_submitted_approver":
    case "request_submitted_leaders":
    case "request_resent":
    case "request_resubmitted":
    case "request_reminder":
    case "clarification_answered":
    case "request_passed_to_lead":
      html = approverRequestHtml(event, ctx, recipient);
      break;
    case "request_passed_fyi":
    case "request_watcher_fyi":
    case "request_travel_admin_fyi":
    case "request_withdrawn":
    case "request_cancelled_fyi":
      html = workflowFyiHtml(event, ctx, recipient);
      break;
    case "request_submitted_confirmation":
      html = submitConfirmationHtml(ctx);
      break;
    case "request_auto_approved":
      html = autoApprovedHtml(ctx);
      break;
    case "request_approved":
      html = requestApprovedHtml(ctx);
      break;
    case "request_declined":
      html = requestDeclinedHtml(ctx);
      break;
    case "request_approved_fyi":
    case "request_declined_fyi":
    case "proposal_decision_fyi":
      html = decisionFyiHtml(event, ctx);
      break;
    case "clarification_asked":
      html = clarificationAskedHtml(ctx);
      break;
    case "ops_new_case":
    case "ops_no_agent":
    case "ops_customer_cancelled":
      html = deskNewCaseHtml(event, ctx);
      break;
    case "case_assigned":
      html = assigneeHtml(ctx);
      break;
    case "proposal_submitted":
    case "proposal_reminder":
      html = proposalApprovalHtml(event, ctx, recipient);
      break;
    case "proposal_ready":
      html = proposalReadyHtml(ctx);
      break;
    case "proposal_approved":
    case "proposal_declined":
    case "proposal_changes_requested":
      html = proposalOutcomeHtml(event, ctx);
      break;
    case "ops_proposal_outcome":
      html = deskProposalOutcomeHtml(ctx);
      break;
    case "booking_started":
    case "booking_on_hold":
    case "booking_cancelled":
      html = progressHtml(event, ctx);
      break;
    case "booking_done":
      html = bookingDoneHtml(ctx);
      break;
    case "travel_desk_pending":
      html = travelDeskPendingHtml(ctx, recipient);
      break;
    case "travel_desk_sent":
      html = travelDeskSentHtml(ctx);
      break;
    case "travel_desk_sent_approver":
      html = workflowFyiHtml(event, ctx, recipient);
      break;
    case "documents_ready":
      html = documentsReadyHtml(ctx);
      break;
    case "email_send_failed_alert":
      html = buildSendFailureAlertHtml({
        ...(ctx.failure || { event: "", subject: "", to: [], cc: [], attempts: 0, error: "" }),
        caseCode: caseCode(ctx.ar),
        customerName: customerName(ctx.ar),
        requestId: String(ctx.ar?._id || ""),
      });
      break;
  }
  return { subject: subjectFor(event, ctx), html, kind: KIND[event] || "CONFIRMATIONS" };
}
