import { Schema, model, type Document } from "mongoose";
import TravelBooking from "./TravelBooking.js";
import CustomerWorkspace from "./CustomerWorkspace.js";
import { resolveManualDestination, internationalFrom, isManualFlightType, manualFlightAnalytics } from "../services/travelMirrorAnalytics.js";
import { returnJourneyStart } from "../services/flightLegs.js";
import { attachMirrorResyncHooks, updatedTopLevelPaths } from "../utils/mirrorResyncHooks.js";
import { SBT_LINK_INDEX_NAME, PriceLockedError, lockedPricingChanges } from "../utils/sbtLinkLock.js";
import { BillToSchema, type BillTo } from "./billToSchema.js";
import { SupplierGstSchema, type SupplierGstSnapshot } from "./supplierGstSchema.js";
import { travelLookup } from "../data/destinationLookup.js";
import { loadTicketRows, ticketDeparture, ticketCabin, realCabin, firstStop } from "../services/ticketFallback.js";

/** Optional outcome of a manual visa booking (Phase B additions, 2026-11-18). Editable later. */
export const VISA_OUTCOMES = ["APPROVED", "REJECTED", "AWAITING"] as const;
export type VisaOutcome = (typeof VISA_OUTCOMES)[number];

// The frontend restates these lists in pages/admin/ManualBookingForm.tsx (the
// dropdown) and pages/admin/ManualBookings.tsx (the filter);
// models/ManualBooking.subStatus.parity.test.ts keeps all three in step.
export const PENDING_SUB_STATUSES = [
  "Pending for Customer Confirmation",
  "Pending for Supplier Confirmation",
  "Lead Not Contactable",
  "NC Leads - Email Sent",
  "NC Leads - Multiple Follow-up Done",
] as const;

export const CANCELLED_SUB_STATUSES = [
  "Fare Difference",
  "Price sudden increase",
  "Not Sure for dates",
  "Not Sure for Location",
  "Plan changed",
  "Travel cancelled",
  "Lead Not Contactable",
] as const;

// "Lead Not Contactable" is in both groups; the enum lists it once.
export const ALL_SUB_STATUSES = Array.from(
  new Set([...PENDING_SUB_STATUSES, ...CANCELLED_SUB_STATUSES]),
);

export type SubStatus = (typeof ALL_SUB_STATUSES)[number] | "";

// Canonical list of every ManualBooking.type value — single source of truth
// for the Mongoose enum below AND for ManualBookingType (used by
// constants/serviceTaxonomy.ts on both frontend and backend so the intake
// forms' service options can never drift from what this schema actually
// accepts). Order is cosmetic; membership is what matters.
export const MANUAL_BOOKING_TYPES = [
  "FLIGHT", "HOTEL", "VISA", "TRANSFER", "OTHER",
  "CAB", "FOREX", "ESIM", "HOLIDAYS", "EVENTS",
  "DUMMY_FLIGHT", "DUMMY_HOTEL", "TRAIN",
  "FLIGHT_RESCHEDULE", "TROPHY", "GIFT", "STATIONERY",
  "INSURANCE", "GROUP_BOOKING",
  "US_VISA_EARLY_APPOINTMENT_FEE",
] as const;

export type ManualBookingType = (typeof MANUAL_BOOKING_TYPES)[number];

// Types that cannot be committed-created without at least one attachment.
//
// NOTE ON DERIVATION: MANUAL_BOOKING_TYPES above is deliberately FLAT — it
// carries membership, not grouping. The Flight Service / Hotel Type grouping
// this rule is stated in terms of lives only in the frontend's
// constants/serviceTaxonomy.ts (as a requiresAttachment flag on those two
// groups). There is no shared package between the apps, so this list is the
// backend twin of that flag, hand-kept in lockstep exactly like
// SERVICE_TYPE_MAP in services/travelIntake.create.ts. It is typed against
// ManualBookingType so renaming or dropping a type breaks the build here
// rather than silently narrowing the rule to nothing.
export const ATTACHMENT_REQUIRED_TYPES: readonly ManualBookingType[] = [
  "FLIGHT", "FLIGHT_RESCHEDULE", "DUMMY_FLIGHT",
  "HOTEL", "DUMMY_HOTEL",
];

// Attachment types, and who sees each:
//   ticket, voucher, document
//                    customer documents: My Bookings, the request's Documents,
//                    the "booking done" / "documents ready" emails, the
//                    partner / student tracker. "document" is the one for
//                    every booking type that is not a flight or a hotel.
//   other            legacy (every upload before the type picker): staff, and
//                    My Bookings only, exactly as before.
//   internal         staff only: never on any customer surface.
// The frontend twin is AttachmentType in services/manualBookings.ts.
export const ATTACHMENT_TYPES = ["ticket", "voucher", "document", "internal", "other"] as const;
/** The types a customer receives as booking documents (request Documents, emails, tracker). */
export const CUSTOMER_DOCUMENT_TYPES: ReadonlySet<string> = new Set(["ticket", "voucher", "document"]);
export type AttachmentType = (typeof ATTACHMENT_TYPES)[number];
export const isAttachmentType = (v: unknown): v is AttachmentType => (ATTACHMENT_TYPES as readonly string[]).includes(String(v));

/** The customer document type a booking type issues: FLIGHT* / DUMMY_FLIGHT → ticket,
 * HOTEL* / DUMMY_HOTEL → voucher, else null. Same rule as the admin form's
 * defaultAttachmentType (frontend services/manualBookings.ts). */
export const DOCUMENT_BOOKING_TYPE = /^(DUMMY_)?(FLIGHT|HOTEL)/;
export function documentTypeForBookingType(bookingType: unknown): "ticket" | "voucher" | null {
  const t = String(bookingType ?? "").trim().toUpperCase().replace(/^DUMMY_/, "");
  if (t.startsWith("FLIGHT")) return "ticket";
  if (t.startsWith("HOTEL")) return "voucher";
  return null;
}

// Which a customer sees on My Bookings: customerVisibleAttachments in
// utils/bookingCustomerAccess.ts.

export const MANUAL_BOOKING_TRIP_TYPES = ["ONE_WAY", "ROUND_TRIP", "MULTI_CITY"] as const;
export type ManualBookingTripType = (typeof MANUAL_BOOKING_TRIP_TYPES)[number];

// One flight segment of a multi-leg booking — 1:1 with the ticket's printed
// segments (a round trip via a hub is FOUR legs). Connection-vs-journey is a
// display concern; `layover` is the only hint stored for it.
export interface ManualBookingLeg {
  origin: string;
  destination: string;
  flightNo?: string;
  airline?: string;
  departDate?: Date;
  /** Printed clock time, e.g. "06:30" — text as printed, never parsed. */
  departTime?: string;
  arriveDate?: Date;
  arriveTime?: string;
  /** The operator chose "Unknown" for the departure time (Phase B form rule). */
  departTimeUnknown?: boolean;
  cabinClass?: string;
  /** Layover printed AFTER this leg (e.g. "2h 15m"); present ⇒ the next leg is a connection. */
  layover?: string;
}

export const SBT_LINK_MODELS = ["SBTBooking", "SBTHotelBooking"] as const;
export type SbtLinkModel = (typeof SBT_LINK_MODELS)[number];

export interface ManualBookingSbtLink {
  model: SbtLinkModel;
  bookingId: Schema.Types.ObjectId;
  paymentId?: string;
  multiCityGroupId?: string;
  legIndex?: number;
  returnPnr?: string;
  paymentMode?: "official" | "personal";
  /** Wallet billing mode at checkout (P4 fills it; null until then). */
  walletMode?: "PREPAID" | "POSTPAID" | null;
  /** Last SBT status this booking was told about. */
  sbtStatus?: string;
  refundedAmount?: number;
  cancellationCharge?: number;
  syncedAt?: Date;
  createdVia: "AUTO" | "IMPORT" | "BACKFILL";
  /**
   * TBO_NET = TBO's offered fare (what we pay) + add-ons; MARGIN_RECORD =
   * totalFare − recorded margin (the net was missing or not believable);
   * NET_FALLBACK = no margin record; SUPPLIER_NET = a Bonton booking: Bonton's
   * purchase price (what we pay Bonton) + add-ons.
   */
  pricingBasis: "MARGIN_RECORD" | "TBO_NET" | "NET_FALLBACK" | "SUPPLIER_NET";
  /** HOUSE_STAFF = booked in SBT by Plumtrips staff (HOUSE workspace); absent on rows linked before it existed. */
  bookerKind?: "CLIENT" | "HOUSE_STAFF";
  /** Set when refundedAmount / cancellationCharge were recorded by hand (the actuals): the SBT sync no longer overwrites them. */
  figuresBy?: string;
}

