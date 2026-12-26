// apps/backend/src/services/bookingEmails/template.ts
//
// The booking ticket / voucher email (docs/audits/booking-emails-plan.md
// §7.2) — the owner-approved design (2026-12-26). One layout for flights,
// hotels and other Manual Bookings, on the shared email shell
// (services/emailLayout.ts renderEmailShell: 600px nested tables, inline
// styles, no web fonts; every fact is live text, so it reads with images off).
// Sections, in order:
//
//   1. white header: PlumTrips logo (the orange plane mark is in it) left;
//      right "Your Corporate Travel Partner" ("Travel" orange) and
//      "Travel | Stay | Visa | MICE"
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
//   8. promo slots 1 + 2 side by side — nothing at all when empty
//   9. "PlumTrips Concierge": phone, email, WhatsApp (CompanySettings)
//  10. fine print: "Sent to … · CC: …"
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

/* ───────────────────────── view models (no amounts) ───────────────────────── */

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
  origin: { code: string; city: string };
  destination: { code: string; city: string };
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
};

export type PromoSlot = { headline: string; text?: string; imageUrl?: string; linkUrl?: string; linkLabel?: string };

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

/* ───────────────────────── flight builders ───────────────────────── */

function itineraryOf(raw: unknown): AnyObj | null {
  const r = raw as AnyObj | null | undefined;
  const fi = r?.Response?.Response?.FlightItinerary ?? r?.Response?.FlightItinerary ?? r?.FlightItinerary;
  return fi && typeof fi === "object" ? fi : null;
}

/** This leg's segments (TBO: a flat list, or one list per direction — the first). */
function segmentsOf(raw: unknown): AnyObj[] {
  const s = itineraryOf(raw)?.Segments;
  if (!Array.isArray(s) || !s.length) return [];
  return (Array.isArray(s[0]) ? s[0] : s).filter((x: unknown) => x && typeof x === "object");
}

/** Baggage as TBO stated it on the first segment. */
export function baggageOf(raw: unknown): { checkIn: string; cabin: string } {
  const first = segmentsOf(raw)[0];
  return { checkIn: str(first?.Baggage), cabin: str(first?.CabinBaggage) };
}

