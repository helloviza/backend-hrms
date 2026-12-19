// routes/sbt.hotels.area.test.ts — hotel search Stage 3 on the SBT routes:
//   GET  /cities  area options ADDED after the city rows, before the hotel rows
//                 (switch on); the city / hotel rows themselves unchanged;
//                 switch off = the Stage 1 answer, byte for byte
//   POST /search  LocationSearch → stored hotels near the point are priced by
//                 code, nearest first, with distanceKm (switch on); off = ignored
//
// Real: sbt.hotels router, services/hotelAreaSearch.ts, catalogue + details
// models, recordHotelSearch, in-memory Mongo. Stubbed: auth (header for a
// demo user), the TBO search service (captures its input), the live TBO city
// list, Google (the global fetch).
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
delete process.env.TBO_ENV;

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = { sub: "u1", id: "u1", email: "u1@test", roles: ["ADMIN"], ...(req.headers["x-test-demo"] ? { isDemoUser: true } : {}) };
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (req: any, _res: any, next: any) => {
    req.workspaceObjectId = new mongoose.Types.ObjectId();
    req.workspaceId = String(req.workspaceObjectId);
    req.workspace = {
      _id: req.workspaceObjectId, status: "ACTIVE", tenantType: "CORPORATE",
      config: { features: { sbtEnabled: true, hotelBookingEnabled: true } },
    };
    next();
  },
}));
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));
vi.mock("../services/tbo.hotel.shared.js", async (orig) => ({
  ...(await orig<any>()),
  fetchCityList: async () => [],
  getCachedCountryList: async () => [],
}));
const tbo = vi.hoisted(() => ({ inputs: [] as any[] }));
vi.mock("../services/tbo.hotel.search.service.js", async (orig) => ({
  ...(await orig<any>()),
  searchHotels: async (input: any) => {
    tbo.inputs.push(input);
    const codes: string[] = input.HotelCodes ?? ["CITY-1"];
    return {
      // TBO answers in its own order, and not for every code.
      hotels: [...codes].reverse().slice(0, 3).map((c) => ({
        HotelCode: c, HotelName: `Hotel ${c}`, Rooms: [{ BookingCode: `${c}!BC`, TotalFare: 1000, TotalTax: 0 }],
      })),
      marginPct: 0,
      searchId: "s1",
      searchTs: Date.now(),
      cityName: input.CityName ?? "",
    };
  },
}));

const { default: hotelsRouter, clearCityMissCache } = await import("./sbt.hotels.js");
const { TBOCity, TBOHotelMaster, TBOCountry } = await import("../jobs/static-data-refresh.js");
const { TBOHotelDetail, TBOHotelArea } = await import("../models/TBOHotelDetail.js");
const { rebuildAreasForCity, clearPlacesCache } = await import("../services/hotelAreaSearch.js");

const app = express();
app.use(express.json());
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
/** Rows without the match tier (sbt.hotels.ts catalogMatchTier — checked in sbt.hotelQcFixes.test.ts). */
const withoutMatch = (r: any) => {
  if (Array.isArray(r.body)) r.body = r.body.map(({ Match: _m, ...row }: any) => row);
  return r;
};
const cities = (q: string, demo = false) => {
  const r = request(app).get(`/api/sbt/hotels/cities?q=${encodeURIComponent(q)}`);
  return (demo ? r.set("x-test-demo", "1") : r).then(withoutMatch);
};
const search = (body: any) => request(app).post("/api/sbt/hotels/search").send(body);
const BASE_SEARCH = {
  CityCode: "111124", CityName: "Bengaluru", CheckIn: "2027-01-10", CheckOut: "2027-01-11",
  CountryCode: "IN", GuestNationality: "IN", Rooms: [{ Adults: 1, Children: 0, ChildrenAges: null }],
};

const det = (code: string, address: string, lat: number, lng: number) => ({
  hotelCode: code, hotelName: `Hotel ${code}`, cityCode: "111124", cityName: "Bangalore", countryCode: "IN",
  countryName: "India", address, rating: "4", location: { type: "Point", coordinates: [lng, lat] },
});

const setSwitch = (on: boolean) => {
  if (on) process.env.SBT_HOTEL_AREA_SEARCH_ENABLED = "true";
  else delete process.env.SBT_HOTEL_AREA_SEARCH_ENABLED;
};

