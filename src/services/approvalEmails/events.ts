// apps/backend/src/services/approvalEmails/events.ts
//
// The EVENT layer of approval notifications (docs/audits/request-workflow-
// audit.md §24.7 item 2). An event says WHO hears and WHY, independent of the
// channel that carries it:
//
//   - recipients      roles from the email map (map.ts), resolved by
//                     dispatch.ts recipientsFor — then turned into PEOPLE here
//                     ({ email, userId, name, waId }), once, so any channel
//                     can address them;
//   - actions         what each recipient may do from the message
//                     (EVENT_ACTIONS: an approver gets approve / decline /
//                     clarify, a travel admin send / booked, a watcher
//                     acknowledge). Every action is carried out by
//                     services/requestActions.ts performRequestAction;
//   - payload         a price-free summary of the request (eventPayload) for
//                     channels that don't render the HTML templates.
//
// Channels (channels/*.ts) turn one event into messages. Email is the only
// channel today (channels/email.ts = the templates + outbox, unchanged);
// WhatsApp plugs in later behind channelsFor without changing any event.
import User from "../../models/User.js";
import type { RequestAction } from "../requestActions.js";
import { APPROVAL_EMAIL_MAP, type ApprovalEmailEvent } from "./map.js";
import type { EmailCtx } from "./templates.js";
import { caseCode } from "./links.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();

/** One person an event reaches. `waId` is set only when verified (PlumConnect). */
export type Person = { email: string; userId: string; name: string; waId: string };

/** Resolve recipient emails to people — one lookup, order kept. Unknown emails (the ops desk) keep just the email. */
export async function resolvePeople(emails: string[]): Promise<Person[]> {
  const list = Array.from(new Set(emails.map(norm).filter(Boolean)));
  if (!list.length) return [];
  const rx = list.map((e) => new RegExp(`^${e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"));
  const users: AnyObj[] = await User.find({ email: { $in: rx } }).select("email name firstName lastName waId").lean().exec();
  const byEmail = new Map(users.map((u) => [norm(u.email), u]));
  return list.map((email) => {
    const u = byEmail.get(email);
    const name = u ? str([u.firstName, u.lastName].filter(Boolean).join(" ")) || str(u.name) : "";
    return { email, userId: u?._id ? String(u._id) : "", name, waId: str(u?.waId) };
  });
}

/**
 * The actions a recipient of this event may take from the message itself.
 * Events not listed carry no action (FYI, staff, progress).
 */
export const EVENT_ACTIONS: Partial<Record<ApprovalEmailEvent | string, RequestAction[]>> = {
  request_submitted_approver: ["approve", "decline", "clarify"],
  request_submitted_leaders: ["approve", "decline", "clarify"],
  request_step_pending: ["approve", "decline", "clarify"],
  request_resent: ["approve", "decline", "clarify"],
  request_resubmitted: ["approve", "decline", "clarify"],
  request_reminder: ["approve", "decline", "clarify"],
  request_passed_to_lead: ["approve", "decline", "clarify"],
  clarification_answered: ["approve", "decline", "clarify"],
  clarification_asked: ["answer"],
  request_watcher_fyi: ["acknowledge"],
  travel_desk_pending: ["travel_desk_send", "travel_desk_booked"],
};

export function actionsFor(event: string): RequestAction[] {
  return [...(EVENT_ACTIONS[event] || [])];
}

/** A price-free summary of the request an event is about — for non-HTML channels. */
export function eventPayload(event: string, ctx: EmailCtx): AnyObj {
  const ar = ctx.ar || {};
  const spec: AnyObj = (APPROVAL_EMAIL_MAP as AnyObj)[event] || {};
  const items = Array.isArray(ar.cartItems) ? ar.cartItems : [];
  return {
    event,
    label: str(spec.label),
    code: caseCode(ar),
    requestId: ar._id ? String(ar._id) : "",
    customer: str(ar.customerName),
    requester: str(ar.frontlinerName) || norm(ar.frontlinerEmail).split("@")[0],
    services: items.map((i: AnyObj) => str(i?.type)).filter(Boolean),
    purpose: ar.workflow?.purpose?.code ? str(ar.workflow.purpose.code) : "",
    actor: str(ctx.actorName),
    reason: str(ctx.reason),
    step: str(ctx.stepLabel),
  };
}

/** Which channels carry an event to one person. Email always; WhatsApp is not built yet. */
export type ChannelName = "email" | "whatsapp";
export function channelsFor(_cfg: AnyObj | null, _person: Person): ChannelName[] {
  // channels.whatsapp is refused by the config validator until the WhatsApp
  // adapter exists, so this stays email-only for every workspace.
  return ["email"];
}

