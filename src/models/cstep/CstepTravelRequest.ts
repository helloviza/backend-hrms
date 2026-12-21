// apps/backend/src/models/cstep/CstepTravelRequest.ts
import mongoose, { Schema, type Document } from "mongoose";
import { workspaceScopePlugin } from "../../plugins/workspaceScope.plugin.js";
import { CSTEP_EXPENSE_LINE_HEADS, type CstepExpenseLineHead } from "./expenseCategories.js";

/**
 * CstepTravelRequest
 * -------------------
 * CSTEP Travel & Claim Portal — the pre-trip proposer form. A traveller (or
 * someone filing on their behalf) fills this out before travel/an event;
 * once approved, a TOUR_PROPOSAL additionally gets a claimReference and a
 * CstepClaim is opened (EVENT_REQUEST does not — see routes/cstep.ts's
 * approve handler).
 *
 * formType (Event Request addition) discriminates which proposer form this
 * document is — "TOUR_PROPOSAL" (default, existing rows) or
 * "EVENT_REQUEST". Both share ONE flat schema/collection, the same way
 * DOMESTIC/INTERNATIONAL already coexist as sibling optional fields
 * discriminated by `type` — this is that same pattern one level up. All
 * lifecycle routes (submit/withdraw/cancel/approve/return/start-review/
 * activity/approvals) stay formType-agnostic; only validation, the field
 * allowlist, and PDF rendering branch on it. `type` (DOMESTIC/INTERNATIONAL)
 * is TOUR_PROPOSAL-only and is no longer schema-required — EVENT_REQUEST
 * documents never set it; validatePayload (routes/cstep.ts) still enforces
 * it for TOUR_PROPOSAL exactly as before.
 *
 * Tenant isolation reuses the standard workspaceScopePlugin (auto-injects a
 * workspaceId filter on reads), same as Expense.ts.
 *
 * travelerProfileId is a SOFT reference to TravellerProfile — no schema-level
 * FK, TravellerProfile itself is untouched by this module.
 */

export interface ICstepStationEntry {
  from?: string;
  to?: string;
  durationOfStay?: string;
  // Per-destination dates (2026-12-20) — when the traveller is at this
  // destination. Optional; rows filed before them carry none.
  fromDate?: string; // "YYYY-MM-DD"
  toDate?: string; // "YYYY-MM-DD"
}

/** Cab booking (2026-12-20) — "Transport required": where the cab picks up
 * and drops, and when. All optional; carried into the seeded CAB
 * arrangement for the Travel Desk. */
export interface ICstepCabDetails {
  from?: string;
  to?: string;
  date?: string; // "YYYY-MM-DD"
  time?: string; // "HH:MM", 24-hour
}

/**
 * Flight-options acknowledgement loop (2026-12-21). On an approved Tour
 * Proposal the Travel Desk may send flight options (2–4 per direction) for
 * the traveller to pick one per direction and acknowledge, before booking.
 * Optional: a Desk that books straight away never touches this.
 *
 *   SENT          — status OPTIONS_SENT, waiting on the requestor
 *   ACKNOWLEDGED  — picked; the case is back with the Desk (ARRANGING), the
 *                   picks pre-filled onto the FLIGHT lines
 *   WITHDRAWN     — the Desk took the options back (status restored)
 *
 * The fare is the live fare when sent (or what the Desk typed for a manual
 * option), confirmed only at booking — never a held price.
 *
 * source is LIVE (a search result) or MANUAL (added by the Desk). The
 * supplier never sits on an option (2026-12-21): it is kept in
 * flightOptionSuppliers, which no query returns unless it asks for it.
 * TBO / BONTON stay valid only for options stored before that.
 */
export const CSTEP_FLIGHT_OPTION_SOURCES = ["LIVE", "MANUAL", "TBO", "BONTON"] as const;
export type CstepFlightOptionSource = (typeof CSTEP_FLIGHT_OPTION_SOURCES)[number];
export type CstepFlightDirection = "ONWARD" | "RETURN";

export interface ICstepFlightOption {
  _id?: mongoose.Types.ObjectId;
  /** FLIGHT (absent on options stored before 2026-12-21's hotel loop) or HOTEL. */
  kind?: "FLIGHT" | "HOTEL";
  /** FLIGHT only. */
  direction?: CstepFlightDirection;
  airline?: string;
  airlineCode?: string;
  flightNo?: string; // e.g. "6E-2341" — FLIGHT only
  fromCode?: string; // IATA
  toCode?: string;
  fromCity?: string;
  toCity?: string;
  date?: string; // "YYYY-MM-DD"
  depTime?: string; // "HH:MM"
  arrTime?: string; // "HH:MM"
  stops?: number;
  durationMin?: number;
  fare?: number;
  currency?: string;
  source: CstepFlightOptionSource;
  /** "Live fare · confirmed at booking". */
  fareLabel?: string;
  /** Retired 2026-12-21 (was always true); kept readable on older cases. */
  fareIndicative?: boolean;
  /** What the search said about the fare (LIVE only; 2026-12-21). */
  fareType?: string;
  refundable?: boolean;
  baggageCheckIn?: string;
  baggageCabin?: string;
  fareClass?: string;
  /** Cancellation / change rules, read when the option was sent — as of search, confirmed at booking. */
  fareRules?: ICstepFlightFareRules;