let fetchSpy: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-hotel-area-test"));
  await Promise.all([
    (TBOCity as any).init(), (TBOHotelMaster as any).init(), (TBOCountry as any).init(),
    (TBOHotelDetail as any).init(), (TBOHotelArea as any).init(),
  ]);
  await col("tbocountries").insertOne({ code: "IN", name: "India", searchName: "india" });
  await col("tbocities").insertMany([
    { code: "111124", name: "Bengaluru/Bangalore, Karnataka", searchName: "bengaluru bangalore karnataka", countryCode: "IN" },
    { code: "144306", name: "Mumbai", searchName: "mumbai", countryCode: "IN" },
    { code: "900001", name: "Indiranagar Town", searchName: "indiranagar town", countryCode: "IN" },
  ]);
  await col("tbohotelmasters").insertMany([
    { hotelCode: "M1", hotelName: "Koramangala Suites", searchName: "koramangala suites", cityCode: "111124", countryCode: "IN", rating: "ThreeStar" },
    { hotelCode: "M2", hotelName: "Indiranagar Inn", searchName: "indiranagar inn", cityCode: "111124", countryCode: "IN", rating: "ThreeStar" },
  ]);
  await col("tbohoteldetails").insertMany([
    det("K1", "5th Block, Koramangala", 12.934, 77.623),
    det("K2", "80 Feet Road, Koramangala", 12.936, 77.626),
    det("K3", "Koramangala 1st Block", 12.933, 77.621),
    det("I1", "100 Feet Road, Indiranagar", 12.971, 77.641),
    det("I2", "12th Main, Indiranagar", 12.972, 77.64),
    det("I3", "CMH Road, Indiranagar", 12.978, 77.638),
  ]);
  await rebuildAreasForCity("111124");
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(() => {
  clearCityMissCache();
  clearPlacesCache();
  tbo.inputs.length = 0;
  process.env.GOOGLE_PLACES_API_KEY = "test-key";
  fetchSpy = vi.fn(async () => ({
    ok: true, status: 200,
    json: async () => ({ places: [{ displayName: { text: "Manyata Tech Park" }, location: { latitude: 13.045, longitude: 77.62 }, addressComponents: [] }] }),
  }));
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setSwitch(false);
  delete process.env.GOOGLE_PLACES_API_KEY;
});

