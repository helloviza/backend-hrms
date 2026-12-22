// apps/backend/src/models/cstep/CstepArrangement.ts
import mongoose, { Schema, type Document, type Model } from "mongoose";
import { workspaceScopePlugin } from "../../plugins/workspaceScope.plugin.js";
import { CSTEP_EXPENSE_CATEGORIES, type CstepExpenseCategory } from "./expenseCategories.js";

/**
 * CstepArrangement
 * ----------------
 * CSTEP Travel & Claim Portal — Step 3 (arrangement stage). One row per
 * service the Official user (Travel Administrator) arranges against an
 * APPROVED request, while that request is ARRANGING. A SEPARATE record
 * from CstepTravelRequest — the traveller's original request is NEVER
 * overwritten; this model only ever ADDS rows alongside it.
 *
 * source:
 *   - "REQUESTED": seeded from the traveller's own form fields when the
 *     Official first opens the request for arranging (see routes/cstep.ts's
 *     POST /requests/:id/start-arranging) — requestedType is set, and
 *     arrangedType defaults to the same value (the Official can still pick
 *     a different arrangedType, e.g. Flight requested but Train arranged;
 *     requestedType is never changed after seeding — only what's shown
 *     alongside it, arrangedType, can differ).
 *   - "ADDED": created directly by the Official for something not on the
 *     traveller's original form (Forex, Stationery, etc.) — requestedType
 *     is never set for these.
 *
 * Tenant isolation reuses the standard workspaceScopePlugin, same as every
 * other CSTEP model.
 */

export const CSTEP_SERVICE_TYPES = [
  "FLIGHT",
  "HOTEL",
  "CAB",
  "TRAIN",
  "BUS",
  "VISA",
  "FOREX",
  "STATIONERY",
  "OTHER",
] as const;
export type CstepServiceType = (typeof CSTEP_SERVICE_TYPES)[number];

export type CstepArrangementSource = "REQUESTED" | "ADDED";
export type CstepArrangementStatus = "PENDING" | "ARRANGED";

// Amount + currency addition — LIVE exchange-rate pre-fill, manual
// override, frozen INR. "LIVE" | "MANUAL" record which one actually
// produced the stored exchangeRate; null/absent means no rate has been set
// yet (or currency is INR, where a rate isn't meaningful — see routes/
// cstep.ts's computeArrangementAmountFields, which forces rate=1 there).
export type CstepRateSource = "LIVE" | "MANUAL";

// Vendor + payment addition. paymentStatus is deliberately a separate field
// from `status` (PENDING | ARRANGED is the Official's arranging progress;
// this is whether the vendor has been paid) so the two never read as
// "Pending / Pending". MANUAL = set from the request page; IMPORT = a
// Finance payment sheet (paymentBatchId names that upload).
export const CSTEP_PAYMENT_STATUSES = ["UNPAID", "PAID"] as const;
export type CstepPaymentStatus = (typeof CSTEP_PAYMENT_STATUSES)[number];
export type CstepPaymentSource = "MANUAL" | "IMPORT";

/** Cleanup #4 — who added an ADDED line: the workspace Travel Desk (grant
 * holder), this traveller's assigned Official, or a CSTEP Admin acting as an
 * override (routes/cstep.ts arrangerRole). Lines added before it was
 * stamped have none; the request detail derives it from createdBy. */
export const CSTEP_ARRANGER_ROLES = ["TRAVEL_DESK", "OFFICIAL", "ADMIN"] as const;
export type CstepArrangerRole = (typeof CSTEP_ARRANGER_ROLES)[number];

/** Request statuses from ARRANGING onwards — where an arrangement line's
 * vendor can be paid (by hand on the request page — the Official at the
 * arrange step, or Finance/Admin — or by the Finance payment import), and
 * where the Vendor payments list and its export look. A line still needs a
 * vendor before it can be paid. */
export const CSTEP_VENDOR_PAYABLE_STATUSES = [
  "ARRANGING",
  "ARRANGED",
  "REPORT_PENDING",
  "REPORT_UNDER_APPROVAL",
  "REPORT_SUBMITTED",
  "TRANSFERRED_TO_FINANCE",
  "SETTLED",
  "REIMBURSED",
] as const;

/** Why a line can't be paid or go out to Tally yet — it carries no usable
 * INR amount — or null when amountInr is a positive number. A foreign
 * amount with no exchange rate never computed one, so it says that. */
