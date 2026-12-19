// apps/backend/src/services/hotelDetailsSync.ts
//
// Hotel search Stage 2: store TBO HotelDetails (description, facilities,
// images, address, coordinates, check-in/out) in Mongo, so Stage 3 can search
// by area without asking TBO per keystroke. Nothing in search reads it yet.
//
// Reuses the good parts of the MR !120 static-data-refresh rewrite (retrying
// static fetch, geo point from Map, ok/omitted accounting) and drops what the
// audit (docs/audits/hotel-area-search-audit.md §3.2) found unsafe:
//   - never at boot, never inside a web request: the cron (jobs/
//     hotel-details-sync.ts) or the admin trigger (202, runs in background);
//   - a BUDGET per run: N cities, M TBO calls, T minutes, whichever ends first;
//   - RESUMABLE: a per-city queue in Mongo; an interrupted city keeps what it
//     stored and continues where it stopped; a done city waits the 15-day TBO
//     refresh interval; the cron never restarts the world;
//   - a city (and a run) counts as complete within an error tolerance
//     (TBO omitting a few hotels is normal);
//   - one run at a time across App Runner instances (Mongo lease lock);
//   - stops early after repeated TBO errors instead of burning the budget.
// Plus the on-demand fill: rememberHotelDetails() stores a hotel the moment
// its details page is opened (from the reply /details already fetched — no
// extra TBO call).
//
// Switch: SBT_HOTEL_DETAILS_SYNC_ENABLED=true (default OFF) gates the job, the
// admin trigger and the on-demand fill. Status/estimate (read-only) always
// work.
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import logger from "../utils/logger.js";
import { TBO_URLS } from "../config/tboUrls.js";
import { hotelStaticAuthHeader } from "./tbo.hotel.shared.js";
import { imageUrlsOf } from "./tbo.hotel.details.service.js";
import { TBOCity, TBOHotelMaster, normalizeSearch } from "../jobs/static-data-refresh.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import { HOTEL_INDEX_CITIES } from "../shared/cities.js";
import { AREA_RULES_VERSION, clearAreaCityCache, rebuildAreasForCity } from "./hotelAreaSearch.js";
import {
  TBOHotelDetail,
  TBOHotelDetailsCity,
  TBOHotelDetailsSyncLock,
  TBOHotelDetailsSyncRun,
} from "../models/TBOHotelDetail.js";

// ── Switch + settings ───────────────────────────────────────────────────────

export function hotelDetailsSyncEnabled(): boolean {
  return String(process.env.SBT_HOTEL_DETAILS_SYNC_ENABLED || "").trim().toLowerCase() === "true";
}

const num = (v: string | undefined, dflt: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : dflt;
};

/**
 * curated = booked + curated cities; india (default) = those + every Indian
 * city; world = every TBO city.
 */
export type HotelDetailsScope = "curated" | "india" | "world";
const SCOPES: HotelDetailsScope[] = ["curated", "india", "world"];
// Queue priorities. OUT_OF_SCOPE marks a queue row the current scope leaves out
// (the row is kept, never deleted, and picked up again if the scope widens).
const P_BOOKED = 0, P_CURATED = 1, P_INDIA = 2, P_WORLD = 3, P_OUT_OF_SCOPE = 9;
const MAX_PRIORITY: Record<HotelDetailsScope, number> = { curated: P_CURATED, india: P_INDIA, world: P_WORLD };

export function hotelDetailsSyncSettings() {
  return {
    scope: (SCOPES.find((x) => x === String(process.env.SBT_HOTEL_DETAILS_SCOPE || "").trim().toLowerCase()) ?? "india") as HotelDetailsScope,
    // Most Indian cities have a handful of hotels: the call budget, not the
    // city count, is what normally ends a run.
    citiesPerRun: num(process.env.SBT_HOTEL_DETAILS_CITIES_PER_RUN, 100, 1, 2000),
    maxCallsPerRun: num(process.env.SBT_HOTEL_DETAILS_MAX_CALLS, 3000, 1, 100_000),
    maxMinutesPerRun: num(process.env.SBT_HOTEL_DETAILS_MAX_MINUTES, 45, 1, 600),
    /** share of a city's hotels that may be missing and still count as done */
    errorTolerance: num(process.env.SBT_HOTEL_DETAILS_ERROR_TOLERANCE, 0.02, 0, 0.5),
    refreshDays: 15, // TBO static-data rule (same as jobs/static-data-refresh.ts)
    concurrency: 2,
    batchSize: 10,
    stopAfterFailedBatches: 5, // in a row
  };
}

export const IMAGE_CAP = 30; // stored image URLs per hotel (imageCount keeps the real number)
const ERROR_SAMPLES = 50;
const RETRY_DELAYS_MS = [1000, 3000];

