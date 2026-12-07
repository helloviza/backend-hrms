// apps/backend/src/services/travelDeskPhase.ts
//
// The client's travel desk (docs/audits/request-workflow-audit.md §24.3 b,
// defaults §24.8). Only for a request raised under an approval workflow whose
// snapshot has travelDesk enabled with at least one admin; every other
// request runs today's code.
//
//   On the last approval: status approved, stage as today, adminState
//   "client_desk", meta.travelDesk.state WAITING — NOT the ops queue. The
//   travel admins get travel_desk_pending.
//
//   A travel admin (an email on the request's snapshot list, still active in
//   the workspace) then either:
//     - sends it to Plumtrips: client_desk → pending, then enterOpsQueue
//       exactly as an approval does today; the requester and the watchers hear;
//     - books it themselves ("Booked by us"): a booking reference (required)
//       and optional PDF / image files; the request completes through the one
//       markRequestDone path (booking_done to everyone, files attached). No
//       Plumtrips booking exists, so Travel Spend, Policy Compliance spend and
//       invoices do not include it.
//   A travel admin cannot return or decline a request (§24.8): the requester
//   can still withdraw it while it waits here.
//
//   Requests that never reached Plumtrips (WAITING, BOOKED by the client,
//   WITHDRAWN while waiting) are kept out of every staff queue list
//   (STAFF_QUEUE_ONLY).
//
// Reached only through services/requestActions.ts performRequestAction.
import ApprovalRequest from "../models/ApprovalRequest.js";
import { DecisionError, enterOpsQueue } from "./approvalDecisions.js";
import { isUserInactive } from "./approvalDeciders.js";
import { actorName as lookupActorName, SYSTEM_ACTOR, userNames } from "./actorNames.js";
import { notifySafely } from "./approvalEmails/dispatch.js";
import { refreshDeskFromLive } from "./travelDeskList.js";
import { markRequestDone } from "./approvalProgress.js";
import { hasWorkflow } from "./approvalWorkflow/engine.js";
import type { ActionActor, ActionInput, ActionResult } from "./requestActions.js";
import { deskEditsSummary, hasDeskEdits, planDeskEdits, checkSplit, serviceText, type DeskChange } from "./travelDeskEdits.js";
import { bookingTypeOfRequestItem } from "./bookingDocuments.js";
import { itemKeyOf } from "./requestItems.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();

export const CLIENT_DESK = "client_desk";
export type TravelDeskState = "WAITING" | "SENT" | "BOOKED" | "WITHDRAWN";

/** States of a request that never reached the Plumtrips ops queue. */
export const CLIENT_ONLY_STATES: TravelDeskState[] = ["WAITING", "BOOKED", "WITHDRAWN"];
/** Mongo filter: rows that belong in a staff queue list (absent meta.travelDesk = every request today). */
export const STAFF_QUEUE_ONLY = { "meta.travelDesk.state": { $nin: CLIENT_ONLY_STATES } };
/** Wrap a staff queue filter so client-desk-only requests never appear. */
export const staffQueueFilter = <T extends AnyObj>(filter: T): AnyObj => ({ $and: [filter, STAFF_QUEUE_ONLY] });

export const MAX_DESK_FILES = 5;
export const MAX_DESK_FILE_BYTES = 10 * 1024 * 1024;
export const DESK_FILE_TYPES = ["application/pdf", "image/jpeg", "image/png"];

/** The request's travel-desk admins (snapshot), or [] when its travel desk is off. */
export function deskAdminsOf(ar: AnyObj): string[] {
  if (!hasWorkflow(ar) || !ar.workflow.travelDesk?.enabled) return [];
  return (ar.workflow.travelDesk.adminEmails || []).map(norm).filter(Boolean);
}

/** §25: the request's travel desk has the per-service options (edits / split) on. */
export function perServiceDesk(ar: AnyObj): boolean {
  const o = ar?.workflow?.travelDesk?.options;
  return !!(o?.edits || o?.split);
}

/** Does an approval of this request go to the client's travel desk instead of the ops queue? */
export function travelDeskOn(ar: AnyObj): boolean {
  return deskAdminsOf(ar).length > 0;
}