export interface ManualBookingPricingLock {
  at: Date;
  by: string; // "SYSTEM" or a User id
  reason: string;
  actualPrice: number;
  quotedPrice: number;
  gstMode: "ON_FULL" | "ON_MARKUP";
  gstPercent: number;
  currency: string;
  type: string;
  history?: { at: Date; by: string; action: string; reason: string; before?: Record<string, unknown>; after?: Record<string, unknown> }[];
}

export interface IManualBooking extends Document {
  workspaceId: Schema.Types.ObjectId;
  bookingRef: string;
  bookingDate: Date;
  travelDate: Date;
  returnDate?: Date;
  reqDate?: Date;
  givenBy?: string;
  sector?: string;
  priceBenefits?: string;
  bookingWeek?: number;
  bookingMonth?: string;
  requestProcessTAT?: number;
  invoiceRaisedDate?: Date;
  type: ManualBookingType;
  status: "PENDING" | "WIP" | "CONFIRMED" | "INVOICED" | "CANCELLED";
  subStatus?: SubStatus;
  source: "MANUAL" | "SBT" | "ADMIN_QUEUE" | "SBT_AUTO";
  sourceBookingId?: Schema.Types.ObjectId;
  /** Book Now: which requested service of that request this booking covers (ApprovalRequest cartItems[].itemKey). */
  sourceItemKey?: string;
  /** Book Now: the request's workspace project (cstep-config-audit §8), copied by the route — never from the body. */
  project?: { projectId: Schema.Types.ObjectId; code: string; name: string };
  sourceBookingRef?: string;
  itinerary: {
    origin?: string;
    destination?: string;
    flightNo?: string;    // reused as trainNo for TRAIN bookings
    airline?: string;
    hotelName?: string;
    roomType?: string;
    nights?: number;
    roomCount?: number;
    description?: string;
    trainClass?: string;
    // Transportation group — Transfer/Cab only.
    pickupLocation?: string;
    dropLocation?: string;
    vehicleType?: string;
    // Visa Service group only.
    visaCountry?: string;
    visaType?: string;
    /** Visa outcome, optional (VISA / US visa fee rows). Travel Spend counts it once present. */
    visaOutcome?: VisaOutcome;
    // Multi-leg flights (Step 4). ADDITIVE: legacy rows have neither field
    // (absent — `undefined` under .lean(), `[]` on a hydrated doc), so every
    // reader guards with `Array.isArray(legs) && legs.length`. When legs are
    // present the flat fields above are DERIVED from them by the pre-save
    // hook (deriveFlatFromLegs below), so the mirror, invoices, exports and
    // markup-analysis keep reading the single origin/destination/flightNo/
    // airline they always did.
    tripType?: ManualBookingTripType;
    legs?: ManualBookingLeg[];
  };
  passengers: {
    name: string;
    email?: string;
    phone?: string;
    panNo?: string;
    passportNo?: string;
    type: "ADULT" | "CHILD" | "INFANT";
  }[];
  // Uploaded ticket/voucher/internal/other files — see infra/audit/
  // manual-bookings-voucher-upload-audit.md. Metadata only; bytes live in S3
  // under bookings/attachments/<bookingId>/... (utils/s3Upload.ts).
  // Who sees which type: see ATTACHMENT_TYPES below.
  attachments: {
    type: AttachmentType;
    originalFilename: string;
    s3Key: string;
    size: number;
    mimeType: string;
    uploadedBy: Schema.Types.ObjectId;
    uploadedAt: Date;
    // Every change of `type` after upload: who and when (staff only).
    typeChanges?: { from: AttachmentType; to: AttachmentType; by?: Schema.Types.ObjectId; byName?: string; at: Date }[];
  }[];
  // Repeatable invoice-line-item table — Group Booking (Holidays/Events/Group
  // Booking) only, for now. See infra/audit/events-line-items-audit.md. When
  // non-empty, the pre-save hook below derives pricing.quotedPrice/grandTotal
  // from Σ amount instead of the ON_MARKUP/ON_FULL markup-diff math, and
  // buildLineItemsForBooking() (utils/invoiceLineItems.ts) emits one invoice
  // row per entry instead of the usual 1-2 synthesized rows.
  lineItems: {
    sNo: number;
    itemDescription: string;
    quantity: number;
    /** Supplier cost per unit. Rolls up to pricing.actualPrice. NEVER shown on
     *  a customer-facing invoice — see utils/invoiceLineItems.ts.
     *  Absent on legacy (pre-two-rate) rows. */
    actualRate?: number;
    /** Client-billed rate per unit. Rolls up to pricing.quotedPrice.
     *  Its PRESENCE is the new-model discriminator — absent on legacy rows. */
    quotedRate?: number;
    /** Derived: quantity × actualRate. Absent on legacy rows. */
    actualAmount?: number;
    /** Derived: quantity × quotedRate. Absent on legacy rows. */
    quotedAmount?: number;
    /** Derived from the booking-level gstMode/gstPercent, not from the row. */
    gstAmount: number;
    /** Derived: client-payable line total. */
    amount: number;
    /** @deprecated Pre-two-rate rows billed a single `rate` with a per-row
     *  `gstPct`. Retained so legacy documents keep their original values;
     *  `rate` is read as a fallback for `quotedRate`, `gstPct` is unused. */
    rate?: number;
    /** @deprecated See `rate`. */
    gstPct?: number;
  }[];
  pricing: {
    // primary fields
    actualPrice: number;
    quotedPrice: number;
    diff?: number;
    basePrice?: number;
    grandTotal?: number;
    // backward-compat aliases
    supplierCost: number;
    sellingPrice?: number;
    markupAmount?: number;
    gstMode: "ON_FULL" | "ON_MARKUP";
    gstPercent: number;
    gstAmount?: number;
    totalWithGST?: number;
    currency: string;
    profitMargin?: number;
  };
  supplierName?: string;
  supplierPNR?: string;
  bookedBy: Schema.Types.ObjectId;
  notes?: string;
  invoiceId?: Schema.Types.ObjectId;
  // Partner revenue share, frozen when the booking is invoiced (see
  // services/partnerRevenue.ts). Absent = not invoiced, no enabled partner
  // config, or no cost price. Never recomputed from the current config.
  partnerShare?: {
    visiblePct: number;
    sharePct: number;
    configVersion: number;
    marginBase: number;
    bakedIn: number;
    share: number;
    at: Date;
  };
  isActive?: boolean;
  cancelledAt?: Date;
  cancelledBy?: Schema.Types.ObjectId;
  cancellationReason?: string;
  cancellationNote?: string;
  deletedAt?: Date;
  deletedBy?: Schema.Types.ObjectId;
  deletionReason?: string;
  deletionNote?: string;
  // Erasure follow-up (2026-07-31, scripts/lib/visaErasureCascade.ts) — set
  // when a visa erasure strips passengers[].passportNo/email/phone off a
  // booking found via metadata.visaApplicationId (NOT deleted — this is a
  // GST invoicing record with its own statutory retention obligations;
  // passengers[].name and every pricing field are deliberately left alone).
  // Independent of deletedAt/deletionReason above, which describe the
  // BOOKING's own soft-delete, a separate and unrelated lifecycle.
  piiRedactedAt?: Date;
  createdBy?: string;
  createdByEmail?: string;
  /**
   * WHERE THE BOOKING WAS AUTHORED FROM — resolved from the creator's IP at
   * create time by services/location.service.ts.
   *
   * ONLY the req-scoped POST / path sets this. The bulk-import, travel-intake
   * and visa-billing-sync creates have no HTTP client to attribute (a file
   * upload authored on someone else's behalf, a webhook, a sync job), so the
   * field is absent there rather than carrying a misleading blank.
   *
   * NULLABLE WITH A REASON: every field here can legitimately be null, so
   * `reason` always carries WHY. Without it, "we deliberately didn't look"
   * (private-ip, from local dev or an office VPN), "we looked and our city
   * table doesn't carry the answer" (city_not_in_lookup — a table gap, not a
   * geo failure) and "the resolver broke" (resolver_error) would collapse
   * into one indistinguishable blank, which is how a coverage number ends up
   * lying about itself.
   */
  bookedFromCity?: {
    /** Canonical city via the STRICT destinationLookup — null when unrecognised. */
    city: string | null;
    /** What the geo database said pre-canonicalisation, so a table gap stays measurable. */
    rawCity: string | null;
    source: "ip" | "private-ip" | "unresolved" | "unavailable-non-http";
    /** 0..1 — see confidenceFromAccuracyRadius in location.service.ts. */
    confidence: number;
    reason: string;
    resolvedAt: Date;
  };
  isDemo?: boolean;
  createdByDemoUser?: boolean;
  /**
   * SBT → Manual Booking link (docs/specs/sbt-to-manual-booking-spec.md §3.1).
   * Written ONLY by services/sbtManualLink.ts. `bookingId` carries a unique
   * partial index, so one SBT booking has at most one linked ManualBooking.
   * Absent on every other booking, and on rows imported before the link
   * existed (those are adopted by the P2 backfill).
   */
  sbtLink?: ManualBookingSbtLink;
  /** Booked by the client in SBT, not by Plumtrips staff (Team Summary bucket, list badge). */
  clientSelfBooked?: boolean;
  /**
   * The price came from the supplier API and the SBT charge (§3.3). While set,
   * no write may change actualPrice / quotedPrice / gstMode / gstPercent /
   * currency / type, or add line items (pre-save and query guards below).
   */
  pricingLocked?: ManualBookingPricingLock;
  /**
   * Who this booking is invoiced to — the checkout snapshot of an SBT booking
   * (spec §3.7; copied by services/sbtManualLink.ts). Invoicing maps it to the
   * client block and the place of supply. Absent = the company, as before.
   */
  billTo?: BillTo;
  /** Company GST sent to the supplier with this booking (unset = none sent). */
  supplierGst?: SupplierGstSnapshot;
  /** Saved although its PNR matched an SBT booking (§3.4). */
  duplicateAck?: { at: Date; by?: Schema.Types.ObjectId; byName?: string; matches: Record<string, unknown>[] };
  // Free-form bag (Demo Platform uses metadata.demoRef for seed idempotency;
  // travel-intake uses metadata.intakeRef for dedup — see routes/intake.travel.ts).
  metadata?: Record<string, unknown>;
  // Assignment — orthogonal to `status` (booking lifecycle). Introduced for the
  // travel-intake pipeline: intake rows land PENDING_TO_ASSIGN until a staffer
  // is assigned. See the pre-save linkage rule below.
  assignmentStatus: "PENDING_TO_ASSIGN" | "ASSIGNED";
  assignPerson?: Schema.Types.ObjectId;
  assignPersonName?: string;
  /**
   * "Client not registered yet" (Log Enquiry, 2026-11-16): the company the
   * enquiry is for, while the booking sits on the HOUSE customer. Written ONLY
   * by POST /enquiry (never by the create / PUT body whitelists). Kept after
   * POST /:id/move-client moves the booking to the real client, for reference.
   */
  prospectCompanyName?: string;
  /**
   * When the booking FIRST entered CONFIRMED (2026-11-17) — set by the
   * pre-save hook below, never by a request body, never moved afterwards
   * (an invoice cancel that drops it back to CONFIRMED doesn't reset it).
   * Absent on bookings confirmed before it existed: "time to complete"
   * shows "—" for those. Feeds the Team Summary's Enquiries tab.
   */
  confirmedAt?: Date;
  /** Moves HOUSE → real client (POST /:id/move-client), oldest first. Server-written only. */
  clientMoves?: Array<{
    at: Date;
    by: Schema.Types.ObjectId;
    byName?: string;
    from: Schema.Types.ObjectId;
    /** Written by a PUT /:id client change; absent on a House move (from = Plumtrips (House)). */
    fromName?: string;
    to: Schema.Types.ObjectId;
    toName?: string;
    prospectCompanyName?: string;
  }>;
  /**
   * Bill-to changes made by staff (PUT/DELETE /api/admin/manual-bookings/:id/bill-to,
   * services/manualBookingBillTo.ts). Append-only; absent until the first change.
   */
  billToHistory?: Array<{
    at: Date;
    by: Schema.Types.ObjectId;
    byName?: string;
    action: "SET" | "CLEAR";
    fromKind?: string | null;
    fromName?: string | null;
    toKind?: string | null;
    toName?: string | null;
    toState?: string | null;
  }>;
  createdAt: Date;
  updatedAt: Date;
}