  // HOTEL options (2026-12-21) — one rate of one hotel for one stay; a
  // proposal carries 1–4 rates of a single hotel per stay (stayKey).
  stayKey?: string; // "<city>|<check-in>|<check-out>"
  hotelName?: string;
  hotelKey?: string; // opaque per hotel (LIVE only) — never the supplier's code
  photo?: string; // opaque photo token (LIVE only; 2026-12-22) — services/cstepHotelPhotos.ts
  area?: string;
  city?: string;
  starRating?: number;
  roomType?: string;
  board?: string; // "Room only", "Breakfast"…
  inclusions?: string[];
  checkIn?: string; // "YYYY-MM-DD"
  checkOut?: string;
  nights?: number;
  farePerNight?: number; // fare is the stay's total
  /** Free cancellation up to and including this day — from the policy read at send. */
  freeCancelUntil?: string;
}

export interface ICstepFlightFareRules {
  status: "OK" | "UNAVAILABLE";
  asOf?: Date;
  /** Hotels: free cancellation up to and including this day. */
  freeCancelUntil?: string;
  cancellation: Array<{ window: string; charge: string }>;
  change: Array<{ window: string; charge: string }>;
  note?: string;
  wording?: string;
}

/** Which supplier a LIVE option came from — backend records only. */
export interface ICstepFlightOptionSupplier {
  optionId: mongoose.Types.ObjectId;
  supplier: "TBO" | "BONTON";
  /** The sealed search ref — to read the fare's rules later if they weren't read at send. */
  ref?: string;
  /** The rules-cache key the send used — a read that outran the send lands there. */
  rulesKey?: string;
}

/** One direction's acknowledged-vs-booked comparison, written at mark-arranged. */
export interface ICstepFlightBookingComparison {
  /** FLIGHT (absent on older cases) or HOTEL. */
  kind?: "FLIGHT" | "HOTEL";
  /** FLIGHT only. */
  direction?: CstepFlightDirection;
  /** HOTEL only — the stay compared, and the hotels picked / booked. */
  stayKey?: string;
  ackHotelName?: string;
  bookedHotelName?: string;
  hotelDeviates?: boolean;
  ackOptionId?: mongoose.Types.ObjectId;
  ackFlightNo?: string;
  ackFare?: number;
  bookedLineId?: mongoose.Types.ObjectId;
  bookedFlightNo?: string;
  bookedFare?: number;
  flightDeviates: boolean;
  fareDeviates: boolean;
  /** A different flight, or a fare >= 10% above the acknowledged one — the
   * requestor gets a soft notice (never a block). */
  material: boolean;
  comparedAt: Date;
}

export interface ICstepFlightOptions {
  status: "SENT" | "ACKNOWLEDGED" | "WITHDRAWN";
  round: number; // 1 for the first send, +1 for every re-send
  sentBy?: mongoose.Types.ObjectId;
  sentAt?: Date;
  note?: string;
  /** Where the case was when the options went out — restored on withdraw. */
  resumeStatus?: "APPROVED" | "ARRANGING";
  options: ICstepFlightOption[];
  selection?: {
    onwardOptionId?: mongoose.Types.ObjectId;
    returnOptionId?: mongoose.Types.ObjectId;
    /** One picked rate per stay (HOTEL options). */
    hotelOptionIds?: mongoose.Types.ObjectId[];
    by?: mongoose.Types.ObjectId;
    at?: Date;
  };
  comparison?: ICstepFlightBookingComparison[];
}

export interface ICstepCountryEntry {
  country?: string;
  fromDate?: string; // "YYYY-MM-DD"
  toDate?: string; // "YYYY-MM-DD"
}

export interface ICstepAdvanceForex {
  amount?: number;
  currency?: string;
}

export interface ICstepPersonalDays {
  count?: number;
  dates?: string[]; // ["YYYY-MM-DD", ...]
}

export type CstepTimeBand = "BEFORE_6AM" | "6AM_12PM" | "12PM_6PM" | "AFTER_6PM";

// Claims addition — LOCAL_TRAVEL_CLAIM and EXPENSE_CLAIM are reimbursement
// claims for money already spent, standalone (no tour behind them). They
// share this collection and the request lifecycle up to APPROVED, then skip
// arrangement and the travel report entirely: approve seeds a VERIFYING
// CstepSettlement from the claim's own lines, a CSTEP Admin verifies it
// (-> TRANSFERRED_TO_FINANCE), and Finance pays (-> REIMBURSED / SETTLED).
export const CSTEP_FORM_TYPES = ["TOUR_PROPOSAL", "EVENT_REQUEST", "LOCAL_TRAVEL_CLAIM", "EXPENSE_CLAIM"] as const;
export type CstepFormType = (typeof CSTEP_FORM_TYPES)[number];
export const CSTEP_CLAIM_FORM_TYPES = ["LOCAL_TRAVEL_CLAIM", "EXPENSE_CLAIM"] as const;
export function isClaimFormType(formType: any): boolean {
  return (CSTEP_CLAIM_FORM_TYPES as readonly string[]).includes(formType);
}

/** P3 — the travel report's paper copy, Traveller → Admin → Finance
 * (utils/cstepHardCopy.ts). RECEIVED_AT_FINANCE closes it. */
export const CSTEP_HARD_COPY_STATUSES = [
  "PENDING",
  "SUBMITTED_TO_ADMIN",
  "RECEIVED_AT_ADMIN",
  "SUBMITTED_TO_FINANCE",
  "RECEIVED_AT_FINANCE",
] as const;
export type CstepHardCopyStatus = (typeof CSTEP_HARD_COPY_STATUSES)[number];