export function isDeskAdmin(ar: AnyObj, email: string): boolean {
  const e = norm(email);
  return !!e && deskAdminsOf(ar).includes(e);
}

export function waitingAtDesk(ar: AnyObj): boolean {
  return str(ar?.adminState) === CLIENT_DESK && str(ar?.status).toLowerCase() === "approved";
}

/** The $set an approval writes instead of adminState "pending" (with travelDeskOn). */
export function deskWaitingSet(now = new Date()): AnyObj {
  return { adminState: CLIENT_DESK, "meta.travelDesk.state": "WAITING", "meta.travelDesk.since": now };
}

/**
 * The request has just been approved into the client's travel desk: tell
 * the travel admins (one email each, with their own one-time links once
 * issued). Never throws.
 */
export async function enterTravelDesk(ar: AnyObj, approvedByName?: string, approvedByEmail?: string) {
  // §28 B: a company with a live desk list — the people on it now, not at submit.
  await refreshDeskFromLive(ar).catch(() => null);
  await recordDeskArrival(ar);
  // One-time "Send to Plumtrips" / "Booked by us" links per travel admin (§24.7 item 4).
  // No links (e.g. the store is down): the email falls back to the inbox button.
  const deskLinks = await import("./actionTokens.js")
    .then((m) => m.issueDeskLinks(ar))
    .catch(() => undefined);
  await notifySafely("travel_desk_pending", {
    ar,
    deskLinks,
    actorName: approvedByName,
    toDesk: true,
    sender: approvedByEmail ? { name: approvedByName || "", email: approvedByEmail } : undefined,
  });
}

/** History action of the row written when a request arrives at the client's travel desk. */
export const DESK_ARRIVAL_ACTION = "travel_desk_waiting";

/**
 * §28 G2: the trail shows when a request arrived at the travel desk and who it
 * waits for (the desk's names at that moment). Once per stay at the desk;
 * never throws (the request is already at the desk either way).
 */
export async function recordDeskArrival(ar: AnyObj): Promise<void> {
  try {
    const emails = deskAdminsOf(ar);
    const names = await userNames(emails);
    const who = emails.map((e) => names.get(e) || e).join(", ");
    const at = ar?.meta?.travelDesk?.since ? new Date(ar.meta.travelDesk.since) : new Date();
    await ApprovalRequest.updateOne(
      { _id: ar._id, adminState: CLIENT_DESK, history: { $not: { $elemMatch: { action: DESK_ARRIVAL_ACTION, at } } } },
      {
        $push: {
          history: {
            action: DESK_ARRIVAL_ACTION,
            at,
            by: "system",
            comment: who ? `Waiting for the travel desk: ${who}` : "Waiting for the travel desk",
            ...SYSTEM_ACTOR,
          },
        },
      },
    ).exec();
  } catch (err: any) {
    console.error("[travel-desk] arrival history row failed", { requestId: String(ar?._id || ""), error: err?.message });
  }
}

/* ───────────────────────── the travel admin's two actions ───────────────────────── */

function deskRefusal(ar: AnyObj): DecisionError {
  const state = str(ar?.meta?.travelDesk?.state);
  const who = str(ar?.meta?.travelDesk?.by?.name || ar?.meta?.travelDesk?.bookedBy?.name);
  if (state === "SENT") return new DecisionError(409, "ALREADY_SENT", `${who || "Your travel desk"} already sent this request to Plumtrips.`);
  if (state === "BOOKED") return new DecisionError(409, "ALREADY_BOOKED", `${who || "Your travel desk"} already booked this request.`);
  if (state === "WITHDRAWN" || ar?.meta?.revoked) return new DecisionError(409, "WITHDRAWN", "The requester withdrew this request.");
  return new DecisionError(409, "NOT_AT_TRAVEL_DESK", "This request is not waiting for your travel desk.");
}

