// apps/backend/src/services/travellerDisplayName.ts
//
// The Traveller name the client portal shows for an SBT booking (Bookings /
// Travel Documents, via GET /api/my-bookings): who actually travels — lead
// passenger, plus "+N" for the others ("Nowshiba Malik +2"). The same rule as
// the concierge mirror's travellerName (ManualBooking.ts formatTravellerName).
//
// DISPLAY ONLY. The SBT TravelBooking mirror deliberately keeps travellerName
// unset: Travel Spend (Active / Top Travellers, admin.unified.billing.ts) and
// policy compliance key SBT rows on userId when travellerName is empty, and
// that counting is out of scope here. So the name is computed at read time
// from the SBT booking, never written to the mirror. The mirror's userId is
// the booker and is never a Traveller name.

const str = (v: unknown) => String(v ?? "").trim();

/** "Lead +N" from names in order, lead first. "" when there is no passenger. */
export function formatTravellerName(names: readonly string[]): string {
  if (!names.length) return "";
  const lead = str(names[0]);
  const extra = names.length - 1;
  return extra > 0 ? `${lead} +${extra}` : lead;
}

/** Puts the flagged lead first (else keeps the order), so the first entry is the lead. */
function leadFirst<T>(list: T[], isLead: (x: T) => boolean): T[] {
  const i = list.findIndex(isLead);
  return i > 0 ? [list[i], ...list.slice(0, i), ...list.slice(i + 1)] : list;
}

/** SBTBooking.passengers[] (firstName lastName; isLead marks the lead, else the first). */
export function sbtFlightTravellerName(passengers: unknown): string {
  if (!Array.isArray(passengers)) return "";
  const ordered = leadFirst(passengers, (p: any) => p?.isLead === true);
  return formatTravellerName(ordered.map((p: any) => [str(p?.firstName), str(p?.lastName)].filter(Boolean).join(" ")));
}

/** SBTHotelBooking.guests[] (FirstName LastName; LeadPassenger marks the lead, else the first). */
export function sbtHotelTravellerName(guests: unknown): string {
  if (!Array.isArray(guests)) return "";
  const ordered = leadFirst(guests, (g: any) => g?.LeadPassenger === true);
  return formatTravellerName(ordered.map((g: any) => [str(g?.FirstName), str(g?.LastName)].filter(Boolean).join(" ")));
}
