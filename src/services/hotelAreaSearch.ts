// apps/backend/src/services/hotelAreaSearch.ts
//
// Hotel search Stage 3: search by AREA ("Koramangala", "Business Bay",
// "Sarjapur Road") on our own database, then price the hotels near it live
// from TBO by hotel code (the agreed design: TBO static data stored every 15
// days, prices live, booking by hotel ID).
//
//   rebuildAreasForCity()   areas of a city, from its stored hotels' addresses
//                           (tbohoteldetails → tbohotelareas). Run by the
//                           details job (services/hotelDetailsSync.ts).
//   areaSuggestions()       typeahead: local areas first; Google Places only
//                           when our data has nothing for the text: no area,
//                           city or hotel (cached,
//                           ≥ 3 characters, never for demo sessions, Google's
//                           own errors never relayed).
//   hotelsNearPoint()       $nearSphere over tbohoteldetails.location — the
//                           hotel codes TBO is asked to price.
//
// Switch SBT_HOTEL_AREA_SEARCH_ENABLED (default OFF): with it off no route
// returns an area, LocationSearch / area inputs are ignored, Google is never
// called — everything behaves as Stage 1.
import logger from "../utils/logger.js";
import { normalizeSearch } from "../jobs/static-data-refresh.js";
import { TBOHotelArea, TBOHotelDetail } from "../models/TBOHotelDetail.js";

export function hotelAreaSearchEnabled(): boolean {
  return String(process.env.SBT_HOTEL_AREA_SEARCH_ENABLED || "").trim().toLowerCase() === "true";
}

export const AREA_MIN_CHARS = 3;
export const RADIUS_KM = { min: 1, max: 20, default: 5 };

// ── Geometry ────────────────────────────────────────────────────────────────

export function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export type AreaPoint = { name: string; lat: number; lng: number; radiusKm: number };

/**
 * A LocationSearch / area input from a client, checked. { area: null } =
 * absent; { error } = present but unusable (the route answers 400).
 */
export function parseAreaInput(raw: any): { area: AreaPoint | null; error?: string } {
  if (raw == null || raw === "") return { area: null };
  if (typeof raw !== "object") return { area: null, error: "Pick the area again from the list." };
  const lat = Number(raw.lat ?? raw.Latitude ?? raw.latitude);
  const lng = Number(raw.lng ?? raw.Longitude ?? raw.longitude);
  const r = raw.radiusKm ?? raw.RadiusKm;
  const radiusKm = r == null || r === "" ? RADIUS_KM.default : Number(r);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    return { area: null, error: "Pick the area again from the list." };
  }
  if (!Number.isFinite(radiusKm) || radiusKm < RADIUS_KM.min || radiusKm > RADIUS_KM.max) {
    return { area: null, error: `Distance must be between ${RADIUS_KM.min} and ${RADIUS_KM.max} km.` };
  }
  return { area: { name: String(raw.name ?? raw.Name ?? "").trim().slice(0, 120), lat, lng, radiusKm } };
}

// ── Areas of a city, from addresses ─────────────────────────────────────────

