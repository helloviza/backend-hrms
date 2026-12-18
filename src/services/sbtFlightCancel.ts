// SBT flight cancellation — what the Cancel preview shows and what a real
// cancellation gives back. Replaces the old fixed estimate (₹3,000 per LCC
// booking, 10% of the fare for GDS) that the preview showed and the cancel
// route saved whenever TBO sent no figures.
//
// Shown openly (preview and My Bookings): fare paid − airline cancellation
// charge − Plumtrips service fee (non-refundable; our margin = paid − net)
// = refund. The refund is what TBO refunds us (cost basis); the Plumtrips
// cancellation fee is 0 (plumtripsCancellationFee).
//
// Preview airline charge, in this order:
//   a. TBO GetCancellationCharges, live (a read-only quote);
//   b. else the fare-rule band for the time left before departure (departure
//      airport's own time zone), per passenger per journey, + GST and fees —
//      from the booking's stored rules, else TBO GetBookingDetails (read-only,
//      cached on the booking);
//   c. else no number (NO_FIGURE_TEXT).
// Refund: only TBO's settled figures (SendChangeRequest TicketCRInfo or
// GetChangeRequestStatus: ChangeRequestStatus 4 with a RefundedAmount on every
// ticket). Until then the cancellation is PENDING and nothing is credited; the
// sweep (jobs/sbt-flight-cancel-sweep.ts) settles it when TBO completes. A
// business-wallet booking is credited; any other gets an ops alert with the
// exact amount for a manual payout (no automatic gateway refund).
import SBTBooking from "../models/SBTBooking.js";
import SBTFlightRefund from "../models/SBTFlightRefund.js";
import { sbtLogger } from "../utils/logger.js";
import { getBookingDetails, getCancellationCharges, getChangeRequestStatus } from "./tbo.flight.service.js";
import { supplierOnBookingFilter, supplierOnFor } from "./flightSuppliers/settings.js";
import { alertOpsFor, payRefund, refundsDecidedElsewhere } from "./sbtFlightRefundLedger.js";
import { airportZone } from "./voucherAdapter.js";
import { localToUtcMs } from "../data/airportTimezones.js";

type AnyObj = Record<string, any>;

export const NO_FIGURE_TEXT =
  "Cancellation charges as per airline fare rules; exact refund confirmed after cancellation.";
export const GST_EXTRA_TEXT = "+ GST and fees as applicable";
export const NON_REFUNDABLE_TEXT =
  "This fare is non-refundable. Any refund of airline taxes is confirmed after cancellation.";
export const SERVICE_FEE_LABEL = "Plumtrips service fee (non-refundable)";
/** GST on an airline cancellation fee (TBO shows fare-rule fees "+ GST"). */
export const AIRLINE_FEE_GST_RATE = 0.18;

/** Plumtrips' own cancellation fee. 0 by decision (2026-12-13); kept as one
 *  place so a fee, once agreed, is shown and deducted alike. */
