import { Schema, model, type Document } from "mongoose";

/**
 * SBTQuote — short-lived server-side record of what the server quoted at quote
 * time (FareQuote for flights, PreBook for hotels). It is the ONLY source of the
 * supplier net at booking time: customers never receive our cost, so Book /
 * Ticket read the net fare (flights) and NetAmount + RSP floor (hotels) from
 * here, by quote, scoped to the caller's workspace + user (services/sbtQuote.ts).
 *
 * serverDisplayFare / serverNetFare / sourceRef also feed price reconciliation
 * (utils/priceRecon.ts).
 */
export interface ISBTQuote extends Document {
  quoteId: string;
  product: "FLIGHT" | "HOTEL";
  serverDisplayFare: number; // margined, customer-facing total
  serverNetFare: number; // raw TBO cost, pre-margin
  sourceRef: string; // hotel: BookingCode | flight: `${TraceId}:${ResultIndex}`
  // Scope: a quote is usable only by the workspace + user that created it.
  workspaceId: string;
  userId: string;
  // FLIGHT — the TraceId / ResultIndex pairs the quote is valid for (request and
  // response sides; TBO may re-issue both).
  traceIds?: string[];
  resultIndexes?: string[];
  // FLIGHT — margined PublishedFare: what the customer is charged for the fare
  // (services/sbtPaymentGate.ts ceils the sum across legs).
  sellingFare?: number;
  // FLIGHT — quoted from a multi-city search (self-service may not book these).
  isMultiCity?: boolean;
  isLCC?: boolean;
  // FLIGHT — TBO's SupplierReissueCharges on this quote (reissue fare difference).
  supplierReissueCharges?: number;
  // FLIGHT — TBO's FareQuote MiniFareRules (cancellation / reissue bands), kept
  // so the booking can carry them: TBO's Ticket reply has none.
  miniFareRules?: unknown[];
  // FLIGHT — TBO's FareQuote Fare and FareBreakdown, untouched (pre-margin).
  netFare?: Record<string, unknown> | null;
  netFareBreakdown?: Array<Record<string, unknown>>;
  // FLIGHT — TBO's FareQuote GSTAllowed / IsGSTMandatory: whether GST details
  // may (or must) go on the lead passenger at Book / Ticket (services/sbtQuote.ts
  // applyQuoteGst). Absent on quotes taken before they were stored.
  gstAllowed?: boolean;
  isGstMandatory?: boolean;
  // HOTEL — PreBook cost figures for room 0 (NetAmount is what TBO Book needs).
  netAmount?: number;
  recommendedSellingRate?: number | null;
  agentCommission?: number;
  tds?: number;
  isPublishedFare?: boolean;
  cancelPolicies?: Array<Record<string, unknown>>;
  // HOTEL — TBO's PreBook room IsRefundable: true / false, null when not stated.
  isRefundable?: boolean | null;
  // The margin that priced this quote (services/sbtMargin.ts marginRecord):
  // percent, DEFAULT / OVERRIDE / OFF, the override row, the defaults version,
  // domestic or international (server-decided), and selling − the net it was
  // applied to (flights: PublishedFare; hotels: room TotalFare).
  marginPct?: number;
  marginSource?: "DEFAULT" | "OVERRIDE" | "OFF";
  marginOverrideId?: string | null;
  marginVersion?: number;
  isInternational?: boolean;
  marginAmount?: number;
  // When the TBO search session behind this quote started (flight: the
  // TraceId's Search; hotel: the search that returned the BookingCode).
  // Checkout refuses an expired session before money moves (services/sbtSessionAge.ts).
  // Absent on quotes taken before 2026-12-14, or when the search time was not stored.
  searchedAt?: Date;
  // FLIGHT — the supplier ("TBO" on every TBO quote; absent on older ones = TBO). A BONTON quote carries Bonton's own
  // fare-quote reference (bontonDId) and its search offer; checkout books it
  // through services/bonton/bontonFulfil.ts, never TBO.
  provider?: "TBO" | "BONTON";
  bontonDId?: string;
  bontonOfferKey?: string;
  /** The supplier session length for this quote (Bonton: its own; TBO: unset = 12 min). */
  sessionTtlMs?: number;
  createdAt: Date;
}

const SBTQuoteSchema = new Schema<ISBTQuote>({
  quoteId: { type: String, required: true, unique: true, index: true },
  product: { type: String, enum: ["FLIGHT", "HOTEL"], required: true },
  serverDisplayFare: { type: Number, required: true },
  serverNetFare: { type: Number, required: true },
  sourceRef: { type: String, required: true },
  workspaceId: { type: String, default: "" },
  userId: { type: String, default: "" },
  traceIds: { type: [String], default: undefined },
  resultIndexes: { type: [String], default: undefined },
  sellingFare: { type: Number },
  isMultiCity: { type: Boolean },
  isLCC: { type: Boolean },
  supplierReissueCharges: { type: Number },
  miniFareRules: { type: Schema.Types.Mixed, default: undefined },
  netFare: { type: Schema.Types.Mixed, default: undefined },
  netFareBreakdown: { type: Schema.Types.Mixed, default: undefined },
  gstAllowed: { type: Boolean },
  isGstMandatory: { type: Boolean },
  netAmount: { type: Number },
  recommendedSellingRate: { type: Number },
  agentCommission: { type: Number },
  tds: { type: Number },
  isPublishedFare: { type: Boolean },
  cancelPolicies: { type: Schema.Types.Mixed, default: undefined },
  isRefundable: { type: Boolean, default: undefined },
  marginPct: { type: Number },
  marginSource: { type: String, enum: ["DEFAULT", "OVERRIDE", "OFF"] },
  marginOverrideId: { type: String, default: undefined },
  marginVersion: { type: Number },
  isInternational: { type: Boolean },
  marginAmount: { type: Number },
  searchedAt: { type: Date },
  provider: { type: String, enum: ["TBO", "BONTON"], default: undefined },
  bontonDId: { type: String },
  bontonOfferKey: { type: String },
  sessionTtlMs: { type: Number },
  // TTL: rows self-expire 60 min after creation. This exceeds the
  // quote→pay→book window with margin; tunable if that window ever grows.
  createdAt: { type: Date, default: Date.now, expires: 3600 },
});

export default model<ISBTQuote>("SBTQuote", SBTQuoteSchema);
