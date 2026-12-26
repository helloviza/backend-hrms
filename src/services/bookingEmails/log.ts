// apps/backend/src/services/bookingEmails/log.ts
//
// BookingEmailLog writes from the outbox (services/emailOutbox.ts calls
// recordBookingEmail after every try, next to recordRequestEmail). The row
// was inserted by sendBookingEmail before the first try; this only moves it
// on. Never throws and never waits on a missing connection: a log problem
// must never fail or delay a send.
import mongoose from "mongoose";
import BookingEmailLog, { type BookingEmailStatus } from "../../models/BookingEmailLog.js";
import logger from "../../utils/logger.js";

type AnyObj = Record<string, any>;

export type BookingEmailOutcome = {
  status: "PENDING" | "SENT" | "FAILED";
  attempts: number;
  sentAt?: Date | null;
  failedAt?: Date | null;
  lastError?: string;
  /** The mailer reported ok without sending (DISABLE_EMAILS / no SMTP): logged SKIPPED, not SENT. */
  skipped?: boolean;
};

/** Email addresses in an error text → "***@domain" (the log is staff-only, but still no PII). */
export function redactEmails(s: string): string {
  return String(s || "").replace(/[A-Z0-9._%+-]+@([A-Z0-9.-]+\.[A-Z]{2,})/gi, "***@$1");
}

/** The status and fields one outcome writes. */
export function logUpdateOf(row: AnyObj, o: BookingEmailOutcome): AnyObj {
  const status: BookingEmailStatus = o.status === "SENT" && o.skipped ? "SKIPPED" : o.status;
  return {
    outboxId: row._id ?? null,
    status,
    attempts: Number(o.attempts || 0),
    ...(status === "SKIPPED" ? { skipReason: "MAILER_SKIPPED" } : {}),
    ...(status === "SENT" ? { sentAt: o.sentAt ?? new Date() } : {}),
    ...(status === "FAILED" ? { failedAt: o.failedAt ?? new Date() } : {}),
    lastError: redactEmails(String(o.lastError || "")).slice(0, 500),
  };
}

/** Moves the booking email's log row on after one outbox try. */
export async function recordBookingEmail(row: AnyObj, o: BookingEmailOutcome): Promise<void> {
  try {
    const logId = row?.bookingEmailLogId;
    if (!logId || !mongoose.Types.ObjectId.isValid(String(logId))) return;
    if (mongoose.connection.readyState !== 1) {
      logger.warn("[BookingEmailLog] not written: no database connection", { outboxId: String(row?._id || ""), event: row?.event });
      return;
    }
    await BookingEmailLog.updateOne({ _id: logId }, { $set: logUpdateOf(row, o) }).exec();
  } catch (err: any) {
    logger.error("[BookingEmailLog] write failed", { outboxId: String(row?._id || ""), event: row?.event, error: err?.message });
  }
}
