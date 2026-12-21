import { Schema, model, type Document } from "mongoose";

/**
 * CstepFareRulesCache — one search fare's cancellation / change rules, as
 * read from the supplier on demand (services/cstepFareRules.ts), so opening
 * "See fare rules" again, or sending that fare, never asks twice. Keyed by
 * case + the result's signature (one fare of one search). Only rules that
 * were read are kept; short-lived, like the search they belong to.
 */
export interface ICstepFareRulesCache extends Document {
  key: string;
  rules: unknown;
  createdAt: Date;
}

const CstepFareRulesCacheSchema = new Schema<ICstepFareRulesCache>({
  key: { type: String, required: true, unique: true },
  rules: { type: Schema.Types.Mixed, required: true },
  createdAt: { type: Date, default: Date.now, expires: 6 * 3600 },
});

export default model<ICstepFareRulesCache>("CstepFareRulesCache", CstepFareRulesCacheSchema);