// ── Local Travel Claim (claims addition) — additive, sibling fields ─────────

export const CSTEP_LOCAL_TRAVEL_MODES = ["CAB", "LOCAL_TAXI", "METRO", "BUS", "OWN_VEHICLE"] as const;
export type CstepLocalTravelMode = (typeof CSTEP_LOCAL_TRAVEL_MODES)[number];

export interface ICstepClaimTravelLine {
  _id?: mongoose.Types.ObjectId;
  date?: string; // "YYYY-MM-DD"
  from?: string;
  to?: string;
  mode?: CstepLocalTravelMode;
  fare?: number; // INR, flat per line — no km x rate
  remarks?: string;
  attachmentId?: mongoose.Types.ObjectId; // ref CstepAttachment
  noBill?: boolean; // no supporting document — lists the line in the claim's Declaration
}

export interface ICstepClaimFoodLine {
  _id?: mongoose.Types.ObjectId;
  date?: string; // "YYYY-MM-DD"
  amount?: number; // INR
  remarks?: string;
  attachmentId?: mongoose.Types.ObjectId; // ref CstepAttachment, optional
}

// ── Expense Claim (claims module 2) — additive, sibling fields ──────────────

export interface ICstepClaimExpenseLine {
  _id?: mongoose.Types.ObjectId;
  date?: string; // "YYYY-MM-DD"
  description?: string;
  amount?: number; // INR, before tax
  attachmentId?: mongoose.Types.ObjectId; // ref CstepAttachment — the line's invoice, optional when a claim-level invoice exists
  category?: CstepExpenseLineHead; // the expense head the claimant picked (Finance a+b); absent on lines filed before the picker
}

/** The claimant's own figures, STORED on every write by the pre-validate
 * hook below (never derived at read time). The verified figures Finance
 * pays live on the CstepSettlement, which can differ once the Admin
 * corrects a line. net = gross - advance; dueByCstep / dueToCstep are its
 * positive / negative halves (CSTEP owes the claimant / the claimant owes
 * CSTEP back) — both kept, never zeroed. */
export interface ICstepClaimTotals {
  travel: number; // Local Travel Claim
  food: number; // Local Travel Claim
  other: number; // Local Travel Claim
  subtotal?: number; // Expense Claim — sum of its lines, before tax
  tax?: number; // Expense Claim — the single IGST/tax amount
  gross: number; // the claim's total: travel + food + other, or subtotal + tax
  advance: number;
  net: number;
  dueByCstep: number;
  dueToCstep: number;
}

// ── Event Request (Event Request addition) — additive, sibling fields ────────

export interface ICstepEventParticipantEntry {
  organisation?: string;
  count?: number;
}

export interface ICstepFundsAvailability {
  amount?: number;
  note?: string;
}

export interface ICstepParticipantMeals {
  lunchCount?: number;
  dinnerCount?: number;
}

export const CSTEP_EVENT_NATURES = ["WORKSHOP", "CONFERENCE", "SEMINAR", "OTHER"] as const;
export type CstepEventNature = (typeof CSTEP_EVENT_NATURES)[number];

export interface ICstepTravelRequest extends Document {
  workspaceId: mongoose.Types.ObjectId;
  travelerProfileId: mongoose.Types.ObjectId; // soft ref -> TravellerProfile._id — the proposer, for either form type

  formType: CstepFormType;

  // TOUR_PROPOSAL-only. Never set on an EVENT_REQUEST document.
  type?: "DOMESTIC" | "INTERNATIONAL";

  purpose: string; // "Purpose of tour" (Tour Proposal) / "Title of the event" (Event Request) — shared field, different on-screen label
  project?: string; // display text: "CODE — Name" for a picked project; free text on requests made before the Project Master
  // Project Master — the picked project (CstepProject) and a snapshot of it
  // taken at write time, so a rename never rewrites the request and the
  // Tally export's Project CC never breaks. Absent on older free-text requests.
  projectId?: mongoose.Types.ObjectId;
  projectCode?: string;
  projectName?: string;
  projectTallyCC?: string;
  projectDebitable?: string;
  // Event Master (#15) — "Related to an event?" on every form type. Yes needs
  // a picked event (CstepEvent); the request keeps a snapshot of its code and
  // name, as it does a project's, so a rename never rewrites history. A
  // missing eventRelated (requests made before the master) reads as No.
  eventRelated?: boolean;
  eventId?: mongoose.Types.ObjectId;
  eventCode?: string;
  eventName?: string;

  stations: ICstepStationEntry[]; // domestic
  countries: ICstepCountryEntry[]; // international

  departureDate?: string; // "YYYY-MM-DD" — Tour Proposal: departure date. Event Request: event start date.
  departureTimeBand?: CstepTimeBand;
  returnDate?: string; // "YYYY-MM-DD" — Tour Proposal: return date. Event Request: event end date.
  returnTimeBand?: CstepTimeBand;

  eventDates?: string; // Tour Proposal (domestic) "Date(s) of Events" free-text field — unrelated to Event Request, which uses departureDate/returnDate for its own duration.
  modesRequested: Array<"AIR" | "RAIL" | "ROAD" | "OTHER">;
  modeOther?: string;

