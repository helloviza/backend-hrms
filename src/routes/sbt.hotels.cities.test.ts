// apps/backend/src/routes/sbt.hotels.cities.test.ts
//
// GET /api/sbt/hotels/cities — the SBT hotel city / hotel typeahead. Its
// local-catalogue search moved to services/hotelCatalogSearch.ts (shared with
// the approval request form); these expectations were recorded against the
// pre-move route and pin its response shape, ranking and caps. A query with
// zero catalogue hits still takes SBT's live fallback.
//
// Real: sbt.hotels router, static-data catalogue models, in-memory Mongo.
// Stubbed: requireAuth / requireWorkspace (headers), the live TBO city list.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
delete process.env.TBO_ENV;

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = { sub: "u1", email: "u1@test", roles: ["CUSTOMER"] };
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
const live = vi.hoisted(() => ({ fetchCityList: null as any, getCachedCountryList: null as any }));
vi.mock("../services/tbo.hotel.shared.js", async (orig) => {
  const { vi: v } = await import("vitest");
  live.fetchCityList = v.fn(async () => [{ CityId: "L1", CityName: "Live City", CountryCode: "IN", CountryName: "India" }]);
  live.getCachedCountryList = v.fn(async () => []);
  return { ...(await orig<any>()), fetchCityList: live.fetchCityList, getCachedCountryList: live.getCachedCountryList };
});

const { default: hotelsRouter, clearCityMissCache } = await import("./sbt.hotels.js");
const { resetFuzzyCityIndex } = await import("../services/hotelCityFuzzy.js");
const { TBOCity, TBOHotelMaster, TBOCountry } = await import("../jobs/static-data-refresh.js");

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
const cities = (q: string) => request(app).get(`/api/sbt/hotels/cities?q=${encodeURIComponent(q)}`).then(withoutMatch);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-hotel-cities-test"));
  await Promise.all([(TBOCity as any).init(), (TBOHotelMaster as any).init(), (TBOCountry as any).init()]);
  await col("tbocountries").insertMany([
    { code: "IN", name: "India", searchName: "india" },
    { code: "AE", name: "United Arab Emirates", searchName: "united arab emirates" },
    { code: "GB", name: "United Kingdom", searchName: "united kingdom" },
    { code: "CA", name: "Canada", searchName: "canada" },
  ]);
  await col("tbocities").insertMany([
    { code: "144306", name: "Mumbai", searchName: "mumbai", countryCode: "IN" },
    { code: "115936", name: "Dubai", searchName: "dubai", countryCode: "AE" },
    { code: "115999", name: "Dubai Marina", searchName: "dubai marina", countryCode: "AE" },
    // Names as TBO has them on prod (seen 2026-12-18).
    { code: "130443", name: "Delhi NCR", searchName: "delhi ncr", countryCode: "IN" },
    { code: "CA-DEL", name: "Delhi", searchName: "delhi", countryCode: "CA" },
    { code: "111124", name: "Bengaluru/Bangalore, Karnataka", searchName: "bengaluru bangalore karnataka", countryCode: "IN" },
    { code: "GB-BGR", name: "Bangor", searchName: "bangor", countryCode: "GB" },
  ]);
  await col("tbohotelmasters").insertMany([
    // Hotels spelt with the typo: the catalogue answers "banglore" with hotels only.
    { hotelCode: "B1", hotelName: "Villa Paradise- Banglore", searchName: "villa paradise banglore", cityCode: "111124", countryCode: "IN", rating: "ThreeStar" },
    { hotelCode: "H1", hotelName: "Mumbai House Hotel", searchName: "mumbai house hotel", cityCode: "144306", countryCode: "IN", rating: "ThreeStar" },
    { hotelCode: "H2", hotelName: "Taj Dubai", searchName: "taj dubai", cityCode: "115936", countryCode: "AE", rating: "FiveStar" },
    // No countryCode on the catalogue row: SBT has always reported "IN" here.
    { hotelCode: "H3", hotelName: "Dubai Creek Inn", searchName: "dubai creek inn", cityCode: "115936", countryCode: "", rating: "" },
    ...Array.from({ length: 12 }, (_, i) => ({
      hotelCode: `R${i}`, hotelName: `Resort ${String(i).padStart(2, "0")}`, searchName: `resort ${String(i).padStart(2, "0")}`,
      cityCode: "144306", countryCode: "IN", rating: "FourStar",
    })),
  ]);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(() => { live.fetchCityList.mockClear(); clearCityMissCache(); });