export function arrangementAmountGap(line: { amountInr?: number | null; amount?: number | null; currency?: string | null }): string | null {
  if (Number(line.amountInr) > 0) return null;
  const currency = String(line.currency || "INR").toUpperCase();
  if (currency !== "INR" && Number(line.amount) > 0) return `has an amount in ${currency} but no exchange rate`;
  return "has no amount";
}

/** Item 6 — where the approved official fare came from. APPROVED: the
 * traveller's acknowledged option for that direction; SEARCHED: a live fare
 * the Desk picked from the official-route search (signed, margined);
 * MANUAL: typed / overridden by the Desk. */
export const CSTEP_BENCHMARK_SOURCES = ["APPROVED", "SEARCHED", "MANUAL"] as const;
export type CstepBenchmarkSource = (typeof CSTEP_BENCHMARK_SOURCES)[number];
/** COMPANY_PAID: CSTEP paid the deviated fare — the excess is recoverable
 * from the employee. TRAVELLER_PAID: the traveller paid and claims it — the
 * reimbursement is capped at the approved fare, the excess is theirs. */
export const CSTEP_DEVIATION_NATURES = ["COMPANY_PAID", "TRAVELLER_PAID"] as const;
export type CstepDeviationNature = (typeof CSTEP_DEVIATION_NATURES)[number];

export interface ICstepFareDeviation {
  nature: CstepDeviationNature;
  /** The official (approved) route this leg was benchmarked on. */
  officialFrom?: string;
  officialTo?: string;
  officialDate?: string; // "YYYY-MM-DD" — the day the benchmark fare is for
  benchmarkFareInr: number;
  benchmarkSource: CstepBenchmarkSource;
  /** What the benchmark was: the acknowledged / searched flight ("6E-2341 IndiGo"). */
  benchmarkFlight?: string;
  benchmarkOptionId?: mongoose.Types.ObjectId; // APPROVED — the acknowledged option
  /** The line's booked INR fare when last computed (it is re-read on every amount change). */
  actualFareInr?: number;
  /** max(0, actual − benchmark); 0 when the deviation cost the same or less. */
  excessInr: number;
  note?: string;
  markedBy: mongoose.Types.ObjectId; // ref User
  markedAt: Date;
  updatedBy?: mongoose.Types.ObjectId;
  updatedAt?: Date;
}

export interface ICstepArrangement extends Document {
  workspaceId: mongoose.Types.ObjectId;
  requestId: mongoose.Types.ObjectId; // ref CstepTravelRequest

  source: CstepArrangementSource;
  requestedType?: CstepServiceType; // set only for source: "REQUESTED" — never edited after seeding
  arrangedType: CstepServiceType; // what the Official actually arranged; may differ from requestedType
  details?: string; // free-text, manual entry

  // Route (2026-12-20) — a FLIGHT / TRAIN / BUS / CAB line's own leg: which
  // way it runs, from where to where, and when. Seeded from the request
  // (onward + return legs, the cab's pick-up/drop) and editable by the Desk.
  // Optional; lines seeded before this carry none.
  direction?: "ONWARD" | "RETURN";
  fromLocation?: string;
  toLocation?: string;
  travelDate?: string; // "YYYY-MM-DD"
  travelTime?: string; // "HH:MM"
  flightNo?: string; // FLIGHT lines — e.g. "6E-2341"; compared with an acknowledged option
  // HOTEL lines (2026-12-21) — the hotel booked and its check-out (check-in
  // is travelDate); compared with an acknowledged hotel option.
  hotelName?: string;
  checkOutDate?: string; // "YYYY-MM-DD"
  ackOptionId?: mongoose.Types.ObjectId; // the flight / hotel option this line was pre-filled from
  /** That option's fare terms as acknowledged (type, refundable, baggage, rules) — the record of what was picked. */
  ackFareTerms?: {
    fareType?: string;
    refundable?: boolean;
    baggageCheckIn?: string;
    baggageCabin?: string;
    fareClass?: string;
    fareRules?: unknown;
    // HOTEL picks
    roomType?: string;
    board?: string;
    freeCancelUntil?: string;
  };

