// apps/backend/src/models/WebCheckinRequest.ts
//
// A customer's request for Plumtrips to web check-in one flight leg of a
// concierge (ManualBooking) flight booking, and the boarding passes Ops
// upload against it. Design: docs/audits/web-checkin-audit.md (Q3/Q4).
//
//  - One request per leg. `legIndex` indexes ManualBooking.itinerary.legs[]
//    (0 when the booking has no legs[]); the leg is SNAPSHOTTED here so a
//    later booking edit never rewrites what was asked for.
//  - workspaceId is in the Customer._id space — the SAME id space as
//    ManualBooking.workspaceId — so the customer tenant gate
//    (canCustomerAccessBookingAttachments) applies unchanged.
//  - Boarding passes live on items[] (one per passenger), NEVER on
//    ManualBooking.attachments: that array emails customers on upload, queues
//    AI extraction and feeds the "last file" gates (audit Q6).
//  - At most one OPEN (REQUESTED | IN_PROGRESS) request per booking leg — a
//    partial unique index, built at boot by bootstrap/ensureWebCheckinIndexes.
import { Schema, model, type Document, type Types } from "mongoose";

export const WEBCHECKIN_STATUSES = ["REQUESTED", "IN_PROGRESS", "COMPLETED", "FAILED", "CANCELLED"] as const;
export type WebCheckinStatus = (typeof WEBCHECKIN_STATUSES)[number];
export const OPEN_WEBCHECKIN_STATUSES: readonly WebCheckinStatus[] = ["REQUESTED", "IN_PROGRESS"];

export const WEBCHECKIN_ITEM_STATUSES = ["PENDING", "CHECKED_IN", "FAILED"] as const;
export type WebCheckinItemStatus = (typeof WEBCHECKIN_ITEM_STATUSES)[number];

export const SEAT_PREFERENCES = ["WINDOW", "AISLE", "NO_PREFERENCE"] as const;
export type SeatPreference = (typeof SEAT_PREFERENCES)[number];

/** Requests are refused when the leg departs in less than this. */
export const WEBCHECKIN_CUTOFF_MINUTES = 120;

export interface WebCheckinFile {
  s3Key: string;
  mimeType: string;
  size: number;
  originalFilename: string;
  uploadedBy: Types.ObjectId;
  uploadedAt: Date;
}

export interface WebCheckinItem {
  _id: Types.ObjectId;
  passengerIndex: number;
  passengerName: string;
  passengerEmail?: string;
  status: WebCheckinItemStatus;
  seat?: string;
  failureReason?: string;
  file?: WebCheckinFile;
}

export interface WebCheckinLegSnapshot {
  airline?: string;
  flightNo?: string;
  origin?: string;
  destination?: string;
  departDate?: Date | null;
  departTime?: string;
}

export interface IWebCheckinRequest extends Document {
  workspaceId: Types.ObjectId;
  manualBookingId: Types.ObjectId;
  bookingRef: string;
  legIndex: number;
  leg: WebCheckinLegSnapshot;
  departureAt: Date | null;
  departureAtSetByOps: boolean;
  pnr: string | null;
  requestedBy: Types.ObjectId;
  requestedByName?: string;
  requestedByEmail?: string;
  seatPreference: SeatPreference;
  customerNote?: string;
  status: WebCheckinStatus;
  assignedTo?: Types.ObjectId | null;
  assignedToName?: string;
  opsNote?: string;
  failureReason?: string;
  items: Types.DocumentArray<WebCheckinItem & Document>;
  requestedAt: Date;
  inProgressAt?: Date | null;
  completedAt?: Date | null;
  failedAt?: Date | null;
  cancelledAt?: Date | null;
  cancelledBy?: Types.ObjectId | null;
  closedBy?: Types.ObjectId | null;
  closedByName?: string;
  createdAt: Date;
  updatedAt: Date;
}

const FileSchema = new Schema<WebCheckinFile>(
  {
    s3Key: { type: String, required: true },
    mimeType: { type: String, required: true },
    size: { type: Number, required: true },
    originalFilename: { type: String, required: true },
    uploadedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    uploadedAt: { type: Date, required: true },
  },
  { _id: false },
);

const ItemSchema = new Schema<WebCheckinItem>({
  passengerIndex: { type: Number, required: true, min: 0 },
  passengerName: { type: String, required: true, trim: true },
  passengerEmail: { type: String, trim: true, lowercase: true },
  status: { type: String, enum: WEBCHECKIN_ITEM_STATUSES, default: "PENDING" },
  seat: { type: String, trim: true, maxlength: 10 },
  failureReason: { type: String, trim: true, maxlength: 500 },
  file: { type: FileSchema, default: undefined },
});

const WebCheckinRequestSchema = new Schema<IWebCheckinRequest>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "Customer", required: true, index: true },
    manualBookingId: { type: Schema.Types.ObjectId, ref: "ManualBooking", required: true, index: true },
    bookingRef: { type: String, required: true, index: true },
    legIndex: { type: Number, required: true, min: 0 },
    leg: {
      airline: String,
      flightNo: String,
      origin: String,
      destination: String,
      departDate: { type: Date, default: null },
      departTime: String,
    },
    departureAt: { type: Date, default: null },
    departureAtSetByOps: { type: Boolean, default: false },
    pnr: { type: String, default: null },
    requestedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    requestedByName: { type: String, trim: true },
    requestedByEmail: { type: String, trim: true, lowercase: true },
    seatPreference: { type: String, enum: SEAT_PREFERENCES, default: "NO_PREFERENCE" },
    customerNote: { type: String, trim: true, maxlength: 500 },
    status: { type: String, enum: WEBCHECKIN_STATUSES, default: "REQUESTED", index: true },
    assignedTo: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    assignedToName: { type: String, trim: true },
    opsNote: { type: String, trim: true, maxlength: 1000 },
    failureReason: { type: String, trim: true, maxlength: 500 },
    items: { type: [ItemSchema], default: [] },
    requestedAt: { type: Date, default: Date.now },
    inProgressAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    failedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    cancelledBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    closedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
    closedByName: { type: String, trim: true },
  },
  // optimisticConcurrency: every Ops save is conditional on __v, so two
  // actions on a stale copy (double-clicked Complete, a customer cancel or a
  // merged passenger landing mid-action) fail with a VersionError → 409
  // instead of both winning. The customer routes' atomic updates $inc __v.
  { timestamps: true, optimisticConcurrency: true },
);

// One OPEN request per booking leg.
WebCheckinRequestSchema.index(
  { manualBookingId: 1, legIndex: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: [...OPEN_WEBCHECKIN_STATUSES] } },
    name: "webcheckin_one_open_per_leg",
  },
);
// Ops queue: status + departure ordering.
WebCheckinRequestSchema.index({ status: 1, departureAt: 1 });

export default model<IWebCheckinRequest>("WebCheckinRequest", WebCheckinRequestSchema);
