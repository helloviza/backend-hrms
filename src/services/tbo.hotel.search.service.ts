// TBO hotel search service. Single source of truth for the hotel search flow
// — called by both /api/sbt/hotels/search and /api/v1/copilot/travel/hotels/search
// so concierge and SBT see byte-for-byte identical TBO results.
//
// Output is margin-applied. The route layer is responsible for any side-effects
// like writing to a search cache or registering BookingCode timestamps.

import { randomUUID } from "crypto";
import { logTBOCall } from "../utils/tboFileLogger.js";
import {
  type HotelCity,
} from "../shared/cities.js";
import {
  resolveCityCode as resolveCityCodeAgainstCatalog,
  TBOHotelMaster,
} from "../jobs/static-data-refresh.js";
import {
  type HotelCodeEntry,
  cityCache,
  fetchCityList,
  fetchHotelCodeList,
  hotelAuthHeader,
  hotelNameIndex,
  validatePaxRooms,
  normalizeRoom,
  chunk,
  CITY_CACHE_TTL,
  tidyCityName,
} from "./tbo.hotel.shared.js";
import { applyMarginWithFloor, hotelMarginBase } from "../utils/margin.js";
import { resolveMargin, hotelCountries, isInternationalCountry } from "./sbtMargin.js";
import { sbtLogger } from "../utils/logger.js";
import { TBO_URLS } from "../config/tboUrls.js";

// Re-export the cityCache for backward compat if anything imports it from here.
// Anything new should import directly from tbo.hotel.shared.
export { cityCache, CITY_CACHE_TTL };

export interface HotelSearchInput {
  CityCode?: string;
  CityName?: string;
  CheckIn: string;
  CheckOut: string;
  Rooms?: any[];
  GuestNationality?: string;
  CountryCode?: string;
  HotelCodes?: string[];
  /** With HotelCodes: names / stars / address / position per code (area search, from tbohoteldetails). */
  HotelMeta?: HotelCodeEntry[];
  Filters?: {
    Refundable?: boolean;
    NoOfRooms?: number;
    MealType?: string;
    StarRating?: number;
  };
  /** The caller's workspace (server-resolved) — whose margin prices the results. */
  workspaceId?: unknown;
}

export interface HotelSearchOutput {
  ok: true;
  hotels: any[];
  searchId: string;
  searchTs: number;
  cityName: string;
  countryCode: string;
  apiErrorBatches: number;
  totalBatches: number;
  marginPct: number;
  /** With opts.firstResultsMs: the batches still being priced (null = this is everything). */
  pending?: HotelSearchPending | null;
}

export interface HotelSearchOptions {
  /** Return at this many ms with the batches priced so far (never an empty page
   *  while batches are out); the rest come through `pending`. Omit = wait for all. */
  firstResultsMs?: number;
}

/** The rest of a search that returned early. */
export interface HotelSearchPending {
  /** Batches still out (a retry included). */
  outstanding(): number;
  /** Hotels priced and not yet taken. */
  available(): number;
  /** Resolves when another batch is in, everything is in, or `ms` passes. */
  waitForMore(ms: number): Promise<void>;
  /** Hotels priced since the last take — metadata and margin applied like the first page. */
  takeMore(): Promise<any[]>;
  /** Every batch is in. */
  settled: Promise<void>;
}

export type HotelSearchError =
  | { ok: false; status: 400; error: string }
  | { ok: false; status: 404; code: "NO_HOTELS_FOUND"; message: string }
  | { ok: false; status: 502; code: "HOTEL_API_ERROR"; message: string };

export function isHotelSearchError(
  r: HotelSearchOutput | HotelSearchError,
): r is HotelSearchError {
  return r.ok === false;
}

const ALLOWED_MEAL_TYPES = new Set([
  "All", "Room_Only", "BreakFast", "Half_Board",
  "Full_Board", "All_Inclusive_All_Meal",
]);

// Phase 4 perf fix: price only the top-N best hotels (by star rating) read from
// the local catalog, instead of the full live city code list (3.5k–13k codes →
// ~49–134 serial batches). Tunable.
// NOTE: hotels ranked below SEARCH_TOP_N do NOT appear until pagination lands.
const SEARCH_TOP_N = 400;