// A SUB-SCHEMA, not an inline nested object, for one reason: paired with
// `default: undefined` on the path below it means the whole block is ABSENT on
// the create paths that never resolve a location. An inline nested object with
// leaf defaults would materialise `{ city: null, … }` on every row the bulk
// importer writes, which reads as "we looked and found nothing" for rows where
// we never looked at all. See IManualBooking.bookedFromCity.
// Sub-schema + `default: undefined` on the path, same reason as
// BookedFromCitySchema below: the block is ABSENT until a booking is
// invoiced for an enabled partner, never a materialised `{ share: 0 }`.
const PartnerShareSchema = new Schema(
  {
    visiblePct: { type: Number, required: true },
    sharePct: { type: Number, required: true },
    configVersion: { type: Number, required: true },
    marginBase: { type: Number, required: true },
    bakedIn: { type: Number, required: true },
    share: { type: Number, required: true },
    at: { type: Date, required: true },
  },
  { _id: false },
);

const BookedFromCitySchema = new Schema(
  {
    city: { type: String, default: null },
    rawCity: { type: String, default: null },
    source: {
      type: String,
      enum: ["ip", "private-ip", "unresolved", "unavailable-non-http"],
      required: true,
    },
    confidence: { type: Number, default: 0 },
    reason: { type: String, default: "" },
    resolvedAt: { type: Date, default: Date.now },
  },
  { _id: false },
);