  // Amount + currency (additive, all optional — a row with no amount saves
  // fine). exchangeRate is INR per 1 unit of `currency` (always 1 for
  // INR). amountInr is FROZEN at write time (amount × exchangeRate,
  // computed once by routes/cstep.ts's PATCH/POST handlers) — it is never
  // recomputed on read, even if live rates move later. Feeds the Step 5
  // official-paid settlement later (not built yet).
  currency?: string; // ISO 3-letter code, default "INR"
  amount?: number;
  exchangeRate?: number; // INR per 1 unit of `currency`; 1 for INR
  rateDate?: string; // "YYYY-MM-DD" — date the rate is as-of (live fetch date, or entry date for manual)
  amountInr?: number; // frozen = amount × exchangeRate
  rateSource?: CstepRateSource;

  status: CstepArrangementStatus;

  // Vendor — chosen while ARRANGING; code + name are a snapshot taken at
  // write time, so a later rename in the Vendor Master never rewrites what
  // this row (or the Travel Register) says was booked.
  vendorId?: mongoose.Types.ObjectId; // ref CstepVendor
  vendorCode?: string;
  vendorName?: string;

  // Payment to that vendor — Finance/Admin, from ARRANGED onwards.
  paymentStatus: CstepPaymentStatus;
  paidAt?: Date;
  paidBy?: mongoose.Types.ObjectId; // ref User
  paymentRef?: string; // UTR / cheque no.
  paymentSource?: CstepPaymentSource;
  paymentBatchId?: mongoose.Types.ObjectId;
  vendorInvoiceNo?: string; // the vendor's bill no. — optional, captured on mark-paid

  // Tally journal voucher number (TALLY series), issued the first time the
  // paid line goes out in an "Export to Tally" sheet and reused after.
  tallyVoucherNo?: number;

  /** P1 — the booking document(s) the Travel Desk attached to this service
   * (e-ticket, hotel folio, cab voucher…), ref CstepAttachment. The booked
   * report leg linked to this line (CstepReportLeg.arrangementId) and its
   * ARRANGEMENT settlement line read them from here, live — never copied —
   * so a voucher attached after the report started still shows. */
  attachmentIds?: mongoose.Types.ObjectId[];

  createdBy: mongoose.Types.ObjectId; // ref User — who created this row (seeding, or the Official who added it)
  addedByRole?: CstepArrangerRole; // source: "ADDED" only — see CSTEP_ARRANGER_ROLES
  /** Module C — set only on a company-paid expense the Travel Desk added
   * while verifying the settlement (POST /settlement/lines): the category it
   * picked. A settlement re-seeded after a report send-back reads it, so the
   * line comes back as the Desk added it (deskAdded, verified, category). */
  deskExpenseCategory?: CstepExpenseCategory;
  /** Module D — a rebooking's additional charge: this ADDED line was
   * recorded against an OPEN REBOOK change request on another line (ref
   * CstepChangeRequest), which keeps its original fare. Not a travel-report
   * leg (never offered to "+ Add back"). */
  changeRequestId?: mongoose.Types.ObjectId;
  /** Module D — the booking was cancelled with a vendor credit note
   * (CstepCreditNote). A snapshot for the reports: the note's id, its INR
   * credit, its number, and whether the booking was already paid then. */
  cancelled?: boolean;
  cancelledAt?: Date;
  cancelledBy?: mongoose.Types.ObjectId; // ref User
  creditNoteId?: mongoose.Types.ObjectId; // ref CstepCreditNote
  creditInr?: number;
  creditNoteRef?: string;
  creditAgainstPaid?: boolean;
  arrangedBy?: mongoose.Types.ObjectId; // ref User — who last marked it ARRANGED
  arrangedAt?: Date;
  /** Item 6 (2026-12-22) — a FLIGHT leg the traveller flew off the official
   * route for personal reasons: the approved official fare (benchmark) vs
   * this line's booked fare, and the excess. Recorded only — nothing is
   * deducted; Finance applies the recovery / cap. See services/cstepFareDeviation.ts. */
  fareDeviation?: ICstepFareDeviation;

  createdAt: Date;
  updatedAt: Date;
}