export function plumtripsCancellationFee(_booking: AnyObj): number {
  return 0;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Plumtrips service fee (non-refundable): what the customer paid above our
 *  net cost for the fare (add-ons excluded). 0 when the net is not known. */
export function serviceFeeOf(booking: AnyObj): number {
  const paid = Number(booking?.totalFare) || 0;
  const extras = Number(booking?.extras) || 0;
  const net = Number(booking?.netAmount);
  if (Number.isFinite(net) && net > 0 && net <= paid - extras) return round2(paid - extras - net);
  const margin = Number(booking?.marginAmount);
  return Number.isFinite(margin) && margin > 0 && margin <= paid ? round2(margin) : 0;
}

/* ───────────────────────── fare-rule bands ───────────────────────── */

export type Fee =
  | { kind: "amount"; amount: number }
  | { kind: "percent"; pct: number }
  | { kind: "none" } // non-refundable / not allowed
  | { kind: "unknown" };

/** One TBO MiniFareRules "Details" value → a fee. "INR 99.00", "3,500",
 *  "10% of booking fee", "Non Refundable", "Not Allowed", "Free". */
export function parseFeeDetail(details: unknown): Fee {
  const t = String(details ?? "").replace(/\s+/g, " ").trim();
  if (!t) return { kind: "unknown" };
  if (/non[\s-]*refund|not\s*(allowed|permitted|refundable|applicable)|no\s*refund|^n\/?a$/i.test(t)) return { kind: "none" };
  if (/^(free|nil|no\s*charges?|0+(\.0+)?)$/i.test(t)) return { kind: "amount", amount: 0 };
  const pct = t.match(/(\d+(?:\.\d+)?)\s*%/);
  if (pct) return Number(pct[1]) >= 100 ? { kind: "none" } : { kind: "percent", pct: Number(pct[1]) };
  const cur = t.match(/\b([A-Z]{3})\b/);
  if (cur && cur[1] !== "INR") return { kind: "unknown" };
  const m = t.replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
  return m ? { kind: "amount", amount: Number(m[1]) } : { kind: "unknown" };
}

function hoursOf(value: unknown, unit: unknown): number | null {
  const s = String(value ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  const u = String(unit ?? "").toLowerCase();
  if (u.startsWith("day")) return n * 24;
  if (u.startsWith("min")) return n / 60;
  return n;
}

/** ISO 8601 duration ("PT3H", "P3D", "P1DT12H") → hours. */
function isoHours(iso: unknown): number | null {
  const m = String(iso ?? "").match(/^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m || String(iso) === "P" || String(iso) === "PT") return null;
  const n = (x?: string) => (x ? Number(x) : 0);
  return n(m[1]) * 168 + n(m[2]) * 24 + n(m[3]) + n(m[4]) / 60 + n(m[5]) / 3600;
}

/** Passenger type: 1 adult, 2 child, 3 infant. */
type PaxType = 1 | 2 | 3;

export interface Band {
  journey: string; fromH: number; toH: number | null; fee: Fee; text: string; window: string;
  paxFees?: Partial<Record<PaxType, Fee>>; // structured rules: a fee per passenger type
}

function windowText(fromH: number, toH: number | null): string {
  const h = (x: number) => (x % 24 === 0 && x >= 24 ? `${x / 24} day${x === 24 ? "" : "s"}` : `${x} hour${x === 1 ? "" : "s"}`);
  if (toH == null) return `${h(fromH)} and above before departure`;
  if (fromH <= 0) return `up to ${h(toH)} before departure`;
  return `${h(fromH)} to ${h(toH)} before departure`;
}

const isType = (type: "Cancellation" | "Reissue") => type === "Reissue"
  ? (t: string) => /reissue|date\s*change|reschedul/i.test(t)
  : (t: string) => /cancel/i.test(t);

/** Flat MiniFareRules (Search / FareQuote; nested per journey) of one Type. */
export function bandsFor(miniFareRules: unknown, type: "Cancellation" | "Reissue"): Band[] {
  const flat = (Array.isArray(miniFareRules) ? miniFareRules : []).flat(2).filter((r: AnyObj) => r && typeof r === "object");
  const want = isType(type);
  const out: Band[] = [];
  for (const r of flat as AnyObj[]) {
    if (!want(String(r.Type ?? ""))) continue;
    const fromH = hoursOf(r.From, r.Unit) ?? 0;
    const toH = hoursOf(r.To, r.Unit);
    out.push({
      journey: String(r.JourneyPoints ?? "").trim(), fromH, toH,
      fee: parseFeeDetail(r.Details), text: String(r.Details ?? "").trim(), window: windowText(fromH, toH),
    });
  }
  return out;
}

const PAX_LABEL: Record<number, string> = { 1: "Adult", 2: "Child", 3: "Infant" };

/** Structured FareRules[].MiniFarRules.Rules[] (TBO misspells the key; Type
 *  0 = Cancellation, 1 = Reissue; ISO durations; PaxPenalties per pax type). */
export function bandsFromFareRules(fareRules: unknown, type: "Cancellation" | "Reissue"): Band[] {
  const want = type === "Reissue" ? 1 : 0;
  const out: Band[] = [];
  for (const fr of (Array.isArray(fareRules) ? fareRules : []) as AnyObj[]) {
    const journey = [fr?.Origin, fr?.Destination].filter(Boolean).join("-");
    for (const rule of (fr?.MiniFarRules?.Rules ?? fr?.MiniFareRules?.Rules ?? []) as AnyObj[]) {
      if (Number(rule?.Type) !== want) continue;
      const fromH = isoHours(rule?.FromDuration) ?? 0;
      const toH = isoHours(rule?.ToDuration);
      const paxFees: Partial<Record<PaxType, Fee>> = {};
      const texts: string[] = [];
      for (const p of (Array.isArray(rule?.PaxPenalties) ? rule.PaxPenalties : []) as AnyObj[]) {
        const pt = Number(p?.PassengerType) as PaxType;
        if (![1, 2, 3].includes(pt)) continue;
        const cur = String(p?.Currency ?? "INR").toUpperCase() || "INR";
        const amt = Number(p?.AirlineFee);
        paxFees[pt] = cur === "INR" && p?.AirlineFee != null && Number.isFinite(amt) && amt >= 0
          ? { kind: "amount", amount: amt } : { kind: "unknown" };
        texts.push(`${PAX_LABEL[pt]} ${cur} ${Number.isFinite(amt) ? amt.toFixed(2) : "?"}`);
      }
      if (!Object.keys(paxFees).length) continue;
      out.push({
        journey, fromH, toH, fee: paxFees[1] ?? { kind: "unknown" }, paxFees,
        text: texts.join(", "), window: windowText(fromH, toH),
      });
    }
  }
  return out;
}

/* Fare rules written out as an HTML or text table (FareRules[].FareRuleDetail,
 * as TBO's booking page shows them): "3 hours and above: Adult INR 99.00",
 * "0 to 3 hours: Non Refundable", "Within 24 Hrs 100%". A row is read only
 * when it has both a time window and a fee, under a Cancellation (or Reissue)
 * heading or naming one itself; anything else is left alone. */

const HTML_ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'" };

/** HTML → plain lines (one per table row / break / paragraph). */
export function ruleTextLines(detail: unknown): string[] {
  return String(detail ?? "")
    .replace(/<\s*(br|\/tr|\/p|\/li|\/div|\/h\d|\/table)\b[^>]*>/gi, "\n")
    .replace(/<\s*\/t[dh]\s*>/gi, " : ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/gi, (_m, e) => HTML_ENTITIES[String(e).toLowerCase()] ?? " ")
    .split(/\n|\r/)
    .map((l) => l.replace(/\s+/g, " ").replace(/(\s*:\s*)+$/, "").replace(/^(\s*:\s*)+/, "").trim())
    .filter(Boolean);
}

const UNIT = "(hours?|hrs?|days?|minutes?|mins?)";
const toHours = (n: string, unit: string) => hoursOf(n, /^d/i.test(unit) ? "days" : /^m/i.test(unit) ? "minutes" : "hours");

function windowOf(line: string): { fromH: number; toH: number | null; rest: string } | null {
  let m = line.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${UNIT}?\\s*(?:-|to|–)\\s*(\\d+(?:\\.\\d+)?)\\s*${UNIT}`, "i"));
  if (m) {
    const fromH = toHours(m[1], m[2] || m[4]) ?? 0;
    return { fromH, toH: toHours(m[3], m[4]), rest: line.replace(m[0], " ") };
  }
  m = line.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${UNIT}\\s*(?:and|&|or)\\s*(?:above|more|beyond|over)`, "i"))
    ?? line.match(new RegExp(`(?:more than|above|over|beyond|after|prior to|before)\\s*(\\d+(?:\\.\\d+)?)\\s*${UNIT}`, "i"));
  if (m) return { fromH: toHours(m[1], m[2]) ?? 0, toH: null, rest: line.replace(m[0], " ") };
  m = line.match(new RegExp(`(?:within|less than|below|under|up\\s*to|upto)\\s*(\\d+(?:\\.\\d+)?)\\s*${UNIT}`, "i"));
  if (m) return { fromH: 0, toH: toHours(m[1], m[2]), rest: line.replace(m[0], " ") };
  return null;
}

const PAX_TYPE_OF: Record<string, PaxType> = { adult: 1, adt: 1, child: 2, chd: 2, infant: 3, inf: 3 };

/** Bands from one FareRuleDetail text, of one Type. */
export function bandsFromRuleText(detail: unknown, type: "Cancellation" | "Reissue", journey = ""): Band[] {
  const want = isType(type);
  const other = isType(type === "Reissue" ? "Cancellation" : "Reissue");
  const out: Band[] = [];
  let section: "want" | "other" | null = null;
  for (const line of ruleTextLines(detail)) {
    const names = want(line) ? "want" : other(line) ? "other" : null;
    const w = windowOf(line);
    if (!w) { if (names) section = names; continue; }
    if ((names ?? section) !== "want") continue;
    if (windowOf(w.rest)) continue; // two windows on one line: which fee is whose is a guess
    const rest = w.rest.replace(/before departure|prior to departure|of departure|departure|cancell?ation|charges?|fees?|reissue|date change|:|\|/gi, " ").replace(/\s+/g, " ").trim();
    const paxFees: Partial<Record<PaxType, Fee>> = {};
    for (const p of rest.matchAll(/\b(adult|adt|child|chd|infant|inf)\b\s*[:\-]?\s*((?:INR|Rs\.?|₹)?\s*[\d,]+(?:\.\d+)?\s*%?|non[\s-]*refundable|not allowed|nil|free)/gi)) {
      paxFees[PAX_TYPE_OF[p[1].toLowerCase()]] = parseFeeDetail(p[2].replace(/Rs\.?|₹/i, "INR"));
    }
    const fee = Object.keys(paxFees).length ? (paxFees[1] ?? { kind: "unknown" } as Fee) : parseFeeDetail(rest.replace(/Rs\.?|₹/i, "INR"));
    if (fee.kind === "unknown" && !Object.keys(paxFees).length) continue;
    out.push({
      journey, fromH: w.fromH, toH: w.toH, fee, ...(Object.keys(paxFees).length ? { paxFees } : {}),
      text: rest, window: windowText(w.fromH, w.toH),
    });
  }
  return out;
}

/** Text-table bands from a FareRules[] list (one journey per entry). */
export function bandsFromFareRuleTexts(fareRules: unknown, type: "Cancellation" | "Reissue"): Band[] {
  const out: Band[] = [];
  for (const fr of (Array.isArray(fareRules) ? fareRules : []) as AnyObj[]) {
    out.push(...bandsFromRuleText(fr?.FareRuleDetail, type, [fr?.Origin, fr?.Destination].filter(Boolean).join("-")));
  }
  return out;
}

/** A FareRule reply's FareRules[] reduced to the entries that carry structured
 *  rules (route, airline, fare basis and MiniFareRules) — what a booking keeps. */
export function structuredFareRules(reply: unknown): AnyObj[] {
  const r = (reply as AnyObj)?.Response ?? reply;
  const list = Array.isArray(r?.FareRules) ? r.FareRules : [];
  return (list as AnyObj[])
    .filter((x) => bandsFromFareRules([x], "Cancellation").length || bandsFromFareRules([x], "Reissue").length)
    .map((x) => ({
      Origin: x.Origin, Destination: x.Destination, Airline: x.Airline, FareBasisCode: x.FareBasisCode,
      MiniFareRules: x.MiniFareRules ?? x.MiniFarRules,
    }));
}

export function itineraryOf(raw: AnyObj): AnyObj {
  return raw?.Response?.Response?.FlightItinerary ?? raw?.Response?.FlightItinerary ?? raw?.FlightItinerary ?? {};
}

/** Every fare-rule band the booking carries, of one Type: structured FareRules
 *  first (the FareRule reply kept at save in cancelRules, the Ticket reply's,
 *  GetBookingDetails'), then the flat MiniFareRules (FareQuote, kept at save),
 *  then rules written out as a text table. */
export function bookingBands(booking: AnyObj, type: "Cancellation" | "Reissue"): Band[] {
  const raw = booking?.raw ?? {};
  const fi = itineraryOf(raw);
  const sources: Array<() => Band[]> = [
    // Structured rules first — the FareRule reply's (kept at save, or read
    // later), a fee per passenger type and the windows TBO's booking page shows —
    // then the FareQuote's flat list.
    () => bandsFromFareRules(booking?.cancelRules?.fareRules, type),
    () => bandsFromFareRules(booking?.cancelPolicies, type),
    () => bandsFromFareRules(fi?.FareRules, type),
    () => bandsFor(raw?.MiniFareRules, type),
    () => bandsFor(fi?.MiniFareRules, type),
    () => bandsFor(booking?.cancelRules?.miniFareRules, type),
    // The same rules written as a text / HTML table (FareRuleDetail).
    () => bandsFromFareRuleTexts(booking?.cancelPolicies, type),
    () => bandsFromFareRuleTexts(fi?.FareRules, type),
    () => bandsFromFareRuleTexts(booking?.cancelRules?.fareRules, type),
  ];
  for (const s of sources) {
    const b = s();
    if (b.length) return b;
  }
  return [];
}

/** Kept for the reissue-charges route (lists the flat rules). */
export function bookingMiniFareRules(booking: AnyObj): unknown[] {
  const raw = booking?.raw ?? {};
  const fi = itineraryOf(raw);
  for (const c of [raw?.MiniFareRules, fi?.MiniFareRules, booking?.cancelRules?.miniFareRules]) {
    if (Array.isArray(c) && bandsFor(c, "Cancellation").length + bandsFor(c, "Reissue").length > 0) return c;
  }
  return [];
}

/**
 * Hours from now to departure. TBO sends the departure airport's local time
 * with no zone: read it in that airport's zone (data/airportTimezones, the
 * flight-duration helper). A string with its own offset is taken as is. An
 * airport whose zone is unknown gives null — no band is picked, never a guess.
 */
export function hoursBeforeDeparture(
  departureTime: unknown, origin: { code?: string | null; city?: string | null } | undefined, now: Date,
): number | null {
  if (!departureTime) return null;
  if (departureTime instanceof Date) return (departureTime.getTime() - now.getTime()) / 3_600_000;
  const s = String(departureTime).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
  if (!m) {
    const t = Date.parse(s);
    return /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) && Number.isFinite(t) ? (t - now.getTime()) / 3_600_000 : null;
  }
  const tz = airportZone(origin);
  if (!tz) return null;
  const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const utc = localToUtcMs(day, Number(m[4]) * 60 + Number(m[5]), tz) + Number(m[6] ?? 0) * 1000;
  return (utc - now.getTime()) / 3_600_000;
}

