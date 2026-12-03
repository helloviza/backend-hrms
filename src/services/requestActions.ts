// apps/backend/src/services/requestActions.ts
//
// performRequestAction — THE one entry point for every action a customer-side
// person takes on a travel request (docs/audits/request-workflow-audit.md
// §24.7 item 1). The in-app routes, the public email-link page and (later)
// the WhatsApp webhook only translate their input into
//   { requestId, action, actor: { userId, email, name, via }, input }
// and render the result or the DecisionError. Who may act, from which state,
// and what input is required is checked HERE, so no channel can skip a rule.
//
//   approve | decline | clarify   an approver's decision → approvalDecisions.ts
//                                  applyRequestDecision (unchanged: re-checked
//                                  decider, watcher refused, self-approval,
//                                  Workspace Leader override rules, stale step,
//                                  first decision wins)
//   answer                         the requester answers the open question →
//                                  replyToClarification
//   acknowledge                    a watcher (e.g. the reporting manager) says
//                                  they have seen the request: one history
//                                  row, no state change
//   travel_desk_send               the client's travel admin sends an approved
//   travel_desk_booked             request to Plumtrips, or books it themselves
//                                  (services/travelDeskPhase.ts)
//   withdraw                       the requester (or Plumtrips staff) withdraws
//                                  a request nobody has finished deciding
import ApprovalRequest from "../models/ApprovalRequest.js";
import { actorName as lookupActorName } from "./actorNames.js";
import {
  applyRequestDecision,
  replyToClarification,
  DecisionError,
  type DecisionActor,
} from "./approvalDecisions.js";
import { notifySafely } from "./approvalEmails/dispatch.js";
import { hasWorkflow, isWatcher, stopWorkflowSet } from "./approvalWorkflow/engine.js";
import { isOwnerOfRequest } from "../routes/approvals.security.js";
import { CLIENT_DESK, waitingAtDesk } from "./travelDeskPhase.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();

export { DecisionError };

export type RequestAction =
  | "approve"
  | "decline"
  | "clarify"
  | "answer"
  | "acknowledge"
  | "travel_desk_send"
  | "travel_desk_booked"
  | "travel_desk_split"
  | "withdraw";

export type ActionChannel = "app" | "email" | "whatsapp";

export type ActionActor = {
  /** The login (User._id); "" when only the email is known (an email link). */
  userId?: string;
  email: string;
  /** Display name as the channel knows it; looked up when empty. */
  name?: string;
  via: ActionChannel;
  /** Plumtrips staff acting from the Admin Queue (withdraw only). */
  staff?: boolean;
};

export type ActionInput = {
  /** decline / clarify / override reason; withdraw comment; answer text. */
  reason?: string;
  /** answer: the requester edited the request while the question was open. */
  edited?: boolean;
  /** travel_desk_booked: the booking reference (PNR / confirmation no.). */
  reference?: string;
  /** travel_desk_booked: uploaded files (S3), already stored by the route. */
  files?: Array<{ filename: string; s3Key: string; contentType?: string; size?: number }>;
  /** travel_desk_send (§25 A, option edits): a note, preference changes, added services, services not needed. */
  desk?: import("./travelDeskEdits.js").DeskEditsInput;
  /** travel_desk_split (§25 B, option split): a choice per service; files (already stored) name their service. */
  split?: {
    items: Array<{ key: string; choice: string; reference?: string; reason?: string }>;
    files?: Array<{ key: string; filename: string; s3Key: string; contentType?: string; size?: number }>;
    note?: string;
  };
};

/**
 * What each action needs — the single description every channel renders
 * (the email-link page's buttons, later the WhatsApp buttons).
 */
export const ACTION_RULES: Record<RequestAction, { who: string; from: string; input: string }> = {
  approve: { who: "the current step's approver (or a Workspace Leader, per the workflow)", from: "pending, waiting for a decision", input: "optional comment; a Workspace Leader override needs a reason" },
  decline: { who: "as approve", from: "as approve", input: "reason (required)" },
  clarify: { who: "the current step's approver", from: "as approve", input: "question (required)" },
  answer: { who: "the requester", from: "pending, question open", input: "reply (required)" },
  acknowledge: { who: "a watcher of the request", from: "any state", input: "none" },
  travel_desk_send: {
    who: "a travel admin named on the request",
    from: "approved, waiting for the travel desk",
    input: "none; with the edits option: an optional note, preference changes, added services, services not needed (with a reason)",
  },
  travel_desk_booked: { who: "a travel admin named on the request", from: "approved, waiting for the travel desk", input: "booking reference (required), files (optional)" },
  travel_desk_split: {
    who: "a travel admin named on the request (option split)",
    from: "approved, waiting for the travel desk",
    input: "per service: booked by us (reference, files), send to Plumtrips, or not needed (reason)",
  },
  withdraw: { who: "the requester (or Plumtrips staff)", from: "pending", input: "optional comment" },
};

