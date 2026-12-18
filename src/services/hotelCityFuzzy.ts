// apps/backend/src/services/hotelCityFuzzy.ts
//
// "Did you mean" for the SBT hotel city typeahead (GET /api/sbt/hotels/cities):
// when the catalogue (services/hotelCatalogSearch.ts) finds nothing, a typo
// such as "delhiu" or "banglore" is matched here against every city in the
// local TBO catalogue (tbocities), by edit distance, and against the old /
// new names of renamed Indian cities ("bengaluru" ↔ "bangalore").
//
// Database only: never calls TBO. The city list is read once and kept in
// memory (≈54,000 cities), refreshed every few hours.
import { TBOCity, TBOCountry, normalizeSearch } from "../jobs/static-data-refresh.js";
import { HOTEL_INDEX_CITIES } from "../shared/cities.js";

/** Renamed cities: either name finds the city the catalogue holds. */
export const CITY_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ["bengaluru", "bangalore"],
  ["mumbai", "bombay"],
  ["chennai", "madras"],
  ["kolkata", "calcutta"],
  ["gurugram", "gurgaon"],
  ["pune", "poona"],
  ["kochi", "cochin"],
  ["thiruvananthapuram", "trivandrum"],
  ["mysuru", "mysore"],
  ["vadodara", "baroda"],
  ["varanasi", "benares"],
  ["puducherry", "pondicherry"],
  ["prayagraj", "allahabad"],
  ["mangaluru", "mangalore"],
  ["kozhikode", "calicut"],
  ["belagavi", "belgaum"],
  ["hubballi", "hubli"],
  ["visakhapatnam", "vizag"],
  ["udhagamandalam", "ooty"],
];

export type FuzzyCity = { code: string; name: string; countryCode: string; countryName: string };

type Entry = { code: string; name: string; countryCode: string; names: string[]; known: boolean };

const INDEX_TTL_MS = 6 * 60 * 60 * 1000;
let index: Entry[] | null = null;
let indexAt = 0;
let loading: Promise<Entry[]> | null = null;

/** For tests: drop the in-memory city list. */
export function resetFuzzyCityIndex(): void {
  index = null;
  indexAt = 0;
  loading = null;
}

async function loadIndex(): Promise<Entry[]> {
  const docs: any[] = await (TBOCity as any)
    .find({}, { code: 1, name: 1, searchName: 1, countryCode: 1, _id: 0 })
    .lean();
  const aliasesOf = new Map<string, string[]>();
  for (const [a, b] of CITY_ALIASES) {
    aliasesOf.set(a, [...(aliasesOf.get(a) ?? []), b]);
    aliasesOf.set(b, [...(aliasesOf.get(b) ?? []), a]);
  }
  const known = new Set(HOTEL_INDEX_CITIES.map((c) => String(c.cityId)));
  const out: Entry[] = [];
  for (const d of docs) {
    const sn = typeof d?.searchName === "string" && d.searchName ? d.searchName : normalizeSearch(String(d?.name ?? ""));
    if (!sn || !d?.code) continue;
    out.push({
      code: String(d.code),
      name: String(d.name ?? ""),
      countryCode: String(d.countryCode ?? ""),
      names: [sn, ...(aliasesOf.get(sn) ?? [])],
      known: known.has(String(d.code)),
    });
  }
  return out;
}

async function getIndex(): Promise<Entry[]> {
  if (index && Date.now() - indexAt < INDEX_TTL_MS) return index;
  if (!loading) {
    loading = loadIndex()
      .then((rows) => {
        index = rows;
        indexAt = Date.now();
        return rows;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

/** Typos allowed for a query of this length: none under 4 letters. */
export function maxTypos(len: number): number {
  if (len < 4) return 0;
  if (len <= 5) return 1;
  if (len <= 9) return 2;
  return 3;
}

/** Edit distance with adjacent swaps (optimal string alignment), giving up
 *  as soon as it must exceed `max` (returns max + 1). */
export function typoDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = b.length;
  let prev2: number[] = [];
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[n] <= max ? prev[n] : max + 1;
}

/**
 * Catalogue cities whose name (or old / new name) is within a few typos of
 * `q`. Closest first; ties go to the cities we index hotels for, then to the
 * priority country (a ranking hint, never a filter), then shorter names.
 */
export async function fuzzyCities(q: string, priorityCode: string, cap = 5): Promise<FuzzyCity[]> {
  const nq = normalizeSearch(q);
  const max = maxTypos(nq.length);
  if (!max) return [];
  const rows = await getIndex();
  const hits: { e: Entry; d: number }[] = [];
  for (const e of rows) {
    let best = max + 1;
    for (const name of e.names) {
      // Whole name, or — while the user is still typing — the start of a longer name.
      const whole = typoDistance(nq, name, max);
      const start = name.length > nq.length ? typoDistance(nq, name.slice(0, nq.length), Math.max(0, max - 1)) + 0.5 : max + 1;
      best = Math.min(best, whole, start);
      if (best === 0) break;
    }
    if (best <= max) hits.push({ e, d: best });
  }
  hits.sort((x, y) =>
    x.d - y.d ||
    Number(y.e.known) - Number(x.e.known) ||
    Number(y.e.countryCode.toUpperCase() === priorityCode) - Number(x.e.countryCode.toUpperCase() === priorityCode) ||
    x.e.name.length - y.e.name.length ||
    x.e.name.localeCompare(y.e.name));
  const top = hits.slice(0, cap).map((h) => h.e);
  if (!top.length) return [];
  const countries: any[] = await (TBOCountry as any)
    .find({ code: { $in: [...new Set(top.map((e) => e.countryCode))] } })
    .lean();
  const countryName = new Map<string, string>(countries.map((c) => [c.code, c.name]));
  return top.map((e) => ({ code: e.code, name: e.name, countryCode: e.countryCode, countryName: countryName.get(e.countryCode) ?? "" }));
}