export function paxCounts(passengers: unknown): Record<PaxType, number> | null {
  if (!Array.isArray(passengers) || !passengers.length) return null;
  const c: Record<PaxType, number> = { 1: 0, 2: 0, 3: 0 };
  for (const p of passengers as AnyObj[]) {
    const t = String(p?.paxType ?? p?.PaxType ?? "adult").toLowerCase();
    if (t === "infant" || t === "inf" || t === "3") c[3]++;
    else if (t === "child" || t === "chd" || t === "2") c[2]++;
    else c[1]++;
  }
  return c;
}

export type RuleEstimate =
  | { kind: "AMOUNT"; charge: number; lines: Array<{ journey: string; window: string; text: string; amount: number }> }
  | { kind: "NOT_ALLOWED"; ruleText: string }
  | { kind: "NONE"; reason: string; ruleText?: string };

/**
 * The fare-rule charge for cancelling (or reissuing) now: for each journey the
 * band covering the hours left before departure, for each passenger. A number
 * only when every passenger on every journey has a fixed INR fee (flat rules
 * carry one fee for adults and children and none for infants; structured rules
 * one per type). A percentage or unreadable band gives no number, only its text.
 */
export function estimateFromBands(args: {
  bands: Band[]; departureTime: unknown; origin?: { code?: string | null; city?: string | null }; passengers: unknown; now: Date;
}): RuleEstimate {
  const { bands } = args;
  if (!bands.length) return { kind: "NONE", reason: "no fare rule data" };
  const h = hoursBeforeDeparture(args.departureTime, args.origin, args.now);
  if (h == null) return { kind: "NONE", reason: "departure time or its airport time zone unknown" };
  const journeys = [...new Set(bands.map((b) => b.journey))];
  const picked: Band[] = [];
  for (const j of journeys) {
    // A later journey departs no earlier than the booking's first flight, so
    // the band picked from the first departure is never a cheaper one.
    const b = bands.find((x) => x.journey === j && x.fromH <= h && (x.toH == null || h < x.toH));
    if (!b) return { kind: "NONE", reason: `no fare rule band for ${h.toFixed(1)} h before departure` };
    picked.push(b);
  }
  const ruleText = picked.map((b) => `${b.journey ? `${b.journey}: ` : ""}${b.window}: ${b.text}`).join("; ");
  const feeOf = (b: Band, pt: PaxType): Fee => b.paxFees
    ? (b.paxFees[pt] ?? (pt === 2 ? b.paxFees[1] : undefined) ?? { kind: "unknown" })
    : (pt === 3 ? { kind: "unknown" } : b.fee);
  if (picked.some((b) => (b.paxFees ? Object.values(b.paxFees) : [b.fee]).some((f) => f?.kind === "none"))) {
    return { kind: "NOT_ALLOWED", ruleText };
  }
  const pax = paxCounts(args.passengers);
  if (!pax) return { kind: "NONE", reason: "no passengers on the booking", ruleText };
  const lines: Array<{ journey: string; window: string; text: string; amount: number }> = [];
  for (const b of picked) {
    let amount = 0;
    for (const pt of [1, 2, 3] as PaxType[]) {
      if (!pax[pt]) continue;
      const f = feeOf(b, pt);
      if (f.kind !== "amount") {
        return { kind: "NONE", reason: pt === 3 ? "infant charges are not in the fare rule" : "fare rule is not a fixed amount", ruleText };
      }
      amount += f.amount * pax[pt];
    }
    lines.push({ journey: b.journey, window: b.window, text: b.text, amount: round2(amount) });
  }
  return { kind: "AMOUNT", charge: round2(lines.reduce((s, l) => s + l.amount, 0)), lines };
}

