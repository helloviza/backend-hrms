// apps/backend/src/models/ActionToken.ts
//
// One short, server-side action link (§24.7 item 4; services/actionTokens.ts).
// The id IS the token: 22 characters of base64url (128 random bits), short
// enough for a WhatsApp button payload ("ra.<token>.<action>"). It is bound to
// one request, one step of it, one login, and the actions that login may take
// there; single use (usedAt), and it expires.
//
// Unlike the signed email decision links (utils/approvalLinkToken.ts), nothing
// is in the token itself: a lost or leaked link is revoked by deleting or
// marking its row. Rows are removed 30 days after they expire.
import mongoose, { Schema } from "mongoose";

const ActionTokenSchema = new Schema(
  {
    _id: { type: String, required: true },
    requestId: { type: Schema.Types.ObjectId, required: true, index: true },
    workspaceId: { type: Schema.Types.ObjectId, default: null },
    /** Which step / phase of the request it acts on, e.g. "travel_desk". */
    step: { type: String, required: true },
    /** The login it was issued to (lower-case email) and their user id when known. */
    email: { type: String, required: true },
    userId: { type: String, default: "" },
    /** RequestAction values (services/requestActions.ts) this link may take. */
    actions: { type: [String], default: [] },
    expiresAt: { type: Date, required: true },
    usedAt: { type: Date, default: null },
    usedAction: { type: String, default: "" },
    /** "email" (a link in an email) — later "whatsapp" (a button payload). */
    channel: { type: String, default: "email" },
  },
  { timestamps: true, _id: false },
);

ActionTokenSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 30 * 24 * 3600 });

export type ActionTokenDoc = {
  _id: string;
  requestId: mongoose.Types.ObjectId;
  workspaceId: mongoose.Types.ObjectId | null;
  step: string;
  email: string;
  userId: string;
  actions: string[];
  expiresAt: Date;
  usedAt: Date | null;
  usedAction: string;
  channel: string;
};

const ActionToken = (mongoose.models.ActionToken as mongoose.Model<any>) || mongoose.model<any>("ActionToken", ActionTokenSchema);
export default ActionToken as mongoose.Model<any>;
