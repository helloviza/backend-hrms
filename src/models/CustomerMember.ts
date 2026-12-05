// apps/backend/src/models/CustomerMember.ts
import mongoose, { Schema, type Document, type Model } from "mongoose";

export type CustomerMemberRole = "WORKSPACE_LEADER" | "APPROVER" | "REQUESTER";

export interface CustomerMemberDocument extends Document {
  customerId: string;
  email: string;
  name?: string;
  role: CustomerMemberRole;

  isActive: boolean;

  bandNumber?: number | null;
  formTier?: "standard" | "relaxed";
  travelerId?: string;

  createdBy?: string; // sub/email of creator
  invitedAt?: Date;
  lastInviteAt?: Date;

  createdAt?: Date;
  updatedAt?: Date;
}

const CustomerMemberSchema = new Schema<CustomerMemberDocument>(
  {
    customerId: { type: String, required: true, index: true },
    email: { type: String, required: true, index: true, lowercase: true, trim: true },
    name: { type: String, trim: true },
    role: { type: String, required: true, index: true },

    isActive: { type: Boolean, default: true, index: true },

    bandNumber: { type: Number, default: null, min: 1, max: 10 },
    formTier: { type: String, enum: ["standard", "relaxed"], default: "standard" },
    travelerId: { type: String, default: "" },

    createdBy: { type: String },
    invitedAt: { type: Date },
    lastInviteAt: { type: Date },
  },
  { timestamps: true }
);

// unique per customer workspace
CustomerMemberSchema.index({ customerId: 1, email: 1 }, { unique: true });

// travelerId: unique per company, non-blank only — { customerId: 1,
// travelerId: 1 }, partial { travelerId: { $gt: "" } }. Deliberately NOT
// declared here: autoIndex would build it at boot, and it must be built by
// migrations/2026-12-05-member-traveller-id-index.ts AFTER the realign (that
// migration refuses while duplicates exist). The old global declaration that
// stood here never built on prod (a plain travelerId_1 index was already
// there). Ids come from one atomic counter per company (utils/travelerId.ts);
// the index is the backstop.

const CustomerMember: Model<CustomerMemberDocument> =
  mongoose.models.CustomerMember ||
  mongoose.model<CustomerMemberDocument>("CustomerMember", CustomerMemberSchema);

export default CustomerMember;