// Words that never start an area name (and never make one on their own).
const GENERIC = new Set([
  "road", "rd", "street", "st", "main", "cross", "floor", "near", "opp", "opposite", "behind", "beside", "besides",
  "next", "no", "nos", "number", "plot", "building", "bldg", "flat", "shop", "house", "door", "unit", "suite", "the",
  "and", "of", "at", "in", "on", "to", "by", "po", "post", "office", "hobli", "taluk", "district", "dist", "state",
  "ground", "first", "second", "third", "fourth", "fifth", "lane", "ln", "avenue", "ave", "marg", "block", "stage",
  "phase", "wing", "tower", "apartment", "apartments", "apt", "complex", "unnamed", "box", "p", "o", "india",
  "uae", "united", "arab", "emirates", "kingdom", "states", "republic", "hotel", "resort", "inn", "residency",
  "south", "north", "east", "west", "new", "old", "village", "city", "town", "area", "zone", "sq", "square",
]);
// Words that name a kind of place, not a place: never an area on their own
// ("Layout", "Nagar", "Mall"), though "HSR Layout" or "Park Street" are.
const KIND_WORDS = new Set([
  "layout", "nagar", "colony", "park", "circle", "hospital", "gate", "bank", "mall", "garden", "gardens", "industrial",
  "extension", "station", "college", "temple", "sector", "vihar", "enclave", "metro", "market", "gali", "chowk",
  "pocket", "mandi", "cinema", "place", "bazar", "bazaar", "residence", "residences", "towers", "walk", "hills",
  "heights", "views", "view", "cluster", "blvd", "boulevard", "beach", "creek", "international", "feet", "ring",
  "outer", "inner", "highway", "bypass", "junction", "cross", "society", "estate", "plaza", "centre", "center",
  "extn", "school", "church", "mosque", "masjid", "bus", "stand", "railway", "office", "police", "cottage", "villa",
  "villas", "camp", "lake", "river", "hill", "point", "bridge", "nh", "sh", "national", "tech", "city",
  // states / UTs: a city's addresses name its state
  "andhra", "pradesh", "arunachal", "assam", "bihar", "chhattisgarh", "goa", "gujarat", "haryana", "himachal",
  "jharkhand", "karnataka", "kerala", "madhya", "maharashtra", "manipur", "meghalaya", "mizoram", "nagaland",
  "odisha", "orissa", "punjab", "rajasthan", "sikkim", "tamil", "nadu", "telangana", "tripura", "uttar",
  "uttarakhand", "bengal", "delhi", "ncr", "kashmir", "jammu", "ladakh", "puducherry", "chandigarh",
]);
// Words that join a longer name: an area never ends on one ("Sheikh Mohammed Bin").
const CONNECTORS = new Set(["bin", "al", "el", "de", "la", "da", "di", "du", "le", "ki", "ka", "ke", "ul", "e", "y"]);
const isNumeric = (w: string) => /^\d+[a-z]{0,2}$/.test(w); // 12, 5th, 2a
/** An area's hotels sit within this (80th percentile, km) — "Layout" spread over a city does not. */
const MAX_AREA_SPREAD_KM = 6.5;
const MAX_AREAS_PER_CITY = 300;

type HotelForAreas = { hotelCode: string; address?: string; cityName?: string; countryName?: string; location?: { coordinates?: number[] } };

/** The candidate area phrases of one address (1–3 word n-grams). */
export function areaPhrases(address: string, exclude: Set<string>): string[] {
  const out = new Set<string>();
  for (const segment of String(address || "").split(/[,;()\-–|/]+/)) {
    // TBO glues words together ("FloorBangalore", "5th BlockJayanagar"): split camel humps.
    const words = normalizeSearch(segment.replace(/([a-z])([A-Z])/g, "$1 $2")).split(" ").filter(Boolean);
    for (let n = 1; n <= 3; n++) {
      for (let i = 0; i + n <= words.length; i++) {
        const g = words.slice(i, i + n);
        if (GENERIC.has(g[0]) || isNumeric(g[0])) continue;
        if (g.some((w) => exclude.has(w))) continue;
        const meaningful = g.filter((w) => !GENERIC.has(w) && !isNumeric(w) && !KIND_WORDS.has(w));
        if (!meaningful.length || meaningful.join("").length < 4) continue;
        if (CONNECTORS.has(g[g.length - 1]) || (n > 1 && CONNECTORS.has(g[0]) && g[0] !== "al" && g[0] !== "el")) continue;
        out.add(g.join(" "));
      }
    }
  }
  return [...out];
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const titleCase = (s: string) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());

export type DerivedArea = { searchName: string; name: string; hotelCount: number; lat: number; lng: number; radiusKm: number };

/**
 * Areas of one city: phrases shared by enough hotels (≥ 3, or ≥ 0.2% of a
 * large city), not the city / country name. Centre = median point of those
 * hotels; radius = 80th-percentile distance (+0.5 km), 1–8 km. A shorter
 * phrase is dropped when a longer one covers ≥ 75% of its hotels ("kunj" →
 * "vasant kunj"), and a phrase whose hotels spread over more than 6.5 km
 * (80th percentile) is a word, not a place.
 */
