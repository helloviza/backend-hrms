import { getTBOToken, getTokenAcquiredAt, clearTBOToken } from "./tbo.auth.service.js";
import { assertSupplierWriteAllowed } from "./houseSbt.js";
import { recordFlightSearch } from "./sbtSessionAge.js";
import { logTBOCall } from "../utils/tboFileLogger.js";
import { noteBookingDispatched } from "./tboBookingDispatch.js";
import { writeFile, mkdir } from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ── NDC airline detection ──────────────────────────────────────────────────── */

const NDC_AIRLINE_CODES = new Set(["EK", "LH", "BA", "SQ", "WY", "EY", "GF"]);
// Note: AI can be GDS or NDC depending on fare — treat as NDC when IsNDC flag is true on the flight result

export function isNDCFlight(airlineCode: string, isNDCFlag?: boolean): boolean {
  return NDC_AIRLINE_CODES.has(airlineCode) || isNDCFlag === true;
}

/* ── TBO Response Types (additive — used for documentation & future typing) ── */

export interface TBOMiniFareRule {
  JourneyPoints?: string;
  Type?: string;
  From?: string;
  To?: string;
  Unit?: string;
  Details?: string;
  OnlineRefundAllowed?: boolean;
}

export interface TBOFareBreakdown {
  BaseFare?: number;
  Tax?: number;
  YQTax?: number;
  AdditionalTxnFeeOfrd?: number;
  AdditionalTxnFeePub?: number;
  PGCharge?: number;
  SupplierReissueCharges?: number;
  Currency?: string;
  PaxType?: number;
  PassengerCount?: number;
  TaxBreakUp?: Array<{ key: string; value: number }>;
}

export interface TBOFare {
  BaseFare: number;
  Tax: number;
  TotalFare: number;
  PublishedFare: number;
  OfferedFare?: number;
  Currency: string;
  PGCharge?: number;
  TotalBaggageCharges?: number;
  TotalMealCharges?: number;
  TotalSeatCharges?: number;
  TotalSpecialServiceCharges?: number;
  TaxBreakup?: Array<{ key: string; value: number }>;
}

export interface TBOSegment {
  Baggage?: string;
  CabinBaggage?: string;
  CabinClass?: number;
  Duration?: number;
  GroundTime?: number;
  Mile?: number;
  StopOver?: boolean;
  StopPoint?: string;
  NoOfSeatAvailable?: number;
  SupplierFareClass?: string | null;
  Remark?: string | null;
  FlightInfoIndex?: string;
  FareClassification?: { Type?: string };
  Airline: {
    AirlineCode: string;
    AirlineName: string;
    FlightNumber: string;
    FareClass?: string;
    OperatingCarrier?: string;
  };
  Origin: {
    DepTime: string;
    Airport: {
      AirportCode: string;
      AirportName?: string;
      Terminal?: string;
      CityCode?: string;
      CityName?: string;
      CountryCode?: string;
      CountryName?: string;
    };
  };
  Destination: {
    ArrTime: string;
    Airport: {
      AirportCode: string;
      AirportName?: string;
      Terminal?: string;
      CityCode?: string;
      CityName?: string;
      CountryCode?: string;
      CountryName?: string;
    };
  };
}

export interface TBOFlightResult {
  ResultIndex: string;
  IsLCC: boolean;
  // TBO sends IsRefundable on each result — there is no NonRefundable field on
  // the wire. Refundable only when IsRefundable === true; false/absent = non-refundable.
  IsRefundable?: boolean;
  Fare: TBOFare;
  FareBreakdown?: TBOFareBreakdown[];
  Segments: TBOSegment[][];
  IsPanRequiredAtBook?: boolean;
  IsPanRequiredAtTicket?: boolean;
  IsPassportRequiredAtBook?: boolean;
  IsPassportRequiredAtTicket?: boolean;
  IsPassportFullDetailRequiredAtBook?: boolean;
  GSTAllowed?: boolean;
  IsGSTMandatory?: boolean;
  FirstNameFormat?: string | null;
  LastNameFormat?: string | null;
  IsBookableIfSeatNotAvailable?: boolean;
  IsHoldAllowedWithSSR?: boolean;
  IsHoldMandatoryWithSSR?: boolean;
  ResultFareType?: string;
  ValidatingAirline?: string;
  AirlineCode?: string;
  FareClassification?: { Color?: string; Type?: string };
  SearchCombinationType?: number;
  IsTransitVisaRequired?: boolean;
  MiniFareRules?: TBOMiniFareRule[][];
}

/* ─────────────────────────────────────────────────────────────────────────── */

const FLIGHT_BASE =
  process.env.TBO_FLIGHT_BASE_URL ||
  "http://api.tektravels.com/BookingEngineService_Air/AirService.svc/rest";

// Production splits flight ops across two air hosts: a search-side host (Search,
// FareQuote, FareRule, SSR, PriceRBD, Calendar) and a booking-side host (Book,
// Ticket, GetBookingDetails, SendChangeRequest, GetCancellationCharges,
// ReleasePNR, TicketReIssue). UAT serves everything from one host. When
// TBO_FLIGHT_BOOKING_BASE_URL is unset we fall back to FLIGHT_BASE, so booking
// ops resolve to the exact same URL as search ops — behavior is identical to
// today (single-host UAT). The actual prod URL swap happens via env at cutover.
const FLIGHT_BOOKING_BASE = process.env.TBO_FLIGHT_BOOKING_BASE_URL || FLIGHT_BASE;


const TIMEOUT = Number(process.env.TBO_HTTP_TIMEOUT_MS || 300_000);

/**
 * Calls that create or change a booking. post() never sends one of these a
 * second time on its own: a repeat Ticket can book twice. And for a failed
 * Ticket, TBO has already ended the TraceId, so a repeat only comes back
 * "Your session (TraceId) is expired" (ErrorCode 5) and hides the real reason.
 * Incidents: 2026-12-17 and 2026-12-23, where IndiGo said "Request rejected. Try again in N
 * seconds" (ErrorCode 2) and the token-refresh resend reported ErrorCode 5.
 */
export const TBO_BOOKING_METHODS: ReadonlySet<string> = new Set([
  "Book", "Ticket", "SendChangeRequest", "ReleasePNRRequest", "TicketReIssue",
]);

/**
 * Is this TBO reply a genuine login (TokenId) problem, worth a new token?
 *   ErrorCode 6: invalid / expired TokenId.
 *   ErrorCode 2 is TBO's general "failed" code: an airline refusing a booking,
 *   "Invalid Request Id", "Booking failed", and only sometimes "Invalid
 *   TokenId" or rejected credentials. It counts only when its message says so.
 */
export function isTboLoginError(json: unknown): boolean {
  const err = (json as any)?.Response?.Error;
  const code = err?.ErrorCode;
  if (code === 6) return true;
  if (code !== 2) return false;
  const msg = String(err?.ErrorMessage || "");
  return /invalid\s*(token|credential)|token\s*(id)?\s*(is\s*)?(invalid|expired)|credentials?\s*(are\s*)?(invalid|rejected|incorrect)/i.test(msg);
}

