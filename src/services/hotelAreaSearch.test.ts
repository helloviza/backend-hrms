// services/hotelAreaSearch.test.ts — hotel search Stage 3: areas from stored
// hotel addresses, the area typeahead (local first, Google Places only as a
// fallback), hotels near a point, and the switch.
//
// Real: the service, its Mongo models, in-memory Mongo. Stubbed: the global
// fetch (Google Places), the logger.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
vi.mock("../utils/logger.js", async (orig) => {
  const l = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  return { ...(await orig<any>()), default: l, logger: l };
});

const area = await import("./hotelAreaSearch.js");
const { TBOHotelDetail, TBOHotelArea } = await import("../models/TBOHotelDetail.js");

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);

// Bengaluru-like fixture: Koramangala ~ (12.935, 77.624), Indiranagar ~ (12.971, 77.641).
const hotel = (code: string, address: string, lat: number, lng: number, extra: Record<string, any> = {}) => ({
  hotelCode: code, hotelName: `Hotel ${code}`, cityCode: "111124", cityName: "Bangalore", countryCode: "IN",
  countryName: "India", address, rating: "4", location: { type: "Point", coordinates: [lng, lat] }, ...extra,
});
const BLR = [
  hotel("K1", "5th Block, Koramangala, Bangalore 560095", 12.934, 77.623),
  hotel("K2", "80 Feet Road, Koramangala 4th Block", 12.936, 77.626),
  hotel("K3", "191 1St Floor Khb ColonyKoramangala", 12.933, 77.621),
  hotel("K4", "Koramangala Industrial Layout, Bangalore", 12.938, 77.628),
  hotel("I1", "100 Feet Road, Indiranagar, Bangalore, India, 560008", 12.971, 77.641),
  hotel("I2", "12th Main, Indiranagar", 12.972, 77.640),
  hotel("I3", "CMH Road, Indiranagar 2nd Stage", 12.978, 77.638),
  hotel("X1", "Unnamed Road, Bangalore", 13.1, 77.5),
];

const setSwitch = (v?: string) => {
  if (v === undefined) delete process.env.SBT_HOTEL_AREA_SEARCH_ENABLED;
  else process.env.SBT_HOTEL_AREA_SEARCH_ENABLED = v;
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("hotel-area-search-test"));
  await Promise.all([(TBOHotelDetail as any).init(), (TBOHotelArea as any).init()]);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  await Promise.all([col("tbohoteldetails").deleteMany({}), col("tbohotelareas").deleteMany({})]);
  area.clearPlacesCache();
  setSwitch("true");
  process.env.GOOGLE_PLACES_API_KEY = "test-key";
  fetchSpy = vi.fn(async () => ({
    ok: true, status: 200,
    json: async () => ({
      places: [{
        displayName: { text: "Manyata Tech Park" },
        location: { latitude: 13.045, longitude: 77.62 },
        addressComponents: [
          { longText: "Bengaluru", types: ["locality"] },
          { shortText: "IN", types: ["country"] },
        ],
      }],
    }),
  }));
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
  setSwitch(undefined);
  delete process.env.GOOGLE_PLACES_API_KEY;
});

