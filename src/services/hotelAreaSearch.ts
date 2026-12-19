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
import { TBOCity, normalizeSearch } from "../jobs/static-data-refresh.js";
import { TBOHotelArea, TBOHotelDetail, TBOHotelDetailsCity } from "../models/TBOHotelDetail.js";

/**
 * The rules areas are derived with. Bump it when areaPhrases / deriveAreas /
 * the city label change: a city whose areas were built under an older version
 * is due again (hotelDetailsSync catchUpAreas / rebuildStaleAreas).
 * 2 = short names ("HSR Layout", "MG Road"), TBO city label + aliases,
 *     no numbers, "<area> <city>" merged into "<area>".
 * 3 = words never an area alone ("Gandhi", "Airport", "Vaddo"); no area
 *     named after another big city of the country ("Mumbai" under Mahad).
 */
export const AREA_RULES_VERSION = 3;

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
  // a district of the city, not a place in it ("Mumbai Suburban")
  "suburban", "suburbs", "urban", "rural",
]);
// Words that are part of many names but never an area on their own: "Gandhi"
// (of "Gandhi Nagar", "Mahatma Gandhi Road"), "Saki" / "Naka" (of "Saki
// Naka"), "Airport" (of "Airport Road"), Goa's "Vaddo" / "Waddo" (ward). A
// longer name with them still counts.
const NEVER_ALONE = new Set(["gandhi", "naka", "saki", "compound", "airport", "vaddo", "waddo"]);
// A name with one of these is a road / gate named after a city, a real place:
// "Jaipur Road", "Inside Delhi Gate", "Ahmedabad Highway".
const ROUTE_WORDS = new Set([
  "road", "rd", "marg", "highway", "bypass", "expressway", "gate", "darwaza", "street", "st", "avenue", "ave", "lane", "rue",
]);
// Words that join a longer name: an area never ends on one ("Sheikh Mohammed Bin").
const CONNECTORS = new Set(["bin", "al", "el", "de", "la", "da", "di", "du", "le", "ki", "ka", "ke", "ul", "e", "y"]);
/** Any digit: house numbers, "5th", pincodes ("560025") — never part of an area name. */
const hasDigit = (w: string) => /\d/.test(w);
/** An area's hotels sit within this (80th percentile, km) — "Layout" spread over a city does not. */
const MAX_AREA_SPREAD_KM = 6.5;
const MAX_AREAS_PER_CITY = 300;

type HotelForAreas = { hotelCode: string; address?: string; cityName?: string; countryName?: string; countryCode?: string; location?: { coordinates?: number[] } };

/** "J P Nagar" / "M.G. Road" → "jp nagar" / "mg road": a run of single letters is one word. */
function joinInitials(words: string[]): string[] {
  const out: string[] = [];
  let run = "";
  for (const w of words) {
    if (w.length === 1 && /[a-z]/.test(w)) { run += w; continue; }
    if (run) out.push(run);
    run = "";
    out.push(w);
  }
  if (run) out.push(run);
  return out;
}

/** Where the city's own names (aliases, as word lists) occur in a phrase. */
function aliasSpans(g: string[], aliases: string[][]): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  for (const a of aliases) {
    for (let i = 0; i + a.length <= g.length; i++) {
      if (a.every((w, k) => g[i + k] === w)) spans.push([i, i + a.length]);
    }
  }
  return spans;
}

/**
 * The candidate area phrases of one address (1–3 word n-grams).
 *  - `exclude`: words never in an area (the country's name).
 *  - `aliases`: the city's own names ("bengaluru", "bangalore", "new delhi").
 *    A phrase that is only the city, or the city plus nothing meaningful
 *    ("Bangalore City", "Bangalore 560025") is not an area; the city inside a
 *    phrase ("x bangalore y") is not either. "Mumbai Central" (city first,
 *    then a real name) is; "Koramangala Bangalore" (city last) is kept here
 *    and merged into "Koramangala" by deriveAreas.
 * Short names count when joined to a kind of place: "HSR Layout", "JP Nagar",
 * "MG Road" (2+ letters); a single word needs 4.
 *  - `foreign`: other big cities of the country. A phrase naming one ("Mumbai"
 *    under Mahad, "Mumbai Maharashtra" under Navi Mumbai) is not an area of
 *    this city, unless it is a road / gate ("Jaipur Road", "Delhi Gate"). A
 *    foreign name inside the city's own name ("mumbai" of "Navi Mumbai") is
 *    the city's own.
 */
