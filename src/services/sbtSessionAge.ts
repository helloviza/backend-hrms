/**
 * TBO search-session age (2026-12-14). Never take money for a booking whose
 * TBO session has expired, or is about to.
 *
 * - Flights: a TraceId lives ~15 min from its Search. Checkout refuses past
 *   FLIGHT_SESSION_TTL_MS (12 min), leaving room for payment and Book/Ticket.
 * - Hotels: a BookingCode is good for 40 min from the search that returned it
 *   (TBO Op Rule 7, HOTEL_SESSION_TTL_MS).
 *
 * When a session started is stored in Mongo (models/SBTSupplierSearch.ts) at
 * Search, copied onto the quote (SBTQuote.searchedAt) at FareQuote / PreBook,
 * and checked by the checkout handler (services/sbtFulfil.ts) before any wallet
 * reservation or Razorpay order. Mongo, not memory, so a restart or a second
 * App Runner instance sees the same time. A session we have no time for is
 * treated as expired: refusing costs a new search, guessing could cost money.
 */
import mongoose from "mongoose";
import SBTSupplierSearch from "../models/SBTSupplierSearch.js";
import { HOTEL_SESSION_TTL_MS } from "./tbo.hotel.shared.js";
import { sbtLogger } from "../utils/logger.js";

export const FLIGHT_SESSION_TTL_MS = 12 * 60 * 1000;
export { HOTEL_SESSION_TTL_MS };

type Product = "FLIGHT" | "HOTEL";

/** One document holds at most this many keys (a city search can return thousands of rooms). */
const KEYS_PER_DOC = 1000;

export const FLIGHT_SESSION_EXPIRED = {
  ok: false as const,
  status: 410,
  code: "FARE_EXPIRED",
  error: "Fares have expired. Please search again; nothing has been charged.",
};
export const HOTEL_SESSION_EXPIRED = {
  ok: false as const,
  status: 410,
  code: "FARE_EXPIRED",
  error: "Your search session has expired. Please search again; nothing has been charged.",
};

const dbReady = () => mongoose.connection.readyState === 1;

/** Record that a search started a session at `searchedAt`. Best effort: a
 *  failure is logged, and the session then counts as expired at checkout. */
export async function recordSupplierSearch(
  product: Product | "HOTEL_CODE" | "FLIGHT_SPENT", keys: unknown[], searchedAt: Date, extra: { international?: boolean } = {},
): Promise<void> {
  const unique = [...new Set(keys.filter(Boolean).map(String))];
  if (!unique.length || !dbReady()) return;
  const docs = [];
  for (let i = 0; i < unique.length; i += KEYS_PER_DOC) {
    docs.push({
      product, keys: unique.slice(i, i + KEYS_PER_DOC), searchedAt,
      ...(typeof extra.international === "boolean" ? { international: extra.international } : {}),
    });
  }
  try {
    await SBTSupplierSearch.insertMany(docs, { ordered: false });
  } catch (err: any) {
    sbtLogger.error("[sbt-session] search time not stored; checkout will ask for a new search", {
      product, keys: unique.length, err: err?.message,
    });
  }
}

/** A flight Search reply: its TraceId (and a split return's ReturnTraceId). */
export async function recordFlightSearch(result: any, searchedAt: Date): Promise<void> {
  const r = result?.Response;
  await recordSupplierSearch("FLIGHT", [r?.TraceId, r?.ReturnTraceId], searchedAt);
}

/** When the latest search returning this key started, or null if none is known. */
export async function searchedAtOf(product: Product, key: unknown): Promise<Date | null> {
  if (!key || !dbReady()) return null;
  const row = (await SBTSupplierSearch.findOne({ product, keys: String(key) })
    .sort({ searchedAt: -1 })
    .select("searchedAt")
    .lean()) as { searchedAt?: Date } | null;
  return row?.searchedAt ? new Date(row.searchedAt) : null;
}

/** The latest known search time over several keys (a quote holds request and reply TraceIds). */
export async function searchedAtOfAny(product: Product, keys: unknown[]): Promise<Date | null> {
  let best: Date | null = null;
  for (const k of [...new Set(keys.filter(Boolean).map(String))]) {
    const t = await searchedAtOf(product, k);
    if (t && (!best || t > best)) best = t;
  }
  return best;
}

/**
 * Hotels: record a /search or /rooms result's BookingCodes with when the
 * search ran, and each code's (and hotel's) domestic / international as the
 * server classified it — one row per class, so /prebook on any instance, after
 * a restart, prices the room the way it was shown (was an in-memory Map).
 */
export async function recordHotelSearch(
  searchedAt: Date,
  entries: Array<{ bookingCode?: unknown; hotelCode?: unknown; international?: boolean | null }>,
): Promise<void> {
  const byClass = new Map<string, { codes: unknown[]; hotels: unknown[] }>();
  for (const e of entries) {
    const k = typeof e.international === "boolean" ? String(e.international) : "unknown";
    const g = byClass.get(k) ?? { codes: [], hotels: [] };
    if (e.bookingCode) g.codes.push(e.bookingCode);
    if (e.hotelCode && typeof e.international === "boolean") g.hotels.push(e.hotelCode);
    byClass.set(k, g);
  }
  for (const [k, g] of byClass) {
    const extra = k === "unknown" ? {} : { international: k === "true" };
    await recordSupplierSearch("HOTEL", g.codes, searchedAt, extra);
    if (g.hotels.length) await recordSupplierSearch("HOTEL_CODE", g.hotels, searchedAt, extra);
  }
}

