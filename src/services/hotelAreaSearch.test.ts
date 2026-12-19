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
  area.clearAreaCityCache();
  await Promise.all([
    col("tbohoteldetails").deleteMany({}), col("tbohotelareas").deleteMany({}),
    col("tbohoteldetailscities").deleteMany({}), col("tbocities").deleteMany({}),
  ]);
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

// ── Area quality (QC 2026-12-19: F1 short names, F2 city label, F3 junk rows,
//    F5 typos, F7 Google label) ───────────────────────────────────────────────

const at = (code: string, city: string, address: string, lat: number, lng: number, cityCode = "111124") =>
  hotel(code, address, lat, lng, { cityCode, cityName: city });

describe("short area names (F1)", () => {
  it("HSR Layout, BTM Layout, JP Nagar, MG Road are names; initials with dots or spaces too", () => {
    const p = (a: string) => area.areaPhrases(a, new Set(["india"]), [["bengaluru"], ["bangalore"]]);
    expect(p("27th Main, HSR Layout, Bengaluru")).toContain("hsr layout");
    expect(p("BTM Layout 2nd Stage")).toContain("btm layout");
    expect(p("15th Cross, JP Nagar")).toContain("jp nagar");
    expect(p("41/3, M.G. Road, Bangalore")).toContain("mg road");
    expect(p("J P Nagar 6th Phase")).toContain("jp nagar");
  });

  it("never junk: a single letter, an article, a kind word alone, a short single word", () => {
    const p = (a: string) => area.areaPhrases(a, new Set(["india"]));
    expect(p("A Road")).toEqual([]);
    expect(p("The Nagar")).toEqual([]);
    expect(p("Layout")).toEqual([]);
    expect(p("HSR")).toEqual([]); // a short word needs a kind of place after it
    expect(p("Block A, Sector B Road")).toEqual([]);
  });

  it("shown as HSR Layout / MG Road", () => {
    const hs = [0, 1, 2].map((i) => at(`H${i}`, "Bengaluru", "HSR Layout, Sector 2", 12.912 + i * 0.001, 77.638));
    const mg = [0, 1, 2].map((i) => at(`M${i}`, "Bengaluru", "M.G. Road", 12.975 + i * 0.001, 77.606));
    const names = area.deriveAreas([...hs, ...mg] as any, "Bengaluru/Bangalore, Karnataka", "India").map((a) => a.name);
    expect(names).toEqual(expect.arrayContaining(["HSR Layout", "MG Road"]));
  });
});

describe("no numbers, no city aliases (F3)", () => {
  const aliases = [["bengaluru"], ["bangalore"]];
  it("pincodes and house numbers never make an area", () => {
    expect(area.areaPhrases("Bangalore 560025", new Set(), aliases)).toEqual([]);
    const p = area.areaPhrases("HSR Layout 560102, 560025", new Set(), aliases);
    expect(p).toContain("hsr layout");
    expect(p.some((x) => /\d/.test(x))).toBe(false);
  });

  it("the city's own names: \"Bangalore City\" / \"Mumbai Suburban\" are not areas; \"Mumbai Central\" is", () => {
    expect(area.areaPhrases("Bangalore City", new Set(), aliases)).toEqual([]);
    const m = area.areaPhrases("Mumbai Suburban, Mumbai Central, Andheri East Mumbai", new Set(), [["mumbai"], ["bombay"]]);
    expect(m).not.toContain("mumbai suburban");
    expect(m).not.toContain("suburban");
    expect(m).toContain("mumbai central");
    expect(m).toContain("andheri east");
  });

  it("\"Koramangala Bangalore\" merges into Koramangala: one row, the hotels of both", () => {
    const hs = [
      ...[0, 1, 2, 3].map((i) => at(`K${i}`, "Bengaluru", "5th Block, Koramangala", 12.934 + i * 0.001, 77.623)),
      ...[4, 5, 6].map((i) => at(`K${i}`, "Bangalore", "Koramangala Bangalore, Karnataka", 12.934 + i * 0.001, 77.624)),
    ];
    const a = area.deriveAreas(hs as any, "Bengaluru/Bangalore, Karnataka", "India");
    expect(a.map((x) => x.searchName)).toEqual(["koramangala"]);
    expect(a[0].hotelCount).toBe(7);
  });

  it("a name that is mostly \"<x> <city>\" stays whole (Navi Mumbai), and its first word is not an area", () => {
    const hs = [0, 1, 2].map((i) => at(`N${i}`, "Navi Mumbai", "Vashi, Navi Mumbai", 19.07 + i * 0.001, 73.0, "144306"));
    const a = area.deriveAreas(hs as any, "Mumbai/Bombay, Maharashtra", "India").map((x) => x.searchName);
    expect(a).toContain("navi mumbai");
    expect(a).not.toContain("navi");
  });
});

