// apps/backend/src/services/approvalWorkflow/sender.ts
//
// S6 — email level A (docs/audits/request-workflow-audit.md §12.4): a
// workspace's approval emails go out from OUR address with the client's name
// as the display name ("StatusNeo Travel via Plumtrips <approvals@…>") and
// the client's reply-to. Display names work on any SMTP, Google included; the
// address itself never changes (levels B/C — the client's own domain or
// mailbox — are later).
//
// Read at SEND time (services/emailOutbox.ts calls customerSenderFor on every
// try), so a retry uses the current setting. Applies only to customer-facing
// events of a request raised under an approval workflow, while the workspace's
// workflow is in force. Everything else keeps today's From / Reply-To.
//
// Sender mode ACTOR (§24.7 item 3): an email a workspace person caused
// (outbox row actorEmail: the approver who decided, the requester who
// submitted, the travel admin who sent / booked it) goes out as
// "<Person> via Plumtrips" <our address>, replying to that person. Only when
// the actor is on the request (requester, chain, travel admins) or an active
// member of the workspace — never a Plumtrips staff address; anything else
// (reminders, ops actions) keeps the WORKSPACE sender above.
//
// Per-event on/off: eventEnabled — a client may switch off FYI events only;
// an event that carries a decision link cannot be switched off (the config
// validation refuses it, and this check ignores it anyway).
import mongoose from "mongoose";
import ApprovalRequest from "../../models/ApprovalRequest.js";
import { activeWorkflowFor } from "./store.js";
import { isWorkflowParticipant } from "./engine.js";
import User from "../../models/User.js";
import WorkspaceMembership from "../../models/WorkspaceMembership.js";
import { isStaffEmail } from "../actorNames.js";
import { mailFromAddress, type MailKind } from "../../utils/mailer.js";
import { APPROVAL_EMAIL_MAP } from "../approvalEmails/map.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();

/** Events whose email carries a decision link: never switchable. */
export function isLockedEvent(event: string): boolean {
  const spec: AnyObj | undefined = (APPROVAL_EMAIL_MAP as AnyObj)[event];
  return !!spec && (spec.link === "decision-request" || spec.link === "decision-proposal");
}

export function isCustomerEvent(event: string): boolean {
  const spec: AnyObj | undefined = (APPROVAL_EMAIL_MAP as AnyObj)[event];
  return !!spec && spec.audience === "customer";
}

/** Is this event switched off by the workspace's workflow config? (FYI events only.) */
export function eventEnabled(cfg: AnyObj | null, event: string): boolean {
  if (!cfg || isLockedEvent(event)) return true;
  return cfg?.email?.events?.[event]?.enabled !== false;
}

/**
 * The From / Reply-To for one outbox row now, or null for today's. `row`
 * needs event, kind and requestId.
 */
export async function customerSenderFor(row: AnyObj): Promise<{ from: string; replyTo: string } | null> {
  if (!isCustomerEvent(str(row?.event))) return null;
  const rid = str(row?.requestId);
  if (!mongoose.Types.ObjectId.isValid(rid)) return null;
  const ar: any = await ApprovalRequest.findOne({ _id: rid }).select("workspaceId frontlinerEmail workflow").lean().exec();
  if (!ar?.workflow) return null;
  const cfg: any = await activeWorkflowFor(ar.workspaceId);
  const sender = cfg?.email?.sender;
  if (str(sender?.mode) === "ACTOR") {
    const actor = await actorSender(ar, cfg, row);
    if (actor) return actor;
  }
  const name = str(sender?.displayName).replace(/["<>\r\n]/g, "");
  const replyTo = str(sender?.replyTo);
  if (!name && !replyTo) return null;
  const address = mailFromAddress((str(row?.kind) || "DEFAULT") as MailKind);
  return { from: name ? `"${name}" <${address}>` : "", replyTo };
}

const lower = (v: any) => str(v).toLowerCase();

/** Is `email` a person of this request's workspace (never staff)? */
async function isWorkspacePerson(ar: AnyObj, cfg: AnyObj, email: string): Promise<boolean> {
  if (!email || isStaffEmail(email)) return false;
  if (email === lower(ar?.frontlinerEmail) || isWorkflowParticipant(ar, email)) return true;
  const desk: string[] = (ar?.workflow?.travelDesk?.adminEmails || []).map(lower);
  const admins: string[] = (cfg?.email?.travelAdminEmails || []).map(lower);
  if (desk.includes(email) || admins.includes(email)) return true;
  const u: any = await User.findOne({ email }).select("_id").lean().exec();
  if (!u?._id || !ar?.workspaceId) return false;
  return !!(await WorkspaceMembership.exists({ userId: u._id, workspaceId: ar.workspaceId, status: "ACTIVE" }));
}

/** Sender mode ACTOR: "<Actor> via Plumtrips" <our address>, reply-to the actor; null = use the workspace sender. */
async function actorSender(ar: AnyObj, cfg: AnyObj, row: AnyObj): Promise<{ from: string; replyTo: string } | null> {
  const email = lower(row?.actorEmail);
  if (!(await isWorkspacePerson(ar, cfg, email))) return null;
  const clean = (v: any) => str(v).replace(/["<>\r\n]/g, "").slice(0, 60).trim();
  const name = (!str(row?.actorName).includes("@") && clean(row?.actorName)) || clean(email.split("@")[0]);
  const address = mailFromAddress((str(row?.kind) || "DEFAULT") as MailKind);
  return { from: `"${name} via Plumtrips" <${address}>`, replyTo: email };
}