/** The booked fare is non-refundable, as TBO stated it (stored flag or fare-rule text). */
export function bookingNonRefundable(booking: AnyObj): boolean {
  if (booking?.isRefundable === false) return true;
  const raw = booking?.raw ?? {};
  const rules: AnyObj[] = (booking?.cancelPolicies?.length ? booking.cancelPolicies : null)
    ?? itineraryOf(raw)?.FareRules
    ?? [];
  // A rule table with time windows ("0 to 3 hours: Non Refundable") says it per
  // window — estimateFromBands reads that; only free text speaks for the fare.
  if (bandsFromFareRuleTexts(rules, "Cancellation").length) return false;
  const text = rules.map((r) => String(r?.FareRuleDetail ?? "")).join(" ").toUpperCase();
  return text.includes("NON REFUNDABLE") || text.includes("NON-REFUNDABLE") || text.includes("NO REFUND");
}

/* ───────────────────────── TBO reads (preview) ───────────────────────── */

type LiveCharges = (bookingId: number) => Promise<{ ok: boolean; cancellationCharge?: number; refundAmount?: number; currency?: string }>;
type BookingDetails = (bookingId: number) => Promise<AnyObj>;

const PREVIEW_TIMEOUT_MS = () => Number(process.env.SBT_CANCEL_PREVIEW_TIMEOUT_MS || 8000);
const liveFromTbo: LiveCharges = (bookingId) =>
  getCancellationCharges({ BookingId: bookingId, timeoutMs: PREVIEW_TIMEOUT_MS() });
