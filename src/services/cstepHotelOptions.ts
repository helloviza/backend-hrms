// apps/backend/src/services/cstepHotelOptions.ts
//
// CSTEP travel-options loop — hotels (2026-12-21). The flight loop
// (cstepFlightOptions.ts) carries hotel options in the same proposal: one
// send, one OPTIONS_SENT, one acknowledgement across flights and stays. This
// module is the hotel half that is not route plumbing:
//
//   hotelOptionFromRoom   one TBO room rate → the option fields (instant
//                         attributes: room type, board, refundable Y/N)
//   signHotelOption /     every search rate carries an HMAC of its fields, so
//   verifiedHotelRef      a sent rate stays LIVE only when it is exactly what
//                         the search returned; anything else is MANUAL
//   cleanSentHotelOption  validation + the stored shape
//   compareHotelBooking   acknowledged stay vs the HOTEL line booked for it
//
// The supplier never reaches a client: a rate says LIVE or MANUAL. Its
// BookingCode, hotel code and the search's own cancellation tiers ride sealed
// (AES-256-GCM) in `ref`; the case keeps the ref in flightOptionSuppliers
// (select: false). A client sees an opaque `hotelKey` (HMAC of the hotel
// code) — enough to keep one hotel per stay, nothing a supplier could be read
// from. Fares are the workspace's selling fare (SBT hotel margin), live when
// searched, confirmed at booking (LIVE_FARE_WORDING).
import crypto from "crypto";
import { env } from "../config/env.js";
import { HOTEL_RULES_WORDING, LIVE_FARE_WORDING, type FareRuleRow } from "./cstepFlightOptions.js";

export { HOTEL_RULES_WORDING };

type AnyObj = Record<string, any>;

export type HotelSupplier = "TBO";
const SUPPLIERS: readonly HotelSupplier[] = ["TBO"];

export const HOTEL_RULES_UNAVAILABLE_NOTE = "The hotel's detailed cancellation policy wasn't available for this rate — the Travel Desk confirms it at booking.";

/** Rates of one hotel sent for one stay. */
export const HOTEL_RATES_MIN = 1;
export const HOTEL_RATES_MAX = 4;
/** Stays (destinations) one proposal may carry. */
export const HOTEL_STAYS_MAX = 3;
/** The longest stay a search / option may cover. */
export const HOTEL_MAX_NIGHTS = 30;

/** A stay's cancellation policy as any client sees it — never the supplier. */
export interface HotelStayRules {
  status: "OK" | "UNAVAILABLE";
  asOf: string;
  /** Free cancellation up to and including this day (YYYY-MM-DD), when there is one. */
  freeCancelUntil?: string;
  cancellation: FareRuleRow[];
  /** Kept for the shared rules shape (flights: change rules); always empty. */
  change: FareRuleRow[];
  note?: string;
  wording: string;
}

/** One hotel rate as the Desk sees it in results and as it is stored on the case. */
export interface HotelOptionInput {
  kind: "HOTEL";
  /** "<city>|<check-in>|<check-out>" — one stay of the trip. */
  stayKey: string;
  hotelName: string;
  /** Opaque per hotel (HMAC of the supplier's code); LIVE only. */
  hotelKey?: string;
  /** Street / locality, as the catalogue gives it. */
  area?: string;
  city: string;
  starRating?: number;
  roomType: string;
  /** "Room only", "Breakfast", "Half board"… */
  board?: string;
  inclusions?: string[];
  checkIn: string;
  checkOut: string;
  nights: number;
  /** The stay's total (all nights), selling fare. */
  fare?: number;
  farePerNight?: number;
  currency?: string;
  source: "LIVE" | "MANUAL";
  /** As the search states it; absent when it doesn't say. */
  refundable?: boolean;
}

export interface SignedHotelOption extends HotelOptionInput {
  ref: string;
  sig: string;
}

/** What a rate needs to read its cancellation policy later — server-only. */
export interface HotelRef {
  supplier: HotelSupplier;
  /** The supplier's rate key (TBO BookingCode — PreBook needs it; lives 40 min). */
  bookingCode?: string;
  hotelCode?: string;
  /** The tiers the search itself carried (TBO CancelPolicies). */
  tiers?: AnyObj[];
  /** Our cost of the stay, to read a fixed charge as a share — never shown. */
  net?: number;
  checkIn?: string;
  checkOut?: string;
}