const ManualBookingSchema = new Schema<IManualBooking>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "Customer", required: true, index: true },
    bookingRef: { type: String, unique: true },
    bookingDate: { type: Date, default: Date.now },
    travelDate: { type: Date, required: true },
    returnDate: { type: Date },
    reqDate: { type: Date },
    givenBy: { type: String },
    sector: { type: String },
    priceBenefits: { type: String },
    bookingWeek: { type: Number },
    bookingMonth: { type: String },
    requestProcessTAT: { type: Number },
    invoiceRaisedDate: { type: Date },
    type: {
      type: String,
      enum: MANUAL_BOOKING_TYPES,
      required: true,
    },
    status: { type: String, enum: ["PENDING", "WIP", "CONFIRMED", "INVOICED", "CANCELLED"], default: "PENDING" },
    subStatus: { type: String, enum: [...ALL_SUB_STATUSES, ""], default: "" },
    source: { type: String, enum: ["MANUAL", "SBT", "ADMIN_QUEUE", "SBT_AUTO"], default: "MANUAL" },
    sourceBookingId: { type: Schema.Types.ObjectId },
    sourceItemKey: { type: String },
    project: {
      type: new Schema(
        { projectId: { type: Schema.Types.ObjectId, ref: "WorkspaceProject" }, code: { type: String, default: "" }, name: { type: String, default: "" } },
        { _id: false },
      ),
      default: undefined,
    },
    sourceBookingRef: { type: String },
    itinerary: {
      origin: String,
      destination: String,
      flightNo: String,
      airline: String,
      hotelName: String,
      roomType: String,
      nights: Number,
      roomCount: { type: Number, default: 1, min: 1 },
      description: String,
      trainClass: String,
      pickupLocation: String,
      dropLocation: String,
      vehicleType: String,
      visaCountry: String,
      visaType: String,
      visaOutcome: { type: String, enum: [...VISA_OUTCOMES, null], default: undefined },
      tripType: { type: String, enum: MANUAL_BOOKING_TRIP_TYPES },
      legs: {
        type: [
          new Schema<ManualBookingLeg>(
            {
              origin: { type: String, required: true },
              destination: { type: String, required: true },
              flightNo: String,
              airline: String,
              departDate: Date,
              departTime: String,
              arriveDate: Date,
              arriveTime: String,
              departTimeUnknown: Boolean,
              cabinClass: String,
              layover: String,
            },
            { _id: false },
          ),
        ],
        // No `[]` default: Mongoose would persist an empty array on every
        // save and "legacy row" would become indistinguishable from "no legs".
        default: undefined,
      },
    },
    passengers: [
      {
        name: { type: String, required: true },
        email: String,
        phone: String,
        panNo: String,
        passportNo: String,
        type: { type: String, enum: ["ADULT", "CHILD", "INFANT"], default: "ADULT" },
      },
    ],
    attachments: [
      {
        type: { type: String, enum: ATTACHMENT_TYPES, required: true },
        originalFilename: { type: String, required: true },
        s3Key: { type: String, required: true },
        size: { type: Number, required: true },
        mimeType: { type: String, required: true },
        uploadedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
        uploadedAt: { type: Date, default: Date.now },
        typeChanges: {
          type: [
            {
              _id: false,
              from: { type: String, enum: ATTACHMENT_TYPES, required: true },
              to: { type: String, enum: ATTACHMENT_TYPES, required: true },
              // Unset for a change a repair script made; byName says which.
              by: { type: Schema.Types.ObjectId, ref: "User" },
              byName: { type: String },
              at: { type: Date, default: Date.now },
            },
          ],
          default: undefined,
        },
      },
    ],
    lineItems: [
      {
        sNo: { type: Number, required: true },
        // NOT required: the description is a LABEL, not what makes a row
        // billable. "Save as Pending" deliberately parks an incomplete draft,
        // and a rate-bearing row must keep its money rather than be rejected
        // or silently dropped over a missing label. A full save still demands
        // it — enforced in ManualBookingForm's validate(), which blocks the
        // save and points at the offending row.
        itemDescription: { type: String, default: "" },
        quantity: { type: Number, required: true, default: 1 },
        // Two rates per row: supplier cost and client price. They roll up to
        // pricing.actualPrice / pricing.quotedPrice, which feed the shared
        // ON_MARKUP/ON_FULL formula in the pre-save hook below.
        //
        // DELIBERATELY no `default` and not `required`: the presence of
        // `quotedRate` IS the new-model discriminator (isNewModelLineItems()
        // below). A default would materialise quotedRate: 0 on every legacy
        // row the moment it is hydrated, making legacy bookings indistinguish-
        // able from new ones and silently re-pricing them on save.
        actualRate: { type: Number },
        quotedRate: { type: Number },
        // actualAmount/quotedAmount/gstAmount/amount are all server-recomputed
        // every save (pre-save hook below) — never trusted as submitted, same
        // convention as the top-level pricing.* derived fields. GST comes from
        // the booking-level gstMode/gstPercent, never from the row. Also
        // default-less so a legacy row gains no new keys on save.
        actualAmount: { type: Number },
        quotedAmount: { type: Number },
        gstAmount: { type: Number, default: 0 },
        amount: { type: Number, default: 0 },
        // Legacy pre-two-rate fields, kept so existing documents retain their
        // original values. `rate` is read as a fallback for `quotedRate`;
        // `gstPct` is no longer a GST source.
        rate: { type: Number },
        gstPct: { type: Number },
      },
    ],
    pricing: {
      // primary fields
      actualPrice: { type: Number, default: 0 },
      quotedPrice: { type: Number, default: 0 },
      diff: { type: Number },
      basePrice: { type: Number },
      grandTotal: { type: Number },
      // backward-compat aliases
      supplierCost: { type: Number, default: 0 },
      markupAmount: { type: Number, default: 0 },
      sellingPrice: { type: Number },
      gstMode: { type: String, enum: ["ON_FULL", "ON_MARKUP"], default: "ON_MARKUP" },
      gstPercent: { type: Number, default: 18 },
      gstAmount: { type: Number },
      totalWithGST: { type: Number },
      currency: { type: String, default: "INR" },
      profitMargin: { type: Number },
    },
    supplierName: String,
    supplierPNR: String,
    bookedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    notes: String,
    invoiceId: { type: Schema.Types.ObjectId, ref: "Invoice" },
    partnerShare: { type: PartnerShareSchema, default: undefined },
    isActive: { type: Boolean, default: true, index: true },
    cancelledAt: { type: Date },
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    cancellationReason: { type: String },
    cancellationNote: { type: String },
    deletedAt: { type: Date },
    deletedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    deletionReason: { type: String },
    deletionNote: { type: String },
    piiRedactedAt: { type: Date },
    createdBy: { type: String, index: true },
    createdByEmail: { type: String },
    // Absent unless the req-scoped POST / path resolved one — see above.
    bookedFromCity: { type: BookedFromCitySchema, default: undefined },
    // Demo Platform — booking authored under impersonation / seeded for a demo workspace
    isDemo: { type: Boolean, default: false, index: true },
    createdByDemoUser: { type: Boolean, default: false, index: true },
    // SBT link (see IManualBooking.sbtLink). default undefined: absent on
    // every booking that is not linked, so the partial index skips them.
    sbtLink: {
      type: new Schema(
        {
          model: { type: String, enum: SBT_LINK_MODELS, required: true },
          bookingId: { type: Schema.Types.ObjectId, required: true },
          paymentId: String,
          multiCityGroupId: String,
          legIndex: Number,
          returnPnr: String,
          paymentMode: { type: String, enum: ["official", "personal"] },
          walletMode: { type: String, enum: ["PREPAID", "POSTPAID", null], default: null },
          sbtStatus: String,
          refundedAmount: Number,
          cancellationCharge: Number,
          syncedAt: Date,
          createdVia: { type: String, enum: ["AUTO", "IMPORT", "BACKFILL"], required: true },
          pricingBasis: { type: String, enum: ["MARGIN_RECORD", "TBO_NET", "NET_FALLBACK", "SUPPLIER_NET"], required: true },
          bookerKind: { type: String, enum: ["CLIENT", "HOUSE_STAFF"] },
          figuresBy: String,
        },
        { _id: false },
      ),
      default: undefined,
    },
    clientSelfBooked: { type: Boolean, default: undefined },
    pricingLocked: {
      type: new Schema(
        {
          at: { type: Date, required: true },
          by: { type: String, required: true },
          reason: { type: String, required: true },
          actualPrice: { type: Number, required: true },
          quotedPrice: { type: Number, required: true },
          gstMode: { type: String, enum: ["ON_FULL", "ON_MARKUP"], required: true },
          gstPercent: { type: Number, required: true },
          currency: { type: String, required: true },
          type: { type: String, required: true },
          history: {
            type: [
              new Schema(
                {
                  at: { type: Date, required: true },
                  by: { type: String, required: true },
                  action: { type: String, required: true },
                  reason: { type: String, required: true },
                  before: Schema.Types.Mixed,
                  after: Schema.Types.Mixed,
                },
                { _id: false },
              ),
            ],
            default: undefined,
          },
        },
        { _id: false },
      ),
      default: undefined,
    },
    billTo: { type: BillToSchema, default: undefined },
    supplierGst: { type: SupplierGstSchema, default: undefined },
    duplicateAck: {
      type: new Schema(
        {
          at: { type: Date, required: true },
          by: { type: Schema.Types.ObjectId, ref: "User" },
          byName: String,
          matches: { type: [Schema.Types.Mixed], default: [] },
        },
        { _id: false },
      ),
      default: undefined,
    },
    // Free-form bag — Demo Platform uses metadata.demoRef for seed idempotency;
    // travel-intake uses metadata.intakeRef for dedup.
    metadata: { type: Schema.Types.Mixed },
    // Assignment — see IManualBooking comment above. Independent of `status`.
    assignmentStatus: {
      type: String,
      enum: ["PENDING_TO_ASSIGN", "ASSIGNED"],
      default: "PENDING_TO_ASSIGN",
      index: true,
    },
    assignPerson: { type: Schema.Types.ObjectId, ref: "User", index: true },
    assignPersonName: { type: String, trim: true },
    // See IManualBooking.prospectCompanyName / clientMoves above.
    prospectCompanyName: { type: String, trim: true, maxlength: 200 },
    // See IManualBooking.confirmedAt — written only by the pre-save hook.
    confirmedAt: { type: Date },
    clientMoves: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, ref: "User", required: true },
            byName: { type: String },
            from: { type: Schema.Types.ObjectId, ref: "Customer", required: true },
            fromName: { type: String },
            to: { type: Schema.Types.ObjectId, ref: "Customer", required: true },
            toName: { type: String },
            prospectCompanyName: { type: String },
          },
          { _id: false },
        ),
      ],
      default: undefined, // absent until the first move
    },
    // See IManualBooking.billToHistory.
    billToHistory: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, ref: "User", required: true },
            byName: { type: String },
            action: { type: String, enum: ["SET", "CLEAR"], required: true },
            fromKind: { type: String },
            fromName: { type: String },
            toKind: { type: String },
            toName: { type: String },
            toState: { type: String },
          },
          { _id: false },
        ),
      ],
      default: undefined, // absent until the first change
    },
  },
  { timestamps: true },
);

