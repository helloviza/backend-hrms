// apps/backend/src/services/approvalEmails/channels/email.ts
//
// The EMAIL channel: one approval event → rendered HTML (templates.ts) →
// the outbox (services/emailOutbox.ts), which sends at once and retries.
// This is the code notifyApproval ran before the event / channel split,
// moved here unchanged; events.golden.test.ts proves every email is the same.
import { DESK_EMAIL, isStaffEmail } from "../../actorNames.js";
import { enqueueEmail, type OutboxResult } from "../../emailOutbox.js";
import type { MailAttachment } from "../../../utils/mailer.js";
import type { ApprovalEmailEvent, EmailEventSpec } from "../map.js";
import { renderApprovalEmail, type EmailCtx } from "../templates.js";
import { caseCode } from "../links.js";
import type { Person } from "../events.js";

export type EmailDelivery = {
  event: ApprovalEmailEvent;
  spec: EmailEventSpec;
  ctx: EmailCtx;
  to: Person[];
  cc: Person[];
  attachments?: Array<MailAttachment & { s3Key?: string }>;
  onSent?: Record<string, any> | null;
  onFailed?: Record<string, any> | null;
};

/** Events the requester causes: under sender mode ACTOR they come from the requester. */
const REQUESTER_EVENTS = new Set<ApprovalEmailEvent>([
  "request_submitted_approver",
  "request_submitted_leaders",
  "request_resent",
  "request_resubmitted",
  "clarification_answered",
]);

/**
 * The workspace person who caused this email (stamped on the outbox row; the
 * send-time sender rule decides whether it is used). Never staff.
 */
export function actorOf(event: ApprovalEmailEvent, ctx: EmailCtx): { actorName: string; actorEmail: string } {
  const ar = ctx.ar || {};
  let p: { name?: string; email?: string } | null | undefined = ctx.sender;
  if (p === undefined) {
    if (ctx.actorEmail) p = { name: ctx.actorName, email: ctx.actorEmail };
    else if (REQUESTER_EVENTS.has(event) || (event === "request_watcher_fyi" && ctx.watcherEvent === "submitted"))
      p = { name: ar.frontlinerName, email: ar.frontlinerEmail };
  }
  const email = String(p?.email || "").trim().toLowerCase();
  if (!email || isStaffEmail(email)) return { actorName: "", actorEmail: "" };
  return { actorName: String(p?.name || "").trim(), actorEmail: email };
}

export async function deliverEmail(d: EmailDelivery): Promise<OutboxResult[]> {
  const { event, spec, ctx } = d;
  const to = d.to.map((p) => p.email);
  const cc = d.cc.map((p) => p.email);
  const replyTo = spec.replyTo === "desk" ? DESK_EMAIL : "";
  const base = {
    event,
    replyTo,
    requestId: ctx.ar?._id || null,
    proposalId: ctx.proposal?._id || null,
    caseCode: caseCode(ctx.ar),
    customerName: String(ctx.ar?.customerName || ""),
    ...actorOf(event, ctx),
  };

  if (spec.perRecipient) {
    // Each recipient gets their own decision links.
    return Promise.all(
      to.map((r) => {
        const m = renderApprovalEmail(event, ctx, r);
        return enqueueEmail({ ...base, kind: m.kind, to: [r], subject: m.subject, html: m.html });
      }),
    );
  }
  const m = renderApprovalEmail(event, ctx, to[0]);
  return [
    await enqueueEmail({
      ...base,
      kind: m.kind,
      to,
      cc,
      subject: m.subject,
      html: m.html,
      attachments: d.attachments,
      onSent: d.onSent,
      onFailed: d.onFailed,
    }),
  ];
}