export function deriveAreas(hotels: HotelForAreas[], cityName: string, countryName: string): DerivedArea[] {
  const exclude = new Set(normalizeSearch(`${cityName} ${countryName}`).split(" ").filter((w) => w.length > 2));
  const byPhrase = new Map<string, Set<number>>();
  hotels.forEach((h, i) => {
    for (const p of areaPhrases(h.address || "", exclude)) {
      let set = byPhrase.get(p);
      if (!set) byPhrase.set(p, (set = new Set()));
      set.add(i);
    }
  });
  const minHotels = Math.max(3, Math.ceil(hotels.length * 0.002));
  // In a city of any size, a phrase on most of its hotels is the city / state
  // ("karnataka", "goa"), not an area.
  const maxHotels = hotels.length >= 20 ? Math.floor(hotels.length * 0.5) : Infinity;
  let kept = [...byPhrase.entries()].filter(([, s]) => s.size >= minHotels && s.size <= maxHotels);
  const counts = new Map(kept.map(([p, s]) => [p, s.size]));
  kept = kept.filter(([p, s]) => {
    for (const [q, n] of counts) {
      if (q !== p && q.length > p.length && ` ${q} `.includes(` ${p} `) && n >= 0.75 * s.size) return false;
    }
    return true;
  });
  const areas: DerivedArea[] = [];
  for (const [phrase, idx] of kept) {
    const pts = [...idx]
      .map((i) => hotels[i].location?.coordinates)
      .filter((c): c is number[] => Array.isArray(c) && c.length === 2);
    if (pts.length < minHotels) continue;
    const lng = median(pts.map((c) => c[0]));
    const lat = median(pts.map((c) => c[1]));
    const d = pts.map((c) => distanceKm(lat, lng, c[1], c[0])).sort((a, b) => a - b);
    const p80 = d[Math.min(d.length - 1, Math.floor(d.length * 0.8))];
    if (p80 > MAX_AREA_SPREAD_KM) continue;
    areas.push({
      searchName: phrase, name: titleCase(phrase), hotelCount: idx.size,
      lat: +lat.toFixed(6), lng: +lng.toFixed(6), radiusKm: Math.min(8, Math.max(1, +(p80 + 0.5).toFixed(1))),
    });
  }
  return areas.sort((a, b) => b.hotelCount - a.hotelCount).slice(0, MAX_AREAS_PER_CITY);
}

