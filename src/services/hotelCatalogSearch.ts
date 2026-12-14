// apps/backend/src/services/hotelCatalogSearch.ts
//
// Hotel city + hotel name typeahead over the LOCAL TBO static catalogue
// (tbocities / tbohotelmasters / tbohoteldetails / tbocountries, refreshed off-peak by
// jobs/static-data-refresh.ts). Shared by the SBT hotel search
// (GET /api/sbt/hotels/cities) and the approval request form
// (GET /api/approvals/search/hotel-cities).
//
// Database only: this module never calls TBO.
//
// Hybrid match: prefix-range query on the searchName_1 index (catches "del" →
// "delhi") + a $text query on the searchName text index (catches mid-string
// words like "marina" in "dubai marina"). Results are merged, deduped, and
// ranked deterministically: exact → prefix → contains, then a soft-priority
// boost for the requested country, then shorter/alphabetical. countryCode is
// NEVER used to filter — only to break ranking ties.

import { TBOCity, TBOHotelMaster, TBOHotelDetail, TBOCountry, normalizeSearch } from "../jobs/static-data-refresh.js";

const MAX_PREFIX_CHAR = "￿"; // searchName is normalized to [a-z0-9 ], so this caps any prefix range
const matchTier = (name: string, query: string) =>
  name === query ? 0 : name.startsWith(query) ? 1 : 2;
const containsQuery = (name: string, query: string) =>
  query.split(" ").every((term) => name.includes(term));

export type CatalogCity = {
  code: string;
  name: string;
  countryCode: string;
  countryName: string;
};

export type CatalogHotel = {
  hotelCode: string;
  hotelName: string;
  cityCode: string;
  cityName: string;
  /** As stored on the hotel; "" when the catalogue row has none. */
  countryCode: string;
  /** The hotel's city's country — the fallback when countryCode is "". */
  cityCountryCode: string;
  cityCountryName: string;
  countryName: string;
  rating: string;
  locality: string;
};

export function rankByMatch<T extends { searchName?: string; countryCode?: string }>(
  docs: T[],
  nq: string,
  priorityCode: string,
  keyOf: (d: T) => string,
): T[] {
  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const d of docs) {
    const k = keyOf(d);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    deduped.push(d);
  }
  return deduped.sort((a, b) => {
    const sa = a.searchName ?? "";
    const sb = b.searchName ?? "";
    const ta = matchTier(sa, nq);
    const tb = matchTier(sb, nq);
    if (ta !== tb) return ta - tb; // exact, then prefix, then contains
    const pa = (a.countryCode ?? "").toUpperCase() === priorityCode ? 0 : 1;
    const pb = (b.countryCode ?? "").toUpperCase() === priorityCode ? 0 : 1;
    if (pa !== pb) return pa - pb; // soft-priority boost within the same tier
    if (sa.length !== sb.length) return sa.length - sb.length; // shorter name first
    return sa.localeCompare(sb);
  });
}

