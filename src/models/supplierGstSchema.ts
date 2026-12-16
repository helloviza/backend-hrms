// apps/backend/src/models/supplierGstSchema.ts
//
// The company GST details sent to the supplier (TBO / Bonton) with a booking —
// who the airline / hotel issues ITS tax invoice to. A snapshot taken when the
// booking is made: SBTBooking / SBTHotelBooking.supplierGst →
// ManualBooking.supplierGst. Not the Plumtrips invoice's bill-to (billTo).
import { Schema } from "mongoose";

export interface SupplierGstSnapshot {
  gstin: string;
  companyName?: string;
  address?: string;
  phone?: string;
  email?: string;
}

export const SupplierGstSchema = new Schema<SupplierGstSnapshot>(
  {
    gstin: { type: String, required: true },
    companyName: { type: String },
    address: { type: String },
    phone: { type: String },
    email: { type: String },
  },
  { _id: false },
);
