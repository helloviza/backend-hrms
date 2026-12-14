// BUCKET-C-1: 15-day static data refresh cron (TBO spec rule).
// Refreshes countries, cities, and hotel catalogs across all TBO destinations.
// Schedule: 1st and 16th of each month at 9:30 PM UTC (3:00 AM IST).
import cron from "node-cron";
import mongoose, { Schema, model } from "mongoose";
import logger from "../utils/logger.js";
import { tboFetchFailed } from "../utils/tboFetchGuard.js";
import { fetchTboStaticData } from "../utils/tboStaticFetch.js";
import type { HotelCity } from "../shared/cities.js";
import { TBO_URLS } from "../config/tboUrls.js";
import { hotelStaticAuthHeader } from "../services/tbo.hotel.shared.js";

// ── Inline model for refresh log (avoids separate model file) ──────────────

const refreshLogSchema = new Schema(
  {
    refreshedAt: { type: Date, default: Date.now },
    countriesCount: { type: Number, default: 0 },
    citiesCount: { type: Number, default: 0 },
    citiesSkippedCount: { type: Number, default: 0 }, // countries with no city list (Status 500)
    hotelCodesCount: { type: Number, default: 0 },
    hotelDetailsCount: { type: Number, default: 0 },
    hotelCatalogVersion: { type: String, default: "curated-cities" },
    refreshStatus: { type: String, enum: ["complete", "partial"], default: "partial" },
    errorCount: { type: Number, default: 0 },
    errors: { type: [String], default: [] },
    triggeredBy: { type: String, default: "cron" }, // "cron" | "manual" | "seed"
  },
  { timestamps: false },
);

const TBOStaticRefreshLog =
  (mongoose.models["TBOStaticRefreshLog"] as ReturnType<typeof model>) ??
  model("TBOStaticRefreshLog", refreshLogSchema);

const refreshProgressSchema = new Schema({
  key: { type: String, unique: true, required: true },
  countryCode: { type: String, required: true },
  cityCode: { type: String, required: true },
  refreshedAt: { type: Date, default: Date.now },
});
const TBOStaticRefreshProgress =
  (mongoose.models["TBOStaticRefreshProgress"] as ReturnType<typeof model>) ??
  model("TBOStaticRefreshProgress", refreshProgressSchema);

// Upsert country documents
const countrySchema = new Schema({
  code: { type: String, unique: true, required: true },
  name: { type: String, required: true },
  searchName: { type: String, default: "" }, // normalized for future autocomplete
  refreshedAt: { type: Date, default: Date.now },
});
export const TBOCountry =
  (mongoose.models["TBOCountry"] as ReturnType<typeof model>) ??
  model("TBOCountry", countrySchema);

// Upsert city documents
const citySchema = new Schema({
  code: { type: String, unique: true, required: true },
  name: { type: String, required: true },
  searchName: { type: String, default: "", index: true }, // normalized; searchName_1 prefix-range index
  countryCode: { type: String, required: true, index: true }, // "cities of country X" lookup
  refreshedAt: { type: Date, default: Date.now },
});
// Text index for fast word-level "contains" matching on 53k+ rows. Coexists with
// the searchName_1 ascending index above (Mongo allows one text index + many
// btree indexes per collection); the ascending index serves prefix-range
// queries, the text index serves contains/fuzzy.
citySchema.index({ searchName: "text" });
export const TBOCity =
  (mongoose.models["TBOCity"] as ReturnType<typeof model>) ??
  model("TBOCity", citySchema);

// Upsert hotel master documents
const hotelMasterSchema = new Schema({
  hotelCode: { type: String, unique: true, required: true },
  hotelName: { type: String, default: "" },
  searchName: { type: String, default: "", index: true }, // normalized; searchName_1 prefix-range index
  cityCode: { type: String, default: "", index: true }, // "hotels of city X" lookup
  countryCode: { type: String, default: "" },
  latitude: { type: String, default: "" },
  longitude: { type: String, default: "" },
  rating: { type: String, default: "" },
  address: { type: String, default: "" },
  refreshedAt: { type: Date, default: Date.now },
});
// Text index for hotel-name contains matching (coexists with searchName_1).
hotelMasterSchema.index({ searchName: "text" });
export const TBOHotelMaster =
  (mongoose.models["TBOHotelMaster"] as ReturnType<typeof model>) ??
  model("TBOHotelMaster", hotelMasterSchema);