const minutesText = (m: number) => (m > 0 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`.replace(/^0h /, "") : "");

/** Journey time: the last segment's accumulated duration, else the segments' sum (+ ground time). */
export function durationOf(raw: unknown): string {
  const segs = segmentsOf(raw);
  if (!segs.length) return "";
  const acc = Number(segs[segs.length - 1]?.AccumulatedDuration);
  if (acc > 0) return minutesText(acc);
  const sum = segs.reduce((t, s) => t + (Number(s?.Duration) || 0) + (Number(s?.GroundTime) || 0), 0);
  return minutesText(sum);
}

export function stopsOf(raw: unknown): string {
  const n = segmentsOf(raw).length;
  if (!n) return "";
  return n === 1 ? "Non-stop" : `${n - 1} stop${n > 2 ? "s" : ""}`;
}

const CABINS: Record<string, string> = { "1": "", "2": "Economy", "3": "Premium Economy", "4": "Business", "5": "Premium Business", "6": "First" };
const cabinOf = (leg: AnyObj) => CABINS[str(leg.cabin ?? segmentsOf(leg.raw)[0]?.CabinClass)] ?? str(leg.cabinClass);

function paxOfRaw(raw: unknown, p: AnyObj): AnyObj | undefined {
  const people: AnyObj[] = itineraryOf(raw)?.Passenger ?? [];
  const key = (x: AnyObj) => `${str(x?.FirstName ?? x?.firstName)} ${str(x?.LastName ?? x?.lastName)}`.toLowerCase();
  return people.find((x) => key(x) === key(p));
}

/** A passenger's seat from the saved reply (SeatDynamic / Seat), matched by name, else null. */
export function seatOf(raw: unknown, p: AnyObj): string | null {
  const match = paxOfRaw(raw, p);
  const dyn = Array.isArray(match?.SeatDynamic) ? match!.SeatDynamic.map((s: AnyObj) => str(s?.Code)).filter(Boolean) : [];
  const seat = dyn.length ? dyn.join(", ") : str(match?.Seat?.Code);
  return seat || null;
}

/** A passenger's meal — its description only (a meal row also carries a price; never read). */
export function mealOf(raw: unknown, p: AnyObj): string | null {
  const match = paxOfRaw(raw, p);
  const rows: AnyObj[] = Array.isArray(match?.MealDynamic) ? match!.MealDynamic : match?.Meal ? [match.Meal] : [];
  const names = rows
    .map((m) => str(m?.AirlineDescription) || str(m?.Description))
    .filter((d) => d && !/^no\s?meal$/i.test(d) && !/\d/.test(d));
  return names.length ? [...new Set(names)].join(", ") : null;
}

const PAX_TYPES: Record<string, string> = { "1": "Adult", "2": "Child", "3": "Infant", adult: "Adult", child: "Child", infant: "Infant" };
const paxTypeOf = (v: unknown) => PAX_TYPES[str(v).toLowerCase()] || "Adult";
const personName = (p: AnyObj) => [p?.title, p?.firstName, p?.lastName].map(str).filter(Boolean).join(" ");

/** Every leg of a flight trip → the email view. */
export function flightEmailViewOf(legs: AnyObj[], opts: { frontendOrigin: string }): FlightEmailView {
  const ordered = orderLegs(legs);
  const first = ordered[0] || {};
  const pax: AnyObj[] = Array.isArray(first.passengers) ? first.passengers : [];
  const lead = pax.find((p) => p?.isLead) ?? pax[0];
  return {
    kind: "flight",
    bookingRef: str(first.bookingId) || str(first.pnr),
    greetingName: str(lead?.firstName),
    isTest: ordered.some((l) => isTestBooking(l)),
    links: { view: `${opts.frontendOrigin}/sbt/flights/bookings`, download: `${opts.frontendOrigin}/sbt/flights/bookings` },
    legs: ordered.map((l) => {
      const dep = wallClock(l.departureTime);
      const arr = wallClock(l.arrivalTime);
      const code = str(l.airlineCode).toUpperCase();
      const number = str(l.flightNumber).replace(new RegExp(`^${code}\\s*`, "i"), "");
      const flightNo = [code, number].filter(Boolean).join(" ");
      const bag = baggageOf(l.raw);
      return {
        pnr: str(l.pnr),
        bookingId: str(l.bookingId),
        status: str(l.status) || "CONFIRMED",
        airline: str(l.airlineName),
        airlineCode: code,
        flightNo,
        aircraft: str(segmentsOf(l.raw)[0]?.Craft),
        cabin: cabinOf(l),
        origin: { code: str(l.origin?.code), city: str(l.origin?.city) },
        destination: { code: str(l.destination?.code), city: str(l.destination?.city) },
        date: dep.date,
        departTime: dep.time,
        arriveTime: arr.time,
        arriveDate: arr.date && arr.date !== dep.date ? arr.date : "",
        duration: durationOf(l.raw),
        stops: stopsOf(l.raw),
        baggageCheckIn: bag.checkIn,
        baggageCabin: bag.cabin,
        travellers: (Array.isArray(l.passengers) ? l.passengers : []).map((p: AnyObj) => ({
          name: personName(p),
          paxType: paxTypeOf(p.paxType),
          seat: seatOf(l.raw, p),
          meal: mealOf(l.raw, p),
        })),
        webCheckInUrl: webCheckInUrl(l.airlineName, flightNo || l.flightNumber, l.pnr),
      };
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
    const name = [g?.Title, g?.FirstName, g?.LastName].map(str).filter(Boolean).join(" ");
    if (!name || seen.has(name)) continue;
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
    greetingName: str(ordered[0]?.FirstName),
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
    },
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
 * A Manual Booking → the email view: FLIGHT* / DUMMY_FLIGHT → flight legs
 * (from itinerary.legs, else the flat fields), HOTEL* / DUMMY_HOTEL → the
 * hotel block, anything else → a service card. Never a price field.
 */
export function manualEmailViewOf(mb: AnyObj, opts: { frontendOrigin: string }): BookingEmailView {
  const type = str(mb.type).toUpperCase();
  const it: AnyObj = mb.itinerary || {};
  const pax: AnyObj[] = Array.isArray(mb.passengers) ? mb.passengers : [];
  const names = pax.map((p) => str(p?.name)).filter(Boolean);
  const common: Common = {
    bookingRef: str(mb.bookingRef),
    greetingName: (names[0] || "").split(/\s+/)[0] || "",
    isTest: false,
    links: { view: `${opts.frontendOrigin}/profile/customer`, download: `${opts.frontendOrigin}/profile/customer` },
  };
  const status = str(mb.status).toUpperCase();
  const confirmed = !status || status === "CONFIRMED" || status === "INVOICED";
  if (type.startsWith("FLIGHT") || type === "DUMMY_FLIGHT") {
    const legs: AnyObj[] = Array.isArray(it.legs) && it.legs.length
      ? it.legs
      : [{ origin: it.origin, destination: it.destination, flightNo: it.flightNo, airline: it.airline, departDate: mb.travelDate }];
    return {
      ...common,
      kind: "flight",
      legs: legs.map((l) => {
        const fn = str(l.flightNo);
        const code = (fn.match(/^([A-Z0-9]{2})\s?\d/i)?.[1] || "").toUpperCase();
        return {
          pnr: "",
          bookingId: str(mb.bookingRef),
          status: confirmed ? "CONFIRMED" : status,
          airline: str(l.airline),
          airlineCode: code,
          flightNo: fn,
          aircraft: "",
          cabin: str(l.cabinClass),
          origin: { code: str(l.origin), city: "" },
          destination: { code: str(l.destination), city: "" },
          date: dateOnly(l.departDate),
          departTime: str(l.departTime),
          arriveTime: str(l.arriveTime),
          arriveDate: l.arriveDate && dateOnly(l.arriveDate) !== dateOnly(l.departDate) ? dateOnly(l.arriveDate) : "",
          duration: "",
          stops: "",
          baggageCheckIn: "",
          baggageCabin: "",
          travellers: names.map((n) => ({ name: n, paxType: "Adult", seat: null, meal: null })),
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
    return `${test}Your e-ticket — ${routeOf(view.legs)} — PNR ${pnrs || "pending"}`;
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

/** A row of icon + label + value cells; empty values print "—". Stacks on phones. */
function iconRow(cells: Array<{ icon: string; label: string; value: string; html?: string }>): string {
  const w = Math.floor(100 / cells.length);
  return `${T({ w: "100%", extra: `style="border-top:1px solid ${K.line};"` })}<tr>${cells
    .map((c, i) => `<td class="stack icon-cell" valign="top" width="${w}%" style="padding:14px ${i === cells.length - 1 ? 0 : 10}px 0 0;">
        ${T()}<tr><td valign="top" style="padding:1px 8px 0 0;">${icon(c.icon)}</td><td valign="top">
          ${label(c.label)}
          <div style="${txt(14, 20, K.text, "font-weight:bold;word-break:break-word;")}">${c.html ?? e(c.value || "—")}</div>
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
  name.replace(/^(mr|mrs|ms|miss|mstr|dr)\.?\s+/i, "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";

/* ───────────────────────── sections ───────────────────────── */

function header(): string {
  return `<tr><td bgcolor="${K.white}" class="px" style="background:${K.white};padding:20px 28px 18px 28px;border-bottom:1px solid ${K.line};">
  ${T({ w: "100%" })}<tr>
    <td valign="middle" class="stack">
      <img src="${e(asset("logo.png"))}" width="150" height="48" alt="PlumTrips" style="display:block;width:150px;height:48px;border:0;${txt(22, 48, K.navy, "font-weight:bold;")}" />
    </td>
    <td valign="middle" align="right" class="stack hdr-tag" style="${txt(14, 19, K.text, "font-weight:bold;")}">
      Your Corporate <span style="color:${K.accent};">Travel</span> Partner
      <div style="${txt(12, 17, K.muted, "font-weight:normal;padding-top:3px;")}">Travel | Stay | Visa | MICE</div>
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
  const subline = `${view.greetingName ? `Hi ${view.greetingName}, your` : "Your"} ${doc} attached to this email.`;
  // The photo: an <img> in a navy cell (blocked images → solid navy); the
  // left-to-right fade is a CSS mask where supported, a plain photo elsewhere.
  const fade = "linear-gradient(90deg,rgba(0,0,0,.15) 0%,rgba(0,0,0,.7) 35%,#000 70%)";
  const photo = heroUrl
    ? `<tr><td bgcolor="${K.navy}" style="background:${K.navy};font-size:0;line-height:0;">
    <img src="${e(heroUrl)}" width="600" alt="" class="hero-img" style="display:block;width:100%;max-width:600px;height:auto;border:0;-webkit-mask-image:${fade};mask-image:${fade};" />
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
  const end = (code: string, city: string, date: string, time: string, align: "left" | "right") => `<td class="route-end" valign="top" width="34%" align="${align}" style="font-family:${FONT};">
      <div class="route-code" style="${txt(26, 30, K.text, "font-weight:bold;letter-spacing:.5px;")}">${e(code || "—")}</div>
      <div style="${txt(13, 18, K.muted)}">${e(city)}</div>
      <div style="${txt(12, 17, K.muted, "padding-top:6px;")}">${e(date)}</div>
      <div style="${txt(18, 24, K.navy, "font-weight:bold;")}">${e(time || "—")}</div>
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
      ${end(l.origin.code, l.origin.city, l.date, l.departTime, "left")}
      <td valign="middle" width="32%" align="center" style="padding:0 6px;">
        ${T({ w: "100%" })}<tr>
          <td style="border-top:2px dotted #B8C4D6;font-size:0;line-height:0;">&nbsp;</td>
          <td width="26" align="center" style="${txt(18, 18, K.accent, "padding:0 4px;")}">&#9992;</td>
          <td style="border-top:2px dotted #B8C4D6;font-size:0;line-height:0;">&nbsp;</td>
        </tr></table>
        ${meta ? `<div style="padding-top:8px;">${pill(e(meta), K.soft, K.navy, "text-transform:none;letter-spacing:0;")}</div>` : ""}
      </td>
      ${end(l.destination.code, l.destination.city, l.arriveDate || l.date, l.arriveTime, "right")}
    </tr></table>
    ${iconRow([
      { icon: "i-note.png", label: "Booking ID", value: l.bookingId },
      { icon: "s-flight.png", label: "Airline PNR", value: l.pnr },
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
  const when = (d: string, t: string) => `${e(d || "—")}${t ? `<div style="${txt(12, 17, K.muted, "font-weight:normal;")}">${e(t)}</div>` : ""}`;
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
      { icon: "i-note.png", label: "Booking ID", value: h.bookingId },
      { icon: "i-note.png", label: "Hotel Confirmation No.", value: h.confirmationNo },
      { icon: "i-help.png", label: "Status", value: "", html: statusHtml },
    ])}`);
}

function serviceCard(v: ServiceEmailView): string {
  return cardBox(`<div style="font-family:${SERIF};font-size:21px;line-height:27px;font-weight:bold;color:${K.text};">${e(v.title)}</div>
    ${v.bookingRef ? `<div style="${txt(13, 19, K.muted, "padding-top:2px;")}">Booking ID <b style="color:${K.text};">${e(v.bookingRef)}</b></div>` : ""}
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
 * The promo image box: the same width and height in both slots, the picture
 * cropped to fill it, centred (object-fit), with explicit width / height
 * attributes so clients that ignore CSS still lay out two equal cards.
 */
export const PROMO_IMAGE = { width: 264, height: 150 } as const;

/** One promo card (P2); a slot with no headline renders nothing. */
export function promoSlot(p: PromoSlot | null | undefined): string {
  if (!p || !str(p.headline)) return "";
  const { width: w, height: h } = PROMO_IMAGE;
  const img = httpsOnly(p.imageUrl)
    ? `<img src="${e(p.imageUrl!)}" width="${w}" height="${h}" alt="${e(p.headline)}" style="display:block;width:100%;max-width:${w}px;height:${h}px;object-fit:cover;object-position:center;border:0;border-radius:10px 10px 0 0;" />`
    : "";
  const cta = /^https?:\/\//i.test(str(p.linkUrl))
    ? `<div style="padding-top:8px;"><a href="${e(p.linkUrl!)}" style="${txt(13, 18, K.accent, "font-weight:bold;text-decoration:none;")}">${e(p.linkLabel || "Find out more")}&nbsp;&rarr;</a></div>`
    : "";
  return `${T({ w: "100%", extra: `data-block="promo" height="100%" style="height:100%;border:1px solid ${K.line};border-radius:10px;border-collapse:separate;"` })}
      ${img ? `<tr><td height="${h}" style="height:${h}px;line-height:0;font-size:0;overflow:hidden;border-radius:10px 10px 0 0;">${img}</td></tr>` : ""}
      <tr><td valign="top" style="padding:12px 14px;">
        <div style="${txt(14, 19, K.text, "font-weight:bold;")}">${e(p.headline)}</div>
        ${str(p.text) ? `<div style="${txt(13, 18, K.muted, "padding-top:3px;")}">${e(p.text!)}</div>` : ""}
        ${cta}
      </td></tr>
    </table>`;
}

function promos(list: Array<PromoSlot | null | undefined> | undefined): string {
  const cards = (list ?? []).slice(0, 2).map(promoSlot).filter(Boolean);
  if (!cards.length) return "";
  if (cards.length === 1) return row(cards[0]!);
  return row(`${T({ w: "100%" })}<tr>
      <td class="stack promo-c" valign="top" width="50%" height="100%" style="padding-right:8px;height:100%;">${cards[0]}</td>
      <td class="stack promo-c" valign="top" width="50%" height="100%" style="padding-left:8px;height:100%;">${cards[1]}</td>
    </tr></table>`);
}

const digits = (s: string) => s.replace(/[^\d]/g, "");

function concierge(c: Concierge): string {
  const line = (lbl: string, value: string, href: string) =>
    `<tr><td style="padding:3px 12px 3px 0;${txt(13, 19, K.muted, "white-space:nowrap;")}">${e(lbl)}</td><td style="padding:3px 0;${txt(14, 19, K.text, "font-weight:bold;")}"><a href="${e(href)}" style="color:${K.text};text-decoration:none;">${e(value)}</a></td></tr>`;
  return `<tr><td style="height:26px;font-size:0;line-height:0;">&nbsp;</td></tr>
<tr><td bgcolor="${K.peach}" class="px" style="background:${K.peach};padding:22px 28px;">
  <div style="font-family:${SERIF};font-size:19px;line-height:25px;font-weight:bold;color:${K.text};">PlumTrips Concierge</div>
  <div style="${txt(13, 19, K.muted, "padding:4px 0 10px 0;")}">Questions about this booking? Reply to this email or reach our travel desk.</div>
  ${T()}
    ${c.phone && digits(c.phone).length >= 6 ? line("Phone", c.phone, `tel:${c.phone.replace(/[^\d+]/g, "")}`) : ""}
    ${c.email ? line("Email", c.email, `mailto:${c.email}`) : ""}
    ${c.whatsapp && digits(c.whatsapp).length >= 6 ? line("WhatsApp", c.whatsapp, `https://wa.me/${digits(c.whatsapp)}`) : ""}
  </table>
</td></tr>`;
}

function finePrint(ctx: RenderContext, year: number): string {
  const sent = `Sent to ${ctx.sentTo.join(", ")}${ctx.cc.length ? ` · CC: ${ctx.cc.join(", ")}` : ""}`;
  return `<tr><td class="px" style="padding:14px 28px 20px 28px;">
  <div style="${txt(12, 18, K.muted, "word-break:break-word;")}">${e(sent)}</div>
  <div style="${txt(11, 17, "#8A97AB", "padding-top:4px;")}">&copy; ${year} PlumTrips &middot; Travel | Stay | Visa | MICE</div>
</td></tr>`;
}

const EXTRA_STYLE = `
  @media screen and (max-width:620px){
    .hdr-tag{text-align:left!important;padding-top:10px!important;}
    .icon-cell{padding:12px 0 0 0!important;}
    .strip-c{border-left:0!important;padding:10px 18px 0 18px!important;}
    .btn-cell{padding:0 0 10px 0!important;}
    .btn{display:block!important;width:100%!important;}
    .promo-c{padding:0 0 12px 0!important;}
    .route-code{font-size:22px!important;}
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
    promos(ctx.promos),
    concierge(ctx.concierge),
    finePrint(ctx, year),
  ].filter(Boolean).join("\n");
  const preheader = view.kind === "flight"
    ? `${routeOf(view.legs)} · ${view.legs[0]?.date || ""} · your e-ticket is attached`
    : view.kind === "hotel"
      ? `${view.hotel.name} · ${view.hotel.checkIn} · your voucher is attached`
      : `${view.title} · your booking documents are attached`;
  const html = renderEmailShell({ title: subject, preheader, extraStyle: EXTRA_STYLE }, rows);
  return { subject, html, text: plainText(view, ctx) };
}

/** The plain-text alternative: the same facts, no price. */
export function plainText(view: BookingEmailView, ctx: RenderContext): string {
  const L: string[] = [];
  L.push("PLUMTRIPS — Your Corporate Travel Partner", "Travel | Stay | Visa | MICE", "");
  L.push(view.isTest ? "TEST BOOKING — NOT VALID FOR TRAVEL" : view.kind === "flight" ? "FLIGHT CONFIRMATION" : view.kind === "hotel" ? "HOTEL CONFIRMATION" : "BOOKING CONFIRMATION");
  L.push(view.kind === "flight" ? "Your Flight is Confirmed!" : view.kind === "hotel" ? "Your Stay is Confirmed!" : `Your ${view.title} is Confirmed!`);
  L.push(`${view.greetingName ? `Hi ${view.greetingName}, your` : "Your"} ${view.kind === "flight" ? "e-ticket is" : view.kind === "hotel" ? "hotel voucher is" : "booking documents are"} attached to this email.`, "");
  if (view.kind === "flight") {
    view.legs.forEach((l, i) => {
      if (view.legs.length > 1) L.push(`Flight ${i + 1} of ${view.legs.length}`);
      const sub = [l.aircraft, l.cabin].filter(Boolean).join(" · ");
      L.push([l.airline, l.flightNo].filter(Boolean).join(" · ") + (sub ? ` (${sub})` : ""));
      L.push(`${l.origin.code} ${l.origin.city} · ${l.date} ${l.departTime}`.trim());
      L.push(`→ ${l.destination.code} ${l.destination.city} · ${l.arriveDate || l.date} ${l.arriveTime}`.trim());
      if (l.duration || l.stops) L.push([l.duration, l.stops].filter(Boolean).join(" · "));
      L.push(`Booking ID: ${l.bookingId || "—"} · Airline PNR: ${l.pnr || "—"}`);
      for (const t of l.travellers) L.push(`${t.name} (${t.paxType})${t.seat ? ` · Seat ${t.seat}` : ""}${t.meal ? ` · Meal ${t.meal}` : ""}`);
      L.push("");
    });
  } else if (view.kind === "hotel") {
    const h = view.hotel;
    L.push(h.name + (h.stars ? ` (${h.stars}-star)` : ""), h.address, `Map: ${h.mapUrl}`);
    L.push(`Check-in: ${h.checkIn}${h.checkInTime ? `, ${h.checkInTime}` : ""}`);
    L.push(`Check-out: ${h.checkOut}${h.checkOutTime ? `, ${h.checkOutTime}` : ""}`);
    if (h.nights) L.push(`Duration: ${h.nights} night${h.nights > 1 ? "s" : ""}`);
    if (h.room) L.push(`Room: ${h.room}${h.roomCount > 1 ? ` × ${h.roomCount}` : ""}`);
    if (h.inclusions.length) L.push(`Inclusions: ${h.inclusions.join(", ")}`);
    L.push(`Booking ID: ${h.bookingId || "—"} · Hotel confirmation no.: ${h.confirmationNo || "—"} · Status: ${h.status}`);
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
  for (const p of (ctx.promos ?? []).slice(0, 2)) {
    if (p && str(p.headline)) L.push(p.headline, ...(str(p.text) ? [p.text!] : []), ...(str(p.linkUrl) ? [p.linkUrl!] : []), "");
  }
  L.push("PlumTrips Concierge");
  if (ctx.concierge.phone) L.push(`Phone: ${ctx.concierge.phone}`);
  if (ctx.concierge.email) L.push(`Email: ${ctx.concierge.email}`);
  if (ctx.concierge.whatsapp) L.push(`WhatsApp: ${ctx.concierge.whatsapp}`);
  L.push("", `Sent to ${ctx.sentTo.join(", ")}${ctx.cc.length ? ` · CC: ${ctx.cc.join(", ")}` : ""}`);
  return L.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n").trim() + "\n";
}
