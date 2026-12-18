// One row per flight-supplier change: a workspace's switch (WORKSPACE) or the
// default for new workspaces (DEFAULT). Who, when, what: from → to. Written by
// services/flightSuppliers/settings.ts and the migration. Append-only.
import { Schema, model } from "mongoose";

const FlightSupplierAuditSchema = new Schema(
  {
    scope: { type: String, enum: ["WORKSPACE", "DEFAULT"], required: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace" },
    supplier: { type: String, trim: true, required: true },
    /** null = nothing was stored before. */
    from: { type: Boolean, default: null },
    to: { type: Boolean, required: true },
    source: { type: String, enum: ["ADMIN", "MIGRATION"], default: "ADMIN" },
    actorId: { type: Schema.Types.ObjectId, ref: "User" },
    actorEmail: { type: String, trim: true, lowercase: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

FlightSupplierAuditSchema.index({ scope: 1, workspaceId: 1, createdAt: -1 });

export default model("FlightSupplierAudit", FlightSupplierAuditSchema);