/** Domestic / international recorded for a hotel BookingCode ("HOTEL") or hotel
 *  code ("HOTEL_CODE") by the latest search that classified it; null if none. */
export async function internationalOf(product: "HOTEL" | "HOTEL_CODE", key: unknown): Promise<boolean | null> {
  if (!key || !dbReady()) return null;
  try {
    const row = (await SBTSupplierSearch.findOne({ product, keys: String(key), international: { $in: [true, false] } })
      .sort({ searchedAt: -1 })
      .select("international")
      .lean()) as { international?: boolean } | null;
    return typeof row?.international === "boolean" ? row.international : null;
  } catch (err: any) {
    sbtLogger.warn("[sbt-session] domestic / international not read", { product, err: err?.message });
    return null;
  }
}

/** No known start, or older than the TTL. */
export function sessionExpired(searchedAt: Date | string | null | undefined, ttlMs: number, now = Date.now()): boolean {
  if (!searchedAt) return true;
  const t = new Date(searchedAt).getTime();
  if (!Number.isFinite(t)) return true;
  return now - t > ttlMs;
}

/** How long ago the session started, for the browser's timer (skew-free). */
export function sessionAgeMs(searchedAt: Date | null | undefined, now = Date.now()): number | null {
  if (!searchedAt) return null;
  return Math.max(0, now - new Date(searchedAt).getTime());
}

/** After a successful hotel Book: the BookingCode is spent. */
export async function forgetHotelBookingCode(bookingCode: unknown): Promise<void> {
  if (!bookingCode || !dbReady()) return;
  try {
    await SBTSupplierSearch.updateMany({ product: "HOTEL", keys: String(bookingCode) }, { $pull: { keys: String(bookingCode) } });
  } catch (err: any) {
    sbtLogger.warn("[sbt-session] booked BookingCode not cleared", { err: err?.message });
  }
}

/** /prebook, validate and /book: is this BookingCode's session still open? */
export async function hotelBookingCodeOpen(bookingCode: unknown, now = Date.now()): Promise<boolean> {
  return !sessionExpired(await searchedAtOf("HOTEL", bookingCode), HOTEL_SESSION_TTL_MS, now);
}

/**
 * A failed Ticket / Book ends its TraceId at TBO: a second try on it only
 * comes back "Your session (TraceId) is expired" (incidents 2026-12-12,
 * -17, -23). Recorded so the next checkout on it is refused before any money
 * moves ("search again"), not charged and refunded again. Best effort.
 */
export async function markFlightTraceSpent(traceIds: unknown[]): Promise<void> {
  await recordSupplierSearch("FLIGHT_SPENT", traceIds, new Date());
}

/** Has a failed Ticket / Book ended any of these TraceIds since the latest
 *  Search that returned it? (Same rule as searchedAtOf: the latest Search wins.) */
export async function flightTraceSpent(traceIds: unknown[]): Promise<boolean> {
  const keys = [...new Set(traceIds.filter(Boolean).map(String))];
  if (!keys.length || !dbReady()) return false;
  const spent = (await SBTSupplierSearch.find({ product: "FLIGHT_SPENT", keys: { $in: keys } })
    .select("keys searchedAt").lean()) as Array<{ keys: string[]; searchedAt: Date }>;
  for (const key of keys) {
    const at = spent.filter((s) => s.keys.includes(key)).map((s) => new Date(s.searchedAt).getTime());
    if (!at.length) continue;
    const searched = await searchedAtOf("FLIGHT", key);
    if (!searched || Math.max(...at) >= searched.getTime()) return true;
  }
  return false;
}

/** Checkout, flights: every leg's quote must still be inside its TraceId's
 *  session, and no failed Ticket / Book may have ended it (markFlightTraceSpent).
 *  Each leg carries its own TraceId (a round trip has two). A leg
 *  from another supplier (Bonton) carries its own search time and its own
 *  session length (ttlMs); it is never looked up by TBO TraceId. */
export async function flightLegsExpired(
  legs: Array<{ searchedAt?: Date | string | null; traceIds?: string[]; ttlMs?: number }>,
  now = Date.now(),
): Promise<boolean> {
  if (!legs.length) return true;
  for (const leg of legs) {
    const own = typeof leg.ttlMs === "number" && leg.ttlMs > 0;
    if (!own && await flightTraceSpent(leg.traceIds || [])) return true;
    const at = leg.searchedAt || (own ? null : await searchedAtOfAny("FLIGHT", leg.traceIds || []));
    if (sessionExpired(at, own ? leg.ttlMs! : FLIGHT_SESSION_TTL_MS, now)) return true;
  }
  return false;
}

/**
 * The age to report to the browser for a session whose real length is ttlMs:
 * the browser counts down FLIGHT_SESSION_TTL_MS (frontend lib/sbtSession.ts),
 * so this shifts the age to make that countdown end when this session does.
 * null when the start is unknown (the browser then treats it as expired).
 */
export function browserSessionAgeMs(searchedAt: Date | null | undefined, ttlMs: number, now = Date.now()): number | null {
  const age = sessionAgeMs(searchedAt, now);
  if (age == null) return null;
  return Math.max(0, age + FLIGHT_SESSION_TTL_MS - ttlMs);
}

/** Checkout, hotels: the quote's search time, else the BookingCode's. */
export async function hotelQuoteExpired(
  q: { searchedAt?: Date | string | null; bookingCode?: string },
  now = Date.now(),
): Promise<boolean> {
  const at = q.searchedAt || (await searchedAtOf("HOTEL", q.bookingCode));
  return sessionExpired(at, HOTEL_SESSION_TTL_MS, now);
}
