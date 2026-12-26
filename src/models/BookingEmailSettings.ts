// apps/backend/src/models/BookingEmailSettings.ts
//
// A company's ticket / voucher email settings (docs/audits/booking-emails-plan.md
// §7.1-A). One row per company, keyed by Customer._id. A separate collection,
// not fields on Customer: PATCH /customers/:id has strict-mode persistence
// traps, and a row of its own carries its own change history.
//
// NO ROW = the defaults below, with enabled=false: no company is emailed
// automatically until staff switch it on.
//
// Written only by routes/bookingEmailSettings.ts (Plumtrips staff); read by
// services/bookingEmails/settings.ts and the Workspace Leader's read-only card.
import mongoose, { Schema, type Document, type Types } from "mongoose";
import { cleanEmailList } from "../utils/emailList.js";

export const MAX_BOOKING_EMAIL_CC = 10;

/** The settings every company has until staff save a row. */
export const BOOKING_EMAIL_SETTINGS_DEFAULTS = Object.freeze({
  enabled: false,
  sendToTraveller: true,
  sendToBooker: true,
  ccEmails: [] as string[],
  ccTravellerManager: false,
  products: Object.freeze({ flight: true, hotel: true }),
});

/** The editable fields (what a history row's before / after holds). */
export type BookingEmailSettingsFields = {
  enabled: boolean;
  sendToTraveller: boolean;
  sendToBooker: boolean;
  ccEmails: string[];
  ccTravellerManager: boolean;
  products: { flight: boolean; hotel: boolean };
};

export type BookingEmailSettingsActor = { userId: Types.ObjectId | null; name: string; email: string };

export interface IBookingEmailSettings extends Document, BookingEmailSettingsFields {
  customerId: Types.ObjectId;
  workspaceId: Types.ObjectId | null;
  updatedBy: BookingEmailSettingsActor | null;
  updatedAt: Date;
  createdAt: Date;
  history: Array<{ at: Date; by: BookingEmailSettingsActor; before: BookingEmailSettingsFields; after: BookingEmailSettingsFields }>;
}

const ActorSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, default: null },
    name: { type: String, default: "" },
    email: { type: String, default: "" },
  },
  { _id: false },
);

const FieldsSnapshotSchema = new Schema(
  {
    enabled: Boolean,
    sendToTraveller: Boolean,
    sendToBooker: Boolean,
    ccEmails: [String],
    ccTravellerManager: Boolean,
    products: { flight: Boolean, hotel: Boolean },
  },
  { _id: false },
);

const D = BOOKING_EMAIL_SETTINGS_DEFAULTS;

const BookingEmailSettingsSchema = new Schema<IBookingEmailSettings>(
  {
    customerId: { type: Schema.Types.ObjectId, required: true, unique: true },
    workspaceId: { type: Schema.Types.ObjectId, default: null },
    enabled: { type: Boolean, default: D.enabled },
    sendToTraveller: { type: Boolean, default: D.sendToTraveller },
    sendToBooker: { type: Boolean, default: D.sendToBooker },
    ccEmails: {
      type: [String],
      default: () => [],
      // Lower-cased, trimmed, de-duplicated on every write path that casts.
      set: (v: unknown) => {
        const r = cleanEmailList(v, Number.MAX_SAFE_INTEGER);
        return r.ok ? r.emails : v;
      },
      validate: {
        validator: (v: unknown) => cleanEmailList(v, MAX_BOOKING_EMAIL_CC).ok,
        message: (p: { value: unknown }) => {
          const r = cleanEmailList(p.value, MAX_BOOKING_EMAIL_CC, "CC emails");
          return r.ok ? "Invalid CC emails" : r.error;
        },
      },
    },
    ccTravellerManager: { type: Boolean, default: D.ccTravellerManager },
    products: {
      flight: { type: Boolean, default: D.products.flight },
      hotel: { type: Boolean, default: D.products.hotel },
    },
    updatedBy: { type: ActorSchema, default: null },
    history: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            by: { type: ActorSchema, required: true },
            before: { type: FieldsSnapshotSchema, required: true },
            after: { type: FieldsSnapshotSchema, required: true },
          },
          { _id: false },
        ),
      ],
      default: () => [],
    },
  },
  { timestamps: true, collection: "bookingemailsettings" },
);

/** The editable fields of a row (or the defaults when there is none). */
export function bookingEmailFieldsOf(row: any | null | undefined): BookingEmailSettingsFields {
  const r = row || {};
  const b = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  return {
    enabled: b(r.enabled, D.enabled),
    sendToTraveller: b(r.sendToTraveller, D.sendToTraveller),
    sendToBooker: b(r.sendToBooker, D.sendToBooker),
    ccEmails: Array.isArray(r.ccEmails) ? r.ccEmails.map(String) : [],
    ccTravellerManager: b(r.ccTravellerManager, D.ccTravellerManager),
    products: {
      flight: b(r.products?.flight, D.products.flight),
      hotel: b(r.products?.hotel, D.products.hotel),
    },
  };
}

const BookingEmailSettings =
  (mongoose.models.BookingEmailSettings as mongoose.Model<IBookingEmailSettings>) ||
  mongoose.model<IBookingEmailSettings>("BookingEmailSettings", BookingEmailSettingsSchema);

export default BookingEmailSettings;