const CstepArrangementSchema = new Schema<ICstepArrangement>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true, index: true },
    requestId: { type: Schema.Types.ObjectId, ref: "CstepTravelRequest", required: true, index: true },

    source: { type: String, enum: ["REQUESTED", "ADDED"], required: true },
    requestedType: { type: String, enum: CSTEP_SERVICE_TYPES },
    arrangedType: { type: String, enum: CSTEP_SERVICE_TYPES, required: true },
    details: { type: String, trim: true },

    direction: { type: String, enum: ["ONWARD", "RETURN"] },
    fromLocation: { type: String, trim: true },
    toLocation: { type: String, trim: true },
    travelDate: { type: String },
    travelTime: { type: String },
    flightNo: { type: String, trim: true },
    hotelName: { type: String, trim: true },
    checkOutDate: { type: String },
    ackOptionId: { type: Schema.Types.ObjectId },
    ackFareTerms: {
      type: new Schema(
        {
          fareType: { type: String },
          refundable: { type: Boolean },
          baggageCheckIn: { type: String },
          baggageCabin: { type: String },
          fareClass: { type: String },
          fareRules: { type: Schema.Types.Mixed },
          roomType: { type: String },
          board: { type: String },
          freeCancelUntil: { type: String },
        },
        { _id: false },
      ),
    },

    currency: { type: String, trim: true, uppercase: true, default: "INR" },
    amount: { type: Number },
    exchangeRate: { type: Number },
    rateDate: { type: String },
    amountInr: { type: Number },
    rateSource: { type: String, enum: ["LIVE", "MANUAL"] },

    status: { type: String, enum: ["PENDING", "ARRANGED"], default: "PENDING", index: true },

    vendorId: { type: Schema.Types.ObjectId, ref: "CstepVendor" },
    vendorCode: { type: String, trim: true },
    vendorName: { type: String, trim: true },

    paymentStatus: { type: String, enum: CSTEP_PAYMENT_STATUSES, default: "UNPAID" },
    paidAt: { type: Date },
    paidBy: { type: Schema.Types.ObjectId, ref: "User" },
    paymentRef: { type: String, trim: true },
    paymentSource: { type: String, enum: ["MANUAL", "IMPORT"] },
    paymentBatchId: { type: Schema.Types.ObjectId },
    vendorInvoiceNo: { type: String, trim: true },

    tallyVoucherNo: { type: Number },

    attachmentIds: { type: [{ type: Schema.Types.ObjectId, ref: "CstepAttachment" }], default: undefined },

    createdBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    addedByRole: { type: String, enum: CSTEP_ARRANGER_ROLES },
    deskExpenseCategory: { type: String, enum: CSTEP_EXPENSE_CATEGORIES },
    changeRequestId: { type: Schema.Types.ObjectId, ref: "CstepChangeRequest" },
    cancelled: { type: Boolean },
    cancelledAt: { type: Date },
    cancelledBy: { type: Schema.Types.ObjectId, ref: "User" },
    creditNoteId: { type: Schema.Types.ObjectId, ref: "CstepCreditNote" },
    creditInr: { type: Number },
    creditNoteRef: { type: String, trim: true },
    creditAgainstPaid: { type: Boolean },
    arrangedBy: { type: Schema.Types.ObjectId, ref: "User" },
    arrangedAt: { type: Date },
    fareDeviation: {
      type: new Schema(
        {
          nature: { type: String, enum: CSTEP_DEVIATION_NATURES, required: true },
          officialFrom: { type: String, trim: true },
          officialTo: { type: String, trim: true },
          officialDate: { type: String },
          benchmarkFareInr: { type: Number, required: true },
          benchmarkSource: { type: String, enum: CSTEP_BENCHMARK_SOURCES, required: true },
          benchmarkFlight: { type: String, trim: true },
          benchmarkOptionId: { type: Schema.Types.ObjectId },
          actualFareInr: { type: Number },
          excessInr: { type: Number, required: true, default: 0 },
          note: { type: String, trim: true },
          markedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
          markedAt: { type: Date, required: true },
          updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
          updatedAt: { type: Date },
        },
        { _id: false },
      ),
    },
  },
  { timestamps: true },
);

CstepArrangementSchema.index({ workspaceId: 1, vendorId: 1, paymentStatus: 1 });

CstepArrangementSchema.plugin(workspaceScopePlugin);

const CstepArrangement: Model<ICstepArrangement> =
  (mongoose.models.CstepArrangement as Model<ICstepArrangement>) ||
  mongoose.model<ICstepArrangement>("CstepArrangement", CstepArrangementSchema);

export default CstepArrangement;