describe("city label from TBO's city list (F2)", () => {
  const four = (code: string, first: string, usual: string, address: string, lat: number, lng: number) => [
    at(`${code}-0`, first, address, lat, lng, code),
    ...[1, 2, 3].map((i) => at(`${code}-${i}`, usual, address, lat + i * 0.001, lng, code)),
  ];

  it("Andheri East → Mumbai, Banjara Hills → Hyderabad, Baga → Goa, Koramangala → Bengaluru (never the first hotel's city)", async () => {
    await col("tbohoteldetails").insertMany([
      ...four("144306", "Alibag", "Mumbai", "Andheri East", 19.115, 72.87),
      ...four("145710", "Shamirpet", "Hyderabad", "Banjara Hills", 17.41, 78.44),
      ...four("119805", "Marmagao", "Calangute", "Baga", 15.555, 73.75),
      ...four("111124", "Anekal", "Bangalore", "Koramangala", 12.934, 77.623),
    ]);
    await col("tbohoteldetailscities").insertMany([
      { cityCode: "144306", cityName: "Mumbai/Bombay,   Maharashtra" },
      { cityCode: "145710", cityName: "Hyderabad,   Telangana" },
      { cityCode: "111124", cityName: "Bengaluru/Bangalore,   Karnataka" },
    ]);
    await col("tbocities").insertOne({ code: "119805", name: "Goa,   Goa", searchName: "goa goa", countryCode: "IN" }); // not queued: the city list
    for (const c of ["144306", "145710", "119805", "111124"]) await area.rebuildAreasForCity(c);
    const city = async (searchName: string) => (await col("tbohotelareas").findOne({ searchName }))?.cityName;
    expect(await city("andheri east")).toBe("Mumbai");
    expect(await city("banjara hills")).toBe("Hyderabad");
    expect(await city("baga")).toBe("Goa");
    expect(await city("koramangala")).toBe("Bengaluru");
  });

  it("no city-list name: the name most of its hotels use", async () => {
    await col("tbohoteldetails").insertMany(four("777", "Alibag", "Pune", "Koregaon Park", 18.536, 73.893));
    await area.rebuildAreasForCity("777");
    expect((await col("tbohotelareas").findOne({ searchName: "koregaon park" }))?.cityName).toBe("Pune");
  });

  it("cityDisplayName / cityNameParts", () => {
    expect(area.cityDisplayName("Bengaluru/Bangalore,   Karnataka")).toBe("Bengaluru");
    expect(area.cityDisplayName("New Delhi / Delhi,   DELHI")).toBe("New Delhi");
    expect(area.cityNameParts("Mumbai/Bombay,   Maharashtra")).toEqual(["Mumbai", "Bombay"]);
    expect(area.cityDisplayName("")).toBe("");
  });
});