// ── TBO fetch ───────────────────────────────────────────────────────────────

export type StaticFetch = (url: string, init: RequestInit) => Promise<Response>;
const defaultFetch: StaticFetch = (url, init) => fetch(url, init);

class TboCallBudget {
  calls = 0;
  constructor(private max: number, private deadline: number) {}
  canCall(): boolean { return this.calls < this.max && Date.now() < this.deadline; }
  reason(): "call-budget" | "time-budget" { return this.calls >= this.max ? "call-budget" : "time-budget"; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One TBO static POST with up to 2 retries; every attempt is counted. */
async function postStatic(url: string, body: unknown, fetcher: StaticFetch, budget: TboCallBudget, timeoutMs: number): Promise<any> {
  const failures: string[] = [];
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    if (!budget.canCall()) throw new BudgetExhausted(budget.reason());
    budget.calls++;
    try {
      const res = await fetcher(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: hotelStaticAuthHeader() },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (err: any) {
      failures.push(err?.message || "request failed");
    }
    if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
  }
  throw new Error(failures.join("; "));
}

class BudgetExhausted extends Error {
  constructor(public why: "call-budget" | "time-budget") { super(why); }
}

async function fetchDetailsBatch(codes: string[], fetcher: StaticFetch, budget: TboCallBudget): Promise<any[]> {
  const data = await postStatic(
    TBO_URLS.HOTEL_DETAILS,
    { Hotelcodes: codes.join(","), Language: "en", IsRoomDetailRequired: false },
    fetcher, budget, 30_000,
  );
  const code = Number(data?.Status?.Code);
  if (code && code !== 200) throw new Error(`Status ${code} ${data?.Status?.Description ?? ""}`.trim());
  const list = data?.HotelDetails ?? data?.Hotels;
  if (!Array.isArray(list)) throw new Error("reply has no HotelDetails");
  return list;
}

type CodeRow = { hotelCode: string; hotelName?: string; latitude?: string; longitude?: string };

async function fetchHotelCodeList(cityCode: string, countryCode: string, fetcher: StaticFetch, budget: TboCallBudget): Promise<CodeRow[]> {
  const data = await postStatic(
    TBO_URLS.TBO_HOTEL_CODE_LIST,
    { CityCode: cityCode, CountryCode: countryCode },
    fetcher, budget, 60_000,
  );
  if (/no hotels found/i.test(String(data?.Status?.Description ?? ""))) return [];
  if (!Array.isArray(data?.Hotels)) {
    if (Number(data?.Status?.Code) === 200) return [];
    throw new Error(`HotelCodeList: ${data?.Status?.Description || "reply has no Hotels"}`);
  }
  return data.Hotels
    .filter((h: any) => h?.HotelCode)
    .map((h: any) => ({ hotelCode: String(h.HotelCode), hotelName: h.HotelName, latitude: String(h.Latitude ?? ""), longitude: String(h.Longitude ?? "") }));
}

// ── Mapping a TBO HotelDetails entry to a stored row ────────────────────────

export function geoPoint(lat: unknown, lng: unknown): { type: "Point"; coordinates: [number, number] } | null {
  if (lat == null || lng == null || !String(lat).trim() || !String(lng).trim()) return null;
  const la = Number(lat), lo = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180 || (la === 0 && lo === 0)) return null;
  return { type: "Point", coordinates: [lo, la] };
}

const strList = (v: any): string[] => {
  if (Array.isArray(v)) return v.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (v && typeof v === "object") return Object.values(v).map((x) => String(x ?? "").trim()).filter(Boolean);
  const s = String(v ?? "").trim();
  return s ? [s] : [];
};

/** Field names of the MR !120 rows that ours replace (see hotelDetailUpdate). */
export const LEGACY_FIELDS = [
  "hotelFacilities", "phoneNumber", "hotelRating", "cityId", "map", "faxNumber", "refreshedAt", "locality",
];

/** The $set (and $unset) for one hotel. `fallback` = what the code list knew. */
export function hotelDetailUpdate(h: any, source: "sync" | "on-demand", now: Date, fallback?: CodeRow & { cityCode?: string; countryCode?: string }) {
  const hotelCode = String(h?.HotelCode || h?.TBOHotelCode || "");
  const allImages = imageUrlsOf(Array.isArray(h?.Images) ? h.Images : []);
  const [mlat, mlng] = String(h?.Map ?? "").split("|");
  const location = geoPoint(mlat, mlng) ?? geoPoint(fallback?.latitude, fallback?.longitude);
  const $set: Record<string, any> = {
    hotelName: String(h?.HotelName || fallback?.hotelName || ""),
    cityCode: String(h?.CityId || fallback?.cityCode || ""),
    cityName: String(h?.CityName || ""),
    countryCode: String(h?.CountryCode || fallback?.countryCode || "").toUpperCase(),
    countryName: String(h?.CountryName || ""),
    description: String(h?.Description || ""),
    facilities: strList(h?.HotelFacilities),
    attractions: strList(h?.Attractions),
    images: allImages.slice(0, IMAGE_CAP),
    imageCount: allImages.length,
    address: String(h?.Address || ""),
    pinCode: String(h?.PinCode || ""),
    phone: String(h?.PhoneNumber || ""),
    rating: String(h?.HotelRating ?? ""),
    checkInTime: String(h?.CheckInTime || ""),
    checkOutTime: String(h?.CheckOutTime || ""),
    source,
    fetchedAt: now,
  };
  // Search fields (names kept from the MR !120 rows, so their text index
  // searchName_text_localitySearchName_text keeps working): the hotel name,
  // and the area words — address, city, country.
  $set.searchName = normalizeSearch($set.hotelName);
  $set.localitySearchName = normalizeSearch([$set.address, $set.cityName, $set.countryName].filter(Boolean).join(" "));
  // Overwrite rows the MR !120 job wrote (2026-12-10): drop its field names so a
  // row never holds two versions of the same fact.
  const $unset: Record<string, ""> = Object.fromEntries(LEGACY_FIELDS.map((k) => [k, ""]));
  if (location) $set.location = location;
  else $unset.location = "";
  return { hotelCode, update: { $set, $unset } };
}

// ── On-demand fill (hotel details page opened) ──────────────────────────────

/**
 * Store hotels from a HotelDetails reply the caller already has, only those
 * not stored yet (or stored before the refresh interval). Switch-gated, never
 * throws, never calls TBO. At most 5 hotels per call.
 */
export async function rememberHotelDetails(hotels: any[], now = new Date()): Promise<number> {
  if (!hotelDetailsSyncEnabled() || !Array.isArray(hotels) || !hotels.length) return 0;
  try {
    const rows = hotels.slice(0, 5).map((h) => hotelDetailUpdate(h, "on-demand", now)).filter((r) => r.hotelCode);
    if (!rows.length) return 0;
    const freshSince = new Date(now.getTime() - hotelDetailsSyncSettings().refreshDays * 86_400_000);
    const fresh = new Set<string>(
      await (TBOHotelDetail as any).distinct("hotelCode", { hotelCode: { $in: rows.map((r) => r.hotelCode) }, fetchedAt: { $gte: freshSince } }),
    );
    const todo = rows.filter((r) => !fresh.has(r.hotelCode));
    if (!todo.length) return 0;
    await (TBOHotelDetail as any).collection.bulkWrite(
      todo.map((r) => ({ updateOne: { filter: { hotelCode: r.hotelCode }, update: r.update, upsert: true } })),
      { ordered: false },
    );
    return todo.length;
  } catch (err: any) {
    logger.warn("[HotelDetailsSync] on-demand store failed", { error: err?.message });
    return 0;
  }
}

// ── Queue ───────────────────────────────────────────────────────────────────

/**
 * The curated cities: the hotel codes the static refresh (jobs/static-data-
 * refresh.ts) wrote in its LATEST run. Not every city in tbohotelmasters: the
 * MR !120 job filled that collection for 6,777 cities on 2026-12-10.
 */
async function curatedCityCodes(): Promise<string[]> {
  const last = await mongoose.connection.collection("tbostaticrefreshlogs")
    .find({ hotelCodesCount: { $gt: 0 } }).sort({ refreshedAt: -1 }).limit(1).next();
  if (last?.refreshedAt) {
    const codes: string[] = await (TBOHotelMaster as any).distinct("cityCode", {
      cityCode: { $nin: ["", null] }, refreshedAt: { $gte: last.refreshedAt },
    });
    if (codes.length) return codes;
  }
  return HOTEL_INDEX_CITIES.map((c) => c.cityId); // the static refresh has not run yet
}

/**
 * Bring the queue in line with the scope: booked (0), curated (1), Indian (2),
 * world (3). Every other queue row is marked out of scope (9), never deleted.
 */
export async function refreshCityQueue(scope: HotelDetailsScope): Promise<void> {
  const entries = new Map<string, number>();
  const add = (code: unknown, p: number) => {
    const c = String(code ?? "").trim();
    if (c && (entries.get(c) ?? 99) > p) entries.set(c, p);
  };
  for (const c of await (SBTHotelBooking as any).distinct("cityCode", { cityCode: { $nin: ["", null] } })) add(c, P_BOOKED);
  for (const c of await curatedCityCodes()) add(c, P_CURATED);
  if (scope === "india" || scope === "world") {
    for (const c of await (TBOCity as any).distinct("code", { countryCode: "IN" })) add(c, P_INDIA);
  }
  if (scope === "world") {
    for (const c of await (TBOCity as any).distinct("code")) add(c, P_WORLD);
  }

  const codes = [...entries.keys()];
  await (TBOHotelDetailsCity as any).updateMany(
    { cityCode: { $nin: codes }, priority: { $ne: P_OUT_OF_SCOPE } },
    { $set: { priority: P_OUT_OF_SCOPE } },
  );
  if (!codes.length) return;

  const names = new Map<string, { name: string; countryCode: string }>();
  for (let i = 0; i < codes.length; i += 5000) {
    const rows = await (TBOCity as any).find({ code: { $in: codes.slice(i, i + 5000) } }, { code: 1, name: 1, countryCode: 1 }).lean();
    for (const r of rows) names.set(String(r.code), { name: String(r.name || ""), countryCode: String(r.countryCode || "") });
  }
  const catalog = new Map(HOTEL_INDEX_CITIES.map((c) => [c.cityId, c]));
  const ops = codes.map((cityCode) => {
    const n = names.get(cityCode);
    const cat = catalog.get(cityCode);
    return {
      updateOne: {
        filter: { cityCode },
        update: {
          $set: {
            priority: entries.get(cityCode)!,
            cityName: n?.name || cat?.cityName || "",
            countryCode: n?.countryCode || cat?.countryCode || "",
          },
        },
        upsert: true,
      },
    };
  });
  for (let i = 0; i < ops.length; i += 5000) {
    await (TBOHotelDetailsCity as any).bulkWrite(ops.slice(i, i + 5000), { ordered: false });
  }
}

function dueFilter(scope: HotelDetailsScope, now: Date, refreshDays: number) {
  const staleBefore = new Date(now.getTime() - refreshDays * 86_400_000);
  return {
    priority: { $lte: MAX_PRIORITY[scope] },
    $and: [
      { $or: [{ doneAt: null }, { doneAt: { $lt: staleBefore } }] },
      { $or: [{ retryAfter: null }, { retryAfter: { $lte: now } }] },
    ],
  };
}

// ── Lock ────────────────────────────────────────────────────────────────────

async function claimLock(runId: string, leaseMs: number): Promise<boolean> {
  const now = new Date();
  try {
    const doc = await (TBOHotelDetailsSyncLock as any).findOneAndUpdate(
      { _id: "lock", $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
      { $set: { runId, lockedUntil: new Date(now.getTime() + leaseMs) } },
      { upsert: true, new: true },
    );
    return !!doc && doc.runId === runId;
  } catch (err: any) {
    if (err?.code === 11000) return false; // held by another run
    throw err;
  }
}

async function releaseLock(runId: string): Promise<void> {
  await (TBOHotelDetailsSyncLock as any).updateOne({ _id: "lock", runId }, { $set: { lockedUntil: null } }).catch(() => {});
}

export async function hotelDetailsSyncBusy(): Promise<boolean> {
  const doc = await (TBOHotelDetailsSyncLock as any).findById("lock").lean();
  return !!doc?.lockedUntil && new Date(doc.lockedUntil).getTime() > Date.now();
}

// ── The run ─────────────────────────────────────────────────────────────────

type RunStats = {
  citiesDone: number; citiesFailed: number; hotelsAsked: number; hotelsStored: number;
  hotelsMissing: number; hotelsSkippedFresh: number; errorCount: number; errors: string[];
};

export type HotelDetailsRunResult =
  | { skipped: "off" | "busy" }
  | ({ runId: string; status: "complete" | "partial" | "failed"; stopReason: string; tboCalls: number } & RunStats);

type CityOutcome = "done" | "failed" | "stopped";

/** Stage 3: a city's areas from its stored hotels. Never fails the city. */
async function buildAreas(cityCode: string, recordError: (m: string) => void): Promise<boolean> {
  try {
    await rebuildAreasForCity(cityCode);
    await (TBOHotelDetailsCity as any).updateOne(
      { cityCode },
      { $set: { areasBuiltAt: new Date(), areasVersion: AREA_RULES_VERSION } },
    );
    return true;
  } catch (err: any) {
    recordError(`areas ${cityCode}: ${err?.message}`);
    return false;
  }
}

/** Done cities whose areas are missing, older than their hotels, or built under older rules. */
const AREAS_DUE = {
  status: "done",
  $or: [
    { areasVersion: { $ne: AREA_RULES_VERSION } },
    { $expr: { $or: [{ $eq: [{ $ifNull: ["$areasBuiltAt", null] }, null] }, { $lt: ["$areasBuiltAt", "$doneAt"] }] } },
  ],
};

/** End of a details run: up to 50 due cities. */
async function catchUpAreas(recordError: (m: string) => void): Promise<number> {
  const due: any[] = await (TBOHotelDetailsCity as any).find(AREAS_DUE, { cityCode: 1 }).limit(50).lean();
  for (const c of due) await buildAreas(c.cityCode, recordError);
  return due.length;
}

/** Cities whose areas are due (see AREAS_DUE). Read-only. */
export async function areasDueCount(): Promise<number> {
  return (TBOHotelDetailsCity as any).countDocuments(AREAS_DUE);
}

export type AreasRebuildResult =
  | { skipped: "busy" }
  | { cities: number; rebuilt: number; errorCount: number; errors: string[]; ms: number };

/**
 * Rebuild every due city's areas from the hotels already stored, e.g. after
 * AREA_RULES_VERSION changed. No TBO call. Holds the details-job lock so it
 * never overlaps a details run (both write tbohotelareas); works whether the
 * details switch is on or off (it only reads stored hotels).
 */
export async function rebuildStaleAreas(maxCities = 2000): Promise<AreasRebuildResult> {
  const runId = `areas-${randomUUID()}`;
  if (!(await claimLock(runId, 60 * 60_000))) return { skipped: "busy" };
  const t0 = Date.now();
  const errors: string[] = [];
  let errorCount = 0;
  let rebuilt = 0;
  try {
    clearAreaCityCache(); // big-city names as they are now
    const due: any[] = await (TBOHotelDetailsCity as any).find(AREAS_DUE, { cityCode: 1 }).limit(maxCities).lean();
    for (const c of due) {
      const ok = await buildAreas(c.cityCode, (m) => {
        errorCount++;
        if (errors.length < ERROR_SAMPLES) errors.push(m);
        logger.warn(`[HotelAreas] ${m}`);
      });
      if (ok) rebuilt++;
    }
    const result = { cities: due.length, rebuilt, errorCount, errors, ms: Date.now() - t0 };
    logger.info(`[HotelAreas] rebuild done — ${rebuilt}/${due.length} cities, ${errorCount} errors, ${result.ms} ms`);
    return result;
  } finally {
    await releaseLock(runId);
  }
}

let areasRebuild: { running: boolean; startedAt: Date | null; last: AreasRebuildResult | null; lastError: string } = {
  running: false, startedAt: null, last: null, lastError: "",
};

/** Start rebuildStaleAreas in the background (admin route). */
export async function startAreasRebuildInBackground(): Promise<{ started: boolean; reason?: "busy"; due: number }> {
  const due = await areasDueCount();
  if (areasRebuild.running || (await hotelDetailsSyncBusy())) return { started: false, reason: "busy", due };
  areasRebuild = { ...areasRebuild, running: true, startedAt: new Date(), lastError: "" };
  void rebuildStaleAreas()
    .then((r) => { areasRebuild.last = r; })
    .catch((err: any) => {
      areasRebuild.lastError = "rebuild failed";
      logger.error(`[HotelAreas] rebuild failed: ${err?.message}`);
    })
    .finally(() => { areasRebuild.running = false; });
  return { started: true, due };
}

/** For the admin route: this instance's last rebuild, and how many cities are due. */
export async function areasRebuildStatus() {
  return {
    rulesVersion: AREA_RULES_VERSION,
    due: await areasDueCount(),
    running: areasRebuild.running,
    startedAt: areasRebuild.startedAt,
    last: areasRebuild.last,
    lastError: areasRebuild.lastError,
  };
}

async function syncCity(
  city: any, fetcher: StaticFetch, budget: TboCallBudget, stats: RunStats,
  cfg: ReturnType<typeof hotelDetailsSyncSettings>, now: Date, failStreak: { n: number },
  recordError: (m: string) => void,
): Promise<{ outcome: CityOutcome; stopReason?: string }> {
  const label = `${city.countryCode}/${city.cityCode}${city.cityName ? ` (${city.cityName})` : ""}`;

  // 1. Which hotels: the catalogue's, when it was refreshed within the TBO
  //    15-day window, else TBO's code list for the city.
  const freshSince = new Date(now.getTime() - cfg.refreshDays * 86_400_000);
  let codes: CodeRow[] = await (TBOHotelMaster as any)
    .find({ cityCode: city.cityCode, refreshedAt: { $gte: freshSince } }, { hotelCode: 1, hotelName: 1, latitude: 1, longitude: 1, _id: 0 }).lean();
  if (!codes.length) {
    try {
      codes = await fetchHotelCodeList(city.cityCode, city.countryCode, fetcher, budget);
      failStreak.n = 0;
    } catch (err: any) {
      if (err instanceof BudgetExhausted) return { outcome: "stopped", stopReason: err.why };
      failStreak.n++;
      recordError(`HotelCodeList ${label}: ${err?.message}`);
      return { outcome: "failed" };
    }
  }
  const total = codes.length;

  // 2. Skip what is already stored and fresh (an earlier, interrupted run or
  //    the on-demand fill) — this is what makes a city resumable. Rows
  //    without fetchedAt (written by the MR !120 job) are not fresh: they are
  //    fetched again and overwritten.
  const fresh = new Set<string>();
  const allCodes = codes.map((c) => c.hotelCode);
  for (let i = 0; i < allCodes.length; i += 5000) {
    const got = await (TBOHotelDetail as any).distinct("hotelCode", { hotelCode: { $in: allCodes.slice(i, i + 5000) }, fetchedAt: { $gte: freshSince } });
    got.forEach((c: string) => fresh.add(c));
  }
  const todo = codes.filter((c) => !fresh.has(c.hotelCode));
  stats.hotelsSkippedFresh += total - todo.length;

  // 3. HotelDetails, 10 codes a call, 2 calls in flight.
  const batches: CodeRow[][] = [];
  for (let i = 0; i < todo.length; i += cfg.batchSize) batches.push(todo.slice(i, i + cfg.batchSize));
  let stored = 0, missing = 0, failedHotels = 0;
  let stop: string | undefined;
  let cursor = 0;
  const worker = async () => {
    while (!stop && cursor < batches.length) {
      if (failStreak.n >= cfg.stopAfterFailedBatches) { stop = "tbo-errors"; return; }
      if (!budget.canCall()) { stop = budget.reason(); return; }
      const batch = batches[cursor++];
      stats.hotelsAsked += batch.length;
      try {
        const list = await fetchDetailsBatch(batch.map((b) => b.hotelCode), fetcher, budget);
        failStreak.n = 0;
        const byCode = new Map(batch.map((b) => [b.hotelCode, b]));
        const rows = list
          .map((h) => {
            const code = String(h?.HotelCode || h?.TBOHotelCode || "");
            const fb = byCode.get(code);
            return fb ? hotelDetailUpdate(h, "sync", now, { ...fb, cityCode: city.cityCode, countryCode: city.countryCode }) : null;
          })
          .filter((r): r is NonNullable<typeof r> => !!r);
        const seen = new Set(rows.map((r) => r.hotelCode));
        if (rows.length) {
          await (TBOHotelDetail as any).collection.bulkWrite(
            rows.map((r) => ({ updateOne: { filter: { hotelCode: r.hotelCode }, update: r.update, upsert: true } })),
            { ordered: false },
          );
        }
        stored += seen.size;
        missing += batch.length - seen.size;
      } catch (err: any) {
        // Out of budget mid-retry: this batch is simply not done; the next run
        // picks it up (it re-reads what is stored).
        if (err instanceof BudgetExhausted) { stats.hotelsAsked -= batch.length; stop = err.why; return; }
        failStreak.n++;
        failedHotels += batch.length;
        recordError(`HotelDetails ${label}: ${err?.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(cfg.concurrency, Math.max(batches.length, 1)) }, worker));

  stats.hotelsStored += stored;
  stats.hotelsMissing += missing;
  let storedTotal = 0;
  for (let i = 0; i < allCodes.length; i += 5000) {
    storedTotal += await (TBOHotelDetail as any).countDocuments({ hotelCode: { $in: allCodes.slice(i, i + 5000) }, fetchedAt: { $gte: freshSince } });
  }
  const base = {
    hotelCount: total, storedCount: storedTotal, missingCount: missing, lastRunAt: now,
  };

  if (stop) {
    // Interrupted (budget or TBO trouble): keep what was stored; the next run
    // continues with the hotels still missing. Not a failure of the city.
    await (TBOHotelDetailsCity as any).updateOne({ _id: city._id }, { $set: { ...base, status: "pending" } });
    return { outcome: "stopped", stopReason: stop };
  }

  // A city is complete when at most errorTolerance of its hotels have no
  // stored row (TBO omitted them, or their batch failed).
  const bad = total - storedTotal;
  if (total === 0 || bad / total <= cfg.errorTolerance) {
    await (TBOHotelDetailsCity as any).updateOne(
      { _id: city._id },
      { $set: { ...base, status: "done", doneAt: now, attempts: 0, retryAfter: null, lastError: "" } },
    );
    await buildAreas(city.cityCode, recordError);
    return { outcome: "done" };
  }
  const attempts = Number(city.attempts || 0) + 1;
  const waitH = Math.min(6 * attempts, 48);
  await (TBOHotelDetailsCity as any).updateOne(
    { _id: city._id },
    {
      $set: {
        ...base, status: "failed", attempts, retryAfter: new Date(now.getTime() + waitH * 3_600_000),
        lastError: `${bad} of ${total} hotels without details (${failedHotels} in failed calls)`,
      },
    },
  );
  return { outcome: "failed" };
}

export async function runHotelDetailsSync(
  opts: { triggeredBy?: "cron" | "manual"; fetcher?: StaticFetch; now?: Date } = {},
): Promise<HotelDetailsRunResult> {
  if (!hotelDetailsSyncEnabled()) return { skipped: "off" };
  const cfg = hotelDetailsSyncSettings();
  const runId = randomUUID();
  const leaseMs = (cfg.maxMinutesPerRun + 15) * 60_000;
  if (!(await claimLock(runId, leaseMs))) return { skipped: "busy" };

  const now = opts.now ?? new Date();
  const fetcher = opts.fetcher ?? defaultFetch;
  const budget = new TboCallBudget(cfg.maxCallsPerRun, Date.now() + cfg.maxMinutesPerRun * 60_000);
  const stats: RunStats = {
    citiesDone: 0, citiesFailed: 0, hotelsAsked: 0, hotelsStored: 0, hotelsMissing: 0,
    hotelsSkippedFresh: 0, errorCount: 0, errors: [],
  };
  const recordError = (m: string) => {
    stats.errorCount++;
    if (stats.errors.length < ERROR_SAMPLES) stats.errors.push(m);
    logger.warn(`[HotelDetailsSync] ${m}`);
  };
  const run = await (TBOHotelDetailsSyncRun as any).create({
    triggeredBy: opts.triggeredBy ?? "cron", scope: cfg.scope, status: "running", startedAt: new Date(),
  });
  logger.info(`[HotelDetailsSync] run ${runId} start — scope=${cfg.scope} cities≤${cfg.citiesPerRun} calls≤${cfg.maxCallsPerRun} minutes≤${cfg.maxMinutesPerRun}`);

  let stopReason = "queue-empty";
  let status: "complete" | "partial" | "failed" = "complete";
  try {
    await refreshCityQueue(cfg.scope);
    const failStreak = { n: 0 };
    let started = 0;
    const tried = new Set<string>();
    while (true) {
      if (started >= cfg.citiesPerRun) { stopReason = "city-budget"; break; }
      if (!budget.canCall()) { stopReason = budget.reason(); break; }
      const city = await (TBOHotelDetailsCity as any)
        .findOne({ ...dueFilter(cfg.scope, now, cfg.refreshDays), _id: { $nin: [...tried] } })
        .sort({ priority: 1, attempts: 1, cityCode: 1 }).lean();
      if (!city) { stopReason = "queue-empty"; break; }
      tried.add(city._id);
      started++;
      const r = await syncCity(city, fetcher, budget, stats, cfg, now, failStreak, recordError);
      if (r.outcome === "done") stats.citiesDone++;
      if (r.outcome === "failed") stats.citiesFailed++;
      if (r.outcome === "stopped") { stopReason = r.stopReason || "stopped"; break; }
      if (failStreak.n >= cfg.stopAfterFailedBatches) { stopReason = "tbo-errors"; break; }
    }
    await catchUpAreas(recordError);
    // The run is complete when the hotels it could not store stay within the
    // tolerance; a TBO outage that stopped it is a failed run.
    const lost = stats.hotelsAsked - stats.hotelsStored;
    if (stopReason === "tbo-errors") status = "failed";
    else if (stats.hotelsAsked > 0 && lost / stats.hotelsAsked > cfg.errorTolerance) status = "partial";
  } catch (err: any) {
    status = "failed";
    stopReason = "error";
    recordError(`run error: ${err?.message}`);
  } finally {
    await (TBOHotelDetailsSyncRun as any).updateOne(
      { _id: run._id },
      { $set: { ...stats, status, stopReason, tboCalls: budget.calls, finishedAt: new Date() } },
    ).catch(() => {});
    await releaseLock(runId);
  }
  logger.info(
    `[HotelDetailsSync] run ${runId} ${status} — stop=${stopReason} cities done=${stats.citiesDone} failed=${stats.citiesFailed} ` +
    `hotels stored=${stats.hotelsStored} missing=${stats.hotelsMissing} skippedFresh=${stats.hotelsSkippedFresh} tboCalls=${budget.calls} errors=${stats.errorCount}`,
  );
  return { runId, status, stopReason, tboCalls: budget.calls, ...stats };
}

/**
 * Admin trigger: start a run in the background (the request returns 202
 * at once). "off" / "busy" when it cannot start.
 */
export async function startHotelDetailsSyncInBackground(triggeredBy: "manual" | "cron" = "manual"): Promise<{ started: boolean; reason?: "off" | "busy" }> {
  if (!hotelDetailsSyncEnabled()) return { started: false, reason: "off" };
  if (await hotelDetailsSyncBusy()) return { started: false, reason: "busy" };
  void runHotelDetailsSync({ triggeredBy }).catch((err) =>
    logger.error("[HotelDetailsSync] background run failed", { error: err?.message }));
  return { started: true };
}

// ── Status + estimate (read-only, works with the switch off) ────────────────

// Measured 2026-12-18 on two real TBO HotelDetails replies (5-star, 59 and 99
// images, 189–276 facilities), stored shape with IMAGE_CAP 30: ~18.7 KB BSON
// each. A typical hotel (shorter text, fewer images) is assumed ~5 KB. Atlas
// compresses on disk (~2x for this text). Replaced by the real average once
// 200 rows are stored.
export const EST_BYTES_PER_HOTEL = { low: 5_000, high: 19_000 };
const INDEX_BYTES_PER_HOTEL = 300; // _id + hotelCode + cityCode + 2dsphere

export async function hotelDetailsSyncStatus() {
  const cfg = hotelDetailsSyncSettings();
  const db = mongoose.connection.db!;
  const collStats = async (name: string) => {
    try {
      const s: any = await db.command({ collStats: name });
      return { count: s.count ?? 0, sizeBytes: s.size ?? 0, storageBytes: s.storageSize ?? 0, indexBytes: s.totalIndexSize ?? 0, avgObjBytes: s.avgObjSize ?? 0 };
    } catch {
      return { count: 0, sizeBytes: 0, storageBytes: 0, indexBytes: 0, avgObjBytes: 0 };
    }
  };
  const [stored, byStatus, lastRuns, lock, curated, indiaCities, worldCities, bookedCities] = await Promise.all([
    collStats("tbohoteldetails"),
    (TBOHotelDetailsCity as any).aggregate([{ $group: { _id: { priority: "$priority", status: "$status" }, n: { $sum: 1 } } }]),
    (TBOHotelDetailsSyncRun as any).find({}).sort({ startedAt: -1 }).limit(5).lean(),
    (TBOHotelDetailsSyncLock as any).findById("lock").lean(),
    curatedCityCodes(),
    (TBOCity as any).distinct("code", { countryCode: "IN" }),
    (TBOCity as any).estimatedDocumentCount(),
    (SBTHotelBooking as any).distinct("cityCode", { cityCode: { $nin: ["", null] } }),
  ]);
  const hotelsIn = async (cities: string[]) => (cities.length ? (TBOHotelMaster as any).countDocuments({ cityCode: { $in: cities } }) : 0);
  const curatedSet = new Set<string>(curated);
  const inScopeIntl = [...new Set<string>([...curated, ...bookedCities])];
  const [curatedHotels, indiaHotelsKnown, indiaCitiesWithCodes] = await Promise.all([
    hotelsIn(inScopeIntl),
    hotelsIn(indiaCities),
    indiaCities.length ? (TBOHotelMaster as any).distinct("cityCode", { cityCode: { $in: indiaCities } }) : [],
  ]);
  const measured = stored.count >= 200 ? stored.avgObjBytes : 0;
  const per = measured ? { low: measured, high: measured } : EST_BYTES_PER_HOTEL;
  const size = (hotels: number) => ({
    hotels,
    dataGB: { low: +(hotels * per.low / 1e9).toFixed(2), high: +(hotels * per.high / 1e9).toFixed(2) },
    indexGB: +(hotels * INDEX_BYTES_PER_HOTEL / 1e9).toFixed(2),
    tboCalls: Math.ceil(hotels / cfg.batchSize),
  });
  const bookedOutside = bookedCities.filter((c: string) => !curatedSet.has(c)).length;
  return {
    enabled: hotelDetailsSyncEnabled(),
    settings: cfg,
    running: !!lock?.lockedUntil && new Date(lock.lockedUntil).getTime() > Date.now(),
    stored,
    queue: byStatus.map((r: any) => ({ priority: r._id.priority, status: r._id.status, cities: r.n })),
    lastRuns,
    estimate: {
      bytesPerHotel: per,
      bytesPerHotelSource: measured ? "measured (tbohoteldetails avgObjSize)" : "sample of 2 real TBO replies + assumed typical",
      curated: { ...size(curatedHotels), cities: inScopeIntl.length, bookedCitiesOutsideCurated: bookedOutside },
      india: {
        ...size(indiaHotelsKnown), cities: indiaCities.length, citiesWithHotelCodes: indiaCitiesWithCodes.length,
        codeListCalls: indiaCities.length - indiaCitiesWithCodes.length,
        note: "hotels = those already in tbohotelmasters; cities without codes add a little",
      },
      world: { cities: worldCities, codeListCalls: worldCities, note: "hotel count unknown until TBOHotelCodeList has run for every city" },
    },
  };
}
