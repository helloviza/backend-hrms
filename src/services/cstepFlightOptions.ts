// apps/backend/src/services/cstepFlightOptions.ts
//
// CSTEP flight-options loop (2026-12-21) — the parts that are not route
// plumbing:
//
//   (searchCstepFlights lives in cstepFlightSearch.ts — it loads the SBT
//   supplier modules, so routes import it lazily.)
//   searchCstepFlights   one one-way search for one direction of a CSTEP
//                        case: TBO and Bonton in parallel (each only when the
//                        supplier is on for the workspace), priced with the
//                        workspace's SBT flight margin like the SBT search,
//                        trimmed to what an option needs. The live SBT search
//                        route is not touched: this calls the same services.
//   signOption /         every search result carries an HMAC of its fields,
//   verifyOption         so a sent option keeps source TBO/BONTON only when
//                        it is exactly what the search returned; anything
//                        else is stored as MANUAL.
//   compareBooking       acknowledged option vs the booked FLIGHT line.
//
// Nothing here books, holds or quotes a fare for booking: a search fare is
// indicative — live fares move before the Desk books.
import crypto from "crypto";
import { env } from "../config/env.js";

type AnyObj = Record<string, any>;

export type FlightDirection = "ONWARD" | "RETURN";
export type FlightOptionSource = "TBO" | "BONTON" | "MANUAL";

/** One flight as the Desk sees it in search results and as it is stored on the case. */
export interface FlightOptionInput {
  direction: FlightDirection;
  airline?: string;
  airlineCode?: string;
  flightNo: string;
  fromCode?: string;
  toCode?: string;
  fromCity?: string;
  toCity?: string;
  date?: string;
  depTime?: string;
  arrTime?: string;
  stops?: number;
  durationMin?: number;
  fare?: number;
  currency?: string;
  source: FlightOptionSource;
}

export interface SignedFlightOption extends FlightOptionInput {
  /** HMAC over the option's fields — proof it came from this search. */
  sig: string;
}

/* ── normalising ─────────────────────────────────────────────────────── */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const hhmm = (iso: unknown): string | undefined => {
  const m = /T(\d{2}:\d{2})/.exec(String(iso || ""));
  return m ? m[1] : undefined;
};
const day = (iso: unknown): string | undefined => {
  const s = String(iso || "").slice(0, 10);
  return DAY.test(s) ? s : undefined;
};