describe("one-typo area match (F5)", () => {
  beforeEach(async () => {
    await col("tbohoteldetails").insertMany([
      ...BLR,
      ...[0, 1, 2].map((i) => hotel(`H${i}`, "27th Main, HSR Layout", 12.912 + i * 0.001, 77.638)),
    ]);
    await area.rebuildAreasForCity("111124");
  });

  it("5+ letters, nothing by prefix: one edit is forgiven", async () => {
    expect((await area.localAreas("koramangla"))[0]?.name).toBe("Koramangala");
    expect((await area.localAreas("kormaangala"))[0]?.name).toBe("Koramangala"); // swapped letters
    expect((await area.localAreas("hsr layot"))[0]?.name).toBe("HSR Layout");
    expect((await area.localAreas("indranagar"))[0]?.name).toBe("Indiranagar");
  });

  it("never fuzzy under 5 letters, never two edits, never a wrong start", async () => {
    expect(await area.localAreas("kram")).toEqual([]);
    expect(await area.localAreas("hsr lay")).toHaveLength(1); // a prefix, not a typo
    expect(await area.localAreas("koramngla")).toEqual([]); // two edits
    expect(await area.localAreas("loramangala")).toEqual([]); // first letters wrong
  });

  it("an exact prefix wins over a typo match; a typo match answers without Google", async () => {
    expect((await area.localAreas("koram")).map((a) => a.name)).toEqual(["Koramangala"]);
    const r = await area.areaSuggestions("koramangla", { hasLocalResult: false, demo: false });
    expect(r.map((a) => a.name)).toEqual(["Koramangala"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("switch off: no typo match either", async () => {
    setSwitch(undefined);
    expect(await area.areaSuggestions("koramangla", { hasLocalResult: false, demo: false })).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("Google area label (F7)", () => {
  const googleAt = (lat: number, lng: number) =>
    fetchSpy.mockResolvedValueOnce({
      ok: true, status: 200,
      json: async () => ({
        places: [{
          displayName: { text: "Kodathi" }, location: { latitude: lat, longitude: lng },
          addressComponents: [
            { longText: "Kodathi JHC", types: ["locality"] },
            { longText: "Bangalore Urban", types: ["administrative_area_level_2"] },
            { shortText: "IN", types: ["country"] },
          ],
        }],
      }),
    });

  it("near stored hotels: their city, as TBO names it", async () => {
    await col("tbohoteldetails").insertMany(BLR);
    await col("tbohoteldetailscities").insertOne({ cityCode: "111124", cityName: "Bengaluru/Bangalore,   Karnataka" });
    googleAt(12.94, 77.63);
    const r = await area.googlePlaces("kodathi");
    expect(r[0]).toMatchObject({ name: "Kodathi", cityName: "Bengaluru", cityCode: "111124", source: "google" });
  });

  it("nothing stored near it: Google's district, never its locality code", async () => {
    googleAt(12.888, 77.716);
    const r = await area.googlePlaces("kodathi");
    expect(r[0]).toMatchObject({ name: "Kodathi", cityName: "Bangalore Urban", cityCode: "" });
  });
});

describe("area lookup among many areas (prod 2026-12-19)", () => {
  it("finds the area even when hundreds of other areas' words span the typed prefix", async () => {
    // Inserted first, so they come first in natural order: each has a word
    // before and a word after "andheri", but none starting with it.
    await col("tbohotelareas").insertMany(Array.from({ length: 400 }, (_, i) => ({
      key: `X|noise ${i}`, name: `Aaa Zzz ${i}`, searchName: `aaa zzz ${i}`, words: ["aaa", "zzz"], cityCode: "X", cityName: "X",
      countryCode: "IN", hotelCount: 3, location: { type: "Point", coordinates: [72.8, 19.1] }, radiusKm: 2, builtAt: new Date(),
    })));
    await col("tbohotelareas").insertOne({
      key: "144306|andheri east", name: "Andheri East", searchName: "andheri east", words: ["andheri", "east"], cityCode: "144306",
      cityName: "Mumbai", countryCode: "IN", hotelCount: 285, location: { type: "Point", coordinates: [72.87, 19.115] }, radiusKm: 2.5, builtAt: new Date(),
    });
    expect((await area.localAreas("andheri east")).map((a) => a.name)).toEqual(["Andheri East"]);
    expect((await area.localAreas("andheri")).map((a) => a.name)).toEqual(["Andheri East"]);
    expect((await area.localAreas("andhery east")).map((a) => a.name)).toEqual(["Andheri East"]); // typo path too
  });
});

describe("words never an area alone (FU-1)", () => {
  it("Gandhi, Naka, Saki, Compound, Airport, Vaddo / Waddo are not areas on their own", () => {
    const p = area.areaPhrases("Gandhi, Naka, Saki, Compound, Airport, Vaddo, Waddo", new Set(), [["mumbai"]]);
    expect(p).toEqual([]);
    expect(area.areaPhrases("Airport Mumbai", new Set(), [["mumbai"]])).toEqual([]); // "<word> <city>" = the word alone
  });

  it("longer names with them still count: Saki Naka, Gandhi Nagar, Airport Road, Bouta Waddo, Mahatma Gandhi", () => {
    const p = area.areaPhrases("Saki Naka, Gandhi Nagar, Airport Road, Bouta Waddo, Mahatma Gandhi", new Set(), []);
    for (const n of ["saki naka", "gandhi nagar", "airport road", "bouta waddo", "mahatma gandhi"]) expect(p).toContain(n);
    for (const n of ["saki", "naka", "gandhi", "airport", "waddo"]) expect(p).not.toContain(n);
  });

  it("deriveAreas: hotels near the airport give 'Airport Road', never 'Airport'", () => {
    const hs = [0, 1, 2].map((i) => at(`A${i}`, "Bengaluru", "Near Airport, Airport Road", 13.19 + i * 0.001, 77.70));
    const a = area.deriveAreas(hs as any, "Bengaluru/Bangalore, Karnataka", "India").map((x) => x.searchName);
    expect(a).toContain("airport road");
    expect(a).not.toContain("airport");
  });
});

describe("another city's name is not an area (FU-3)", () => {
  const mumbai = [["mumbai"], ["bombay"]];
  it("'Mumbai' / 'Mumbai Maharashtra' under another city are dropped; roads and gates named after a city stay", () => {
    const p = area.areaPhrases("Mumbai, Mumbai Maharashtra, Mumbai Goa Highway, Inside Delhi Gate, Jaipur Road", new Set(), [["mahad"]], [
      ...mumbai, ["new", "delhi"], ["delhi"], ["jaipur"],
    ]);
    expect(p).not.toContain("mumbai");
    expect(p).not.toContain("mumbai maharashtra");
    expect(p).toContain("mumbai goa highway");
    expect(p).toContain("inside delhi gate");
    expect(p).toContain("jaipur road");
  });

  it("the city's own name is its own: 'Vashi Navi Mumbai' under Navi Mumbai, 'Mumbai Central' under Mumbai", () => {
    const navi = area.areaPhrases("Sector 17, Vashi Navi Mumbai", new Set(), [["navi", "mumbai"]], mumbai);
    expect(navi).toContain("vashi");
    expect(navi).toContain("vashi navi mumbai");
    const hs = [0, 1, 2].map((i) => at(`M${i}`, "Mumbai", "Mumbai Central", 18.97 + i * 0.001, 72.82, "144306"));
    // its own TBO name among the foreign names is ignored
    const a = area.deriveAreas(hs as any, "Mumbai/Bombay, Maharashtra", "India", [], ["Mumbai/Bombay,   Maharashtra"]).map((x) => x.searchName);
    expect(a).toContain("mumbai central");
  });

  it("rebuild: only big cities (1,000+ hotels) of the same country count; Calangute under Goa and Goa Gajah in Bali stay", async () => {
    const three = (code: string, city: string, address: string, lat: number, lng: number, cc = "IN", country = "India") =>
      [0, 1, 2].map((i) => ({ ...at(`${code}-${address}-${i}`, city, address, lat + i * 0.001, lng, code), countryCode: cc, countryName: country }));
    await col("tbohoteldetails").insertMany([
      ...three("103781", "Mahad", "Mumbai Goa Road, Mumbai", 18.08, 73.42),
      ...three("103781", "Mahad", "Kranti Nagar", 18.081, 73.421),
      ...three("119805", "Goa", "Calangute", 15.54, 73.76),
      ...three("119805", "Goa", "Goa Velha", 15.44, 73.88),
      ...three("900100", "Bali", "Goa Gajah", -8.523, 115.287, "ID", "Indonesia"),
    ]);
    await col("tbohoteldetailscities").insertMany([
      { cityCode: "144306", cityName: "Mumbai/Bombay,   Maharashtra", countryCode: "IN", status: "done", storedCount: 2757 },
      { cityCode: "103781", cityName: "Mahad,   Maharashtra", countryCode: "IN", status: "done", storedCount: 7 },
      { cityCode: "119805", cityName: "Goa,   Goa", countryCode: "IN", status: "done", storedCount: 2367 },
      { cityCode: "112868", cityName: "Calangute,   Goa", countryCode: "IN", status: "done", storedCount: 909 },
      { cityCode: "900100", cityName: "Bali", countryCode: "ID", status: "done", storedCount: 5000 },
    ]);
    for (const c of ["103781", "119805", "900100"]) await area.rebuildAreasForCity(c);
    const names = async (cityCode: string) => (await col("tbohotelareas").find({ cityCode }).toArray()).map((r: any) => r.searchName).sort();
    const mahad = await names("103781");
    expect(mahad).not.toContain("mumbai");
    expect(mahad).toContain("mumbai goa road");
    expect(mahad).toContain("kranti nagar");
    expect(await names("119805")).toContain("calangute"); // Calangute has 909 hotels: not a big city
    expect(await names("119805")).toContain("goa velha"); // its own name
    expect(await names("900100")).toContain("goa gajah"); // Goa is in another country
  });
});

describe("'<area> <city>' queries (FU-2)", () => {
  const row = (cityCode: string, cityName: string, name: string, hotelCount: number, lat: number, lng: number) => ({
    key: `${cityCode}|${name.toLowerCase()}`, name, searchName: name.toLowerCase(), words: name.toLowerCase().split(" "), cityCode, cityName,
    countryCode: "IN", hotelCount, location: { type: "Point", coordinates: [lng, lat] }, radiusKm: 2, builtAt: new Date(),
  });
  beforeEach(async () => {
    await col("tbohoteldetailscities").insertMany([
      { cityCode: "111124", cityName: "Bengaluru/Bangalore,   Karnataka", countryCode: "IN", status: "done" },
      { cityCode: "119805", cityName: "Goa,   Goa", countryCode: "IN", status: "done" },
      { cityCode: "112868", cityName: "Calangute,   Goa", countryCode: "IN", status: "done" },
      { cityCode: "144306", cityName: "Mumbai/Bombay,   Maharashtra", countryCode: "IN", status: "done" },
      { cityCode: "128734", cityName: "Navi Mumbai,   Maharashtra", countryCode: "IN", status: "done" },
      { cityCode: "200001", cityName: "London", countryCode: "GB", status: "done" },
      { cityCode: "200002", cityName: "East London", countryCode: "ZA", status: "pending" },
    ]);
    await col("tbohotelareas").insertMany([
      row("119805", "Goa", "Baga", 61, 15.555, 73.75),
      row("112868", "Calangute", "Baga", 72, 15.556, 73.752),
      row("111124", "Bengaluru", "Koramangala", 138, 12.935, 77.624),
      row("144306", "Mumbai", "Andheri East", 285, 19.115, 72.87),
      row("144306", "Mumbai", "Mumbai Central", 10, 18.97, 72.82),
      row("144306", "Mumbai", "Central Avenue", 4, 19.06, 72.83),
      row("128734", "Navi Mumbai", "Vashi", 40, 19.07, 73.0),
      row("200001", "London", "East Ham", 5, 51.53, 0.05),
    ]);
    setSwitch("true");
  });

  it("'baga goa' → Baga in Goa only; 'koramangala bangalore', 'andheri east mumbai' → the area", async () => {
    expect((await area.localAreas("baga goa")).map((a) => `${a.name}/${a.cityName}`)).toEqual(["Baga/Goa"]);
    expect((await area.localAreas("koramangala bangalore")).map((a) => a.name)).toEqual(["Koramangala"]);
    expect((await area.localAreas("koramangala bengaluru")).map((a) => a.name)).toEqual(["Koramangala"]);
    expect((await area.localAreas("andheri east mumbai")).map((a) => a.name)).toEqual(["Andheri East"]);
    expect((await area.localAreas("bombay andheri east")).map((a) => a.name)).toEqual(["Andheri East"]); // city first
    expect((await area.localAreas("vashi navi mumbai")).map((a) => a.name)).toEqual(["Vashi"]); // longest city name
    expect((await area.localAreas("koramangla bangalore")).map((a) => a.name)).toEqual(["Koramangala"]); // typo too
  });

  it("'mumbai central': the area named so first, then the city's other matches", async () => {
    expect((await area.localAreas("mumbai central")).map((a) => a.name)).toEqual(["Mumbai Central", "Central Avenue"]);
  });

  it("a city name alone is never split; a query with no city works as before", async () => {
    for (const q of ["mumbai", "navi mumbai", "goa", "east london", "bangalore"]) expect(await area.splitQueryCity(q)).toBeNull();
    expect(await area.localAreas("east london")).toEqual([]); // not East Ham: East London is a city of its own
    expect((await area.localAreas("mumbai")).map((a) => a.name)).toEqual(["Mumbai Central"]);
    expect((await area.localAreas("baga")).map((a) => a.cityName)).toEqual(["Calangute", "Goa"]);
    expect(await area.splitQueryCity("baga goa")).toEqual({ rest: "baga", codes: ["119805"] });
    expect(await area.splitQueryCity("xy goa")).toBeNull(); // nothing usable left
  });

  it("switch off: '<area> <city>' gives no area either", async () => {
    setSwitch(undefined);
    expect(await area.areaSuggestions("baga goa", { hasLocalResult: false, demo: false })).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
