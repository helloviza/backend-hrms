// apps/backend/src/models/SBTHotelRefund.ts
//
// One refund record per SBT hotel booking and cancelled unit — the whole
// booking ("ALL") or one room ("r:<RoomIndex>"). The unique index is what makes
// a refund happen at most once per booking / room, whichever path finds the
// cancellation first (Plumbox Cancel, the TBO status sync, the Cancel check).
// Same shape and rules as flights (models/SBTFlightRefund.ts).
//
//   source  PLUMBOX — our own SendChangeRequest (routes/sbt.hotels.ts cancel)
//           EXTERNAL — cancelled outside Plumbox (TBO portal, or with the
//                      hotel), seen in TBO GetBookingDetail
//                      (services/sbtHotelTboSync.ts)
//   status  AWAITING_SUPPLIER — cancelled; nothing credited until TBO's refund
//                               to us is confirmed
//           CREDITED — business wallet credited refundDue (once)
//           MANUAL_DUE — card-paid: ops emailed the amount to pay by hand
//           NO_REFUND — TBO refunded nothing (after its charge)
//           NEEDS_OPS — could not be settled automatically (ops emailed)
import { Schema, model, type Types } from "mongoose";

export type HotelRefundStatus = "AWAITING_SUPPLIER" | "CREDITED" | "MANUAL_DUE" | "NO_REFUND" | "NEEDS_OPS";

export interface ISBTHotelRefund {
  _id: Types.ObjectId;
  bookingDocId: Types.ObjectId;
  unitKey: string;
  kind: "BOOKING" | "ROOM";
  source: "PLUMBOX" | "EXTERNAL";
  status: HotelRefundStatus;
  detectedVia?: "SYNC" | "CANCEL_GUARD" | "PLUMBOX_CANCEL";
  roomIndex?: number; // TBO Rooms[].RoomIndex (1-based)
  label?: string; // "Whole booking", "Room 2" — for ops / the booking page
  changeRequestId?: string; // our SendChangeRequest (Plumbox cancels)
  supplierCharge?: number; // TBO's cancellation charge, when it states one
  supplierRefunded?: number; // TBO's refund to us (cost basis)
  creditNoteNo?: string;
  refundDue?: number; // what the customer gets back
  credited?: number;
  payoutMode?: "WALLET" | "MANUAL";
  confirmedBy?: "TBO_STATUS" | "OPS";
  confirmedByUserId?: string;
  confirmedByName?: string;
  opsNote?: string;
  detectedAt: Date;
  confirmedAt?: Date;
  note?: string;
}

const SBTHotelRefundSchema = new Schema<ISBTHotelRefund>(
  {
    bookingDocId: { type: Schema.Types.ObjectId, required: true, index: true },
    unitKey: { type: String, required: true },
    kind: { type: String, enum: ["BOOKING", "ROOM"], required: true },
    source: { type: String, enum: ["PLUMBOX", "EXTERNAL"], required: true },
    status: {
      type: String, enum: ["AWAITING_SUPPLIER", "CREDITED", "MANUAL_DUE", "NO_REFUND", "NEEDS_OPS"],
      required: true, index: true,
    },
    detectedVia: { type: String, enum: ["SYNC", "CANCEL_GUARD", "PLUMBOX_CANCEL"] },
    roomIndex: { type: Number },
    label: { type: String },
    changeRequestId: { type: String },
    supplierCharge: { type: Number },
    supplierRefunded: { type: Number },
    creditNoteNo: { type: String },
    refundDue: { type: Number },
    credited: { type: Number },
    payoutMode: { type: String, enum: ["WALLET", "MANUAL"] },
    confirmedBy: { type: String, enum: ["TBO_STATUS", "OPS"] },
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
SBTHotelRefundSchema.index({ bookingDocId: 1, unitKey: 1 }, { unique: true });

const SBTHotelRefund = model<ISBTHotelRefund>("SBTHotelRefund", SBTHotelRefundSchema);
export default SBTHotelRefund;
