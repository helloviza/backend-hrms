// apps/backend/src/models/IdentityAccessLog.ts
//
// One row each time someone is handed ANOTHER person's full passport number
// or date of birth by the API (docs/audits/travel-clearance-readiness-audit.md
// §4.1 / H4). Written by services/identityPiiAccess.ts BEFORE the full value
// is put in a response: when the write fails, the caller gets the masked
// value instead. A person reading their own claimed record is not logged.
//
// Never holds the number or the DOB themselves — only who, whose, where and
// when. Append-only; nothing in the app updates or deletes a row.
//
// Approval-request travellers keep their own audit (ApprovalRequest.
// passportReveals, embedded beside the data it covers); this collection is
// for traveller profiles, visa cases and SBT booking passengers, which had
// no durable access record at all (middleware/audit.ts is a no-op).
import { Schema, model } from "mongoose";

export const IDENTITY_ACCESS_SUBJECT_TYPES = [
  "TRAVELLER_PROFILE",
  "MANUAL_BOOKING",
  "APPROVAL_REQUEST",
  "CONSUMER_PROFILE",
  "SBT_FLIGHT_BOOKING",
] as const;

/** Why the caller was allowed the full value (services/identityPiiAccess.ts). */
export const IDENTITY_ACCESS_BASES = [
  "WORKSPACE_LEADER",
  "SBT_BOOKER",
  "STAFF_IDENTITY_PII",
  "SUPERADMIN",
  "AUDITED_REVEAL",
] as const;

const IdentityAccessLogSchema = new Schema(
  {
    actorUserId: { type: String, trim: true, required: true },
    actorEmail: { type: String, trim: true, lowercase: true },
    basis: { type: String, enum: IDENTITY_ACCESS_BASES, required: true },
    subjectType: { type: String, enum: IDENTITY_ACCESS_SUBJECT_TYPES, required: true },
    subjectId: { type: String, trim: true, required: true },
    /** CustomerWorkspace _id the subject belongs to, when it has one. */
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", default: null },
    /** The API surface that released it, e.g. "GET /api/workspace/travellers/:id". */
    surface: { type: String, trim: true, required: true },
    /** Which values were released — names only, never the values. */
    fields: { type: [String], default: [] },
    /** Optional context id (visa application, booking) — never PII. */
    contextId: { type: String, trim: true, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

IdentityAccessLogSchema.index({ subjectType: 1, subjectId: 1, createdAt: -1 });
IdentityAccessLogSchema.index({ actorUserId: 1, createdAt: -1 });
IdentityAccessLogSchema.index({ workspaceId: 1, createdAt: -1 });

export default model("IdentityAccessLog", IdentityAccessLogSchema);
