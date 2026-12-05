// apps/backend/src/models/WorkspaceProjectAudit.ts
//
// Append-only: one row per change to a workspace project (created, edited,
// imported) and one per APPROVER role granted because someone was saved as a
// Project Lead (decision P10). Written only by services/workspaceProjects.ts.
import mongoose, { Schema, type Model } from "mongoose";

export type ProjectAuditAction = "CREATED" | "UPDATED" | "APPROVER_GRANTED";

const WorkspaceProjectAuditSchema = new Schema(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true, index: true },
    projectId: { type: Schema.Types.ObjectId, ref: "WorkspaceProject", default: null },
    code: { type: String, default: "" },
    action: { type: String, enum: ["CREATED", "UPDATED", "APPROVER_GRANTED"], required: true },
    /** "form" | "import" */
    source: { type: String, default: "form" },
    changes: { type: [Schema.Types.Mixed], default: [] },
    /** APPROVER_GRANTED: who was granted, and what their member role was before. */
    subject: { type: Schema.Types.Mixed, default: null },
    actor: {
      id: { type: String, default: "" },
      name: { type: String, default: "" },
      email: { type: String, default: "" },
      kind: { type: String, default: "" },
    },
  },
  { timestamps: { createdAt: true, updatedAt: false }, collection: "workspaceprojectaudits" },
);

WorkspaceProjectAuditSchema.index({ workspaceId: 1, createdAt: -1 });

const WorkspaceProjectAudit: Model<any> =
  (mongoose.models.WorkspaceProjectAudit as Model<any>) || mongoose.model("WorkspaceProjectAudit", WorkspaceProjectAuditSchema);

export default WorkspaceProjectAudit;