async function post(path: string, body: object, _retried = false, base = FLIGHT_BASE, timeoutMs = TIMEOUT): Promise<unknown> {
  const method = path.replace(/^\//, ""); // "/FareQuote" → "FareQuote"
  const traceId = (body as any)?.TraceId || undefined;

  // The booking call goes out now: fulfilment may treat its TraceId as used (services/tboBookingDispatch.ts).
  if (TBO_BOOKING_METHODS.has(method)) noteBookingDispatched();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await res.text();
    if (rawText.startsWith("<") || rawText.startsWith("<?")) {
      throw new Error(`TBO returned XML instead of JSON (likely malformed request): ${rawText.slice(0, 300)}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(rawText);
    } catch {
      throw new Error(`TBO returned non-JSON response (HTTP ${res.status}): ${rawText.slice(0, 300)}`);
    }
    const durationMs = Date.now() - start;

    // Fire-and-forget file log — never awaited to avoid slowing the flow
    logTBOCall({ method, traceId, request: body, response: json, durationMs });

    // A genuine login error (isTboLoginError) on a read call (Search,
    // FareQuote, SSR, …): new token, one resend. A booking call is never
    // resent (TBO_BOOKING_METHODS): its reply goes back as it is. After a
    // login error the token is still cleared, so the next call logs in again.
    if (isTboLoginError(json) && !_retried) {
      const errCode = (json as any)?.Response?.Error?.ErrorCode;
      clearTBOToken();
      if (TBO_BOOKING_METHODS.has(method)) {
        console.warn(`[TBO] login error (ErrorCode ${errCode}) on ${method} — token cleared, booking call NOT resent`);
        return json;
      }
      console.warn(`[TBO] login error (ErrorCode ${errCode}) on ${method} — clearing token and retrying`);
      const freshToken = await getTBOToken({ forceRefresh: true });
      const retryBody = { ...body, TokenId: freshToken };
      return post(path, retryBody, true, base, timeoutMs);
    }

    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function searchFlights(params: {
  origin: string;
  destination: string;
  departDate: string;
  returnDate?: string;
  adults?: number;
  children?: number;
  infants?: number;
  JourneyType?: 1 | 2 | 3 | 4 | 5;
  cabinClass?: number;
  Sources?: string | null;
  SearchType?: number;
  Pnr?: string;
  BookingId?: string;
}) {
  const token = await getTBOToken();

  const endUserIp = process.env.TBO_EndUserIp || "1.1.1.1";

  const cabinClass = String(params.cabinClass ?? 1);
  const jt = params.JourneyType ?? 1;
  const isReturn = jt === 2 || jt === 5;

  // Outbound segment (always present)
  const segments: object[] = [
    {
      Origin: params.origin,
      Destination: params.destination,
      FlightCabinClass: cabinClass,
      PreferredDepartureTime: `${params.departDate}T00:00:00`,
      PreferredArrivalTime: `${params.departDate}T00:00:00`,
    },
  ];

  // Round-trip (JourneyType 2 or 5) requires a second segment with origin/destination swapped
  if (isReturn && params.returnDate) {
    segments.push({
      Origin: params.destination,
      Destination: params.origin,
      FlightCabinClass: cabinClass,
      PreferredDepartureTime: `${params.returnDate}T00:00:00`,
      PreferredArrivalTime: `${params.returnDate}T00:00:00`,
    });
  }

  const tboRequestBody: Record<string, unknown> = {
    EndUserIp: endUserIp,
    TokenId: token,
    AdultCount: String(params.adults ?? 1),
    ChildCount: String(params.children ?? 0),
    InfantCount: String(params.infants ?? 0),
    DirectFlight: "false",
    OneStopFlight: "false",
    JourneyType: String(jt),
    PreferredAirlines: null,
    Segments: segments,
    Sources: params.Sources ?? null,
  };
  // SearchType must be integer for TBO reissue search (not string)
  if (params.SearchType != null) {
    tboRequestBody.SearchType = Number(params.SearchType);
  }
  // TBO Search spells this field "Pnr" (not "PNR")
  if (params.Pnr) {
    tboRequestBody.Pnr = params.Pnr;
  }
  // Bookingid: TBO Search uses "Bookingid" (lowercase id), must be a positive integer
  if (params.BookingId) {
    const numericBookingId = Number(params.BookingId);
    if (Number.isFinite(numericBookingId) && numericBookingId > 0) {
      tboRequestBody.Bookingid = numericBookingId;
    }
  }
  if (tboRequestBody.SearchType) {
    console.log('[TBO RAW SEARCH BODY]', JSON.stringify(tboRequestBody, null, 2));
  }
  // The TraceId's session starts at this Search: stamped before the call, so
  // the recorded time is never later than TBO's (services/sbtSessionAge.ts).
  const searchedAt = new Date();
  const result = await post("/Search", tboRequestBody);
  await recordFlightSearch(result, searchedAt);
  return result;
}

export async function searchMultiCity(params: {
  segments: Array<{
    origin: string;
    destination: string;
    departDate: string;
    cabinClass?: number;
  }>;
  adults?: number;
  children?: number;
  infants?: number;
}) {
  const token = await getTBOToken();

  const endUserIp = process.env.TBO_EndUserIp || "1.1.1.1";

  const Segments = params.segments.map(seg => ({
    Origin: seg.origin,
    Destination: seg.destination,
    FlightCabinClass: String(seg.cabinClass ?? 2),
    PreferredDepartureTime: `${seg.departDate}T00:00:00`,
    PreferredArrivalTime: `${seg.departDate}T00:00:00`,
  }));

  const searchedAt = new Date();
  const result = await post("/Search", {
    EndUserIp: endUserIp,
    TokenId: token,
    AdultCount: String(params.adults ?? 1),
    ChildCount: String(params.children ?? 0),
    InfantCount: String(params.infants ?? 0),
    DirectFlight: "false",
    OneStopFlight: "false",
    JourneyType: "3",
    PreferredAirlines: null,
    Segments,
    Sources: null,
  });
  await recordFlightSearch(result, searchedAt);
  return result;
}

export async function getFareQuote(params: {
  TraceId: string;
  ResultIndex: string;
}) {
  const token = await getTBOToken();

  // ResultIndex may be comma-separated for Special Return (e.g. "OB3,IB7") — TBO handles natively
  return post("/FareQuote", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    TraceId: params.TraceId,
    ResultIndex: params.ResultIndex,
  });
}

export async function getPriceRBD(params: {
  TraceId: string;
  AdultCount: number;
  ChildCount: number;
  InfantCount: number;
  AirSearchResult: Array<{
    ResultIndex: string;
    Source: number;
    IsLCC: boolean;
    IsRefundable: boolean;
    AirlineRemark: string;
    Segments: Array<Array<{
      TripIndicator: number;
      SegmentIndicator: number;
      Airline: {
        AirlineCode: string;
        AirlineName: string;
        FlightNumber: string;
        FareClass: string;
        OperatingCarrier: string;
      };
    }>>;
  }>;
}) {
  const token = await getTBOToken();

  return post("/PriceRBD", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    TraceId: params.TraceId,
    AdultCount: params.AdultCount,
    ChildCount: params.ChildCount,
    InfantCount: params.InfantCount,
    AirSearchResult: params.AirSearchResult,
  });
}

export async function getFareRule(params: {
  TraceId: string;
  ResultIndex: string;
}) {
  const token = await getTBOToken();

  return post("/FareRule", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    TraceId: params.TraceId,
    ResultIndex: params.ResultIndex,
  });
}

export async function getSSR(params: {
  TraceId: string;
  ResultIndex: string;
}) {
  const token = await getTBOToken();

  return post("/SSR", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    TraceId: params.TraceId,
    ResultIndex: params.ResultIndex,
  });
}

export async function getCalendarFare(params: {
  origin: string;
  destination: string;
  month: string; // "YYYY-MM"
  cabinClass?: number;
}) {
  const token = await getTBOToken();

  // Clamp the from-date to today when the requested month is in the past
  const todayStr = new Date().toISOString().split("T")[0];
  const requestedFirst = `${params.month}-01`;
  const effectiveFromDate =
    requestedFirst < todayStr ? `${todayStr}T00:00:00` : `${requestedFirst}T00:00:00`;
  const firstDay = effectiveFromDate;
  const [yearStr, monthStr] = params.month.split("-");
  const lastDayDate = new Date(+yearStr, +monthStr, 0); // last day of month
  const lastDay = `${yearStr}-${monthStr}-${String(lastDayDate.getDate()).padStart(2, "0")}T00:00:00`;

  const payload = {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    JourneyType: "1",
    PreferredAirlines: null,
    Sources: null,
    Segments: [{
      Origin: params.origin.toUpperCase(),
      Destination: params.destination.toUpperCase(),
      FlightCabinClass: params.cabinClass || 1,
      PreferredDepartureTime: firstDay,
      PreferredArrivalTime: lastDay,
    }],
  };

  // Routes through the shared post() wrapper: inherits the ErrorCode-6 token
  // clear-and-retry, env-based host, XML/non-JSON guards, timeout/abort, and a
  // real per-request traceId — same as Search/FareQuote/SSR.
  const data = await post("/GetCalendarFare", payload);

  // Persist calendar fare log for Case 9 certification consolidation (fire-and-forget)
  const calDir = path.resolve(__dirname, "../logs/tbo/calendar");
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  mkdir(calDir, { recursive: true })
    .then(() => writeFile(
      path.join(calDir, `GetCalendarFare_${ts}.json`),
      JSON.stringify({ request: payload, response: data }, null, 2),
      "utf-8",
    ))
    .catch(() => { /* fire-and-forget — never break the response */ });

  return data;
}

/* ── TBO FlightNameValidation helpers ──────────────────────────────────────── */

function sanitizeName(name: string): string {
  if (!name) return "X";
  // Keep only letters, spaces, hyphens, apostrophes (strip digits & other chars)
  let clean = name.replace(/[^a-zA-Z\s\-']/g, "").trim();
  // Collapse multiple spaces/hyphens
  clean = clean.replace(/\s{2,}/g, " ").replace(/-{2,}/g, "-");
  // Truncate to 32 chars
  clean = clean.slice(0, 32).trim();
  return clean || "X";
}

function sanitizeTitle(title: string): string {
  const titleMap: Record<string, string> = {
    "MR": "Mr", "MRS": "Mrs", "MS": "Ms", "MISS": "Miss",
    "MSTR": "Mstr", "MASTER": "Master", "DR": "DR",
    "CHD": "CHD", "MST": "MST", "PROF": "PROF", "INF": "Inf",
  };
  const upper = (title || "Mr").toUpperCase();
  return titleMap[upper] || "Mr";
}

/** A passenger detail the booking form got wrong — the booking cannot go to TBO. */
export class PassengerDetailsError extends Error {
  code = "PASSENGER_DETAILS_INVALID";
}

export const LEAD_PHONE_REQUIRED = "Valid 10-digit phone number is required for lead passenger";

/** The last 10 digits of a phone number (+91, spaces, dashes are fine), or "" when it has fewer. */
export function tenDigitPhone(raw: unknown): string {
  const digits = String(raw ?? "").replace(/\D/g, "").slice(-10);
  return digits.length === 10 ? digits : "";
}

/** The passenger TBO treats as lead: the first IsLeadPax, else the first adult,
 *  else the first — the same rule as ticketLCC's "exactly one IsLeadPax" fix. */
export function leadPaxIndex<T>(list: T[], isLead: (p: T) => boolean, isAdult: (p: T) => boolean): number {
  const lead = list.findIndex(isLead);
  if (lead !== -1) return lead;
  const adult = list.findIndex(isAdult);
  return adult !== -1 ? adult : 0;
}

/**
 * ContactNo for every passenger. TBO wants one on each passenger; the booking
 * form asks only the lead. A passenger's own valid number is kept, one without
 * a valid number travels on the lead's. Only a missing / invalid LEAD number
 * fails. Options: `leadFallback` — another source of the lead's number (a
 * stored booking's contactPhone); `leadOptional` — no lead number is not an
 * error (an already-ticketed booking being reissued): passengers then keep
 * their own number, or "".
 */
export function paxContactNos<T>(
  list: T[],
  view: { phone: (p: T) => unknown; isLead: (p: T) => boolean; isAdult: (p: T) => boolean },
  opts: { leadFallback?: unknown; leadOptional?: boolean } = {},
): string[] {
  if (!list.length) return [];
  const li = leadPaxIndex(list, view.isLead, view.isAdult);
  const leadNo = tenDigitPhone(view.phone(list[li])) || tenDigitPhone(opts.leadFallback);
  if (!leadNo && !opts.leadOptional) throw new PassengerDetailsError(LEAD_PHONE_REQUIRED);
  return list.map((p, i) => (i === li ? leadNo : tenDigitPhone(view.phone(p)) || leadNo));
}

/** A TBO Book / Ticket passenger (ContactNo, IsLeadPax, PaxType). */
const TBO_PAX_VIEW = {
  phone: (p: any) => p?.ContactNo,
  isLead: (p: any) => p?.IsLeadPax === true,
  isAdult: (p: any) => (Number(p?.PaxType) || 1) === 1,
};

function sanitizeGender(raw: unknown, firstName: string, lastName: string): number {
  const g = Number(raw);
  if (g !== 1 && g !== 2) throw new PassengerDetailsError(`Gender is required for passenger: ${firstName} ${lastName.length < 2 ? "XX" : lastName}`);
  return g;
}

/* ── TBO pre-booking validation (seat/meal/PAN/passport) ─────────────── */
export function validateTBOBookingRequirements(
  fareResults: any,
  passengers: any[],
): string | null {
  // Seat mandatory (e.g. SpiceMax, Super6E)
  if (fareResults?.isseatmandatory && !passengers.some((p: any) => p.SeatDynamic?.length || p.SeatPreference?.length)) {
    return "Seat selection is mandatory for this fare type (e.g. SpiceMax/Super6E)";
  }
  // Meal mandatory
  if (fareResults?.ismealmandatory && !passengers.some((p: any) => p.MealDynamic?.length)) {
    return "Meal selection is mandatory for this fare type";
  }
  // PAN / Passport per passenger
  for (const pax of passengers) {
    const name = `${pax.FirstName || ""} ${pax.LastName || ""}`.trim();
    const paxType = Number(pax.PaxType) || 1;
    if (fareResults?.IsPanRequiredAtBook) {
      if (paxType === 1 && !pax.PAN) {
        return `PAN required for passenger: ${name}`;
      }
      if ((paxType === 2 || paxType === 3) && !pax.guardianDetails?.PAN) {
        return `Guardian PAN required for Child/Infant: ${name}`;
      }
    }
    if (fareResults?.IsPassportRequiredAtBook) {
      if (!pax.PassportNo && !(paxType !== 1 && pax.guardianDetails?.PassportNo)) {
        return `Passport required for passenger: ${name}`;
      }
    }
  }
  return null;
}

/* ── TBO pre-ticket validation (PAN/passport at ticket time) ───────────── */
export function validateTBOTicketRequirements(
  fareResults: any,
  passengers: any[],
): string | null {
  for (const pax of passengers) {
    const name = `${pax.FirstName || ""} ${pax.LastName || ""}`.trim();
    const paxType = Number(pax.PaxType) || 1;
    if (fareResults?.IsPanRequiredAtTicket) {
      if (paxType === 1 && !pax.PAN) {
        return `PAN required at ticketing for passenger: ${name}`;
      }
      if ((paxType === 2 || paxType === 3) && !pax.guardianDetails?.PAN) {
        return `Guardian PAN required at ticketing for Child/Infant: ${name}`;
      }
    }
    if (fareResults?.IsPassportRequiredAtTicket) {
      if (!pax.PassportNo && !(paxType !== 1 && pax.guardianDetails?.PassportNo)) {
        return `Passport required at ticketing for passenger: ${name}`;
      }
    }
  }
  return null;
}

/**
 * The passenger checks the checkout path already made before calling TBO, run
 * on one passenger list WITHOUT calling anything — so the checkout can make
 * them before any money moves (services/sbtFulfil.ts), also for TEST bookings,
 * whose simulated supplier never reaches the sanitizers:
 *   gender, child / infant DOB, the lead's phone, airline rules (bookFlight /
 *   ticketLCC); the FareQuote's Book-time seat / meal / PAN / passport rules
 *   (/book, /ticket-lcc) when `fareResults` is given; its ticket-time PAN /
 *   passport rules (/ticket-lcc only) when `ticketRules` is set.
 * One NEW check: a blank first / last name (the sanitizer would send "X" / "XX").
 * Returns the first problem, or null.
 */
export function flightPassengersProblem(
  passengers: unknown,
  ctx: { fareResults?: any; ticketRules?: boolean; airlineCode?: string; destinationCode?: string } = {},
): string | null {
  const list = (Array.isArray(passengers) ? passengers : []) as any[];
  if (!list.length) return "Passenger details are required";
  try {
    const sanitized = list.map((p: any, i: number) => {
      if (!String(p?.FirstName ?? "").trim()) throw new PassengerDetailsError(`Passenger ${i + 1}: First name is required`);
      if (!String(p?.LastName ?? "").trim()) throw new PassengerDetailsError(`Passenger ${i + 1}: Last name is required`);
      const firstName = sanitizeName(p.FirstName);
      const lastName = sanitizeName(p.LastName);
      const paxType = Number(p.PaxType) || 1;
      sanitizeGender(p.Gender, firstName, lastName);
      sanitizeDOB(p.DateOfBirth, paxType);
      return {
        FirstName: firstName,
        LastName: lastName.length < 2 ? "XX" : lastName,
        PaxType: paxType,
        PassportNo: p.PassportNo || "",
        CountryCode: p.CountryCode || "IN",
        CountryName: p.CountryName || "India",
      };
    });
    paxContactNos(list, TBO_PAX_VIEW);
    if (ctx.airlineCode) validateAirlineSpecific(ctx.airlineCode, sanitized, ctx.destinationCode || "");
  } catch (err: any) {
    return String(err?.message || err);
  }
  return validateTBOBookingRequirements(ctx.fareResults, list)
    || (ctx.ticketRules ? validateTBOTicketRequirements(ctx.fareResults, list) : null);
}

function sanitizePassportDate(dateStr: string | undefined): string {
  if (!dateStr) return "";
  // Already full ISO: "2028-06-15T00:00:00" or "2028-06-15"
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    return dateStr.split("T")[0] + "T00:00:00";
  }
  // Month-only "YYYY-MM": append "-01"
  if (/^\d{4}-\d{2}$/.test(dateStr)) {
    return dateStr + "-01T00:00:00";
  }
  return "";
}

function sanitizeDOB(dob: string | undefined, paxType: number): string {
  if (!dob || !dob.trim()) {
    if (paxType === 2) throw new Error("Date of birth is required for Child passengers");
    if (paxType === 3) throw new Error("Date of birth is required for Infant passengers");
    return "";
  }
  // Already ISO: "1990-01-01T00:00:00" or "1990-01-01"
  if (/^\d{4}-\d{2}-\d{2}/.test(dob)) {
    return dob.includes("T") ? dob : dob + "T00:00:00";
  }
  // DD/MM/YYYY → ISO
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(dob)) {
    const [day, month, year] = dob.split("/");
    return `${year}-${month}-${day}T00:00:00`;
  }
  // DD-MM-YYYY → ISO
  if (/^\d{2}-\d{2}-\d{4}$/.test(dob)) {
    const [day, month, year] = dob.split("-");
    return `${year}-${month}-${day}T00:00:00`;
  }
  // Unparseable DOB — hard-reject for child/infant, allow empty for adult
  if (paxType === 2) throw new Error("Invalid date of birth format for Child passenger");
  if (paxType === 3) throw new Error("Invalid date of birth format for Infant passenger");
  return "";
}

/* ── Airline-specific pre-booking validations ──────────────────────────────── */

const SPICEJET_GULF_DESTINATIONS = new Set(["DXB", "RUH", "SHJ"]);
const NEPAL_DESTINATIONS = new Set(["KTM"]);

function validateAirlineSpecific(
  airlineCode: string,
  passengers: Array<Record<string, any>>,
  destinationCode: string,
): void {
  const code = (airlineCode || "").toUpperCase();

  // AirAsia (I5 = AirAsia India, AK = AirAsia): first passenger must have CountryCode + CountryName
  if (code === "I5" || code === "AK") {
    const firstPax = passengers[0];
    if (firstPax && (!firstPax.CountryCode || !firstPax.CountryName)) {
      throw new Error("AirAsia requires CountryCode and CountryName for the first passenger");
    }
  }

  // SpiceJet (SG): FirstName and LastName must be distinct
  if (code === "SG") {
    for (const pax of passengers) {
      const first = (pax.FirstName || "").trim().toUpperCase();
      const last = (pax.LastName || "").trim().toUpperCase();
      if (first && last && first === last) {
        throw new Error(`SpiceJet requires First Name and Last Name to be different for passenger: ${pax.FirstName} ${pax.LastName}`);
      }
    }
  }

  const dest = (destinationCode || "").toUpperCase();

  // SpiceJet Gulf routes (Dubai/Riyadh/Sharjah): passport mandatory for all pax
  if (code === "SG" && SPICEJET_GULF_DESTINATIONS.has(dest)) {
    for (const pax of passengers) {
      if (!pax.PassportNo) {
        const name = `${pax.FirstName || ""} ${pax.LastName || ""}`.trim();
        throw new Error(`Passport is mandatory for SpiceJet Gulf route (${dest}) — missing for: ${name}`);
      }
    }
  }

  // SpiceJet/IndiGo to Nepal (KTM): passport mandatory for Adult + Child
  if ((code === "SG" || code === "6E") && NEPAL_DESTINATIONS.has(dest)) {
    for (const pax of passengers) {
      const paxType = Number(pax.PaxType) || 1;
      if ((paxType === 1 || paxType === 2) && !pax.PassportNo) {
        const name = `${pax.FirstName || ""} ${pax.LastName || ""}`.trim();
        throw new Error(`Passport is mandatory for ${code === "SG" ? "SpiceJet" : "IndiGo"} flights to Nepal — missing for: ${name}`);
      }
    }
  }
}

export async function bookFlight(params: {
  TraceId: string;
  ResultIndex: string;
  Passengers: Array<Record<string, any> & {
    guardianDetails?: {
      Title?: string;
      FirstName: string;
      LastName: string;
      PAN?: string;
      PassportNo?: string;
    };
  }>;
  isPassportFullDetailRequired?: boolean;
  isNDC?: boolean;
  airlineCode?: string;
  destinationCode?: string;
  IsGSTMandatory?: boolean;
  GSTCompanyInfo?: {
    GSTCompanyName: string;
    GSTCompanyAddress: string;
    GSTCompanyContactNumber: string;
    GSTCompanyEmail: string;
    GSTIN: string;
  };
  isCorporate?: boolean;
  corporatePAN?: string;
}) {
  assertSupplierWriteAllowed("bookFlight"); // services/houseSbt.ts — never inside a test booking
  if (!Array.isArray(params.Passengers) || params.Passengers.length === 0) {
    throw new Error("bookFlight: Passengers array is missing or empty");
  }

  // IsGSTMandatory is the stored FareQuote's (routes/sbt.flights.ts →
  // services/sbtQuote.ts applyQuoteGst, which already refused a missing GSTIN).
  // GST rides on the lead passenger (Book.aspx 5.7-5.11), so that is what this
  // last guard checks before TBO is called.
  if (params.IsGSTMandatory === true) {
    const gstPax: any[] = Array.isArray(params.Passengers) ? params.Passengers : [];
    const gstLead = gstPax.find((p: any) => p?.IsLeadPax) || gstPax[0];
    if (!String(gstLead?.GSTNumber ?? "").trim()) {
      throw new Error("GST company details are mandatory for this fare. Please provide your company GSTIN.");
    }
  }

  // CRITICAL: TBO requires the SAME TokenId across the entire
  // Search→PriceRBD→FareQuote→SSR→Book chain. Never force-refresh
  // here — use the same cached token that Search/FareQuote/SSR used.
  let token: string;
  try {
    token = await getTBOToken();
  } catch (tokenErr: any) {
    console.error("[BOOK TOKEN ERROR]", tokenErr?.message);
    throw tokenErr;
  }

  const tokenAcquiredAt = getTokenAcquiredAt();

  const leadPax = (params.Passengers as any[]).find((p: any) => p.IsLeadPax) || (params.Passengers as any[])[0];
  const leadEmail = leadPax?.Email || "";
  const needsPassportIssueDate = params.isPassportFullDetailRequired === true;
  const ndcMode = params.isNDC === true;

  // GDS Book: only the exact fields from the working Case1 request.
  // No Meal, Seat, SeatDynamic, MealDynamic, Baggage, or CellCountryCode.
  // NDC Book: adds CellCountryCode, email on every pax, dots stripped from names,
  // and full passport fields always sent.
  // ContactNo: a non-lead passenger without a number travels on the lead's.
  const contactNos = paxContactNos(params.Passengers as any[], TBO_PAX_VIEW);
  const sanitizedPassengers = (params.Passengers as any[]).map((p: any, i: number) => {
    const firstName = sanitizeName(p.FirstName);
    const lastName = sanitizeName(p.LastName);
    const paxType = Number(p.PaxType) || 1;

    const pax: Record<string, unknown> = {
      Title: sanitizeTitle(p.Title),
      FirstName: firstName,
      LastName: lastName.length < 2 ? "XX" : lastName,
      PaxType: paxType,
      DateOfBirth: sanitizeDOB(p.DateOfBirth, paxType),
      Gender: sanitizeGender(p.Gender, firstName, lastName),
      PassportNo: p.PassportNo || "",
      PassportExpiry: sanitizePassportDate(p.PassportExpiry),
      PassportIssueCountryCode: p.PassportIssueCountryCode || p.passportIssueCountry || "IN",
      Nationality: p.Nationality || "IN",
      AddressLine1: p.AddressLine1 || "India",
      AddressLine2: p.AddressLine2 || "",
      City: p.City || "Delhi",
      CountryCode: p.CountryCode || "IN",
      CountryName: p.CountryName || "India",
      ContactNo: contactNos[i],
      Email: ndcMode ? (p.Email || leadEmail) : leadEmail,
      IsLeadPax: p.IsLeadPax ?? false,
      FFAirlineCode: p.FFAirlineCode || null,
      FFNumber: p.FFNumber || "",
      GSTCompanyAddress: p.GSTCompanyAddress || "",
      GSTCompanyContactNumber: p.GSTCompanyContactNumber || "",
      GSTCompanyName: p.GSTCompanyName || "",
      GSTNumber: p.GSTNumber || "",
      GSTCompanyEmail: p.GSTCompanyEmail || "",
      Fare: {
        Currency: p.Fare?.Currency || "INR",
        BaseFare: Number(p.Fare?.BaseFare) || 0,
        Tax: Number(p.Fare?.Tax) || 0,
        YQTax: Number(p.Fare?.YQTax) || 0,
        AdditionalTxnFeeOfrd: Number(p.Fare?.AdditionalTxnFeeOfrd) || 0,
        AdditionalTxnFeePub: Number(p.Fare?.AdditionalTxnFeePub) || 0,
        PGCharge: 0,
        OtherCharges: Number(p.Fare?.OtherCharges) || 0,
        Discount: Number(p.Fare?.Discount) || 0,
        PublishedFare: Number(p.Fare?.PublishedFare) || 0,
        OfferedFare: Number(p.Fare?.OfferedFare) || 0,
        TdsOnCommission: Number(p.Fare?.TdsOnCommission) || 0,
        TdsOnPLB: Number(p.Fare?.TdsOnPLB) || 0,
        TdsOnIncentive: Number(p.Fare?.TdsOnIncentive) || 0,
        ServiceFee: Number(p.Fare?.ServiceFee) || 0,
        TransactionFee: Number(p.Fare?.TransactionFee) || 0,
        AirTransFee: Number(p.Fare?.AirTransFee) || 0,
        CommissionEarned: Number(p.Fare?.CommissionEarned) || 0,
        PLBEarned: Number(p.Fare?.PLBEarned) || 0,
        IncentiveEarned: Number(p.Fare?.IncentiveEarned) || 0,
      },
    };

    // NDC: CellCountryCode mandatory, full passport always sent
    if (ndcMode) {
      pax.CellCountryCode = "91";
      pax.PassportIssueDate = sanitizePassportDate(p.PassportIssueDate) || "2015-01-01T00:00:00";
    }

    if (needsPassportIssueDate && !ndcMode) {
      pax.PassportIssueDate = sanitizePassportDate(p.PassportIssueDate) || "2015-01-01T00:00:00";
    }

    // Infant title override — TBO requires "Mstr" for male, "Miss" for female
    if (paxType === 3) {
      pax.Title = pax.Gender === 1 ? "Mstr" : "Miss";
    }

    // GuardianDetails for Child/Infant passengers
    if ((paxType === 2 || paxType === 3) && p.guardianDetails) {
      pax.GuardianDetails = {
        Title: sanitizeTitle(p.guardianDetails.Title),
        FirstName: sanitizeName(p.guardianDetails.FirstName),
        LastName: sanitizeName(p.guardianDetails.LastName),
        ...(p.guardianDetails.PAN ? { PAN: p.guardianDetails.PAN } : {}),
        ...(p.guardianDetails.PassportNo ? { PassportNo: p.guardianDetails.PassportNo } : {}),
      };
    }

    return pax;
  });

  // Airline-specific validations (AirAsia, SpiceJet, etc.)
  if (params.airlineCode) {
    validateAirlineSpecific(params.airlineCode, sanitizedPassengers, params.destinationCode || "");
  }

  const payload: Record<string, unknown> = {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    TraceId: params.TraceId,
    ResultIndex: params.ResultIndex,
    Passengers: sanitizedPassengers,
    IsPriceChangeAccepted: false,
  };
  // No top-level GSTCompanyInfo — TBO's Book schema has no such node (Book.aspx:
  // GST is 5.7-5.11, inside Passengers[]). The five GST fields are read off each
  // passenger in the sanitizer above and are set on the lead pax by the frontend.
  if (params.isCorporate && params.corporatePAN) {
    payload.IsCorporate = true;
    payload.CorporatePAN = params.corporatePAN;
  }

  return post("/Book", payload, false, FLIGHT_BOOKING_BASE);
}

export async function ticketFlight(params: {
  TraceId: string;
  PNR: string;
  BookingId: number;
  /** Re-send with IsPriceChangeAccepted:true when TBO reports a fare change.
   *  Default OFF: a changed fare comes back marked `_priceChanged` and nothing
   *  is ticketed — the customer was charged the quoted fare. */
  acceptPriceChange?: boolean;
}) {
  assertSupplierWriteAllowed("ticketFlight"); // services/houseSbt.ts — never inside a test booking
  const token = await getTBOToken();

  const gdsPayload = {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    TraceId: params.TraceId,
    PNR: params.PNR,
    BookingId: params.BookingId,
  };
  // GDS Ticket requires only these 5 fields — NO Passengers array
  const gdsResult = await post("/Ticket", gdsPayload, false, FLIGHT_BOOKING_BASE) as any;

  // Auto-retry with IsPriceChangeAccepted if TBO signals price changed
  const gdsChanged = gdsResult?.Response?.IsPriceChanged === true
    || gdsResult?.Response?.Response?.IsPriceChanged === true;
  if (gdsChanged) {
    if (params.acceptPriceChange === true) {
      return post("/Ticket", { ...gdsPayload, IsPriceChangeAccepted: true }, false, FLIGHT_BOOKING_BASE);
    }
    return { ...gdsResult, _priceChanged: true };
  }
  return gdsResult;
}

/* ── SSR sanitizers — strip extra fields TBO rejects ──────────────────── */

function sanitizeMealDynamic(meals: any[]): any[] {
  if (!Array.isArray(meals)) return [];
  return meals.map((m: any) => ({
    AirlineCode: m.AirlineCode ?? "",
    FlightNumber: m.FlightNumber ?? "",
    WayType: m.WayType ?? 2,
    Code: m.Code ?? "",
    Description: Number(m.Description) || 2,
    AirlineDescription: m.AirlineDescription ?? "",
    Quantity: m.Quantity ?? 1,
    Currency: m.Currency ?? "INR",
    Price: Number(m.Price) || 0,
    Origin: m.Origin ?? "",
    Destination: m.Destination ?? "",
  }));
}

function sanitizeBaggage(bags: any[]): any[] {
  if (!Array.isArray(bags)) return [];
  return bags.map((b: any) => ({
    AirlineCode: b.AirlineCode ?? "",
    FlightNumber: b.FlightNumber ?? "",
    WayType: b.WayType ?? 2,
    Code: b.Code ?? "",
    Description: Number(b.Description) || 2,
    Weight: b.Weight ?? 0,
    Currency: b.Currency ?? "INR",
    Price: Number(b.Price) || 0,
    Origin: b.Origin ?? "",
    Destination: b.Destination ?? "",
  }));
}

/**
 * Sanitize a single seat object to TBO Ticket format fields.
 *
 * IMPORTANT: AvailablityType, Compartment, Deck are FORCED to 0 —
 * SSR returns different values (1, 1, 1) but the certified Ticket
 * request always uses 0 for these fields.
 *
 * SeatWayType is determined by segment position (passed via segIdx param):
 *   segment 0 (outbound) → 1, segment 1 (return) → 2.
 *
 * SeatNo must be the full combined value (e.g. "12A"), not just the letter.
 */
function sanitizeSeatObj(s: any): Record<string, any> {
  const rowNo = s.RowNo ?? (s.Code ? s.Code.replace(/[A-Z]/gi, "") : "");
  // SeatNo: if it already contains digits (e.g. "12A"), use as-is;
  // otherwise combine RowNo + SeatNo letter (e.g. "12" + "A" → "12A")
  const rawSeatNo = s.SeatNo ?? "";
  const alreadyCombined = rawSeatNo.length > 1 && /\d/.test(rawSeatNo);
  const seatNo = alreadyCombined ? rawSeatNo : `${rowNo}${rawSeatNo}` || s.Code || "";

  return {
    AirlineCode: s.AirlineCode ?? "",
    FlightNumber: s.FlightNumber ?? "",
    CraftType: s.CraftType ?? "",
    Origin: s.Origin ?? "",
    Destination: s.Destination ?? "",
    AvailablityType: s.AvailablityType ?? 0,
    Description: Number(s.Description) || 2,
    Code: s.Code ?? "",
    RowNo: rowNo,
    SeatNo: seatNo,
    SeatType: s.SeatType ?? 0,
    SeatWayType: s.SeatWayType ?? 2,
    Compartment: s.Compartment ?? 0,
    Deck: s.Deck ?? 0,
    Currency: s.Currency ?? "INR",
    Price: Number(s.Price) || 0,
  };
}

/**
 * Sanitize SeatDynamic — flatten to flat array of seat objects.
 *
 * TBO Ticket API expects SeatDynamic as a FLAT array of seat objects,
 * NOT the nested SegmentSeat → RowSeats → Seats format from SSR.
 *
 * Input may be:
 *   a) SSR nested format: [{ SegmentSeat: [{ RowSeats: [{ Seats: [...] }] }] }]
 *   b) Legacy WayType+Seat format: [{ WayType, Seat: [...] }]
 *   c) Already flat seat objects: [seatObj, ...]
 */
function sanitizeSeatDynamic(seats: any[]): any[] {
  if (!Array.isArray(seats) || seats.length === 0) return [];

  const result: any[] = [];

  for (const item of seats) {
    // (a) SSR nested: SegmentSeat → RowSeats → Seats
    if (item.SegmentSeat) {
      for (const segSeat of item.SegmentSeat) {
        for (const rowSeat of segSeat.RowSeats || []) {
          for (const seat of rowSeat.Seats || []) {
            result.push(sanitizeSeatObj(seat));
          }
        }
      }
    }
    // (b) Legacy WayType + Seat array
    else if (item.WayType !== undefined && Array.isArray(item.Seat)) {
      for (const s of item.Seat) {
        result.push(sanitizeSeatObj(s));
      }
    }
    // (c) Already a flat seat object
    else if (item.AirlineCode || item.Code) {
      result.push(sanitizeSeatObj(item));
    }
  }

  return result;
}

type OwnFlight = { airlineCode: string; flightNumbers: string[]; origin: string; destination: string };
const up = (v: unknown) => String(v ?? "").trim().toUpperCase();

/** The flight a Ticket call books, from what the request knows about it. */
export function ownFlightOf(params: {
  Segments?: unknown;
  legFlight?: { airlineCode?: string; flightNumber?: string; origin?: string; destination?: string };
  airlineCode?: string;
}): OwnFlight | null {
  const segs = (Array.isArray(params.Segments) ? (params.Segments as any[]).flat() : []).filter(Boolean) as any[];
  if (segs.length) {
    const first = segs[0];
    const last = segs[segs.length - 1];
    const flightNumbers = segs.map((s) => up(s?.Airline?.FlightNumber ?? s?.FlightNumber)).filter(Boolean);
    const origin = up(first?.Origin?.Airport?.AirportCode ?? first?.Origin);
    const destination = up(last?.Destination?.Airport?.AirportCode ?? last?.Destination);
    if (flightNumbers.length && origin && destination) {
      return { airlineCode: up(first?.Airline?.AirlineCode ?? first?.AirlineCode), flightNumbers, origin, destination };
    }
  }
  const lf = params.legFlight;
  if (lf && (lf.flightNumber || (lf.origin && lf.destination))) {
    return {
      airlineCode: up(lf.airlineCode || params.airlineCode),
      flightNumbers: lf.flightNumber ? [up(lf.flightNumber)] : [],
      origin: up(lf.origin), destination: up(lf.destination),
    };
  }
  return null;
}

/**
 * The entry a "NoMeal" placeholder is built from: one of this flight's own
 * (by flight number, else by route), or one built from the flight itself —
 * never another flight's entry. Every multi-leg checkout leg knows its flight
 * (legFlight). Only when nothing identifies the flight (a special return: one
 * Ticket for both directions; older direct calls) is the first entry used, as
 * before.
 */
export function noMealRefFor(rawMeals: any[], own: OwnFlight | null): any | null {
  const meals = (Array.isArray(rawMeals) ? rawMeals : []).filter((m) => m && typeof m === "object");
  if (!meals.length) return null;
  if (own) {
    const byNo = own.flightNumbers.length
      ? meals.find((m) => own.flightNumbers.includes(up(m.FlightNumber)))
      : undefined;
    if (byNo) return byNo;
    const byRoute = meals.find((m) => (up(m.Origin) && up(m.Origin) === own.origin) || (up(m.Destination) && up(m.Destination) === own.destination));
    if (byRoute && !(own.flightNumbers.length && up(byRoute.FlightNumber) && !own.flightNumbers.includes(up(byRoute.FlightNumber)))) {
      return byRoute;
    }
    // Ours is not in the list: build it from the flight itself.
    if (own.flightNumbers.length && own.origin && own.destination) {
      return { AirlineCode: own.airlineCode || meals[0].AirlineCode, FlightNumber: own.flightNumbers[0],
        WayType: meals[0].WayType, Origin: own.origin, Destination: own.destination };
    }
    return null;
  }
  return meals[0];
}

function buildNoMealPlaceholder(ref: any): object {
  return {
    AirlineCode: ref?.AirlineCode || "",
    FlightNumber: ref?.FlightNumber || "",
    WayType: ref?.WayType ?? 2,
    Code: "NoMeal",
    Description: 2,
    AirlineDescription: "",
    Quantity: 0,
    Currency: "INR",
    Price: 0,
    Origin: ref?.Origin || "",
    Destination: ref?.Destination || "",
  };
}

function buildNoSeatPlaceholder(ref: any): object {
  return {
    AirlineCode: ref?.AirlineCode || "",
    FlightNumber: ref?.FlightNumber || "",
    CraftType: ref?.CraftType || "",
    Origin: ref?.Origin || "",
    Destination: ref?.Destination || "",
    AvailablityType: 0,
    Description: 2,
    Code: "NoSeat",
    RowNo: "0",
    SeatNo: null,
    SeatType: 0,
    SeatWayType: ref?.WayType ?? 2,
    Compartment: 0,
    Deck: 0,
    Currency: "INR",
    Price: 0,
  };
}

export async function ticketLCC(params: {
  TraceId: string;
  ResultIndex: string;
  Passengers: Array<Record<string, any> & {
    guardianDetails?: {
      Title?: string;
      FirstName: string;
      LastName: string;
      PAN?: string;
      PassportNo?: string;
    };
  }>;
  IsPriceChangeAccepted?: boolean;
  /** See ticketFlight.acceptPriceChange — default OFF. */
  acceptPriceChange?: boolean;
  isNDC?: boolean;
  isInternational?: boolean;
  airlineCode?: string;
  destinationCode?: string;
  Segments?: Array<Array<{ Origin: { Airport: { CountryCode?: string } }; Destination: { Airport: { CountryCode?: string } } }>>;
  FreeBaggage?: Array<{ AirlineCode: string; FlightNumber: string; WayType: number; Code: string; Description: number; Weight: number; Currency: string; Price: number; Origin: string; Destination: string }>;
  IsGSTMandatory?: boolean;
  GSTCompanyInfo?: {
    GSTCompanyName: string;
    GSTCompanyAddress: string;
    GSTCompanyContactNumber: string;
    GSTCompanyEmail: string;
    GSTIN: string;
  };
  isCorporate?: boolean;
  corporatePAN?: string;
  /** This leg's own flight (multi-leg checkout, services/sbtLegAddOns.ts). Never sent to TBO. */
  legFlight?: { airlineCode?: string; flightNumber?: string; origin?: string; destination?: string };
}) {
  assertSupplierWriteAllowed("ticketLCC"); // services/houseSbt.ts — never inside a test booking
  // IsGSTMandatory is the stored FareQuote's (routes/sbt.flights.ts →
  // services/sbtQuote.ts applyQuoteGst, which already refused a missing GSTIN).
  // GST rides on the lead passenger (Book.aspx 5.7-5.11), so that is what this
  // last guard checks before TBO is called.
  if (params.IsGSTMandatory === true) {
    const gstPax: any[] = Array.isArray(params.Passengers) ? params.Passengers : [];
    const gstLead = gstPax.find((p: any) => p?.IsLeadPax) || gstPax[0];
    if (!String(gstLead?.GSTNumber ?? "").trim()) {
      throw new Error("GST company details are mandatory for this fare. Please provide your company GSTIN.");
    }
  }

  const token = await getTBOToken();

  const ndcMode = params.isNDC === true;
  const lccLeadPax = ndcMode
    ? ((params.Passengers as any[]).find((p: any) => p.IsLeadPax) || (params.Passengers as any[])[0])
    : null;
  const lccLeadEmail = lccLeadPax?.Email || "";

  // Derive international flag: explicit param, or check if any segment leaves/enters India
  const isInternational = params.isInternational ?? (
    Array.isArray(params.Segments) && params.Segments.some(journey =>
      journey.some(seg =>
        seg.Origin?.Airport?.CountryCode !== "IN" ||
        seg.Destination?.Airport?.CountryCode !== "IN"
      )
    )
  );

  // The flight this Ticket books: its quoted segments, else the checkout's leg
  // identity (services/sbtLegAddOns.ts); null when neither says.
  const ownFlight = ownFlightOf(params);

  // Sanitize passengers for TBO: ensure correct types, formats, and all required fields.
  // ContactNo: a non-lead passenger without a number travels on the lead's.
  const contactNos = paxContactNos(params.Passengers as any[], TBO_PAX_VIEW);
  const sanitizedPassengers = (params.Passengers as any[]).map((p: any, i: number) => {
    const firstName = sanitizeName(p.FirstName);
    const lastName = sanitizeName(p.LastName);
    const pax: Record<string, unknown> = {
      Title: sanitizeTitle(p.Title),
      FirstName: firstName,
      LastName: lastName.length < 2 ? "XX" : lastName,
      PaxType: Number(p.PaxType) || 1,
      DateOfBirth: sanitizeDOB(p.DateOfBirth, Number(p.PaxType) || 1),
      Gender: sanitizeGender(p.Gender, firstName, lastName),
      PassportNo: p.PassportNo || "",
      PassportExpiry: sanitizePassportDate(p.PassportExpiry),
      ContactNo: contactNos[i],
      Email: ndcMode ? (p.Email || lccLeadEmail) : (p.Email || ""),
      IsLeadPax: p.IsLeadPax ?? false,
      CountryCode: p.CountryCode || "IN",
      CountryName: p.CountryName || "India",
      Nationality: p.Nationality || "IN",
      City: p.City || "Delhi",
      AddressLine1: p.AddressLine1 || "India",
      AddressLine2: p.AddressLine2 || "",
      FFAirlineCode: p.FFAirlineCode || null,
      FFNumber: p.FFNumber || "",
      GSTCompanyAddress: p.GSTCompanyAddress || "",
      GSTCompanyContactNumber: p.GSTCompanyContactNumber || "",
      GSTCompanyName: p.GSTCompanyName || "",
      GSTNumber: p.GSTNumber || "",
      GSTCompanyEmail: p.GSTCompanyEmail || "",
      Fare: {
        Currency: p.Fare?.Currency || "INR",
        BaseFare: Number(p.Fare?.BaseFare) || 0,
        Tax: Number(p.Fare?.Tax) || 0,
        YQTax: Number(p.Fare?.YQTax) || 0,
        AdditionalTxnFeeOfrd: Number(p.Fare?.AdditionalTxnFeeOfrd) || 0,
        AdditionalTxnFeePub: Number(p.Fare?.AdditionalTxnFeePub) || 0,
        PGCharge: 0,
        OtherCharges: Number(p.Fare?.OtherCharges) || 0,
        Discount: Number(p.Fare?.Discount) || 0,
        PublishedFare: Number(p.Fare?.PublishedFare) || 0,
        OfferedFare: Number(p.Fare?.OfferedFare) || 0,
        TdsOnCommission: Number(p.Fare?.TdsOnCommission) || 0,
        TdsOnPLB: Number(p.Fare?.TdsOnPLB) || 0,
        TdsOnIncentive: Number(p.Fare?.TdsOnIncentive) || 0,
        ServiceFee: Number(p.Fare?.ServiceFee) || 0,
        TransactionFee: Number(p.Fare?.TransactionFee) || 0,
        AirTransFee: Number(p.Fare?.AirTransFee) || 0,
        CommissionEarned: Number(p.Fare?.CommissionEarned) || 0,
        PLBEarned: Number(p.Fare?.PLBEarned) || 0,
        IncentiveEarned: Number(p.Fare?.IncentiveEarned) || 0,
      },
    };

    // FIX 1: Infant title override — TBO requires "Mstr" for male, "Miss" for female
    if (pax.PaxType === 3) {
      pax.Title = pax.Gender === 1 ? "Mstr" : "Miss";
    }

    // GuardianDetails for Child/Infant passengers
    if ((pax.PaxType === 2 || pax.PaxType === 3) && p.guardianDetails) {
      pax.GuardianDetails = {
        Title: sanitizeTitle(p.guardianDetails.Title),
        FirstName: sanitizeName(p.guardianDetails.FirstName),
        LastName: sanitizeName(p.guardianDetails.LastName),
        ...(p.guardianDetails.PAN ? { PAN: p.guardianDetails.PAN } : {}),
        ...(p.guardianDetails.PassportNo ? { PassportNo: p.guardianDetails.PassportNo } : {}),
      };
    }

    // NDC: CellCountryCode mandatory, full passport always sent
    if (ndcMode) {
      pax.CellCountryCode = "91";
      pax.PassportIssueDate = sanitizePassportDate(p.PassportIssueDate) || "2015-01-01T00:00:00";
    }

    const MEAL_PLACEHOLDERS = ["", "nomeal", "no_meal", "none", "no meal preference"];
    const BAG_PLACEHOLDERS  = ["", "nobaggage", "no baggage", "no_baggage", "no extra baggage"];

    const rawMeals = Array.isArray(p.MealDynamic) ? p.MealDynamic : [];
    // Filter meals to only those matching the booked flight segments (prevents stale SSR data from
    // a different session/flight being sent to TBO, which causes "Invalid Meal" errors)
    const bookedFlightNumbers = params.Segments
      ? (params.Segments as any[][]).flat().map((s: any) => s.FlightNumber).filter(Boolean)
      : [];
    const validMeals = sanitizeMealDynamic(rawMeals).filter((m: any) =>
      m.Code && !MEAL_PLACEHOLDERS.includes(m.Code.toLowerCase()) && m.AirlineCode && m.FlightNumber
      && (bookedFlightNumbers.length === 0 || bookedFlightNumbers.includes(m.FlightNumber))
    );
    // "NoMeal" placeholder: for THIS ticket's own flight, never simply the first
    // entry — a round trip's return used to get the outbound's ("Invalid Meal
    // Data", then the retry found the TraceId expired; incident 2026-12-12).
    const mealRef = noMealRefFor(rawMeals, ownFlight);
    pax.MealDynamic = validMeals.length > 0
      ? validMeals
      : mealRef ? [buildNoMealPlaceholder(mealRef)] : [];

    // SeatDynamic: TBO Ticket expects nested SegmentSeat → RowSeats → Seats structure.
    // Input may arrive as nested (from SSR screen) or flat (from convertSeatPreferences in route).
    // Detect which format and handle accordingly — flat input was previously silently producing
    // [{ SegmentSeat: [] }] which TBO interpreted as "no seat selected".
    if (Array.isArray(p.SeatDynamic) && p.SeatDynamic.length > 0) {
      const firstItem = p.SeatDynamic[0];
      const isAlreadyNested = firstItem != null && "SegmentSeat" in firstItem;

      if (isAlreadyNested) {
        // Already in nested format — re-map to normalise field values
        pax.SeatDynamic = p.SeatDynamic.map((segSeatObj: any) => ({
          SegmentSeat: (segSeatObj.SegmentSeat || []).map((seg: any) => ({
            RowSeats: (seg.RowSeats || []).map((row: any) => ({
              Seats: (row.Seats || []).map((s: any) => {
                const rowNo = String(s.RowNo ?? "");
                const rawSeatNo = s.SeatNo ?? "";
                const alreadyCombined = rawSeatNo.length > 1 && /\d/.test(rawSeatNo);
                const seatNo = alreadyCombined ? rawSeatNo : `${rowNo}${rawSeatNo}` || s.Code || "";
                return {
                  AirlineCode: s.AirlineCode ?? "",
                  FlightNumber: s.FlightNumber ?? "",
                  CraftType: s.CraftType ?? "",
                  Origin: s.Origin ?? "",
                  Destination: s.Destination ?? "",
                  AvailablityType: s.AvailablityType ?? 1,
                  Description: s.Description ?? 2,
                  Code: s.Code ?? "",
                  RowNo: rowNo,
                  SeatNo: seatNo,
                  SeatType: s.SeatType ?? 1,
                  SeatWayType: s.SeatWayType ?? 1,
                  Compartment: s.Compartment ?? 1,
                  Deck: s.Deck ?? 1,
                  Currency: s.Currency ?? "INR",
                  Price: Number(s.Price) || 0,
                };
              })
            }))
          }))
        }));
      } else {
        // Flat array — produced by convertSeatPreferences in the route (SeatPreference → SeatDynamic)
        // or sent directly from the frontend. Wrap into TBO's required nested structure.
        const seatObjects = p.SeatDynamic.map((s: any) => {
          const rowNo = String(s.RowNo ?? "");
          const rawSeatNo = s.SeatNo ?? "";
          const alreadyCombined = rawSeatNo.length > 1 && /\d/.test(rawSeatNo);
          const seatNo = alreadyCombined ? rawSeatNo : `${rowNo}${rawSeatNo}` || s.Code || "";
          return {
            AirlineCode: s.AirlineCode ?? "",
            FlightNumber: s.FlightNumber ?? "",
            CraftType: s.CraftType ?? "",
            Origin: s.Origin ?? "",
            Destination: s.Destination ?? "",
            AvailablityType: s.AvailablityType ?? 1,
            Description: s.Description ?? 2,
            Code: s.Code ?? "",
            RowNo: rowNo,
            SeatNo: seatNo,
            SeatType: s.SeatType ?? 1,
            SeatWayType: s.SeatWayType ?? 1,
            Compartment: s.Compartment ?? 1,
            Deck: s.Deck ?? 1,
            Currency: s.Currency ?? "INR",
            Price: Number(s.Price) || 0,
          };
        });
        pax.SeatDynamic = [{
          SegmentSeat: [{
            RowSeats: [{
              Seats: seatObjects,
            }],
          }],
        }];
      }
    }

    if (p.SeatPreference !== undefined && !pax.SeatDynamic) {
      pax.SeatPreference = p.SeatPreference;
    }

    if (Number(p.PaxType) === 3) {
      delete pax.MealDynamic;
      delete pax.Baggage;
      delete pax.SeatDynamic;
      delete pax.SeatPreference;
    }

    return pax;
  });

  // FIX 2: Enforce exactly one IsLeadPax=true
  const leadIndices = sanitizedPassengers
    .map((p, i) => (p.IsLeadPax === true ? i : -1))
    .filter(i => i !== -1);
  if (leadIndices.length === 0) {
    const firstAdult = sanitizedPassengers.findIndex(p => p.PaxType === 1);
    sanitizedPassengers[firstAdult !== -1 ? firstAdult : 0].IsLeadPax = true;
  } else if (leadIndices.length > 1) {
    for (let k = 1; k < leadIndices.length; k++) {
      sanitizedPassengers[leadIndices[k]].IsLeadPax = false;
    }
  }

  // Airline-specific validations (AirAsia, SpiceJet, etc.)
  if (params.airlineCode) {
    validateAirlineSpecific(params.airlineCode, sanitizedPassengers, params.destinationCode || "");
  }

  const payload: Record<string, unknown> = {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    TraceId: params.TraceId,
    ResultIndex: params.ResultIndex,
    Passengers: sanitizedPassengers,
    IsPriceChangeAccepted: false,
  };
  // No top-level GSTCompanyInfo — TBO's Ticket schema has no such node (Ticket.aspx:
  // GST is 5.19-5.23, inside Passengers[]). The five GST fields are read off each
  // passenger in the sanitizer above and are set on the lead pax by the frontend.
  if (params.isCorporate && params.corporatePAN) {
    payload.IsCorporate = true;
    payload.CorporatePAN = params.corporatePAN;
  }

  const lccResult = await post("/Ticket", payload, false, FLIGHT_BOOKING_BASE) as any;

  const respStatus = lccResult?.Response?.ResponseStatus ?? lccResult?.Response?.Response?.ResponseStatus;
  const respError = lccResult?.Response?.Error ?? lccResult?.Response?.Response?.Error;
  if (respStatus !== 1) {
    console.warn("[TBO TICKET ERROR]", JSON.stringify({
      ResponseStatus: respStatus,
      Error: respError,
      TraceId: lccResult?.Response?.TraceId,
      fullResponse: lccResult?.Response,
    }));
  }

  // Auto-retry with IsPriceChangeAccepted if TBO signals price changed
  const lccChanged = lccResult?.Response?.IsPriceChanged === true
    || lccResult?.Response?.Response?.IsPriceChanged === true;
  if (lccChanged) {
    if (params.acceptPriceChange === true) {
      return post("/Ticket", { ...payload, IsPriceChangeAccepted: true }, false, FLIGHT_BOOKING_BASE);
    }
    return { ...lccResult, _priceChanged: true };
  }
  return lccResult;
}

export async function cancelFlight(params: {
  BookingId: number;
  TicketId: number[];
  RequestType?: number;
  CancellationType?: number;
  Remarks?: string;
}): Promise<any> {
  assertSupplierWriteAllowed("cancelFlight"); // services/houseSbt.ts — never inside a test booking
  const token = await getTBOToken();
  const requestType = params.RequestType ?? 1;
  const payload: Record<string, unknown> = {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    BookingId: Number(params.BookingId),
    RequestType: requestType,
    CancellationType: params.CancellationType ?? 3,
    Remarks: params.Remarks || "Cancelled by user",
  };
  // TicketId and Sectors are only valid for partial cancellation (RequestType !== 1).
  // Full cancellation must NOT include these fields or the supplier rejects the request.
  if (requestType !== 1 && params.TicketId?.length) {
    payload.TicketId = params.TicketId;
  }
  return post("/SendChangeRequest", payload, false, FLIGHT_BOOKING_BASE);
}

/**
 * TBO GetCancellationCharges — a read-only quote of what a full cancellation
 * would cost right now (TBO documents it for 6E / SG / G8, and as mandatory
 * before cancelling a GDS / NDC booking). It cancels nothing. RefundAmount is
 * against what Plumtrips paid TBO (net), so customer figures use
 * CancellationCharge only (services/sbtFlightCancel.ts).
 * timeoutMs: the Cancel preview waits seconds, never the 300 s booking timeout.
 */
export async function getCancellationCharges(params: {
  BookingId: number;
  RequestType?: number;
  BookingMode?: number;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  refundAmount?: number;
  cancellationCharge?: number;
  currency?: string;
  remarks?: string;
  raw: unknown;
  error?: { code: number; message: string };
}> {
  const token = await getTBOToken();
  const raw = await post("/GetCancellationCharges", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    RequestType: params.RequestType ?? 1,
    BookingId: Number(params.BookingId),
    BookingMode: params.BookingMode ?? 5,
  }, false, FLIGHT_BOOKING_BASE, params.timeoutMs ?? TIMEOUT) as any;

  const status = raw?.Response?.ResponseStatus;
  if (status !== 1) {
    const errCode: number = raw?.Response?.Error?.ErrorCode ?? 0;
    const errMsg: string = raw?.Response?.Error?.ErrorMessage ?? "Could not retrieve cancellation charges";
    return { ok: false, raw, error: { code: errCode, message: errMsg } };
  }
  return {
    ok: true,
    refundAmount: raw?.Response?.RefundAmount,
    cancellationCharge: raw?.Response?.CancellationCharge,
    currency: raw?.Response?.Currency,
    remarks: raw?.Response?.Remarks,
    raw,
  };
}

/**
 * TBO GetChangeRequestStatus — read-only: where a SendChangeRequest stands and,
 * once TBO has completed it (ChangeRequestStatus 4), the RefundedAmount,
 * CancellationCharge and ServiceTaxOnRAF it settled. TBO fills the amounts
 * only after a successful cancellation. One call per ChangeRequestId (one per
 * ticket). TBO's samples show the reply with and without a Response wrapper.
 */
export async function getChangeRequestStatus(params: { ChangeRequestId: number; timeoutMs?: number }): Promise<any> {
  const token = await getTBOToken();
  return post("/GetChangeRequestStatus", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    ChangeRequestId: Number(params.ChangeRequestId),
  }, false, FLIGHT_BOOKING_BASE, params.timeoutMs ?? 60_000);
}

export async function releasePNR(params: {
  BookingId: number;
  PNR: string;
}) {
  assertSupplierWriteAllowed("releasePNR"); // services/houseSbt.ts — never inside a test booking
  const token = await getTBOToken();
  return post("/ReleasePNRRequest", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    BookingId: params.BookingId,
    PNR: params.PNR,
  }, false, FLIGHT_BOOKING_BASE);
}

export async function getBookingDetails(params: { bookingId: string; timeoutMs?: number }) {
  const token = await getTBOToken();
  return post("/GetBookingDetails", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    BookingId: params.bookingId,
  }, false, FLIGHT_BOOKING_BASE, params.timeoutMs ?? TIMEOUT);
}

export async function getBookingDetailsByPNR(params: {
  PNR: string;
  FirstName: string;
  LastName?: string;
}) {
  const token = await getTBOToken();
  return post("/GetBookingDetails", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    PNR: params.PNR,
    FirstName: params.FirstName,
    LastName: params.LastName || "",
  }, false, FLIGHT_BOOKING_BASE);
}

export async function reissueSearch(params: {
  origin: string;
  destination: string;
  departDate: string;
  adults?: number;
  children?: number;
  infants?: number;
  cabinClass?: number;
  Pnr: string;
  BookingId: string;
}): Promise<unknown> {
  const token = await getTBOToken();
  const endUserIp = process.env.TBO_EndUserIp || "1.1.1.1";
  const cabinClass = String(params.cabinClass ?? 2);

  return post("/Search", {
    EndUserIp: endUserIp,
    TokenId: token,
    AdultCount: String(params.adults ?? 1),
    ChildCount: String(params.children ?? 0),
    InfantCount: String(params.infants ?? 0),
    DirectFlight: "false",
    OneStopFlight: "false",
    JourneyType: "1",
    PreferredAirlines: null,
    Segments: [
      {
        Origin: params.origin,
        Destination: params.destination,
        FlightCabinClass: cabinClass,
        PreferredDepartureTime: `${params.departDate}T00:00:00`,
        PreferredArrivalTime: `${params.departDate}T00:00:00`,
      },
    ],
    Sources: null,
    SearchType: 1,
    Pnr: params.Pnr,
    Bookingid: Number(params.BookingId),
  }, false, FLIGHT_BASE);
}

export async function ticketReissue(params: {
  TraceId: string;
  ResultIndex: string;
  Passengers: Array<Record<string, unknown>>;
  PNR: string;
  BookingId: number;
  TicketData?: {
    TourCode?: string;
    Endorsement?: string;
    CorporateCode?: string;
    AgentDealCode?: string;
  };
}): Promise<unknown> {
  assertSupplierWriteAllowed("ticketReissue"); // services/houseSbt.ts — never inside a test booking
  const token = await getTBOToken();

  return post("/TicketReIssue", {
    EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
    TokenId: token,
    TraceId: params.TraceId,
    ResultIndex: params.ResultIndex,
    Passengers: params.Passengers,
    PNR: params.PNR,
    BookingId: Number(params.BookingId),
    IsPriceChangeAccepted: true,
    TicketData: params.TicketData ?? {},
  }, false, FLIGHT_BOOKING_BASE);
}
