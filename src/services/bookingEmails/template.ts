// apps/backend/src/services/bookingEmails/template.ts
//
// The booking ticket / voucher email (docs/audits/booking-emails-plan.md
// §7.2) — the owner-approved design (2026-12-26). One layout for flights,
// hotels and other Manual Bookings, on the shared email shell
// (services/emailLayout.ts renderEmailShell: a fluid card up to 800px — a
// fixed 800px table in Outlook desktop — nested tables, inline
// styles, no web fonts; every fact is live text, so it reads with images off).
// Sections, in order:
//
//   1. white header: PlumTrips logo (the orange plane mark is in it) left;
//      right "Your Corporate Travel Partner" ("Travel" orange) and
//      "Travel | Stay | Visa | Group Booking"
//   2. hero: the photo for the kind (config URL) as an <img> in a solid navy
//      cell (what Outlook shows when it blocks images), a left-to-right navy
//      fade where the client supports CSS masks, then on the navy band the
//      orange pill ("Flight Confirmation" / "Hotel Confirmation"), the serif
//      headline and one subline
//   3. the white details card, overlapping the navy band by 44px (a CSS
//      gradient behind the card; clients without it show the card just
//      below the band):
//        flight — per leg: airline logo, flight no., aircraft · cabin,
//                 "Ticketed" pill; DEP — dotted line, plane, duration · stops
//                 — ARR; Booking ID / Airline PNR / Seat / Meal
//        hotel  — photo (when stored), name (serif), stars, address;
//                 Check-in / Check-out / Duration / Guests; Room details;
//                 Booking ID / Hotel Confirmation No. / Status
//   4. Traveller details (initials avatar, name, pax type · cabin)
//   5. "Your Travel Documents": ONLY the attached ticket / voucher PDF(s)
//   6. buttons: "View Booking →" + outline "Web Check-in" / "Get Directions"
//   7. flight info strip (check-in bag, cabin bag, web check-in, reach the
//      airport) / hotel "Included in your stay" (meal plan, Wi-Fi when known,
//      free cancellation deadline in IST)
//   8. "Offers for you" (P2, /admin/sbt/offers): two → side by side, one →
//      one full-width card (image left, text right), none → nothing at all
//   9. flights within India only (every airport in India): "Skip the queues
//      with DigiYatra"
//  10. flights: "Packing rules" — not allowed on the aircraft / hand baggage
//      only, hosted PNG icons (frontend public/email-assets/booking/)
//  11. flights / hotels: "Important information" — For a smooth journey /
//      stay (our own wording)
//  12. "Contact us": the PlumTrips travel desk (CompanySettings phone, email,
//      WhatsApp) + "{Airline} support" (AirlineContact, only when filled in)
//      or the hotel's own phone / email (when the booking has them)
//  13. footer note ("This is an automated email …"), "Sent to … · CC: …"
//
// Empty facts are left out (never "—"); cabins print only as Economy /
// Premium Economy / Business / First; a round trip shows one card per
// direction (an SBT split return keeps its return inside the same booking).
//
// NO price and NO payment section, ever: the view types carry no amount
// field; the flight raw reply is read only for baggage, seats, meals (the
// description, never the price), aircraft, duration and stops. Every value is
// escaped. A plain-text alternative is returned with the HTML.
import { escapeHtml } from "../../routes/approvals.email.js";
import { EMAIL_FONT, renderEmailShell } from "../emailLayout.js";
import { asset } from "../approvalEmails/layout.js";
import { webCheckInUrl } from "@plumtrips/shared/voucher-templates/ticketRedesign";
import { hotelMapsUrl } from "@plumtrips/shared/voucher-templates/sbtHotelVoucherParams";
import { parseHotelPolicies } from "@plumtrips/shared/voucher-templates/hotelVoucherGenerator";
import { isTestBooking } from "@plumtrips/shared/voucher-templates/testBanner";
import { orderLegs } from "../sbtTicket.js";
import { realCabin } from "../ticketFallback.js";
import { returnJourneyStart, deriveTripType } from "../flightLegs.js";
import { travelCountryOf } from "../../data/destinationLookup.js";

type AnyObj = Record<string, any>;
const e = escapeHtml;
const FONT = EMAIL_FONT;
const SERIF = "Georgia,'Times New Roman',Times,serif";
const str = (v: unknown) => (v == null ? "" : String(v).trim());

/** The approved palette. */
export const BOOKING_EMAIL_COLORS = {
  navy: "#123A6B",
  text: "#13294B",
  accent: "#C9573A",
  peach: "#FBEFE8",
  docs: "#FBEDE6",
  muted: "#5B6B82",
  line: "#E3E8EF",
  soft: "#F5F7FA",
  green: "#1E7B3A",
  greenTint: "#E7F5EC",
  greenLine: "#CBE8D4",
  red: "#B91C1C",
  white: "#FFFFFF",
} as const;
const K = BOOKING_EMAIL_COLORS;

/** The brand tagline, in the header and the footer. */
export const TAGLINE = "Travel | Stay | Visa | Group Booking";

/* ───────────────────────── view models (no amounts) ───────────────────────── */

/** An airport: code, city, and when known the terminal and ISO country ("IN"). */
export type Endpoint = { code: string; city: string; terminal?: string; country?: string };

export type TravellerView = { name: string; paxType: string; seat: string | null; meal: string | null };

export type FlightLegView = {
  pnr: string;
  bookingId: string;
  status: string;
  airline: string;
  airlineCode: string;
  flightNo: string;
  aircraft: string;
  cabin: string;
  origin: Endpoint;
  destination: Endpoint;
  date: string;
  departTime: string;
  arriveTime: string;
  /** The arrival date when it is not the departure date ("Mon, 25 Jan 2027"), else "". */
  arriveDate?: string;
  /** "2h 10m", or "" when unstated. */
  duration: string;
  /** "Non-stop" / "1 stop" / "", when unstated. */
  stops: string;
  baggageCheckIn: string;
  baggageCabin: string;
  travellers: TravellerView[];
  webCheckInUrl: string | null;
};

export type HotelGuestView = { name: string; paxType: string; lead: boolean };

export type HotelView = {
  name: string;
  address: string;
  mapUrl: string;
  /** https photo of the hotel / room when the booking stores one, else "". */
  photoUrl: string;
  /** 1–5, 0 when unknown. */
  stars: number;
  checkIn: string;
  checkInTime: string;
  checkOut: string;
  checkOutTime: string;
  nights: number;
  confirmationNo: string;
  bookingId: string;
  status: string;
  room: string;
  roomCount: number;
  inclusions: string[];
  mealPlan: string;
  wifi: boolean;
  guests: HotelGuestView[];
  refundable: boolean | null;
  /** "31 Jan 2027, 18:00 IST", or "" when unstated. */
  freeCancelUntil: string;
  /** The hotel's own phone / email when the booking stores them, else "". */
  phone?: string;
  email?: string;
};

/** One offer card (P2): the offer's id (logged), its slot (1 | 2, UTM), text, https image and link. */
export type PromoSlot = { id?: string; slot?: number; headline: string; text?: string; imageUrl?: string; linkUrl?: string; linkLabel?: string };

type Common = {
  bookingRef: string;
  greetingName: string;
  isTest: boolean;
  links: { view: string; download: string };
};

export type FlightEmailView = Common & { kind: "flight"; legs: FlightLegView[] };
export type HotelEmailView = Common & { kind: "hotel"; hotel: HotelView };
/** A Manual Booking that is neither a flight nor a hotel (visa, transfer, …): title + facts. */
export type ServiceEmailView = Common & { kind: "service"; title: string; details: Array<[string, string]>; travellers: string[] };
export type BookingEmailView = FlightEmailView | HotelEmailView | ServiceEmailView;

export type Concierge = { phone?: string; email: string; whatsapp?: string };

/** A company's Relationship Manager; empty fields are hidden. */
export type RelationshipManagerView = { name: string; email?: string; phone?: string };

/** An airline's support details (AirlineContact, admin-edited). Empty fields are hidden. */
export type AirlineContactView = { code: string; name: string; phone?: string; email?: string; website?: string; active?: boolean };

export type RenderContext = {
  sentTo: string[];
  cc: string[];
  /** The concierge footer (CompanySettings support phone / email / WhatsApp). */
  concierge: Concierge;
  /** The attached file names — the ticket / voucher only. */
  documents: string[];
  /** The hero photo (https); absent → the navy band alone. */
  heroUrl?: string;
  /** Up to two; empty or absent → the section renders nothing. */
  promos?: Array<PromoSlot | null | undefined>;
  /** Airline support cards (flights): matched by the legs' airline code, else name. */
  airlineContacts?: AirlineContactView[];
  /** The company's Relationship Manager (Customer.accountTeam.accountManager); absent → no RM line. */
  relationshipManager?: RelationshipManagerView | null;
  /** The official DigiYatra logo URL; absent → digiYatraLogoUrl(); "" → the text heading. */
  digiyatraLogoUrl?: string;
  now?: Date;
};

/** The hero photo for a kind: BOOKING_EMAIL_HERO_<KIND>_URL, else the deployed default (flights only). */
export function bookingEmailHeroUrl(kind: BookingEmailView["kind"]): string {
  const env = kind === "flight" ? process.env.BOOKING_EMAIL_HERO_FLIGHT_URL : kind === "hotel" ? process.env.BOOKING_EMAIL_HERO_HOTEL_URL : process.env.BOOKING_EMAIL_HERO_SERVICE_URL;
  const url = str(env) || (kind === "flight" ? asset("Airport_Hero.jpg") : "");
  return /^https:\/\//i.test(url) ? url : "";
}

