import { Schema, model, type Document } from "mongoose";
import { workspaceScopePlugin } from "../plugins/workspaceScope.plugin.js";
import TravelBooking from "./TravelBooking.js";
import { attachMirrorResyncHooks } from "../utils/mirrorResyncHooks.js";
import { queueManualLink, queueManualLinks } from "../services/sbtManualLinkTrigger.js";
import { BillToSchema, type BillTo } from "./billToSchema.js";
import { SupplierGstSchema, type SupplierGstSnapshot } from "./supplierGstSchema.js";
import { travelCanonicalCity as canonicalCity, travelCountryFor as countryFor } from "../data/destinationLookup.js";
import { internationalFrom, sbtFlightAnalytics } from "../services/travelMirrorAnalytics.js";
import { sbtCabin } from "../services/ticketFallback.js";
import { parseSbtLocalAsIST } from "../utils/flightTime.js";
import { resolveSbtTenantId } from "../services/sbtMirrorTenant.js";

export interface ISBTBooking extends Document {
  userId: Schema.Types.ObjectId;
  workspaceId: Schema.Types.ObjectId;
  customerId?: string; // legacy
  traceId?: string;
  pnr: string;
  bookingId: string;
  ticketId: string;
  ticketIds?: number[];
  isReturn?: boolean;
  returnPnr?: string;
  returnBookingId?: number;
  // Multi-city: one booking per leg, grouped by the checkout (SBTPayment) id.
  multiCityGroupId?: string;
  legIndex?: number;
  legCount?: number;
  /** "RETURN": one direction of a round trip booked as two legs (legIndex 0 = outbound). */
  tripType?: string;
  // Internal test data — excluded from invoices, analytics, reconciliation and
  // customer history (scripts/mark-sbt-test-data.ts).
  isTest?: boolean;
  testSimulated?: boolean;
  returnTraceId?: string;
  status: "CONFIRMED" | "CANCELLED" | "PENDING" | "FAILED" | "REISSUED";
  origin: { code: string; city: string };
  destination: { code: string; city: string };
  departureTime: string;
  arrivalTime: string;
  airlineCode: string;
  airlineName: string;
  flightNumber: string;
  cabin: number;
  passengers: {
    title: string;
    firstName: string;
    lastName: string;
    paxType: string;
    isLead: boolean;
    contactNo?: string;
    phone?: string;
    email?: string;
    dob?: string;
    dateOfBirth?: string;
    passportNo?: string;
    passportExpiry?: string;
    passportIssueDate?: string;
    nationality?: string;
    address?: string;
    city?: string;
    countryCode?: string;
    countryName?: string;
    cellCountryCode?: string;
    fare?: {
      BaseFare?: number;
      Tax?: number;
      YQTax?: number;
      OtherCharges?: number;
      AdditionalTxnFeeOfrd?: number;
      AdditionalTxnFeePub?: number;
    };
  }[];
  contactEmail: string;
  contactPhone: string;
  baseFare: number;
  taxes: number;
  extras: number;
  totalFare: number;
  currency: string;
  isLCC: boolean;
  fareBreakdown?: {
    passengerType: number;
    passengerCount: number;
    baseFare: number;
    tax: number;
    perPaxBaseFare: number;
    perPaxTax: number;
  }[];
  razorpayPaymentId?: string;
  razorpayOrderId?: string;
  razorpayAmount?: number;
  paymentStatus?: "pending" | "paid" | "failed";
  paymentTimestamp?: Date;
  paymentCapturedAt?: Date;
  webhookProcessed?: boolean;
  failureReason?: string;
  refundId?: string;
  refundStatus?: string;
  refundProcessedAt?: Date;
  paymentMode?: "official" | "personal";
  reissuePaymentMode?: "GATEWAY" | "WALLET";
  netAmount?: number;
  displayAmount?: number;
  marginPercent?: number;
  marginAmount?: number;
  // Which margin rule priced the booking (from its quote): DEFAULT / OVERRIDE /
  // OFF, the override row and the defaults version. Absent on older bookings.
  marginSource?: string;
  marginOverrideId?: string | null;
  marginVersion?: number;
  ticketingStatus:"NOT_ATTEMPTED" | "TICKETED" | "FAILED" | "TICKET_FAILED" | "PENDING";
  ticketingError?: string;
  raw?: unknown;
  cancelPolicies?: any[];
  isRefundable?: boolean;
  cancellationCharge?: number;
  refundedAmount?: number;
  changeRequestId?: string;
  // Flight cancellation settled from TBO's own figures (services/sbtFlightCancel.ts).
  // refundStatus PENDING until TBO completes every ticket's change request;
  // cancellationCharge / refundedAmount are set only once SETTLED.
  cancellation?: {
    /** AWAITING_SUPPLIER: cancelled outside Plumbox (source EXTERNAL) — nothing
     *  credited until TBO's refund to us is confirmed (services/sbtFlightTboSync.ts). */
    refundStatus?: "PENDING" | "SETTLED" | "REJECTED" | "NEEDS_OPS" | "AWAITING_SUPPLIER";
    /** PLUMBOX (our SendChangeRequest; absent on older rows) or EXTERNAL (TBO portal / airline). */
    source?: "PLUMBOX" | "EXTERNAL";
    detectedAt?: Date;
    requestedAt?: Date;
    settledAt?: Date;
    lastCheckedAt?: Date;
    checkCount?: number;
    quotedCharge?: number | null; // GetCancellationCharges before the request (a quote, never settled on)
    supplierCharge?: number; // Σ TBO CancellationCharge
    serviceTaxOnRAF?: number; // Σ TBO ServiceTaxOnRAF
    supplierRefunded?: number; // Σ TBO RefundedAmount (against our net — never shown to customers)
    plumtripsFee?: number;
    serviceFee?: number; // Plumtrips service fee, non-refundable = paid − net (our margin)
    airlineCharge?: number; // paid − service fee − refund (what the airline / TBO kept)
    farePaid?: number;
    refundDue?: number; // what the customer gets back = TBO's RefundedAmount − Plumtrips fee
    credited?: number; // business-wallet credit actually made
    payoutMode?: "WALLET" | "MANUAL";
    tickets?: Array<{
      changeRequestId?: number; ticketId?: number; changeRequestStatus?: number;
      cancellationCharge?: number; refundedAmount?: number; serviceTaxOnRAF?: number; creditNoteNo?: string;
    }>;
    note?: string;
  };
  cancelRules?: { fetchedAt?: Date; source?: string; miniFareRules?: unknown; fareRules?: unknown };
  /** Passengers / legs TBO shows cancelled while the rest of the booking stands
   *  (services/sbtFlightTboSync.ts). A whole-booking cancellation sets status
   *  CANCELLED + cancellation.source EXTERNAL instead. */
  externalCancellation?: {
    state: "PARTIAL";
    detectedAt?: Date;
    lastChangedAt?: Date;
    units?: Array<{ unitKey: string; kind: "PASSENGER" | "SEGMENT"; label?: string; refundStatus?: string; refundDue?: number }>;
  };
  /** TBO GetBookingDetails status sync schedule (jobs/sbt-flight-tbo-sync.ts). */
  tboSync?: {
    lastCheckedAt?: Date; nextCheckAt?: Date; errorCount?: number; lastError?: string;
    lastState?: "NONE" | "PARTIAL" | "FULL" | "UNREADABLE"; done?: boolean;
  };
  /** Flight supplier; absent = TBO. See the schema note. */
  provider?: "TBO" | "BONTON";
  bonton?: {
    bookingCode?: string; dId?: string; status?: string; statusReadAt?: Date; pendingSince?: Date;
    sync?: { nextCheckAt?: Date; lastCheckedAt?: Date; errorCount?: number; lastError?: string; done?: boolean };
    amendment?: {
      state?: "REQUESTED" | "QUOTED" | "ACCEPTED" | "COMPLETED" | "DECLINED" | "REJECTED" | "NEEDS_OPS";
      code?: string; bookingRef?: string; requestedAt?: Date; quotedAt?: Date; charge?: number; refund?: number;
      acceptedAt?: Date; completedAt?: Date; lastStatus?: string; checkCount?: number; note?: string;
    };
  };
  reissuedFromBookingId?: Schema.Types.ObjectId;
  isReissued?: boolean;
  originalPNR?: string;
  onlineReissueAllowed?: boolean;
  sbtRequestId?: Schema.Types.ObjectId;
  changeRequests?: Array<{
    changeRequestId?: number;
    requestType?: string;
    requestedNewDate?: string;
    remarks?: string;
    status?: string;
    raisedAt?: Date;
    raisedBy?: any;
  }>;
  bookedAt: Date;
  cancelledAt?: Date;
  isDemo?: boolean;
  createdByDemoUser?: boolean;
  // SBT → Manual Booking link (services/sbtManualLink.ts, spec §3.1). The
  // back-pointer is written once, by the link service only.
  manualBookingId?: Schema.Types.ObjectId | null;
  manualLinkError?: string | null;
  manualLinkAttempts?: number;
  manualLinkAttemptAt?: Date | null;
  manualLinkAlertedAt?: Date | null;
  /** Snapshots from the checkout payment row (spec §3.6 / §3.7). */
  walletMode?: "PREPAID" | "POSTPAID" | null;
  billTo?: BillTo;
  /** Company GST sent to the supplier with this booking (unset = none sent). */
  supplierGst?: SupplierGstSnapshot;
  /** "Booked for" (Customer._id), from the checkout payment row: the customer a
   *  HOUSE staffer booked this for. clientFor (services/sbtManualLink.ts) uses it. */
  bookedForCustomerId?: Schema.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const SBTBookingSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true, index: true },
    customerId: { type: String, trim: true, index: true }, // legacy
    traceId: { type: String, default: "", index: true },
    pnr: { type: String, default: "" },
    bookingId: { type: String, default: "" },
    ticketId: { type: String, default: "" },
    ticketIds: { type: [Number], default: [] },
    isReturn: { type: Boolean, default: false },
    returnPnr: { type: String, default: "" },
    returnBookingId: { type: Number },
    multiCityGroupId: { type: String, index: true },
    legIndex: { type: Number },
    legCount: { type: Number },
    tripType: { type: String },
    isTest: { type: Boolean, default: false, index: true },
    // TEST-mode booking (services/houseSbt.ts): the supplier was never called.
    // Only these cancel / reissue / release as a simulation; an older isTest
    // row (a real ticket marked for reporting) still cancels for real.
    testSimulated: { type: Boolean, default: false },
    returnTraceId: { type: String, default: "" },
    // Flight supplier: "TBO" on TBO bookings saved from now on; absent (every
    // booking before Bonton) = TBO too.
    // "BONTON" bookings never reach TBO's cancel, status sync, reissue or
    // release: they cancel through Bonton's amendments and sync through
    // Bonton's retrieve (services/bonton/*). Set from the server's checkout
    // row only — never from the browser.
    provider: { type: String, enum: ["TBO", "BONTON"], default: undefined, index: true },
    // BONTON only: the supplier's own references and state, server-side.
    bonton: {
      type: new Schema({
        bookingCode: { type: String }, // Bonton booking code (book reply `code`)
        dId: { type: String }, // fare-quote id the booking was made on
        status: { type: String }, // Bonton's last booking status, as read
        statusReadAt: { type: Date },
        pendingSince: { type: Date }, // booked, not yet confirmed by Bonton
        sync: {
          type: new Schema({
            nextCheckAt: { type: Date }, lastCheckedAt: { type: Date }, errorCount: { type: Number },
            lastError: { type: String }, done: { type: Boolean },
          }, { _id: false }),
          default: undefined,
        },
        // Cancellation through a Bonton amendment: quote → accept → refund once.
        amendment: {
          type: new Schema({
            state: { type: String, enum: ["REQUESTED", "QUOTED", "ACCEPTED", "COMPLETED", "DECLINED", "REJECTED", "NEEDS_OPS"] },
            code: { type: String }, // Bonton amendment reference
            bookingRef: { type: String }, // initiate reply's booking id (bid)
            requestedAt: { type: Date },
            quotedAt: { type: Date },
            charge: { type: Number }, // Bonton's amendment charge (our cost)
            refund: { type: Number }, // Bonton's refund to us
            acceptedAt: { type: Date },
            completedAt: { type: Date },
            lastStatus: { type: String },
            checkCount: { type: Number },
            note: { type: String },
          }, { _id: false }),
          default: undefined,
        },
      }, { _id: false }),
      default: undefined,
    },
    status: {
      type: String,
      enum: ["CONFIRMED", "CANCELLED", "PENDING", "FAILED", "REISSUED"],
      default: "CONFIRMED",
    },
    origin: {
      code: { type: String, required: true },
      city: { type: String, required: true },
    },
    destination: {
      code: { type: String, required: true },
      city: { type: String, required: true },
    },
    departureTime: { type: String, required: true },
    arrivalTime: { type: String, required: true },
    airlineCode: { type: String, required: true },
    airlineName: { type: String, required: true },
    flightNumber: { type: String, required: true },
    cabin: { type: Number, default: 2 },
    passengers: [
      {
        title: String,
        firstName: String,
        lastName: String,
        paxType: String,
        isLead: Boolean,
        contactNo: String,
        phone: String,
        email: String,
        dob: String,
        dateOfBirth: String,
        passportNo: String,
        passportExpiry: String,
        passportIssueDate: String,
        nationality: String,
        address: String,
        city: String,
        countryCode: String,
        countryName: String,
        cellCountryCode: String,
        fare: {
          BaseFare: Number,
          Tax: Number,
          YQTax: Number,
          OtherCharges: Number,
          AdditionalTxnFeeOfrd: Number,
          AdditionalTxnFeePub: Number,
        },
      },
    ],
    contactEmail: { type: String, default: "" },
    contactPhone: { type: String, default: "" },
    baseFare: { type: Number, required: true },
    taxes: { type: Number, default: 0 },
    extras: { type: Number, default: 0 },
    totalFare: { type: Number, required: true },
    currency: { type: String, default: "INR" },
    isLCC: { type: Boolean, default: false },
    fareBreakdown: [
      {
        passengerType: { type: Number },
        passengerCount: { type: Number },
        baseFare: { type: Number },
        tax: { type: Number },
        perPaxBaseFare: { type: Number },
        perPaxTax: { type: Number },
      },
    ],
    razorpayPaymentId: { type: String, default: "" },
    razorpayOrderId: { type: String, default: "", index: true },
    razorpayAmount: { type: Number, default: 0 },
    paymentStatus: { type: String, enum: ["pending", "paid", "failed"], default: "pending" },
    paymentTimestamp: { type: Date },
    paymentCapturedAt: { type: Date },
    webhookProcessed: { type: Boolean, default: false },
    failureReason: { type: String, default: "" },
    refundId: { type: String },
    refundStatus: { type: String },
    refundProcessedAt: { type: Date },
    paymentMode: { type: String, enum: ["official", "personal"], default: "personal" },
    reissuePaymentMode: { type: String, enum: ["GATEWAY", "WALLET"] },
    netAmount: { type: Number, default: 0 },
    displayAmount: { type: Number, default: 0 },
    marginPercent: { type: Number, default: 0 },
    marginAmount: { type: Number, default: 0 },
    marginSource: { type: String },
    marginOverrideId: { type: String },
    marginVersion: { type: Number },
    ticketingStatus: {
      type: String,
      enum: ["NOT_ATTEMPTED", "TICKETED", "FAILED", "TICKET_FAILED", "PENDING"],
      default: "NOT_ATTEMPTED",
    },
    ticketingError: { type: String, default: "" },
    raw: { type: Schema.Types.Mixed },
    cancelPolicies: { type: [Schema.Types.Mixed], default: [] },
    isRefundable: { type: Boolean },
    cancellationCharge: { type: Number },
    refundedAmount: { type: Number },
    changeRequestId: { type: String },
    cancellation: {
      type: new Schema({
        refundStatus: { type: String, enum: ["PENDING", "SETTLED", "REJECTED", "NEEDS_OPS", "AWAITING_SUPPLIER"] },
        source: { type: String, enum: ["PLUMBOX", "EXTERNAL"] },
        detectedAt: { type: Date },
        requestedAt: { type: Date },
        settledAt: { type: Date },
        lastCheckedAt: { type: Date },
        checkCount: { type: Number },
        quotedCharge: { type: Number, default: undefined },
        supplierCharge: { type: Number },
        serviceTaxOnRAF: { type: Number },
        supplierRefunded: { type: Number },
        plumtripsFee: { type: Number },
        serviceFee: { type: Number },
        airlineCharge: { type: Number },
        farePaid: { type: Number },
        refundDue: { type: Number },
        credited: { type: Number },
        payoutMode: { type: String, enum: ["WALLET", "MANUAL"] },
        tickets: [{
          _id: false,
          changeRequestId: Number, ticketId: Number, changeRequestStatus: Number,
          cancellationCharge: Number, refundedAmount: Number, serviceTaxOnRAF: Number, creditNoteNo: String,
        }],
        note: { type: String },
      }, { _id: false }),
      default: undefined,
    },
    externalCancellation: {
      type: new Schema({
        state: { type: String, enum: ["PARTIAL"] },
        detectedAt: { type: Date },
        lastChangedAt: { type: Date },
        units: [{
          _id: false, unitKey: String, kind: { type: String, enum: ["PASSENGER", "SEGMENT"] },
          label: String, refundStatus: String, refundDue: Number,
        }],
      }, { _id: false }),
      default: undefined,
    },
    tboSync: {
      type: new Schema({
        lastCheckedAt: { type: Date },
        nextCheckAt: { type: Date },
        errorCount: { type: Number },
        lastError: { type: String },
        lastState: { type: String, enum: ["NONE", "PARTIAL", "FULL", "UNREADABLE"] },
        done: { type: Boolean },
      }, { _id: false }),
      default: undefined,
    },
    // Fare rules read from TBO GetBookingDetails for a booking saved without
    // them (services/sbtFlightCancel.ts); fetchedAt also caches "none found".
    cancelRules: {
      type: new Schema({
        fetchedAt: { type: Date },
        /** FARE_RULE (the FareRule reply, kept at save), GET_BOOKING_DETAILS (preview read) or TBO_LOG (backfill script). */
        source: { type: String },
        miniFareRules: { type: Schema.Types.Mixed },
        fareRules: { type: Schema.Types.Mixed },
      }, { _id: false }),
      default: undefined,
    },
    reissuedFromBookingId: { type: Schema.Types.ObjectId, ref: "SBTBooking" },
    isReissued: { type: Boolean, default: false },
    originalPNR: { type: String, default: "" },
    onlineReissueAllowed: { type: Boolean },
    sbtRequestId: { type: Schema.Types.ObjectId, ref: "SBTRequest", default: null, index: true },
    changeRequests: [{
      changeRequestId: { type: Number },
      requestType: { type: String },
      requestedNewDate: { type: String },
      remarks: { type: String },
      status: { type: String, default: "submitted" },
      raisedAt: { type: Date, default: Date.now },
      raisedBy: { type: Schema.Types.ObjectId, ref: "User" },
    }],
    bookedAt: { type: Date, default: Date.now },
    cancelledAt: { type: Date },
    // Demo Platform — booking authored under impersonation / seeded for a demo workspace
    isDemo: { type: Boolean, default: false, index: true },
    createdByDemoUser: { type: Boolean, default: false, index: true },
    manualBookingId: { type: Schema.Types.ObjectId, ref: "ManualBooking", default: undefined },
    manualLinkError: { type: String, default: undefined },
    manualLinkAttempts: { type: Number, default: undefined },
    manualLinkAttemptAt: { type: Date, default: undefined },
    manualLinkAlertedAt: { type: Date, default: undefined },
    walletMode: { type: String, enum: ["PREPAID", "POSTPAID", null], default: undefined },
    billTo: { type: BillToSchema, default: undefined },
    supplierGst: { type: SupplierGstSchema, default: undefined },
    bookedForCustomerId: { type: Schema.Types.ObjectId, ref: "Customer", default: undefined },
  },
  { timestamps: true },
);