const detailsFromTbo: BookingDetails = (bookingId) =>
  getBookingDetails({ bookingId: String(bookingId), timeoutMs: PREVIEW_TIMEOUT_MS() }) as Promise<AnyObj>;

const RULES_REFETCH_MS = 24 * 3600 * 1000;

export function canAskSupplier(b: AnyObj): boolean {
  const id = Number(b?.bookingId);
  return Number.isFinite(id) && id > 0 && b?.ticketingStatus === "TICKETED" && b?.provider !== "BONTON"
    && b?.isDemo !== true && b?.isTest !== true && b?.testSimulated !== true;
}

/**
 * A booking saved without fare rules: read them from TBO GetBookingDetails
 * (read-only) and cache them on the booking (cancelRules) — once a day at
 * most, also when TBO had none. Returns the booking with cancelRules set.
 */
export async function withFetchedRules(booking: AnyObj, details: BookingDetails | null, now: Date): Promise<AnyObj> {
  if (!details || !canAskSupplier(booking)) return booking;
  const at = booking?.cancelRules?.fetchedAt ? new Date(booking.cancelRules.fetchedAt).getTime() : 0;
  if (at && now.getTime() - at < RULES_REFETCH_MS) return booking;
  try {
    const r = await details(Number(booking.bookingId));
    const fi = itineraryOf(r);
    const cancelRules = {
      fetchedAt: now,
      source: "GET_BOOKING_DETAILS",
      miniFareRules: Array.isArray(fi?.MiniFareRules) ? fi.MiniFareRules : [],
      // Structured rules, or the same written out as text (an all-blank HTML
      // shell, as some LCC replies carry, is not kept).
      fareRules: Array.isArray(fi?.FareRules)
        ? fi.FareRules.filter((x: AnyObj) => x?.MiniFarRules || x?.MiniFareRules || ruleTextLines(x?.FareRuleDetail).length)
        : [],
    };
    if (booking?._id) await SBTBooking.updateOne({ _id: booking._id }, { $set: { cancelRules } });
    return { ...booking, cancelRules };
  } catch (err: any) {
    sbtLogger.warn("[CancelPreview] GetBookingDetails failed — no fare rules", { bookingId: booking?._id, error: err?.message });
    return booking;
  }
}

/* ───────────────────────── preview ───────────────────────── */

export type ChargeSource = "SUPPLIER" | "FARE_RULES" | "NON_REFUNDABLE" | "NONE";

export interface CancelPreview {
  chargeSource: ChargeSource;
  isRefundable: boolean | null;
  farePaid: number;
  cancellationCharge: number | null; // airline charge deducted (incl. GST for a fare-rule fee), null = not known
  airlineFee?: number; // fare-rule fee before GST (FARE_RULES only)
  airlineFeeGst?: number; // GST on it
  serviceFee: number; // Plumtrips service fee (non-refundable)
  serviceFeeLabel: string;
  plumtripsFee: number; // Plumtrips cancellation fee (0)
  refundAmount: number | null; // estimated refund, null = not known
  gstExtra: boolean; // "+ GST and fees as applicable"
  estimated: boolean;
  policyText: string;
  ruleText?: string;
}

