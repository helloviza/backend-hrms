// apps/backend/src/services/requestEmailLog.ts
//
// Writes RequestEmailLog (models/RequestEmailLog.ts): the permanent record of
// every approval email about a request — type, to / cc, from name, reply-to,
// subject, attachment file names, sent time, delivery status. No body.
//
// Called by services/emailOutbox.ts after every try, and by the backfill
// script (scripts/request-email-log-backfill.ts) for outbox rows that existed
// before the log. Never throws: a log problem must never fail or delay a send.
import mongoose from "mongoose";
import RequestEmailLog, { type RequestEmailStatus } from "../models/RequestEmailLog.js";
import ApprovalRequest from "../models/ApprovalRequest.js";
import { APPROVAL_EMAIL_MAP } from "./approvalEmails/map.js";
import logger from "../utils/logger.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();

/** Only approval emails about a request are logged (not CSTEP, payment links, alerts…). */
export function isLoggedEmail(row: AnyObj): boolean {
  if (!row || str(row.transport) === "CSTEP") return false;
  if (!mongoose.Types.ObjectId.isValid(str(row.requestId))) return false;
  return Object.prototype.hasOwnProperty.call(APPROVAL_EMAIL_MAP, str(row.event));
}

/** `"Name" <a@b>` / `Name <a@b>` / `a@b` → { name, address }. */
export function splitFrom(header: string): { name: string; address: string } {
  const h = str(header);
  const m = h.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: str(m[1]), address: str(m[2]).toLowerCase() };
  return { name: "", address: h.toLowerCase() };
}

export type EmailLogOutcome = {
  status: RequestEmailStatus;
  attempts: number;
  /** The From header the try went out with (or would have). */
  fromHeader: string;
  replyTo: string;
  sentAt?: Date | null;
  failedAt?: Date | null;
  lastError?: string;
  source?: "LIVE" | "BACKFILL";
};

/** The log fields of one outbox row and the outcome of its latest try. */
export function logFieldsOf(row: AnyObj, o: EmailLogOutcome) {
  const audience = ((APPROVAL_EMAIL_MAP as AnyObj)[str(row.event)]?.audience === "customer" ? "customer" : "staff") as "customer" | "staff";
  const from = splitFrom(o.fromHeader);
  return {
    insert: {
      requestId: new mongoose.Types.ObjectId(str(row.requestId)),
      event: str(row.event),
      audience,
      to: (row.to || []).map((e: any) => str(e).toLowerCase()).filter(Boolean),
      cc: (row.cc || []).map((e: any) => str(e).toLowerCase()).filter(Boolean),
      subject: str(row.subject),
      attachmentNames: (row.attachments || []).map((a: AnyObj) => str(a?.filename)).filter(Boolean),
      queuedAt: row.createdAt ? new Date(row.createdAt) : new Date(),
      source: o.source || "LIVE",
    },
    set: {
      fromName: from.name,
      fromAddress: from.address,
      replyTo: str(o.replyTo).toLowerCase(),
      status: o.status,
      attempts: Number(o.attempts || 0),
      sentAt: o.sentAt ?? null,
      failedAt: o.failedAt ?? null,
      lastError: str(o.lastError).slice(0, 500),
    },
  };
}

/**
 * Record (or update) the log row for one outbox row. `row._id` is the outbox
 * id. Resolves the request's workspace itself. Never throws.
 */
export async function recordRequestEmail(row: AnyObj, o: EmailLogOutcome): Promise<void> {
  try {
    if (!isLoggedEmail(row) || !row?._id) return;
    // Never wait on a buffered write (no connection): the send must not hang on its log.
    if (mongoose.connection.readyState !== 1) {
      logger.warn("[RequestEmailLog] not written: no database connection", { outboxId: String(row._id), event: row.event });
      return;
    }
    let workspaceId = row.workspaceId;
    if (!workspaceId) {
      const ar: any = await ApprovalRequest.findOne({ _id: row.requestId }).select("workspaceId").lean().exec();
      workspaceId = ar?.workspaceId;
    }
    if (!workspaceId) return; // a request outside any workspace: nothing to scope it to
    const f = logFieldsOf(row, o);
    await RequestEmailLog.updateOne(
      { outboxId: row._id, workspaceId },
      { $setOnInsert: { ...f.insert, outboxId: row._id, workspaceId }, $set: f.set },
      { upsert: true },
    ).exec();
  } catch (err: any) {
    logger.error("[RequestEmailLog] write failed", { outboxId: String(row?._id || ""), event: row?.event, error: err?.message });
  }
}