ManualBookingSchema.index({ workspaceId: 1, status: 1 });
ManualBookingSchema.index({ workspaceId: 1, travelDate: -1 });
ManualBookingSchema.index({ bookingRef: 1 });
// One SBT booking → at most one ManualBooking (spec §3.1). Built and VERIFIED
// at boot by bootstrap/ensureSbtManualLinkIndexes.ts; automatic linking fails
// closed while it is missing. Keep name + options in step with that file.
ManualBookingSchema.index(
  { "sbtLink.bookingId": 1 },
  { unique: true, partialFilterExpression: { "sbtLink.bookingId": { $exists: true } }, name: SBT_LINK_INDEX_NAME },
);

/**
 * NEW-MODEL DISCRIMINATOR — by data, never by date.
 *
 * A line-item row is "new model" iff it carries `quotedRate`, the field the
 * two-rate redesign introduced. Legacy rows (written before it) carry `rate` +
 * `gstPct` and no `quotedRate` — and because `quotedRate` is declared with no
 * schema default, it stays `undefined` on a hydrated legacy row rather than
 * materialising as 0.
 *
 * A booking is treated as new-model only when EVERY row qualifies. `some()`
 * would be unsafe: a half-converted booking would take the new path and bill
 * its not-yet-converted rows at ₹0. Under `every()`, a partially converted
 * booking stays legacy — its rows still carry rate/gstPct, so it keeps pricing
 * exactly as it always has until the conversion is finished.
 *
 * Consequence (intended, per the forward-only decision): a legacy Group
 * Booking opened and saved with no edits re-runs the LEGACY path and is
 * therefore byte-identical afterwards — no re-pricing, no margin reset.
 */
export function isNewModelLineItems(lineItems: any[]): boolean {
  return (
    Array.isArray(lineItems) &&
    lineItems.length > 0 &&
    lineItems.every((li: any) => li?.quotedRate != null)
  );
}

/**
 * Distribute a Group Booking's booking-level GST across its line items using
 * the SAME contract as pricing.gstAmount, then force the rows to reconcile to
 * it exactly (any sub-paisa rounding drift lands on the last GST-bearing row).
 *
 *   ON_FULL   — GST is charged on top:  lineGst = quotedAmount × g/100
 *               and the row bills quotedAmount + lineGst.
 *   ON_MARKUP — the markup is tax-INCLUSIVE, so GST is backed OUT of it:
 *               lineGst = (quotedAmount − actualAmount) × g/(100+g), and the
 *               row bills quotedAmount (GST already inside). A non-positive
 *               line markup carries no GST rather than a negative one, mirroring
 *               the suppressed fee line in utils/invoiceLineItems.ts.
 *
 * Guarantees Σ li.gstAmount === pricing.gstAmount (whenever any row bears GST)
 * and Σ li.amount === pricing.grandTotal.
 */
function apportionLineItemGst(
  lineItems: any[],
  gstMode: string,
  gstPercent: number,
  totalGst: number,
): void {
  let running = 0;
  let lastGstRow = -1;

  lineItems.forEach((li: any, idx: number) => {
    const quotedAmount = Number(li.quotedAmount) || 0;
    const actualAmount = Number(li.actualAmount) || 0;

    let lineGst = 0;
    if (gstMode === "ON_FULL") {
      lineGst = parseFloat(((quotedAmount * gstPercent) / 100).toFixed(2));
    } else {
      const lineMarkup = quotedAmount - actualAmount;
      lineGst = lineMarkup > 0
        ? parseFloat(((lineMarkup * gstPercent) / (100 + gstPercent)).toFixed(2))
        : 0;
    }

    li.gstAmount = lineGst;
    running += lineGst;
    if (lineGst !== 0) lastGstRow = idx;
  });

  const drift = parseFloat((totalGst - running).toFixed(2));
  if (drift !== 0 && lastGstRow >= 0) {
    lineItems[lastGstRow].gstAmount = parseFloat(
      (Number(lineItems[lastGstRow].gstAmount) + drift).toFixed(2),
    );
  }

  lineItems.forEach((li: any) => {
    const quotedAmount = Number(li.quotedAmount) || 0;
    li.amount = gstMode === "ON_FULL"
      ? parseFloat((quotedAmount + (Number(li.gstAmount) || 0)).toFixed(2))
      : parseFloat(quotedAmount.toFixed(2));
  });
}

/* ── Multi-leg → flat-field derivation ───────────────────────────────
 * Every reader of a flight booking (the TravelBooking mirror below,
 * invoiceLineItems, bookingToRow / the customer export, markup-analysis,
 * the list page) reads ONE origin/destination/flightNo/airline plus the
 * top-level travelDate/returnDate. Rather than teach each of them about
 * legs[], the flat fields become a derived summary whenever legs exist:
 *
 *   origin      = legs[0].origin
 *   destination = ROUND_TRIP: the turnaround city — the destination of the
 *                 last leg BEFORE the return journey. NOT the final leg's
 *                 destination, which for a round trip is the origin again
 *                 and would make Top Destinations rank Delhi as the
 *                 destination of DEL→BOM→DEL. Otherwise the last leg's.
 *   flightNo    = legs[0].flightNo  — leg 0 only, never joined, so the
 *   airline     = legs[0].airline     markup-analysis route key and every
 *                                      old sheet keep a single value.
 *   travelDate  = legs[0].departDate
 *   returnDate  = ROUND_TRIP: the RETURN leg's DEPARTURE date. This is the
 *                 fix for the Step-2 autofill that stored leg 0's ARRIVAL
 *                 here and so made the mirror's travelDateEnd the outbound
 *                 arrival. Otherwise the last leg's arrival date.
 *
 * Legacy rows carry no legs[] and are never touched — the guard is
 * `legs.length > 0`. Exported so the test can drive it without a DB. The
 * turnaround is located by services/flightLegs.ts returnJourneyStart (shared
 * with the auto-fill so both agree on which leg is the return).
 */
export function deriveFlatFromLegs(doc: {
  itinerary?: IManualBooking["itinerary"];
  travelDate?: Date;
  returnDate?: Date;
}): void {
  const it = doc.itinerary;
  const legs = it?.legs;
  if (!it || !Array.isArray(legs) || legs.length === 0) return;
  const first = legs[0];
  const last = legs[legs.length - 1];

  it.origin = first.origin;
  it.flightNo = first.flightNo;
  it.airline = first.airline;
  if (first.departDate) doc.travelDate = first.departDate;

  if (it.tripType === "ROUND_TRIP" && legs.length >= 2) {
    const home = returnJourneyStart(legs);
    it.destination = legs[home - 1].destination;
    const back = legs[home].departDate;
    if (back) doc.returnDate = back;
  } else {
    it.destination = last.destination;
    if (last.arriveDate) doc.returnDate = last.arriveDate;
  }
}

ManualBookingSchema.pre("save", function (next) {
  deriveFlatFromLegs(this as any);
  next();
});