export async function flightCancelPreview(
  booking: AnyObj,
  opts: { now?: Date; liveCharges?: LiveCharges | null; bookingDetails?: BookingDetails | null } = {},
): Promise<CancelPreview> {
  const now = opts.now ?? new Date();
  const paid = Number(booking?.totalFare) || 0;
  const fee = plumtripsCancellationFee(booking);
  const serviceFee = serviceFeeOf(booking);
  const refundable = Math.max(0, round2(paid - serviceFee - fee)); // most that can come back
  const base = { farePaid: paid, serviceFee, serviceFeeLabel: SERVICE_FEE_LABEL, plumtripsFee: fee };
  const live = opts.liveCharges === undefined ? liveFromTbo : opts.liveCharges;
  const details = opts.bookingDetails === undefined ? detailsFromTbo : opts.bookingDetails;

  // a. TBO's live quote. Its RefundAmount is on our cost, the same basis the
  //    settlement uses; without it, the charge alone.
  if (live && canAskSupplier(booking)) {
    try {
      const r = await live(Number(booking.bookingId));
      const c = Number(r?.cancellationCharge);
      const ra = Number(r?.refundAmount);
      const cur = String(r?.currency ?? "INR").toUpperCase() || "INR";
      if (r?.ok && cur === "INR" && ((r.refundAmount != null && Number.isFinite(ra) && ra >= 0) || (r.cancellationCharge != null && Number.isFinite(c) && c >= 0))) {
        const refund = r.refundAmount != null && Number.isFinite(ra) && ra >= 0
          ? round2(Math.min(Math.max(0, ra - fee), refundable))
          : round2(Math.max(0, refundable - c));
        return {
          ...base, chargeSource: "SUPPLIER", isRefundable: refund > 0,
          cancellationCharge: round2(Math.max(0, paid - serviceFee - fee - refund)), refundAmount: refund,
          gstExtra: false, estimated: true,
          policyText: "Cancellation charge quoted by the airline now. The final refund is confirmed after cancellation.",
        };
      }
    } catch (err: any) {
      sbtLogger.warn("[CancelPreview] GetCancellationCharges failed — falling back to fare rules", {
        bookingId: booking?._id, error: err?.message,
      });
    }
  }

  // b. The fare rules — stored, else read once from GetBookingDetails.
  let b = booking;
  if (!bookingBands(b, "Cancellation").length) b = await withFetchedRules(b, details, now);
  const est = estimateFromBands({
    bands: bookingBands(b, "Cancellation"), departureTime: b?.departureTime, origin: b?.origin, passengers: b?.passengers, now,
  });
  if (bookingNonRefundable(b) || est.kind === "NOT_ALLOWED") {
    return {
      ...base, chargeSource: "NON_REFUNDABLE", isRefundable: false,
      cancellationCharge: null, refundAmount: null, gstExtra: false, estimated: false,
      policyText: NON_REFUNDABLE_TEXT, ...(est.kind === "NOT_ALLOWED" ? { ruleText: est.ruleText } : {}),
    };
  }
  if (est.kind === "AMOUNT") {
    // The fare rule's fee is before GST (TBO: "+ GST/RAF"): the refund is worked
    // out from the fee with GST added.
    const airlineFee = est.charge;
    const airlineFeeGst = round2(airlineFee * AIRLINE_FEE_GST_RATE);
    const charge = round2(Math.min(airlineFee + airlineFeeGst, refundable));
    return {
      ...base, chargeSource: "FARE_RULES", isRefundable: true,
      cancellationCharge: charge, airlineFee, airlineFeeGst, refundAmount: round2(Math.max(0, refundable - charge)),
      gstExtra: true, estimated: true,
      policyText: `As per the airline fare rule (${est.lines.map((l) => l.window).join("; ")}): ${est.lines.map((l) => l.text).join(" + ")} + GST. Estimated refund; final amount as confirmed by the airline.`,
      ruleText: est.lines.map((l) => `${l.journey ? `${l.journey}: ` : ""}${l.window}: ${l.text}`).join("; "),
    };
  }

  // c. No number.
  return {
    ...base, chargeSource: "NONE", isRefundable: b?.isRefundable === true ? true : null,
    cancellationCharge: null, refundAmount: null, gstExtra: false, estimated: false,
    policyText: NO_FIGURE_TEXT, ...(est.kind === "NONE" && est.ruleText ? { ruleText: est.ruleText } : {}),
  };
}

/* ───────────────────────── settlement ───────────────────────── */

export interface TicketSettlement {
  changeRequestId?: number; ticketId?: number; changeRequestStatus?: number;
  cancellationCharge?: number; refundedAmount?: number; serviceTaxOnRAF?: number; creditNoteNo?: string;
}

const numOrUndef = (v: unknown) => (v == null || v === "" || !Number.isFinite(Number(v)) ? undefined : Number(v));

/** SendChangeRequest TicketCRInfo[] → one entry per ticket. */
export function ticketSettlements(crInfos: unknown): TicketSettlement[] {
  return (Array.isArray(crInfos) ? crInfos : []).map((c: AnyObj) => ({
    changeRequestId: numOrUndef(c?.ChangeRequestId),
    ticketId: numOrUndef(c?.TicketId),
    changeRequestStatus: numOrUndef(c?.ChangeRequestStatus),
    cancellationCharge: numOrUndef(c?.CancellationCharge),
    refundedAmount: numOrUndef(c?.RefundedAmount),
    serviceTaxOnRAF: numOrUndef(c?.ServiceTaxOnRAF),
    ...(c?.CreditNoteNo ? { creditNoteNo: String(c.CreditNoteNo) } : {}),
  }));
}

/** Merge a GetChangeRequestStatus reply into the ticket it answers. */
export function withStatusReply(t: TicketSettlement, reply: AnyObj): TicketSettlement {
  const r = reply?.Response ?? reply;
  if (Number(r?.ResponseStatus) !== 1) return t;
  return {
    ...t,
    changeRequestStatus: numOrUndef(r?.ChangeRequestStatus) ?? t.changeRequestStatus,
    cancellationCharge: numOrUndef(r?.CancellationCharge) ?? t.cancellationCharge,
    refundedAmount: numOrUndef(r?.RefundedAmount) ?? t.refundedAmount,
    serviceTaxOnRAF: numOrUndef(r?.ServiceTaxOnRAF) ?? t.serviceTaxOnRAF,
    ...(r?.CreditNoteNo ? { creditNoteNo: String(r.CreditNoteNo) } : {}),
  };
}

const COMPLETED = 4;
const REJECTED = 5;
const settledTicket = (t: TicketSettlement) => t.changeRequestStatus === COMPLETED && t.refundedAmount != null;

/** SETTLED only when TBO completed every ticket with a RefundedAmount. */
export function settlementState(tickets: TicketSettlement[]): "SETTLED" | "PENDING" | "REJECTED" | "NEEDS_OPS" {
  if (!tickets.length) return "NEEDS_OPS"; // no change request to follow
  if (tickets.some((t) => t.changeRequestStatus === REJECTED)) return "REJECTED";
  if (tickets.every(settledTicket)) return "SETTLED";
  if (tickets.some((t) => !(Number(t.changeRequestId) > 0))) return "NEEDS_OPS";
  return "PENDING";
}

