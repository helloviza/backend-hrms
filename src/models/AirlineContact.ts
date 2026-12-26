// apps/backend/src/models/AirlineContact.ts
//
// Airline support details shown in the booking ticket email's "Contact us"
// block as "{Airline} support" (services/bookingEmails/template.ts). One row
// per IATA code. Plumtrips staff edit them on Admin → SBT → Airline Contacts
// (routes/admin.airlineContacts.ts, requirePlatformAdmin). Rows are never
// deleted, only disabled (active=false).
//
// The six seeded rows carry the code and name ONLY — phone / email / website
// start EMPTY and are filled in by the team. A row with nothing to show
// renders no card.
import mongoose, { Schema, type Document } from "mongoose";

export interface IAirlineContact extends Document {
  code: string;
  name: string;
  phone: string;
  email: string;
  website: string;
  active: boolean;
  updatedBy?: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Seeded codes + names. Contact details are deliberately empty: never invent numbers. */
export const AIRLINE_CONTACT_SEED: ReadonlyArray<{ code: string; name: string }> = [
  { code: "6E", name: "IndiGo" },
  { code: "AI", name: "Air India" },
  { code: "IX", name: "Air India Express" },
  { code: "QP", name: "Akasa Air" },
  { code: "SG", name: "SpiceJet" },
];

/** An IATA airline designator: two letters / digits (6E, AI, 9W). */
export const IATA_CODE_RE = /^[A-Z0-9]{2}$/;

const AirlineContactSchema = new Schema<IAirlineContact>(
  {
    code: { type: String, required: true, trim: true, uppercase: true, unique: true },
    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true, default: "" },
    email: { type: String, trim: true, lowercase: true, default: "" },
    website: { type: String, trim: true, default: "" },
    active: { type: Boolean, default: true },
    updatedBy: { type: String },
  },
  { timestamps: true, collection: "airline_contacts" },
);

const AirlineContact =
  (mongoose.models.AirlineContact as mongoose.Model<IAirlineContact>) ||
  mongoose.model<IAirlineContact>("AirlineContact", AirlineContactSchema);

export default AirlineContact;

/** Adds any missing seed row (code + name only). Existing rows are never touched. */
export async function ensureAirlineContactSeed(): Promise<void> {
  await AirlineContact.bulkWrite(
    AIRLINE_CONTACT_SEED.map((s) => ({
      updateOne: {
        filter: { code: s.code },
        update: { $setOnInsert: { code: s.code, name: s.name, phone: "", email: "", website: "", active: true } },
        upsert: true,
      },
    })),
    { ordered: false },
  );
}

/** The active rows, for the email (a lookup failure → none, never a failed send). */
export async function activeAirlineContacts(): Promise<Array<{ code: string; name: string; phone: string; email: string; website: string }>> {
  try {
    const rows = (await AirlineContact.find({ active: true }).select("code name phone email website").lean()) as any[];
    return rows.map((r) => ({ code: String(r.code || ""), name: String(r.name || ""), phone: String(r.phone || ""), email: String(r.email || ""), website: String(r.website || "") }));
  } catch {
    return [];
  }
}