SBTBookingSchema.plugin(workspaceScopePlugin);
SBTBookingSchema.index({ workspaceId: 1, userId: 1, status: 1 });
SBTBookingSchema.index({ userId: 1, createdAt: -1 });
SBTBookingSchema.index({ pnr: 1 });
SBTBookingSchema.index({ bookingId: 1 });
SBTBookingSchema.index({ status: 1, "tboSync.nextCheckAt": 1 });

/* ── Sync to TravelBooking on save ── */
function mapStatus(s: string): "CONFIRMED" | "CANCELLED" | "PENDING" | "FAILED" {
  if (s === "CONFIRMED") return "CONFIRMED";
  if (s === "CANCELLED") return "CANCELLED";
  if (s === "FAILED") return "FAILED";
  return "PENDING";
}

/** The TravelBooking row this booking should have (no write). Shared by
 *  the sync below and scripts/resync-travel-booking-mirrors.ts's dry run.
 *  Async since Phase B: tenantId resolves to the Customer _id
 *  (services/sbtMirrorTenant.ts, audit N7). */
export async function buildSBTBookingMirror(doc: any): Promise<Record<string, any>> {
  // Cities-only Top Destinations ranking fields — Tier 2 of the backfill's
  // resolver (backfill-destination-fields.ts's `resolve()`): trust the
  // structured destination.city field (canonicalized via the lookup
  // table), country from destination.code (IATA) falling back to city.
  const destCity = canonicalCity(doc.destination?.city);
  const destCountry = countryFor(doc.destination?.code, doc.destination?.city);
  const flight = sbtFlightAnalytics(doc);
  return {
    tenantId: await resolveSbtTenantId(doc),
    service: "FLIGHT",
    amount: doc.totalFare || 0,
    userId: doc.userId,
    status: mapStatus(doc.status),
    paymentMode: doc.paymentMode === "personal" ? "PERSONAL" : "OFFICIAL",
    source: "SBT",
    reference: doc._id,
    referenceModel: "SBTBooking",
    // Mirror the flags every TravelBooking reader filters on.
    isDemo: doc.isDemo === true,
    isTest: doc.isTest === true,
    destination: doc.destination?.city || "",
    destinationCity: destCity,
    destinationCountry: destCountry,
    // Any end outside India (decision 2026-11-18) — origin counts too.
    isInternational: internationalFrom([doc.origin?.code, doc.destination?.code], destCountry),
    origin: doc.origin?.city || "",
    bookedAt: doc.bookedAt || doc.createdAt,
    // departureTime / arrivalTime are IST wall clock with no zone — read as
    // IST, not in the server zone (decision 2026-11-18).
    travelDate: parseSbtLocalAsIST(doc.departureTime),
    travelDateEnd: parseSbtLocalAsIST(doc.arrivalTime),
    metadata: {
      airlineName: doc.airlineName,
      flightNumber: doc.flightNumber,
      pnr: doc.pnr,
      passengers: doc.passengers?.length || 0,
      // Phase B analytics: same keys as the manual flight mirror.
      flightNo: doc.flightNumber || "",
      carrierShares: flight.carrierShares,
      departTimeIST: flight.departTimeIST,
      departMinutesIST: flight.departMinutesIST,
      departTimeUnknown: false,
      departTimeSource: flight.departMinutesIST != null ? "booking" : null,
      departTimeFromTz: null,
      // Phase B additions: TBO cabin code → cabin; origin city for Top routes.
      cabinClass: sbtCabin(doc.cabin),
      cabinClassSource: sbtCabin(doc.cabin) ? "booking" : null,
      originCity: canonicalCity(doc.origin?.city) || null,
    },
  };
}

