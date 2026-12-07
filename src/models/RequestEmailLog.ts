// apps/backend/src/models/RequestEmailLog.ts
//
// The permanent record of every approval email sent about a request
// (docs/audits/request-workflow-audit.md §28.5 G1). EmailOutbox keeps a
// delivered row only 30 days (TTL on sentAt) and holds the full body; this
// log keeps who / what / when for good and holds no body and no file bytes —
// attachments are their file names only.
//
// One row per outbox row (outboxId, unique), written by services/emailOutbox.ts
// on the first try and updated as later tries settle it (PENDING → SENT |
// FAILED). Never deleted: every delete path throws. Not part of
// ApprovalRequest.history on purpose — history's latest comment drives the
// booking-history parse, and customers read history.
import mongoose, { Schema, type Document } from "mongoose";
import { workspaceScopePlugin } from "../plugins/workspaceScope.plugin.js";

export type RequestEmailStatus = "PENDING" | "SENT" | "FAILED";

export interface IRequestEmailLog extends Document {
  workspaceId: mongoose.Types.ObjectId;
  requestId: mongoose.Types.ObjectId;
  outboxId: mongoose.Types.ObjectId;
  /** APPROVAL_EMAIL_MAP key, e.g. request_submitted_approver. */
  event: string;
  /** From the map: "customer" emails may be shown to the client; "staff" never. */
  audience: "customer" | "staff";
  to: string[];
  cc: string[];
  fromName: string;
  fromAddress: string;
  replyTo: string;
  subject: string;
  attachmentNames: string[];
  status: RequestEmailStatus;
  attempts: number;
  /** When it was first tried (the outbox row's creation). */
  queuedAt: Date;
  sentAt: Date | null;
  failedAt: Date | null;
  /** SMTP error text: staff only. */
  lastError: string;
  /** LIVE = written as it was sent; BACKFILL = copied from an outbox row later (sender as resolved then). */
  source: "LIVE" | "BACKFILL";
  createdAt: Date;
  updatedAt: Date;
}

const RequestEmailLogSchema = new Schema<IRequestEmailLog>(
  {
    requestId: { type: Schema.Types.ObjectId, required: true, index: true },
    outboxId: { type: Schema.Types.ObjectId, required: true, unique: true },
    event: { type: String, required: true },
    audience: { type: String, enum: ["customer", "staff"], default: "staff" },
    to: { type: [String], default: [] },
    cc: { type: [String], default: [] },
    fromName: { type: String, default: "" },
    fromAddress: { type: String, default: "" },
    replyTo: { type: String, default: "" },
    subject: { type: String, default: "" },
    attachmentNames: { type: [String], default: [] },
    status: { type: String, enum: ["PENDING", "SENT", "FAILED"], required: true },
    attempts: { type: Number, default: 0 },
    queuedAt: { type: Date, required: true },
    sentAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    lastError: { type: String, default: "" },
    source: { type: String, enum: ["LIVE", "BACKFILL"], default: "LIVE" },
  },
  { timestamps: true },
);

RequestEmailLogSchema.plugin(workspaceScopePlugin);
RequestEmailLogSchema.index({ workspaceId: 1, requestId: 1, queuedAt: 1 });

export const EMAIL_LOG_KEEP = "RequestEmailLog is permanent: rows are never deleted.";
for (const op of ["deleteOne", "deleteMany", "findOneAndDelete", "findOneAndReplace", "replaceOne"] as const) {
  RequestEmailLogSchema.pre(op as any, function (next: any) {
    next(new Error(EMAIL_LOG_KEEP));
  });
}
RequestEmailLogSchema.pre("deleteOne", { document: true, query: false } as any, function (next: any) {
  next(new Error(EMAIL_LOG_KEEP));
});

const RequestEmailLog: mongoose.Model<IRequestEmailLog> =
  (mongoose.models.RequestEmailLog as mongoose.Model<IRequestEmailLog>) ||
  mongoose.model<IRequestEmailLog>("RequestEmailLog", RequestEmailLogSchema);

export default RequestEmailLog;
