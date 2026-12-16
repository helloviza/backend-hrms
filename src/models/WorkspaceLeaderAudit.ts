// apps/backend/src/models/WorkspaceLeaderAudit.ts
//
// One row per person made, or no longer, a Workspace Leader of a client
// company through User Creation — written only by
// services/workspaceLeaderRole.ts. Append-only. The latest MADE row also says
// which role a removed leader goes back to.
import { Schema, model } from "mongoose";

const WorkspaceLeaderAuditSchema = new Schema(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", index: true },
    customerId: { type: String, trim: true, required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    email: { type: String, trim: true, lowercase: true, required: true },
    action: { type: String, enum: ["MADE", "REMOVED"], required: true },
    fromRole: { type: String, trim: true },
    toRole: { type: String, trim: true, required: true },
    /** Their main company is another one: only this company's membership changed. */
    secondCompany: { type: Boolean, default: false },
    via: { type: String, enum: ["staff", "workspace_leader"], required: true },
    actorId: { type: String, trim: true },
    actorEmail: { type: String, trim: true, lowercase: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

WorkspaceLeaderAuditSchema.index({ customerId: 1, userId: 1, createdAt: -1 });

export default model("WorkspaceLeaderAudit", WorkspaceLeaderAuditSchema);
