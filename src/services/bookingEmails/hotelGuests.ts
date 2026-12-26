// apps/backend/src/services/bookingEmails/hotelGuests.ts
//
// Hotel guests' emails. The lead guest's email is required at book time
// (routes/sbt.hotels.ts validation) and the browser sends it with the save,
// but SBTHotelBooking only stored names until 2026-12. Now:
//   guestsForSave        — the guests a save stores, Email kept (lower-case,
//                          valid or dropped);
//   hotelGuestEmailsOf   — the guests' emails for a booking: its own guests[],
//                          else (older bookings) the checkout row's stored
//                          Book request (SBTPayment.fulfilment).
import mongoose from "mongoose";
import SBTPayment from "../../models/SBTPayment.js";

type AnyObj = Record<string, any>;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A valid email, lower-cased and trimmed, else "". */
export function cleanEmail(v: unknown): string {
  const e = String(v ?? "").trim().toLowerCase();
  return EMAIL_RE.test(e) && e.length <= 254 ? e : "";
}

/** One stored hotel guest (models/SBTHotelBooking.ts guests[]). */
export type StoredHotelGuest = { Title: string; FirstName: string; LastName: string; PaxType: number; LeadPassenger: boolean; Email?: string };

/** The guests a hotel save stores: the schema's fields, Email cleaned (dropped when invalid). */
export function guestsForSave(list: unknown): StoredHotelGuest[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((g) => g && typeof g === "object")
    .map((g: AnyObj) => {
      const email = cleanEmail(g.Email ?? g.email);
      return {
        Title: g.Title,
        FirstName: g.FirstName,
        LastName: g.LastName,
        PaxType: g.PaxType,
        LeadPassenger: g.LeadPassenger,
        ...(email ? { Email: email } : {}),
      };
    });
}

/** Every guest email on a stored hotel Book request, lead guests first. */
export function guestEmailsOfBookRequest(request: AnyObj | null | undefined): string[] {
  const people: AnyObj[] = [];
  for (const room of Array.isArray(request?.HotelRoomsDetails) ? request!.HotelRoomsDetails : []) {
    people.push(...((room?.HotelPassenger || room?.Guests || []) as AnyObj[]));
  }
  if (Array.isArray(request?.Guests)) people.push(...request!.Guests);
  const lead = people.filter((p) => p?.LeadPassenger === true);
  const rest = people.filter((p) => p?.LeadPassenger !== true);
  return [...new Set([...lead, ...rest].map((p) => cleanEmail(p?.Email)).filter(Boolean))];
}

/**
 * The guests' emails of a hotel booking (lead first, each once): stored on
 * the booking, else read from the checkout row's Book request.
 */
export async function hotelGuestEmailsOf(booking: AnyObj): Promise<string[]> {
  const guests: AnyObj[] = Array.isArray(booking?.guests) ? booking.guests : [];
  const own = [...guests.filter((g) => g?.LeadPassenger === true), ...guests.filter((g) => g?.LeadPassenger !== true)]
    .map((g) => cleanEmail(g?.Email))
    .filter(Boolean);
  if (own.length) return [...new Set(own)];
  const id = String(booking?._id ?? "");
  if (!mongoose.Types.ObjectId.isValid(id)) return [];
  const row = (await SBTPayment.findOne({ bookingDocIds: id }).select("fulfilment").lean()) as AnyObj | null;
  return guestEmailsOfBookRequest(row?.fulfilment?.request);
}
