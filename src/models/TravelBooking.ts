// apps/backend/src/models/TravelBooking.ts
import { Schema, model, type Document } from "mongoose";
import { workspaceScopePlugin } from "../plugins/workspaceScope.plugin.js";

export interface ITravelBooking extends Document {
  tenantId: string;
  service:
    | "FLIGHT"
    | "HOTEL"
    | "VISA"
    | "CAB"
    | "FOREX"
    | "ESIM"
    | "HOLIDAY"
    | "MICE"
    | "GIFTING"
    | "DECOR"
    | "TRANSFER"
    | "TRAIN"
    | "OTHER";
  amount: number;
  userId: Schema.Types.ObjectId;
  status: "CONFIRMED" | "CANCELLED" | "PENDING" | "FAILED";
  paymentMode: "OFFICIAL" | "PERSONAL";
  source: "SBT" | "CONCIERGE";
  reference?: Schema.Types.ObjectId;
  referenceModel?: "SBTBooking" | "SBTHotelBooking" | "ApprovalRequest" | "ManualBooking";
  destination: string;
  origin: string;
  // Cities-only Top Destinations support (backfilled by
  // scripts/backfill-destination-fields.ts). All optional/nullable so existing
  // rows stay valid; null destinationCity = unresolved (excluded from ranking).
  destinationCity?: string | null;
  destinationCountry?: string | null; // ISO-2, e.g. "IN", "AE"
  isInternational?: boolean | null; // null when country unknown
  // Display name/email of the actual traveller (e.g. manual-booking passenger),
  // independent of userId (which is the booker/owner ref). Optional: SBT rows
  // leave these unset and fall back to the populated userId on read.
  travellerName?: string;
  travellerEmail?: string;
  bookedAt: Date;
  travelDate?: Date;
  travelDateEnd?: Date;
  metadata?: Record<string, unknown>;
  isDemo?: boolean;
  createdByDemoUser?: boolean;
  isActive?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const SERVICE_ENUM = [
  "FLIGHT",
  "HOTEL",
  "VISA",
  "CAB",
  "FOREX",
  "ESIM",
  "HOLIDAY",
  "MICE",
  "GIFTING",
  "DECOR",
  "TRANSFER",
  "TRAIN",
  "OTHER",
] as const;

const TravelBookingSchema = new Schema(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true, index: true },
    tenantId: { type: String, default: "default", index: true }, // legacy
    service: { type: String, enum: SERVICE_ENUM, required: true },
    amount: { type: Number, required: true, default: 0 },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    status: {
      type: String,
      enum: ["CONFIRMED", "CANCELLED", "PENDING", "FAILED"],
      default: "PENDING",
    },
    paymentMode: {
      type: String,
      enum: ["OFFICIAL", "PERSONAL"],
      default: "OFFICIAL",
    },
    source: { type: String, enum: ["SBT", "CONCIERGE"], required: true },
    reference: { type: Schema.Types.ObjectId, refPath: "referenceModel" },
    referenceModel: {
      type: String,
      enum: ["SBTBooking", "SBTHotelBooking", "ApprovalRequest", "ManualBooking"],
    },
    destination: { type: String, default: "" },
    origin: { type: String, default: "" },
    // Cities-only Top Destinations fields. Nullable + default null so adding
    // them does not rewrite existing rows; populated by the backfill migration
    // and (going forward) by the SBT-hotel / manual mirror hooks.
    destinationCity: { type: String, default: null },
    destinationCountry: { type: String, default: null },
    isInternational: { type: Boolean, default: null },
    travellerName: { type: String, default: "" },
    travellerEmail: { type: String, default: "" },
    bookedAt: { type: Date, default: Date.now },
    travelDate: { type: Date, default: null },
    travelDateEnd: { type: Date, default: null },
    metadata: { type: Schema.Types.Mixed, default: {} },
    // Demo Platform — mirror flags so demo bookings are filterable on the customer side
    isDemo: { type: Boolean, default: false, index: true },
    createdByDemoUser: { type: Boolean, default: false, index: true },
    // Internal test booking (mirrors the SBT source's isTest) — excluded from
    // billing, analytics and customer history. scripts/mark-sbt-test-data.ts.
    isTest: { type: Boolean, default: false, index: true },
    // Mirrors ManualBooking.isActive — a soft-deleted source booking must not
    // keep counting as CONFIRMED (or any other status) here. See
    // syncManualBookingToMirror (ManualBooking.ts) and buildScopedMatch
    // (admin.unified.billing.ts), the single shared match every endpoint in
    // that router filters through.
    isActive: { type: Boolean, default: true },
    // The workspace project of the approval request this booking was made for
    // (cstep-config-audit §8), for spend by project. null / "" = none.
    projectId: { type: Schema.Types.ObjectId, ref: "WorkspaceProject", default: null },
    projectCode: { type: String, default: "" },
  },
  { timestamps: true },
);

TravelBookingSchema.plugin(workspaceScopePlugin);
TravelBookingSchema.index({ workspaceId: 1, userId: 1 });
TravelBookingSchema.index({ userId: 1, bookedAt: -1 });
TravelBookingSchema.index({ tenantId: 1, bookedAt: -1 });
TravelBookingSchema.index({ service: 1, bookedAt: -1 });
TravelBookingSchema.index({ status: 1 });
TravelBookingSchema.index({ reference: 1 }, { unique: true, sparse: true });
TravelBookingSchema.index({ travelDate: -1 });
TravelBookingSchema.index({ workspaceId: 1, projectId: 1 }, { sparse: true });

export default model<ITravelBooking>("TravelBooking", TravelBookingSchema);