describe("GET /api/sbt/hotels/cities (local catalogue)", () => {
  it("returns cities then hotels in the SBT shape", async () => {
    const r = await cities("mumbai");
    expect(r.status).toBe(200);
    expect(r.body).toEqual([
      { type: "city", CityId: "144306", CityName: "Mumbai", CountryCode: "IN", CountryName: "India" },
      { type: "hotel", HotelCode: "H1", HotelName: "Mumbai House Hotel", CityName: "Mumbai", CityCode: "144306", CountryCode: "IN", CountryName: "India" },
    ]);
    expect(live.fetchCityList).not.toHaveBeenCalled();
  });

  it("ranks exact → prefix → contains; a hotel row with no country still reads IN", async () => {
    const r = await cities("dubai");
    expect(r.body).toEqual([
      { type: "city", CityId: "115936", CityName: "Dubai", CountryCode: "AE", CountryName: "United Arab Emirates" },
      { type: "city", CityId: "115999", CityName: "Dubai Marina", CountryCode: "AE", CountryName: "United Arab Emirates" },
      { type: "hotel", HotelCode: "H3", HotelName: "Dubai Creek Inn", CityName: "Dubai", CityCode: "115936", CountryCode: "IN", CountryName: "" },
      { type: "hotel", HotelCode: "H2", HotelName: "Taj Dubai", CityName: "Dubai", CityCode: "115936", CountryCode: "AE", CountryName: "United Arab Emirates" },
    ]);
  });

  it("caps hotels at 8", async () => {
    const r = await cities("resort");
    expect(r.body.map((x: any) => x.HotelCode)).toEqual(["R0", "R1", "R2", "R3", "R4", "R5", "R6", "R7"]);
  });

  it("under 2 characters returns nothing; zero catalogue hits still use SBT's live fallback", async () => {
    expect((await cities("m")).body).toEqual([]);
    const r = await cities("zzqx");
    expect(live.fetchCityList).toHaveBeenCalledWith("IN");
    expect(r.body).toEqual([]);
  });
});

