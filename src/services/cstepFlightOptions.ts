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
//   verifyOption         so a sent option stays LIVE only when it is exactly
//                        what the search returned; anything else is stored
//                        as MANUAL ("Added by Desk").
//
// The supplier (TBO / Bonton) never reaches a client (2026-12-21): an option
// says only LIVE or MANUAL. The search result carries the supplier sealed
// (AES-256-GCM, `ref`) so a sent option can be traced back to it; the case
// keeps it in flightOptionSuppliers (select: false), for booking and records.
//   compareBooking       acknowledged option vs the booked FLIGHT line.
//
// Nothing here books or holds a fare: a search fare is the live fare when
// searched, confirmed only at booking (LIVE_FARE_WORDING).
//
// Fare attributes (2026-12-21): every search result carries what the search
// itself says about its fare — fare type / brand, refundable or not, check-in
// and cabin baggage, booking class (fareAttributesOf) — signed with the rest,
// so "Fare option 1 / 2" reads as Saver vs Flexi. The full cancellation /
// change rules need one more supplier call per fare: fetched only on demand
// (services/cstepFareRules.ts), from the sealed ref.
import crypto from "crypto";
import { env } from "../config/env.js";

type AnyObj = Record<string, any>;

export type FlightDirection = "ONWARD" | "RETURN";
/** What a client sees: a search fare (LIVE) or one the Desk typed (MANUAL). */
export type FlightOptionSource = "LIVE" | "MANUAL";
/** Backend only — never sent to a client. */
export type FlightSupplier = "TBO" | "BONTON";
const SUPPLIERS: readonly FlightSupplier[] = ["TBO", "BONTON"];

/** The one wording for an option's fare, everywhere it is shown or stored. */
export const LIVE_FARE_WORDING = "Live fare · confirmed at booking";
/** The same for a fare's cancellation / change rules. */
export const FARE_RULES_WORDING = "Fare rules as of search · confirmed at booking";
/** The same for a hotel rate's cancellation policy (cstepHotelOptions.ts). */
export const HOTEL_RULES_WORDING = "Cancellation policy as of search · confirmed at booking";
/** A hotel the Desk typed in was never searched: its terms are as the Desk entered them. */
export const MANUAL_HOTEL_RULES_WORDING = "Cancellation policy as entered by the Desk · confirmed at booking";

/** One cancellation / change band, as shown: "4 hours to 3 days before departure" · "₹3,500". */
export interface FareRuleRow {
  window: string;
  charge: string;
}
/** A fare's cancellation / change rules as any client sees them — never the supplier. */
export interface FlightFareRules {
  status: "OK" | "UNAVAILABLE";
  /** When they were read (the search's rules, not the booking's). */
  asOf: string;
  cancellation: FareRuleRow[];
  change: FareRuleRow[];
  note?: string;
  wording: string;
}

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
  /** "Saver", "Flexi", "Corporate"… as the search names the fare. */
  fareType?: string;
  /** As the search states it; absent when it doesn't say. */
  refundable?: boolean;
  /** "15 kg", "1 piece", "None". */
  baggageCheckIn?: string;
  baggageCabin?: string;
  /** Booking class (RBD), e.g. "T". Recorded, not shown. */
  fareClass?: string;
}

export interface SignedFlightOption extends FlightOptionInput {
  /** The supplier, sealed — opaque to the client. */
  ref: string;
  /** HMAC over the option's fields and its supplier — proof it came from this search. */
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
export function optionFromTboResult(r: AnyObj, direction: FlightDirection): FlightOptionInput | null {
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
    source: "LIVE",
    ...fareAttributesOf(r),
  };
  return opt.flightNo ? opt : null;
}

/* ── fare attributes (instant — on every search result) ──────────────── */

const SUPPLIER_WORD = /\b(tbo|bonton)\b/i;
const title = (s: string) => (/[a-z]/.test(s) ? s : s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()));

/** TBO ResultFareType codes → readable names. */
const RESULT_FARE_TYPE: Record<string, string> = {
  RegularFare: "Regular",
  StudentFare: "Student",
  ArmedForceFare: "Armed forces",
  SeniorCitizenFare: "Senior citizen",
  CorporateFare: "Corporate",
};