  transportRequired: boolean;
  transportRequiredNote?: string;
  cabDetails?: ICstepCabDetails;
  flightOptions?: ICstepFlightOptions;
  /** select: false — the supplier behind each LIVE option, never sent to a client. */
  flightOptionSuppliers?: ICstepFlightOptionSupplier[];
  accommodationRequired: boolean; // Tour Proposal: "Accommodation requirement". Event Request: "Travel & accommodation support required" — shared field, different on-screen label.
  accommodationRequiredNote?: string;

  mealPreference?: "VEG" | "NON_VEG";
  sponsored: boolean;
  sponsoredDetails?: string;

  // International-only
  daysAbsent?: number;
  advanceForex?: ICstepAdvanceForex;
  sponsorshipInvitationAttached?: boolean;
  justification?: string;
  expectedOutcome?: string;
  extendedBeyondDates?: boolean;
  personalDays?: ICstepPersonalDays;
  /** Per Diem Eligible (Yes/No), set by the creator on every Tour Proposal /
   * Event Request. No → settlement seeds a zero per diem and skips the
   * rate/day lookup. A missing field (requests made before it) reads as Yes. */
  perDiemEligible?: boolean;
  contactWhileTravelling?: string;
  otherInstructions?: string;
  estimatedCost?: number;
  roamingApproved?: boolean;

  // EVENT_REQUEST-only. Never set on a TOUR_PROPOSAL document.
  eventParticipants?: ICstepEventParticipantEntry[];
  hostInstitution?: string;
  eventNature?: CstepEventNature;
  eventNatureOther?: string;
  eventLocation?: string;
  eventVenue?: string;
  registrationFee?: number;
  presentingPaper?: boolean;
  presentingPaperDetails?: string;
  eventFundsAvailability?: ICstepFundsAvailability;
  participantMeals?: ICstepParticipantMeals;

  // LOCAL_TRAVEL_CLAIM-only. Never set on any other form type.
  travelLines?: ICstepClaimTravelLine[];
  foodLines?: ICstepClaimFoodLine[];
  otherExpenses?: number; // INR
  advanceTaken?: number; // INR — a claim's advance, netted off its total (both claim types)

  // EXPENSE_CLAIM-only. Never set on any other form type.
  expenseLines?: ICstepClaimExpenseLine[];
  taxAmount?: number; // INR — one IGST/tax figure; GSTIN/HSN live on the attached invoice
  invoiceAttachmentIds?: mongoose.Types.ObjectId[]; // claim-level tax invoice(s), ref CstepAttachment
  claimTotals?: ICstepClaimTotals; // computed on write — see the pre-validate hook

  fundsConfirmedBy?: mongoose.Types.ObjectId; // ref User
  fundsConfirmedAt?: string; // ISO string, not Date — see module note

  // Step 3 addition — ARRANGING/ARRANGED extend the lifecycle past APPROVED:
  // the Official user arranges requirements (ARRANGING), then marks the
  // request ARRANGED (awaiting the traveller's post-trip report).
  // Step 4 addition — from ARRANGED, the traveller starts their Travel
  // Report (REPORT_PENDING — legs are editable) and submits it
  // (REPORT_SUBMITTED — now with the Admin for Step 5).
  // Report approval — between the two, REPORT_UNDER_APPROVAL: the submitted
  // report waits on the traveller's Approver (the Manager), who approves it
  // on to the Official (REPORT_SUBMITTED) or returns it (REPORT_PENDING).
  // Processing-queue 6-stage addition — TRANSFERRED_TO_FINANCE is the final
  // Processing-queue stage (Step 6's hand-off, not built yet). Defined here
  // only so the Processing board's 6th tab exists ahead of that work; no
  // route currently sets this status.
  // Step 5 addition — from REPORT_SUBMITTED, the Official/Admin verifies and
  // finalizes a CstepSettlement (routes/cstep.ts's /settlement/* routes):
  // outcome CLOSE -> SETTLED (nothing owed, closed), outcome TO_FINANCE ->
  // TRANSFERRED_TO_FINANCE (money owed, reusing the status already defined
  // above).
  // Step 6 — REIMBURSED is the terminal state for the paid-out case: the
  // Finance user (TravellerProfile.financeUserId) or a CSTEP Admin marks
  // the reimbursement done (POST /requests/:id/finance/settle). Distinct
  // from SETTLED, which stays "closed with nothing owed".
  status:
    | "DRAFT"
    | "SUBMITTED"
    | "RETURNED"
    | "APPROVED"
    | "OPTIONS_SENT" // flight options with the requestor (flightOptions)
    | "ARRANGING"
    | "ARRANGED"
    | "REPORT_PENDING"
    | "REPORT_UNDER_APPROVAL"
    | "REPORT_SUBMITTED"
    | "TRANSFERRED_TO_FINANCE"
    | "SETTLED"
    | "REIMBURSED"
    | "REJECTED"
    | "CANCELLED";
  claimReference?: string; // set on approval — a TOUR_PROPOSAL's TIN, a claim's own reference ("LTC0001/1026", "EXP0001/1026"), or an EVENT_REQUEST's "EVR0001/1026". New ones come from utils/cstepSequence.ts; older ones keep the format they were issued in