/** Replace a city's rows in tbohotelareas from its stored hotels. Returns the count. */
export async function rebuildAreasForCity(cityCode: string, now = new Date()): Promise<number> {
  const hotels: HotelForAreas[] = await (TBOHotelDetail as any)
    .find({ cityCode }, { hotelCode: 1, address: 1, cityName: 1, countryName: 1, countryCode: 1, location: 1, _id: 0 })
    .lean();
  const area = (TBOHotelArea as any).collection;
  if (!hotels.length) {
    await area.deleteMany({ cityCode });
    return 0;
  }
  const first: any = hotels.find((h: any) => h.cityName) ?? hotels[0];
  const cityName = String(first.cityName || "");
  const countryCode = String(first.countryCode || "").toUpperCase();
  const areas = deriveAreas(hotels, cityName, String(first.countryName || ""));
  if (areas.length) {
    await area.bulkWrite(
      areas.map((a) => ({
        updateOne: {
          filter: { key: `${cityCode}|${a.searchName}` },
          update: {
            $set: {
              name: a.name, searchName: a.searchName, words: a.searchName.split(" "), cityCode, cityName, countryCode,
              hotelCount: a.hotelCount, location: { type: "Point", coordinates: [a.lng, a.lat] }, radiusKm: a.radiusKm, builtAt: now,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }
  // Areas the new addresses no longer support.
  await area.deleteMany({ cityCode, builtAt: { $lt: now } });
  return areas.length;
}

// ── Typeahead ───────────────────────────────────────────────────────────────

export type AreaSuggestion = {
  name: string;
  cityCode: string;
  cityName: string;
  countryCode: string;
  lat: number;
  lng: number;
  radiusKm: number;
  hotelCount: number | null;
  source: "local" | "google";
};

/** Local areas whose name contains the typed words (word prefixes). */
export async function localAreas(q: string, priorityCode = "IN", limit = 5): Promise<AreaSuggestion[]> {
  const nq = normalizeSearch(q);
  if (nq.length < AREA_MIN_CHARS) return [];
  const qWords = nq.split(" ");
  const first = qWords[0];
  const rows: any[] = await (TBOHotelArea as any)
    .find({ words: { $gte: first, $lt: `${first}￿` } })
    .limit(300)
    .lean();
  const hit = rows.filter((r) => {
    const words: string[] = r.words ?? [];
    // every typed word is a prefix of some word of the area, in order
    let j = 0;
    for (const w of words) if (j < qWords.length && w.startsWith(qWords[j])) j++;
    return j === qWords.length;
  });
  hit.sort(
    (a, b) =>
      Number(b.searchName.startsWith(nq)) - Number(a.searchName.startsWith(nq)) ||
      Number(b.countryCode === priorityCode) - Number(a.countryCode === priorityCode) ||
      b.hotelCount - a.hotelCount,
  );
  return hit.slice(0, limit).map((r) => ({
    name: r.name, cityCode: r.cityCode, cityName: r.cityName, countryCode: r.countryCode,
    lat: r.location.coordinates[1], lng: r.location.coordinates[0], radiusKm: r.radiusKm,
    hotelCount: r.hotelCount, source: "local" as const,
  }));
}

// Google Places (New) Text Search — the fallback for a landmark / area our
// addresses never name. Server-side cache per normalised text (24 h, misses
// included); 2.5 s limit; any Google problem = no suggestions.
const PLACES_URL = "https://places.googleapis.com/v1/places:searchText";
const PLACES_TIMEOUT_MS = 2500;
const PLACES_TTL_MS = 24 * 60 * 60 * 1000;
const PLACES_CACHE_MAX = 2000;
const placesCache = new Map<string, { rows: AreaSuggestion[]; ts: number }>();
export const placesStats = { calls: 0, cacheHits: 0 };
export function clearPlacesCache(): void {
  placesCache.clear();
  placesStats.calls = 0;
  placesStats.cacheHits = 0;
}

export async function googlePlaces(q: string, priorityCode = "IN"): Promise<AreaSuggestion[]> {
  const nq = normalizeSearch(q);
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (nq.length < AREA_MIN_CHARS || !key) return [];
  const hit = placesCache.get(nq);
  if (hit && Date.now() - hit.ts < PLACES_TTL_MS) {
    placesStats.cacheHits++;
    return hit.rows;
  }
  placesStats.calls++;
  let rows: AreaSuggestion[] = [];
  let ok = false;
  try {
    const res = await fetch(PLACES_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location,places.addressComponents",
      },
      body: JSON.stringify({ textQuery: q.trim().slice(0, 80), regionCode: priorityCode, languageCode: "en", maxResultCount: 5 }),
      signal: AbortSignal.timeout(PLACES_TIMEOUT_MS),
    });
    if (!res.ok) {
      logger.warn(`[HotelAreaSearch] Google Places answered HTTP ${res.status}`);
    } else {
      const data: any = await res.json();
      ok = true;
      rows = (Array.isArray(data?.places) ? data.places : [])
        .filter((p: any) => Number.isFinite(p?.location?.latitude) && Number.isFinite(p?.location?.longitude))
        .map((p: any) => {
          const comp = (type: string) =>
            (p.addressComponents || []).find((c: any) => Array.isArray(c?.types) && c.types.includes(type));
          return {
            name: String(p?.displayName?.text || "").slice(0, 120),
            cityCode: "",
            cityName: String(comp("locality")?.longText || comp("administrative_area_level_2")?.longText || ""),
            countryCode: String(comp("country")?.shortText || "").toUpperCase(),
            lat: p.location.latitude,
            lng: p.location.longitude,
            radiusKm: RADIUS_KM.default,
            hotelCount: null,
            source: "google" as const,
          };
        })
        .filter((r: AreaSuggestion) => r.name);
    }
  } catch (err: any) {
    logger.warn("[HotelAreaSearch] Google Places failed", { error: err?.name === "TimeoutError" ? "timeout" : "request failed" });
  }
  if (ok) {
    if (placesCache.size >= PLACES_CACHE_MAX) placesCache.delete(placesCache.keys().next().value as string);
    placesCache.set(nq, { rows, ts: Date.now() });
  }
  return rows;
}

/**
 * Area options for a typeahead, to ADD after its city / hotel results.
 * Switch off, too short, or nothing → []. Google only when local areas found
 * nothing AND the typeahead found no city or hotel; never for a demo session. Never
 * throws.
 */
export async function areaSuggestions(
  q: string,
  opts: { priorityCode?: string; hasLocalResult: boolean; demo: boolean },
): Promise<AreaSuggestion[]> {
  if (!hotelAreaSearchEnabled() || normalizeSearch(q).length < AREA_MIN_CHARS) return [];
  try {
    const local = await localAreas(q, opts.priorityCode || "IN");
    if (local.length || opts.hasLocalResult || opts.demo) return local;
    return await googlePlaces(q, opts.priorityCode || "IN");
  } catch (err: any) {
    logger.warn("[HotelAreaSearch] area suggestions failed", { error: err?.message });
    return [];
  }
}

// ── Hotels near a point ─────────────────────────────────────────────────────

export type NearHotel = {
  hotelCode: string;
  hotelName: string;
  rating: string;
  address: string;
  cityCode: string;
  cityName: string;
  countryCode: string;
  countryName: string;
  lat: number;
  lng: number;
  distanceKm: number;
};

/** Stored hotels within radiusKm of the point, nearest first, at most `limit`. */
export async function hotelsNearPoint(p: AreaPoint, limit: number): Promise<NearHotel[]> {
  const rows: any[] = await (TBOHotelDetail as any)
    .find(
      {
        location: {
          $nearSphere: { $geometry: { type: "Point", coordinates: [p.lng, p.lat] }, $maxDistance: p.radiusKm * 1000 },
        },
      },
      { hotelCode: 1, hotelName: 1, rating: 1, address: 1, cityCode: 1, cityName: 1, countryCode: 1, countryName: 1, location: 1, _id: 0 },
    )
    .limit(limit)
    .lean();
  return rows
    .filter((r) => Array.isArray(r?.location?.coordinates))
    .map((r) => {
      const [lng, lat] = r.location.coordinates;
      return {
        hotelCode: String(r.hotelCode), hotelName: String(r.hotelName || ""), rating: String(r.rating || ""),
        address: String(r.address || ""), cityCode: String(r.cityCode || ""), cityName: String(r.cityName || ""),
        countryCode: String(r.countryCode || "").toUpperCase(), countryName: String(r.countryName || ""),
        lat, lng, distanceKm: +distanceKm(p.lat, p.lng, lat, lng).toFixed(1),
      };
    });
}

/** The country most of the hotels are in (TBO prices per country). */
export function mainCountry(hotels: NearHotel[], fallback = "IN"): string {
  const n = new Map<string, number>();
  for (const h of hotels) if (h.countryCode) n.set(h.countryCode, (n.get(h.countryCode) ?? 0) + 1);
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
}

/** A demo session (approvals.search.ts isDemoSession): never sent to Google. */
export function isDemoUser(user: any): boolean {
  return user?.isDemoUser === true || user?._demoImpersonation === true;
}

/** Most hotels an area search prices (TBO is asked 100 codes a call). */
export const AREA_SEARCH_MAX_HOTELS = 300;

/** The search service's per-hotel metadata, from a stored row. */
export function nearHotelMeta(h: NearHotel) {
  return {
    HotelCode: h.hotelCode, HotelName: h.hotelName, HotelRating: h.rating, Address: h.address,
    Latitude: String(h.lat), Longitude: String(h.lng), CityName: h.cityName, CountryName: h.countryName,
    CountryCode: h.countryCode,
  };
}