/* ── small helpers ───────────────────────────────────────────────────── */

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const text = (v: unknown, max = 120) => (typeof v === "string" || typeof v === "number" ? String(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
const SUPPLIER_WORD = /\b(tbo|tbo\s*holidays?)\b/i;

/** "Bengaluru" / " bengaluru " → "bengaluru" — for keys, never for display. */
export const normPlace = (s: unknown) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
/** "The Leela Palace, Bengaluru" vs "the leela palace bengaluru" → same. */
export const normHotelName = (s: unknown) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");

export function stayKeyOf(city: unknown, checkIn: unknown, checkOut: unknown): string {
  return [normPlace(city), String(checkIn || ""), String(checkOut || "")].join("|");
}

/** Nights between two YYYY-MM-DD days (0 when not a valid forward range). */
export function nightsBetween(checkIn: unknown, checkOut: unknown): number {
  if (!DAY.test(String(checkIn)) || !DAY.test(String(checkOut))) return 0;
  const n = Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86_400_000);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const STAR_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5 };
/** 4 / "4" / "FourStar" / "4.5" → 1..5, else undefined. */
export function starsOf(v: unknown): number | undefined {
  if (typeof v === "number" && v > 0) return Math.min(5, Math.round(v));
  const s = String(v ?? "").trim().toLowerCase();
  const digit = s.match(/[1-5]/);
  if (digit) return Number(digit[0]);
  const word = s.match(/^(one|two|three|four|five)/);
  return word ? STAR_WORDS[word[1]] : undefined;
}

/** TBO MealType ("Room_Only", "BreakFast", "Breakfast Included"…) → "Room only", "Breakfast"… */
export function boardOf(v: unknown): string | undefined {
  const s = text(v, 60).replace(/_/g, " ").toLowerCase();
  if (!s || SUPPLIER_WORD.test(s)) return undefined;
  if (/^room\s*only$/.test(s)) return "Room only";
  if (/^break\s*fast(\s*included)?$/.test(s) || /^bed\s*(and|&)\s*breakfast$/.test(s)) return "Breakfast";
  if (/^half\s*board/.test(s)) return "Half board";
  if (/^full\s*board/.test(s)) return "Full board";
  if (/^all\s*inclusive/.test(s)) return "All inclusive";
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** TBO "DD-MM-YYYY HH:mm:ss" (or ISO) → "YYYY-MM-DD", no time-zone shift. */
export function tboDay(v: unknown): string | null {
  const s = String(v ?? "").trim();
  const dmy = s.match(/^(\d{2})[-/](\d{2})[-/](\d{4})/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return iso ? iso[1] : null;
}

/** Today in IST, YYYY-MM-DD. */
export function istToday(now: Date = new Date()): string {
  return new Date(now.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
}

const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
const fmtDay = (d: string) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/* ── one search rate ─────────────────────────────────────────────────── */

/** A room's name: TBO gives Name as an array (one per room of the booking). */
function roomTypeOf(room: AnyObj): string {
  const n = room?.Name ?? room?.RoomTypeName;
  const s = Array.isArray(n) ? [...new Set(n.map((x) => text(x)).filter(Boolean))].join(", ") : text(n);
  return s.replace(SUPPLIER_WORD, "").trim().slice(0, 120);
}

function inclusionsOf(room: AnyObj): string[] | undefined {
  const inc = room?.Inclusion ?? room?.inclusions;
  const list = (Array.isArray(inc) ? inc : String(inc ?? "").split(",")).map((x) => text(x, 60)).filter((x) => x && !SUPPLIER_WORD.test(x));
  return list.length ? list.slice(0, 4) : undefined;
}

/** TBO's word on refundability: IsRefundable, else the tiers, else unknown. */
export function refundableOf(room: AnyObj): boolean | undefined {
  if (typeof room?.IsRefundable === "boolean") return room.IsRefundable;
  const tiers = Array.isArray(room?.CancelPolicies) ? room.CancelPolicies : [];
  if (!tiers.length) return undefined;
  return tiers.some((t: AnyObj) => Number(t?.CancellationCharge) === 0);
}

/**
 * One priced room of a hotel → the option (null when it has no price or no
 * name). `selling` is the workspace's selling total for the stay (the search
 * service's `_displayTotalFare`), never our net.
 */
export function hotelOptionFromRoom(
  hotel: AnyObj,
  room: AnyObj,
  stay: { city: string; checkIn: string; checkOut: string },
  selling: number | undefined,
): HotelOptionInput | null {
  const nights = nightsBetween(stay.checkIn, stay.checkOut);
  const roomType = roomTypeOf(room);
  const hotelName = text(hotel?.HotelName).replace(SUPPLIER_WORD, "").trim();
  if (!nights || !roomType || !hotelName) return null;
  const fare = Number(selling);
  if (!Number.isFinite(fare) || fare <= 0) return null;
  const opt: HotelOptionInput = {
    kind: "HOTEL",
    stayKey: stayKeyOf(stay.city, stay.checkIn, stay.checkOut),
    hotelName,
    area: text(hotel?.Address, 100) || undefined,
    city: text(hotel?.CityName) || stay.city,
    starRating: starsOf(hotel?.HotelRating ?? hotel?.StarRating),
    roomType,
    board: boardOf(room?.MealType),
    inclusions: inclusionsOf(room),
    checkIn: stay.checkIn,
    checkOut: stay.checkOut,
    nights,
    fare: Math.round(fare),
    farePerNight: Math.round(fare / nights),
    currency: String(room?.Currency || hotel?.Currency || "INR").toUpperCase().slice(0, 3),
    source: "LIVE",
    refundable: refundableOf(room),
  };
  for (const k of Object.keys(opt) as Array<keyof HotelOptionInput>) if (opt[k] === undefined) delete opt[k];
  return opt;
}

/* ── signing / sealing ───────────────────────────────────────────────── */

const SIGNED_FIELDS: Array<keyof HotelOptionInput> = [
  "kind", "stayKey", "hotelName", "hotelKey", "area", "city", "starRating", "roomType", "board", "inclusions",
  "checkIn", "checkOut", "nights", "fare", "farePerNight", "currency", "source", "refundable",
];
const canonical = (o: AnyObj) => JSON.stringify(SIGNED_FIELDS.map((k) => (o[k] === undefined || o[k] === null ? null : o[k])));
const secret = () => `cstep-hotel-options:${env.JWT_SECRET}`;
const sealKey = () => crypto.createHash("sha256").update(`cstep-hotel-supplier:${env.JWT_SECRET}`).digest();

/** The hotel's opaque key: the same hotel reads the same within a case, unrelated across cases. */
export const hotelKeyFor = (hotelCode: string, caseId: string) =>
  crypto.createHmac("sha256", secret()).update(`hotel|${caseId}|${hotelCode}`).digest("hex").slice(0, 16);

export function sealHotelRef(r: HotelRef): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", sealKey(), iv);
  const body = JSON.stringify({ k: "H", s: r.supplier, bc: r.bookingCode, hc: r.hotelCode, cp: r.tiers?.length ? r.tiers : undefined, n: r.net, ci: r.checkIn, co: r.checkOut });
  const ct = Buffer.concat([c.update(body, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}

export function unsealHotelRef(ref: unknown): HotelRef | null {
  try {
    const buf = Buffer.from(String(ref || ""), "base64url");
    if (buf.length < 29) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", sealKey(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    const j = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8"));
    if (j?.k !== "H" || !(SUPPLIERS as readonly string[]).includes(j?.s)) return null;
    return {
      supplier: j.s,
      ...(typeof j.bc === "string" && j.bc ? { bookingCode: j.bc } : {}),
      ...(typeof j.hc === "string" && j.hc ? { hotelCode: j.hc } : {}),
      ...(Array.isArray(j.cp) && j.cp.length ? { tiers: j.cp } : {}),
      ...(Number(j.n) > 0 ? { net: Number(j.n) } : {}),
      ...(typeof j.ci === "string" ? { checkIn: j.ci } : {}),
      ...(typeof j.co === "string" ? { checkOut: j.co } : {}),
    };
  } catch {
    return null;
  }
}

/** TBO's tiers, kept short enough to ride in a ref. */
export function compactTiers(list: unknown): AnyObj[] {
  return (Array.isArray(list) ? list : [])
    .filter((t: AnyObj) => t && typeof t === "object")
    .slice(0, 8)
    .map((t: AnyObj) => ({ FromDate: String(t.FromDate ?? "").slice(0, 19), ChargeType: t.ChargeType, CancellationCharge: Number(t.CancellationCharge) }));
}

const mac = (o: AnyObj, caseId: string, supplier: string) =>
  crypto.createHmac("sha256", secret()).update(`${caseId}|${canonical(o)}|${supplier}`).digest("hex").slice(0, 32);

/** Signed per case, so a rate can't be replayed onto another case. */
export function signHotelOption(o: HotelOptionInput, caseId: string, ref: HotelRef): SignedHotelOption {
  const withKey: HotelOptionInput = ref.hotelCode ? { ...o, hotelKey: hotelKeyFor(ref.hotelCode, caseId) } : o;
  return { ...withKey, ref: sealHotelRef(ref), sig: mac(withKey, caseId, ref.supplier) };
}

/** The ref of an untouched search rate, or null (edited / typed / forged). */
export function verifiedHotelRef(o: AnyObj, caseId: string): HotelRef | null {
  if (!o || o.kind !== "HOTEL" || typeof o.sig !== "string" || o.source !== "LIVE") return null;
  const ref = unsealHotelRef(o.ref);
  if (!ref) return null;
  const a = Buffer.from(mac(o, caseId, ref.supplier));
  const b = Buffer.from(o.sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? ref : null;
}

/* ── a sent option ───────────────────────────────────────────────────── */

export type StoredHotelOption = HotelOptionInput & { fareLabel: string; freeCancelUntil?: string; fareRules?: HotelStayRules };

/** Clean one hotel option the Desk sent. Returns the stored shape, or an error. */
export function cleanSentHotelOption(
  o: AnyObj,
  caseId: string,
): { ok: true; option: StoredHotelOption; supplier: HotelSupplier | null; ref?: string } | { ok: false; error: string } {
  const hotelName = text(o?.hotelName);
  if (!hotelName) return { ok: false, error: "Each hotel option needs the hotel's name" };
  const city = text(o?.city, 80);
  if (!city) return { ok: false, error: `${hotelName}: enter the city` };
  const roomType = text(o?.roomType);
  if (!roomType) return { ok: false, error: `${hotelName}: enter the room type` };
  const checkIn = text(o?.checkIn, 10);
  const checkOut = text(o?.checkOut, 10);
  const nights = nightsBetween(checkIn, checkOut);
  if (!nights) return { ok: false, error: `${hotelName}: check-out must be after check-in (YYYY-MM-DD)` };
  if (nights > HOTEL_MAX_NIGHTS) return { ok: false, error: `${hotelName}: a stay is at most ${HOTEL_MAX_NIGHTS} nights` };
  const fare = o?.fare === undefined || o?.fare === null || o?.fare === "" ? undefined : Number(o.fare);
  if (fare !== undefined && (!Number.isFinite(fare) || fare < 0)) return { ok: false, error: `${hotelName}: the fare must be a positive number` };
  const stars = o?.starRating === undefined || o?.starRating === null || o?.starRating === "" ? undefined : starsOf(o.starRating);
  const ref = verifiedHotelRef(o, caseId);
  const supplier = ref?.supplier ?? null;
  const fromSearch = !!supplier;
  const option: StoredHotelOption = {
    kind: "HOTEL",
    stayKey: stayKeyOf(city, checkIn, checkOut),
    hotelName,
    ...(fromSearch && typeof o.hotelKey === "string" ? { hotelKey: o.hotelKey.slice(0, 32) } : {}),
    area: text(o?.area, 100) || undefined,
    city,
    starRating: stars,
    roomType,
    board: text(o?.board, 40) || undefined,
    inclusions: fromSearch && Array.isArray(o?.inclusions) ? o.inclusions.map((x: unknown) => text(x, 60)).filter(Boolean).slice(0, 4) : undefined,
    checkIn,
    checkOut,
    nights,
    fare: fare === undefined ? undefined : Math.round(fare),
    farePerNight: fare === undefined ? undefined : Math.round(fare / nights),
    currency: (text(o?.currency, 3) || "INR").toUpperCase(),
    // A search rate stays LIVE only if it is untouched; an edited or
    // hand-typed hotel is the Desk's own entry.
    source: fromSearch ? "LIVE" : "MANUAL",
    // Refundability: the search's word on a LIVE rate; on a typed one, what the Desk says.
    refundable: typeof o?.refundable === "boolean" ? o.refundable : undefined,
    fareLabel: LIVE_FARE_WORDING,
  };
  if (fromSearch && Array.isArray(option.inclusions) && !option.inclusions.length) delete option.inclusions;
  for (const k of Object.keys(option) as Array<keyof StoredHotelOption>) if (option[k] === undefined) delete option[k];
  return { ok: true, option, supplier, ...(fromSearch ? { ref: String(o.ref) } : {}) };
}

/* ── cancellation policy (tiers → what a traveller reads) ────────────── */

const isPercent = (ct: unknown) => ct === "Percentage" || ct === "Percent" || ct === 2 || ct === "2";

/**
 * TBO tiers ("from this day, this charge") → rows, longest notice first, and
 * the free-cancellation day when there is one still ahead. A fixed charge is
 * shown as the share of the stay it is (TBO's amount is on our net — never
 * shown); without our net it reads "As per hotel policy". A free window that
 * is already over is not free (the shared SBT display rule).
 */
export function hotelRulesFromTiers(
  tiers: unknown,
  ctx: { refundable?: boolean; net?: number; checkIn?: string },
  now: Date = new Date(),
): HotelStayRules {
  const today = istToday(now);
  const list = (Array.isArray(tiers) ? tiers : [])
    .map((t: AnyObj) => ({ from: tboDay(t?.FromDate), pct: isPercent(t?.ChargeType), charge: Number(t?.CancellationCharge) }))
    .filter((t) => t.from && Number.isFinite(t.charge) && t.charge >= 0) as Array<{ from: string; pct: boolean; charge: number }>;
  list.sort((a, b) => a.from.localeCompare(b.from));
  if (!list.length) return unavailableHotelRules(now);

  const share = (t: { pct: boolean; charge: number }) => {
    if (t.charge === 0) return 0;
    if (t.pct) return Math.min(100, Math.round(t.charge));
    return ctx.net && ctx.net > 0 ? Math.min(100, Math.round((t.charge / ctx.net) * 100)) : null;
  };
  const rows: FareRuleRow[] = [];
  let freeCancelUntil: string | undefined;
  list.forEach((t, i) => {
    const next = list[i + 1];
    const s = share(t);
    // A tier that ends before today is history — not shown.
    if (next && next.from <= today) return;
    const start = t.from < today ? today : t.from;
    const window = next ? `${fmtDay(start)} to ${fmtDay(dayBefore(next.from))}` : `From ${fmtDay(start)}`;
    const charge = s === 0 ? "Free cancellation" : s === null ? "As per hotel policy" : s >= 100 ? "100% of the stay (non-refundable)" : `${s}% of the stay`;
    if (s === 0 && ctx.refundable !== false) freeCancelUntil = next ? dayBefore(next.from) : ctx.checkIn ? dayBefore(ctx.checkIn) : undefined;
    rows.push({ window, charge });
  });
  // TBO writes the first tier from the booking day; before it, cancelling is free too.
  if (freeCancelUntil && freeCancelUntil < today) freeCancelUntil = undefined;
  if (!rows.length) return unavailableHotelRules(now);
  return {
    status: "OK",
    asOf: now.toISOString(),
    ...(freeCancelUntil ? { freeCancelUntil } : {}),
    cancellation: rows,
    change: [],
    note: "Charges are a share of the stay's price. A no-show is charged as the hotel's policy states.",
    wording: HOTEL_RULES_WORDING,
  };
}

export const unavailableHotelRules = (now = new Date()): HotelStayRules => ({
  status: "UNAVAILABLE",
  asOf: now.toISOString(),
  cancellation: [],
  change: [],
  note: HOTEL_RULES_UNAVAILABLE_NOTE,
  wording: HOTEL_RULES_WORDING,
});

/* ── acknowledged vs booked ──────────────────────────────────────────── */

/** A fare this much above the acknowledged one is a material change (same as flights). */
export const MATERIAL_HOTEL_FARE_RISE = 0.1;

export interface HotelBookingComparison {
  kind: "HOTEL";
  stayKey: string;
  ackOptionId?: any;
  ackHotelName?: string;
  ackFare?: number;
  bookedLineId?: any;
  bookedHotelName?: string;
  bookedFare?: number;
  hotelDeviates: boolean;
  fareDeviates: boolean;
  material: boolean;
  /** For the shared comparison shape (flights: deviation of the flight). */
  flightDeviates: boolean;
}

/**
 * The acknowledged rate against the HOTEL line booked for that stay
 * (undefined line = nothing booked). A line with no hotel name recorded
 * cannot be matched, so it counts as a different hotel.
 */
export function compareHotelBooking(ack: AnyObj, line: AnyObj | undefined): HotelBookingComparison {
  const ackFare = Number(ack?.fare) > 0 ? Number(ack.fare) : undefined;
  const bookedFare = line && Number(line.amount) > 0 ? Number(line.amount) : undefined;
  const bookedHotelName = line?.hotelName ? String(line.hotelName) : undefined;
  const hotelDeviates = !line || !bookedHotelName || normHotelName(bookedHotelName) !== normHotelName(ack?.hotelName);
  const fareDeviates = ackFare !== undefined && bookedFare !== undefined ? Math.round(ackFare) !== Math.round(bookedFare) : false;
  // In whole tenths of a rupee: 12000 × 1.1 is 13200.000000000002 in floating point.
  const fareRiseMaterial =
    ackFare !== undefined && bookedFare !== undefined && Math.round(bookedFare * 10) >= Math.round(ackFare * (1 + MATERIAL_HOTEL_FARE_RISE) * 10);
  return {
    kind: "HOTEL",
    stayKey: String(ack?.stayKey || ""),
    ackOptionId: ack?._id,
    ackHotelName: ack?.hotelName,
    ackFare,
    bookedLineId: line?._id,
    bookedHotelName,
    bookedFare,
    hotelDeviates,
    fareDeviates,
    material: hotelDeviates || fareRiseMaterial,
    flightDeviates: false,
  };
}

const inr = (n?: number) => (n === undefined ? "—" : `₹${Math.round(n).toLocaleString("en-IN")}`);
const stayCity = (stayKey: string) => {
  const c = String(stayKey || "").split("|")[0];
  return c ? c.replace(/\b[a-z]/g, (x) => x.toUpperCase()) : "Hotel";
};

/** "Hotel, Pune: Hyatt → Marriott · fare ₹12,000 → ₹14,500" — the audit / email line. */
export function hotelComparisonLine(c: HotelBookingComparison): string {
  const where = `Hotel, ${stayCity(c.stayKey)}`;
  if (!c.bookedLineId) return `${where}: acknowledged ${c.ackHotelName} — no hotel booked for this stay`;
  const hotel = c.hotelDeviates ? `${c.ackHotelName} → ${c.bookedHotelName || "hotel not recorded"}` : `${c.ackHotelName} as acknowledged`;
  const fare = c.fareDeviates ? ` · fare ${inr(c.ackFare)} → ${inr(c.bookedFare)}` : "";
  return `${where}: ${hotel}${fare}`;
}

/** "Room only · Non-refundable · free cancellation until 12 Jan 2027" — the audit / pre-fill line. */
export function hotelTermsLine(o: AnyObj): string {
  const free = o?.freeCancelUntil || o?.fareRules?.freeCancelUntil;
  return [
    o?.board,
    o?.refundable === true ? "Refundable" : o?.refundable === false ? "Non-refundable" : "",
    free ? `free cancellation until ${fmtDay(String(free))}` : "",
  ].filter(Boolean).join(" · ");
}

/** "Hotel, Pune: Taj Blue Diamond — Deluxe King, 12→14 Jan (2 nights), ₹12,000 (live fare, confirmed at booking) · Breakfast · Refundable" */
export function hotelPickLine(o: AnyObj): string {
  const terms = hotelTermsLine(o);
  return `Hotel, ${o.city}: ${o.hotelName} — ${o.roomType}, ${o.checkIn}→${o.checkOut} (${o.nights} night${o.nights === 1 ? "" : "s"})${o.fare ? `, ${inr(o.fare)} (live fare, confirmed at booking)` : ""}${terms ? ` · ${terms}` : ""}`;
}

/* ── search pre-fill ──────────────────────────────────────────────────── */

export interface HotelSearchDefaults {
  city?: string;
  checkIn?: string;
  checkOut?: string;
}

/**
 * The Desk's hotel search, pre-filled from the request: the first stop of a
 * domestic trip (the first station's To), check-in on the departure day,
 * check-out on the return day. An international request names countries,
 * not cities: the dates are filled, the city is the Desk's.
 */
export function hotelSearchDefaults(doc: AnyObj): HotelSearchDefaults {
  const t = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const stations = Array.isArray(doc?.stations) ? doc.stations : [];
  const city = doc?.type !== "INTERNATIONAL" ? t(stations[0]?.to) : undefined;
  const checkIn = t(doc?.departureDate);
  const ret = t(doc?.returnDate);
  const checkOut = ret && checkIn && ret > checkIn ? ret : undefined;
  return { ...(city ? { city } : {}), ...(checkIn ? { checkIn } : {}), ...(checkOut ? { checkOut } : {}) };
}
