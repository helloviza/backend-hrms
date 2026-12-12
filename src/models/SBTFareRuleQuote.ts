import { Schema, model, type Document } from "mongoose";

/**
 * SBTFareRuleQuote — the structured fare rules TBO's FareRule call returned for
 * one fare (FareRules[].MiniFareRules: { Currency, Rules: [{ Type 0|1,
 * FromDuration, ToDuration, PaxPenalties }] } — a fee per passenger type and
 * the windows TBO's booking page shows). The FareRule call comes before the
 * FareQuote, so it is kept here, keyed like the SBTQuote (`${TraceId}:${ResultIndex}`
 * + caller), and copied onto the booking at save as cancelRules (source
 * FARE_RULE). Short-lived, like SBTQuote.
 */
export interface ISBTFareRuleQuote extends Document {
  sourceRef: string;
  workspaceId: string;
  userId: string;
  fareRules: unknown[];
  createdAt: Date;
}

const SBTFareRuleQuoteSchema = new Schema<ISBTFareRuleQuote>({
  sourceRef: { type: String, required: true },
  workspaceId: { type: String, default: "" },
  userId: { type: String, default: "" },
  fareRules: { type: Schema.Types.Mixed, default: [] },
  // Outlives the 60-min SBTQuote: a FareRule read just before a slow checkout still counts.
  createdAt: { type: Date, default: Date.now, expires: 2 * 3600 },
});
SBTFareRuleQuoteSchema.index({ sourceRef: 1, workspaceId: 1, userId: 1, createdAt: -1 });

export default model<ISBTFareRuleQuote>("SBTFareRuleQuote", SBTFareRuleQuoteSchema);
