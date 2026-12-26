// apps/backend/src/services/bookingEmails/settings.ts
//
// A company's ticket / voucher email settings and the global ops BCC
// (docs/audits/booking-emails-plan.md §7.1-A/B).
//   - company settings: models/BookingEmailSettings, one row per Customer._id.
//     No row = the model's defaults, enabled:false, so a company is never
//     emailed automatically until staff switch it on (routes/bookingEmailSettings.ts).
//   - global BCC: CompanySettings.bookingEmailBcc (≤ 3, Company Settings page).
// Tests can swap either store with set…Reader; null puts the real store back.
import mongoose from "mongoose";
import BookingEmailSettingsModel, {
  BOOKING_EMAIL_SETTINGS_DEFAULTS,
  bookingEmailFieldsOf,
  type BookingEmailSettingsFields,
} from "../../models/BookingEmailSettings.js";
import CompanySettings from "../../models/CompanySettings.js";

export type BookingEmailSettings = BookingEmailSettingsFields;

/** The defaults a company without a row reads (from the model). */
export const DEFAULT_BOOKING_EMAIL_SETTINGS: Readonly<BookingEmailSettings> = BOOKING_EMAIL_SETTINGS_DEFAULTS;

export type BookingEmailSettingsReader = (customerId: string) => Promise<Partial<BookingEmailSettings> | null>;
export type GlobalBccReader = () => Promise<string[]>;

const modelSettingsReader: BookingEmailSettingsReader = async (customerId) => {
  if (!mongoose.Types.ObjectId.isValid(customerId)) return null;
  return (await BookingEmailSettingsModel.findOne({ customerId }).lean()) as Partial<BookingEmailSettings> | null;
};
const modelBccReader: GlobalBccReader = async () => {
  const doc = (await CompanySettings.findOne().select("bookingEmailBcc").lean()) as { bookingEmailBcc?: unknown } | null;
  return Array.isArray(doc?.bookingEmailBcc) ? doc!.bookingEmailBcc.map(String) : [];
};

let settingsReader: BookingEmailSettingsReader = modelSettingsReader;
let bccReader: GlobalBccReader = modelBccReader;

/** Tests swap the stores here; null restores the real ones. */
export function setBookingEmailSettingsReader(fn: BookingEmailSettingsReader | null): void {
  settingsReader = fn ?? modelSettingsReader;
}
export function setGlobalBookingEmailBccReader(fn: GlobalBccReader | null): void {
  bccReader = fn ?? modelBccReader;
}

/** The company's settings, every field filled (defaults for anything unset or no row). */
export async function bookingEmailSettingsFor(customerId: string): Promise<BookingEmailSettings> {
  return bookingEmailFieldsOf(customerId ? await settingsReader(String(customerId)) : null);
}

/** The global ops BCC (Company Settings). */
export async function globalBookingEmailBcc(): Promise<string[]> {
  return (await bccReader()) || [];
}
