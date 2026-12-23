import { Schema, model, type Document } from "mongoose";

/**
 * SBTSupplierSearch — when a TBO search session started, kept in Mongo so an
 * App Runner restart or a second instance does not lose it (2026-12-14).
 *
 * FLIGHT: keys = [the Search reply's TraceId]. TBO ends a TraceId ~15 min after
 *         its Search; checkout refuses past 12 (services/sbtSessionAge.ts).
 * HOTEL:  keys = the BookingCodes a /search or /rooms call returned, in chunks.
 *         TBO Op Rule 7: a BookingCode is good for 40 min from its search.
 *         international: how the server classified those codes' hotel (domestic
 *         / international, for the margin at /prebook); absent when unknown.
 * HOTEL_CODE: keys = hotel codes a city search classified (international set),
 *         for /rooms when the hotel master does not know the hotel.
 * FLIGHT_SPENT: keys = TraceIds a failed Ticket / Book has ended (TBO does not
 *         take a second try on them); searchedAt = when it failed. Checkout
 *         refuses them before any money moves (2026-12-23).
 *
 * The quote (SBTQuote.searchedAt) copies searchedAt at FareQuote / PreBook;
 * checkout reads it from there, before any money moves.
 */
export interface ISBTSupplierSearch extends Document {
  product: "FLIGHT" | "HOTEL" | "HOTEL_CODE" | "FLIGHT_SPENT";
  keys: string[];
  searchedAt: Date;
  international?: boolean;
  createdAt: Date;
}

const SBTSupplierSearchSchema = new Schema<ISBTSupplierSearch>({
  product: { type: String, enum: ["FLIGHT", "HOTEL", "HOTEL_CODE", "FLIGHT_SPENT"], required: true },
  keys: { type: [String], required: true },
  searchedAt: { type: Date, required: true },
  international: { type: Boolean },
  // Sessions last 15 / 40 min; keep a margin, then let Mongo drop the row.
  createdAt: { type: Date, default: Date.now, expires: 3 * 3600 },
});
SBTSupplierSearchSchema.index({ product: 1, keys: 1, searchedAt: -1 });

export default model<ISBTSupplierSearch>("SBTSupplierSearch", SBTSupplierSearchSchema);
