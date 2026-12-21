// apps/backend/src/services/cstepHotelSearch.ts
//
// CSTEP travel-options loop — the Desk's hotel search for one stay (see
// cstepHotelOptions.ts). Its own module because it loads the TBO hotel search
// and the hotel catalogue (and with them SBT modules): routes/cstep.ts imports
// it lazily, only when a search runs — the same reason cstepFlightSearch.ts
// is separate.
//
// The same TBO search the SBT and approval hotel searches use
// (services/tbo.hotel.search.service.ts searchHotels): the city's catalogue
// hotels ranked by stars, the top ones priced by TBO, every room priced with
// the workspace's SBT hotel margin (_displayTotalFare — domestic or
// international per hotel, RSP-floor aware). That selling total is what is
// signed, sent, acknowledged and pre-filled.
import { searchHotels } from "./tbo.hotel.search.service.js";
import { TBOCity, TBOHotelMaster, normalizeSearch } from "../jobs/static-data-refresh.js";
import { resolveMargin } from "./sbtMargin.js";
import { applyMarginWithFloor, hotelMarginBase } from "../utils/margin.js";
import logger from "../utils/logger.js";
import { photoTokenFor } from "./cstepHotelPhotos.js";
import {
  compactTiers,
  hotelOptionFromRoom,
  signHotelOption,
  starsOf,
  type SignedHotelOption,
} from "./cstepHotelOptions.js";

type AnyObj = Record<string, any>;

const SEARCH_TIMEOUT_MS = () => Number(process.env.CSTEP_HOTEL_SEARCH_TIMEOUT_MS) || 30_000;
/** Catalogue hotels priced per search (by stars) — the approvals search prices 100. */
const PRICED_HOTELS = 60;
/** Hotels the Desk gets to pick from, and rates shown per hotel. */
const HOTELS_CAP = 30;
const RATES_PER_HOTEL = 8;

export interface CstepHotelSearchInput {
  city: string;
  checkIn: string;
  checkOut: string;
}

export interface CstepHotelResult {
  hotelName: string;
  hotelKey?: string;
  area?: string;
  city: string;
  starRating?: number;
  /** Opaque photo token (services/cstepHotelPhotos.ts) — never the supplier's code or URLs. */
  photo?: string;
  /** Cheapest first. */
  rates: SignedHotelOption[];
}

export interface CstepHotelSearchResult {
  hotels: CstepHotelResult[];
  /** The city searched, as the catalogue names it. */
  city?: string;
  status: "OK" | "NO_CITY" | "ERROR" | "TIMEOUT";
  message?: string;
}

class Timeout extends Error {}
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new Timeout()), ms);
    }),
  ]);
}

/** Typed city → catalogue city: India first (exact, then prefix), then any country. */
async function findCity(cityText: string): Promise<{ code: string; name: string; countryCode: string } | null> {
  const q = normalizeSearch(cityText);
  if (!q) return null;
  for (const scope of [{ countryCode: "IN" }, {}]) {
    const exact: any = await (TBOCity as any).findOne({ ...scope, searchName: q }).select("code name countryCode").lean();
    if (exact) return { code: String(exact.code), name: String(exact.name), countryCode: String(exact.countryCode) };
    const prefixed: any[] = await (TBOCity as any)
      .find({ ...scope, searchName: { $gte: q, $lt: `${q}￿` } })
      .select("code name searchName countryCode")
      .limit(20)
      .lean();
    if (prefixed.length) {
      prefixed.sort((a, b) => String(a.searchName).length - String(b.searchName).length);
      return { code: String(prefixed[0].code), name: String(prefixed[0].name), countryCode: String(prefixed[0].countryCode) };
    }
  }
  return null;
}