/** Upsert this booking's TravelBooking mirror row from the source doc
 *  (hydrated or lean). Throws on failure — callers decide. */
export async function syncSBTBookingToMirror(doc: any): Promise<void> {
  await TravelBooking.findOneAndUpdate({ reference: doc._id }, await buildSBTBookingMirror(doc), { upsert: true, new: true });
}

SBTBookingSchema.post("save", async function (doc: any) {
  try {
    await syncSBTBookingToMirror(doc);
  } catch (e) {
    console.warn("TravelBooking sync failed:", (e as any)?.message);
  }
  // Linked Manual Booking (spec §3.1): queued, never awaited, never throws.
  queueManualLink("SBTBooking", doc);
});

/** Paths syncSBTBookingToMirror reads. A findOneAndUpdate / updateOne / updateMany that
 *  writes any of them re-syncs the mirror (utils/mirrorResyncHooks.ts) —
 *  status transitions, fare updates and isDemo/isTest flags used to skip
 *  the save hook and leave the mirror stale (Travel Spend audit N4). */
export const SBT_BOOKING_MIRROR_PATHS = ["customerId", "workspaceId", "airlineCode", "totalFare", "userId", "status", "paymentMode", "isDemo", "isTest", "destination", "origin", "bookedAt", "createdAt", "departureTime", "arrivalTime", "airlineName", "flightNumber", "pnr", "passengers", "cabin"] as const;

export async function resyncSBTBookingMirrors(ids: unknown[]): Promise<{ synced: number; failed: number; missing: number }> {
  const out = { synced: 0, failed: 0, missing: 0 };
  if (!ids.length) return out;
  const docs = await SBTBookingModel.find({ _id: { $in: ids } }).lean();
  out.missing = ids.length - docs.length;
  for (const doc of docs) {
    try {
      await syncSBTBookingToMirror(doc);
      out.synced += 1;
    } catch (e) {
      out.failed += 1;
      console.warn("TravelBooking resync (sbt-flight) failed:", String((doc as any)._id), (e as any)?.message);
    }
  }
  return out;
}

attachMirrorResyncHooks(SBTBookingSchema, {
  label: "sbt-flight",
  mirrorPaths: SBT_BOOKING_MIRROR_PATHS,
  resync: async (ids) => {
    const out = await resyncSBTBookingMirrors(ids);
    queueManualLinks("SBTBooking", ids);
    return out;
  },
});

const SBTBookingModel = model<ISBTBooking>("SBTBooking", SBTBookingSchema);
export default SBTBookingModel;