ManualBookingSchema.pre("save", async function (next) {
  // Auto-generate bookingRef for new documents
  if (this.isNew && !this.bookingRef) {
    const now = new Date();
    const yy = String(now.getFullYear()).slice(2);
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const prefix = `MB-${yy}${mm}-`;

    const count = await (this.constructor as any).countDocuments({
      bookingRef: { $regex: `^${prefix}` },
    });

    // saveWithBookingRefRetry (below) bumps this after a duplicate-key loss,
    // so two creates in the same second don't keep drawing the same number.
    const bump = Number((this as any).$locals?.bookingRefBump) || 0;
    this.bookingRef = `${prefix}${String(count + 1 + bump).padStart(4, "0")}`;
  }

  // Recalculate pricing fields every save
  const p = this.pricing;
  const hasLineItems = Array.isArray((this as any).lineItems) && (this as any).lineItems.length > 0;
  const hasNewModelLineItems = isNewModelLineItems((this as any).lineItems);

  if (p && hasLineItems && !hasNewModelLineItems) {
    // ── LEGACY line items (pre two-rate). Reproduced verbatim from 6bc735e2 ──
    // Forward-only by decision: an old Group Booking must not re-price when it
    // is opened and saved. Per-row `rate` × `gstPct` drives everything here,
    // exactly as before, including the quotedPrice=Σ-base behaviour and the
    // margin it yields. Converting is a deliberate act — once every row has a
    // quotedRate, isNewModelLineItems() sends the booking down the new path.
    let lineSubtotal = 0;
    let lineGstTotal = 0;
    let lineGrandTotal = 0;

    (this as any).lineItems.forEach((li: any, idx: number) => {
      const quantity = Number(li.quantity) || 0;
      const rate = Number(li.rate) || 0;
      const gstPct = Number(li.gstPct) || 0;
      const base = quantity * rate;
      const gstAmount = parseFloat(((base * gstPct) / 100).toFixed(2));
      const amount = parseFloat((base + gstAmount).toFixed(2));

      li.sNo = li.sNo != null ? li.sNo : idx + 1;
      li.gstAmount = gstAmount;
      li.amount = amount;

      lineSubtotal += base;
      lineGstTotal += gstAmount;
      lineGrandTotal += amount;
    });

    const actualPrice = p.actualPrice || p.supplierCost || 0;
    p.actualPrice  = actualPrice;
    p.supplierCost = actualPrice;
    p.quotedPrice  = parseFloat(lineSubtotal.toFixed(2));
    p.sellingPrice = p.quotedPrice;
    p.gstAmount    = parseFloat(lineGstTotal.toFixed(2));
    p.grandTotal   = parseFloat(lineGrandTotal.toFixed(2));
    p.totalWithGST = p.grandTotal;
    p.diff         = parseFloat((p.quotedPrice - actualPrice).toFixed(2));
    p.markupAmount = p.diff;
    p.basePrice    = p.diff; // ON_FULL semantics: net profit before GST
    p.profitMargin = actualPrice > 0
      ? parseFloat(((p.basePrice / actualPrice) * 100).toFixed(2))
      : 0;
  } else if (p) {
    // Group Booking (HOLIDAYS/EVENTS/GROUP_BOOKING) prices from a line-item
    // table whose rows carry TWO rates — actualRate (supplier) and quotedRate
    // (client). Those roll up into pricing.actualPrice / pricing.quotedPrice
    // and then feed the exact same ON_MARKUP/ON_FULL formula every other
    // booking type uses below — there is no parallel line-item GST math. GST
    // is apportioned back onto the rows afterwards (apportionLineItemGst), so
    // Σ rows reconciles to the authoritative totals by construction and the
    // sidebar, pricing.* and the invoice can never disagree.
    // See infra/audit/group-booking-lineitems-ledger-audit.md.
    let actualPrice: number;
    let quotedPrice: number;

    if (hasNewModelLineItems) {
      let rollupActual = 0;
      let rollupQuoted = 0;

      (this as any).lineItems.forEach((li: any, idx: number) => {
        const quantity = Number(li.quantity) || 0;
        // Every row is guaranteed to carry quotedRate here — a booking with
        // any row missing it took the legacy branch above.
        const actualRate = Number(li.actualRate) || 0;
        const quotedRate = Number(li.quotedRate) || 0;
        const actualAmount = parseFloat((quantity * actualRate).toFixed(2));
        const quotedAmount = parseFloat((quantity * quotedRate).toFixed(2));

        li.sNo = li.sNo != null ? li.sNo : idx + 1;
        li.actualRate = actualRate;
        li.quotedRate = quotedRate;
        li.actualAmount = actualAmount;
        li.quotedAmount = quotedAmount;

        rollupActual += actualAmount;
        rollupQuoted += quotedAmount;
      });

      actualPrice = parseFloat(rollupActual.toFixed(2));
      quotedPrice = parseFloat(rollupQuoted.toFixed(2));
    } else {
      // Resolve actual/quoted from either field name (backward compat)
      actualPrice = p.actualPrice || p.supplierCost || 0;
      quotedPrice = p.quotedPrice || p.sellingPrice || 0;
    }

    const gstPercent = p.gstPercent ?? 18;
    const gstMode = p.gstMode ?? "ON_MARKUP";

    // Sync aliases in both directions
    p.actualPrice  = actualPrice;
    p.supplierCost = actualPrice;
    p.quotedPrice  = quotedPrice;
    p.sellingPrice = quotedPrice;

    const diff = quotedPrice - actualPrice;

    let gstAmount = 0;
    let basePrice = 0;
    let grandTotal = 0;

    if (gstMode === "ON_MARKUP") {
      // Markup is tax-inclusive — back-calculate GST from markup
      // GST = diff × 18/118. No markup (sold at or below cost) → no GST: never
      // a negative GST on the record (the invoice already bills 0 GST then).
      gstAmount  = diff > 0 ? parseFloat((diff * gstPercent / (100 + gstPercent)).toFixed(2)) : 0;
      basePrice  = parseFloat((diff - gstAmount).toFixed(2));
      grandTotal = parseFloat(quotedPrice.toFixed(2));
      // Client pays quotedPrice — GST is embedded within the markup
    }

    if (gstMode === "ON_FULL") {
      // GST charged on top of full quoted price; the full markup is net profit
      gstAmount  = parseFloat((quotedPrice * gstPercent / 100).toFixed(2));
      grandTotal = parseFloat((quotedPrice + gstAmount).toFixed(2));
      basePrice  = parseFloat(diff.toFixed(2));
    }

    p.diff         = parseFloat(diff.toFixed(2));
    p.markupAmount = parseFloat(diff.toFixed(2));  // keep alias equal to diff
    p.gstAmount    = gstAmount;
    p.basePrice    = basePrice;
    p.grandTotal   = grandTotal;
    p.totalWithGST = grandTotal;
    p.profitMargin = actualPrice > 0
      ? parseFloat(((basePrice / actualPrice) * 100).toFixed(2))
      : 0;

    if (hasNewModelLineItems) {
      apportionLineItemGst((this as any).lineItems, gstMode, gstPercent, gstAmount);
    }
  }

  // Always compute from booking creation date, not travel date
  const bookingDate = this.createdAt ? new Date(this.createdAt) : new Date();
  const startOfYear = new Date(bookingDate.getFullYear(), 0, 1);
  const weekNo = Math.ceil(
    ((bookingDate.getTime() - startOfYear.getTime()) / 86400000 + startOfYear.getDay() + 1) / 7,
  );
  this.bookingWeek = weekNo;
  this.bookingMonth = bookingDate.toLocaleString("en-IN", { month: "long", year: "numeric" });

  // Request process TAT
  if (this.reqDate && this.travelDate) {
    const diffMs =
      new Date(this.travelDate).getTime() - new Date(this.reqDate).getTime();
    this.requestProcessTAT = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
  }

  next();
});

/* ── Assignment linkage (independent of `status`) ──────────────────────
 * assignPerson set + still PENDING_TO_ASSIGN → ASSIGNED.
 * assignPerson cleared → revert to PENDING_TO_ASSIGN, regardless of prior value.
 * Deliberately does not read/write `status` — the two fields stay orthogonal.
 */
/* ── First confirmation time (2026-11-17) ─────────────────────────────
 * The first time a booking is saved as CONFIRMED, stamp confirmedAt. Every
 * route that changes a booking's status to CONFIRMED for the first time goes
 * through .save() (create, PUT, import); the bulk updateMany paths only move
 * already-confirmed bookings between CONFIRMED and INVOICED.
 */
ManualBookingSchema.pre("save", function (next) {
  if ((this as any).status === "CONFIRMED" && !(this as any).confirmedAt) {
    (this as any).confirmedAt = new Date();
  }
  next();
});

/* ── Price lock (SBT link, spec §3.3) ──────────────────────────────────
 * Runs AFTER the pricing hook above, so it compares the figures as they will
 * be stored (alias resolution included). A locked booking may not change its
 * price inputs, its type, or gain line items through ANY .save() — routes give
 * a friendly 400 first; this is the backstop for every other writer. The only
 * sanctioned writer sets $locals.allowLockedPricingWrite (services/
 * sbtManualLink.ts, and later the SuperAdmin unlock), and records why in
 * pricingLocked.history.
 */