function envInt(name: string, fallback: number, min: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

// ── Fast first results (perf/hotel-search-fast) ─────────────────────────────
// A search used to wait for its slowest TBO call: 4 calls of 100 hotels, TBO
// allowed 23 s each, so one slow supplier held the whole page (10–14 s seen).
// Now: calls of 50 hotels, TBO allowed 8 s, one retry for a call that times
// out, and the route returns what is priced at ~4 s with the rest following.
// All env-tunable without a redeploy (read per search).

/** Hotels per TBO /Search call (was 100): a smaller call answers sooner, and a slow supplier holds back 50 hotels, not 100. */
export const searchBatchSize = () => envInt("SBT_SEARCH_BATCH_SIZE", 50, 1);
/** TBO /Search calls one search runs at once: 8 = a 400-hotel city search in one wave (8 × 50). */
const searchMaxConcurrent = () => envInt("SBT_SEARCH_MAX_CONCURRENT", 8, 1);
/** TBO /Search calls in flight across every search on this instance; more wait their turn, never dropped. */
const searchGlobalMax = () => envInt("SBT_SEARCH_GLOBAL_MAX", 24, 1);
/** Seconds TBO may spend on one /Search call (its ResponseTime; was 23). */
export const searchTboResponseSeconds = () => envInt("SBT_SEARCH_TBO_RESPONSE_S", 8, 1);
/** Our hard stop on one call: TBO's allowance plus network time. */
const searchCallTimeoutMs = () => envInt("SBT_SEARCH_CALL_TIMEOUT_MS", searchTboResponseSeconds() * 1000 + 1500, 100);

// Guardrail: retry a pricing batch that TBO throttles (HTTP 429/503) instead of
// silently dropping those hotels. Small exponential backoff with jitter.
const SEARCH_BATCH_MAX_RETRIES = (() => {
  const n = Number(process.env.SBT_SEARCH_BATCH_MAX_RETRIES);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 2;
})();

/** At most `max()` tasks at once; the rest queue in order (a slot is handed straight to the next). */
function makeLimiter(max: () => number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max()) await new Promise<void>((resolve) => queue.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}
const globalSearchLimiter = makeLimiter(searchGlobalMax);

// ── Short price cache ────────────────────────────────────────────────────────
// TBO's own reply per call (same 50 hotels + dates + rooms + nationality +
// filters), BEFORE metadata and margin: every search prices it again for its
// own workspace. Reused for 3 min; the session clock of a search that reuses
// a reply starts when TBO gave that reply (BookingCodes are TBO's from then),
// so a cache hit never stretches the 40-min session. PreBook re-checks the
// live price before payment, as always.
export const SEARCH_CACHE_TTL_MS = 3 * 60_000;
const SEARCH_CACHE_MAX = 200;
type CachedBatch = { at: number; hotels: any[] };
const batchCache = new Map<string, CachedBatch>();

function cachedBatch(key: string, now: number): CachedBatch | null {
  const hit = batchCache.get(key);
  if (!hit) return null;
  if (now - hit.at >= SEARCH_CACHE_TTL_MS) {
    batchCache.delete(key);
    return null;
  }
  return { at: hit.at, hotels: structuredClone(hit.hotels) };
}
function storeBatch(key: string, at: number, hotels: any[]): void {
  for (const [k, v] of batchCache) {
    if (batchCache.size < SEARCH_CACHE_MAX && Date.now() - v.at < SEARCH_CACHE_TTL_MS) break;
    batchCache.delete(k); // oldest first (Map keeps insertion order)
  }
  batchCache.set(key, { at, hotels: structuredClone(hotels) });
}
/** Tests / admin: forget every cached reply. */
export function clearHotelSearchCache(): void {
  batchCache.clear();
}

type TboCallResult = { data: any } | { failed: "timeout" | "network" };

/** One TBO /Search call, stopped at searchCallTimeoutMs; throttles retried as before. */
async function callTboSearch(payload: Record<string, unknown>, label: string, traceId: string): Promise<TboCallResult> {
  let attempt = 0;
  for (;;) {
    const t0 = Date.now();
    const timeoutMs = searchCallTimeoutMs();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(TBO_URLS.SEARCH, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: hotelAuthHeader() },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
      // Guardrail: TBO throttle → retry with backoff. Honor Retry-After if sent.
      if ((r.status === 429 || r.status === 503) && attempt < SEARCH_BATCH_MAX_RETRIES) {
        const retryAfterMs = Number(r.headers.get("retry-after")) * 1000;
        const backoff = Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? retryAfterMs
          : 400 * 2 ** attempt + Math.floor(Math.random() * 200);
        console.warn(
          `[hotel-search] TBO throttle (HTTP ${r.status}) on ${label}, attempt ${attempt + 1}/${SEARCH_BATCH_MAX_RETRIES} — retrying in ${backoff}ms`,
        );
        attempt++;
        clearTimeout(timer);
        await new Promise((res) => setTimeout(res, backoff));
        continue;
      }
      const data = await r.json();
      logTBOCall({
        method: label,
        traceId,
        request: payload,
        response: r.ok ? data : { httpStatus: r.status, body: data },
        durationMs: Date.now() - t0,
      });
      return { data };
    } catch {
      const timedOut = ac.signal.aborted;
      logTBOCall({
        method: label,
        traceId,
        request: payload,
        response: { error: timedOut ? `timeout after ${timeoutMs}ms` : "fetch failed" },
        durationMs: Date.now() - t0,
      });
      return { failed: timedOut ? "timeout" : "network" };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** TBO's hotels in a /Search reply (either shape), rooms normalised; null = no result list. */
function hotelsOfReply(d: any): any[] | null {
  const list = d?.HotelResult ?? d?.HotelSearchResult?.HotelResults;
  if (!Array.isArray(list)) return null;
  return list.map((hotel: any) => {
    if (Array.isArray(hotel?.Rooms)) hotel.Rooms = hotel.Rooms.map((rm: any) => normalizeRoom(rm));
    return hotel;
  });
}

type BatchOutcome = {
  hotels: any[];
  /** false = TBO error or no answer (counts towards "service unavailable"). */
  ok: boolean;
  /** Timed out / failed twice: these hotels are left out of this search. */
  dropped: boolean;
};

/** Price one batch: TBO's reply, or — on a timeout / network failure — one retry. */
async function priceBatch(
  idx: number,
  payload: Record<string, unknown>,
  cacheKey: string,
  traceId: string,
): Promise<BatchOutcome> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const startedAt = Date.now();
    const res = await globalSearchLimiter(() =>
      callTboSearch(payload, `HotelSearch_batch${idx}${attempt ? "_retry" : ""}`, traceId),
    );
    if ("failed" in res) {
      if (attempt === 0) {
        console.warn(`[hotel-search] ${traceId} batch ${idx} ${res.failed} — retrying once`);
        continue;
      }
      sbtLogger.warn("[hotel-search] batch dropped after one retry — its hotels are not shown", {
        traceId, batch: idx, reason: res.failed, hotels: String(payload.HotelCodes || "").split(",").length,
      });
      return { hotels: [], ok: false, dropped: true };
    }
    const hotels = hotelsOfReply(res.data);
    if (hotels) {
      if (hotels.length) storeBatch(cacheKey, startedAt, hotels);
      return { hotels, ok: true, dropped: false };
    }
    const d = res.data;
    const failed = d == null || (d.ResponseStatus !== undefined && d.ResponseStatus !== 1);
    return { hotels: [], ok: !failed, dropped: false };
  }
  return { hotels: [], ok: false, dropped: true };
}

// TBO stores star rating as an enum string ("FiveStar".."OneStar", "All" =
// unrated) in the static catalog, but some rows/sources carry a bare integer.
// Normalize both to 0–5 (unknown → 0, sorts last) for top-N ranking.
const RATING_WORD: Record<string, number> = {
  fivestar: 5, fourstar: 4, threestar: 3, twostar: 2, onestar: 1,
};
function ratingToInt(r: unknown): number {
  if (typeof r === "number" && Number.isFinite(r)) return r;
  const s = String(r ?? "").trim().toLowerCase();
  if (!s) return 0;
  const n = Number(s);
  if (Number.isFinite(n) && n > 0) return n;
  return RATING_WORD[s] ?? 0;
}

/**
 * Run a TBO hotel search end-to-end:
 *  1. Resolve hotel codes (direct list, or city → fetchHotelCodeList)
 *  2. Drift-correct CityCode against TBO's live CityList if CityName given
 *  3. Validate PaxRooms + Filters
 *  4. Fan out batched TBO Search calls (50 hotels each, 3-min cache, one retry
 *     for a call that times out) — see "Fast first results" above
 *  5. Dedupe by HotelCode, merge metadata, sort by cheapest TotalFare
 *  6. Apply workspace margin (RSP-floor aware) and return — everything, or with
 *     opts.firstResultsMs what is in by then plus `pending` for the rest
 *
 * No side-effects on shared caches — the caller decides whether to register
 * BookingCode timestamps for session-age validation.
 */
export async function searchHotels(
  input: HotelSearchInput,
  opts: HotelSearchOptions = {},
): Promise<HotelSearchOutput | HotelSearchError> {
  const {
    CityCode,
    CityName,
    CheckIn,
    CheckOut,
    Rooms,
    GuestNationality = "IN",
    CountryCode = "IN",
    HotelCodes: directHotelCodes,
    Filters,
  } = input;

  const directCodes: string[] = Array.isArray(directHotelCodes) ? directHotelCodes : [];

  if (!directCodes.length && !CityCode) {
    return { ok: false, status: 400, error: "CityCode or HotelCodes required" };
  }
  if (!CheckIn || !CheckOut) {
    return { ok: false, status: 400, error: "CheckIn and CheckOut required" };
  }

  // 1. Build hotel metadata map and collect codes to search
  const hotelMeta = new Map<string, HotelCodeEntry>();
  let allCodes: string[];
  // The city the server actually priced (city searches only) — its country
  // decides domestic vs international for hotels the master doesn't know.
  let searchedCityCode = "";

  if (directCodes.length) {
    for (const entry of hotelNameIndex) {
      if (directCodes.includes(entry.HotelCode)) hotelMeta.set(entry.HotelCode, entry);
    }
    for (const entry of input.HotelMeta ?? []) {
      if (entry?.HotelCode && directCodes.includes(entry.HotelCode)) hotelMeta.set(entry.HotelCode, entry);
    }
    allCodes = directCodes;
  } else {
    let resolvedCityCode = CityCode!;
    const requestCityName = String(CityName || "").trim();
    if (requestCityName) {
      try {
        const cities = await fetchCityList(CountryCode);
        const tboCities = cities.map((c) => ({ Code: c.CityId, Name: c.CityName }));
        const resolved = resolveCityCodeAgainstCatalog(
          { cityName: requestCityName, countryCode: CountryCode, cityId: CityCode } as HotelCity,
          tboCities,
        );
        if (resolved && resolved !== CityCode) {
          sbtLogger.info(
            `[SEARCH] Resolved ${CountryCode}/${requestCityName} → CityCode ${resolved} (request had ${CityCode} — drift corrected)`,
          );
          resolvedCityCode = resolved;
        }
      } catch (resolveErr) {
        sbtLogger.warn(
          `[SEARCH] resolveCityCode failed for ${CountryCode}/${requestCityName}; using request CityCode ${CityCode}`,
          { err: resolveErr instanceof Error ? resolveErr.message : String(resolveErr) },
        );
      }
    }
    searchedCityCode = resolvedCityCode;
    // PRIMARY (Phase 4): read the city's hotel codes from the local catalog
    // (tbohotelmasters), rank by star rating desc, and price only the TOP-N.
    // Step-1 verification confirmed the resolved cityCode equals the cityCode
    // under which the catalog holds each city's hotels.
    let catalogHotels: any[] = [];
    try {
      catalogHotels = await (TBOHotelMaster as any)
        .find({ cityCode: resolvedCityCode })
        .select("hotelCode hotelName rating address latitude longitude countryCode")
        .lean();
    } catch (dbErr) {
      sbtLogger.warn("[SEARCH] tbohotelmasters read failed — using live fallback", {
        cityCode: resolvedCityCode,
        err: dbErr instanceof Error ? dbErr.message : String(dbErr),
      });
    }

    if (catalogHotels.length > 0) {
      catalogHotels.sort((a, b) => ratingToInt(b.rating) - ratingToInt(a.rating));
      const top = catalogHotels.slice(0, SEARCH_TOP_N);
      for (const h of top) {
        hotelMeta.set(String(h.hotelCode), {
          HotelCode: String(h.hotelCode),
          HotelName: h.hotelName || "",
          HotelRating: String(h.rating ?? ""),
          Address: h.address || "",
          Latitude: String(h.latitude ?? ""),
          Longitude: String(h.longitude ?? ""),
          CityName: CityName || "",
          CountryName: "",
          CountryCode: h.countryCode || CountryCode,
        });
      }
      allCodes = top.map((h) => String(h.hotelCode));
      sbtLogger.info(
        `[SEARCH] Catalog top-N: city ${resolvedCityCode} has ${catalogHotels.length} hotels — pricing top ${allCodes.length} (cap ${SEARCH_TOP_N})`,
      );
    } else {
      // FALLBACK: catalog miss (unrefreshed city) → existing live code list.
      sbtLogger.info(
        `[SEARCH] tbohotelmasters returned 0 codes for city ${resolvedCityCode}/${CountryCode} — falling back to live fetchHotelCodeList`,
      );
      const hotelList = await fetchHotelCodeList(resolvedCityCode, CountryCode);
      if (!hotelList.length) {
        return {
          ok: true,
          hotels: [],
          searchId: randomUUID(),
          searchTs: Date.now(),
          cityName: CityName || "",
          countryCode: CountryCode,
          apiErrorBatches: 0,
          totalBatches: 0,
          marginPct: 0,
        };
      }
      // Safety net: the live list is uncapped (dense cities return thousands of
      // codes → many waves → 30s+). Rank by rating desc and price only the
      // top-N, exactly like the catalog path above, so no search ever prices
      // more than SEARCH_TOP_N hotels regardless of catalog coverage.
      const rankedList = [...hotelList].sort(
        (a, b) => ratingToInt(b.HotelRating) - ratingToInt(a.HotelRating),
      );
      const topList = rankedList.slice(0, SEARCH_TOP_N);
      for (const h of topList) hotelMeta.set(h.HotelCode, h);
      allCodes = topList.map((h) => h.HotelCode);
      sbtLogger.info(
        `[SEARCH] Fallback top-N: city ${resolvedCityCode}/${CountryCode} live list has ${hotelList.length} hotels — pricing top ${allCodes.length} (cap ${SEARCH_TOP_N})`,
      );
    }
  }

  // 2. Chunk codes
  const batchSize = searchBatchSize();
  const chunks = chunk(allCodes, batchSize);

  // 3. PaxRooms
  const PaxRooms = (Rooms || [{ Adults: 1, Children: 0, ChildrenAges: null }]).map(
    (r: any) => ({
      Adults: r.Adults ?? r.adults ?? 1,
      Children: r.Children ?? r.children ?? 0,
      ChildrenAges: r.ChildrenAges || r.childrenAges || null,
    }),
  );

  const paxError = validatePaxRooms(PaxRooms);
  if (paxError) {
    return { ok: false, status: 400, error: paxError };
  }

  // 4. Filters
  const reqFilters = Filters ?? {};
  if (reqFilters.MealType && !ALLOWED_MEAL_TYPES.has(reqFilters.MealType)) {
    return { ok: false, status: 400, error: "Invalid meal type filter." };
  }
  const filtersPayload: Record<string, unknown> = {
    Refundable: reqFilters.Refundable === true,
    NoOfRooms: Number.isFinite(Number(reqFilters.NoOfRooms)) ? Number(reqFilters.NoOfRooms) : 0,
    MealType: typeof reqFilters.MealType === "string" && reqFilters.MealType.length > 0
      ? reqFilters.MealType
      : "All",
  };
  if (Number.isFinite(Number(reqFilters.StarRating))) {
    filtersPayload.StarRating = Number(reqFilters.StarRating);
  }

  // 5. Price every batch (cache first, then TBO). At most searchMaxConcurrent()
  //    calls of this search at once and searchGlobalMax() across all searches.
  const searchTraceId = `hotel-search-${randomUUID().slice(0, 8)}`;
  const searchStartedAt = Date.now();
  const tboParams = { CheckIn, CheckOut, GuestNationality, PaxRooms, Filters: filtersPayload };
  const perSearch = makeLimiter(searchMaxConcurrent);
  // The session clock starts at the oldest TBO reply this search shows: a
  // cached reply is TBO's from when it was given (its BookingCodes too).
  let searchedAt = searchStartedAt;

  const seen = new Set<string>();
  const arrived: any[] = []; // priced, not yet handed out
  let outstanding = chunks.length;
  let apiErrorBatches = 0;
  let totalBatches = 0;
  let cachedBatches = 0;
  let droppedBatches = 0;
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const w of waiters.splice(0)) w();
  };
  const accept = (outcome: BatchOutcome) => {
    totalBatches++;
    outstanding--;
    if (!outcome.ok) apiErrorBatches++;
    if (outcome.dropped) droppedBatches++;
    for (const h of outcome.hotels) {
      const code = String(h?.HotelCode ?? "");
      if (!code || seen.has(code)) continue; // dedupe across batches
      seen.add(code);
      arrived.push(h);
    }
    notify();
  };

  const tasks: Promise<void>[] = [];
  chunks.forEach((hotelCodeChunk, idx) => {
    const payload = {
      CheckIn,
      CheckOut,
      HotelCodes: hotelCodeChunk.join(","),
      GuestNationality,
      PaxRooms,
      ResponseTime: searchTboResponseSeconds(),
      IsDetailedResponse: true,
      Filters: filtersPayload,
    };
    const key = JSON.stringify([payload.HotelCodes, tboParams]);
    const hit = cachedBatch(key, searchStartedAt);
    if (hit) {
      cachedBatches++;
      searchedAt = Math.min(searchedAt, hit.at);
      accept({ hotels: hit.hotels, ok: true, dropped: false });
      return;
    }
    tasks.push(
      perSearch(() => priceBatch(idx, payload, key, searchTraceId))
        .catch((): BatchOutcome => ({ hotels: [], ok: false, dropped: true }))
        .then(accept),
    );
  });

  const allDone = Promise.all(tasks).then(() => {
    console.info(
      `[hotel-search] Fan-out done: ${totalBatches} batch(es) of ${batchSize}, concurrency=${searchMaxConcurrent()}, ` +
        `cached=${cachedBatches}, dropped=${droppedBatches}, apiErrorBatches=${apiErrorBatches}, ` +
        `hotels=${seen.size}, ms=${Date.now() - searchStartedAt}, traceId=${searchTraceId}`,
    );
  });

  /** Resolves when another batch is in, everything is in, or `ms` passes. */
  const waitForMore = (ms: number) =>
    outstanding === 0
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const t = setTimeout(resolve, Math.max(0, ms));
          waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });

  // 6. The first page: every batch (no budget), or what is in at the budget —
  //    never an empty page while batches are still out.
  const budget = opts.firstResultsMs;
  if (typeof budget !== "number") {
    await allDone;
  } else {
    const deadline = searchStartedAt + budget;
    while (outstanding > 0 && Date.now() < deadline) await waitForMore(deadline - Date.now());
    while (outstanding > 0 && arrived.length === 0) await waitForMore(60_000);
  }

  const firstRaw = arrived.splice(0);
  if (firstRaw.length === 0) {
    // Every batch is in and none priced a hotel.
    if (apiErrorBatches > 0 && totalBatches > 0 && apiErrorBatches >= totalBatches) {
      return {
        ok: false,
        status: 502,
        code: "HOTEL_API_ERROR",
        message: "Hotel search service is temporarily unavailable. Please try again.",
      };
    }
    return {
      ok: false,
      status: 404,
      code: "NO_HOTELS_FOUND",
      message: "No hotels found for selected dates. Please try different dates or destination.",
    };
  }

  // 7. Metadata + margin, the same for the first page and every late batch.
  const margins = Promise.all([
    resolveMargin(input.workspaceId, "hotel", false),
    resolveMargin(input.workspaceId, "hotel", true),
  ]);
  const finalize = async (raw: any[]): Promise<any[]> => {
    for (const hotel of raw) {
      const meta = hotelMeta.get(hotel.HotelCode);
      if (meta) {
        hotel.HotelName = meta.HotelName;
        hotel.HotelRating = meta.HotelRating;
        hotel.Address = meta.Address;
        hotel.Latitude = meta.Latitude;
        hotel.Longitude = meta.Longitude;
        hotel.CityName = tidyCityName(meta.CityName);
        hotel.CountryName = meta.CountryName;
        // The hotel's own city (area searches span cities; a booking saves it).
        if ((meta as any).CityCode) hotel.CityCode = String((meta as any).CityCode);
      }
      if (!hotel.CityCode && searchedCityCode) hotel.CityCode = searchedCityCode;
    }

    // Cheapest room first.
    raw.sort((a, b) => {
      const fa = a.Rooms?.[0]?.TotalFare ?? a.TotalFare ?? a.MinimumRate ?? Infinity;
      const fb = b.Rooms?.[0]?.TotalFare ?? b.TotalFare ?? b.MinimumRate ?? Infinity;
      return fa - fb;
    });

    // Margin (RSP-floor aware): the workspace's percent (services/sbtMargin.ts),
    // domestic or international per hotel from the hotel / city master — never
    // the request's CountryCode. Each hotel carries its percent as
    // `_marginPercent` (a cost key: customerHotelResults reads it, never sends it).
    // An area search has no searched city: the stored area row's country is the
    // last fallback, so a domestic hotel never gets the international margin.
    const countries = await hotelCountries(raw.map((h: any) => h?.HotelCode), searchedCityCode);
    const countryOf = (code: string) =>
      countries.get(code) || String((input.HotelMeta ?? []).find((m) => m?.HotelCode === code)?.CountryCode || "").toUpperCase();
    const [domestic, international] = await margins;
    return raw.map((hotel: any) => {
      const intl = isInternationalCountry(countryOf(String(hotel?.HotelCode ?? "")));
      const pct = (intl ? international : domestic).pct;
      return {
        ...hotel,
        _marginPercent: pct,
        _isInternational: intl,
        Rooms: hotel.Rooms?.map((room: any) => {
          const rsp = typeof room.recommendedSellingRate === "number"
            ? room.recommendedSellingRate
            : null;
          return {
            ...room,
            _displayTotalFare: applyMarginWithFloor(hotelMarginBase(room), pct, rsp),
          };
        }),
      };
    });
  };

  const hotels = await finalize(firstRaw);
  // Domestic percent for anything not classified per hotel.
  const marginPct = (await margins)[0].pct;

  const pending: HotelSearchPending | null = outstanding > 0
    ? {
        outstanding: () => outstanding,
        available: () => arrived.length,
        waitForMore,
        takeMore: () => {
          const raw = arrived.splice(0);
          return raw.length ? finalize(raw) : Promise.resolve([]);
        },
        settled: allDone,
      }
    : null;
  if (pending) {
    console.info(
      `[hotel-search] First results: ${hotels.length} hotel(s) from ${totalBatches}/${chunks.length} batch(es) ` +
        `at ${Date.now() - searchStartedAt}ms, more coming, traceId=${searchTraceId}`,
    );
  }

  return {
    ok: true,
    hotels,
    searchId: randomUUID(),
    searchTs: searchedAt,
    cityName: CityName || "",
    countryCode: CountryCode,
    apiErrorBatches,
    totalBatches,
    marginPct,
    pending,
  };
}