export const REQUEST_ACTIONS = Object.keys(ACTION_RULES) as RequestAction[];

const DECISION: Partial<Record<RequestAction, "approved" | "declined" | "clarify">> = {
  approve: "approved",
  decline: "declined",
  clarify: "clarify",
};

function decisionActor(actor: ActionActor): DecisionActor {
  return { email: norm(actor.email), name: str(actor.name), sub: str(actor.userId) || undefined, via: actor.via };
}

export type ActionResult = { doc: any; message: string };

export async function performRequestAction(opts: {
  requestId: string;
  /** The caller's workspace; when given, the request must belong to it. */
  workspaceId?: any;
  action: RequestAction;
  actor: ActionActor;
  input?: ActionInput;
}): Promise<ActionResult> {
  const { action, actor } = opts;
  const input = opts.input || {};
  if (!REQUEST_ACTIONS.includes(action)) throw new DecisionError(400, "INVALID_ACTION", "Invalid action");

  const decision = DECISION[action];
  if (decision) {
    const doc = await applyRequestDecision({
      requestId: opts.requestId,
      workspaceId: opts.workspaceId,
      actor: decisionActor(actor),
      action: decision,
      reason: input.reason,
    });
    return { doc, message: "Updated" };
  }

  switch (action) {
    case "answer":
      return answer(opts.requestId, opts.workspaceId, actor, input);
    case "acknowledge":
      return acknowledge(opts.requestId, opts.workspaceId, actor);
    case "withdraw":
      return withdraw(opts.requestId, opts.workspaceId, actor, input);
    case "travel_desk_send":
    case "travel_desk_booked":
    case "travel_desk_split": {
      const { travelDeskAction } = await import("./travelDeskPhase.js");
      return travelDeskAction(action, opts.requestId, opts.workspaceId, actor, input);
    }
  }
  throw new DecisionError(400, "INVALID_ACTION", "Invalid action");
}

/* ───────────────────────── answer ───────────────────────── */

async function answer(requestId: string, workspaceId: any, actor: ActionActor, input: ActionInput): Promise<ActionResult> {
  const filter: AnyObj = { _id: requestId };
  if (workspaceId) filter.workspaceId = workspaceId;
  const doc: any = await ApprovalRequest.findOne(filter).lean();
  if (!doc) throw new DecisionError(404, "", "Request not found");
  if (!isOwnerOfRequest(doc, { sub: actor.userId, email: actor.email })) {
    throw new DecisionError(403, "", "Only the requester can reply");
  }
  const updated = await replyToClarification({
    requestId,
    workspaceId,
    actor: decisionActor(actor),
    reply: input.reason || "",
    edited: !!input.edited,
  });
  return { doc: updated, message: "Reply sent to your approver" };
}

/* ───────────────────────── acknowledge ───────────────────────── */

/**
 * A watcher confirms they have seen the request. History only: nothing about
 * the request changes and nobody is emailed. Once per watcher — a second
 * acknowledgement returns the request unchanged.
 */