// lockedPricingChanges / PriceLockedError live in utils/sbtLinkLock.ts.
ManualBookingSchema.pre("save", function (next) {
  const self: any = this;
  if (self.isNew || !self.pricingLocked || self.$locals?.allowLockedPricingWrite === true) return next();
  const changed = lockedPricingChanges(self);
  if (changed.length) return next(new PriceLockedError(changed));
  next();
});

ManualBookingSchema.pre("save", function (next) {
  if (this.assignPerson) {
    if (this.assignmentStatus === "PENDING_TO_ASSIGN") {
      this.assignmentStatus = "ASSIGNED";
    }
  } else {
    this.assignmentStatus = "PENDING_TO_ASSIGN";
  }
  next();
});

/* ── Sync to TravelBooking mirror on save ──────────────────────────────
 * Symmetric with the SBTBooking / SBTHotelBooking post-save hooks: upsert one
 * TravelBooking keyed by { reference: doc._id }. The mirror is what the
 * customer Bookings tab (/api/my-bookings) reads — manual bookings did not
 * surface there until now.
 *
 * COST NEVER ENTERS THE MIRROR: `amount` is the customer-billed total
 * (pricing.grandTotal / totalWithGST / quotedPrice — all customer-facing),
 * NEVER actualPrice/supplierCost/markupAmount/profitMargin. TravelBooking has
 * no cost field, and metadata below carries only descriptive (non-cost) data.
 */

// ManualBooking.type → TravelBooking.service (total mapping; all targets valid enum members)
function manualTypeToService(t: string): string {
  switch (t) {
    case "FLIGHT":
    case "FLIGHT_RESCHEDULE":            // reschedule mirrors as a flight
    case "DUMMY_FLIGHT": return "FLIGHT";
    case "HOTEL":
    case "DUMMY_HOTEL":  return "HOTEL";
    case "VISA":         return "VISA";
    case "CAB":          return "CAB";
    case "TRANSFER":     return "TRANSFER";
    case "FOREX":        return "FOREX";
    case "ESIM":         return "ESIM";
    case "HOLIDAYS":     return "HOLIDAY";
    case "EVENTS":       return "MICE";
    case "TRAIN":        return "TRAIN";
    case "OTHER":
    case "TROPHY":                       // gift/trophy/stationery/insurance/group-booking mirror as OTHER
    case "GIFT":
    case "STATIONERY":
    case "INSURANCE":
    case "US_VISA_EARLY_APPOINTMENT_FEE": // standalone type with no TravelBooking.service slot — same
                                          // treatment as INSURANCE: own identity everywhere else, OTHER here
    case "GROUP_BOOKING":  return "OTHER"; // for now — revisit once the line-item builder lands
    default:             return "OTHER";
  }
}

// Display name for the actual traveller from passengers[]: lead passenger,
// plus "+N" for additional passengers (e.g. "Nowshiba Malik +2"). NOT bookedBy.
function formatTravellerName(passengers: any): string {
  if (!Array.isArray(passengers) || passengers.length === 0) return "";
  const leadName = String(passengers[0]?.name || "").trim();
  const extra = passengers.length - 1;
  return extra > 0 ? `${leadName} +${extra}` : leadName;
}

// ManualBooking.status → TravelBooking.status (INVOICED→CONFIRMED, WIP→PENDING, else 1:1)
function manualStatusToTravel(s: string): "CONFIRMED" | "CANCELLED" | "PENDING" | "FAILED" {
  if (s === "INVOICED") return "CONFIRMED";
  if (s === "WIP") return "PENDING";
  if (s === "CONFIRMED") return "CONFIRMED";
  if (s === "CANCELLED") return "CANCELLED";
  return "PENDING"; // PENDING and any unexpected value
}

/**
 * The Book Now path used to leave a "CONCIERGE" TravelBooking keyed on the
 * ApprovalRequest (services/approvalProgress.ts markRequestDone). Once the
 * request has a booking, that booking's own mirror row is the one figure, so
 * the request-keyed row is retired (isActive:false, never deleted) — on every
 * save, which covers create, confirm, cancel and delete alike.
 */
export async function retireConciergeRowForRequest(requestId: unknown, bookingId: unknown): Promise<void> {
  if (!requestId) return;
  await TravelBooking.updateOne(
    { reference: requestId, referenceModel: "ApprovalRequest", source: "CONCIERGE", isActive: { $ne: false } },
    { $set: { isActive: false, "metadata.supersededByManualBooking": String(bookingId) } },
  );
}

/** The TravelBooking row this booking should have (no write), or null for
 *  SBT-origin bookings, which mirror from the SBT side. Shared by the sync
 *  below and scripts/resync-travel-booking-mirrors.ts's dry run. */