/** Hotels (TBO-shaped, margined rooms) → the Desk's results, signed per case. */
export function shapeHotelResults(hotels: AnyObj[], caseId: string, stay: CstepHotelSearchInput): CstepHotelResult[] {
  const out: CstepHotelResult[] = [];
  for (const hotel of hotels) {
    const code = String(hotel?.HotelCode ?? "");
    const rooms: AnyObj[] = Array.isArray(hotel?.Rooms) ? hotel.Rooms : [];
    const rates: SignedHotelOption[] = [];
    for (const room of rooms) {
      const selling = Number(room?._displayTotalFare);
      const o = hotelOptionFromRoom(hotel, room, stay, Number.isFinite(selling) && selling > 0 ? selling : undefined);
      if (!o) continue;
      // Sealed with the rate: what its cancellation policy is read from, on demand.
      const net = Number(room?.TotalFare ?? room?.NetAmount);
      rates.push(
        signHotelOption(o, caseId, {
          supplier: "TBO",
          bookingCode: room?.BookingCode ? String(room.BookingCode) : undefined,
          hotelCode: code || undefined,
          tiers: compactTiers(room?.CancelPolicies),
          net: Number.isFinite(net) && net > 0 ? net : undefined,
          checkIn: stay.checkIn,
          checkOut: stay.checkOut,
        }),
      );
    }
    if (!rates.length) continue;
    rates.sort((a, b) => (a.fare ?? Infinity) - (b.fare ?? Infinity));
    const first = rates[0];
    out.push({
      hotelName: first.hotelName,
      ...(first.hotelKey ? { hotelKey: first.hotelKey } : {}),
      ...(first.area ? { area: first.area } : {}),
      city: first.city,
      ...(first.starRating ? { starRating: first.starRating } : {}),
      ...(code && photoTokenFor(code) ? { photo: photoTokenFor(code) } : {}),
      rates: rates.slice(0, RATES_PER_HOTEL),
    });
  }
  // Cheapest stay first; stars break a tie.
  out.sort((a, b) => (a.rates[0].fare ?? Infinity) - (b.rates[0].fare ?? Infinity) || (b.starRating ?? 0) - (a.starRating ?? 0));
  return out.slice(0, HOTELS_CAP);
}

/**
 * One stay's search. Never throws for a supplier failure — the answer says
 * ERROR / TIMEOUT with a reason that names no supplier.
 */
export async function searchCstepHotels(req: AnyObj, caseId: string, input: CstepHotelSearchInput): Promise<CstepHotelSearchResult> {
  const workspaceId = req.workspaceObjectId;

  // Same switch as the SBT route: TBO_ENV=mock answers from a bundled mock.
  if (process.env.TBO_ENV === "mock") {
    const pct = (await resolveMargin(workspaceId, "hotel", false)).pct;
    const hotels = mockHotels(input).map((h) => ({
      ...h,
      Rooms: h.Rooms.map((r: AnyObj) => ({ ...r, _displayTotalFare: applyMarginWithFloor(hotelMarginBase(r), pct, null) })),
    }));
    return { hotels: shapeHotelResults(hotels, caseId, input), city: input.city, status: "OK" };
  }

  const city = await findCity(input.city);
  if (!city) return { hotels: [], status: "NO_CITY", message: `"${input.city}" isn't a city we can search — check the spelling` };

  try {
    const catalog: any[] = await (TBOHotelMaster as any).find({ cityCode: city.code }).select("hotelCode rating").lean();
    catalog.sort((a, b) => (starsOf(b.rating) ?? 0) - (starsOf(a.rating) ?? 0));
    const codes = catalog.slice(0, PRICED_HOTELS).map((h) => String(h.hotelCode));
    const result: any = await withTimeout(
      searchHotels({
        CityCode: city.code,
        CityName: city.name,
        CountryCode: city.countryCode,
        CheckIn: input.checkIn,
        CheckOut: input.checkOut,
        GuestNationality: "IN",
        Rooms: [{ Adults: 1, Children: 0, ChildrenAges: null }],
        ...(codes.length ? { HotelCodes: codes } : {}),
        workspaceId,
      }),
      SEARCH_TIMEOUT_MS(),
    );
    if (!result?.ok) {
      if (result?.status === 404) return { hotels: [], city: city.name, status: "OK" };
      logger.warn("[CSTEP hotel options] hotel search failed", { status: result?.status, code: result?.code, city: city.code });
      return { hotels: [], city: city.name, status: "ERROR", message: "The hotel search didn't answer — try again, or add the hotel by hand" };
    }
    const hotels = (result.hotels as AnyObj[]).map((h) => ({ ...h, CityName: h.CityName || city.name }));
    return { hotels: shapeHotelResults(hotels, caseId, input), city: city.name, status: "OK" };
  } catch (err: any) {
    const timedOut = err instanceof Timeout;
    if (!timedOut) logger.warn("[CSTEP hotel options] hotel search failed", { error: err?.message });
    return {
      hotels: [],
      city: city.name,
      status: timedOut ? "TIMEOUT" : "ERROR",
      message: timedOut ? "The hotel search took too long — try again, or add the hotel by hand" : "The hotel search couldn't be reached — try again, or add the hotel by hand",
    };
  }
}