/* ───────────────────────── dates ───────────────────────── */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "2027-01-02T07:05:00" (wall clock, no zone) → { date: "Sat, 2 Jan 2027", time: "07:05" }; unparsable → as given. */
export function wallClock(v: unknown): { date: string; time: string } {
  const s = str(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return { date: s, time: "" };
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return { date: `${DAYS[dow]}, ${d} ${MONTHS[mo - 1]} ${y}`, time: m[4] ? `${m[4]}:${m[5]}` : "" };
}

const dayIndex = (v: unknown) => {
  const s = v instanceof Date ? v.toISOString() : str(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000 : NaN;
};

/** A moment shown in IST: "1 Jan 2027, 18:00 IST". */
export function istMoment(v: unknown): string {
  const d = v instanceof Date ? v : new Date(String(v ?? ""));
  if (!v || Number.isNaN(d.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d);
  const p = (t: string) => parts.find((x) => x.type === t)?.value || "";
  return `${p("day")} ${p("month")} ${p("year")}, ${p("hour")}:${p("minute")} IST`;
}

/* ───────────────────────── names + cabins ───────────────────────── */

const TITLE_RE = /^(mr|mrs|ms|miss|mstr|master|mx|dr|prof|shri|smt|kumari)\.?(\s+|$)/i;

/** A name without the leading title(s): "Mr. SUJIT Kumar" → "SUJIT Kumar"; a title alone → "". */
export function stripTitle(name: unknown): string {
  let s = str(name).replace(/\s+/g, " ");
  for (let i = 0; i < 3 && TITLE_RE.test(s); i++) s = s.replace(TITLE_RE, "").trim();
  return s;
}

/**
 * Proper case for a word typed in ALL CAPS or all lowercase: "SUJIT" / "sujit"
 * → "Sujit", "SINGH-RAO" → "Singh-Rao", "D'SOUZA" → "D'Souza". Mixed case
 * ("McDonald", "DeSouza") is kept as given.
 */
export function tidyCase(w: string): string {
  const letters = w.replace(/[^\p{L}]/gu, "");
  if (!letters) return w;
  const allUpper = letters === letters.toUpperCase() && letters !== letters.toLowerCase();
  const allLower = letters === letters.toLowerCase() && letters !== letters.toUpperCase();
  if (!allUpper && !allLower) return w;
  return w.toLowerCase().replace(/(^|[-'’])(\p{L})/gu, (_m, sep: string, ch: string) => sep + ch.toUpperCase());
}

/**
 * The greeting name: the first name ("Hi Sujit,"), else the full name, never
 * a title alone; "" → the template says "Hi there,".
 */
export function greetingNameOf(first: unknown, full?: unknown): string {
  const f = stripTitle(first).split(" ")[0] || "";
  if (f) return tidyCase(f);
  const whole = stripTitle(full);
  return whole ? whole.split(" ").map(tidyCase).join(" ") : "";
}

/**
 * The greeting for everyone on the booking, lead / first traveller first,
 * de-duplicated, people without a usable name skipped:
 *   1 → "Sujit"   2 → "Sujit and Asha"   3+ → "Sujit, Asha and team"
 *   none → "" (the template says "Hi there,").
 * Plain text — the template escapes it.
 */
export function greetingOf(people: Array<{ first?: unknown; full?: unknown }>): string {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const p of people) {
    const n = greetingNameOf(p.first, p.full);
    const key = n.toLowerCase();
    if (!n || seen.has(key)) continue;
    seen.add(key);
    names.push(n);
  }
  if (names.length <= 1) return names[0] || "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and team`;
}

/** A traveller's display name: title kept when there is a real name, else the fallback. */
export function displayNameOf(parts: unknown[], fallback: string): string {
  const joined = parts.map(str).filter(Boolean).join(" ");
  return stripTitle(joined) ? joined : fallback;
}

const TBO_CABINS: Record<string, string> = { "2": "Economy", "3": "Premium Economy", "4": "Business", "5": "Business", "6": "First" };

/**
 * A printable cabin: Economy / Premium Economy / Business / First, from the
 * TBO code (2–6) or a word in the text; anything else (a fare code such as
 * "VR", "All") → "" and the cabin is hidden.
 */
export function cabinName(v: unknown): string {
  const s = str(v);
  if (!s) return "";
  if (/^\d$/.test(s)) return TBO_CABINS[s] || "";
  return realCabin(s) || "";
}

/* ───────────────────────── flight builders ───────────────────────── */

function itineraryOf(raw: unknown): AnyObj | null {
  const r = raw as AnyObj | null | undefined;
  const fi = r?.Response?.Response?.FlightItinerary ?? r?.Response?.FlightItinerary ?? r?.FlightItinerary;
  return fi && typeof fi === "object" ? fi : null;
}

const isObj = (x: unknown): x is AnyObj => !!x && typeof x === "object" && !Array.isArray(x);

/**
 * A reply's segments split by direction: one list per direction (TBO nests
 * them per direction, or flags the return with TripIndicator 2 in a flat list).
 */
function segmentGroups(raw: unknown): AnyObj[][] {
  const s = itineraryOf(raw)?.Segments;
  if (!Array.isArray(s) || !s.length) return [];
  if (Array.isArray(s[0])) return s.map((g: unknown) => (Array.isArray(g) ? g.filter(isObj) : [])).filter((g: AnyObj[]) => g.length);
  const flat = s.filter(isObj);
  const out = flat.filter((x) => Number(x.TripIndicator) !== 2);
  const back = flat.filter((x) => Number(x.TripIndicator) === 2);
  return [out, back].filter((g) => g.length);
}

/** The outbound (first) direction's segments. */
function segmentsOf(raw: unknown): AnyObj[] {
  return segmentGroups(raw)[0] ?? [];
}

/** Baggage as TBO stated it on the first segment. */
export function baggageOf(raw: unknown): { checkIn: string; cabin: string } {
  const first = segmentsOf(raw)[0];
  return { checkIn: str(first?.Baggage), cabin: str(first?.CabinBaggage) };
}

const minutesText = (m: number) => (m > 0 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`.replace(/^0h /, "") : "");

function durationOfSegs(segs: AnyObj[]): string {
  if (!segs.length) return "";
  const acc = Number(segs[segs.length - 1]?.AccumulatedDuration);
  if (acc > 0) return minutesText(acc);
  const sum = segs.reduce((t, s, i) => t + (Number(s?.Duration) || 0) + (i ? Number(s?.GroundTime) || 0 : 0), 0);
  return minutesText(sum);
}

const stopsText = (n: number) => (!n ? "" : n === 1 ? "Non-stop" : `${n - 1} stop${n > 2 ? "s" : ""}`);

/** Journey time: the last segment's accumulated duration, else the segments' sum (+ ground time). */
export function durationOf(raw: unknown): string {
  return durationOfSegs(segmentsOf(raw));
}

export function stopsOf(raw: unknown): string {
  return stopsText(segmentsOf(raw).length);
}

function paxOfRaw(raw: unknown, p: AnyObj): AnyObj | undefined {
  const people: AnyObj[] = itineraryOf(raw)?.Passenger ?? [];
  const key = (x: AnyObj) => `${str(x?.FirstName ?? x?.firstName)} ${str(x?.LastName ?? x?.lastName)}`.toLowerCase();
  return people.find((x) => key(x) === key(p));
}

/** A seat / meal row belongs to this direction when it names no airports, or names one of the direction's. */
function inDirection(row: AnyObj, airports: Set<string> | null): boolean {
  if (!airports) return true;
  const o = str(row?.Origin).toUpperCase();
  const d = str(row?.Destination).toUpperCase();
  if (!o && !d) return true;
  return airports.has(o) || airports.has(d);
}

/** A passenger's seat from the saved reply (SeatDynamic / Seat), matched by name, else null. */
export function seatOf(raw: unknown, p: AnyObj, airports: Set<string> | null = null): string | null {
  const match = paxOfRaw(raw, p);
  const dyn = Array.isArray(match?.SeatDynamic)
    ? match!.SeatDynamic.filter((s: AnyObj) => inDirection(s, airports)).map((s: AnyObj) => str(s?.Code)).filter(Boolean)
    : [];
  const seat = dyn.length ? dyn.join(", ") : str(match?.Seat?.Code);
  return seat || null;
}

/** A passenger's meal — its description only (a meal row also carries a price; never read). */
export function mealOf(raw: unknown, p: AnyObj, airports: Set<string> | null = null): string | null {
  const match = paxOfRaw(raw, p);
  const rows: AnyObj[] = Array.isArray(match?.MealDynamic) ? match!.MealDynamic : match?.Meal ? [match.Meal] : [];
  const names = rows
    .filter((m) => inDirection(m, airports))
    .map((m) => str(m?.AirlineDescription) || str(m?.Description))
    .filter((d) => d && !/^no\s?meal$/i.test(d) && !/\d/.test(d));
  return names.length ? [...new Set(names)].join(", ") : null;
}

const PAX_TYPES: Record<string, string> = { "1": "Adult", "2": "Child", "3": "Infant", adult: "Adult", child: "Child", infant: "Infant" };
const paxTypeOf = (v: unknown) => PAX_TYPES[str(v).toLowerCase()] || "Adult";
const personName = (p: AnyObj) => displayNameOf([p?.title, p?.firstName, p?.lastName], "Traveller");

const terminalText = (t: unknown) => {
  const s = str(t);
  if (!s) return "";
  return /^t(erminal)?\s*\d/i.test(s) || /terminal/i.test(s) ? s.replace(/^t\s*(\d)/i, "Terminal $1") : `Terminal ${s}`;
};

function endpointOf(airport: AnyObj | undefined, fallback?: AnyObj): Endpoint {
  const code = str(airport?.AirportCode ?? fallback?.code).toUpperCase();
  const city = str(airport?.CityName ?? fallback?.city);
  const country = str(airport?.CountryCode).toUpperCase() || travelCountryOf(code) || travelCountryOf(city) || "";
  const terminal = terminalText(airport?.Terminal);
  return { code, city, ...(terminal ? { terminal } : {}), ...(country ? { country } : {}) };
}

type Direction = { segs: AnyObj[]; raw: unknown; pnr: string; bookingId: string; inbound: boolean };

/**
 * One booking's directions: the outbound, plus the return when the booking
 * carries it — a special return (both directions in one reply) or a split
 * LCC return (the inbound's own Ticket reply kept as raw.returnTicketResult,
 * with returnPnr / returnBookingId).
 */
function directionsOf(l: AnyObj): Direction[] {
  const groups = segmentGroups(l.raw);
  const dirs: Direction[] = groups.map((segs, i) => ({ segs, raw: l.raw, pnr: str(l.pnr), bookingId: str(l.bookingId), inbound: i > 0 }));
  const ret = l.raw?.returnTicketResult;
  const retGroups = segmentGroups(ret);
  if (retGroups.length) {
    const fi = itineraryOf(ret) || {};
    for (const segs of retGroups) {
      dirs.push({ segs, raw: ret, pnr: str(l.returnPnr) || str(fi.PNR), bookingId: str(l.returnBookingId) || str(fi.BookingId), inbound: true });
    }
  }
  return dirs.length ? dirs : [{ segs: [], raw: l.raw, pnr: str(l.pnr), bookingId: str(l.bookingId), inbound: false }];
}

function flightNoOf(code: string, number: unknown): string {
  const n = str(number).replace(new RegExp(`^${code}\\s*`, "i"), "");
  return [code, n].filter(Boolean).join(" ");
}

/** One direction of an SBT booking → a card. Times are TBO's wall clock at each airport. */
function sbtLegView(l: AnyObj, d: Direction, single: boolean): FlightLegView {
  const first = d.segs[0];
  const last = d.segs[d.segs.length - 1];
  // A booking with one direction keeps its own saved fields (as before); a split trip reads each direction's segments.
  const useDoc = single || !first;
  const code = str(useDoc ? l.airlineCode || first?.Airline?.AirlineCode : first?.Airline?.AirlineCode || l.airlineCode).toUpperCase();
  const flightNo = flightNoOf(code, useDoc ? l.flightNumber || first?.Airline?.FlightNumber : first?.Airline?.FlightNumber);
  const dep = wallClock(useDoc ? l.departureTime || first?.Origin?.DepTime : first?.Origin?.DepTime);
  const arr = wallClock(useDoc ? l.arrivalTime || last?.Destination?.ArrTime : last?.Destination?.ArrTime);
  const origin = endpointOf(first?.Origin?.Airport, useDoc ? l.origin : undefined);
  const destination = endpointOf(last?.Destination?.Airport, useDoc ? l.destination : undefined);
  if (useDoc) {
    origin.code = str(l.origin?.code).toUpperCase() || origin.code;
    origin.city = str(l.origin?.city) || origin.city;
    destination.code = str(l.destination?.code).toUpperCase() || destination.code;
    destination.city = str(l.destination?.city) || destination.city;
  }
  const airports = d.segs.length ? new Set(d.segs.flatMap((s) => [str(s?.Origin?.Airport?.AirportCode), str(s?.Destination?.Airport?.AirportCode)]).map((x) => x.toUpperCase()).filter(Boolean)) : null;
  const airline = str(useDoc ? l.airlineName || first?.Airline?.AirlineName : first?.Airline?.AirlineName || l.airlineName);
  return {
    pnr: d.pnr,
    bookingId: d.bookingId,
    status: str(l.status) || "CONFIRMED",
    airline,
    airlineCode: code,
    flightNo,
    aircraft: str(first?.Craft),
    cabin: cabinName(first?.CabinClass) || cabinName(l.cabin) || cabinName(l.cabinClass),
    origin,
    destination,
    date: dep.date,
    departTime: dep.time,
    arriveTime: arr.time,
    arriveDate: arr.date && arr.date !== dep.date ? arr.date : "",
    duration: durationOfSegs(d.segs),
    stops: stopsText(d.segs.length),
    baggageCheckIn: str(first?.Baggage),
    baggageCabin: str(first?.CabinBaggage),
    travellers: (Array.isArray(l.passengers) ? l.passengers : []).map((p: AnyObj) => ({
      name: personName(p),
      paxType: paxTypeOf(p.paxType),
      seat: seatOf(d.raw, p, single ? null : airports),
      meal: mealOf(d.raw, p, single ? null : airports),
    })),
    webCheckInUrl: webCheckInUrl(airline, flightNo || str(l.flightNumber), d.pnr),
  };
}

/** Every leg of a flight trip → the email view: one card per direction of every booking. */
export function flightEmailViewOf(legs: AnyObj[], opts: { frontendOrigin: string }): FlightEmailView {
  const ordered = orderLegs(legs);
  const first = ordered[0] || {};
  const pax: AnyObj[] = Array.isArray(first.passengers) ? first.passengers : [];
  const lead = pax.find((p) => p?.isLead) ?? pax[0];
  return {
    kind: "flight",
    bookingRef: str(first.bookingId) || str(first.pnr),
    greetingName: greetingOf([lead, ...pax.filter((p) => p !== lead)].filter(Boolean).map((p) => ({ first: p.firstName, full: [p.firstName, p.lastName].map(str).join(" ") }))),
    isTest: ordered.some((l) => isTestBooking(l)),
    links: { view: `${opts.frontendOrigin}/sbt/flights/bookings`, download: `${opts.frontendOrigin}/sbt/flights/bookings` },
    legs: ordered.flatMap((l) => {
      const dirs = directionsOf(l);
      return dirs.map((d) => sbtLegView(l, d, dirs.length === 1));
    }),
  };
}

/* ───────────────────────── hotel builders ───────────────────────── */

const httpsOnly = (v: unknown) => (/^https:\/\//i.test(str(v)) ? str(v) : "");

/** A hotel booking (customer view or document) → the email view. */
export function hotelEmailViewOf(b: AnyObj, opts: { frontendOrigin: string }): HotelEmailView {
  const guests: AnyObj[] = Array.isArray(b.guests) ? b.guests : [];
  const ordered = [...guests.filter((g) => g?.LeadPassenger), ...guests.filter((g) => !g?.LeadPassenger)];
  const seen = new Set<string>();
  const guestViews: HotelGuestView[] = [];
  for (const g of ordered) {
    if (!stripTitle([g?.FirstName, g?.LastName].map(str).join(" "))) continue;
    const name = displayNameOf([g?.Title, g?.FirstName, g?.LastName], "Guest");
    if (seen.has(name)) continue;
    seen.add(name);
    guestViews.push({ name, paxType: paxTypeOf(g?.PaxType), lead: !!g?.LeadPassenger });
  }
  const policies = (parseHotelPolicies(b.bookingDetailRaw) || {}) as AnyObj;
  const inclRaw = b.inclusions || b.roomInclusion || "";
  const inclusions: string[] = typeof inclRaw === "string"
    ? inclRaw.split(",").map((s: string) => s.trim()).filter(Boolean)
    : Array.isArray(inclRaw) ? inclRaw.map(str).filter(Boolean) : [];
  const mealIncl = inclusions.find((i) => /breakfast|meal|board|lunch|dinner/i.test(i));
  const refundable = typeof b.isRefundable === "boolean" ? b.isRefundable : null;
  const nights = Math.max(0, Math.round(dayIndex(b.checkOut) - dayIndex(b.checkIn))) || 0;
  const stars = Math.round(Number(b.starRating ?? b.hotelRating ?? b.rating) || 0);
  return {
    kind: "hotel",
    bookingRef: str(b.bookingId) || str(b.confirmationNo),
    greetingName: greetingOf(ordered.map((g) => ({ first: g?.FirstName, full: [g?.FirstName, g?.LastName].map(str).join(" ") }))),
    isTest: isTestBooking(b),
    links: { view: `${opts.frontendOrigin}/sbt/hotels/bookings`, download: `${opts.frontendOrigin}/sbt/hotels/voucher/${encodeURIComponent(String(b._id ?? ""))}` },
    hotel: {
      name: str(b.hotelName) || "Hotel",
      address: [str(b.hotelAddress), str(b.cityName)].filter(Boolean).join(", "),
      mapUrl: hotelMapsUrl(b),
      photoUrl: httpsOnly(b.hotelImage) || httpsOnly(b.imageUrl) || httpsOnly(Array.isArray(b.images) ? b.images[0] : ""),
      stars: stars >= 1 && stars <= 5 ? stars : 0,
      checkIn: wallClock(b.checkIn).date,
      checkInTime: str(policies.checkInTime),
      checkOut: wallClock(b.checkOut).date,
      checkOutTime: str(policies.checkOutTime),
      nights,
      confirmationNo: str(b.confirmationNo),
      bookingId: str(b.bookingId),
      status: b.isHeld ? "On hold" : "Confirmed",
      room: str(b.roomName) || str(b.roomType),
      roomCount: Math.max(1, Number(b.noOfRooms ?? b.roomCount) || 1),
      inclusions,
      mealPlan: str(b.mealType) || mealIncl || "",
      wifi: inclusions.some((i) => /wi-?fi|internet/i.test(i)),
      guests: guestViews,
      refundable,
      freeCancelUntil: refundable !== false && b.lastCancellationDate ? istMoment(b.lastCancellationDate) : "",
      ...hotelContactOf(b),
    },
  };
}

const PHONE_KEYS = /^(hotel)?(phone|phonenumber|phoneno|contactno|contactnumber|telephone)$/i;
const EMAIL_KEYS = /^(hotel)?(email|emailid|emailaddress)$/i;

/** A value under one of `keys`, searched a few levels into the supplier's booking detail. */
function deepFind(o: unknown, keys: RegExp, depth = 0): string {
  if (!o || typeof o !== "object" || depth > 4) return "";
  for (const [k, v] of Object.entries(o as AnyObj)) {
    if (/guest|pax|passenger|lead|customer|agency|client/i.test(k)) continue; // a guest's own details are not the hotel's
    if (keys.test(k) && (typeof v === "string" || typeof v === "number") && str(v)) return str(v);
  }
  for (const [k, v] of Object.entries(o as AnyObj)) {
    if (/guest|pax|passenger|lead|customer|agency|client/i.test(k)) continue;
    const hit = deepFind(v, keys, depth + 1);
    if (hit) return hit;
  }
  return "";
}

/** The hotel's own phone / email: saved fields, else the supplier's booking detail. Only plausible values. */
export function hotelContactOf(b: AnyObj): { phone: string; email: string } {
  const phone = str(b.hotelPhone) || str(b.hotelContactNo) || deepFind(b.bookingDetailRaw, PHONE_KEYS);
  const email = str(b.hotelEmail) || deepFind(b.bookingDetailRaw, EMAIL_KEYS);
  return {
    phone: phone.replace(/[^\d]/g, "").length >= 6 ? phone : "",
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "",
  };
}

/* ───────────────────────── manual bookings ───────────────────────── */

const TYPE_LABELS: Record<string, string> = {
  VISA: "Visa", TRANSFER: "Transfer", CAB: "Cab", FOREX: "Forex", ESIM: "eSIM", HOLIDAYS: "Holiday",
  EVENTS: "Event", TRAIN: "Train", INSURANCE: "Travel insurance", GROUP_BOOKING: "Group booking",
  US_VISA_EARLY_APPOINTMENT_FEE: "US visa appointment", TROPHY: "Trophy", GIFT: "Gift", STATIONERY: "Stationery", OTHER: "Booking",
};

const dateOnly = (v: unknown) => {
  if (!v) return "";
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? str(v) : wallClock(d.toISOString().slice(0, 10)).date;
};

/**
 * A Manual Booking flight's legs: itinerary.legs (one per printed segment),
 * else the flat fields. A round trip whose legs never come home (a legacy /
 * imported row: flat fields + returnDate, or tripType ROUND_TRIP with only
 * the outbound entered) gets the return leg destination → origin on the
 * return date, so the email shows both directions.
 */
export function manualFlightLegs(mb: AnyObj): AnyObj[] {
  const it: AnyObj = mb.itinerary || {};
  const legs: AnyObj[] = Array.isArray(it.legs) && it.legs.length
    ? it.legs
    : [{ origin: it.origin, destination: it.destination, flightNo: it.flightNo, airline: it.airline, departDate: mb.travelDate }];
  const trip = str(it.tripType);
  if (trip === "ONE_WAY" || trip === "MULTI_CITY" || !mb.returnDate) return legs;
  const first = legs[0] || {};
  const last = legs[legs.length - 1] || {};
  const home = str(first.origin).toUpperCase();
  const away = str(last.destination);
  if (!home || !away || away.toUpperCase() === home) return legs; // already comes home
  if (dayIndex(mb.returnDate) < dayIndex(first.departDate ?? mb.travelDate)) return legs;
  return [...legs, { origin: away, destination: first.origin, departDate: mb.returnDate, airline: "", cabinClass: first.cabinClass }];
}

/**
 * A Manual Booking → the email view: FLIGHT* / DUMMY_FLIGHT → flight legs
 * (from itinerary.legs, else the flat fields), HOTEL* / DUMMY_HOTEL → the
 * hotel block, anything else → a service card. Never a price field.
 */
export function manualEmailViewOf(mb: AnyObj, opts: { frontendOrigin: string }): BookingEmailView {
  const type = str(mb.type).toUpperCase();
  const it: AnyObj = mb.itinerary || {};
  const pax: AnyObj[] = Array.isArray(mb.passengers) ? mb.passengers : [];
  const names = pax.map((p) => str(p?.name)).filter((n) => stripTitle(n));
  const common: Common = {
    bookingRef: str(mb.bookingRef),
    greetingName: greetingOf(names.map((n) => ({ first: n, full: n }))),
    isTest: false,
    links: { view: `${opts.frontendOrigin}/profile/customer`, download: `${opts.frontendOrigin}/profile/customer` },
  };
  const status = str(mb.status).toUpperCase();
  const confirmed = !status || status === "CONFIRMED" || status === "INVOICED";
  if (type.startsWith("FLIGHT") || type === "DUMMY_FLIGHT") {
    const legs = manualFlightLegs(mb);
    const back = legs.length >= 2 && deriveTripType(legs) === "ROUND_TRIP" ? returnJourneyStart(legs) : legs.length;
    const outPnr = str(mb.supplierPNR);
    const backPnr = str(mb.sbtLink?.returnPnr) || outPnr;
    return {
      ...common,
      kind: "flight",
      legs: legs.map((l, i) => {
        const fn = str(l.flightNo);
        const code = (fn.match(/^([A-Z0-9]{2})\s?\d/i)?.[1] || "").toUpperCase();
        const origin = str(l.origin);
        const destination = str(l.destination);
        const ep = (v: string): Endpoint => {
          const country = travelCountryOf(v) || "";
          const isCode = /^[A-Z]{3}$/i.test(v);
          return { code: isCode ? v.toUpperCase() : "", city: isCode ? "" : v, ...(country ? { country } : {}) };
        };
        return {
          pnr: i >= back ? backPnr : outPnr,
          bookingId: str(mb.bookingRef),
          status: confirmed ? "CONFIRMED" : status,
          airline: str(l.airline),
          airlineCode: code,
          flightNo: fn,
          aircraft: "",
          cabin: cabinName(l.cabinClass),
          origin: ep(origin),
          destination: ep(destination),
          date: dateOnly(l.departDate),
          departTime: str(l.departTime),
          arriveTime: str(l.arriveTime),
          arriveDate: l.arriveDate && dateOnly(l.arriveDate) !== dateOnly(l.departDate) ? dateOnly(l.arriveDate) : "",
          duration: "",
          stops: "",
          baggageCheckIn: "",
          baggageCabin: "",
          travellers: pax
            .filter((p) => stripTitle(p?.name))
            .map((p) => ({ name: str(p.name), paxType: paxTypeOf(p?.type), seat: null, meal: null })),
          webCheckInUrl: null,
        };
      }),
    };
  }
  if (type.startsWith("HOTEL") || type === "DUMMY_HOTEL") {
    const name = str(it.hotelName) || "Hotel";
    const nights = Number(it.nights) || (mb.travelDate && mb.returnDate ? Math.max(0, Math.round(dayIndex(new Date(mb.returnDate)) - dayIndex(new Date(mb.travelDate)))) : 0);
    return {
      ...common,
      kind: "hotel",
      hotel: {
        name,
        address: str(it.destination),
        mapUrl: hotelMapsUrl({ hotelName: name, hotelAddress: str(it.destination) }),
        photoUrl: "",
        stars: 0,
        checkIn: dateOnly(mb.travelDate),
        checkInTime: "",
        checkOut: dateOnly(mb.returnDate),
        checkOutTime: "",
        nights,
        confirmationNo: "",
        bookingId: str(mb.bookingRef),
        status: confirmed ? "Confirmed" : status,
        room: str(it.roomType),
        roomCount: Math.max(1, Number(it.roomCount) || 1),
        inclusions: [],
        mealPlan: "",
        wifi: false,
        guests: names.map((n, i) => ({ name: n, paxType: "Adult", lead: i === 0 })),
        refundable: null,
        freeCancelUntil: "",
      },
    };
  }
  const details: Array<[string, string]> = [
    ["Travel date", dateOnly(mb.travelDate)],
    ["Route", [str(it.origin), str(it.destination)].filter(Boolean).join(" → ")],
    ["Country", str(it.visaCountry)],
    ["Visa type", str(it.visaType)],
    ["Pick-up", str(it.pickupLocation)],
    ["Drop", str(it.dropLocation)],
    ["Details", str(it.description)],
  ];
  return { ...common, kind: "service", title: TYPE_LABELS[type] || "Booking", details: details.filter(([, v]) => v), travellers: names };
}

/* ───────────────────────── subjects ───────────────────────── */

/** "DEL → BOM", a round trip "DEL → BOM → DEL", multi-city every stop. */
export function routeOf(legs: FlightLegView[]): string {
  const stops: string[] = [];
  for (const l of legs) {
    const o = l.origin.code || l.origin.city;
    const d = l.destination.code || l.destination.city;
    if (!stops.length || stops[stops.length - 1] !== o) stops.push(o);
    stops.push(d);
  }
  return stops.filter(Boolean).join(" → ");
}

export function subjectOf(view: BookingEmailView): string {
  const test = view.isTest ? "[TEST] " : "";
  if (view.kind === "flight") {
    const pnrs = [...new Set(view.legs.map((l) => l.pnr).filter(Boolean))].join(" / ");
    const ref = pnrs ? `PNR ${pnrs}` : view.bookingRef ? `Booking ${view.bookingRef}` : "";
    return `${test}Your e-ticket — ${routeOf(view.legs)}${ref ? ` — ${ref}` : ""}`;
  }
  if (view.kind === "hotel") {
    const d = view.hotel.checkIn.replace(/^[A-Za-z]{3}, /, "");
    return `${test}Your hotel voucher — ${view.hotel.name} — ${d}`;
  }
  return `${test}Your booking documents — ${view.title}${view.bookingRef ? ` — ${view.bookingRef}` : ""}`;
}

/* ───────────────────────── HTML primitives ───────────────────────── */

const T = (o: { w?: string; extra?: string } = {}) =>
  `<table role="presentation" ${o.w ? `width="${o.w}" ` : ""}cellpadding="0" cellspacing="0" border="0"${o.extra ? ` ${o.extra}` : ""}>`;
const row = (inner: string, pad = "24px 28px 0 28px") => `<tr><td class="px" style="padding:${pad};">${inner}</td></tr>`;
const txt = (size: number, line: number, color: string, extra = "") => `font-family:${FONT};font-size:${size}px;line-height:${line}px;color:${color};${extra}`;
const label = (s: string) => `<div style="${txt(11, 15, K.muted, "letter-spacing:.6px;text-transform:uppercase;")}">${e(s)}</div>`;
const icon = (file: string) =>
  `<img src="${e(asset(file))}" width="18" height="18" alt="" style="display:block;width:18px;height:18px;border:0;" />`;

function pill(html: string, bg: string, fg: string, extra = ""): string {
  return `${T({ extra: 'style="display:inline-table;"' })}<tr><td bgcolor="${bg}" style="background:${bg};border-radius:999px;padding:4px 12px;${txt(11, 15, fg, "font-weight:bold;letter-spacing:.6px;text-transform:uppercase;white-space:nowrap;" + extra)}">${html}</td></tr></table>`;
}

type IconCell = { icon: string; label: string; value: string; html?: string; nowrap?: boolean };

/** A row of icon + label + value cells; a cell with no value is left out. Stacks on phones. */
function iconRow(all: IconCell[]): string {
  const cells = all.filter((c) => c.html || str(c.value));
  if (!cells.length) return "";
  const w = Math.floor(100 / cells.length);
  return `${T({ w: "100%", extra: `style="border-top:1px solid ${K.line};"` })}<tr>${cells
    .map((c, i) => `<td class="stack icon-cell" valign="top" width="${w}%" style="padding:14px ${i === cells.length - 1 ? 0 : 10}px 0 0;">
        ${T()}<tr><td valign="top" width="26" style="padding:1px 8px 0 0;">${icon(c.icon)}</td><td valign="top">
          ${label(c.label)}
          <div${c.nowrap ? ' class="nowrap"' : ""} style="${txt(14, 20, K.text, c.nowrap ? "font-weight:bold;white-space:nowrap;" : "font-weight:bold;word-break:break-word;")}">${c.html ?? e(c.value)}</div>
        </td></tr></table>
      </td>`)
    .join("")}</tr></table>`;
}

/** Bulletproof button: VML for Outlook desktop, a padded link elsewhere. Outline = white fill, navy border. */
function button(labelText: string, url: string, o: { outline?: boolean; width?: number } = {}): string {
  const w = o.width ?? 220;
  const fill = o.outline ? K.white : K.navy;
  const fg = o.outline ? K.navy : K.white;
  return `<!--[if mso]><v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${e(url)}" style="height:48px;v-text-anchor:middle;width:${w}px;" arcsize="18%" strokecolor="${K.navy}" strokeweight="${o.outline ? "2px" : "0"}" fillcolor="${fill}"><w:anchorlock/><center style="color:${fg};font-family:Arial,sans-serif;font-size:15px;font-weight:bold;">${e(labelText)}</center></v:roundrect><![endif]-->
<!--[if !mso]><!-- --><a href="${e(url)}" class="btn" style="display:inline-block;box-sizing:border-box;min-width:${w}px;background:${fill};border:2px solid ${K.navy};border-radius:9px;padding:12px 22px;${txt(15, 20, fg, "font-weight:bold;text-align:center;text-decoration:none;")}">${e(labelText)}</a><!--<![endif]-->`;
}

const initials = (name: string) =>
  stripTitle(name).split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";

/* ───────────────────────── sections ───────────────────────── */

function header(): string {
  return `<tr><td bgcolor="${K.white}" class="px" style="background:${K.white};padding:20px 28px 18px 28px;border-bottom:1px solid ${K.line};">
  ${T({ w: "100%" })}<tr>
    <td valign="middle" class="stack">
      <img src="${e(asset("logo.png"))}" width="150" height="48" alt="PlumTrips" style="display:block;width:150px;height:48px;border:0;${txt(22, 48, K.navy, "font-weight:bold;")}" />
    </td>
    <td valign="middle" align="right" class="stack hdr-tag" style="${txt(14, 19, K.text, "font-weight:bold;")}">
      Your Corporate <span style="color:${K.accent};">Travel</span> Partner
      <div style="${txt(12, 17, K.muted, "font-weight:normal;padding-top:3px;")}">${TAGLINE}</div>
    </td>
  </tr></table>
</td></tr>`;
}

function hero(view: BookingEmailView, heroUrl: string): string {
  const pillText = view.isTest
    ? "Test booking — not valid for travel"
    : view.kind === "flight" ? "Flight Confirmation" : view.kind === "hotel" ? "Hotel Confirmation" : "Booking Confirmation";
  const headline = view.kind === "flight" ? "Your Flight is Confirmed!" : view.kind === "hotel" ? "Your Stay is Confirmed!" : `Your ${view.title} is Confirmed!`;
  const doc = view.kind === "flight" ? "e-ticket is" : view.kind === "hotel" ? "hotel voucher is" : "booking documents are";
  const subline = `Hi ${view.greetingName || "there"}, your ${doc} attached to this email.`;
  // The photo: an <img> in a navy cell (blocked images → solid navy); the
  // left-to-right fade is a CSS mask where supported, a plain photo elsewhere.
  const fade = "linear-gradient(90deg,rgba(0,0,0,.15) 0%,rgba(0,0,0,.7) 35%,#000 70%)";
  const photo = heroUrl
    ? `<tr><td bgcolor="${K.navy}" style="background:${K.navy};font-size:0;line-height:0;">
    <img src="${e(heroUrl)}" width="${EMAIL_WIDTH}" alt="" class="hero-img" style="display:block;width:100%;max-width:100%;height:auto;border:0;-webkit-mask-image:${fade};mask-image:${fade};" />
  </td></tr>`
    : "";
  return `${photo}
<tr><td bgcolor="${K.navy}" class="px" style="background:${K.navy};padding:22px 28px 66px 28px;">
  ${pill(e(pillText), view.isTest ? K.red : K.accent, K.white)}
  <h1 class="h1" style="margin:12px 0 0 0;font-family:${SERIF};font-size:30px;line-height:36px;font-weight:bold;color:${K.white};">${e(headline)}</h1>
  <p style="margin:8px 0 0 0;${txt(15, 22, "#D6E0EE")}">${e(subline)}</p>
</td></tr>`;
}

/** The card row: the navy band carries on 44px behind the card's top. */
function overlapCard(inner: string): string {
  return `<tr><td class="px card-wrap" bgcolor="${K.white}" style="padding:0 20px;background-color:${K.white};background-image:linear-gradient(${K.navy} 0,${K.navy} 44px,${K.white} 44px,${K.white} 100%);">
  ${inner}
</td></tr>`;
}

const cardBox = (inner: string, mt = 0) =>
  `${T({ w: "100%", extra: `bgcolor="${K.white}" style="background:${K.white};border:1px solid ${K.line};border-radius:14px;border-collapse:separate;box-shadow:0 6px 18px rgba(18,58,107,.12);${mt ? `margin-top:${mt}px;` : ""}"` })}<tr><td style="padding:18px 20px;">${inner}</td></tr></table>`;

function ticketedPill(l: FlightLegView, test: boolean): string {
  if (test) return pill("Test", "#FEE2E2", K.red);
  const ok = /CONFIRM|TICKET|BOOKED/.test(l.status.toUpperCase());
  return ok ? pill(l.pnr ? "Ticketed" : "Confirmed", K.greenTint, K.green) : pill(e(l.status), K.peach, K.accent);
}

function flightCard(l: FlightLegView, i: number, total: number, test: boolean): string {
  const logo = /^[A-Z0-9]{2}$/.test(l.airlineCode)
    ? `<img src="https://pics.avs.io/80/80/${e(l.airlineCode)}.png" width="40" height="40" alt="${e(l.airlineCode)}" style="display:block;width:40px;height:40px;border:0;border-radius:8px;${txt(13, 40, K.navy, "font-weight:bold;text-align:center;")}" />`
    : `<div style="width:40px;height:40px;border-radius:8px;background:${K.soft};${txt(16, 40, K.navy, "text-align:center;")}">&#9992;</div>`;
  const sub = [l.aircraft, l.cabin].filter(Boolean).join(" · ");
  const end = (p: Endpoint, date: string, time: string, align: "left" | "right") => `<td class="route-end" valign="top" width="34%" align="${align}" style="font-family:${FONT};">
      <div class="route-code" style="${txt(p.code ? 26 : 18, p.code ? 30 : 24, K.text, "font-weight:bold;letter-spacing:.5px;")}">${e(p.code || p.city)}</div>
      ${p.code && p.city ? `<div style="${txt(13, 18, K.muted)}">${e(p.city)}</div>` : ""}
      ${p.terminal ? `<div style="${txt(12, 17, K.muted)}">${e(p.terminal)}</div>` : ""}
      ${date ? `<div style="${txt(12, 17, K.muted, "padding-top:6px;")}">${e(date)}</div>` : ""}
      ${time ? `<div style="${txt(18, 24, K.navy, "font-weight:bold;")}">${e(time)}</div>` : ""}
    </td>`;
  const meta = [l.duration, l.stops].filter(Boolean).join(" · ");
  const seats = [...new Set(l.travellers.map((t) => t.seat).filter(Boolean))].join(", ");
  const meals = [...new Set(l.travellers.map((t) => t.meal).filter(Boolean))].join(", ");
  return cardBox(`${total > 1 ? `<div style="${txt(11, 15, K.accent, "font-weight:bold;letter-spacing:.8px;text-transform:uppercase;padding-bottom:10px;")}">Flight ${i + 1} of ${total}</div>` : ""}
    ${T({ w: "100%" })}<tr>
      <td valign="middle" width="48" style="padding-right:10px;">${logo}</td>
      <td valign="middle">
        <div style="${txt(16, 21, K.text, "font-weight:bold;")}">${e([l.airline, l.flightNo].filter(Boolean).join(" · ") || "Flight")}</div>
        ${sub ? `<div style="${txt(13, 18, K.muted)}">${e(sub)}</div>` : ""}
      </td>
      <td valign="middle" align="right">${ticketedPill(l, test)}</td>
    </tr></table>
    ${T({ w: "100%", extra: 'style="margin:16px 0 14px 0;"' })}<tr>
      ${end(l.origin, l.date, l.departTime, "left")}
      <td valign="middle" width="32%" align="center" style="padding:0 6px;">
        ${T({ w: "100%" })}<tr>
          <td style="border-top:2px dotted #B8C4D6;font-size:0;line-height:0;">&nbsp;</td>
          <td width="26" align="center" style="${txt(18, 18, K.accent, "padding:0 4px;")}">&#9992;</td>
          <td style="border-top:2px dotted #B8C4D6;font-size:0;line-height:0;">&nbsp;</td>
        </tr></table>
        ${meta ? `<div style="padding-top:8px;">${pill(e(meta), K.soft, K.navy, "text-transform:none;letter-spacing:0;")}</div>` : ""}
      </td>
      ${end(l.destination, l.arriveDate || l.date, l.arriveTime, "right")}
    </tr></table>
    ${iconRow([
      { icon: "i-note.png", label: "Booking ID", value: l.bookingId, nowrap: true },
      { icon: "s-flight.png", label: "Airline PNR", value: l.pnr, nowrap: true },
      { icon: "i-user.png", label: "Seat", value: seats },
      { icon: "i-items.png", label: "Meal", value: meals },
    ])}`, i ? 14 : 0);
}

const starsHtml = (n: number) =>
  n ? `<span style="color:#E3A008;font-size:14px;letter-spacing:1px;" aria-label="${n} star">${"&#9733;".repeat(n)}</span>` : "";

function guestsSummary(h: HotelView): string {
  const a = h.guests.filter((g) => g.paxType === "Adult").length;
  const c = h.guests.length - a;
  return [a ? `${a} Adult${a > 1 ? "s" : ""}` : "", c ? `${c} Child${c > 1 ? "ren" : ""}` : ""].filter(Boolean).join(", ");
}

function hotelCard(h: HotelView): string {
  const photo = h.photoUrl
    ? `<td class="stack" valign="top" width="132" style="padding-right:14px;"><img src="${e(h.photoUrl)}" width="120" height="90" alt="" style="display:block;width:120px;height:90px;border:0;border-radius:10px;object-fit:cover;background:${K.soft};" /></td>`
    : "";
  const roomBox = h.room || h.inclusions.length
    ? `${T({ w: "100%", extra: `bgcolor="${K.soft}" style="background:${K.soft};border-radius:10px;margin-top:14px;"` })}<tr><td style="padding:12px 14px;">
        ${label("Room details")}
        <div style="${txt(15, 21, K.text, "font-weight:bold;")}">${e(h.room || "Room")}${h.roomCount > 1 ? ` &times; ${h.roomCount}` : ""}</div>
        ${h.inclusions.length ? `<div style="${txt(13, 19, K.muted, "padding-top:2px;")}">${h.inclusions.map(e).join(" · ")}</div>` : ""}
      </td></tr></table>`
    : "";
  const statusHtml = h.status === "Confirmed" ? pill("Confirmed", K.greenTint, K.green) : pill(e(h.status), K.peach, K.accent);
  const when = (d: string, t: string) => !d ? "" : `${e(d)}${t ? `<div style="${txt(12, 17, K.muted, "font-weight:normal;")}">${e(t)}</div>` : ""}`;
  return cardBox(`${T({ w: "100%" })}<tr>
      ${photo}
      <td class="stack" valign="top">
        <div style="font-family:${SERIF};font-size:21px;line-height:27px;font-weight:bold;color:${K.text};">${e(h.name)}</div>
        ${h.stars ? `<div style="padding-top:2px;">${starsHtml(h.stars)}</div>` : ""}
        <div style="${txt(13, 19, K.muted, "padding-top:4px;")}">${h.address ? `${e(h.address)} &nbsp;` : ""}<a href="${e(h.mapUrl)}" style="color:${K.accent};font-weight:bold;text-decoration:none;">Map&nbsp;&rarr;</a></div>
      </td>
    </tr></table>
    <div style="height:14px;line-height:14px;font-size:0;">&nbsp;</div>
    ${iconRow([
      { icon: "i-calendar.png", label: "Check-in", value: "", html: when(h.checkIn, h.checkInTime) },
      { icon: "i-calendar.png", label: "Check-out", value: "", html: when(h.checkOut, h.checkOutTime) },
      { icon: "i-clock.png", label: "Duration", value: h.nights ? `${h.nights} Night${h.nights > 1 ? "s" : ""}` : "" },
      { icon: "i-travellers.png", label: "Guests", value: guestsSummary(h) },
    ])}
    ${roomBox}
    <div style="height:4px;line-height:4px;font-size:0;">&nbsp;</div>
    ${iconRow([
      { icon: "i-note.png", label: "Booking ID", value: h.bookingId, nowrap: true },
      { icon: "i-note.png", label: "Hotel Confirmation No.", value: h.confirmationNo, nowrap: true },
      { icon: "i-help.png", label: "Status", value: "", html: statusHtml },
    ])}`);
}

function serviceCard(v: ServiceEmailView): string {
  return cardBox(`<div style="font-family:${SERIF};font-size:21px;line-height:27px;font-weight:bold;color:${K.text};">${e(v.title)}</div>
    ${v.bookingRef ? `<div style="${txt(13, 19, K.muted, "padding-top:2px;")}">Booking ID <b class="nowrap" style="color:${K.text};white-space:nowrap;">${e(v.bookingRef)}</b></div>` : ""}
    ${T({ extra: 'style="margin-top:10px;"' })}${v.details
      .map(([k, val]) => `<tr><td valign="top" style="padding:5px 14px 5px 0;${txt(13, 18, K.muted, "white-space:nowrap;")}">${e(k)}</td><td valign="top" style="padding:5px 0;${txt(14, 20, K.text, "font-weight:bold;")}">${e(val)}</td></tr>`)
      .join("")}</table>`);
}

const sectionTitle = (s: string) => `<div style="${txt(16, 22, K.text, "font-weight:bold;padding-bottom:10px;")}">${e(s)}</div>`;

function travellers(view: BookingEmailView): string {
  const people: Array<{ name: string; sub: string }> =
    view.kind === "flight"
      ? (view.legs[0]?.travellers ?? []).map((t) => ({ name: t.name, sub: [t.paxType, view.legs[0]?.cabin].filter(Boolean).join(" · ") }))
      : view.kind === "hotel"
        ? view.hotel.guests.map((g) => ({ name: g.name, sub: [g.paxType, g.lead ? "Lead guest" : ""].filter(Boolean).join(" · ") }))
        : view.travellers.map((n) => ({ name: n, sub: "Traveller" }));
  if (!people.length) return "";
  return row(`${sectionTitle(view.kind === "hotel" ? "Guest Details" : "Traveller Details")}
    ${T({ w: "100%" })}${people
      .map((p, i) => `<tr><td style="padding:${i ? 10 : 0}px 0 0 0;">${T()}<tr>
        <td valign="middle" width="40" style="padding-right:12px;"><div style="width:38px;height:38px;border-radius:19px;background:${K.navy};${txt(14, 38, K.white, "font-weight:bold;text-align:center;")}">${e(initials(p.name))}</div></td>
        <td valign="middle"><div style="${txt(15, 20, K.text, "font-weight:bold;")}">${e(p.name)}</div><div style="${txt(12, 17, K.muted)}">${e(p.sub)}</div></td>
      </tr></table></td></tr>`)
      .join("")}</table>`, "26px 28px 0 28px");
}

function documents(names: string[]): string {
  if (!names.length) return "";
  return row(`${T({ w: "100%", extra: `bgcolor="${K.docs}" style="background:${K.docs};border-radius:12px;border:1px solid #F3D5C7;border-collapse:separate;"` })}<tr><td style="padding:16px 18px;">
      ${sectionTitle("Your Travel Documents")}
      ${names
        .map((n, i) => `${T({ w: "100%", extra: i ? 'style="margin-top:8px;"' : "" })}<tr>
          <td valign="middle" width="44" style="padding-right:10px;"><div style="width:40px;height:40px;border-radius:8px;background:${K.white};border:1px solid #F0C9B7;${txt(11, 40, K.accent, "font-weight:bold;text-align:center;")}">PDF</div></td>
          <td valign="middle"><div style="${txt(14, 19, K.text, "font-weight:bold;word-break:break-all;")}">${e(n)}</div><div style="${txt(12, 17, K.muted)}">Attached to this email</div></td>
        </tr></table>`)
        .join("")}
    </td></tr></table>`);
}

function buttons(view: BookingEmailView): string {
  const checkIn = view.kind === "flight" ? view.legs.find((l) => l.webCheckInUrl)?.webCheckInUrl : null;
  const second = view.kind === "flight"
    ? checkIn ? { label: "Web Check-in", url: checkIn } : null
    : view.kind === "hotel" ? { label: "Get Directions", url: view.hotel.mapUrl } : null;
  return row(`${T()}<tr>
      <td class="stack btn-cell" style="padding:0 12px 0 0;">${button("View Booking →", view.links.view, { width: 210 })}</td>
      ${second ? `<td class="stack btn-cell" style="padding:0;">${button(second.label, second.url, { outline: true, width: 190 })}</td>` : ""}
    </tr></table>`);
}

function infoStrip(cells: Array<{ label: string; value: string }>, bg: string, border: string, title?: string, titleColor: string = K.text): string {
  const w = Math.floor(100 / cells.length);
  return row(`${T({ w: "100%", extra: `bgcolor="${bg}" style="background:${bg};border:1px solid ${border};border-radius:12px;border-collapse:separate;"` })}
    ${title ? `<tr><td colspan="${cells.length}" style="padding:14px 18px 0 18px;${txt(15, 20, titleColor, "font-weight:bold;")}">${e(title)}</td></tr>` : ""}
    <tr>${cells
      .map((c, i) => `<td class="stack strip-c" valign="top" width="${w}%" style="padding:12px ${i === cells.length - 1 ? 18 : 10}px 14px ${i ? 10 : 18}px;${i ? `border-left:1px solid ${border};` : ""}">
        ${label(c.label)}<div style="${txt(13, 19, K.text, "font-weight:bold;")}">${e(c.value)}</div></td>`)
      .join("")}</tr></table>`);
}

function extras(view: BookingEmailView): string {
  if (view.kind === "flight") {
    const l = view.legs[0];
    return infoStrip([
      { label: "Check-in bag", value: l?.baggageCheckIn || "As per fare" },
      { label: "Cabin bag", value: l?.baggageCabin || "As per fare" },
      { label: "Web check-in", value: "Opens 48 h before departure" },
      { label: "Reach the airport", value: "2 h before (3 h international)" },
    ], K.soft, K.line);
  }
  if (view.kind === "hotel") {
    const h = view.hotel;
    return infoStrip([
      { label: "Meal plan", value: h.mealPlan || "Room only" },
      ...(h.wifi ? [{ label: "Wi-Fi", value: "Included" }] : []),
      {
        label: h.refundable === false ? "Cancellation" : "Free cancellation",
        value: h.refundable === false ? "Non-refundable" : h.freeCancelUntil ? `Until ${h.freeCancelUntil}` : "As per hotel policy",
      },
    ], K.greenTint, K.greenLine, "Included in your stay", K.green);
  }
  return "";
}

/**
 * The offer image boxes (P2), 16:9: two cards side by side get the wide box,
 * one card gets the left-column box. Explicit width / height attributes (what
 * Outlook lays out by), CSS width 100% + height auto + aspect-ratio 16:9 +
 * object-fit cover where supported, so an off-ratio picture is cropped,
 * centred, and both cards keep the same height. Recommended upload:
 * 1280×720 px.
 */
export const PROMO_IMAGE = { width: 362, height: 204 } as const;
export const PROMO_IMAGE_SINGLE = { width: 320, height: 180 } as const;

/** The email kind's utm_campaign: flight_ticket / hotel_voucher / booking. */
export function promoCampaign(kind: BookingEmailView["kind"]): string {
  return kind === "flight" ? "flight_ticket" : kind === "hotel" ? "hotel_voucher" : "booking";
}

/**
 * The offer link with UTM tags (utm_source=plumbox, utm_medium=email,
 * utm_campaign=<email type>, utm_content=slot<n>); the link's own query
 * parameters are kept. https only — anything else → "" (no link).
 */
export function promoLink(url: unknown, campaign: string, slot: number): string {
  let u: URL;
  try {
    u = new URL(str(url));
  } catch {
    return "";
  }
  if (u.protocol !== "https:") return "";
  u.searchParams.set("utm_source", "plumbox");
  u.searchParams.set("utm_medium", "email");
  u.searchParams.set("utm_campaign", campaign);
  u.searchParams.set("utm_content", `slot${slot}`);
  return u.toString();
}

const PROMO_LIMITS = { headline: 60, text: 120, linkLabel: 24 } as const;

/** One offer card; a slot with no headline renders nothing. `single` = the one full-width card (image left, text right). */
export function promoSlot(p: PromoSlot | null | undefined, o: { campaign?: string; slot?: number; single?: boolean } = {}): string {
  if (!p || !str(p.headline)) return "";
  const headline = str(p.headline).slice(0, PROMO_LIMITS.headline);
  const body = str(p.text).slice(0, PROMO_LIMITS.text);
  const slot = p.slot ?? o.slot ?? 1;
  const href = promoLink(p.linkUrl, o.campaign ?? "booking", slot);
  const { width: w, height: h } = o.single ? PROMO_IMAGE_SINGLE : PROMO_IMAGE;
  const radius = o.single ? "10px 0 0 10px" : "9px 9px 0 0";
  const pic = httpsOnly(p.imageUrl)
    ? `<img src="${e(p.imageUrl!)}" width="${w}" height="${h}" alt="${e(headline)}" class="promo-img${o.single ? " promo-img1" : ""}" style="display:block;width:100%;max-width:${w}px;height:auto;aspect-ratio:16/9;object-fit:cover;object-position:center;border:0;border-radius:${radius};background:${K.soft};" />`
    : "";
  const img = pic && href ? `<a href="${e(href)}" style="text-decoration:none;">${pic}</a>` : pic;
  const cta = href
    ? `<div style="padding-top:10px;"><a href="${e(href)}" style="${txt(13, 18, K.accent, "font-weight:bold;text-decoration:none;")}">${e((str(p.linkLabel) || "Know more").slice(0, PROMO_LIMITS.linkLabel))}&nbsp;&rarr;</a></div>`
    : "";
  const text = `<div style="${txt(15, 20, K.text, "font-weight:bold;")}">${e(headline)}</div>
        ${body ? `<div style="${txt(13, 19, K.muted, "padding-top:4px;")}">${e(body)}</div>` : ""}
        ${cta}`;
  const attrs = `data-block="promo" data-slot="${slot}"${p.id ? ` data-offer="${e(p.id)}"` : ""}`;
  if (o.single) {
    return `${T({ w: "100%", extra: `${attrs} bgcolor="${K.white}" style="background:${K.white};border:1px solid ${K.line};border-radius:10px;border-collapse:separate;"` })}<tr>
      ${img ? `<td class="stack promo-pic" valign="top" width="${w}" style="width:${w}px;line-height:0;font-size:0;">${img}</td>` : ""}
      <td class="stack promo-txt" valign="middle" style="padding:14px 18px;">
        ${text}
      </td>
    </tr></table>`;
  }
  // A pair card: the border is on the cell around it (promos()), so both cards share the row's height.
  return `${T({ w: "100%", extra: `${attrs} bgcolor="${K.white}" style="background:${K.white};"` })}
      ${img ? `<tr><td style="line-height:0;font-size:0;">${img}</td></tr>` : ""}
      <tr><td valign="top" style="padding:12px 14px 14px 14px;">
        ${text}
      </td></tr>
    </table>`;
}

/** The offers row: slot 1 then slot 2; two → side by side, one → full width, none → nothing at all. */
function promos(list: Array<PromoSlot | null | undefined> | undefined, kind: BookingEmailView["kind"]): string {
  const campaign = promoCampaign(kind);
  const live = (list ?? []).slice(0, 2).map((p, i) => ({ p, slot: p?.slot ?? i + 1 })).filter((x) => x.p && str(x.p.headline));
  if (!live.length) return "";
  const heading = `<div style="${txt(11, 15, K.muted, "letter-spacing:.6px;text-transform:uppercase;padding-bottom:8px;")}">Offers for you</div>`;
  if (live.length === 1) return row(heading + promoSlot(live[0]!.p, { campaign, slot: live[0]!.slot, single: true }));
  const [a, b] = live.map((x) => promoSlot(x.p, { campaign, slot: x.slot }));
  // Cells in one row share its height, so the bordered cells give two equal cards whatever their text.
  const cell = (inner: string) => `<td class="stack promo-c" valign="top" width="48%" bgcolor="${K.white}" style="background:${K.white};border:1px solid ${K.line};border-radius:10px;">${inner}</td>`;
  return row(`${heading}${T({ w: "100%", extra: 'style="border-collapse:separate;"' })}<tr>
      ${cell(a!)}
      <td class="promo-gap" width="4%" style="font-size:0;line-height:0;">&nbsp;</td>
      ${cell(b!)}
    </tr></table>`);
}

/** The offer ids an email shows (BookingEmailLog.offerIds), slot order. */
export function shownOfferIds(list: Array<PromoSlot | null | undefined> | undefined): string[] {
  return (list ?? []).slice(0, 2).filter((p): p is PromoSlot => !!p && !!str(p.headline) && !!str(p.id)).map((p) => str(p.id));
}

const digits = (s: string) => s.replace(/[^\d]/g, "");

/* ── traveller guidance (flights / hotels) — our own wording ── */

/** Official links (checked 2026-12-26). */
export const DIGIYATRA_URL = "https://www.digiyatrafoundation.com/";
/** The Passenger Charter is published by the Ministry of Civil Aviation and enforced by DGCA. */
export const PASSENGER_CHARTER_URL = "https://www.civilaviation.gov.in/ministry-documents/passenger-charter-of-rights";

/** The hosted guidance icons (frontend public/email-assets/booking/, 96 px drawn, shown at 48). */
export const BOOKING_ICON_SIZE = 48;
export const PACKING_NOT_ALLOWED: ReadonlyArray<{ file: string; label: string }> = [
  { file: "no-lighter.png", label: "Lighters & matchsticks" },
  { file: "no-flammable-liquid.png", label: "Flammable liquids" },
  { file: "no-flammable-gas.png", label: "Flammable gas" },
  { file: "no-toxic.png", label: "Toxic substances" },
  { file: "no-corrosive.png", label: "Corrosives" },
  { file: "no-pepper-spray.png", label: "Pepper spray" },
  { file: "no-e-cigarette.png", label: "E-cigarettes" },
  { file: "no-infectious.png", label: "Infectious substances" },
  { file: "no-radioactive.png", label: "Radioactive materials" },
  { file: "no-explosives.png", label: "Explosives & ammunition" },
];
export const PACKING_HAND_ONLY: ReadonlyArray<{ file: string; label: string }> = [
  { file: "hand-power-bank.png", label: "Power banks" },
  { file: "hand-lithium-battery.png", label: "Lithium batteries" },
];
export const BOOKING_EMAIL_ICONS = [...PACKING_NOT_ALLOWED, ...PACKING_HAND_ONLY].map((x) => x.file).concat("digiyatra.png", "digiyatra-logo.png");
const bookingAsset = (file: string) => asset(`booking/${file}`);

/** Every airport of the trip is in India (unknown airport → not domestic). */
export function isIndiaDomestic(legs: FlightLegView[]): boolean {
  if (!legs.length) return false;
  const country = (p: Endpoint) => p.country || travelCountryOf(p.code) || travelCountryOf(p.city) || "";
  return legs.every((l) => country(l.origin) === "IN" && country(l.destination) === "IN");
}

const box = (inner: string, bg: string = K.white, border: string = K.line) =>
  `${T({ w: "100%", extra: `bgcolor="${bg}" style="background:${bg};border:1px solid ${border};border-radius:12px;border-collapse:separate;"` })}<tr><td style="padding:16px 18px;">${inner}</td></tr></table>`;

/** The official DigiYatra wordmark (white, for a dark background), as shipped in the frontend's email assets. */
export const DIGIYATRA_LOGO_FILE = "digiyatra-logo.png";
/** Its dark background: Digi Yatra Foundation's own (sampled from their site's share image). */
export const DIGIYATRA_LOGO_BG = "#141029";
export const DIGIYATRA_LOGO_SIZE = { width: 120, height: 26 } as const;

/**
 * The logo URL: BOOKING_EMAIL_DIGIYATRA_LOGO_URL when set ("off" / "" → none,
 * the text heading), else the shipped asset (frontend
 * public/email-assets/booking/digiyatra-logo.png — the backend cannot see the
 * frontend's files in production, so the shipped file is the default; set
 * the variable to "off" to fall back to text).
 */
export function digiYatraLogoUrl(): string {
  const env = process.env.BOOKING_EMAIL_DIGIYATRA_LOGO_URL;
  if (env != null) return /^https:\/\//i.test(str(env)) ? str(env) : "";
  return bookingAsset(DIGIYATRA_LOGO_FILE);
}

function digiYatra(logoUrl: string): string {
  const { width: w, height: h } = DIGIYATRA_LOGO_SIZE;
  const heading = `<div style="${txt(16, 22, K.text, "font-weight:bold;")}">Skip the queues with DigiYatra</div>`;
  const head = logoUrl
    ? `${T()}<tr>
        <td valign="middle" bgcolor="${DIGIYATRA_LOGO_BG}" style="background:${DIGIYATRA_LOGO_BG};border-radius:8px;padding:8px 12px;line-height:0;font-size:0;"><a href="${e(DIGIYATRA_URL)}" style="text-decoration:none;"><img src="${e(logoUrl)}" width="${w}" height="${h}" alt="DigiYatra" data-logo="digiyatra" style="display:block;width:${w}px;height:${h}px;border:0;${txt(14, h, K.white, "font-weight:bold;")}" /></a></td>
        <td valign="middle" class="dy-head" style="padding-left:14px;">${heading}</td>
      </tr></table>`
    : `${T({ w: "100%" })}<tr>
        <td valign="top" width="52" style="padding-right:12px;"><img src="${e(bookingAsset("digiyatra.png"))}" width="40" height="40" alt="" style="display:block;width:40px;height:40px;border:0;" /></td>
        <td valign="middle">${heading}</td>
      </tr></table>`;
  return row(box(`${head}
      <div style="${txt(13, 19, K.muted, "padding-top:10px;")}">Flying within India? Register once on the DigiYatra app with your ID and a selfie, link this booking, and walk through airport entry, security and boarding gates with a quick face scan — no paper boarding pass or ID checks at each point.</div>
      <div style="padding-top:8px;"><a href="${e(DIGIYATRA_URL)}" style="${txt(13, 18, K.accent, "font-weight:bold;text-decoration:none;")}">Know more&nbsp;&rarr;</a></div>`, "#EEF4FB", "#D3E1F2"));
}

function iconGrid(items: ReadonlyArray<{ file: string; label: string }>, cls: string): string {
  const perRow = 5;
  const rows: string[] = [];
  for (let i = 0; i < items.length; i += perRow) {
    const slice = items.slice(i, i + perRow);
    const short = items.length < perRow; // a short row keeps the 5-per-row cell size instead of spreading out
    const cells = slice.map((x) => `<td class="pk-c" valign="top" align="center" width="${short ? "104" : "20%"}" style="padding:8px 4px;${short ? "width:104px;" : ""}">
        <img src="${e(bookingAsset(x.file))}" width="${BOOKING_ICON_SIZE}" height="${BOOKING_ICON_SIZE}" alt="" style="display:block;margin:0 auto;width:${BOOKING_ICON_SIZE}px;height:${BOOKING_ICON_SIZE}px;border:0;" />
        <div style="${txt(12, 16, K.text, "padding-top:6px;text-align:center;")}">${e(x.label)}</div>
      </td>`);
    while (cells.length < perRow && items.length > perRow) cells.push(`<td class="pk-c pk-pad" width="20%" style="padding:0;">&nbsp;</td>`);
    rows.push(`<tr>${cells.join("")}</tr>`);
  }
  return `${T({ w: items.length >= perRow ? "100%" : undefined, extra: `class="${cls}"` })}${rows.join("")}</table>`;
}

function packingRules(): string {
  return row(box(`${sectionTitle("Packing rules")}
      <div style="${txt(13, 19, K.red, "font-weight:bold;padding-bottom:2px;")}">Not allowed on the aircraft</div>
      <div style="${txt(12, 17, K.muted, "padding-bottom:4px;")}">Leave these at home — they are not permitted in cabin or checked baggage.</div>
      ${iconGrid(PACKING_NOT_ALLOWED, "pk-grid")}
      <div style="${txt(13, 19, K.navy, "font-weight:bold;padding:12px 0 2px 0;")}">Carry in hand baggage only</div>
      <div style="${txt(12, 17, K.muted, "padding-bottom:4px;")}">Never pack these in checked baggage.</div>
      ${iconGrid(PACKING_HAND_ONLY, "pk-grid")}`));
}

/** Bullets for "For a smooth journey" / "For a smooth stay": [text, optional link]. */
export function importantPoints(kind: "flight" | "hotel"): Array<{ text: string; link?: { label: string; url: string } }> {
  if (kind === "flight") {
    return [
      { text: "Reach the airport early: about 2 hours before a domestic flight and 3 hours before an international one. Check-in counters usually close 45–60 minutes before departure — please confirm the exact time with your airline." },
      { text: "Carry a valid government-issued photo ID (a passport for international travel). The name on it must match the name on your ticket." },
      { text: "Baggage allowance depends on your ticket and the airline. Bags over the allowance are charged by the airline at the airport." },
      { text: "Children travelling alone are accepted under each airline's own rules for unaccompanied minors — check with the airline before you fly." },
      { text: "Stay safe: PlumTrips and airlines will never ask for your OTP, card number, PIN or bank details over a call, message or email. Do not share them with anyone." },
      { text: "Know your rights as an air passenger in India:", link: { label: "Passenger Charter (Ministry of Civil Aviation)", url: PASSENGER_CHARTER_URL } },
      { text: "Cancellations and date changes follow the fare rules of your ticket. Contact our travel desk and we will take care of it for you." },
    ];
  }
  return [
    { text: "Every guest should carry a valid government-issued photo ID; the hotel will ask for it at check-in." },
    { text: "Some hotels collect a refundable security deposit at check-in, returned at check-out as per the hotel's policy." },
    { text: "Extras such as the minibar, room service and laundry are not part of this booking and are settled directly with the hotel." },
    { text: "Early check-in and late check-out depend on availability and are at the hotel's discretion." },
    { text: "Check-in and check-out times are as shown on your voucher." },
    { text: "Stay safe: never share your card details or OTP with anyone who calls claiming to be PlumTrips or the hotel." },
  ];
}

function importantInfo(kind: "flight" | "hotel"): string {
  const items = importantPoints(kind)
    .map((p) => `<tr>
        <td valign="top" width="16" style="${txt(14, 20, K.accent, "font-weight:bold;")}">&bull;</td>
        <td valign="top" style="padding-bottom:7px;${txt(13, 20, K.text)}">${e(p.text)}${p.link ? ` <a href="${e(p.link.url)}" style="color:${K.accent};font-weight:bold;text-decoration:none;">${e(p.link.label)}&nbsp;&rarr;</a>` : ""}</td>
      </tr>`)
    .join("");
  return row(box(`<div style="${txt(11, 15, K.muted, "letter-spacing:.6px;text-transform:uppercase;")}">Important information</div>
      <div style="${txt(16, 22, K.text, "font-weight:bold;padding:2px 0 10px 0;")}">${kind === "flight" ? "For a smooth journey" : "For a smooth stay"}</div>
      ${T({ w: "100%" })}${items}</table>`));
}

/** The airline support entries for the trip's airlines (code first, else name); only ones with a detail to show. */
export function airlineSupportFor(legs: FlightLegView[], list: AirlineContactView[] | undefined): AirlineContactView[] {
  const out: AirlineContactView[] = [];
  const usable = (list || []).filter((c) => c && c.active !== false && (str(c.phone) || str(c.email) || /^https?:\/\//i.test(str(c.website))));
  for (const l of legs) {
    const hit = usable.find((c) => l.airlineCode && str(c.code).toUpperCase() === l.airlineCode)
      ?? usable.find((c) => l.airline && str(c.name).toLowerCase() === l.airline.toLowerCase());
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

type ContactLine = { label: string; value: string; href: string };

function contactCard(title: string, lines: ContactLine[], introHtml = ""): string {
  return `${T({ w: "100%", extra: `data-block="contact" bgcolor="${K.white}" height="100%" style="height:100%;background:${K.white};border:1px solid #F0D9CC;border-radius:12px;border-collapse:separate;"` })}<tr><td valign="top" style="padding:14px 16px;">
      <div style="${txt(15, 20, K.text, "font-weight:bold;padding-bottom:6px;")}">${e(title)}</div>
      ${introHtml}
      ${T()}${lines
        .map((l) => `<tr><td valign="top" style="padding:3px 10px 3px 0;${txt(12, 18, K.muted, "white-space:nowrap;")}">${e(l.label)}</td><td valign="top" style="padding:3px 0;${txt(13, 18, K.text, "font-weight:bold;word-break:break-word;")}"><a href="${e(l.href)}" style="color:${K.text};text-decoration:none;">${e(l.value)}</a></td></tr>`)
        .join("")}</table>
    </td></tr></table>`;
}

const phoneLine = (label: string, v?: string): ContactLine | null =>
  v && digits(v).length >= 6 ? { label, value: v, href: `tel:${v.replace(/[^\d+]/g, "")}` } : null;
const emailLine = (v?: string): ContactLine | null => (v && /@/.test(v) ? { label: "Email", value: v, href: `mailto:${v}` } : null);
const waLine = (v?: string): ContactLine | null => (v && digits(v).length >= 6 ? { label: "WhatsApp", value: v, href: `https://wa.me/${digits(v)}` } : null);
const webLine = (v?: string): ContactLine | null =>
  v && /^https?:\/\//i.test(v) ? { label: "Website", value: v.replace(/^https?:\/\//i, "").replace(/\/$/, ""), href: v } : null;
const lines = (...l: Array<ContactLine | null>) => l.filter((x): x is ContactLine => !!x);

/** The support mailbox: CompanySettings.supportEmail, else hello@plumtrips.com. */
export const SUPPORT_EMAIL_FALLBACK = "hello@plumtrips.com";
export const supportEmailOf = (c: Concierge) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(c.email)) ? str(c.email) : SUPPORT_EMAIL_FALLBACK);

/** The desk card's phone / WhatsApp lines (CompanySettings), each hidden when empty. */
export function deskLines(c: Concierge): ContactLine[] {
  return lines(phoneLine("Phone", c.phone), waLine(c.whatsapp));
}

/** The Relationship Manager's lines: email and phone, each hidden when empty. */
export function rmLines(rm: RelationshipManagerView | null | undefined): ContactLine[] {
  if (!rm || !str(rm.name)) return [];
  return lines(emailLine(str(rm.email)), phoneLine("Phone", str(rm.phone)));
}

/** "Write to … or contact your Relationship Manager." + "Your Relationship Manager: {name}" when assigned. */
function deskIntro(c: Concierge, rm: RelationshipManagerView | null | undefined): string {
  const mail = supportEmailOf(c);
  const rmName = str(rm?.name);
  const rmL = rmLines(rm);
  return `<div style="${txt(13, 19, K.text, "padding-bottom:6px;")}">Write to <a href="mailto:${e(mail)}" style="color:${K.accent};font-weight:bold;text-decoration:none;">${e(mail)}</a> or contact your Relationship Manager.</div>
      ${rmName ? `<div data-block="rm" style="${txt(13, 19, K.text, "padding:2px 0 4px 0;")}">Your Relationship Manager: <b>${e(rmName)}</b>${rmL.length ? `<br/>${rmL.map((l) => `<a href="${e(l.href)}" style="color:${K.text};text-decoration:none;white-space:nowrap;">${e(l.value)}</a>`).join(" &middot; ")}` : ""}</div>` : ""}`;
}

function contactUs(view: BookingEmailView, ctx: RenderContext): string {
  const cards: string[] = [];
  cards.push(contactCard("PlumTrips travel desk", deskLines(ctx.concierge), deskIntro(ctx.concierge, ctx.relationshipManager)));
  if (view.kind === "flight") {
    for (const a of airlineSupportFor(view.legs, ctx.airlineContacts)) {
      const l = lines(phoneLine("Phone", a.phone), emailLine(a.email), webLine(a.website));
      if (l.length) cards.push(contactCard(`${str(a.name) || str(a.code)} support`, l));
    }
  }
  if (view.kind === "hotel") {
    const l = lines(phoneLine("Phone", view.hotel.phone), emailLine(view.hotel.email));
    if (l.length) cards.push(contactCard(view.hotel.name, l));
  }
  const grid = cards.length === 1
    ? cards[0]
    : `${T({ w: "100%" })}${Array.from({ length: Math.ceil(cards.length / 2) }, (_, r) => {
        const pair = cards.slice(r * 2, r * 2 + 2);
        return `<tr>${pair
          .map((c, i) => `<td class="stack contact-c" valign="top" width="50%" height="100%" style="height:100%;padding:${r ? 12 : 0}px ${i ? 0 : 6}px 0 ${i ? 6 : 0}px;">${c}</td>`)
          .join("")}${pair.length === 1 ? `<td class="stack contact-c" width="50%" style="padding:0;">&nbsp;</td>` : ""}</tr>`;
      }).join("")}</table>`;
  return `<tr><td style="height:26px;font-size:0;line-height:0;">&nbsp;</td></tr>
<tr><td bgcolor="${K.peach}" class="px" style="background:${K.peach};padding:22px 28px;">
  <div style="font-family:${SERIF};font-size:19px;line-height:25px;font-weight:bold;color:${K.text};">Contact us</div>
  <div style="${txt(13, 19, K.muted, "padding:4px 0 12px 0;")}">Questions about this booking? We are here to help.</div>
  ${cards.length ? grid : ""}
</td></tr>`;
}

export const FOOTER_NOTE = "This is an automated email. For help, contact our travel desk using the details above, or simply reply to this email.";

function finePrint(ctx: RenderContext, year: number): string {
  const sent = `Sent to ${ctx.sentTo.join(", ")}${ctx.cc.length ? ` · CC: ${ctx.cc.join(", ")}` : ""}`;
  return `<tr><td class="px" style="padding:14px 28px 20px 28px;">
  <div style="${txt(12, 18, K.text, "padding-bottom:6px;")}">${e(FOOTER_NOTE)}</div>
  <div style="${txt(12, 18, K.muted, "word-break:break-word;")}">${e(sent)}</div>
  <div style="${txt(11, 17, "#8A97AB", "padding-top:4px;")}">&copy; ${year} PlumTrips &middot; ${TAGLINE}</div>
</td></tr>`;
}

/** The card: fluid, at most 800px wide (Outlook desktop: a fixed 800px table). */
export const EMAIL_WIDTH = 800;
/** Phones: at 599px and below cards stack; from 600px the desktop layout (5 packing icons a row, contacts side by side). */
export const PHONE_MAX = 599;

const EXTRA_STYLE = `
  @media screen and (max-width:${PHONE_MAX}px){
    .hdr-tag{text-align:left!important;padding-top:10px!important;}
    .icon-cell{padding:12px 0 0 0!important;}
    .strip-c{border-left:0!important;padding:10px 18px 0 18px!important;}
    .btn-cell{padding:0 0 10px 0!important;}
    .btn{display:block!important;width:100%!important;}
    .promo-c{margin:0 0 12px 0!important;}
    .promo-gap{display:none!important;}
    .promo-pic{width:100%!important;}
    .promo-img{max-width:100%!important;}
    .promo-img1{border-radius:10px 10px 0 0!important;}
    .promo-txt{padding:12px 14px 14px 14px!important;}
    .route-code{font-size:22px!important;}
    .contact-c{padding:0 0 12px 0!important;height:auto!important;}
    .pk-grid{width:100%!important;}
    .pk-c{display:inline-block!important;width:31%!important;box-sizing:border-box;}
    .pk-pad{display:none!important;}
    .nowrap{white-space:nowrap!important;}
  }
`;

/* ───────────────────────── render ───────────────────────── */

export type RenderedBookingEmail = { subject: string; html: string; text: string };

export function renderBookingEmail(view: BookingEmailView, ctx: RenderContext): RenderedBookingEmail {
  const year = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric" }).format(ctx.now ?? new Date()));
  const subject = subjectOf(view);
  const card = view.kind === "flight"
    ? view.legs.map((l, i) => flightCard(l, i, view.legs.length, view.isTest)).join("\n")
    : view.kind === "hotel" ? hotelCard(view.hotel) : serviceCard(view);
  const rows = [
    header(),
    hero(view, httpsOnly(ctx.heroUrl)),
    overlapCard(card),
    travellers(view),
    documents(ctx.documents),
    buttons(view),
    extras(view),
    promos(ctx.promos, view.kind),
    view.kind === "flight" && isIndiaDomestic(view.legs) ? digiYatra(ctx.digiyatraLogoUrl ?? digiYatraLogoUrl()) : "",
    view.kind === "flight" ? packingRules() : "",
    view.kind === "flight" || view.kind === "hotel" ? importantInfo(view.kind) : "",
    contactUs(view, ctx),
    finePrint(ctx, year),
  ].filter(Boolean).join("\n");
  const preheader = view.kind === "flight"
    ? `${routeOf(view.legs)} · ${view.legs[0]?.date || ""} · your e-ticket is attached`
    : view.kind === "hotel"
      ? `${view.hotel.name} · ${view.hotel.checkIn} · your voucher is attached`
      : `${view.title} · your booking documents are attached`;
  const html = renderEmailShell({ title: subject, preheader, extraStyle: EXTRA_STYLE, width: EMAIL_WIDTH, fluid: true, phoneMax: PHONE_MAX }, rows);
  return { subject, html, text: plainText(view, ctx) };
}

/** The plain-text alternative: the same facts, no price. */
export function plainText(view: BookingEmailView, ctx: RenderContext): string {
  const L: string[] = [];
  L.push("PLUMTRIPS — Your Corporate Travel Partner", TAGLINE, "");
  L.push(view.isTest ? "TEST BOOKING — NOT VALID FOR TRAVEL" : view.kind === "flight" ? "FLIGHT CONFIRMATION" : view.kind === "hotel" ? "HOTEL CONFIRMATION" : "BOOKING CONFIRMATION");
  L.push(view.kind === "flight" ? "Your Flight is Confirmed!" : view.kind === "hotel" ? "Your Stay is Confirmed!" : `Your ${view.title} is Confirmed!`);
  L.push(`Hi ${view.greetingName || "there"}, your ${view.kind === "flight" ? "e-ticket is" : view.kind === "hotel" ? "hotel voucher is" : "booking documents are"} attached to this email.`, "");
  if (view.kind === "flight") {
    view.legs.forEach((l, i) => {
      if (view.legs.length > 1) L.push(`Flight ${i + 1} of ${view.legs.length}`);
      const sub = [l.aircraft, l.cabin].filter(Boolean).join(" · ");
      L.push([l.airline, l.flightNo].filter(Boolean).join(" · ") + (sub ? ` (${sub})` : ""));
      const at = (p: Endpoint, d: string, t: string) => [[p.code, p.city, p.terminal ? `(${p.terminal})` : ""].filter(Boolean).join(" "), [d, t].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
      L.push(at(l.origin, l.date, l.departTime));
      L.push(`→ ${at(l.destination, l.arriveDate || l.date, l.arriveTime)}`);
      if (l.duration || l.stops) L.push([l.duration, l.stops].filter(Boolean).join(" · "));
      const ids = [l.bookingId ? `Booking ID: ${l.bookingId}` : "", l.pnr ? `Airline PNR: ${l.pnr}` : ""].filter(Boolean).join(" · ");
      if (ids) L.push(ids);
      for (const t of l.travellers) L.push(`${t.name} (${t.paxType})${t.seat ? ` · Seat ${t.seat}` : ""}${t.meal ? ` · Meal ${t.meal}` : ""}`);
      L.push("");
    });
  } else if (view.kind === "hotel") {
    const h = view.hotel;
    L.push(h.name + (h.stars ? ` (${h.stars}-star)` : ""), h.address, `Map: ${h.mapUrl}`);
    if (h.checkIn) L.push(`Check-in: ${h.checkIn}${h.checkInTime ? `, ${h.checkInTime}` : ""}`);
    if (h.checkOut) L.push(`Check-out: ${h.checkOut}${h.checkOutTime ? `, ${h.checkOutTime}` : ""}`);
    if (h.nights) L.push(`Duration: ${h.nights} night${h.nights > 1 ? "s" : ""}`);
    if (h.room) L.push(`Room: ${h.room}${h.roomCount > 1 ? ` × ${h.roomCount}` : ""}`);
    if (h.inclusions.length) L.push(`Inclusions: ${h.inclusions.join(", ")}`);
    L.push([h.bookingId ? `Booking ID: ${h.bookingId}` : "", h.confirmationNo ? `Hotel confirmation no.: ${h.confirmationNo}` : "", `Status: ${h.status}`].filter(Boolean).join(" · "));
    if (h.guests.length) L.push(`Guests: ${h.guests.map((g) => g.name).join(", ")}`);
    L.push(`Meal plan: ${h.mealPlan || "Room only"}${h.wifi ? " · Wi-Fi included" : ""}`);
    L.push(h.refundable === false ? "Cancellation: Non-refundable" : h.freeCancelUntil ? `Free cancellation until ${h.freeCancelUntil}` : "Cancellation: as per hotel policy");
    L.push("");
  } else {
    L.push(view.title);
    if (view.bookingRef) L.push(`Booking ID: ${view.bookingRef}`);
    for (const [k, v] of view.details) L.push(`${k}: ${v}`);
    if (view.travellers.length) L.push(`Travellers: ${view.travellers.join(", ")}`);
    L.push("");
  }
  if (ctx.documents.length) {
    L.push("Your travel documents (attached):");
    for (const d of ctx.documents) L.push(`- ${d}`);
    L.push("");
  }
  L.push(`View booking: ${view.links.view}`);
  if (view.kind === "flight") {
    const w = view.legs.find((l) => l.webCheckInUrl)?.webCheckInUrl;
    if (w) L.push(`Web check-in: ${w}`);
    const l = view.legs[0];
    L.push("", `Check-in bag: ${l?.baggageCheckIn || "As per fare"} · Cabin bag: ${l?.baggageCabin || "As per fare"}`);
    L.push("Web check-in opens 48 h before departure · Reach the airport 2 h before (3 h international)");
  } else if (view.kind === "hotel") L.push(`Get directions: ${view.hotel.mapUrl}`);
  L.push("");
  const promoList = (ctx.promos ?? []).slice(0, 2).map((p, i) => ({ p, slot: p?.slot ?? i + 1 })).filter((x) => x.p && str(x.p.headline));
  if (promoList.length) L.push("OFFERS FOR YOU");
  for (const { p, slot } of promoList) {
    const link = promoLink(p!.linkUrl, promoCampaign(view.kind), slot);
    L.push(str(p!.headline).slice(0, PROMO_LIMITS.headline), ...(str(p!.text) ? [str(p!.text).slice(0, PROMO_LIMITS.text)] : []), ...(link ? [link] : []), "");
  }
  if (view.kind === "flight") {
    if (isIndiaDomestic(view.legs)) {
      L.push("SKIP THE QUEUES WITH DIGIYATRA", "Flying within India? Register once on the DigiYatra app, link this booking, and pass airport entry, security and boarding with a quick face scan.", `Know more: ${DIGIYATRA_URL}`, "");
    }
    L.push("PACKING RULES", `Not allowed on the aircraft: ${PACKING_NOT_ALLOWED.map((x) => x.label).join(", ")}.`, `Carry in hand baggage only: ${PACKING_HAND_ONLY.map((x) => x.label).join(", ")}.`, "");
  }
  if (view.kind === "flight" || view.kind === "hotel") {
    L.push(`IMPORTANT INFORMATION — ${view.kind === "flight" ? "For a smooth journey" : "For a smooth stay"}`);
    for (const p of importantPoints(view.kind)) L.push(`- ${p.text}${p.link ? ` ${p.link.label}: ${p.link.url}` : ""}`);
    L.push("");
  }
  L.push("CONTACT US");
  L.push("PlumTrips travel desk", `Write to ${supportEmailOf(ctx.concierge)} or contact your Relationship Manager.`);
  if (str(ctx.relationshipManager?.name)) {
    L.push(`Your Relationship Manager: ${str(ctx.relationshipManager!.name)}`, ...rmLines(ctx.relationshipManager).map((l) => `${l.label}: ${l.value}`));
  }
  L.push(...deskLines(ctx.concierge).map((l) => `${l.label}: ${l.value}`), "");
  if (view.kind === "flight") {
    for (const a of airlineSupportFor(view.legs, ctx.airlineContacts)) {
      const l = lines(phoneLine("Phone", a.phone), emailLine(a.email), webLine(a.website));
      if (l.length) L.push(`${str(a.name) || str(a.code)} support`, ...l.map((x) => `${x.label}: ${x.value}`), "");
    }
  }
  if (view.kind === "hotel") {
    const l = lines(phoneLine("Phone", view.hotel.phone), emailLine(view.hotel.email));
    if (l.length) L.push(view.hotel.name, ...l.map((x) => `${x.label}: ${x.value}`), "");
  }
  L.push("", FOOTER_NOTE);
  L.push("", `Sent to ${ctx.sentTo.join(", ")}${ctx.cc.length ? ` · CC: ${ctx.cc.join(", ")}` : ""}`);
  return L.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n").trim() + "\n";
}