/** "6e 2341", "6E-2341", "6E2341" → "6E2341" — for comparing, never for display. */
export function normFlightNo(s: unknown): string {
  return String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** A TBO-shaped one-way result → the option fields (null if it has no segments). */
export function optionFromTboResult(r: AnyObj, direction: FlightDirection, source: "TBO" | "BONTON"): FlightOptionInput | null {
  const segs: AnyObj[] = Array.isArray(r?.Segments)
    ? (r.Segments as any[]).flatMap((x: any) => (Array.isArray(x) ? x : [x])).filter(Boolean)
    : [];
  if (!segs.length) return null;
  const first = segs[0];
  const last = segs[segs.length - 1];
  const flightNos = segs.map((s) => {
    const code = String(s?.Airline?.AirlineCode || "").trim();
    const no = String(s?.Airline?.FlightNumber || "").trim();
    // TBO gives "2341" or "6E-2341" depending on the supplier.
    return no && code && !normFlightNo(no).startsWith(normFlightNo(code)) ? `${code}-${no}` : no || code;
  });
  const fare = Number(r?.Fare?.OfferedFare ?? r?.Fare?.PublishedFare ?? r?.Fare?.TotalFare);
  const dep = first?.Origin?.DepTime;
  const arr = last?.Destination?.ArrTime;
  const depMs = Date.parse(String(dep || ""));
  const arrMs = Date.parse(String(arr || ""));
  const opt: FlightOptionInput = {
    direction,
    airline: String(first?.Airline?.AirlineName || "").trim() || undefined,
    airlineCode: String(first?.Airline?.AirlineCode || "").trim() || undefined,
    flightNo: flightNos.filter(Boolean).join(" / "),
    fromCode: String(first?.Origin?.Airport?.AirportCode || "").trim() || undefined,
    toCode: String(last?.Destination?.Airport?.AirportCode || "").trim() || undefined,
    fromCity: String(first?.Origin?.Airport?.CityName || "").trim() || undefined,
    toCity: String(last?.Destination?.Airport?.CityName || "").trim() || undefined,
    date: day(dep),
    depTime: hhmm(dep),
    arrTime: hhmm(arr),
    stops: segs.length - 1,
    durationMin: Number.isFinite(depMs) && Number.isFinite(arrMs) && arrMs > depMs ? Math.round((arrMs - depMs) / 60000) : undefined,
    fare: Number.isFinite(fare) && fare > 0 ? Math.round(fare) : undefined,
    currency: String(r?.Fare?.Currency || "INR").toUpperCase(),
    source,
  };
  return opt.flightNo ? opt : null;
}

/* ── signing ─────────────────────────────────────────────────────────── */

const SIGNED_FIELDS: Array<keyof FlightOptionInput> = [
  "direction", "airline", "airlineCode", "flightNo", "fromCode", "toCode", "fromCity", "toCity",
  "date", "depTime", "arrTime", "stops", "durationMin", "fare", "currency", "source",
];

function canonical(o: AnyObj): string {
  return JSON.stringify(SIGNED_FIELDS.map((k) => (o[k] === undefined || o[k] === null ? null : o[k])));
}

const secret = () => `cstep-flight-options:${env.JWT_SECRET}`;

/** Signed per case, so a result can't be replayed onto another case. */
export function signOption(o: FlightOptionInput, caseId: string): SignedFlightOption {
  const sig = crypto.createHmac("sha256", secret()).update(`${caseId}|${canonical(o)}`).digest("hex").slice(0, 32);
  return { ...o, sig };
}

export function verifyOption(o: AnyObj, caseId: string): boolean {
  if (!o || typeof o.sig !== "string" || (o.source !== "TBO" && o.source !== "BONTON")) return false;
  const want = signOption(o as FlightOptionInput, caseId).sig;
  const a = Buffer.from(want);
  const b = Buffer.from(o.sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ── manual options ──────────────────────────────────────────────────── */

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Clean one option the Desk sent. Returns the stored shape, or an error. */
export function cleanSentOption(o: AnyObj, caseId: string): { ok: true; option: FlightOptionInput & { fareIndicative: true } } | { ok: false; error: string } {
  const direction = o?.direction === "RETURN" ? "RETURN" : o?.direction === "ONWARD" ? "ONWARD" : null;
  if (!direction) return { ok: false, error: "Each option needs a direction (ONWARD or RETURN)" };
  const str = (v: unknown, max = 80) => (typeof v === "string" ? v.trim().slice(0, max) : "") || undefined;
  const flightNo = str(o?.flightNo, 40);
  if (!flightNo) return { ok: false, error: "Each option needs a flight number" };
  const date = str(o?.date, 10);
  if (date && !DAY.test(date)) return { ok: false, error: `Flight ${flightNo}: the date must be YYYY-MM-DD` };
  for (const k of ["depTime", "arrTime"] as const) {
    const v = str(o?.[k], 5);
    if (v && !HHMM.test(v)) return { ok: false, error: `Flight ${flightNo}: times must be HH:MM` };
  }
  const fare = o?.fare === undefined || o?.fare === null || o?.fare === "" ? undefined : Number(o.fare);
  if (fare !== undefined && (!Number.isFinite(fare) || fare < 0)) return { ok: false, error: `Flight ${flightNo}: the fare must be a positive number` };
  const fromSearch = verifyOption(o, caseId);
  const option: FlightOptionInput & { fareIndicative: true } = {
    direction,
    airline: str(o?.airline),
    airlineCode: str(o?.airlineCode, 3)?.toUpperCase(),
    flightNo,
    fromCode: str(o?.fromCode, 3)?.toUpperCase(),
    toCode: str(o?.toCode, 3)?.toUpperCase(),
    fromCity: str(o?.fromCity),
    toCity: str(o?.toCity),
    date,
    depTime: str(o?.depTime, 5),
    arrTime: str(o?.arrTime, 5),
    stops: fromSearch && Number.isFinite(Number(o?.stops)) ? Number(o.stops) : undefined,
    durationMin: fromSearch && Number.isFinite(Number(o?.durationMin)) ? Number(o.durationMin) : undefined,
    fare: fare === undefined ? undefined : Math.round(fare),
    currency: (str(o?.currency, 3) || "INR").toUpperCase(),
    // A search result keeps its supplier only if it is untouched; an edited
    // or hand-typed flight is the Desk's own entry.
    source: fromSearch ? (o.source as "TBO" | "BONTON") : "MANUAL",
    fareIndicative: true,
  };
  return { ok: true, option };
}

/* ── acknowledged vs booked ──────────────────────────────────────────── */

/** A fare this much above the acknowledged one is a material change. */
export const MATERIAL_FARE_RISE = 0.1;

export interface BookingComparison {
  direction: FlightDirection;
  ackOptionId?: any;
  ackFlightNo?: string;
  ackFare?: number;
  bookedLineId?: any;
  bookedFlightNo?: string;
  bookedFare?: number;
  flightDeviates: boolean;
  fareDeviates: boolean;
  material: boolean;
}

/**
 * The acknowledged option against the FLIGHT line booked for that direction
 * (undefined line = nothing booked that way). A line with no flight number
 * recorded cannot be matched, so it counts as a different flight.
 */
export function compareBooking(ack: AnyObj, line: AnyObj | undefined): BookingComparison {
  const ackFare = Number(ack?.fare) > 0 ? Number(ack.fare) : undefined;
  const bookedFare = line && Number(line.amount) > 0 ? Number(line.amount) : undefined;
  const bookedFlightNo = line?.flightNo ? String(line.flightNo) : undefined;
  const flightDeviates = !line || normFlightNo(bookedFlightNo) !== normFlightNo(ack?.flightNo);
  const fareDeviates = ackFare !== undefined && bookedFare !== undefined ? Math.round(ackFare) !== Math.round(bookedFare) : false;
  const fareRiseMaterial = ackFare !== undefined && bookedFare !== undefined && bookedFare >= ackFare * (1 + MATERIAL_FARE_RISE);
  return {
    direction: ack.direction,
    ackOptionId: ack._id,
    ackFlightNo: ack.flightNo,
    ackFare,
    bookedLineId: line?._id,
    bookedFlightNo,
    bookedFare,
    flightDeviates,
    fareDeviates,
    material: flightDeviates || fareRiseMaterial,
  };
}

const inr = (n?: number) => (n === undefined ? "—" : `₹${Math.round(n).toLocaleString("en-IN")}`);

/** "Onward: 6E-2341 → AI-864 · fare ₹4,300 → ₹6,300" — the audit / email line. */
export function comparisonLine(c: BookingComparison): string {
  const dir = c.direction === "RETURN" ? "Return" : "Onward";
  if (!c.bookedLineId) return `${dir}: acknowledged ${c.ackFlightNo} — no flight booked for this direction`;
  const flight = c.flightDeviates ? `${c.ackFlightNo} → ${c.bookedFlightNo || "flight not recorded"}` : `${c.ackFlightNo} as acknowledged`;
  const fare = c.fareDeviates ? ` · fare ${inr(c.ackFare)} → ${inr(c.bookedFare)}` : "";
  return `${dir}: ${flight}${fare}`;
}

/** "Onward: 6E-2341 IndiGo 06:00→08:15, ₹4,300" — the acknowledgement line. */
export function pickLine(o: AnyObj): string {
  const dir = o.direction === "RETURN" ? "Return" : "Onward";
  const times = o.depTime ? ` ${o.depTime}${o.arrTime ? `→${o.arrTime}` : ""}` : "";
  return `${dir}: ${o.flightNo}${o.airline ? ` ${o.airline}` : ""}${o.date ? ` on ${o.date}` : ""}${times}${o.fare ? `, ${inr(o.fare)} (indicative)` : ""}`;
}

/* ── search pre-fill ──────────────────────────────────────────────────── */

export interface FlightSearchLeg {
  fromCity?: string;
  toCity?: string;
  date?: string;
}
export interface FlightSearchDefaults {
  onward: FlightSearchLeg;
  return: FlightSearchLeg | null;
  /** Where the trip's start (onward From / return To) came from. */
  originSource: "REQUEST" | "TRAVELLER_BASE" | "NONE";
}

const txt = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const samePlace = (a?: string, b?: string) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * The Desk's search, pre-filled from the request (2026-12-21 fix). The form
 * never requires a station's "From", so the trip's start is the request's
 * own first From when filled, else the traveller's base
 * (TravellerProfile.workLocation — the same "traveller location" Tally
 * uses), else blank for the Desk to pick. Onward = start → first stop;
 * return = last destination → start (a last row that already comes home is
 * itself the return), on the request's return date — the same reading as
 * the seeded arrangement lines (requestTripHops). An international request
 * names countries, not cities: the start is filled, the rest is the Desk's.
 */
export function flightSearchDefaults(doc: AnyObj, travellerBase?: string): FlightSearchDefaults {
  const base = txt(travellerBase);
  const departureDate = txt(doc?.departureDate);
  const returnDate = txt(doc?.returnDate);
  const stations = (Array.isArray(doc?.stations) ? doc.stations : [])
    .map((s: AnyObj) => ({ from: txt(s?.from), to: txt(s?.to) }))
    .filter((s: { from?: string; to?: string }) => s.from || s.to);

  if (doc?.type !== "INTERNATIONAL" && stations.length) {
    const own = stations[0].from;
    const home = own || base;
    const originSource = own ? "REQUEST" : base ? "TRAVELLER_BASE" : "NONE";
    const last = stations[stations.length - 1];
    const endsHome = stations.length > 1 && samePlace(last.to, home);
    const firstStop = stations[0].to;
    const ret: FlightSearchLeg | null = returnDate
      ? endsHome
        ? { fromCity: last.from || stations[stations.length - 2]?.to, toCity: last.to, date: returnDate }
        : { fromCity: last.to || last.from, toCity: home, date: returnDate }
      : null;
    return { onward: { fromCity: home, toCity: firstStop, date: departureDate }, return: ret, originSource };
  }
  return {
    onward: { fromCity: base, date: departureDate },
    return: returnDate ? { toCity: base, date: returnDate } : null,
    originSource: base ? "TRAVELLER_BASE" : "NONE",
  };
}
