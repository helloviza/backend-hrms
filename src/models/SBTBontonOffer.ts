// One Bonton search result, kept on the server. The browser only ever sees an
// opaque ResultIndex ("X2~<key>"); Bonton's own ids (sId / id / tId, the
// fare-quote dId), its purchase price and the supplier's name stay here.
// Scoped to the user + workspace that searched; gone after 3 hours.
import mongoose, { Schema } from "mongoose";

export interface SBTBontonOfferDoc {
  key: string;
  userId: string;
  workspaceId: string;
  searchedAt: Date;
  sId: string;
  id: string;
  tId: string;
  stid?: string;
  /** Airline code, for the fare-rules timings. */
  airline?: string;
  /** Bonton's purchase (net) and sale figures from the search, INR. */
  purpr: number;
  salpr: number;
  isDomestic: boolean;
  isRefundable: boolean;
  isLCC: boolean;
  origin: string;
  destination: string;
  departAt: string;
  adt: number;
  chd: number;
  inf: number;
  /** Set by /farequote: the detail id Book / SSR need, and its session length. */
  dId?: string;
  quotedAt?: Date;
  sessionTtlMs?: number;
  /** Fare-quote flags: passport / PAN / GST required, DOB+address for adults. */
  quoteFlags?: { isp: boolean; ispcd: boolean; isg: boolean; isgm: boolean; isadr: boolean; isd: boolean };
  /** The fare-quote figures (purchase / sale), INR. */
  quotedPurpr?: number;
  quotedSalpr?: number;
  /** The fare's rules once read (never a failed reply; no rules = no charge named). */
  fareRules?: { html: string; rules: unknown[] };
  /** For the price-check log: flight numbers ("6E 2134 / 6E 571"), fare class
   *  (Bonton's farcls), whether Bonton marked the search complete, and
   *  whether the fare came from a Next page. */
  flightNo?: string;
  fareClass?: string;
  searchComplete?: boolean;
  fromNext?: boolean;
  /** The same fare in any later search: airline, flight numbers, departure, fare class. */
  productKey?: string;
  /** Bonton refused this fare's price check (fare gone / supplier gave nothing):
   *  later searches leave the same product out for a while. */
  quoteRefused?: { at: Date; code: string };
  createdAt?: Date;
}

const SBTBontonOfferSchema = new Schema<SBTBontonOfferDoc>(
  {
    key: { type: String, required: true, unique: true },
    userId: { type: String, required: true },
    workspaceId: { type: String, required: true },
    searchedAt: { type: Date, required: true },
    sId: { type: String, required: true },
    id: { type: String, required: true },
    tId: { type: String, default: "" },
    stid: { type: String },
    airline: { type: String },
    purpr: { type: Number, required: true },
    salpr: { type: Number, required: true },
    isDomestic: { type: Boolean, default: true },
    isRefundable: { type: Boolean, default: false },
    isLCC: { type: Boolean, default: false },
    origin: { type: String, default: "" },
    destination: { type: String, default: "" },
    departAt: { type: String, default: "" },
    adt: { type: Number, default: 1 },
    chd: { type: Number, default: 0 },
    inf: { type: Number, default: 0 },
    dId: { type: String },
    quotedAt: { type: Date },
    sessionTtlMs: { type: Number },
    quoteFlags: { type: Schema.Types.Mixed },
    quotedPurpr: { type: Number },
    quotedSalpr: { type: Number },
    fareRules: { type: Schema.Types.Mixed },
    flightNo: { type: String },
    fareClass: { type: String },
    searchComplete: { type: Boolean },
    fromNext: { type: Boolean },
    productKey: { type: String },
    quoteRefused: { type: Schema.Types.Mixed },
  },
  { timestamps: true, collection: "sbt_bonton_offers" },
);

SBTBontonOfferSchema.index({ createdAt: 1 }, { expireAfterSeconds: 3 * 3600 });
SBTBontonOfferSchema.index({ dId: 1 }, { sparse: true });
// Refused fares of the last minutes, read at every search.
SBTBontonOfferSchema.index({ "quoteRefused.at": 1 }, { sparse: true });

export default (mongoose.models.SBTBontonOffer as mongoose.Model<SBTBontonOfferDoc>) ||
  mongoose.model<SBTBontonOfferDoc>("SBTBontonOffer", SBTBontonOfferSchema);
