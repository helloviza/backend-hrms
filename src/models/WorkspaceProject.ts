// apps/backend/src/models/WorkspaceProject.ts
//
// A client workspace's projects (docs/audits/cstep-config-audit.md §6.1, §8).
// Generic — NOT CstepProject, which CSTEP keeps for itself.
//
//   code          typed by the client admin, uppercase, unique per workspace,
//                 never changed once created (the CSTEP rule)
//   locations     where the project runs, free text ("India", "Dubai", "US")
//   leads         1–5 Project Leads, each a login in this workspace; the
//                 request form lists the active ones as "Name — Location"
//   memberUserIds optional; empty = everyone in the workspace may pick it
//
// Deactivate, never delete: requests and bookings keep a snapshot of the
// project (ApprovalRequest.project), and a rename never rewrites them.
import mongoose, { Schema, type Model } from "mongoose";
import { workspaceScopePlugin } from "../plugins/workspaceScope.plugin.js";

export const PROJECT_CODE_RX = /^[A-Z0-9][A-Z0-9 ._/-]{0,39}$/;
export const MAX_PROJECT_LEADS = 5;
export const MAX_PROJECT_LOCATIONS = 20;

export interface ProjectLead {
  userId: mongoose.Types.ObjectId;
  name: string;
  email: string;
  phone: string;
  location: string;
  isActive: boolean;
}

export interface WorkspaceProjectDoc {
  _id: mongoose.Types.ObjectId;
  workspaceId: mongoose.Types.ObjectId;
  code: string;
  name: string;
  locations: string[];
  isActive: boolean;
  leads: ProjectLead[];
  memberUserIds: mongoose.Types.ObjectId[];
  createdBy: { id: string; name: string; kind: string } | null;
  updatedBy: { id: string; name: string; kind: string } | null;
  createdAt: Date;
  updatedAt: Date;
}

const LeadSchema = new Schema<ProjectLead>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    name: { type: String, trim: true, default: "" },
    email: { type: String, trim: true, lowercase: true, required: true },
    phone: { type: String, trim: true, default: "" },
    location: { type: String, trim: true, default: "" },
    isActive: { type: Boolean, default: true },
  },
  { _id: false },
);

const ActorSchema = new Schema({ id: String, name: String, kind: String }, { _id: false });

const WorkspaceProjectSchema = new Schema<WorkspaceProjectDoc>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true },
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, required: true, trim: true },
    locations: { type: [String], default: [] },
    isActive: { type: Boolean, default: true },
    leads: { type: [LeadSchema], default: [] },
    memberUserIds: { type: [Schema.Types.ObjectId], ref: "User", default: [] },
    createdBy: { type: ActorSchema, default: null },
    updatedBy: { type: ActorSchema, default: null },
  },
  { timestamps: true, collection: "workspaceprojects" },
);

WorkspaceProjectSchema.plugin(workspaceScopePlugin);
WorkspaceProjectSchema.index({ workspaceId: 1, code: 1 }, { unique: true });
WorkspaceProjectSchema.index({ workspaceId: 1, isActive: 1 });
WorkspaceProjectSchema.index({ "leads.userId": 1 });

const WorkspaceProject: Model<WorkspaceProjectDoc> =
  (mongoose.models.WorkspaceProject as Model<WorkspaceProjectDoc>) ||
  mongoose.model<WorkspaceProjectDoc>("WorkspaceProject", WorkspaceProjectSchema);

export default WorkspaceProject;