// Upsert hotel detail documents (full TBO HotelDetails content: images,
// facilities, description, contact, map, check-in/out times, etc.).
const hotelDetailSchema = new Schema({
  hotelCode: { type: String, unique: true, required: true },
  hotelName: { type: String, default: "" },
  searchName: { type: String, default: "" },
  description: { type: String, default: "" },
  hotelFacilities: { type: String, default: "" },
  attractions: { type: String, default: "" },
  images: { type: [String], default: [] },
  locality: { type: String, default: "" },
  localitySearchName: { type: String, default: "", index: true },
  address: { type: String, default: "" },
  location: { type: Schema.Types.Mixed, default: undefined },
  pinCode: { type: String, default: "" },
  cityId: { type: String, default: "" },
  cityName: { type: String, default: "" },
  countryName: { type: String, default: "" },
  countryCode: { type: String, default: "", index: true },
  phoneNumber: { type: String, default: "" },
  faxNumber: { type: String, default: "" },
  hotelRating: { type: String, default: "" },
  map: { type: String, default: "" }, // latitude, longitude information
  checkInTime: { type: String, default: "" },
  checkOutTime: { type: String, default: "" },
  refreshedAt: { type: Date, default: Date.now },
});
hotelDetailSchema.index({ searchName: "text", localitySearchName: "text" });
hotelDetailSchema.index({ location: "2dsphere" });
export const TBOHotelDetail =
  (mongoose.models["TBOHotelDetail"] as ReturnType<typeof model>) ??
  model("TBOHotelDetail", hotelDetailSchema);

type StaticFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export const fetchStaticData = fetchTboStaticData;

// ── Helpers: search normalization, concurrency pool, index sync ────────────

