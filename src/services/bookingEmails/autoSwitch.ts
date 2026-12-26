// apps/backend/src/services/bookingEmails/autoSwitch.ts
//
// The automatic ticket / voucher email switch (owner decision, P1d — replaces
// the env switch in docs/audits/booking-emails-plan.md §7.3):
//   CompanySettings.bookingEmailsAuto { enabled, since, offAt, changedBy, changedAt }
//   - ON sets since = now when since is empty or older than the last OFF
//     (so bookings made while it was off are never emailed late);
//   - OFF keeps since and records offAt;
//   - BOOKING_EMAILS_KILL=1 is the emergency stop: the sweeper does nothing
//     and the old emails keep going.
// oldEmailRetired is the ONE rule for the two emails the auto email replaces
// (routes/sbt.flights.ts "Your flight has been booked", jobs/deferred-status-check.ts
// hotel "booked"): retired only when the auto email will really go for this
// booking — global on, not killed, the company on for the product, not a TEST /
// demo booking. Otherwise the old email goes exactly as before.
import CompanySettings from "../../models/CompanySettings.js";
import { companyOf } from "./recipients.js";
import { bookingEmailSettingsFor } from "./settings.js";
import { isTestBooking } from "@plumtrips/shared/voucher-templates/testBanner";

type AnyObj = Record<string, any>;

export type BookingEmailsAuto = {
  enabled: boolean;
  since: Date | null;
  offAt: Date | null;
  changedBy: { userId: string; name: string; email: string } | null;
  changedAt: Date | null;
};

export const BOOKING_EMAILS_AUTO_OFF: BookingEmailsAuto = { enabled: false, since: null, offAt: null, changedBy: null, changedAt: null };

/** BOOKING_EMAILS_KILL=1 (or true / yes / on): the emergency stop. */
export function bookingEmailsKilled(): boolean {
  return ["1", "true", "yes", "on"].includes(String(process.env.BOOKING_EMAILS_KILL ?? "").trim().toLowerCase());
}

const dateOr = (v: unknown): Date | null => {
  if (!v) return null;
  const d = new Date(v as any);
  return Number.isNaN(d.getTime()) ? null : d;
};

export function bookingEmailsAutoOf(raw: AnyObj | null | undefined): BookingEmailsAuto {
  const a = raw || {};
  return {
    enabled: a.enabled === true,
    since: dateOr(a.since),
    offAt: dateOr(a.offAt),
    changedBy: a.changedBy || null,
    changedAt: dateOr(a.changedAt),
  };
}

/** The stored switch, read fresh (never the cached company settings). */
export async function readBookingEmailsAuto(): Promise<BookingEmailsAuto> {
  const s = (await CompanySettings.findOne().select("bookingEmailsAuto").lean()) as AnyObj | null;
  return bookingEmailsAutoOf(s?.bookingEmailsAuto);
}

/**
 * The switch after setting it to `enabled` (pure). null = nothing changes.
 * ON: since = now unless since is set and newer than the last OFF.
 */
export function toggledBookingEmailsAuto(
  current: BookingEmailsAuto,
  enabled: boolean,
  by: { userId: string; name: string; email: string },
  now: Date,
): BookingEmailsAuto | null {
  if (current.enabled === enabled) return null;
  if (enabled) {
    const keep = current.since && (!current.offAt || current.since.getTime() > current.offAt.getTime());
    return { ...current, enabled: true, since: keep ? current.since : now, changedBy: by, changedAt: now };
  }
  return { ...current, enabled: false, offAt: now, changedBy: by, changedAt: now };
}

/** Is the sweeper live right now? */
export async function autoSendLive(): Promise<{ live: boolean; why: string; auto: BookingEmailsAuto }> {
  if (bookingEmailsKilled()) return { live: false, why: "KILLED", auto: BOOKING_EMAILS_AUTO_OFF };
  const auto = await readBookingEmailsAuto();
  if (!auto.enabled) return { live: false, why: "OFF", auto };
  if (!auto.since) return { live: false, why: "NO_SINCE", auto };
  return { live: true, why: "", auto };
}

/**
 * The one rule for the old "booked" emails: true = the automatic email covers
 * this booking, so the old email is NOT sent. Any doubt (an error reading the
 * settings) keeps the old email — nobody is left with nothing.
 */
export async function oldEmailRetired(product: "flight" | "hotel", booking: AnyObj): Promise<boolean> {
  try {
    if (!booking || isTestBooking(booking) || booking.isDemo === true) return false;
    const { live } = await autoSendLive();
    if (!live) return false;
    const { customerId } = await companyOf(product === "hotel" ? "SBT_HOTEL" : "SBT_FLIGHT", booking);
    if (!customerId) return false;
    const s = await bookingEmailSettingsFor(customerId);
    return s.enabled === true && s.products?.[product] !== false;
  } catch {
    return false;
  }
}