export async function buildManualBookingMirror(doc: any): Promise<Record<string, any> | null> {
  // Skip SBT-origin rows — those already mirror in from the SBT side (avoid
  // double-count). ADMIN_QUEUE (Book Now) bookings mirror like any manual
  // booking; their sourceBookingId is the ApprovalRequest, not an SBT row.
  if (doc.source === "SBT" || doc.source === "SBT_AUTO") return null;

  const tenantId = String(doc.workspaceId); // = Customer._id (the canonical key)

  // Resolve the CustomerWorkspace _id for this customer (required field on the mirror).
  let workspaceId: any = undefined;
  try {
    const ws: any = await CustomerWorkspace.findOne({ customerId: tenantId })
      .select("_id")
      .lean();
    if (ws?._id) workspaceId = ws._id;
  } catch {
    /* leave undefined — tenantId still scopes the customer Bookings tab */
  }

  const type = String(doc.type || "");
  const isHotel = type === "HOTEL" || type === "DUMMY_HOTEL";
  const origin = doc.itinerary?.origin || "";
  // destination is a CITY only — NEVER the hotel name (that caused the
  // Top-Destinations contamination). For hotels the city lives in
  // itinerary.destination or, failing that, `sector`. If neither has a city,
  // leave destination empty. Hotel name stays available via metadata.hotelName.
  const destination =
    doc.itinerary?.destination || (isHotel ? doc.sector : "") || "";

  // Cities-only Top Destinations ranking fields — same T3/T4 tiers as the
  // one-time backfill (backfill-destination-fields.ts's `resolve()`), so a
  // booking written live and one repaired by a later backfill run land on
  // the identical city/country/international. T3: run the free-text
  // `destination` above through the lookup table. T4 (ManualBooking only):
  // if T3 found neither a city nor a country (e.g. `destination` held a
  // hotel name), fuzzy-match itinerary.destination then sector — recovers
  // the hotel-name-not-city case the backfill's audit flagged.
  // Phase B (2026-11-18) adds the visa / rail / country-only / hotel-name
  // tiers — services/travelMirrorAnalytics.ts resolveManualDestination.
  const { destinationCity, destinationCountry } = resolveManualDestination(doc, destination);
  const isFlight = isManualFlightType(type);
  const legsSrc: any[] = Array.isArray(doc.itinerary?.legs) ? doc.itinerary.legs : [];
  // Flights: international when ANY leg starts or ends outside India
  // (decision 2026-11-18); legacy single-sector rows use origin + destination.
  const isInternational = isFlight
    ? internationalFrom(
        legsSrc.length ? legsSrc.flatMap((l: any) => [l.origin, l.destination]) : [origin, destination],
        destinationCountry,
      )
    : destinationCountry == null ? null : destinationCountry !== "IN";
  const flight = isFlight ? manualFlightAnalytics(doc) : null;

  // Phase B additions (2026-11-18): when the booking has no departure time or
  // no real cabin, fall back to its extracted ticket — mirror only, flagged
  // "ticket". Rules: services/ticketFallback.ts.
  let departTimeSource: "booking" | "ticket" | null = null;
  let departTimeFromTz: string | null = null;
  let cabinClass: string | null = null;
  let cabinClassSource: "booking" | "ticket" | null = null;
  let originCity: string | null = null;
  if (flight) {
    const bookingCabin = realCabin(legsSrc[0]?.cabinClass);
    if (flight.departMinutesIST != null) departTimeSource = "booking";
    if (bookingCabin) { cabinClass = bookingCabin; cabinClassSource = "booking"; }
    if (flight.departMinutesIST == null || !bookingCabin) {
      const rows = await loadTicketRows(doc._id);
      if (rows.length) {
        let seg: number | null = null;
        if (flight.departMinutesIST == null) {
          const t = ticketDeparture(doc, rows);
          if (t.ok) {
            flight.departMinutesIST = t.minutesIST;
            flight.departTimeIST = t.departTimeIST;
            departTimeSource = "ticket";
            departTimeFromTz = t.fromTz;
            seg = t.segmentIndex;
          }
        }
        if (!bookingCabin) {
          const c = ticketCabin(rows, seg);
          if (c) { cabinClass = c; cabinClassSource = "ticket"; }
        }
      }
    }
    originCity = travelLookup(firstStop(legsSrc[0]?.origin ?? origin))?.city ?? null;
  }
  const visaOutcome = doc.itinerary?.visaOutcome || null;

  // Customer-facing billed total only — never supplier cost / markup.
  const amount =
    doc.pricing?.grandTotal ?? doc.pricing?.totalWithGST ?? doc.pricing?.quotedPrice ?? 0;

  const lead = Array.isArray(doc.passengers) ? doc.passengers[0] : undefined;

  const update: any = {
    tenantId,
    service: manualTypeToService(type),
    amount,
    userId: doc.bookedBy, // required ref / ownership — NOT the displayed traveller
    status: manualStatusToTravel(String(doc.status || "")),
    paymentMode: "OFFICIAL", // agent-made on behalf of the customer
    source: "CONCIERGE", // non-SBT source
    reference: doc._id,
    referenceModel: "ManualBooking",
    destination,
    destinationCity,
    destinationCountry,
    isInternational,
    origin,
    // Actual traveller from passengers[] (lead + "+N"), surfaced to the customer
    // Bookings tab — distinct from userId (the staff booker).
    travellerName: formatTravellerName(doc.passengers),
    travellerEmail: lead?.email || "",
    // Soft-delete/restore parity with the source — see TravelBooking.ts's
    // isActive field. Fires both ways since delete/restore both call
    // booking.save(), which triggers this sync via the post("save") hook.
    isActive: doc.isActive !== false,
    // Spend by project (cstep-config-audit §8): the Book Now request's project, when it had one.
    projectId: doc.project?.projectId || null,
    projectCode: doc.project?.code || "",
    // Demo Platform parity — without these the mirror defaulted to
    // isDemo:false and demo bookings leaked into production travel spend.
    isDemo: doc.isDemo === true,
    createdByDemoUser: doc.createdByDemoUser === true,
    bookedAt: doc.bookingDate || doc.createdAt,
    travelDate: doc.travelDate ? new Date(doc.travelDate) : null,
    travelDateEnd: doc.returnDate ? new Date(doc.returnDate) : null,
    // descriptive only — NO pricing/cost fields
    metadata: {
      bookingRef: doc.bookingRef,
      manualType: type,
      hotelName: doc.itinerary?.hotelName || "",
      airline: doc.itinerary?.airline || "",
      sector: doc.sector || "",
      // Multi-leg (Step 4): the whole trip, descriptive only (no cost on a
      // leg). origin/destination above stay the DERIVED flat summary —
      // turnaround city for a round trip — so Top Destinations is unchanged.
      // Legacy rows carry no legs → "" / [] here, same as the fields above.
      tripType: doc.itinerary?.tripType || "",
      legs: Array.isArray(doc.itinerary?.legs)
        ? doc.itinerary.legs.map((l: any) => ({
            origin: l.origin || "",
            destination: l.destination || "",
            flightNo: l.flightNo || "",
            airline: l.airline || "",
            departDate: l.departDate ? new Date(l.departDate) : null,
            // Printed clock text, as stored on the booking (Phase B).
            departTime: l.departTime || "",
            arriveDate: l.arriveDate ? new Date(l.arriveDate) : null,
            arriveTime: l.arriveTime || "",
          }))
        : [],
      // Phase B analytics (flights only): flat flight no., carriers split by
      // booking (shares sum to 1), first leg's departure as IST clock time.
      ...(flight
        ? {
            flightNo: doc.itinerary?.flightNo || "",
            carrierShares: flight.carrierShares,
            departTimeIST: flight.departTimeIST,
            departMinutesIST: flight.departMinutesIST,
            departTimeUnknown: flight.departTimeUnknown,
            departTimeSource,
            departTimeFromTz,
            cabinClass,
            cabinClassSource,
            originCity,
          }
        : {}),
      // Hotels: stay length + rooms for the nightly-rate panel (Phase B additions).
      ...(isHotel
        ? { nights: Number(doc.itinerary?.nights) || null, rooms: Number(doc.itinerary?.roomCount) || 1 }
        : {}),
      ...(visaOutcome ? { visaOutcome } : {}),
    },
  };
  if (workspaceId) update.workspaceId = workspaceId;
  return update;
}

export async function syncManualBookingToMirror(doc: any): Promise<void> {
  const update = await buildManualBookingMirror(doc);
  if (!update) return;

  await TravelBooking.findOneAndUpdate({ reference: doc._id }, update, {
    upsert: true,
    new: true,
  });

  if (doc.source === "ADMIN_QUEUE" && doc.sourceBookingId) {
    await retireConciergeRowForRequest(doc.sourceBookingId, doc._id);
  }
}

ManualBookingSchema.post("save", async function (doc: any) {
  try {
    await syncManualBookingToMirror(doc);
  } catch (e) {
    console.warn("TravelBooking sync (manual) failed:", (e as any)?.message);
  }
});

/**
 * Paths syncManualBookingToMirror reads. An updateOne / updateMany /
 * findOneAndUpdate that writes any of them re-syncs the mirror row for the
 * matched bookings (utils/mirrorResyncHooks.ts) — invoice claim / cancel /
 * edit / reissue move status, the client move rewrites workspaceId. Writes
 * to anything else (partnerShare, createdByEmail, bookingMonth…) skip it.
 */
export const MANUAL_BOOKING_MIRROR_PATHS = [
  "status", "workspaceId", "type", "sector", "itinerary", "pricing", "passengers",
  "bookedBy", "isActive", "isDemo", "createdByDemoUser", "bookingDate", "createdAt",
  "travelDate", "returnDate", "bookingRef", "source", "sourceBookingId",
] as const;

/** Re-sync the mirror rows of these bookings from the committed source.
 *  Per-row failures are counted, never thrown. */
export async function resyncManualBookingMirrors(
  ids: unknown[],
): Promise<{ synced: number; failed: number; missing: number }> {
  const out = { synced: 0, failed: 0, missing: 0 };
  if (!ids.length) return out;
  const docs = await ManualBookingModel.find({ _id: { $in: ids } }).lean();
  out.missing = ids.length - docs.length;
  for (const doc of docs) {
    try {
      await syncManualBookingToMirror(doc);
      out.synced += 1;
    } catch (e) {
      out.failed += 1;
      console.warn("TravelBooking resync (manual) failed:", String((doc as any)._id), (e as any)?.message);
    }
  }
  return out;
}

attachMirrorResyncHooks(ManualBookingSchema, {
  label: "manual",
  mirrorPaths: MANUAL_BOOKING_MIRROR_PATHS,
  resync: (ids) => resyncManualBookingMirrors(ids),
});

/* Price lock, query writes (updateOne / updateMany / findOneAndUpdate): an
 * update that writes pricing, lineItems or type is refused when it would
 * reach a locked booking. Same opt-out as the save guard, as a query option. */
const LOCKED_TOP_LEVEL_PATHS = new Set(["pricing", "lineItems", "type"]);
ManualBookingSchema.pre(["updateOne", "updateMany", "findOneAndUpdate"] as any, { document: false, query: true }, async function (this: any) {
  if (this.getOptions()?.allowLockedPricingWrite === true) return;
  const paths = updatedTopLevelPaths(this.getUpdate(), { upsert: !!this.getOptions()?.upsert });
  const touches = paths === null || paths.some((p) => LOCKED_TOP_LEVEL_PATHS.has(p));
  if (!touches) return;
  const locked = await this.model.countDocuments({ $and: [this.getFilter(), { pricingLocked: { $exists: true } }] })
    .session(this.getOptions()?.session ?? null);
  if (locked > 0) throw new PriceLockedError(paths === null ? ["pricing"] : paths.filter((p) => LOCKED_TOP_LEVEL_PATHS.has(p)));
});

const ManualBookingModel = model<IManualBooking>("ManualBooking", ManualBookingSchema);
// The bookingRef collision retry (saveWithBookingRefRetry) is in utils/sbtLinkLock.ts.

export default ManualBookingModel;