  // Approval-form PDF cache (Step 1 Polish) — regenerated by GET
  // /requests/:id/pdf only while pdfStale is not false or the traveller's
  // name / gender / id changed since (pdfTravellerSig) — cleanup #5, the
  // same pattern as the packet below. Any edit to this request flips it (the
  // pre-save hook); routes/cstep.ts markRenderedStale flips it for a
  // settlement change. Absent (a PDF cached before #5) counts as stale, once.
  pdfS3Key?: string;
  pdfGeneratedAt?: Date;
  pdfStale?: boolean;
  pdfTravellerSig?: string;

  // Combined packet PDF cache (itinerary + supporting documents + approval
  // form) — regenerated by GET /requests/:id/packet only while packetStale
  // is not false (P2). Any edit to this request flips it (the pre-save hook
  // below); routes/cstep.ts markPacketStale flips it for the packet's other
  // inputs — legs, travel proof, the Desk's booking documents, the
  // settlement. Absent (a packet cached before P2) counts as stale, once.
  // See utils/cstepPacketPdf.ts.
  packetS3Key?: string;
  packetGeneratedAt?: Date;
  packetStale?: boolean;
  packetTravellerSig?: string;

  // Claim Declaration form cache (#8) — the self-declaration PDF for a
  // claim's items with no bill (utils/cstepClaimPdf.ts). Keyed on
  // declarationHash (what the form shows), not updatedAt: generated at
  // submission, regenerated by GET /requests/:id/declaration-pdf when the
  // invoice-less set changes, cleared when none are left.
  declarationS3Key?: string;
  declarationHash?: string;
  declarationGeneratedAt?: Date;

  // #14 — the overdue-travel-report reminder (services/cstepReportReminders.ts).
  // round: the anchor day ("YYYY-MM-DD") the current series counts from —
  // the return date, or a later send-back day; a new anchor starts a new
  // series. count: reminders sent in this round (max 3). Claimed by a
  // conditional update before each send, so two instances never both send.
  reportReminder?: { round: string; count: number; lastSentAt: Date };

  // P3 — where the paper copy of the travel report is (utils/cstepHardCopy.ts):
  // the current status, and who set it when. The history is the HARD_COPY
  // entries in CstepApproval. Absent = not captured (a report submitted
  // before P3, or a claim) — never backfilled. Record-only: nothing reads it
  // to allow or refuse an action.
  hardCopy?: { status: CstepHardCopyStatus; updatedBy?: mongoose.Types.ObjectId; updatedAt?: Date };

  createdBy: mongoose.Types.ObjectId; // ref User

  createdAt: Date;
  updatedAt: Date;
}

const CstepStationSchema = new Schema<ICstepStationEntry>(
  {
    from: { type: String, trim: true },
    to: { type: String, trim: true },
    durationOfStay: { type: String, trim: true },
    fromDate: { type: String },
    toDate: { type: String },
  },
  { _id: false },
);

const CstepCabDetailsSchema = new Schema<ICstepCabDetails>(
  {
    from: { type: String, trim: true },
    to: { type: String, trim: true },
    date: { type: String },
    time: { type: String },
  },
  { _id: false },
);

const CstepFareRuleRowSchema = new Schema({ window: { type: String }, charge: { type: String } }, { _id: false });
export const CstepFlightFareRulesSchema = new Schema<ICstepFlightFareRules>(
  {
    status: { type: String, enum: ["OK", "UNAVAILABLE"], required: true },
    asOf: { type: Date },
    freeCancelUntil: { type: String },
    cancellation: { type: [CstepFareRuleRowSchema], default: [] },
    change: { type: [CstepFareRuleRowSchema], default: [] },
    note: { type: String },
    wording: { type: String },
  },
  { _id: false },
);

const isHotelOption = function (this: any) {
  return this?.kind === "HOTEL";
};
const CstepFlightOptionSchema = new Schema<ICstepFlightOption>({
  kind: { type: String, enum: ["FLIGHT", "HOTEL"] },
  direction: { type: String, enum: ["ONWARD", "RETURN"], required: function (this: any) { return !isHotelOption.call(this); } },
  airline: { type: String, trim: true },
  airlineCode: { type: String, trim: true },
  flightNo: { type: String, trim: true, required: function (this: any) { return !isHotelOption.call(this); } },
  fromCode: { type: String, trim: true },
  toCode: { type: String, trim: true },
  fromCity: { type: String, trim: true },
  toCity: { type: String, trim: true },
  date: { type: String },
  depTime: { type: String },
  arrTime: { type: String },
  stops: { type: Number },
  durationMin: { type: Number },
  fare: { type: Number },
  currency: { type: String, trim: true, uppercase: true, default: "INR" },
  source: { type: String, enum: CSTEP_FLIGHT_OPTION_SOURCES, required: true },
  fareLabel: { type: String },
  fareIndicative: { type: Boolean },
  fareType: { type: String, trim: true },
  refundable: { type: Boolean },
  baggageCheckIn: { type: String, trim: true },
  baggageCabin: { type: String, trim: true },
  fareClass: { type: String, trim: true },
  fareRules: { type: CstepFlightFareRulesSchema },
  stayKey: { type: String, required: isHotelOption },
  hotelName: { type: String, trim: true, required: isHotelOption },
  hotelKey: { type: String },
  photo: { type: String },
  area: { type: String, trim: true },
  city: { type: String, trim: true },
  starRating: { type: Number },
  roomType: { type: String, trim: true },
  board: { type: String, trim: true },
  inclusions: { type: [String], default: undefined },
  checkIn: { type: String },
  checkOut: { type: String },
  nights: { type: Number },
  farePerNight: { type: Number },
  freeCancelUntil: { type: String },
});

