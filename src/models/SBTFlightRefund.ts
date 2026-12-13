// apps/backend/src/models/SBTFlightRefund.ts
//
// One refund record per SBT flight booking and cancelled unit — the whole
// booking ("ALL"), one passenger's ticket ("t:<TicketId>" / "p:<index>") or one
// leg / segment ("s:<origin>-<destination>"). The unique index is what makes a
// refund happen at most once per booking / passenger / leg, whichever path finds
// the cancellation first (Plumbox Cancel, the TBO status sync, a second click).
//
//   source  PLUMBOX — our own SendChangeRequest (services/sbtFlightCancel.ts)
//           EXTERNAL — cancelled outside Plumbox (TBO portal, or the passenger
//                      with the airline), seen in TBO GetBookingDetails
//                      (services/sbtFlightTboSync.ts)
//   status  AWAITING_SUPPLIER — seen cancelled; nothing credited until TBO's
//                               refund to us is confirmed
//           CREDITED — business wallet credited refundDue (once)
//           MANUAL_DUE — card-paid: ops emailed the amount to pay by hand
//           NO_REFUND — TBO refunded nothing (after its charge)
//           NEEDS_OPS — could not be settled automatically (ops emailed)
import { Schema, model, type Types } from "mongoose";

export type FlightRefundStatus = "AWAITING_SUPPLIER" | "CREDITED" | "MANUAL_DUE" | "NO_REFUND" | "NEEDS_OPS";

export interface ISBTFlightRefund {
  _id: Types.ObjectId;
  bookingDocId: Types.ObjectId;
  unitKey: string;
  kind: "BOOKING" | "PASSENGER" | "SEGMENT";
  source: "PLUMBOX" | "EXTERNAL";
  status: FlightRefundStatus;
  detectedVia?: "SYNC" | "CANCEL_GUARD" | "PLUMBOX_CANCEL";
  ticketId?: number;
  paxIndex?: number; // TBO Passenger[] position (weights a passenger's share of the fare)
  segment?: string;
  label?: string; // "Passenger 2", "DEL-BLR" — for ops / the booking page
  changeRequestIds?: number[];
  supplierCharge?: number; // TBO's cancellation charge, when it states one
  supplierRefunded?: number; // TBO's refund to us (cost basis)
  creditNoteNo?: string;
  refundDue?: number; // what the customer gets back
  credited?: number;
  payoutMode?: "WALLET" | "MANUAL";
  confirmedBy?: "TBO_STATUS" | "OPS" | "PLUMBOX_SETTLEMENT";
  confirmedByUserId?: string;
  confirmedByName?: string; // who confirmed, as shown on the Ops screen (audit)
  opsNote?: string; // the Ops note given with the confirmation
  detectedAt: Date;
  confirmedAt?: Date;
  note?: string;
}

const SBTFlightRefundSchema = new Schema<ISBTFlightRefund>(
  {
    bookingDocId: { type: Schema.Types.ObjectId, required: true, index: true },
    unitKey: { type: String, required: true },
    kind: { type: String, enum: ["BOOKING", "PASSENGER", "SEGMENT"], required: true },
    source: { type: String, enum: ["PLUMBOX", "EXTERNAL"], required: true },
    status: {
      type: String, enum: ["AWAITING_SUPPLIER", "CREDITED", "MANUAL_DUE", "NO_REFUND", "NEEDS_OPS"],
      required: true, index: true,
    },
    detectedVia: { type: String, enum: ["SYNC", "CANCEL_GUARD", "PLUMBOX_CANCEL"] },
    ticketId: { type: Number },
    paxIndex: { type: Number },
    segment: { type: String },
    label: { type: String },
    changeRequestIds: { type: [Number], default: undefined },
    supplierCharge: { type: Number },
    supplierRefunded: { type: Number },
    creditNoteNo: { type: String },
    refundDue: { type: Number },
    credited: { type: Number },
    payoutMode: { type: String, enum: ["WALLET", "MANUAL"] },
    confirmedBy: { type: String, enum: ["TBO_STATUS", "OPS", "PLUMBOX_SETTLEMENT"] },
    confirmedByUserId: { type: String },
    confirmedByName: { type: String },
    opsNote: { type: String },
    detectedAt: { type: Date, required: true },
    confirmedAt: { type: Date },
    note: { type: String },
  },
  { timestamps: true },
);

// One refund per booking and unit — the idempotency guarantee.
SBTFlightRefundSchema.index({ bookingDocId: 1, unitKey: 1 }, { unique: true });

const SBTFlightRefund = model<ISBTFlightRefund>("SBTFlightRefund", SBTFlightRefundSchema);
export default SBTFlightRefund;