export async function searchHotelCatalog(
  q: string,
  opts: { priorityCode: string; cityCap: number; hotelCap: number },
): Promise<{ cities: CatalogCity[]; hotels: CatalogHotel[] }> {
  const nq = normalizeSearch(q);
  if (!nq) return { cities: [], hotels: [] };

  const POOL = 60; // over-fetch per source, then rank and cap
  const upper = nq + MAX_PREFIX_CHAR;

  // Cities — prefix-range (indexed) + text (indexed), in parallel.
  const [cityPrefix, cityText] = await Promise.all([
    (TBOCity as any).find({ searchName: { $gte: nq, $lt: upper } }).limit(POOL).lean(),
    (TBOCity as any)
      .find({ $text: { $search: nq } })
      .limit(POOL)
      .lean()
      .catch(() => [] as any[]),
  ]);
  const rankedCities = rankByMatch(
    [...cityPrefix, ...cityText],
    nq,
    opts.priorityCode,
    (d: any) => d.code,
  ).slice(0, opts.cityCap);

  // Hotels and localities — same hybrid, separate cap so a hotel-name query still surfaces.
  // hotelCap 0 (a cities-only caller — the CSTEP city fields) skips them.
  const [hotelPrefix, hotelText, localityPrefix, localityText] =
    opts.hotelCap > 0
      ? await Promise.all([
          (TBOHotelMaster as any).find({ searchName: { $gte: nq, $lt: upper } }).limit(POOL).lean(),
          (TBOHotelMaster as any)
            .find({ $text: { $search: nq } })
            .limit(POOL)
            .lean()
            .catch(() => [] as any[]),
          (TBOHotelDetail as any)
            .find({ localitySearchName: { $gte: nq, $lt: upper } })
            .limit(POOL)
            .lean(),
          (TBOHotelDetail as any)
            .find({ $text: { $search: nq } })
            .limit(POOL)
            .lean()
            .catch(() => [] as any[]),
        ])
      : [[], [], [], []];
  const hotelMatchesByCode = new Map<string, any>();
  for (const hotel of [...hotelPrefix, ...hotelText]) {
    if (hotel?.hotelCode && !hotelMatchesByCode.has(String(hotel.hotelCode))) {
      hotelMatchesByCode.set(String(hotel.hotelCode), hotel);
    }
  }

  const localityMatches = [...localityPrefix, ...localityText].filter(
    (detail: any) =>
      detail?.hotelCode && containsQuery(String(detail.localitySearchName || ""), nq),
  );
  const localityNameByCode = new Map<string, string>();
  for (const detail of localityMatches) {
    const hotelCode = String(detail.hotelCode);
    const localityName = String(detail.localitySearchName || "");
    const currentLocality = localityNameByCode.get(hotelCode);
    if (!currentLocality || matchTier(localityName, nq) < matchTier(currentLocality, nq)) {
      localityNameByCode.set(hotelCode, localityName);
    }
  }
  if (localityNameByCode.size) {
    const localityHotels: any[] = await (TBOHotelMaster as any)
      .find({ hotelCode: { $in: [...localityNameByCode.keys()] } })
      .lean();
    for (const hotel of localityHotels) {
      const hotelCode = String(hotel.hotelCode);
      const localityName = localityNameByCode.get(hotelCode);
      const current = hotelMatchesByCode.get(hotelCode);
      if (localityName && (!current ||
        matchTier(localityName, nq) < matchTier(current.searchName || "", nq))) {
        hotelMatchesByCode.set(hotelCode, { ...hotel, searchName: localityName });
      } else if (!current) {
        hotelMatchesByCode.set(hotelCode, hotel);
      }
    }
  }

  const matchingHotelCodes = [...hotelMatchesByCode.keys()];
  const matchingHotelDetails: any[] = matchingHotelCodes.length
    ? await (TBOHotelDetail as any)
      .find({ hotelCode: { $in: matchingHotelCodes } })
      .select("hotelCode locality")
      .lean()
    : [];
  const detailsByHotelCode = new Set(matchingHotelDetails.map((detail) => String(detail.hotelCode)));
  const rankedHotels = rankByMatch(
    [...hotelMatchesByCode.entries()]
      .filter(([hotelCode]) => detailsByHotelCode.has(hotelCode))
      .map(([, hotel]) => hotel),
    nq,
    opts.priorityCode,
    (d: any) => d.hotelCode,
  ).slice(0, opts.hotelCap);

  if (!rankedCities.length && !rankedHotels.length) return { cities: [], hotels: [] };

  // Resolve display labels: CountryName for both, CityName for hotels (the hotel
  // master stores cityCode but not cityName).
  const countryCodes = new Set<string>();
  for (const c of rankedCities) countryCodes.add(c.countryCode);
  for (const h of rankedHotels) countryCodes.add(h.countryCode);
  const hotelCityCodes = [...new Set(rankedHotels.map((h: any) => h.cityCode).filter(Boolean))];

  const hotelCities: any[] = hotelCityCodes.length
    ? await (TBOCity as any).find({ code: { $in: hotelCityCodes } }).lean()
    : [];
  const detailCodes = new Set(rankedHotels.map((hotel: any) => String(hotel.hotelCode)));
  const hotelDetails = matchingHotelDetails.filter((detail) =>
    detailCodes.has(String(detail.hotelCode)),
  );
  for (const c of hotelCities) countryCodes.add(c.countryCode);
  const countries: any[] = await (TBOCountry as any).find({ code: { $in: [...countryCodes] } }).lean();

  const countryNameByCode = new Map<string, string>(countries.map((c) => [c.code, c.name]));
  const cityByCode = new Map<string, any>(hotelCities.map((c) => [c.code, c]));
  const localityByHotelCode = new Map<string, string>(hotelDetails.map((d) => [d.hotelCode, d.locality || ""]));

  return {
    cities: rankedCities.map((c: any) => ({
      code: c.code,
      name: c.name,
      countryCode: c.countryCode,
      countryName: countryNameByCode.get(c.countryCode) ?? "",
    })),
    hotels: rankedHotels.map((h: any) => {
      const city = cityByCode.get(h.cityCode);
      return {
        hotelCode: h.hotelCode,
        hotelName: h.hotelName,
        cityCode: h.cityCode,
        cityName: city?.name ?? "",
        countryCode: h.countryCode ?? "",
        cityCountryCode: city?.countryCode ?? "",
        cityCountryName: countryNameByCode.get(city?.countryCode) ?? "",
        countryName: countryNameByCode.get(h.countryCode) ?? "",
        rating: h.rating ?? "",
        locality: localityByHotelCode.get(h.hotelCode) ?? "",
      };
    }),
  };
}