/**
 * The customer's refund on cost basis: TBO's RefundedAmount (what TBO pays
 * back to us) less any Plumtrips cancellation fee, never more than they paid
 * less the service fee. The lines always add up:
 * farePaid = airlineCharge + serviceFee + plumtripsFee + refund.
 */
export function settlementFigures(a: { paid: number; serviceFee: number; supplierRefunded: number; fee: number }) {
  const refund = round2(Math.max(0, Math.min(a.supplierRefunded - a.fee, a.paid - a.serviceFee - a.fee)));
  const airlineCharge = round2(Math.max(0, a.paid - a.serviceFee - a.fee - refund));
  return { refund, airlineCharge };
}

function sums(tickets: TicketSettlement[]) {
  const s = (k: keyof TicketSettlement) => round2(tickets.reduce((x, t) => x + (Number(t[k]) || 0), 0));
  return { supplierCharge: s("cancellationCharge"), serviceTaxOnRAF: s("serviceTaxOnRAF"), supplierRefunded: s("refundedAmount") };
}

/**
 * Settle a cancellation TBO has completed: claim it once (PENDING → SETTLED),
 * record the figures, then give the refund back. A business-wallet booking is
 * credited the refund (never more than its ledger still holds); any other
 * booking (card / Razorpay) is a manual payout: ops get an email with the
 * exact amount. No gateway refund is made automatically.
 */
export async function applySettlement(
  bookingId: unknown, tickets: TicketSettlement[], actorUserId?: string,
): Promise<{ settled: boolean; refundDue?: number; credited?: number }> {
  const doc = (await SBTBooking.findById(bookingId).lean()) as AnyObj | null;
  if (!doc) return { settled: false };
  const { supplierCharge, serviceTaxOnRAF, supplierRefunded } = sums(tickets);
  const fee = plumtripsCancellationFee(doc);
  const paid = Number(doc.totalFare) || 0;
  const serviceFee = serviceFeeOf(doc);
  // Other passengers / legs whose refund was already decided (cancelled outside
  // Plumbox and refunded on their own) come off what this one can give back.
  const prior = await refundsDecidedElsewhere(doc._id, "ALL");
  const figures = settlementFigures({ paid, serviceFee, supplierRefunded, fee });
  const refundDue = round2(Math.max(0, Math.min(figures.refund, paid - serviceFee - fee - prior)));
  const airlineCharge = prior > 0 ? round2(Math.max(0, paid - serviceFee - fee - prior - refundDue)) : figures.airlineCharge;
  const claimed = (await SBTBooking.findOneAndUpdate(
    { _id: doc._id, "cancellation.refundStatus": "PENDING" },
    { $set: {
      "cancellation.refundStatus": "SETTLED",
      "cancellation.settledAt": new Date(),
      "cancellation.tickets": tickets,
      "cancellation.supplierCharge": supplierCharge,
      "cancellation.serviceTaxOnRAF": serviceTaxOnRAF,
      "cancellation.supplierRefunded": supplierRefunded,
      "cancellation.plumtripsFee": fee,
      "cancellation.serviceFee": serviceFee,
      "cancellation.airlineCharge": airlineCharge,
      "cancellation.farePaid": paid,
      "cancellation.refundDue": refundDue,
      cancellationCharge: round2(paid - refundDue),
      refundedAmount: refundDue,
    } },
    { new: true },
  ).lean()) as AnyObj | null;
  if (!claimed) return { settled: false }; // settled already (another caller)

  // The one refund record for the whole booking (models/SBTFlightRefund.ts).
  // If one exists already, this booking was refunded as a cancellation made
  // outside Plumbox: nothing is credited twice — ops check it.
  const now = new Date();
  let recordId: unknown;
  try {
    const rec = await SBTFlightRefund.create({
      bookingDocId: doc._id, unitKey: "ALL", kind: "BOOKING", source: "PLUMBOX", status: "NEEDS_OPS",
      detectedVia: "PLUMBOX_CANCEL", detectedAt: now, confirmedAt: now, confirmedBy: "PLUMBOX_SETTLEMENT",
      supplierCharge, supplierRefunded, refundDue, note: "paying out",
      changeRequestIds: tickets.map((t) => Number(t.changeRequestId)).filter((n) => n > 0),
    });
    recordId = rec._id;
  } catch (err: any) {
    if (err?.code !== 11000) throw err;
    const note = "already refunded as a cancellation made outside Plumbox — nothing credited again";
    await SBTBooking.updateOne({ _id: doc._id }, { $set: { "cancellation.refundStatus": "NEEDS_OPS", "cancellation.note": note } });
    await alertOpsFor(claimed, "Flight cancellation — refund already recorded, NOT credited again", [
      `TBO settled our cancellation (refunded us ₹${supplierRefunded}), but this booking already has a refund record.`,
      "Check the booking's refunds before paying anything.",
    ]);
    return { settled: true, refundDue, credited: 0 };
  }

  let credited = 0;
  let payoutMode: "WALLET" | "MANUAL" = "MANUAL";
  try {
    ({ payoutMode, credited } = await payRefund(claimed, "ALL", refundDue, actorUserId));
  } catch (err: any) {
    sbtLogger.error("[CancelFlight] wallet credit failed — needs ops", { bookingId: doc._id, refundDue, error: err?.message });
    await SBTBooking.updateOne({ _id: doc._id }, { $set: { "cancellation.refundStatus": "NEEDS_OPS", "cancellation.note": "wallet credit failed" } });
    await SBTFlightRefund.updateOne({ _id: recordId }, { $set: { note: "wallet credit failed" } });
    await alertOpsFor(claimed, "Flight cancellation — wallet credit FAILED", [`Refund due ₹${refundDue}. Credit it by hand.`]);
    return { settled: true, refundDue, credited: 0 };
  }
  await SBTBooking.updateOne({ _id: doc._id }, { $set: { "cancellation.credited": credited, "cancellation.payoutMode": payoutMode } });
  await SBTFlightRefund.updateOne({ _id: recordId }, {
    $set: { status: refundDue > 0 ? (payoutMode === "WALLET" ? "CREDITED" : "MANUAL_DUE") : "NO_REFUND", credited, payoutMode },
    $unset: { note: 1 },
  });
  if (payoutMode === "MANUAL" && refundDue > 0) {
    sbtLogger.warn("[CancelFlight] refund due — manual payout", { bookingId: doc._id, refundDue });
    await alertOpsFor(claimed, `Flight cancellation — refund ₹${refundDue} to pay by hand`, [
      `Refund to the customer: ₹${refundDue} (TBO refunded us ₹${supplierRefunded}).`,
      `Fare paid ₹${paid} · airline cancellation charge ₹${airlineCharge} · ${SERVICE_FEE_LABEL} ₹${serviceFee}.`,
      "No automatic gateway refund was made — refund it from the payment gateway.",
    ]);
  }
  sbtLogger.info("[CancelFlight] settled from TBO figures", { bookingId: doc._id, supplierRefunded, airlineCharge, serviceFee, refundDue, credited, payoutMode });
  return { settled: true, refundDue, credited };
}

