// apps/backend/src/models/SbtRealBookingsAudit.ts
//
// One row per change of a HOUSE member's "SBT real bookings" permission
// (UserPermission.modules.sbtRealBookings, services/houseSbt.ts): who changed
// it, when, from what to what, and through which Access Console route.
// Written only by routes/permissions.ts. Append-only.
import { Schema, model } from "mongoose";

const SbtRealBookingsAuditSchema = new Schema(
  {
    userId: { type: String, required: true, index: true },
    email: { type: String, trim: true, lowercase: true },
    workspaceId: { type: String },
    from: { type: Boolean, required: true },
    to: { type: Boolean, required: true },
    via: { type: String, enum: ["grant", "update", "apply-template", "revoke"], required: true },
    actorId: { type: String },
    actorEmail: { type: String, trim: true, lowercase: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

SbtRealBookingsAuditSchema.index({ userId: 1, createdAt: -1 });

export default model("SbtRealBookingsAudit", SbtRealBookingsAuditSchema);