/** The fare's type / brand as the search names it: FareClassification.Type
 * (TBO's fare family; Bonton's fare type is mapped there), else ResultFareType.
 * TBO's "Publish" (its published-fare marker) reads "Regular". */
export function fareTypeOf(r: AnyObj): string | undefined {
  const raw = String(r?.FareClassification?.Type ?? "").trim() || String(r?.ResultFareType ?? "").trim();
  if (!raw || SUPPLIER_WORD.test(raw)) return undefined;
  if (RESULT_FARE_TYPE[raw]) return RESULT_FARE_TYPE[raw];
  if (/^publish(ed)?(\s*fare)?$/i.test(raw)) return "Regular";
  return title(raw.replace(/Fare$/, "").trim()).slice(0, 30) || undefined;
}

/** "15 Kg" / "15KG" / "15" → "15 kg"; "1 PC" → "1 piece"; "0 Kg" → "None". */
export function bagText(v: unknown): string | undefined {
  const s = String(v ?? "").trim();
  if (!s) return undefined;
  const kg = /^(\d+(?:\.\d+)?)\s*(kgs?|kilos?)?$/i.exec(s);
  if (kg) return Number(kg[1]) === 0 ? "None" : `${Number(kg[1])} kg`;
  const pc = /^(\d+)\s*(pcs?|pieces?|p)$/i.exec(s);
  if (pc) return Number(pc[1]) === 0 ? "None" : `${pc[1]} piece${pc[1] === "1" ? "" : "s"}`;
  return s.slice(0, 20);
}