/* ── mock (TBO_ENV=mock only) ────────────────────────────────────────── */

/** TBO's "DD-MM-YYYY HH:mm:ss" for a day `days` before `iso`. */
function tboFrom(iso: string, days: number): string {
  const d = new Date(Date.parse(`${iso}T00:00:00Z`) - days * 86_400_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}-${p(d.getUTCMonth() + 1)}-${d.getUTCFullYear()} 00:00:00`;
}

/**
 * Three hotels in the searched city, rates as a real TBO answer shapes them:
 * one hotel at several rates (room only non-refundable, breakfast with free
 * cancellation to 3 days before, a suite half board), priced per night × nights
 * on our net. Mock only — stamped with the searched city and dates.
 */
export function mockHotels(input: CstepHotelSearchInput): AnyObj[] {
  const nights = Math.max(1, Math.round((Date.parse(`${input.checkOut}T00:00:00Z`) - Date.parse(`${input.checkIn}T00:00:00Z`)) / 86_400_000));
  const today = tboFrom(new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10), 0);
  const room = (code: string, name: string, meal: string, perNight: number, refundable: boolean, freeDays: number) => ({
    Name: [name],
    BookingCode: `MOCK!TB!${code}!${name.replace(/\W+/g, "")}!${meal}`,
    MealType: meal,
    IsRefundable: refundable,
    Inclusion: meal === "Room_Only" ? "Free WiFi" : meal === "BreakFast" ? "Breakfast, Free WiFi" : "Breakfast, Dinner, Free WiFi",
    TotalFare: perNight * nights,
    TotalTax: Math.round(perNight * nights * 0.12),
    Currency: "INR",
    CancelPolicies: refundable
      ? [
          { FromDate: today, ChargeType: "Percentage", CancellationCharge: 0 },
          { FromDate: tboFrom(input.checkIn, freeDays), ChargeType: "Percentage", CancellationCharge: 100 },
        ]
      : [{ FromDate: today, ChargeType: "Percentage", CancellationCharge: 100 }],
  });
  const city = input.city;
  return [
    {
      HotelCode: "MOCKH1",
      HotelName: `Grand Residency ${city}`,
      HotelRating: "FourStar",
      Address: `MG Road, ${city}`,
      CityName: city,
      Rooms: [
        room("MOCKH1", "Deluxe Room", "Room_Only", 5200, false, 0),
        room("MOCKH1", "Deluxe Room", "BreakFast", 6100, true, 3),
        room("MOCKH1", "Executive Suite", "Half_Board", 9800, true, 2),
      ],
    },
    {
      HotelCode: "MOCKH2",
      HotelName: `Lakeside Business Hotel`,
      HotelRating: "ThreeStar",
      Address: `Station Road, ${city}`,
      CityName: city,
      Rooms: [
        room("MOCKH2", "Standard Room", "Room_Only", 3100, false, 0),
        room("MOCKH2", "Standard Room", "BreakFast", 3600, true, 1),
      ],
    },
    {
      HotelCode: "MOCKH3",
      HotelName: `The Palm Court`,
      HotelRating: "FiveStar",
      Address: `Residency Road, ${city}`,
      CityName: city,
      Rooms: [room("MOCKH3", "Premier Room", "BreakFast", 11800, true, 2)],
    },
  ];
}