const CstepFlightComparisonSchema = new Schema<ICstepFlightBookingComparison>(
  {
    kind: { type: String, enum: ["FLIGHT", "HOTEL"] },
    direction: { type: String, enum: ["ONWARD", "RETURN"], required: function (this: any) { return this?.kind !== "HOTEL"; } },
    stayKey: { type: String },
    ackHotelName: { type: String },
    bookedHotelName: { type: String },
    hotelDeviates: { type: Boolean },
    ackOptionId: { type: Schema.Types.ObjectId },
    ackFlightNo: { type: String },
    ackFare: { type: Number },
    bookedLineId: { type: Schema.Types.ObjectId },
    bookedFlightNo: { type: String },
    bookedFare: { type: Number },
    flightDeviates: { type: Boolean, default: false },
    fareDeviates: { type: Boolean, default: false },
    material: { type: Boolean, default: false },
    comparedAt: { type: Date },
  },
  { _id: false },
);

const CstepFlightOptionsSchema = new Schema<ICstepFlightOptions>(
  {
    status: { type: String, enum: ["SENT", "ACKNOWLEDGED", "WITHDRAWN"], required: true },
    round: { type: Number, default: 1 },
    sentBy: { type: Schema.Types.ObjectId, ref: "User" },
    sentAt: { type: Date },
    note: { type: String, trim: true },
    resumeStatus: { type: String, enum: ["APPROVED", "ARRANGING"] },
    options: { type: [CstepFlightOptionSchema], default: [] },
    selection: {
      type: new Schema(
        {
          onwardOptionId: { type: Schema.Types.ObjectId },
          returnOptionId: { type: Schema.Types.ObjectId },
          hotelOptionIds: { type: [Schema.Types.ObjectId], default: undefined },
          by: { type: Schema.Types.ObjectId, ref: "User" },
          at: { type: Date },
        },
        { _id: false },
      ),
    },
    comparison: { type: [CstepFlightComparisonSchema], default: undefined },
  },
  { _id: false },
);

const CstepCountrySchema = new Schema<ICstepCountryEntry>(
  {
    country: { type: String, trim: true },
    fromDate: { type: String },
    toDate: { type: String },
  },
  { _id: false },
);

const CstepAdvanceForexSchema = new Schema<ICstepAdvanceForex>(
  {
    amount: { type: Number },
    currency: { type: String, trim: true, uppercase: true },
  },
  { _id: false },
);

const CstepPersonalDaysSchema = new Schema<ICstepPersonalDays>(
  {
    count: { type: Number },
    dates: { type: [String], default: [] },
  },
  { _id: false },
);

// ── Event Request (Event Request addition) sub-schemas — additive ────────────

const CstepEventParticipantSchema = new Schema<ICstepEventParticipantEntry>(
  {
    organisation: { type: String, trim: true },
    count: { type: Number },
  },
  { _id: false },
);

const CstepFundsAvailabilitySchema = new Schema<ICstepFundsAvailability>(
  {
    amount: { type: Number },
    note: { type: String, trim: true },
  },
  { _id: false },
);

const CstepParticipantMealsSchema = new Schema<ICstepParticipantMeals>(
  {
    lunchCount: { type: Number },
    dinnerCount: { type: Number },
  },
  { _id: false },
);

// ── Local Travel Claim (claims addition) sub-schemas — additive ─────────────
// Lines keep their own _id: the settlement seeded at approve points each
// CLAIM_LINE row back at the line it came from (CstepSettlementLine.sourceId).

const CstepClaimTravelLineSchema = new Schema<ICstepClaimTravelLine>({
  date: { type: String },
  from: { type: String, trim: true },
  to: { type: String, trim: true },
  mode: { type: String, enum: CSTEP_LOCAL_TRAVEL_MODES },
  fare: { type: Number },
  remarks: { type: String, trim: true },
  attachmentId: { type: Schema.Types.ObjectId, ref: "CstepAttachment" },
  noBill: { type: Boolean, default: false },
});

const CstepClaimFoodLineSchema = new Schema<ICstepClaimFoodLine>({
  date: { type: String },
  amount: { type: Number },
  remarks: { type: String, trim: true },
  attachmentId: { type: Schema.Types.ObjectId, ref: "CstepAttachment" },
});

const CstepClaimExpenseLineSchema = new Schema<ICstepClaimExpenseLine>({
  date: { type: String },
  description: { type: String, trim: true },
  amount: { type: Number },
  attachmentId: { type: Schema.Types.ObjectId, ref: "CstepAttachment" },
  category: { type: String, enum: CSTEP_EXPENSE_LINE_HEADS },
});