// Search-friendly form for autocomplete: strip diacritics, lowercase, collapse
// punctuation/whitespace to single spaces. The raw `name` is stored as-is (UTF-8
// from res.json() is already correctly decoded — we never re-encode it), so this
// only affects the derived match field, never the display name. Exported so the
// future autocomplete read-path can normalize the user's query identically.
export function normalizeSearch(s: string): string {
  return String(s ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "") // drop combining diacritical marks
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function hotelGeoPoint(latitude: unknown, longitude: unknown): {
  type: "Point";
  coordinates: [number, number];
} | null {
  if (latitude == null || longitude == null || !String(latitude).trim() || !String(longitude).trim()) {
    return null;
  }
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (
    !Number.isFinite(lat) || !Number.isFinite(lng) ||
    Math.abs(lat) > 90 || Math.abs(lng) > 180 ||
    (lat === 0 && lng === 0)
  ) {
    return null;
  }
  return { type: "Point", coordinates: [lng, lat] };
}

function hotelGeoPointFromMap(map: unknown) {
  const [latitude, longitude] = String(map ?? "").split("|");
  return hotelGeoPoint(latitude, longitude);
}

// Bounded worker pool — runs `worker` over `items` with at most `limit` in
// flight. Keeps the off-peak job polite to TBO instead of firing 249 parallel
// CityList calls.
async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

// Build the indexes declared on the schemas (idempotent). Called on boot and at
// the start of every refresh so the future DB read-path never scans.
export async function ensureStaticDataIndexes(): Promise<void> {
  try {
    await Promise.all([
      (TBOCountry as any).syncIndexes(),
      (TBOCity as any).syncIndexes(),
      (TBOHotelMaster as any).syncIndexes(),
      (TBOHotelDetail as any).syncIndexes(),
      (TBOStaticRefreshProgress as any).syncIndexes(),
    ]);
    logger.info("[StaticRefresh] Indexes synced (static catalogue and refresh progress)");
  } catch (err: any) {
    logger.warn("[StaticRefresh] Index sync failed", { err: err?.message });
  }
}

// ── TBOHolidays Hotel Static API helpers ───────────────────────────────────

const STATIC_REQUEST_RETRY_DELAYS_MS = [500, 1500];

function waitForStaticRequestRetry(attempt: number): Promise<void> {
  const delay = STATIC_REQUEST_RETRY_DELAYS_MS[attempt];
  return delay === undefined
    ? Promise.resolve()
    : new Promise((resolve) => setTimeout(resolve, delay));
}

function staticAuthHeader(): string {
  const creds = Buffer.from(
    `${process.env.TBO_HOTEL_STATIC_USERNAME}:${process.env.TBO_HOTEL_STATIC_PASSWORD}`,
  ).toString("base64");
  return `Basic ${creds}`;
}

async function fetchCountryList(fetcher: StaticFetch): Promise<{ Code: string; Name: string }[]> {
  // TBO spec (UNIVERSAL_Hotel_API_Technical_Guide §FAQ): CountryList is GET.
  // POST returns 405 "Method Not Allowed" as plain text, which crashes res.json().
  const url = TBO_URLS.COUNTRY_LIST;
  const res = await fetcher(url, {
    method: "GET",
    headers: { Authorization: staticAuthHeader() },
    signal: AbortSignal.timeout(30_000),
  });
  if (await tboFetchFailed("CountryList", url, res)) {
    throw new Error(`CountryList failed with HTTP ${res.status}`);
  }
  const data = (await res.json()) as { CountryList?: { Code: string; Name: string }[] };
  return data?.CountryList ?? [];
}

// CityList always returns HTTP 200; "no cities" is an in-body Status.Code 500
// ("No Destination City List found." — e.g. VA/TK/TV/UM) with no CityList key,
// which the res.ok guard cannot see. Return a discriminated result so the caller
// can treat no-cities as a benign skip and only log genuine failures.
type CityListResult =
  | { status: "ok"; cities: { Code: string; Name: string }[] }
  | { status: "no-cities" }
  | { status: "error"; reason: string };

async function fetchCityList(countryCode: string, fetcher: StaticFetch): Promise<CityListResult> {
  const url = `${TBO_URLS.CITY_LIST}?CountryCode=${countryCode}`;
  let lastError = "unknown request error";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetcher(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: staticAuthHeader(),
        },
        body: JSON.stringify({ CountryCode: countryCode }),
        signal: AbortSignal.timeout(30_000),
      });
      if (await tboFetchFailed(`CityList[${countryCode}]`, url, res)) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const data = (await res.json()) as {
        Status?: { Code: number; Description: string };
        CityList?: { Code: string; Name: string }[];
      };
      const statusCode = Number(data?.Status?.Code);
      if (statusCode === 500) return { status: "no-cities" }; // no destination city list
      if (statusCode && statusCode !== 200) {
        return { status: "error", reason: `Status ${statusCode} ${data?.Status?.Description ?? ""}`.trim() };
      }
      return { status: "ok", cities: data?.CityList ?? [] };
    } catch (err: any) {
      lastError = err?.message || "network error";
    }
  }
  return { status: "error", reason: lastError };
}

async function fetchHotelCodes(
  cityCode: string,
  countryCode: string,
  fetcher: StaticFetch,
): Promise<{ HotelCode: string; HotelName: string; Latitude: string; Longitude: string; HotelRating: string; Address: string }[]> {
  const url = TBO_URLS.TBO_HOTEL_CODE_LIST;
  const failures: string[] = [];
  for (let attempt = 0; attempt <= STATIC_REQUEST_RETRY_DELAYS_MS.length; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 60_000);
    try {
      const res = await fetcher(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: staticAuthHeader(),
        },
        body: JSON.stringify({ CityCode: cityCode, CountryCode: countryCode }),
        signal: controller.signal,
      });
      if (await tboFetchFailed(`TBOHotelCodeList[${cityCode}/${countryCode}]`, url, res)) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        Status?: { Code?: number; Description?: string };
        Hotels?: any[];
      };
      if (/no hotels found/i.test(String(data?.Status?.Description ?? ""))) return [];
      if (!Array.isArray(data?.Hotels)) {
        if (Number(data?.Status?.Code) === 200) return [];
        throw new Error(
          `response did not contain Hotels${data?.Status?.Description ? ` (${data.Status.Description})` : ""}`,
        );
      }
      return data.Hotels;
    } catch (err: any) {
      failures.push(err?.message || "unknown request error");
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < STATIC_REQUEST_RETRY_DELAYS_MS.length) {
      await waitForStaticRequestRetry(attempt);
    }
  }
  throw new Error(`TBOHotelCodeList failed after ${STATIC_REQUEST_RETRY_DELAYS_MS.length + 1} attempts: ${failures.join("; ")}`);
}