describe("switch SBT_HOTEL_AREA_SEARCH_ENABLED", () => {
  it("is off unless exactly true", () => {
    setSwitch(undefined);
    expect(area.hotelAreaSearchEnabled()).toBe(false);
    setSwitch("1");
    expect(area.hotelAreaSearchEnabled()).toBe(false);
    setSwitch(" TRUE ");
    expect(area.hotelAreaSearchEnabled()).toBe(true);
  });

  it("off: suggestions are empty and Google is never called", async () => {
    await col("tbohoteldetails").insertMany(BLR);
    await area.rebuildAreasForCity("111124");
    setSwitch(undefined);
    expect(await area.areaSuggestions("koramangala", { hasLocalResult: false, demo: false })).toEqual([]);
    expect(await area.areaSuggestions("manyata", { hasLocalResult: false, demo: false })).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("areas from addresses", () => {
  it("splits glued words, skips numbers / generic words / the city name", () => {
    const p = area.areaPhrases("191 1St Floor Kalyan NagarKoramangala, Bangalore 560095", new Set(["bangalore", "india"]));
    expect(p).toContain("koramangala");
    expect(p).toContain("kalyan nagar");
    expect(p).not.toContain("nagar"); // a kind of place, not a place
    expect(p).not.toContain("bangalore");
    expect(p.some((x) => /^\d/.test(x))).toBe(false);
    expect(p).not.toContain("floor");
  });

  it("an area needs ≥ 3 hotels; centre = median point; radius 1–8 km", () => {
    const a = area.deriveAreas(BLR as any, "Bangalore", "India");
    const names = a.map((x) => x.searchName);
    expect(names).toContain("koramangala");
    expect(names).toContain("indiranagar");
    expect(names).not.toContain("unnamed road");
    const k = a.find((x) => x.searchName === "koramangala")!;
    expect(k.hotelCount).toBe(4);
    expect(k.lat).toBeCloseTo(12.935, 2);
    expect(k.lng).toBeCloseTo(77.6245, 2);
    expect(k.radiusKm).toBeGreaterThanOrEqual(1);
    expect(k.radiusKm).toBeLessThanOrEqual(8);
    expect(k.name).toBe("Koramangala");
  });

  it("rebuildAreasForCity replaces the city's rows; areas no longer supported go", async () => {
    await col("tbohoteldetails").insertMany(BLR);
    expect(await area.rebuildAreasForCity("111124", new Date(Date.now() - 1000))).toBeGreaterThan(0);
    const before = await col("tbohotelareas").find({ cityCode: "111124" }).toArray();
    expect(before.map((r) => r.searchName)).toEqual(expect.arrayContaining(["koramangala", "indiranagar"]));
    expect(before[0].location.type).toBe("Point");
    await col("tbohoteldetails").deleteMany({ hotelCode: { $in: ["I1", "I2", "I3"] } });
    await area.rebuildAreasForCity("111124");
    const after = (await col("tbohotelareas").find({ cityCode: "111124" }).toArray()).map((r) => r.searchName);
    expect(after).toContain("koramangala");
    expect(after).not.toContain("indiranagar");
  });

  it("a city with no stored hotels has no areas", async () => {
    await col("tbohotelareas").insertOne({ key: "999|x", cityCode: "999", searchName: "x", words: ["x"] });
    expect(await area.rebuildAreasForCity("999")).toBe(0);
    expect(await col("tbohotelareas").countDocuments({ cityCode: "999" })).toBe(0);
  });
});

describe("typeahead", () => {
  beforeEach(async () => {
    await col("tbohoteldetails").insertMany(BLR);
    await area.rebuildAreasForCity("111124");
  });

  it("local areas by word prefix, needing 3 characters", async () => {
    expect(await area.localAreas("ko")).toEqual([]);
    const r = await area.localAreas("koram");
    expect(r[0]).toMatchObject({ name: "Koramangala", cityCode: "111124", cityName: "Bangalore", countryCode: "IN", hotelCount: 4, source: "local" });
    expect(typeof r[0].lat).toBe("number");
    expect((await area.localAreas("indira"))[0].name).toBe("Indiranagar");
  });

  it("a local area answers without Google", async () => {
    const r = await area.areaSuggestions("koramangala", { hasLocalResult: false, demo: false });
    expect(r[0].source).toBe("local");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Google only when nothing local matched (no area, city or hotel); cached; 3+ characters", async () => {
    expect(await area.areaSuggestions("manyata", { hasLocalResult: true, demo: false })).toEqual([]);
    expect(await area.areaSuggestions("ma", { hasLocalResult: false, demo: false })).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    const r = await area.areaSuggestions("Manyata", { hasLocalResult: false, demo: false });
    expect(r).toEqual([{
      name: "Manyata Tech Park", cityCode: "", cityName: "Bengaluru", countryCode: "IN",
      lat: 13.045, lng: 77.62, radiusKm: 5, hotelCount: null, source: "google",
    }]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as any[];
    expect(url).toBe("https://places.googleapis.com/v1/places:searchText");
    expect(init.headers["X-Goog-Api-Key"]).toBe("test-key");

    await area.areaSuggestions("  manyata ", { hasLocalResult: false, demo: false });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(area.placesStats).toMatchObject({ calls: 1, cacheHits: 1 });
  });

  it("demo sessions never reach Google", async () => {
    expect(await area.areaSuggestions("manyata", { hasLocalResult: false, demo: true })).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("no key → no Google call", async () => {
    delete process.env.GOOGLE_PLACES_API_KEY;
    expect(await area.areaSuggestions("manyata", { hasLocalResult: false, demo: false })).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Google errors are never relayed: HTTP error, throw, or bad body → []", async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ error: { message: "API key not valid. secret detail" } }) });
    expect(await area.areaSuggestions("manyata", { hasLocalResult: false, demo: false })).toEqual([]);
    fetchSpy.mockRejectedValueOnce(new Error("socket hang up"));
    expect(await area.areaSuggestions("whitefield x", { hasLocalResult: false, demo: false })).toEqual([]);
    fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ places: [{ displayName: { text: "No position" } }] }) });
    expect(await area.areaSuggestions("no position", { hasLocalResult: false, demo: false })).toEqual([]);
  });

  it("a failed Google call is not cached (the next keystroke may try again)", async () => {
    fetchSpy.mockRejectedValueOnce(new Error("timeout"));
    await area.areaSuggestions("manyata", { hasLocalResult: false, demo: false });
    const r = await area.areaSuggestions("manyata", { hasLocalResult: false, demo: false });
    expect(r).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe("LocationSearch input", () => {
  it("absent → no area; valid → point with default radius 5", () => {
    expect(area.parseAreaInput(undefined)).toEqual({ area: null });
    expect(area.parseAreaInput({ name: "Koramangala", lat: 12.93, lng: 77.62 })).toEqual({
      area: { name: "Koramangala", lat: 12.93, lng: 77.62, radiusKm: 5 },
    });
    expect(area.parseAreaInput({ Latitude: "12.9", Longitude: "77.6", RadiusKm: 20 }).area?.radiusKm).toBe(20);
  });

  it("bad position or radius → an error the route answers with 400", () => {
    for (const bad of ["x", { lat: "a", lng: 1 }, { lat: 91, lng: 1 }, { lat: 1, lng: 181 }, { lat: 0, lng: 0 }]) {
      expect(area.parseAreaInput(bad).error).toBeTruthy();
    }
    expect(area.parseAreaInput({ lat: 12, lng: 77, radiusKm: 0.5 }).error).toMatch(/between 1 and 20/);
    expect(area.parseAreaInput({ lat: 12, lng: 77, radiusKm: 21 }).error).toMatch(/between 1 and 20/);
  });
});

describe("hotels near a point", () => {
  it("within the radius, nearest first, with distance; hotels with no position never appear", async () => {
    await col("tbohoteldetails").insertMany([...BLR, { hotelCode: "NOPOS", cityCode: "111124", address: "Koramangala" }]);
    const near = await area.hotelsNearPoint({ name: "Koramangala", lat: 12.935, lng: 77.624, radiusKm: 2 }, 300);
    expect(near.map((h) => h.hotelCode).sort()).toEqual(["K1", "K2", "K3", "K4"]);
    expect(near[0].distanceKm).toBeLessThanOrEqual(near[near.length - 1].distanceKm);
    expect(near.every((h) => h.distanceKm <= 2)).toBe(true);
    const wide = await area.hotelsNearPoint({ name: "", lat: 12.935, lng: 77.624, radiusKm: 10 }, 5);
    expect(wide).toHaveLength(5);
  });

  it("distanceKm is haversine (Koramangala → Indiranagar ≈ 4.4 km)", () => {
    expect(area.distanceKm(12.935, 77.624, 12.971, 77.641)).toBeCloseTo(4.4, 0);
  });

  it("mainCountry picks the most common country", () => {
    const h = (c: string) => ({ countryCode: c }) as any;
    expect(area.mainCountry([h("AE"), h("AE"), h("IN")])).toBe("AE");
    expect(area.mainCountry([], "IN")).toBe("IN");
  });
});