// Contract (Stage 1, 2026-12-18): catalogue first; then a typo / old-name
// match over the local city list; the live TBO fallback only when both miss,
// capped at ~3 s; a completed miss is answered [] at once for 10 minutes.
// Prod 2026-12-18 had q=delhiu → 500 (a nameless TBO entry in the fallback).
describe("GET /api/sbt/hotels/cities — typos, old names and misses: never a 500, never slow", () => {
  const delhiNcr = { type: "city", CityId: "130443", CityName: "Delhi NCR", CountryCode: "IN", CountryName: "India" };
  const delhiCanada = { type: "city", CityId: "CA-DEL", CityName: "Delhi", CountryCode: "CA", CountryName: "Canada" };
  const bengaluru = { type: "city", CityId: "111124", CityName: "Bengaluru/Bangalore, Karnataka", CountryCode: "IN", CountryName: "India" };
  const defaultLive = async () => [{ CityId: "L1", CityName: "Live City", CountryCode: "IN", CountryName: "India" }];

  beforeAll(() => resetFuzzyCityIndex());
  beforeEach(() => {
    clearCityMissCache();
    live.fetchCityList.mockReset();
    live.fetchCityList.mockImplementation(defaultLive);
    live.getCachedCountryList.mockReset();
    live.getCachedCountryList.mockImplementation(async () => []);
    delete process.env.HOTEL_CITY_LIVE_FALLBACK_MS;
  });
  afterAll(async () => {
    const { hotelNameIndex } = await import("../services/tbo.hotel.shared.js");
    hotelNameIndex.length = 0;
    delete process.env.HOTEL_CITY_LIVE_FALLBACK_MS;
  });

  it("a typo finds the city in the local catalogue, without asking TBO; India's city first on a tie", async () => {
    const d = await cities("delhiu");
    expect(d.status).toBe(200);
    expect(d.body.slice(0, 2)).toEqual([delhiNcr, delhiCanada]); // both one typo away
    expect((await cities("bengalru")).body[0]).toEqual(bengaluru); // one word of a longer TBO name
    expect(live.fetchCityList).not.toHaveBeenCalled();
  });

  it("a typo that the catalogue answers with hotels only still offers the city first", async () => {
    const b = await cities("banglore");
    expect(b.status).toBe(200);
    expect(b.body[0]).toEqual(bengaluru);
    expect(b.body.slice(1).map((x: any) => x.HotelCode)).toEqual(["B1"]);
    expect(b.body.map((x: any) => x.CityId)).not.toContain("GB-BGR"); // two typos: not added in front of hotels
    expect(live.fetchCityList).not.toHaveBeenCalled();
  });

  it("an old or new city name finds the city the catalogue holds", async () => {
    expect((await cities("bangalore")).body[0]).toEqual(bengaluru);
    expect((await cities("bombay")).body[0]).toMatchObject({ type: "city", CityId: "144306", CityName: "Mumbai" });
    expect(live.fetchCityList).not.toHaveBeenCalled();
  });

  it("valid cities are unchanged: catalogue answer, no typo list, no TBO call", async () => {
    expect((await cities("delhi")).body).toEqual([delhiCanada, delhiNcr]); // exact, then prefix — as before
    expect((await cities("bengaluru")).body).toEqual([bengaluru]);
    expect((await cities("Mumbai")).body[0]).toEqual({ type: "city", CityId: "144306", CityName: "Mumbai", CountryCode: "IN", CountryName: "India" });
    expect(live.fetchCityList).not.toHaveBeenCalled();
  });

  it("an empty, blank or missing query returns 200 and an empty list", async () => {
    for (const path of ["/api/sbt/hotels/cities?q=", "/api/sbt/hotels/cities", "/api/sbt/hotels/cities?q=%20%20"]) {
      const r = await request(app).get(path);
      expect([path, r.status, r.body]).toEqual([path, 200, []]);
    }
    expect(live.fetchCityList).not.toHaveBeenCalled();
  });

  it("a miss asks live TBO once; the repeat is answered at once from the miss cache", async () => {
    const first = await cities("qqxzw");
    expect([first.status, first.body]).toEqual([200, []]);
    expect(live.fetchCityList).toHaveBeenCalledTimes(1);
    const t0 = Date.now();
    const again = await cities("QQXZW");
    expect([again.status, again.body]).toEqual([200, []]);
    expect(live.fetchCityList).toHaveBeenCalledTimes(1);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("the live fallback is capped (~3 s in prod, 150 ms here); a cut-short miss is not cached", async () => {
    process.env.HOTEL_CITY_LIVE_FALLBACK_MS = "150";
    live.fetchCityList.mockImplementation(() => new Promise(() => {})); // TBO never answers
    const t0 = Date.now();
    const r = await cities("qqxzv");
    expect([r.status, r.body]).toEqual([200, []]);
    expect(Date.now() - t0).toBeLessThan(1500);
    await cities("qqxzv");
    expect(live.fetchCityList).toHaveBeenCalledTimes(2); // asked again: not remembered as a miss
  });

  it("the live fallback still skips TBO entries with no name (nameHas)", async () => {
    const { hotelNameIndex } = await import("../services/tbo.hotel.shared.js");
    hotelNameIndex.push(
      { HotelCode: "X1", CityCode: "L1", CityName: "Live City", CountryCode: "IN" } as any, // no HotelName
      { HotelCode: "X2", HotelName: "Zephyr Gate Inn", CityCode: "L1", CityName: "Live City", CountryCode: "IN" } as any,
    );
    live.fetchCityList.mockImplementation(async () => [
      { CityId: "L0", CountryCode: "IN", CountryName: "India" }, // no CityName
      { CityId: "L1", CityName: "Live City", CountryCode: "IN", CountryName: "India" },
    ]);
    live.getCachedCountryList.mockImplementation(async () => [{ Code: "AE" }, { Name: "India", Code: "IN" }]);
    const city = await cities("live city");
    expect([city.status, city.body]).toEqual([200, [{ type: "city", CityId: "L1", CityName: "Live City", CountryCode: "IN", CountryName: "India" }]]);
    const hotel = await cities("zephyr gate");
    expect(hotel.status).toBe(200);
    expect(hotel.body.map((x: any) => x.HotelCode)).toEqual(["X2"]);
  });

  it("a hotel with no details row is still suggested", async () => {
    expect(await col("tbohoteldetails").countDocuments()).toBe(0);
    const r = await cities("mumbai house");
    expect(r.body.map((x: any) => x.HotelCode).filter(Boolean)).toEqual(["H1"]);
  });
});
