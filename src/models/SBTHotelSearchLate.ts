import { Schema, model, type Document } from "mongoose";

/**
 * SBTHotelSearchLate — the hotels a fast hotel search priced AFTER its first
 * reply, kept in Mongo so POST /sbt/hotels/search/more can be answered by any
 * App Runner instance (two run side by side during a deploy).
 *
 * One search = a "start" row (seq 0: who may read it), one "batch" row per
 * group of late hotels (seq 1, 2, …), then an "end" row. Only the instance
 * that ran the search writes, so seq needs no locking. The browser passes the
 * last seq it has (Cursor) and gets what came after.
 *
 * hotels are exactly what /search/more sends: customer-shaped (selling price
 * only — no net, commission or RSP; services/sbtQuote.ts customerHotelResults).
 * Rows expire 10 min after creation; the browser stops asking at 25 s.
 */
export interface ISBTHotelSearchLate extends Document {
  searchId: string;
  seq: number;
  kind: "start" | "batch" | "end";
  userId: string;
  hotels?: unknown[];
  createdAt: Date;
}

const SBTHotelSearchLateSchema = new Schema<ISBTHotelSearchLate>(
  {
    searchId: { type: String, required: true },
    seq: { type: Number, required: true },
    kind: { type: String, enum: ["start", "batch", "end"], required: true },
    userId: { type: String, default: "" },
    hotels: { type: [Schema.Types.Mixed], default: undefined },
    createdAt: { type: Date, default: Date.now, expires: 600 },
  },
  { minimize: false },
);
SBTHotelSearchLateSchema.index({ searchId: 1, seq: 1 }, { unique: true });

export default model<ISBTHotelSearchLate>("SBTHotelSearchLate", SBTHotelSearchLateSchema);
