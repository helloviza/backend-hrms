// apps/backend/src/services/actionTokens.ts
//
// Short server-side action links (§24.7 item 4). A token names one request,
// one step of it, one login and the actions allowed there; it is single use
// and expires with the email it came in (APPROVAL_LINK_EXPIRY_HOURS, so the
// email's "valid for 72 hours" line stays true).
//
// Used today by the travel desk email (travel_desk_pending: "Send to
// Plumtrips" / "Booked by us"). The existing approver decision links
// (utils/approvalLinkToken.ts) are unchanged.
//
// Use is two-phase: claimActionToken marks it used before the action runs, so
// a double click cannot act twice; releaseActionToken gives it back when the
// action was refused (nothing happened, the link still works).
//
// "ra.<token>.<code>" is the button payload form, for a channel that can only
// carry a short string (WhatsApp quick replies, later).
import crypto from "crypto";
import mongoose from "mongoose";
import ActionToken, { type ActionTokenDoc } from "../models/ActionToken.js";
import User from "../models/User.js";
import { APPROVAL_LINK_EXPIRY_HOURS } from "../utils/approvalLinkToken.js";
import { frontendBaseUrl } from "../routes/approvals.security.js";
import type { RequestAction } from "./requestActions.js";
import { deskAdminsOf } from "./travelDeskPhase.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();

export const TOKEN_RX = /^[A-Za-z0-9_-]{22}$/;
export const DESK_STEP = "travel_desk";
export const DESK_ACTIONS: RequestAction[] = ["travel_desk_send", "travel_desk_booked", "travel_desk_split"];

/** A link that may book may also split (§25 B; links issued before split existed carry send + booked). */
export function tokenAllows(actions: string[], action: RequestAction): boolean {
  return actions.includes(action) || (action === "travel_desk_split" && actions.includes("travel_desk_booked"));
}

export class ActionTokenError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 128 random bits, base64url: 22 characters. */
export function newTokenId(): string {
  return crypto.randomBytes(16).toString("base64url");
}

export async function issueActionToken(opts: {
  requestId: any;
  workspaceId?: any;
  step: string;
  email: string;
  userId?: string;
  actions: RequestAction[];
  hours?: number;
  channel?: "email" | "whatsapp";
}): Promise<string> {
  const id = newTokenId();
  await ActionToken.create({
    _id: id,
    requestId: opts.requestId,
    workspaceId: opts.workspaceId || null,
    step: opts.step,
    email: norm(opts.email),
    userId: str(opts.userId),
    actions: opts.actions,
    expiresAt: new Date(Date.now() + (opts.hours ?? APPROVAL_LINK_EXPIRY_HOURS) * 3600_000),
    channel: opts.channel || "email",
  });
  return id;
}

export const actionLinkUrl = (token: string, intent?: string) =>
  `${frontendBaseUrl()}/a/${token}${intent ? `?do=${encodeURIComponent(intent)}` : ""}`;

/**
 * travel_desk_pending: one token per travel admin of the request (both
 * actions; whichever they use first spends it). email → { send, booked } URLs.
 */
export async function issueDeskLinks(ar: AnyObj): Promise<Record<string, { send: string; booked: string }>> {
  const out: Record<string, { send: string; booked: string }> = {};
  const emails = deskAdminsOf(ar);
  // Their login ids, so a link action is recorded against the person (as in-app).
  const ids = new Map(
    ((await User.find({ email: { $in: emails } }).select("_id email").lean().exec()) as any[]).map((u) => [norm(u.email), String(u._id)]),
  );
  for (const email of emails) {
    const token = await issueActionToken({ requestId: ar._id, workspaceId: ar.workspaceId, step: DESK_STEP, email, userId: ids.get(email), actions: DESK_ACTIONS });
    out[email] = { send: actionLinkUrl(token, "send"), booked: actionLinkUrl(token, "booked") };
  }
  return out;
}

/** The token row, or why it cannot be used. `allowUsed`: a used token still describes itself (GET). */
export async function loadActionToken(token: string, opts: { allowUsed?: boolean } = {}): Promise<ActionTokenDoc> {
  if (!TOKEN_RX.test(str(token))) throw new ActionTokenError(404, "LINK_NOT_FOUND", "This link is not valid. Open Plumbox to see the request.");
  const row: any = await ActionToken.findById(token).lean().exec();
  if (!row) throw new ActionTokenError(404, "LINK_NOT_FOUND", "This link is not valid. Open Plumbox to see the request.");
  if (!opts.allowUsed && row.usedAt) throw new ActionTokenError(409, "LINK_USED", "This link has already been used.");
  if (!opts.allowUsed && new Date(row.expiresAt).getTime() <= Date.now())
    throw new ActionTokenError(410, "LINK_EXPIRED", "This link has expired. Open Plumbox to act on the request.");
  return row;
}

/** Atomically mark the token used for `action`; refuses a used, expired or wrong-action token. */
export async function claimActionToken(token: string, action: RequestAction): Promise<ActionTokenDoc> {
  const row = await loadActionToken(token);
  if (!tokenAllows(row.actions, action)) throw new ActionTokenError(400, "ACTION_NOT_ALLOWED", "This link cannot do that.");
  const claimed: any = await ActionToken.findOneAndUpdate(
    { _id: token, usedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { usedAt: new Date(), usedAction: action } },
    { new: true },
  )
    .lean()
    .exec();
  if (!claimed) throw new ActionTokenError(409, "LINK_USED", "This link has already been used.");
  return claimed;
}

/** The action was refused: the link works again. */
export async function releaseActionToken(token: string): Promise<void> {
  await ActionToken.updateOne({ _id: token }, { $set: { usedAt: null, usedAction: "" } }).exec();
}

/** Every unused link of a request's step stops working (e.g. the request moved on). */
export async function revokeStepTokens(requestId: any, step: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(String(requestId))) return;
  await ActionToken.updateMany({ requestId, step, usedAt: null }, { $set: { expiresAt: new Date() } }).exec();
}

/* ───────────────────────── button payloads ───────────────────────── */

const CODE: Partial<Record<RequestAction, string>> = {
  approve: "a",
  decline: "d",
  clarify: "c",
  acknowledge: "k",
  travel_desk_send: "s",
  travel_desk_booked: "b",
};
const BY_CODE = Object.fromEntries(Object.entries(CODE).map(([a, c]) => [c, a])) as Record<string, RequestAction>;

/** "ra.<token>.<code>" — a quick-reply button payload. */
export function actionPayload(token: string, action: RequestAction): string {
  const c = CODE[action];
  if (!c || !TOKEN_RX.test(token)) throw new Error(`no payload for ${action}`);
  return `ra.${token}.${c}`;
}

export function parseActionPayload(payload: string): { token: string; action: RequestAction } | null {
  const m = /^ra\.([A-Za-z0-9_-]{22})\.([a-z])$/.exec(str(payload));
  if (!m || !BY_CODE[m[2]]) return null;
  return { token: m[1], action: BY_CODE[m[2]] };
}