describe("GET /cities", () => {
  it("switch off: exactly the Stage 1 answer, even with areas stored; no Google", async () => {
    setSwitch(false);
    const r = await cities("koramangala");
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      { type: "hotel", HotelCode: "M1", HotelName: "Koramangala Suites", CityName: "Bengaluru/Bangalore, Karnataka", CityCode: "111124", CountryCode: "IN", CountryName: "India" },
    ]);
    expect((await cities("zzqqxx")).body).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("switch on: the same rows, the area placed before the hotel rows (no city here), labelled with TBO's city name", async () => {
    setSwitch(false);
    const off = (await cities("koramangala")).body;
    setSwitch(true);
    const on = (await cities("koramangala")).body;
    expect(on).toEqual([
      expect.objectContaining({
        type: "area", AreaName: "Koramangala", CityCode: "111124", CityName: "Bengaluru", CountryCode: "IN",
        HotelCount: 3, Source: "local", RadiusKm: expect.any(Number), Latitude: expect.any(Number), Longitude: expect.any(Number),
      }),
      ...off,
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("switch on: cities first, then areas, then hotels; city and hotel rows as they were", async () => {
    setSwitch(false);
    const off = (await cities("indiranagar")).body;
    expect(off.map((r: any) => r.type)).toEqual(["city", "hotel"]);
    setSwitch(true);
    const on = (await cities("indiranagar")).body;
    expect(on.map((r: any) => r.type)).toEqual(["city", "area", "hotel"]);
    expect(on.filter((r: any) => r.type !== "area")).toEqual(off);
    expect(on[1]).toMatchObject({ AreaName: "Indiranagar", CityName: "Bengaluru" });
  });

  it("a city answer stays as it was; nothing is added when no area matches and a city did", async () => {
    setSwitch(false);
    const off = (await cities("mumbai")).body;
    setSwitch(true);
    expect((await cities("mumbai")).body).toEqual(off);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("nothing local (no area, city or hotel): Google Places is asked once (cached), never for a demo user", async () => {
    setSwitch(true);
    const r = await cities("manyata");
    expect(r.body).toEqual([expect.objectContaining({ type: "area", AreaName: "Manyata Tech Park", Source: "google", HotelCount: null })]);
    await cities("manyata");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    clearPlacesCache();
    expect((await cities("manyatb", true)).body).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("Google's own error text never reaches the client", async () => {
    setSwitch(true);
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ error: { message: "API key not valid" } }) });
    const r = await cities("manyata");
    expect(r.status).toBe(200);
    expect(r.body).toEqual([]);
    expect(JSON.stringify(r.body)).not.toMatch(/API key/);
  });
});

describe("POST /search", () => {
  const LOC = { name: "Koramangala", lat: 12.935, lng: 77.624, RadiusKm: 2 };

  it("switch off: LocationSearch is ignored — the city search as before", async () => {
    setSwitch(false);
    const r = await search({ ...BASE_SEARCH, LocationSearch: LOC });
    expect(r.status).toBe(200);
    expect(tbo.inputs[0]).toMatchObject({ CityCode: "111124", CityName: "Bengaluru", CountryCode: "IN" });
    expect(tbo.inputs[0].HotelCodes).toBeUndefined();
    expect(tbo.inputs[0].HotelMeta).toBeUndefined();
    expect(r.body.Hotels.every((h: any) => h.distanceKm === undefined)).toBe(true);
    // invalid LocationSearch is ignored too
    expect((await search({ ...BASE_SEARCH, LocationSearch: { lat: "x" } })).status).toBe(200);
  });

  it("switch on, no LocationSearch: the city search as before", async () => {
    setSwitch(true);
    const r = await search(BASE_SEARCH);
    expect(r.status).toBe(200);
    expect(tbo.inputs[0]).toMatchObject({ CityCode: "111124", CityName: "Bengaluru" });
    expect(tbo.inputs[0].HotelCodes).toBeUndefined();
  });

  it("switch on: hotels near the point are priced by code; nearest first with distanceKm; the search is recorded", async () => {
    setSwitch(true);
    const r = await search({ ...BASE_SEARCH, CityCode: undefined, CityName: "Bangalore", LocationSearch: LOC });
    expect(r.status).toBe(200);
    const input = tbo.inputs[0];
    expect([...input.HotelCodes].sort()).toEqual(["K1", "K2", "K3"]);
    expect(input.CountryCode).toBe("IN");
    expect(input.CityCode).toBe("111124");
    expect(input.HotelMeta.map((m: any) => m.HotelCode).sort()).toEqual(["K1", "K2", "K3"]);
    expect(input.HotelMeta[0]).toMatchObject({ HotelName: expect.stringMatching(/^Hotel K/), Latitude: expect.any(String) });
    const km = r.body.Hotels.map((h: any) => h.distanceKm);
    expect(km.every((d: any) => typeof d === "number" && d <= 2)).toBe(true);
    expect([...km].sort((a, b) => a - b)).toEqual(km);
    // the booking codes are registered for the session-age check, as for any search
    expect(await col("sbtsuppliersearches").countDocuments({})).toBeGreaterThan(0);
  });

  it("switch on: a bad LocationSearch is a 400 with a plain message; no TBO call", async () => {
    setSwitch(true);
    const bad = await search({ ...BASE_SEARCH, LocationSearch: { lat: 12.9, lng: 77.6, RadiusKm: 50 } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/between 1 and 20 km/);
    expect((await search({ ...BASE_SEARCH, LocationSearch: { lat: "x", lng: 1 } })).status).toBe(400);
    expect(tbo.inputs).toHaveLength(0);
  });

  it("switch on: nothing stored near the point → 404 NO_HOTELS_NEAR; no TBO call", async () => {
    setSwitch(true);
    const r = await search({ ...BASE_SEARCH, LocationSearch: { name: "Nowhere", lat: 20, lng: 70, RadiusKm: 5 } });
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ message: "No hotels found within 5 km of Nowhere", code: "NO_HOTELS_NEAR" });
    expect(tbo.inputs).toHaveLength(0);
  });
});