// Hotel Details (POST) — full static content for one or more hotel codes.
// Mirrors TBO's HotelDetails contract: { Hotelcodes, Language, IsRoomDetailRequired }.
const HOTEL_DETAIL_BATCH_SIZE = 10;
const HOTEL_MASTER_WRITE_BATCH_SIZE = 500;

async function fetchHotelDetails(hotelCodes: string[], fetcher: StaticFetch): Promise<any[]> {
  const tboPayload = { Hotelcodes: hotelCodes.join(","), Language: "en", IsRoomDetailRequired: false };
  const failures: string[] = [];

  for (let attempt = 0; attempt <= STATIC_REQUEST_RETRY_DELAYS_MS.length; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const tboRes = await fetcher(TBO_URLS.HOTEL_DETAILS, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: hotelStaticAuthHeader(),
        },
        body: JSON.stringify(tboPayload),
        signal: controller.signal,
      });
      if (await tboFetchFailed("HotelDetails", TBO_URLS.HOTEL_DETAILS, tboRes)) {
        throw new Error(`HTTP ${tboRes.status}`);
      }
      const data = (await tboRes.json()) as {
        Status?: { Code?: number; Description?: string };
        HotelDetails?: any[];
        Hotels?: any[];
      };
      const statusCode = Number(data?.Status?.Code);
      if (statusCode && statusCode !== 200) {
        throw new Error(`Status ${statusCode} ${data?.Status?.Description ?? ""}`.trim());
      }
      const details = data?.HotelDetails ?? data?.Hotels;
      if (!Array.isArray(details)) throw new Error("response did not contain HotelDetails");
      return details;
    } catch (err: any) {
      failures.push(err?.message || "unknown request error");
    } finally {
      clearTimeout(timeout);
    }
    if (attempt < STATIC_REQUEST_RETRY_DELAYS_MS.length) {
      await waitForStaticRequestRetry(attempt);
    }
  }
  throw new Error(`HotelDetails failed after ${STATIC_REQUEST_RETRY_DELAYS_MS.length + 1} attempts: ${failures.join("; ")}`);
}

// ── City name → CityCode resolver ──────────────────────────────────────────
// Mirrors cert-inventory-snapshot.ts's matchesCurated(): TBO returns names
// like "Sydney,   New South Wales" and "Bengaluru/Bangalore,   Karnataka".
// Strip the comma suffix, split slash-aliases, then exact-match → alias-match
// → startsWith-with-trailing-space (so "Delhi" hits "Delhi NCR" but not
// "Delhinagar"). Returns null if no candidate matches.
export function resolveCityCode(
  catalog: HotelCity,
  tboCities: { Code: string; Name: string }[],
): string | null {
  if (tboCities.length === 0) return null;
  const target = catalog.cityName.trim().toLowerCase();
  type Candidate = { code: string; aliases: string[] };
  const candidates: Candidate[] = tboCities.map((c) => {
    const beforeComma = (c.Name.split(",")[0] || "").trim().toLowerCase();
    return { code: c.Code, aliases: beforeComma.split("/").map((s) => s.trim()) };
  });

  let match = candidates.find((c) => c.aliases.includes(target));
  if (!match) match = candidates.find((c) => c.aliases.some((a) => a.startsWith(target + " ")));
  return match?.code ?? null;
}