const CstepClaimTotalsSchema = new Schema<ICstepClaimTotals>(
  {
    travel: { type: Number, default: 0 },
    food: { type: Number, default: 0 },
    other: { type: Number, default: 0 },
    subtotal: { type: Number },
    tax: { type: Number },
    gross: { type: Number, default: 0 },
    advance: { type: Number, default: 0 },
    net: { type: Number, default: 0 },
    dueByCstep: { type: Number, default: 0 },
    dueToCstep: { type: Number, default: 0 },
  },
  { _id: false },
);

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The claimant-side totals for a Local Travel Claim, from its own lines. */
export function computeLocalTravelClaimTotals(doc: {
  travelLines?: Array<{ fare?: number }>;
  foodLines?: Array<{ amount?: number }>;
  otherExpenses?: number;
  advanceTaken?: number;
}): ICstepClaimTotals {
  const travel = round2((doc.travelLines || []).reduce((s, l) => s + (Number(l?.fare) || 0), 0));
  const food = round2((doc.foodLines || []).reduce((s, l) => s + (Number(l?.amount) || 0), 0));
  const other = round2(Number(doc.otherExpenses) || 0);
  const gross = round2(travel + food + other);
  const advance = round2(Number(doc.advanceTaken) || 0);
  const net = round2(gross - advance);
  return { travel, food, other, gross, advance, net, dueByCstep: net > 0 ? net : 0, dueToCstep: net < 0 ? round2(-net) : 0 };
}

/** The claimant-side totals for an Expense Claim: subtotal = Σ lines, total
 * = subtotal + tax, net = total − advance. */
export function computeExpenseClaimTotals(doc: {
  expenseLines?: Array<{ amount?: number }>;
  taxAmount?: number;
  advanceTaken?: number;
}): ICstepClaimTotals {
  const subtotal = round2((doc.expenseLines || []).reduce((s, l) => s + (Number(l?.amount) || 0), 0));
  const tax = round2(Number(doc.taxAmount) || 0);
  const gross = round2(subtotal + tax);
  const advance = round2(Number(doc.advanceTaken) || 0);
  const net = round2(gross - advance);
  return {
    travel: 0,
    food: 0,
    other: 0,
    subtotal,
    tax,
    gross,
    advance,
    net,
    dueByCstep: net > 0 ? net : 0,
    dueToCstep: net < 0 ? round2(-net) : 0,
  };
}

const CstepTravelRequestSchema = new Schema<ICstepTravelRequest>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true, index: true },
    travelerProfileId: { type: Schema.Types.ObjectId, ref: "TravellerProfile", required: true, index: true },

    formType: { type: String, enum: CSTEP_FORM_TYPES, default: "TOUR_PROPOSAL", required: true, index: true },

    // Not required at the schema level any more — TOUR_PROPOSAL-only, an
    // EVENT_REQUEST document never sets it. validatePayload (routes/cstep.ts)
    // still requires it whenever formType is TOUR_PROPOSAL, exactly as
    // before this relaxation — existing Tour Proposal documents all already
    // have a value here, so this loosening is a no-op for them.
    type: { type: String, enum: ["DOMESTIC", "INTERNATIONAL"] },

    purpose: { type: String, required: true, trim: true },
    project: { type: String, trim: true },
    projectId: { type: Schema.Types.ObjectId, ref: "CstepProject" },
    projectCode: { type: String, trim: true },
    projectName: { type: String, trim: true },
    projectTallyCC: { type: String, trim: true },
    projectDebitable: { type: String, trim: true },
    eventRelated: { type: Boolean },
    eventId: { type: Schema.Types.ObjectId, ref: "CstepEvent" },
    eventCode: { type: String, trim: true },
    eventName: { type: String, trim: true },

    stations: { type: [CstepStationSchema], default: [] },
    countries: { type: [CstepCountrySchema], default: [] },

    departureDate: { type: String },
    departureTimeBand: { type: String, enum: ["BEFORE_6AM", "6AM_12PM", "12PM_6PM", "AFTER_6PM"] },
    returnDate: { type: String },
    returnTimeBand: { type: String, enum: ["BEFORE_6AM", "6AM_12PM", "12PM_6PM", "AFTER_6PM"] },

    eventDates: { type: String, trim: true },
    modesRequested: { type: [String], enum: ["AIR", "RAIL", "ROAD", "OTHER"], default: [] },
    modeOther: { type: String, trim: true },

    transportRequired: { type: Boolean, default: false },
    transportRequiredNote: { type: String, trim: true },
    cabDetails: { type: CstepCabDetailsSchema },
    flightOptions: { type: CstepFlightOptionsSchema },
    flightOptionSuppliers: {
      type: [
        new Schema(
          { optionId: { type: Schema.Types.ObjectId, required: true }, supplier: { type: String, enum: ["TBO", "BONTON"], required: true }, ref: { type: String }, rulesKey: { type: String } },
          { _id: false },
        ),
      ],
      default: undefined,
      select: false,
    },
    accommodationRequired: { type: Boolean, default: false },
    accommodationRequiredNote: { type: String, trim: true },

    mealPreference: { type: String, enum: ["VEG", "NON_VEG"] },
    sponsored: { type: Boolean, default: false },
    sponsoredDetails: { type: String, trim: true },

    // International-only
    daysAbsent: { type: Number },
    advanceForex: { type: CstepAdvanceForexSchema },
    sponsorshipInvitationAttached: { type: Boolean },
    justification: { type: String, trim: true },
    expectedOutcome: { type: String, trim: true },
    extendedBeyondDates: { type: Boolean },
    personalDays: { type: CstepPersonalDaysSchema },
    perDiemEligible: { type: Boolean, default: true },
    contactWhileTravelling: { type: String, trim: true },
    otherInstructions: { type: String, trim: true },
    estimatedCost: { type: Number },
    roamingApproved: { type: Boolean },

    // EVENT_REQUEST-only — untouched/undefined on TOUR_PROPOSAL documents.
    eventParticipants: { type: [CstepEventParticipantSchema], default: [] },
    hostInstitution: { type: String, trim: true },
    eventNature: { type: String, enum: ["WORKSHOP", "CONFERENCE", "SEMINAR", "OTHER"] },
    eventNatureOther: { type: String, trim: true },
    eventLocation: { type: String, trim: true },
    eventVenue: { type: String, trim: true },
    registrationFee: { type: Number },
    presentingPaper: { type: Boolean },
    presentingPaperDetails: { type: String, trim: true },
    eventFundsAvailability: { type: CstepFundsAvailabilitySchema },
    participantMeals: { type: CstepParticipantMealsSchema },

    // LOCAL_TRAVEL_CLAIM-only — never set on any other form type. No array
    // defaults on purpose: a Tour/Event document must not grow empty
    // travelLines/foodLines arrays just by being saved.
    travelLines: { type: [CstepClaimTravelLineSchema], default: undefined },
    foodLines: { type: [CstepClaimFoodLineSchema], default: undefined },
    otherExpenses: { type: Number },
    advanceTaken: { type: Number },
    claimTotals: { type: CstepClaimTotalsSchema },

    // EXPENSE_CLAIM-only — never set on any other form type (no defaults,
    // same reason as the Local Travel Claim arrays above).
    expenseLines: { type: [CstepClaimExpenseLineSchema], default: undefined },
    taxAmount: { type: Number },
    invoiceAttachmentIds: { type: [{ type: Schema.Types.ObjectId, ref: "CstepAttachment" }], default: undefined },

    fundsConfirmedBy: { type: Schema.Types.ObjectId, ref: "User" },
    fundsConfirmedAt: { type: String },

    status: {
      type: String,
      enum: [
        "DRAFT",
        "SUBMITTED",
        "RETURNED",
        "APPROVED",
        "OPTIONS_SENT",
        "ARRANGING",
        "ARRANGED",
        "REPORT_PENDING",
        "REPORT_UNDER_APPROVAL",
        "REPORT_SUBMITTED",
        "TRANSFERRED_TO_FINANCE",
        "SETTLED",
        "REIMBURSED",
        "REJECTED",
        "CANCELLED",
      ],
      default: "DRAFT",
      index: true,
    },
    claimReference: { type: String, trim: true, index: true, sparse: true },

    pdfS3Key: { type: String, trim: true },
    pdfGeneratedAt: { type: Date },
    pdfStale: { type: Boolean },
    pdfTravellerSig: { type: String },

    packetS3Key: { type: String, trim: true },
    packetGeneratedAt: { type: Date },
    packetStale: { type: Boolean },
    packetTravellerSig: { type: String },

    declarationS3Key: { type: String, trim: true },
    declarationHash: { type: String, trim: true },
    declarationGeneratedAt: { type: Date },

    reportReminder: {
      type: new Schema({ round: { type: String }, count: { type: Number }, lastSentAt: { type: Date } }, { _id: false }),
    },

    hardCopy: {
      type: new Schema(
        {
          status: { type: String, enum: CSTEP_HARD_COPY_STATUSES, required: true },
          updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
          updatedAt: { type: Date },
        },
        { _id: false },
      ),
    },

    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true },
);

