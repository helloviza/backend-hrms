import { Schema, model, type Document } from "mongoose";

/**
 * SBTSupplierSearch — when a TBO search session started, kept in Mongo so an
 * App Runner restart or a second instance does not lose it (2026-12-14).
 *
 * FLIGHT: keys = [the Search reply's TraceId]. TBO ends a TraceId ~15 min after
 *         its Search; checkout refuses past 12 (services/sbtSessionAge.ts).
 * HOTEL:  keys = the BookingCodes a /search or /rooms call returned, in chunks.
 *         TBO Op Rule 7: a BookingCode is good for 40 min from its search.
 *
 * The quote (SBTQuote.searchedAt) copies searchedAt at FareQuote / PreBook;
 * checkout reads it from there, before any money moves.
 */
export interface ISBTSupplierSearch extends Document {
  product: "FLIGHT" | "HOTEL";
  keys: string[];
  searchedAt: Date;
  createdAt: Date;
}

const SBTSupplierSearchSchema = new Schema<ISBTSupplierSearch>({
  product: { type: String, enum: ["FLIGHT", "HOTEL"], required: true },
  keys: { type: [String], required: true },
  searchedAt: { type: Date, required: true },
  // Sessions last 15 / 40 min; keep a margin, then let Mongo drop the row.
  createdAt: { type: Date, default: Date.now, expires: 3 * 3600 },
});
SBTSupplierSearchSchema.index({ product: 1, keys: 1, searchedAt: -1 });

export default model<ISBTSupplierSearch>("SBTSupplierSearch", SBTSupplierSearchSchema);
