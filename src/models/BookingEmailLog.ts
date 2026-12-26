// apps/backend/src/models/BookingEmailLog.ts
//
// The permanent record of every booking ticket / voucher email
// (docs/audits/booking-emails-plan.md §7.1-C): which booking, why it was sent
// (auto on confirmation, a desk send, a resend), to / cc, how many blind
// copies, the subject, the files it carried, who sent it and how delivery
// went. No body and no file bytes. EmailOutbox keeps a delivered row only 30
// days; this log keeps who / what / when for good.
//
// Lifecycle: services/bookingEmails/send.ts inserts the row FIRST (status
// PENDING, no outboxId) — for an automatic send that insert is the claim the
// unique { groupKey, trigger: AUTO_CONFIRMED } index makes exactly-once. The
// outbox then updates the same row on every try (services/emailOutbox.ts →
// services/bookingEmails/log.ts): outboxId, PENDING → SENT | FAILED, or
// SKIPPED when the mailer did not send (DISABLE_EMAILS / no SMTP). A send
// that never reached the outbox (a PDF that would not render, attachments
// over the size cap) ends FAILED / SKIPPED with no outboxId.
//
// Never deleted: every delete path throws (same rule as RequestEmailLog).
// Not workspace-scoped by plugin: a Manual Booking's workspaceId is the
// Customer id, an SBT booking's the CustomerWorkspace id — both are kept
// (workspaceId, customerId) and every reader filters explicitly.
import mongoose, { Schema, type Document } from "mongoose";

export const BOOKING_EMAIL_KINDS = ["SBT_FLIGHT", "SBT_HOTEL", "MANUAL"] as const;
export type BookingEmailKind = (typeof BOOKING_EMAIL_KINDS)[number];

export const BOOKING_EMAIL_TRIGGERS = ["AUTO_CONFIRMED", "MANUAL", "RESEND"] as const;
export type BookingEmailTrigger = (typeof BOOKING_EMAIL_TRIGGERS)[number];

export const BOOKING_EMAIL_STATUSES = ["PENDING", "SENT", "FAILED", "SKIPPED"] as const;
export type BookingEmailStatus = (typeof BOOKING_EMAIL_STATUSES)[number];

export type BookingEmailAttachment = {
  filename: string;
  s3Key: string;
  /** UPLOAD = a Manual Booking file sent as uploaded; GENERATED = a PDF rendered for this send. */
  source: "UPLOAD" | "GENERATED";
  /** The Manual Booking attachment's id (UPLOAD only). */
  attachmentId?: mongoose.Types.ObjectId | null;
  size?: number;
};

export interface IBookingEmailLog extends Document {
  outboxId: mongoose.Types.ObjectId | null;
  bookingKind: BookingEmailKind;
  bookingId: mongoose.Types.ObjectId;
  /** The unit an automatic email is sent once for: the checkout row (SBT) / the booking (MB). */
  groupKey: string;
  trigger: BookingEmailTrigger;
  workspaceId: mongoose.Types.ObjectId | null;
  customerId: string;
  to: string[];
  cc: string[];
  /** BCC addresses are never stored on the log, only how many. */
  bccCount: number;
  subject: string;
  attachments: BookingEmailAttachment[];
  status: BookingEmailStatus;
  /** Why it was not sent (SKIPPED): MAILER_SKIPPED, ATTACHMENTS_TOO_LARGE, TEST_BOOKING, … */
  skipReason: string;
  attempts: number;
  /** Staff only; addresses redacted. */
  lastError: string;
  sentAt: Date | null;
  failedAt: Date | null;
  /** Who sent it: a staff/customer user, or the system (userId null, name "System"). */
  sentBy: { userId: mongoose.Types.ObjectId | null; name: string };
  /**
   * Desk sends / resends: what was sent (sorted TO + CC + files) as one string,
   * so the same email to the same people within the cooldown is refused
   * (services/bookingEmails/deskSend.ts). "" for automatic sends.
   */
  fingerprint: string;
  /** The /admin/sbt/offers item ids the email showed (slot order); [] = no offers. */
  offerIds: string[];
  createdAt: Date;
  updatedAt: Date;
}

const AttachmentSchema = new Schema<BookingEmailAttachment>(
  {
    filename: { type: String, default: "" },
    s3Key: { type: String, default: "" },
    source: { type: String, enum: ["UPLOAD", "GENERATED"], required: true },
    attachmentId: { type: Schema.Types.ObjectId, default: null },
    size: { type: Number, default: 0 },
  },
  { _id: false },
);

const BookingEmailLogSchema = new Schema<IBookingEmailLog>(
  {
    outboxId: { type: Schema.Types.ObjectId, default: null },
    bookingKind: { type: String, enum: BOOKING_EMAIL_KINDS, required: true },
    bookingId: { type: Schema.Types.ObjectId, required: true },
    groupKey: { type: String, required: true },
    trigger: { type: String, enum: BOOKING_EMAIL_TRIGGERS, required: true },
    workspaceId: { type: Schema.Types.ObjectId, default: null },
    customerId: { type: String, default: "" },
    to: { type: [String], default: [] },
    cc: { type: [String], default: [] },
    bccCount: { type: Number, default: 0 },
    subject: { type: String, default: "" },
    attachments: { type: [AttachmentSchema], default: [] },
    status: { type: String, enum: BOOKING_EMAIL_STATUSES, required: true, default: "PENDING" },
    skipReason: { type: String, default: "" },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: "" },
    sentAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    sentBy: {
      userId: { type: Schema.Types.ObjectId, default: null },
      name: { type: String, default: "System" },
    },
    fingerprint: { type: String, default: "" },
    offerIds: { type: [String], default: [] },
  },
  { timestamps: true },
);

// One log row per outbox row (a row that never reached the outbox has none).
BookingEmailLogSchema.index(
  { outboxId: 1 },
  { unique: true, partialFilterExpression: { outboxId: { $type: "objectId" } } },
);
// The idempotency guard: one automatic confirmation email per group, ever.
BookingEmailLogSchema.index(
  { groupKey: 1, trigger: 1 },
  { unique: true, partialFilterExpression: { trigger: "AUTO_CONFIRMED" } },
);
// The booking's email list (newest first).
BookingEmailLogSchema.index({ bookingKind: 1, bookingId: 1, createdAt: -1 });

export const BOOKING_EMAIL_LOG_KEEP = "BookingEmailLog is permanent: rows are never deleted.";
for (const op of ["deleteOne", "deleteMany", "findOneAndDelete", "findOneAndReplace", "replaceOne"] as const) {
  BookingEmailLogSchema.pre(op as any, function (next: any) {
    next(new Error(BOOKING_EMAIL_LOG_KEEP));
  });
}
BookingEmailLogSchema.pre("deleteOne", { document: true, query: false } as any, function (next: any) {
  next(new Error(BOOKING_EMAIL_LOG_KEEP));
});

const BookingEmailLog: mongoose.Model<IBookingEmailLog> =
  (mongoose.models.BookingEmailLog as mongoose.Model<IBookingEmailLog>) ||
  mongoose.model<IBookingEmailLog>("BookingEmailLog", BookingEmailLogSchema);

export default BookingEmailLog;