export function areaPhrases(address: string, exclude: Set<string>, aliases: string[][] = [], foreign: string[][] = []): string[] {
  const out = new Set<string>();
  for (const segment of String(address || "").split(/[,;()\-–|/]+/)) {
    // TBO glues words together ("FloorBangalore", "5th BlockJayanagar"): split camel humps.
    const words = joinInitials(normalizeSearch(segment.replace(/([a-z])([A-Z])/g, "$1 $2")).split(" ").filter(Boolean));
    for (let n = 1; n <= 3; n++) {
      for (let i = 0; i + n <= words.length; i++) {
        const g = words.slice(i, i + n);
        if (GENERIC.has(g[0]) || g.some(hasDigit)) continue;
        if (g.some((w) => exclude.has(w))) continue;
        if (CONNECTORS.has(g[g.length - 1]) || (n > 1 && CONNECTORS.has(g[0]) && g[0] !== "al" && g[0] !== "el")) continue;

        // Part of a longer city name ("navi" of "Navi Mumbai") is not an area either.
        if (aliases.some((a) => a.length > 1 && g.every((w) => a.includes(w)))) continue;
        const spans = aliasSpans(g, aliases);
        let nameWords = g; // the words that have to carry the name
        if (spans.length) {
          if (spans.length > 1) continue;
          const [s, e] = spans[0];
          if (s === 0 && e === g.length) continue; // the city itself
          if (s > 0 && e < g.length) continue; // the city in the middle
          if (s === 0) nameWords = g.slice(e); // "Mumbai Central": the rest must name a place
          else nameWords = g.slice(0, s); // "Koramangala Bangalore": judged as "Koramangala"
        }
        if (foreign.length && !g.some((w) => ROUTE_WORDS.has(w))) {
          const inOwn = ([fs, fe]: [number, number]) => spans.some(([s, e]) => s <= fs && fe <= e);
          if (aliasSpans(g, foreign).some((f) => !inOwn(f))) continue;
        }
        if (nameWords.length === 1 && NEVER_ALONE.has(nameWords[0])) continue;

        const meaningful = nameWords.filter((w) => !GENERIC.has(w) && !KIND_WORDS.has(w));
        if (!meaningful.length) continue;
        const letters = meaningful.join("").length;
        const joinedToKind = nameWords.length > 1 && nameWords.some((w) => GENERIC.has(w) || KIND_WORDS.has(w));
        const shortOk = joinedToKind && letters >= 2 && meaningful.every((w) => w.length >= 2 && !CONNECTORS.has(w));
        if (letters < 4 && !shortOk) continue;
        out.add(g.join(" "));
      }
    }
  }
  return [...out];
}