/** What the search itself says about one result's fare — no extra call. */
export function fareAttributesOf(r: AnyObj): Pick<FlightOptionInput, "fareType" | "refundable" | "baggageCheckIn" | "baggageCabin" | "fareClass"> {
  const segs: AnyObj[] = Array.isArray(r?.Segments)
    ? (r.Segments as any[]).flatMap((x: any) => (Array.isArray(x) ? x : [x])).filter(Boolean)
    : [];
  const first = segs[0] || {};
  // TBO states IsRefundable on every result (the bundled mock: NonRefundable).
  const refundable = typeof r?.IsRefundable === "boolean" ? r.IsRefundable : typeof r?.NonRefundable === "boolean" ? !r.NonRefundable : undefined;
  const out: AnyObj = {
    fareType: fareTypeOf(r),
    refundable,
    baggageCheckIn: bagText(first.Baggage),
    baggageCabin: bagText(first.CabinBaggage),
    fareClass: String(first?.Airline?.FareClass ?? "").trim().slice(0, 3) || undefined,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

/** "Flexi · Refundable · Check-in 20 kg · Cabin 7 kg" — the audit / pre-fill line. */
export function fareTermsLine(o: AnyObj): string {
  return [
    o?.fareType,
    o?.refundable === true ? "Refundable" : o?.refundable === false ? "Non-refundable" : "",
    o?.baggageCheckIn ? `Check-in ${o.baggageCheckIn}` : "",
    o?.baggageCabin ? `Cabin ${o.baggageCabin}` : "",
  ].filter(Boolean).join(" · ");
}

/* ── signing ─────────────────────────────────────────────────────────── */

const SIGNED_FIELDS: Array<keyof FlightOptionInput> = [
  "direction", "airline", "airlineCode", "flightNo", "fromCode", "toCode", "fromCity", "toCity",
  "date", "depTime", "arrTime", "stops", "durationMin", "fare", "currency", "source",
  "fareType", "refundable", "baggageCheckIn", "baggageCabin", "fareClass",
];

function canonical(o: AnyObj): string {
  return JSON.stringify(SIGNED_FIELDS.map((k) => (o[k] === undefined || o[k] === null ? null : o[k])));
}

const secret = () => `cstep-flight-options:${env.JWT_SECRET}`;
const sealKey = () => crypto.createHash("sha256").update(`cstep-flight-supplier:${env.JWT_SECRET}`).digest();

/** What a search result needs to fetch its fare rules later — server-only. */
export interface FareRef {
  supplier: FlightSupplier;
  /** TBO's search session (FareRule needs it; it lives ~15 min). */
  traceId?: string;
  /** The result in that search (Bonton: "X2~<offer key>"). */
  resultIndex?: string;
  /** The short rules the search itself carried, if any (TBO MiniFareRules, flat). */
  mini?: AnyObj[];
}

/** The fare's ref, encrypted with a fresh IV — two results from one supplier look unrelated. */
export function sealRef(r: FareRef): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", sealKey(), iv);
  const body = JSON.stringify({ s: r.supplier, t: r.traceId, ri: r.resultIndex, m: r.mini?.length ? r.mini : undefined });
  const ct = Buffer.concat([c.update(body, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}
export const sealSupplier = (s: FlightSupplier) => sealRef({ supplier: s });

/** The sealed ref back, or null if it was not sealed here. (A bare "TBO" /
 * "BONTON" is a ref sealed before fare rules — the supplier alone.) */
export function unsealRef(ref: unknown): FareRef | null {
  try {
    const buf = Buffer.from(String(ref || ""), "base64url");
    if (buf.length < 29) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", sealKey(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    const s = Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
    if ((SUPPLIERS as readonly string[]).includes(s)) return { supplier: s as FlightSupplier };
    const j = JSON.parse(s);
    if (!(SUPPLIERS as readonly string[]).includes(j?.s)) return null;
    return {
      supplier: j.s,
      ...(typeof j.t === "string" && j.t ? { traceId: j.t } : {}),
      ...(typeof j.ri === "string" && j.ri ? { resultIndex: j.ri } : {}),
      ...(Array.isArray(j.m) && j.m.length ? { mini: j.m } : {}),
    };
  } catch {
    return null;
  }
}
export const unsealSupplier = (ref: unknown): FlightSupplier | null => unsealRef(ref)?.supplier ?? null;

/** TBO's flat MiniFareRules, kept short enough to ride in a ref. */
export function compactMiniRules(mini: unknown): AnyObj[] {
  const flat = (Array.isArray(mini) ? mini : []).flat(2).filter((x: AnyObj) => x && typeof x === "object") as AnyObj[];
  return flat
    .filter((x) => /cancel|reissue|date\s*change|reschedul/i.test(String(x.Type ?? "")))
    .slice(0, 12)
    .map((x) => ({ JourneyPoints: x.JourneyPoints, Type: x.Type, From: x.From, To: x.To, Unit: x.Unit, Details: String(x.Details ?? "").slice(0, 80) }));
}

const mac = (o: AnyObj, caseId: string, supplier: string) =>
  crypto.createHmac("sha256", secret()).update(`${caseId}|${canonical(o)}|${supplier}`).digest("hex").slice(0, 32);

/** Signed per case, so a result can't be replayed onto another case. */
export function signOption(o: FlightOptionInput, caseId: string, supplier: FlightSupplier, from: Omit<FareRef, "supplier"> = {}): SignedFlightOption {
  return { ...o, ref: sealRef({ supplier, ...from }), sig: mac(o, caseId, supplier) };
}

/** The ref of an untouched search result, or null (edited / typed / forged). */
export function verifiedRef(o: AnyObj, caseId: string): FareRef | null {
  if (!o || typeof o.sig !== "string" || o.source !== "LIVE") return null;
  const ref = unsealRef(o.ref);
  if (!ref) return null;
  const a = Buffer.from(mac(o, caseId, ref.supplier));
  const b = Buffer.from(o.sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? ref : null;
}

/** The supplier of an untouched search result, or null (edited / typed / forged). */
export function verifyOption(o: AnyObj, caseId: string): FlightSupplier | null {
  return verifiedRef(o, caseId)?.supplier ?? null;
}

/* ── manual options ──────────────────────────────────────────────────── */

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Clean one option the Desk sent. Returns the stored shape, or an error. */
export type StoredFlightOption = FlightOptionInput & { fareLabel: string; fareRules?: FlightFareRules };
export function cleanSentOption(
  o: AnyObj,
  caseId: string,
): { ok: true; option: StoredFlightOption; supplier: FlightSupplier | null; ref?: string } | { ok: false; error: string } {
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
  const ref = verifiedRef(o, caseId);
  const supplier = ref?.supplier ?? null;
  const fromSearch = !!supplier;
  const option: StoredFlightOption = {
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
    // A search result stays LIVE only if it is untouched; an edited or
    // hand-typed flight is the Desk's own entry.
    source: fromSearch ? "LIVE" : "MANUAL",
    fareLabel: LIVE_FARE_WORDING,
    // What the search said about the fare — only for an untouched (signed) result.
    ...(fromSearch
      ? {
          fareType: str(o?.fareType, 30),
          refundable: typeof o?.refundable === "boolean" ? o.refundable : undefined,
          baggageCheckIn: str(o?.baggageCheckIn, 20),
          baggageCabin: str(o?.baggageCabin, 20),
          fareClass: str(o?.fareClass, 3),
        }
      : {}),
  };
  for (const k of Object.keys(option) as Array<keyof StoredFlightOption>) if (option[k] === undefined) delete option[k];
  return { ok: true, option, supplier, ...(fromSearch ? { ref: String(o.ref) } : {}) };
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
  // In whole tenths of a rupee: 12000 × 1.1 is 13200.000000000002 in floating
  // point, so an exact 10% rise would otherwise slip under the threshold.
  const fareRiseMaterial =
    ackFare !== undefined && bookedFare !== undefined && Math.round(bookedFare * 10) >= Math.round(ackFare * (1 + MATERIAL_FARE_RISE) * 10);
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
  const terms = fareTermsLine(o);
  return `${dir}: ${o.flightNo}${o.airline ? ` ${o.airline}` : ""}${o.date ? ` on ${o.date}` : ""}${times}${o.fare ? `, ${inr(o.fare)} (live fare, confirmed at booking)` : ""}${terms ? ` · ${terms}` : ""}`;
}

/* ── what a client gets ──────────────────────────────────────────────── */

/**
 * The case's flight options as any client sees them: LIVE / MANUAL only —
 * cases sent before 2026-12-21 stored the supplier in `source` — and the
 * fare wording, never the retired "indicative" flag.
 */
export function publicFlightOptions(fo: AnyObj | null | undefined): AnyObj | null | undefined {
  if (!fo || !Array.isArray(fo.options)) return fo;
  return {
    ...fo,
    options: fo.options.map((o: AnyObj) => {
      const { fareIndicative: _drop, ...rest } = o || {};
      const hotel = rest.kind === "HOTEL";
      const fareRules = rest.fareRules ? { ...rest.fareRules, wording: hotel ? (rest.source === "MANUAL" ? MANUAL_HOTEL_RULES_WORDING : HOTEL_RULES_WORDING) : FARE_RULES_WORDING } : undefined;
      return { ...rest, source: rest.source === "MANUAL" ? "MANUAL" : "LIVE", fareLabel: LIVE_FARE_WORDING, ...(fareRules ? { fareRules } : {}) };
    }),
  };
}

/** A request object for a client: options neutral, the supplier record removed. */
export function publicRequest<T extends AnyObj>(r: T): T {
  if (!r) return r;
  const { flightOptionSuppliers: _hidden, ...rest } = r as AnyObj;
  return (rest.flightOptions ? { ...rest, flightOptions: publicFlightOptions(rest.flightOptions) } : rest) as T;
}

/**
 * Same flight (number, day, times) at several fares → "Fare option 1", "2"…
 * by price, so they read as fare choices, not duplicates. Keys are list
 * positions; a flight with one fare gets no label.
 */
export function fareOptionLabels(list: AnyObj[]): Map<number, string> {
  const groups = new Map<string, number[]>();
  list.forEach((o, i) => {
    // A hotel's several rates for one stay read "Rate option 1, 2…" the same way.
    const k = o?.kind === "HOTEL"
      ? ["HOTEL", o?.stayKey, o?.hotelKey || String(o?.hotelName || "").toLowerCase().replace(/[^a-z0-9]+/g, "")].join("|")
      : [o?.direction, normFlightNo(o?.flightNo), o?.date, o?.depTime, o?.arrTime].join("|");
    groups.set(k, [...(groups.get(k) || []), i]);
  });
  const out = new Map<number, string>();
  for (const idx of groups.values()) {
    if (idx.length < 2) continue;
    const word = list[idx[0]]?.kind === "HOTEL" ? "Rate option" : "Fare option";
    [...idx].sort((a, b) => (Number(list[a]?.fare) || Infinity) - (Number(list[b]?.fare) || Infinity) || a - b)
      .forEach((i, n) => out.set(i, `${word} ${n + 1}`));
  }
  return out;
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