export async function travelDeskAction(
  action: "travel_desk_send" | "travel_desk_booked" | "travel_desk_split",
  requestId: string,
  workspaceId: any,
  actor: ActionActor,
  input: ActionInput,
): Promise<ActionResult> {
  const filter: AnyObj = { _id: requestId };
  if (workspaceId) filter.workspaceId = workspaceId;
  const ar: any = await ApprovalRequest.findOne(filter).lean().exec();
  if (!ar) throw new DecisionError(404, "NOT_FOUND", "Request not found");
  const email = norm(actor.email);
  if (!isDeskAdmin(ar, email)) {
    throw new DecisionError(403, "NOT_A_TRAVEL_ADMIN", "Only your company's travel admins can book this request or send it to Plumtrips.");
  }
  if (!waitingAtDesk(ar)) throw deskRefusal(ar);
  if (await isUserInactive(email, ar.workspaceId || ar.meta?.customerWorkspaceId)) {
    throw new DecisionError(403, "NOT_A_TRAVEL_ADMIN", "Your account is not active.");
  }

  const name = str(actor.name) || (await lookupActorName({ email, sub: actor.userId, via: actor.via === "app" ? "app" : "email" } as any)) || email;
  const now = new Date();
  const who = { email, name, userId: str(actor.userId), via: actor.via };
  const prefix = actor.via === "app" ? "" : `${actor.via}_`;
  const by = actor.via === "app" ? str(actor.userId) || "unknown" : `${actor.via}:${email}`;

  if (action === "travel_desk_split") return splitAction(ar, actor, input, { email, name, who, prefix, by, now });

  if (action === "travel_desk_send") {
    // §25 A: the travel admin's note / preference changes / added services / not needed, validated first.
    const edits = hasDeskEdits(input.desk) ? await planDeskEdits(ar, input.desk!, { email, name }, now) : null;
    const summary = edits ? deskEditsSummary(edits.note, edits.changes) : "";
    const claimed = await ApprovalRequest.findOneAndUpdate(
      { _id: ar._id, status: "approved", adminState: CLIENT_DESK },
      {
        $set: { adminState: "pending", "meta.travelDesk.state": "SENT", "meta.travelDesk.sentAt": now, "meta.travelDesk.by": who, ...(edits?.set || {}) },
        $push: {
          history: {
            action: `${prefix}travel_desk_sent`,
            at: now,
            by,
            comment: summary ? `Sent to Plumtrips by the travel desk. ${summary}` : "Sent to Plumtrips by the travel desk",
            userEmail: email,
            userName: name,
          },
        },
      },
      { new: true },
    ).exec();
    if (!claimed) throw deskRefusal((await ApprovalRequest.findById(ar._id).lean().exec()) || ar);
    const doc: any = claimed.toObject ? claimed.toObject() : claimed;
    const ctx = { ar: doc, actorEmail: email, actorName: name };
    await Promise.all([
      notifySafely("travel_desk_sent", ctx),
      notifySafely("request_watcher_fyi", { ...ctx, watcherEvent: "sent_to_plumtrips" }),
      // §25 D: the approver sees the travel desk's note and changes (per-service options only).
      ...(perServiceDesk(doc) ? [notifySafely("travel_desk_sent_approver", ctx)] : []),
    ]);
    // Now it is in the ops queue: auto-allocation and the desk hears, exactly as an approval today.
    await enterOpsQueue(doc, name);
    return { doc: (await ApprovalRequest.findById(ar._id).exec()) || claimed, message: "Sent to Plumtrips" };
  }

  // travel_desk_booked
  const reference = str(input.reference).slice(0, 120);
  if (!reference) throw new DecisionError(400, "REFERENCE_REQUIRED", "Enter the booking reference (PNR or confirmation number).");
  const files = Array.isArray(input.files) ? input.files : [];
  if (files.length > MAX_DESK_FILES) throw new DecisionError(400, "TOO_MANY_FILES", `Attach at most ${MAX_DESK_FILES} files.`);
  const docs = files.map((f, i) => ({
    attachmentId: `td-${now.getTime()}-${i}`,
    type: "document",
    filename: str(f.filename) || `document-${i + 1}.pdf`,
    s3Key: str(f.s3Key),
    size: Number(f.size) || 0,
    mime: str(f.contentType) || "application/pdf",
    uploadedAt: now,
    source: "TRAVEL_DESK",
  }));
  const claimed = await ApprovalRequest.findOneAndUpdate(
    { _id: ar._id, status: "approved", adminState: CLIENT_DESK },
    {
      $set: {
        adminState: "done",
        "meta.travelDesk.state": "BOOKED",
        "meta.travelDesk.reference": reference,
        "meta.travelDesk.bookedAt": now,
        "meta.travelDesk.bookedBy": who,
        "meta.completedBy": "TRAVEL_DESK",
        // Never emailed twice by a later "documents ready".
        "meta.documentsEmailed": docs.map((d) => d.attachmentId),
      },
      ...(docs.length ? { $push: { "meta.bookingDocuments": { $each: docs } } } : {}),
    },
    { new: true },
  ).exec();
  if (!claimed) throw deskRefusal((await ApprovalRequest.findById(ar._id).lean().exec()) || ar);

  const doc: any = await ApprovalRequest.findById(ar._id).exec();
  const out = await markRequestDone({
    doc,
    admin: { sub: str(actor.userId) || undefined, email, name },
    comment: `Booked by the travel desk — reference: ${reference}`,
    extraAttachments: docs.map((d) => ({ filename: d.filename, s3Key: d.s3Key, contentType: d.mime })),
    byClient: true,
  });
  if (prefix) {
    // Out-of-app booking (email link, later WhatsApp): say so on the history row markRequestDone wrote.
    await ApprovalRequest.updateOne(
      { _id: ar._id, "history.action": "travel_desk_booked" },
      { $set: { "history.$.action": `${prefix}travel_desk_booked`, "history.$.by": by } },
    ).exec();
  }
  return { doc: (await ApprovalRequest.findById(ar._id).exec()) || out.doc, message: "Marked as booked" };
}