// ── Core refresh logic ─────────────────────────────────────────────────────

type StaticDataRefreshResult = {
  countriesCount: number;
  citiesCount: number;
  citiesSkipped: number;
  hotelCodesCount: number;
  hotelDetailsCount: number;
  refreshStatus: "complete" | "partial";
  errorCount: number;
  errors: string[];
};

const MAX_REFRESH_ERROR_SAMPLES = 200;
let activeRefresh: Promise<StaticDataRefreshResult> | null = null;

export function runStaticDataRefresh(
  triggeredBy: "cron" | "manual" | "seed" = "cron",
  fetcher: StaticFetch = fetchStaticData,
): Promise<StaticDataRefreshResult> {
  if (activeRefresh) return activeRefresh;
  const refresh = runStaticDataRefreshOnce(triggeredBy, fetcher);
  activeRefresh = refresh.finally(() => { activeRefresh = null; });
  return activeRefresh;
}

async function runStaticDataRefreshOnce(
  triggeredBy: "cron" | "manual" | "seed",
  fetcher: StaticFetch,
): Promise<StaticDataRefreshResult> {
  const errors: string[] = [];
  let errorCount = 0;
  const recordError = (message: string) => {
    errorCount++;
    if (errors.length < MAX_REFRESH_ERROR_SAMPLES) errors.push(message);
  };
  let countriesCount = 0;
  let citiesCount = 0;
  let citiesSkipped = 0;
  let hotelCodesCount = 0;
  let hotelDetailsCount = 0;
  const now = new Date();

  logger.info(`[StaticRefresh] Starting — triggeredBy=${triggeredBy}`);

  // Make sure the indexes the future read-path needs exist before any write.
  await ensureStaticDataIndexes();
  const completedCityKeys = new Set<string>(
    triggeredBy === "seed"
      ? (await (TBOStaticRefreshProgress as any).find({}).distinct("key"))
      : [],
  );
  const cityProgressKey = (countryCode: string, cityCode: string) => `${countryCode}:${cityCode}`;
  const markCityComplete = async (countryCode: string, cityCode: string) => {
    const key = cityProgressKey(countryCode, cityCode);
    await (TBOStaticRefreshProgress as any).updateOne(
      { key },
      { $set: { countryCode, cityCode, refreshedAt: now } },
      { upsert: true },
    );
    completedCityKeys.add(key);
  };

  // 1. Countries — dedupe by code (the live CountryList can repeat a code, e.g.
  // RU as "Russia" and "Russian Federation"; keep the first occurrence so the
  // unique index on tbocountries.code does not reject the upsert).
  let allCountryCodes: string[] = [];
  const countryNames = new Map<string, string>();
  try {
    const raw = await fetchCountryList(fetcher);
    const seenCodes = new Set<string>();
    const countries = raw.filter((c) => {
      if (!c?.Code || seenCodes.has(c.Code)) return false;
      seenCodes.add(c.Code);
      return true;
    });
    allCountryCodes = countries.map((c) => c.Code);
    for (const c of countries) {
      countryNames.set(c.Code, c.Name);
      await (TBOCountry as any).findOneAndUpdate(
        { code: c.Code },
        { name: c.Name, searchName: normalizeSearch(c.Name), refreshedAt: now },
        { upsert: true, new: true },
      );
    }
    countriesCount = countries.length;
    logger.info(`[StaticRefresh] Countries upserted: ${countriesCount} (deduped from ${raw.length})`);
  } catch (err: any) {
    const msg = `Countries fetch failed: ${err?.message}`;
    recordError(msg);
    logger.error(`[StaticRefresh] ${msg}`);
  }

  // 2. Cities — FULL global catalog: CityList for EVERY country code, upserted
  // into tbocities. Bounded concurrency keeps this off-peak job polite to TBO.
  // Countries with no city list (Status 500) are a benign skip, not an error.
  const citiesForHotelSync: {
    countryCode: string;
    countryName: string;
    cityCode: string;
    cityName: string;
  }[] = [];
  await runWithConcurrency(allCountryCodes, 4, async (cc) => {
    const result = await fetchCityList(cc, fetcher);
    if (result.status === "no-cities") {
      citiesSkipped++;
      return;
    }
    if (result.status === "error") {
      const msg = `City fetch failed for ${cc}: ${result.reason}`;
      recordError(msg);
      logger.error(`[StaticRefresh] ${msg}`);
      return;
    }
    const cities = result.cities;
    if (!cities.length) {
      citiesSkipped++;
      return;
    }
    for (const city of cities) {
      if (city?.Code) {
        citiesForHotelSync.push({
          countryCode: cc,
          countryName: countryNames.get(cc) || "",
          cityCode: city.Code,
          cityName: city.Name || "",
        });
      }
    }
    try {
      await (TBOCity as any).bulkWrite(
        cities.map((city) => ({
          updateOne: {
            filter: { code: city.Code },
            update: {
              $set: {
                name: city.Name,
                searchName: normalizeSearch(city.Name),
                countryCode: cc,
                refreshedAt: now,
              },
            },
            upsert: true,
          },
        })),
        { ordered: false },
      );
      citiesCount += cities.length;
      logger.info(`[StaticRefresh] Cities upserted for ${cc}: ${cities.length}`);
    } catch (err: any) {
      const msg = `City upsert failed for ${cc}: ${err?.message}`;
      recordError(msg);
      logger.error(`[StaticRefresh] ${msg}`);
    }
  });
  logger.info(`[StaticRefresh] Cities done — upserted ${citiesCount}, skipped ${citiesSkipped} countries with no city list`);

  // 3. Hotel codes and details for every city returned by CityList.
  // Keep TBO requests bounded and commit each successful detail batch at once.
  citiesForHotelSync.sort((a, b) =>
    Number(b.countryCode === "IN") - Number(a.countryCode === "IN"),
  );
  let resumedCitiesCount = 0;
  await runWithConcurrency(citiesForHotelSync, 2, async (city) => {
    if (triggeredBy === "seed" && completedCityKeys.has(cityProgressKey(city.countryCode, city.cityCode))) {
      resumedCitiesCount++;
      return;
    }

    let cityFailed = false;
    let hotels: Awaited<ReturnType<typeof fetchHotelCodes>>;
    try {
      hotels = await fetchHotelCodes(city.cityCode, city.countryCode, fetcher);
    } catch (err: any) {
      const msg = `Hotel codes failed for ${city.countryCode}/${city.cityCode} (${city.cityName}): ${err?.message}`;
      recordError(msg);
      logger.warn(`[StaticRefresh] ${msg}`);
      return;
    }
    if (!hotels.length) {
      try {
        await markCityComplete(city.countryCode, city.cityCode);
      } catch (err: any) {
        const msg = `Hotel progress save failed for ${city.countryCode}/${city.cityCode}: ${err?.message}`;
        recordError(msg);
        logger.warn(`[StaticRefresh] ${msg}`);
      }
      return;
    }

    const locationByHotelCode = new Map<string, NonNullable<ReturnType<typeof hotelGeoPoint>>>();
    for (const hotel of hotels) {
      const code = String(hotel?.HotelCode || "");
      const location = hotelGeoPoint(hotel?.Latitude, hotel?.Longitude);
      if (code && location) locationByHotelCode.set(code, location);
    }

    try {
      for (let offset = 0; offset < hotels.length; offset += HOTEL_MASTER_WRITE_BATCH_SIZE) {
        const hotelBatch = hotels.slice(offset, offset + HOTEL_MASTER_WRITE_BATCH_SIZE);
        const operations = hotelBatch.filter((hotel) => hotel?.HotelCode).map((hotel) => ({
          updateOne: {
            filter: { hotelCode: String(hotel.HotelCode) },
            update: {
              $set: {
                hotelName: hotel.HotelName || "",
                searchName: normalizeSearch(hotel.HotelName || ""),
                cityCode: city.cityCode,
                countryCode: city.countryCode,
                latitude: String(hotel.Latitude || ""),
                longitude: String(hotel.Longitude || ""),
                rating: String(hotel.HotelRating || ""),
                address: hotel.Address || "",
                refreshedAt: now,
              },
            },
            upsert: true,
          },
        }));
        if (operations.length) {
          await (TBOHotelMaster as any).bulkWrite(operations, { ordered: false });
        }
      }
      hotelCodesCount += hotels.length;
    } catch (err: any) {
      const msg = `Hotel master upsert failed for ${city.countryCode}/${city.cityCode}: ${err?.message}`;
      cityFailed = true;
      recordError(msg);
      logger.warn(`[StaticRefresh] ${msg}`);
    }

    const hotelCodes = hotels.map((hotel) => String(hotel?.HotelCode || "")).filter(Boolean);
    for (let offset = 0; offset < hotelCodes.length; offset += HOTEL_DETAIL_BATCH_SIZE) {
      const batch = hotelCodes.slice(offset, offset + HOTEL_DETAIL_BATCH_SIZE);
      try {
        const details = await fetchHotelDetails(batch, fetcher);
        const wantedCodes = new Set(batch);
        const operations = details.flatMap((hotel) => {
          const hotelCode = String(hotel?.HotelCode || hotel?.TBOHotelCode || "");
          if (!hotelCode || !wantedCodes.has(hotelCode)) return [];
          const images = Array.isArray(hotel.Images)
            ? hotel.Images
                .map((image: any) => typeof image === "string" ? image : image?.Url || image?.url || "")
                .filter(Boolean)
            : [];
          const hotelName = hotel.HotelName || "";
          const facilities = Array.isArray(hotel.HotelFacilities)
            ? hotel.HotelFacilities.join(", ")
            : String(hotel.HotelFacilities || "");
          const locality = String(
            hotel.Locality || hotel.Area || hotel.Neighbourhood || hotel.Neighborhood || "",
          );
          const address = String(hotel.Address || "");
          const map = String(hotel.Map || "");
          const location = hotelGeoPointFromMap(map) || locationByHotelCode.get(hotelCode);
          const update: Record<string, any> = {
            $set: {
              hotelName,
              searchName: normalizeSearch(hotelName),
              description: String(hotel.Description || ""),
              hotelFacilities: facilities,
              attractions: String(hotel.Attractions || ""),
              images,
              locality,
              localitySearchName: normalizeSearch([
                locality,
                address,
                hotel.CityName || city.cityName,
                hotel.CountryName || city.countryName,
              ].filter(Boolean).join(" ")),
              address,
              pinCode: String(hotel.PinCode || ""),
              cityId: String(hotel.CityId || city.cityCode),
              cityName: String(hotel.CityName || city.cityName),
              countryName: String(hotel.CountryName || city.countryName),
              countryCode: String(hotel.CountryCode || city.countryCode),
              phoneNumber: String(hotel.PhoneNumber || ""),
              faxNumber: String(hotel.FaxNumber || ""),
              hotelRating: String(hotel.HotelRating || ""),
              map,
              checkInTime: String(hotel.CheckInTime || ""),
              checkOutTime: String(hotel.CheckOutTime || ""),
              refreshedAt: now,
            },
          };
          if (location) update.$set.location = location;
          else update.$unset = { location: "" };
          return [{
            updateOne: {
              filter: { hotelCode },
              update,
              upsert: true,
            },
          }];
        });
        if (!operations.length) {
          const msg = `HotelDetails returned no matching records for ${city.countryCode}/${city.cityCode} batch ${Math.floor(offset / HOTEL_DETAIL_BATCH_SIZE) + 1}`;
          cityFailed = true;
          recordError(msg);
          logger.warn(`[StaticRefresh] ${msg}`);
          continue;
        }
        const returnedCodes = new Set(operations.map((operation: any) => String(operation.updateOne.filter.hotelCode)));
        const missingCodes = batch.filter((hotelCode) => !returnedCodes.has(hotelCode));
        if (missingCodes.length) {
          const msg = `HotelDetails omitted ${missingCodes.length} requested hotel(s) for ${city.countryCode}/${city.cityCode} batch ${Math.floor(offset / HOTEL_DETAIL_BATCH_SIZE) + 1}`;
          cityFailed = true;
          recordError(msg);
          logger.warn(`[StaticRefresh] ${msg}`);
        }
        await (TBOHotelDetail as any).bulkWrite(operations, { ordered: false });
        hotelDetailsCount += operations.length;
      } catch (err: any) {
        const msg = `Hotel details failed for ${city.countryCode}/${city.cityCode} batch ${Math.floor(offset / HOTEL_DETAIL_BATCH_SIZE) + 1}: ${err?.message}`;
        cityFailed = true;
        recordError(msg);
        logger.warn(`[StaticRefresh] ${msg}`);
      }
    }
    if (!cityFailed) {
      try {
        await markCityComplete(city.countryCode, city.cityCode);
      } catch (err: any) {
        const msg = `Hotel progress save failed for ${city.countryCode}/${city.cityCode}: ${err?.message}`;
        recordError(msg);
        logger.warn(`[StaticRefresh] ${msg}`);
      }
    }
  });
  logger.info(`[StaticRefresh] Hotel details done — written ${hotelDetailsCount}, resumed ${resumedCitiesCount} completed cities`);

  // 5. Persist refresh log
  const refreshStatus = errorCount === 0 ? "complete" : "partial";
  try {
    await (TBOStaticRefreshLog as any).create({
      refreshedAt: now,
      countriesCount,
      citiesCount,
      citiesSkippedCount: citiesSkipped,
      hotelCodesCount,
      hotelDetailsCount,
      hotelCatalogVersion: "all-cities-v4",
      refreshStatus,
      errorCount,
      errors,
      triggeredBy,
    });
  } catch (err: any) {
    logger.warn("[StaticRefresh] Failed to write refresh log", { err: err?.message });
  }

  logger.info(
    `[StaticRefresh] ${refreshStatus === "complete" ? "Complete" : "Partial"} — countries=${countriesCount} cities=${citiesCount} citiesSkipped=${citiesSkipped} hotels=${hotelCodesCount} hotelDetails=${hotelDetailsCount} errors=${errorCount}`,
  );
  return {
    countriesCount,
    citiesCount,
    citiesSkipped,
    hotelCodesCount,
    hotelDetailsCount,
    refreshStatus,
    errorCount,
    errors,
  };
}