/** "Bengaluru/Bangalore,   Karnataka" → ["Bengaluru", "Bangalore"]; "New Delhi / Delhi, DELHI" → ["New Delhi", "Delhi"]. */
export function cityNameParts(name: string): string[] {
  return String(name || "")
    .split(",")[0]
    .split("/")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** The city as users see it: the first TBO name ("Bengaluru/Bangalore, Karnataka" → "Bengaluru"). */
export function cityDisplayName(name: string): string {
  return cityNameParts(name)[0] ?? "";
}

/** The city's names as word lists, for areaPhrases (≥ 3 letters, no duplicates). */
function cityAliases(names: string[]): string[][] {
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const n of names.flatMap(cityNameParts)) {
    const key = normalizeSearch(n);
    if (key.replace(/ /g, "").length < 3 || seen.has(key)) continue;
    seen.add(key);
    out.push(key.split(" "));
  }
  return out;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
/** "hsr layout" → "HSR Layout": a short word with no vowel is initials. */
const titleCase = (s: string) =>
  s.split(" ").map((w) => (w.length <= 3 && !/[aeiouy]/.test(w) ? w.toUpperCase() : w.replace(/^[a-z]/, (c) => c.toUpperCase()))).join(" ");

export type DerivedArea = { searchName: string; name: string; hotelCount: number; lat: number; lng: number; radiusKm: number };

/**
 * Areas of one city: phrases shared by enough hotels (≥ 3, or ≥ 0.2% of a
 * large city), not the city / country name. Centre = median point of those
 * hotels; radius = 80th-percentile distance (+0.5 km), 1–8 km. A shorter
 * phrase is dropped when a longer one covers ≥ 75% of its hotels ("kunj" →
 * "vasant kunj"), and a phrase whose hotels spread over more than 6.5 km
 * (80th percentile) is a word, not a place. "<area> <city>" ("Koramangala
 * Bangalore") is merged into "<area>" when that is the bigger name; when it
 * is not ("Navi Mumbai" vs "Navi") the longer name stays.
 * `cityName` may be TBO's ("Bengaluru/Bangalore, Karnataka"); `otherNames`
 * are more names the city's addresses use; `foreignNames` the other big
 * cities of its country (TBO names), whose names are not its areas.
 */
export function deriveAreas(
  hotels: HotelForAreas[], cityName: string, countryName: string, otherNames: string[] = [], foreignNames: string[] = [],
): DerivedArea[] {
  const exclude = new Set(normalizeSearch(countryName).split(" ").filter((w) => w.length > 2));
  const aliases = cityAliases([cityName, ...otherNames]);
  const own = new Set(aliases.map((a) => a.join(" ")));
  const foreign = cityAliases(foreignNames).filter((a) => !own.has(a.join(" ")));
  const byPhrase = new Map<string, Set<number>>();
  hotels.forEach((h, i) => {
    for (const p of areaPhrases(h.address || "", exclude, aliases, foreign)) {
      let set = byPhrase.get(p);
      if (!set) byPhrase.set(p, (set = new Set()));
      set.add(i);
    }
  });
  for (const [p, s] of [...byPhrase]) {
    const g = p.split(" ");
    const span = aliasSpans(g, aliases).find(([st, e]) => st > 0 && e === g.length);
    if (!span) continue;
    const rest = byPhrase.get(g.slice(0, span[0]).join(" "));
    if (rest && s.size < 0.75 * rest.size) {
      for (const i of s) rest.add(i);
      byPhrase.delete(p);
    }
  }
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

/** The most used value (case-insensitive), in its most used spelling; "" if none. */
function mostCommon(values: Array<string | undefined | null>): string {
  const groups = new Map<string, Map<string, number>>();
  for (const v of values) {
    const s = String(v ?? "").trim();
    if (!s) continue;
    const k = s.toLowerCase();
    const g = groups.get(k) ?? new Map<string, number>();
    g.set(s, (g.get(s) ?? 0) + 1);
    groups.set(k, g);
  }
  let best = "";
  let bestN = 0;
  for (const g of groups.values()) {
    const n = [...g.values()].reduce((a, b) => a + b, 0);
    if (n > bestN) {
      bestN = n;
      best = [...g.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
  }
  return best;
}

/** TBO's city-list name for a city code (details queue first, then tbocities); "" if unknown. */
async function cityListName(cityCode: string): Promise<string> {
  if (!cityCode) return "";
  const q: any = await (TBOHotelDetailsCity as any).findOne({ cityCode }, { cityName: 1, _id: 0 }).lean();
  if (q?.cityName) return String(q.cityName);
  const c: any = await (TBOCity as any).findOne({ code: cityCode }, { name: 1, _id: 0 }).lean();
  return String(c?.name || "");
}

// ── Known cities (details queue) ────────────────────────────────────────────

/** A city with this many stored hotels is "big": its name is never another city's area. */
export const BIG_CITY_MIN_HOTELS = 1000;
const CITY_CACHE_TTL_MS = 10 * 60 * 1000;
type QueueCity = { cityCode: string; cityName: string; countryCode: string; status: string; storedCount: number };
let queueCities: { at: number; rows: QueueCity[] } | null = null;
let cityIndex: { at: number; anyCity: Set<string>; doneCodes: Map<string, Set<string>> } | null = null;

/** Forget the cached city lists (tests; a cache lives 10 minutes otherwise). */
export function clearAreaCityCache(): void {
  queueCities = null;
  cityIndex = null;
}

async function loadQueueCities(): Promise<QueueCity[]> {
  if (queueCities && Date.now() - queueCities.at < CITY_CACHE_TTL_MS) return queueCities.rows;
  const rows: any[] = await (TBOHotelDetailsCity as any)
    .find({}, { cityCode: 1, cityName: 1, countryCode: 1, status: 1, storedCount: 1, _id: 0 })
    .lean();
  const mapped = rows.map((r) => ({
    cityCode: String(r.cityCode || ""), cityName: String(r.cityName || ""), countryCode: String(r.countryCode || "").toUpperCase(),
    status: String(r.status || ""), storedCount: Number(r.storedCount) || 0,
  }));
  queueCities = { at: Date.now(), rows: mapped };
  return mapped;
}

/** TBO names of the country's big cities (downloaded, 1,000+ hotels), this one left out. */
async function bigCityNames(countryCode: string, exceptCode: string): Promise<string[]> {
  const cc = String(countryCode || "").toUpperCase();
  if (!cc) return [];
  return (await loadQueueCities())
    .filter((c) => c.countryCode === cc && c.cityCode !== exceptCode && c.status === "done" && c.storedCount >= BIG_CITY_MIN_HOTELS)
    .map((c) => c.cityName);
}

/**
 * The query's city: every name of every queued city ("goa", "bangalore",
 * "navi mumbai"), and which downloaded cities each name is.
 */
async function queryCityIndex() {
  if (cityIndex && Date.now() - cityIndex.at < CITY_CACHE_TTL_MS) return cityIndex;
  const anyCity = new Set<string>();
  const doneCodes = new Map<string, Set<string>>();
  for (const c of await loadQueueCities()) {
    for (const part of cityNameParts(c.cityName)) {
      const n = normalizeSearch(part);
      if (n.replace(/ /g, "").length < 3) continue;
      anyCity.add(n);
      if (c.status !== "done") continue;
      const s = doneCodes.get(n) ?? new Set<string>();
      s.add(c.cityCode);
      doneCodes.set(n, s);
    }
  }
  cityIndex = { at: Date.now(), anyCity, doneCodes };
  return cityIndex;
}

/**
 * "baga goa" → { rest: "baga", codes: Goa's }; "mumbai central" → { rest:
 * "central", codes: Mumbai's }. A city name at the end (checked first) or the
 * start, up to 3 words. null when the whole text is a city name ("mumbai",
 * "navi mumbai", "east london") or nothing would be left.
 */
export async function splitQueryCity(nq: string): Promise<{ rest: string; codes: string[] } | null> {
  const words = nq.split(" ").filter(Boolean);
  if (words.length < 2) return null;
  const idx = await queryCityIndex();
  if (idx.anyCity.has(words.join(" "))) return null;
  for (let k = Math.min(3, words.length - 1); k >= 1; k--) {
    for (const atEnd of [true, false]) {
      const city = (atEnd ? words.slice(-k) : words.slice(0, k)).join(" ");
      const rest = (atEnd ? words.slice(0, -k) : words.slice(k)).join(" ");
      const codes = idx.doneCodes.get(city);
      if (codes && rest.replace(/ /g, "").length >= AREA_MIN_CHARS) return { rest, codes: [...codes] };
    }
  }
  return null;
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
  // The city as TBO's city list names it (the details queue keeps that name;
  // tbocities is the source), never one hotel's own city field: TBO files
  // Mumbai hotels under "Alibag" or "Navi Mumbai", Hyderabad ones under
  // "Shamirpet". Without a list name: the name most of its hotels use.
  const tboName = await cityListName(cityCode);
  const usual = mostCommon(hotels.map((h) => h.cityName));
  const cityName = cityDisplayName(tboName) || cityDisplayName(usual);
  const countryCode = mostCommon(hotels.map((h) => String(h.countryCode || "").toUpperCase()));
  const areas = deriveAreas(
    hotels, tboName || usual, mostCommon(hotels.map((h) => h.countryName)), [usual], await bigCityNames(countryCode, cityCode),
  );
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

/** A typo is tried only from this many letters ("koramangla", "hsr layot"). */
export const AREA_FUZZY_MIN_CHARS = 5;

/** Edit distance with a swap of neighbours counting as one edit (optimal string alignment). */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}

/** A typed word against an area word: a prefix, or (fuzzy, 5+ letters) one edit from the word or from its start. */
function wordMatches(typed: string, word: string, fuzzy: boolean): boolean {
  if (word.startsWith(typed)) return true;
  if (!fuzzy || typed.length < AREA_FUZZY_MIN_CHARS) return false;
  for (const len of [typed.length - 1, typed.length, typed.length + 1, word.length]) {
    if (len > 0 && len <= word.length && editDistance(typed, word.slice(0, len)) <= 1) return true;
  }
  return false;
}

/**
 * Local areas whose name contains the typed words (word prefixes). When that
 * finds nothing and the text has 5+ letters, one typo per long word is
 * forgiven ("koramangla" → Koramangala); the first three letters must be right.
 */
export async function localAreas(q: string, priorityCode = "IN", limit = 5): Promise<AreaSuggestion[]> {
  const nq = normalizeSearch(q);
  if (nq.length < AREA_MIN_CHARS) return [];
  const matching = (rows: any[], qWords: string[], fuzzy: boolean) =>
    rows.filter((r) => {
      const words: string[] = r.words ?? [];
      // every typed word matches some word of the area, in order
      let j = 0;
      for (const w of words) if (j < qWords.length && wordMatches(qWords[j], w, fuzzy)) j++;
      return j === qWords.length;
    });
  const rowsFrom = (prefix: string, codes?: string[]): Promise<any[]> =>
    // $elemMatch: ONE word must be inside the range. Without it Mongo lets two
    // different words meet the two bounds, which nearly every area does, and
    // the 300-row limit then returns arbitrary areas (prod 2026-12-19).
    (TBOHotelArea as any)
      .find({ words: { $elemMatch: { $gte: prefix, $lt: `${prefix}￿` } }, ...(codes ? { cityCode: { $in: codes } } : {}) })
      .limit(300)
      .lean();
  const exact = async (text: string, codes?: string[]) => {
    const w = text.split(" ");
    return matching(await rowsFrom(w[0], codes), w, false);
  };
  const fuzzy = async (text: string, codes?: string[]) => {
    if (text.replace(/ /g, "").length < AREA_FUZZY_MIN_CHARS) return [];
    const w = text.split(" ");
    const stem = w[0].length >= AREA_FUZZY_MIN_CHARS ? w[0].slice(0, 3) : w[0];
    return matching(await rowsFrom(stem, codes), w, true);
  };

  // "<area> <city>" / "<city> <area>" ("baga goa", "mumbai central"): the
  // area part, inside that city only. A city name alone is not split.
  const split = await splitQueryCity(nq);
  let inCity: any[] = [];
  if (split) {
    inCity = await exact(split.rest, split.codes);
    if (!inCity.length) inCity = await fuzzy(split.rest, split.codes);
  }
  let hit = await exact(nq);
  if (!hit.length && !inCity.length) hit = await fuzzy(nq);
  const seen = new Set(hit.map((r) => `${r.cityCode}|${r.searchName}`));
  for (const r of inCity) if (!seen.has(`${r.cityCode}|${r.searchName}`)) hit.push(r);
  const rest = split?.rest ?? nq;
  hit.sort(
    (a, b) =>
      Number(b.searchName.startsWith(nq)) - Number(a.searchName.startsWith(nq)) ||
      Number(b.searchName.startsWith(rest)) - Number(a.searchName.startsWith(rest)) ||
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

/**
 * A Google place labelled with the city of the stored hotels around it (TBO's
 * city-list name, as local areas are), so "Kodathi" reads "Bengaluru", not
 * Google's "Kodathi JHC". No stored hotel near it: Google's district /
 * locality stays. Never throws.
 */
async function labelWithNearbyCity(row: AreaSuggestion): Promise<AreaSuggestion> {
  try {
    const near = await hotelsNearPoint({ name: row.name, lat: row.lat, lng: row.lng, radiusKm: row.radiusKm }, 50);
    const cityCode = mostCommon(near.map((h) => h.cityCode));
    if (!cityCode) return row;
    const cityName =
      cityDisplayName(await cityListName(cityCode)) ||
      cityDisplayName(mostCommon(near.filter((h) => h.cityCode === cityCode).map((h) => h.cityName)));
    return cityName ? { ...row, cityCode, cityName } : row;
  } catch {
    return row;
  }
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
            // Replaced below by the city of our nearest stored hotels when there are any.
            cityName: String(comp("administrative_area_level_2")?.longText || comp("locality")?.longText || ""),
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
  if (ok) rows = await Promise.all(rows.map(labelWithNearbyCity));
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
    // The hotel's own city: a booking from an area search saves it.
    CityCode: h.cityCode,
  };
}