/* ───────────────────────── §25 B: per-service split ───────────────────────── */

/**
 * The travel admin settles each service: booked by us (reference + files),
 * send to Plumtrips, or not needed. Booked and not-needed services are
 * recorded per service (meta.services[key]); their files join the request's
 * documents, owned by "travel-desk" so a Plumtrips booking's re-sync never
 * takes them. Anything sent → the request enters the ops queue with only
 * those services to book; nothing sent → it is complete now (booking_done,
 * the per-service table). Validated first (checkSplit), in one atomic claim.
 */
async function splitAction(
  ar: AnyObj,
  actor: ActionActor,
  input: ActionInput,
  c: { email: string; name: string; who: AnyObj; prefix: string; by: string; now: Date },
): Promise<ActionResult> {
  const files = Array.isArray(input.split?.files) ? input.split!.files : [];
  const choices = checkSplit(ar, input.split?.items, files.map((f) => str(f.key)));
  const items: AnyObj[] = (Array.isArray(ar.cartItems) ? ar.cartItems : []).map((it: AnyObj, i: number) => ({ ...it, itemKey: itemKeyOf(it, i) }));
  const itemOf = (k: string) => items.find((it) => it.itemKey === k)!;
  const docs = files.map((f, i) => ({
    attachmentId: `td-${c.now.getTime()}-${i}`,
    type: "document",
    filename: str(f.filename) || `document-${i + 1}.pdf`,
    s3Key: str(f.s3Key),
    size: Number(f.size) || 0,
    mime: str(f.contentType) || "application/pdf",
    uploadedAt: c.now,
    source: "TRAVEL_DESK",
    itemKey: str(f.key),
    manualBookingId: "travel-desk",
  }));
  const services: AnyObj = { ...(ar.meta?.services || {}) };
  const changes: DeskChange[] = [];
  for (const ch of choices) {
    const it = itemOf(ch.key);
    const service = bookingTypeOfRequestItem(it.type);
    if (ch.choice === "booked") {
      services[ch.key] = {
        status: "CLIENT_BOOKED",
        reference: ch.reference,
        files: docs.filter((d) => d.itemKey === ch.key).map((d) => d.attachmentId),
        by: { email: c.email, name: c.name },
        at: c.now,
        via: "travel_desk",
      };
      changes.push({ key: ch.key, service, kind: "client_booked", text: `Booked by the travel desk: ${serviceText(it)} — ${ch.reference}` });
    } else if (ch.choice === "not_needed") {
      services[ch.key] = { status: "NOT_NEEDED", reason: ch.reason, by: { email: c.email, name: c.name }, at: c.now, via: "travel_desk" };
      changes.push({ key: ch.key, service, kind: "not_needed", text: `Not needed: ${serviceText(it)} — ${ch.reason}` });
    } else {
      changes.push({ key: ch.key, service, kind: "sent", text: `Sent to Plumtrips: ${serviceText(it)}` });
    }
  }
  const sending = choices.filter((ch) => ch.choice === "send");
  const summary = changes.map((x) => x.text).join("; ");
  const note = str((input as AnyObj).split?.note).slice(0, 1000);
  const common: AnyObj = {
    "meta.services": services,
    "meta.travelDesk.split": true,
    "meta.travelDesk.changes": changes,
    ...(note ? { "meta.travelDesk.note": note } : {}),
  };
  const push = docs.length ? { "meta.bookingDocuments": { $each: docs } } : {};

  if (sending.length) {
    const claimed = await ApprovalRequest.findOneAndUpdate(
      { _id: ar._id, status: "approved", adminState: CLIENT_DESK },
      {
        $set: { adminState: "pending", "meta.travelDesk.state": "SENT", "meta.travelDesk.sentAt": c.now, "meta.travelDesk.by": c.who, ...common },
        $push: {
          ...push,
          history: { action: `${c.prefix}travel_desk_split`, at: c.now, by: c.by, comment: `Split by the travel desk. ${summary}`, userEmail: c.email, userName: c.name },
        },
      },
      { new: true },
    ).exec();
    if (!claimed) throw deskRefusal((await ApprovalRequest.findById(ar._id).lean().exec()) || ar);
    const doc: any = claimed.toObject ? claimed.toObject() : claimed;
    const ctx = { ar: doc, actorEmail: c.email, actorName: c.name };
    await Promise.all([
      notifySafely("travel_desk_sent", ctx),
      notifySafely("request_watcher_fyi", { ...ctx, watcherEvent: "sent_to_plumtrips" }),
      notifySafely("travel_desk_sent_approver", ctx),
    ]);
    await enterOpsQueue(doc, c.name);
    return { doc: (await ApprovalRequest.findById(ar._id).exec()) || claimed, message: `Sent ${sending.length} service${sending.length === 1 ? "" : "s"} to Plumtrips` };
  }

  // Nothing to send: booked (and not needed) by the client — complete now.
  const refs = choices.filter((ch) => ch.choice === "booked").map((ch) => ch.reference!);
  const claimed = await ApprovalRequest.findOneAndUpdate(
    { _id: ar._id, status: "approved", adminState: CLIENT_DESK },
    {
      $set: {
        adminState: "done",
        "meta.travelDesk.state": "BOOKED",
        "meta.travelDesk.reference": refs.join(", "),
        "meta.travelDesk.bookedAt": c.now,
        "meta.travelDesk.bookedBy": c.who,
        "meta.completedBy": "TRAVEL_DESK",
        "meta.documentsEmailed": docs.map((d) => d.attachmentId),
        ...common,
      },
      ...(docs.length ? { $push: push } : {}),
    },
    { new: true },
  ).exec();
  if (!claimed) throw deskRefusal((await ApprovalRequest.findById(ar._id).lean().exec()) || ar);
  const doc: any = await ApprovalRequest.findById(ar._id).exec();
  const out = await markRequestDone({
    doc,
    admin: { sub: str(actor.userId) || undefined, email: c.email, name: c.name },
    comment: `Booked by the travel desk. ${summary}`,
    extraAttachments: docs.map((d) => ({ filename: d.filename, s3Key: d.s3Key, contentType: d.mime })),
    byClient: true,
  });
  if (c.prefix) {
    await ApprovalRequest.updateOne(
      { _id: ar._id, "history.action": "travel_desk_booked" },
      { $set: { "history.$.action": `${c.prefix}travel_desk_booked`, "history.$.by": c.by } },
    ).exec();
  }
  return { doc: (await ApprovalRequest.findById(ar._id).exec()) || out.doc, message: "Marked as booked" };
}