// ── Initial all-city catalog sync, including existing curated-only installs ─

export async function seedStaticDataIfEmpty(fetcher: StaticFetch = fetchStaticData): Promise<void> {
  try {
    const [completedRefresh, hotelDetailsCount] = await Promise.all([
      (TBOStaticRefreshLog as any).exists({
        hotelCatalogVersion: "all-cities-v4",
        refreshStatus: "complete",
      }),
      (TBOHotelDetail as any).countDocuments(),
    ]);
    if (completedRefresh && hotelDetailsCount > 0) {
      logger.info(`[StaticRefresh] Seed skipped — all-city hotel catalog already loaded (${hotelDetailsCount} details)`);
      return;
    }
    logger.info("[StaticRefresh] All-city hotel catalog incomplete — resuming initial sync");
    await runStaticDataRefresh("seed", fetcher);
  } catch (err: any) {
    logger.warn("[StaticRefresh] Seed check failed", { err: err?.message });
  }
}

// ── Cron: every 15 days (1st and 16th) at 9:30 PM UTC = 3:00 AM IST ───────

export function startStaticDataRefreshCron(): void {
  // Build/repair the static-data indexes on every boot so the future DB
  // read-path is never left scanning between refreshes.
  ensureStaticDataIndexes().catch(() => {});
  cron.schedule("30 21 1,16 * *", async () => {
    logger.info("[StaticRefresh] Cron triggered");
    try {
      await runStaticDataRefresh("cron");
    } catch (err: any) {
      logger.error("[StaticRefresh] Cron run failed", { err: err?.message });
    }
  });
  logger.info("[StaticRefresh] Cron scheduled — 1st & 16th of each month at 21:30 UTC (3:00 AM IST)");
}
