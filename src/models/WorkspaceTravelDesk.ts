// apps/backend/src/models/WorkspaceTravelDesk.ts
//
// A company's live travel desk list (docs/audits/request-workflow-audit.md
// §28.4, decisions §28.8 1–4). One row per workspace, made by
// scripts/travel-desk-list-migrate.ts. While a workspace has one, it decides
// who is on the travel desk AND who gets the travel-admin FYI copies, instead
// of the lists in the published workflow version.
//
// The Workspace Leader (own company) and Plumtrips staff (any company) add and
// remove people through routes/travelDeskList.ts. Every change bumps `rev`,
// and services/travelDeskList.ts copies the list onto the company's open
// requests (workflow.deskListRev guards against an older change landing
// last). Each change is audited in ApprovalWorkflowAudit (DESK_*).
import mongoose, { Schema, type Document } from "mongoose";
import { workspaceScopePlugin } from "../plugins/workspaceScope.plugin.js";

export type DeskActorKind = "CLIENT_ADMIN" | "PLUMTRIPS_STAFF" | "SCRIPT";

export interface IDeskPerson {
  userId: string;
  email: string;
  name: string;
  addedAt: Date;
  addedBy: { id: string; name: string; email: string; kind: DeskActorKind | string };
}

export interface IWorkspaceTravelDesk extends Document {
  workspaceId: mongoose.Types.ObjectId;
  people: IDeskPerson[];
  /** Bumped by every change; requests carry the rev they were synced to. */
  rev: number;
  createdAt: Date;
  updatedAt: Date;
}

const PersonSchema = new Schema<IDeskPerson>(
  {
    userId: { type: String, required: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    name: { type: String, default: "" },
    addedAt: { type: Date, default: () => new Date() },
    addedBy: {
      id: { type: String, default: "" },
      name: { type: String, default: "" },
      email: { type: String, default: "" },
      kind: { type: String, default: "" },
    },
  },
  { _id: false },
);

const WorkspaceTravelDeskSchema = new Schema<IWorkspaceTravelDesk>(
  {
    // Declared here (not by the scope plugin) so its one index is unique: one list per company.
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true, unique: true },
    people: { type: [PersonSchema], default: [] },
    rev: { type: Number, default: 1 },
  },
  { timestamps: true },
);

WorkspaceTravelDeskSchema.plugin(workspaceScopePlugin);

const WorkspaceTravelDesk =
  (mongoose.models.WorkspaceTravelDesk as mongoose.Model<IWorkspaceTravelDesk>) ||
  mongoose.model<IWorkspaceTravelDesk>("WorkspaceTravelDesk", WorkspaceTravelDeskSchema);

export default WorkspaceTravelDesk;