/** A cancellation TBO rejected / that cannot be followed: logged and ops told. */
export async function flagCancellation(doc: AnyObj, state: "REJECTED" | "NEEDS_OPS", note: string): Promise<void> {
  sbtLogger.error(`[CancelFlight] cancellation ${state} — needs ops`, { bookingId: doc._id, pnr: doc.pnr, note });
  await alertOpsFor(doc, `Flight cancellation ${state === "REJECTED" ? "REJECTED by TBO" : "needs checking"}`, [note, "Nothing has been refunded."]);
}

const MAX_CHECKS = Number(process.env.SBT_CANCEL_SETTLE_MAX_CHECKS || 672); // 7 days of 15-minute checks

/** Ask TBO where a PENDING cancellation stands; settle it once completed. */
export async function settleFlightCancellation(
  bookingId: unknown,
  opts: { statusFn?: (changeRequestId: number) => Promise<AnyObj>; actorUserId?: string } = {},
): Promise<"SETTLED" | "PENDING" | "REJECTED" | "NEEDS_OPS" | "SKIPPED"> {
  const doc = (await SBTBooking.findById(bookingId).lean()) as AnyObj | null;
  if (!doc || doc.cancellation?.refundStatus !== "PENDING" || doc.provider === "BONTON") return "SKIPPED";
  if (!(await supplierOnFor("TBO", doc.workspaceId))) return "SKIPPED"; // asked again once TBO is back on
  const statusFn = opts.statusFn ?? ((id: number) => getChangeRequestStatus({ ChangeRequestId: id }));
  const tickets: TicketSettlement[] = [];
  for (const t of (doc.cancellation.tickets ?? []) as TicketSettlement[]) {
    if (settledTicket(t) || !(Number(t.changeRequestId) > 0)) { tickets.push(t); continue; }
    try {
      tickets.push(withStatusReply(t, await statusFn(Number(t.changeRequestId))));
    } catch (err: any) {
      sbtLogger.warn("[CancelFlight] GetChangeRequestStatus failed", { bookingId: doc._id, changeRequestId: t.changeRequestId, error: err?.message });
      tickets.push(t);
    }
  }
  const state = settlementState(tickets);
  if (state === "SETTLED") {
    await applySettlement(doc._id, tickets, opts.actorUserId);
    return "SETTLED";
  }
  const checks = (Number(doc.cancellation.checkCount) || 0) + 1;
  const next = state === "PENDING" && checks >= MAX_CHECKS ? "NEEDS_OPS" : state;
  const note = next === "REJECTED" ? "TBO rejected the cancellation request"
    : next === "NEEDS_OPS" ? (state === "PENDING" ? "TBO has not completed the cancellation in 7 days" : "TBO sent no change request id to follow")
      : undefined;
  const moved = await SBTBooking.updateOne(
    { _id: doc._id, "cancellation.refundStatus": "PENDING" },
    { $set: {
      "cancellation.tickets": tickets, "cancellation.lastCheckedAt": new Date(), "cancellation.checkCount": checks,
      "cancellation.refundStatus": next, ...(note ? { "cancellation.note": note } : {}),
    } },
  );
  if (next !== "PENDING" && moved.modifiedCount) await flagCancellation(doc, next, note || "");
  return next;
}

/** Sweep: every PENDING flight cancellation, oldest check first. */
export async function sweepPendingFlightCancellations(limit = 50): Promise<Record<string, number>> {
  // TBO change requests only: a Bonton cancellation settles from Bonton's
  // amendment (services/bonton/bontonCancel.ts).
  const rows = (await SBTBooking.find({ "cancellation.refundStatus": "PENDING", provider: { $ne: "BONTON" }, ...(await supplierOnBookingFilter("TBO")) })
    .sort({ "cancellation.lastCheckedAt": 1 }).limit(limit).select("_id").lean()) as AnyObj[];
  const tally: Record<string, number> = {};
  for (const r of rows) {
    const s = await settleFlightCancellation(r._id);
    tally[s] = (tally[s] || 0) + 1;
  }
  return tally;
}