// Claim totals are stored on EVERY write path (create, PATCH, amend) from one
// place, so no route can save a Local Travel Claim with stale totals.
CstepTravelRequestSchema.pre("validate", function (next) {
  const self: any = this;
  if (self.formType === "LOCAL_TRAVEL_CLAIM") self.claimTotals = computeLocalTravelClaimTotals(self);
  else if (self.formType === "EXPENSE_CLAIM") self.claimTotals = computeExpenseClaimTotals(self);
  next();
});

// P2 / cleanup #5 — the packet and the approval-form PDF both print this
// request (its fields, its status, its reference), so any save that changes
// it makes both cached PDFs stale. The PDF caches themselves and the
// report-reminder bookkeeping appear in neither.
const PACKET_NEUTRAL_PATHS = new Set([
  "pdfS3Key",
  "pdfGeneratedAt",
  "pdfStale",
  "pdfTravellerSig",
  "packetS3Key",
  "packetGeneratedAt",
  "packetStale",
  "packetTravellerSig",
  "declarationS3Key",
  "declarationHash",
  "declarationGeneratedAt",
  "reportReminder",
  // P3 — the paper copy's status is printed on neither PDF.
  "hardCopy",
  "updatedAt",
]);
CstepTravelRequestSchema.pre("save", function (next) {
  const self: any = this;
  if (!self.isNew && self.modifiedPaths().some((p: string) => !PACKET_NEUTRAL_PATHS.has(p.split(".")[0]))) {
    self.packetStale = true;
    self.pdfStale = true;
  }
  next();
});

// A claim's reference is unique per tenant. Partial on claimTotals (present
// only on claim documents) so existing Tour Proposal TINs — already unique
// through CstepClaim's own index — are not indexed here at all.
CstepTravelRequestSchema.index(
  { workspaceId: 1, claimReference: 1 },
  { unique: true, partialFilterExpression: { claimTotals: { $exists: true }, claimReference: { $exists: true } } },
);

CstepTravelRequestSchema.plugin(workspaceScopePlugin);

const CstepTravelRequest =
  (mongoose.models.CstepTravelRequest as mongoose.Model<ICstepTravelRequest>) ||
  mongoose.model<ICstepTravelRequest>("CstepTravelRequest", CstepTravelRequestSchema);

export default CstepTravelRequest;