async function acknowledge(requestId: string, workspaceId: any, actor: ActionActor): Promise<ActionResult> {
  const filter: AnyObj = { _id: requestId };
  if (workspaceId) filter.workspaceId = workspaceId;
  const ar: any = await ApprovalRequest.findOne(filter).lean().exec();
  if (!ar) throw new DecisionError(404, "NOT_FOUND", "Request not found");
  const email = norm(actor.email);
  if (!email || !isWatcher(ar, email)) {
    throw new DecisionError(403, "NOT_A_WATCHER", "Only someone copied on this request for information can acknowledge it.");
  }
  const already = (ar.history || []).some((h: AnyObj) => /^(email_|whatsapp_)?acknowledged$/.test(str(h?.action)) && norm(h?.userEmail) === email);
  if (already) return { doc: ar, message: "Already acknowledged" };
  const name = str(actor.name) || (await lookupActorName(decisionActor(actor))) || email;
  const updated = await ApprovalRequest.findOneAndUpdate(
    { _id: ar._id },
    {
      $push: {
        history: {
          action: actor.via === "app" ? "acknowledged" : `${actor.via}_acknowledged`,
          at: new Date(),
          by: actor.via === "app" ? str(actor.userId) || "unknown" : `${actor.via}:${email}`,
          comment: "Seen",
          userEmail: email,
          userName: name,
        },
      },
    },
    { new: true },
  ).exec();
  return { doc: updated, message: "Acknowledged" };
}

/* ───────────────────────── withdraw ───────────────────────── */

/**
 * The requester withdraws ("revokes") a request that is still pending. Moved
 * here unchanged from PUT /requests/:id/revoke: the waiting workflow step is
 * marked WITHDRAWN (F4); a workflow request tells the approver who was
 * waiting and the watchers (D13); a request without a workflow sends nothing.
 */
async function withdraw(requestId: string, workspaceId: any, actor: ActionActor, input: ActionInput): Promise<ActionResult> {
  const filter: AnyObj = { _id: requestId };
  if (workspaceId) filter.workspaceId = workspaceId;
  const doc: any = await ApprovalRequest.findOne(filter);
  if (!doc) throw new DecisionError(404, "", "Request not found");

  if (!isOwnerOfRequest(doc, { sub: actor.userId, email: actor.email }) && !actor.staff) {
    throw new DecisionError(403, "", "Only the requester can revoke this request");
  }

  const statusNow = str(doc.status).toLowerCase();
  // §24.3 b: approved but still with the client's travel desk (never sent to
  // Plumtrips) — the requester may withdraw it there too.
  const atDesk = waitingAtDesk(doc);
  if (statusNow !== "pending" && !atDesk) {
    throw new DecisionError(400, "", "Only pending requests can be revoked");
  }
  // Ops cancelling a request before it was decided leaves its status pending
  // (PUT /admin/:id/cancel); it is closed all the same, so there is nothing to
  // revoke — and nobody must be told it was "withdrawn".
  if (str(doc.adminState).toLowerCase() === "cancelled" || str(doc.stage).toUpperCase() === "BOOKING_CANCELLED") {
    throw new DecisionError(400, "ALREADY_CANCELLED", "This request was cancelled by the travel desk; there is nothing to revoke.");
  }

  const comment = str(input.reason);
  const stop = stopWorkflowSet(doc.toObject ? doc.toObject() : doc, "WITHDRAWN");
  const updated = await ApprovalRequest.findOneAndUpdate(
    atDesk ? { ...filter, status: "approved", adminState: CLIENT_DESK } : filter,
    {
      $set: {
        status: "declined",
        stage: "REQUEST_DECLINED",
        adminState: "cancelled",
        "meta.revoked": true,
        ...stop,
        ...(atDesk ? { "meta.travelDesk.state": "WITHDRAWN", "meta.travelDesk.withdrawnAt": new Date() } : {}),
      },
      $push: {
        history: {
          action: "revoked",
          at: new Date(),
          by: str(actor.userId) || "unknown",
          comment: comment || "Revoked by requester",
          userEmail: norm(actor.email),
          userName: str(actor.name),
        },
      },
    },
    { new: true },
  );

  if (updated && hasWorkflow(updated)) {
    const ar = updated.toObject ? updated.toObject() : updated;
    const name = str(actor.name) || str(ar.frontlinerName);
    // At the travel desk: the travel admins hear (not the approver, who already decided).
    const ctx = atDesk
      ? { ar, actorEmail: norm(actor.email), actorName: name, reason: comment, wasPending: false, toDesk: true }
      : { ar, actorEmail: norm(actor.email), actorName: name, reason: comment, wasPending: true };
    await notifySafely("request_withdrawn", ctx);
    await notifySafely("request_watcher_fyi", { ...ctx, watcherEvent: "withdrawn" });
  }
  if (atDesk && !updated) throw new DecisionError(409, "NOT_AT_TRAVEL_DESK", "Your travel desk has already acted on this request.");
  return { doc: updated, message: "Request revoked" };
}
