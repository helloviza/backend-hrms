// services/hotelDetailsSync.test.ts — hotel search Stage 2: the budgeted,
// resumable TBO hotel-details job and the on-demand fill.
//
// Real: the job, its Mongo models, the static-data catalogue models,
// in-memory Mongo. Stubbed: TBO (a fake fetcher serving HotelCodeList and
// HotelDetails from fixtures; the global fetch throws if anything else is
// called), the logger.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
vi.mock("../utils/logger.js", async (orig) => {
  const l = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  return { ...(await orig<any>()), default: l, logger: l };
});

const sync = await import("./hotelDetailsSync.js");
const { AREA_RULES_VERSION } = await import("./hotelAreaSearch.js");
const { TBOHotelDetail, TBOHotelDetailsCity, TBOHotelDetailsSyncRun, TBOHotelDetailsSyncLock } = await import("../models/TBOHotelDetail.js");
const { TBOCity, TBOHotelMaster } = await import("../jobs/static-data-refresh.js");
const { default: SBTHotelBooking } = await import("../models/SBTHotelBooking.js");

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);

// ── TBO fixtures ──
// city code → hotel codes; HotelDetails answers from `details` unless the
// code is in `omit` (TBO leaves it out) or `failCodes` (the call errors).
const tbo = {
  codeList: new Map<string, string[]>(),
  omit: new Set<string>(),
  failAll: false,
  calls: [] as { url: string; body: any }[],
};
const hotelReply = (code: string) => ({
  HotelCode: code,
  HotelName: `Hotel ${code}`,
  Description: "<p>Nice</p>",
  HotelFacilities: ["Wifi", "Pool"],
  Attractions: { "1) ": "Fort", "2) ": "Beach" },
  Images: Array.from({ length: 40 }, (_, i) => `https://img/${code}/${i}.jpg`),
  Address: "1 Road",
  PinCode: "110001",
  CityId: "C1",
  CityName: "City",
  CountryCode: "IN",
  CountryName: "India",
  PhoneNumber: "+91 1",
  Map: "28.6|77.2",
  HotelRating: 4,
  CheckInTime: "2:00 PM",
  CheckOutTime: "12:00 PM",
  RoomDetails: [{ big: "x".repeat(1000) }],
});
const json = (body: any, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const fetcher = async (url: string, init: RequestInit): Promise<Response> => {
  const body = JSON.parse(String(init.body || "{}"));
  tbo.calls.push({ url, body });
  if (tbo.failAll) throw new Error("connect ECONNREFUSED");
  if (url.endsWith("/TBOHotelCodeList")) {
    const codes = tbo.codeList.get(body.CityCode) ?? [];
    return json({ Status: { Code: 200 }, Hotels: codes.map((c) => ({ HotelCode: c, HotelName: `Hotel ${c}`, Latitude: "1", Longitude: "2" })) });
  }
  if (url.endsWith("/HotelDetails")) {
    const codes = String(body.Hotelcodes).split(",");
    return json({ Status: { Code: 200 }, HotelDetails: codes.filter((c) => !tbo.omit.has(c)).map(hotelReply) });
  }
  throw new Error(`unexpected TBO call ${url}`);
};
const detailCalls = () => tbo.calls.filter((c) => c.url.endsWith("/HotelDetails"));
const codeListCalls = () => tbo.calls.filter((c) => c.url.endsWith("/TBOHotelCodeList"));

const masters = (cityCode: string, n: number, prefix = cityCode) =>
  col("tbohotelmasters").insertMany(
    Array.from({ length: n }, (_, i) => ({ hotelCode: `${prefix}-${i}`, hotelName: `H${i}`, cityCode, countryCode: "IN", latitude: "", longitude: "", refreshedAt: new Date() })),
  );
// The static refresh's latest run: masters refreshed since then are the curated cities.
const staticRefreshRan = (at = new Date(Date.now() - 60_000)) =>
  col("tbostaticrefreshlogs").insertOne({ refreshedAt: at, hotelCodesCount: 1, triggeredBy: "cron" });

const setEnv = (o: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

beforeAll(async () => {
  vi.stubGlobal("fetch", async () => { throw new Error("real fetch must not be called"); });
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("hotel-details-sync-test"));
  await Promise.all([(TBOHotelDetail as any).init(), (TBOHotelDetailsCity as any).init(), (TBOCity as any).init(), (TBOHotelMaster as any).init()]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  await Promise.all(["tbohoteldetails", "tbohotelareas", "tbohoteldetailscities", "tbohoteldetailssyncruns", "tbohoteldetailssynclock", "tbohotelmasters", "tbocities", "sbthotelbookings", "tbostaticrefreshlogs"]
    .map((n) => col(n).deleteMany({})));
  tbo.codeList.clear();
  tbo.omit.clear();
  tbo.failAll = false;
  tbo.calls = [];
  await staticRefreshRan();
  setEnv({
    SBT_HOTEL_DETAILS_SYNC_ENABLED: "true",
    SBT_HOTEL_DETAILS_SCOPE: undefined,
    SBT_HOTEL_DETAILS_CITIES_PER_RUN: undefined,
    SBT_HOTEL_DETAILS_MAX_CALLS: undefined,
    SBT_HOTEL_DETAILS_MAX_MINUTES: undefined,
    SBT_HOTEL_DETAILS_ERROR_TOLERANCE: undefined,
  });
});

describe("switch (SBT_HOTEL_DETAILS_SYNC_ENABLED, default OFF)", () => {
  it("off: the run, the admin trigger and the on-demand fill do nothing", async () => {
    setEnv({ SBT_HOTEL_DETAILS_SYNC_ENABLED: undefined });
    await masters("C1", 5);
    expect(await sync.runHotelDetailsSync({ fetcher })).toEqual({ skipped: "off" });
    expect(await sync.startHotelDetailsSyncInBackground()).toEqual({ started: false, reason: "off" });
    expect(await sync.rememberHotelDetails([hotelReply("X1")])).toBe(0);
    expect(tbo.calls).toHaveLength(0);
    expect(await col("tbohoteldetails").countDocuments()).toBe(0);
    expect(await col("tbohoteldetailscities").countDocuments()).toBe(0);
    expect(await col("tbohoteldetailssyncruns").countDocuments()).toBe(0);
  });

  it("anything but 'true' is off", () => {
    for (const v of ["", "1", "yes", "false", "TRUE "]) {
      process.env.SBT_HOTEL_DETAILS_SYNC_ENABLED = v;
      expect(sync.hotelDetailsSyncEnabled()).toBe(v.trim().toLowerCase() === "true");
    }
  });
});

describe("the run", () => {
  it("stores each hotel's static content without rooms, images capped, coordinates as GeoJSON", async () => {
    await masters("C1", 3);
    const r: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r.status).toBe("complete");
    expect(r.hotelsStored).toBe(3);
    const d: any = await col("tbohoteldetails").findOne({ hotelCode: "C1-0" });
    expect(d.description).toBe("<p>Nice</p>");
    expect(d.facilities).toEqual(["Wifi", "Pool"]);
    expect(d.attractions).toEqual(["Fort", "Beach"]);
    expect(d.images).toHaveLength(sync.IMAGE_CAP);
    expect(d.imageCount).toBe(40);
    expect(d.location).toEqual({ type: "Point", coordinates: [77.2, 28.6] });
    expect(d.rating).toBe("4");
    expect(d.source).toBe("sync");
    expect(d.RoomDetails).toBeUndefined();
    expect(JSON.stringify(d)).not.toContain("xxxx");
    // HotelDetails asked without rooms, 10 codes a call
    expect(detailCalls()[0].body).toMatchObject({ IsRoomDetailRequired: false, Language: "en" });
    const city: any = await col("tbohoteldetailscities").findOne({ cityCode: "C1" });
    expect(city).toMatchObject({ status: "done", hotelCount: 3, storedCount: 3, priority: 1 });
  });

  it("booked cities first, then curated; world cities only with scope=world", async () => {
    setEnv({ SBT_HOTEL_DETAILS_CITIES_PER_RUN: "1" });
    await masters("CUR", 2);
    await col("tbocities").insertMany([
      { code: "BKD", name: "Booked Town", searchName: "booked town", countryCode: "AE" },
      { code: "WLD", name: "World Town", searchName: "world town", countryCode: "FR" },
    ]);
    await col("sbthotelbookings").insertOne({ cityCode: "BKD", cityName: "Booked Town", status: "CONFIRMED" });
    tbo.codeList.set("BKD", ["B-1"]);
    tbo.codeList.set("WLD", ["W-1"]);

    await sync.runHotelDetailsSync({ fetcher });
    expect(codeListCalls().map((c) => c.body)).toEqual([{ CityCode: "BKD", CountryCode: "AE" }]); // not in the catalogue → TBO code list
    expect(await col("tbohoteldetails").distinct("hotelCode")).toEqual(["B-1"]);

    await sync.runHotelDetailsSync({ fetcher });
    expect((await col("tbohoteldetails").distinct("hotelCode")).sort()).toEqual(["B-1", "CUR-0", "CUR-1"]);

    const r3: any = await sync.runHotelDetailsSync({ fetcher }); // curated scope: nothing left
    expect(r3.stopReason).toBe("queue-empty");
    expect(await col("tbohoteldetailscities").countDocuments({ cityCode: "WLD" })).toBe(0);

    setEnv({ SBT_HOTEL_DETAILS_SCOPE: "world" });
    await sync.runHotelDetailsSync({ fetcher });
    expect(await col("tbohoteldetails").countDocuments({ hotelCode: "W-1" })).toBe(1);
    expect(await col("tbohoteldetailscities").findOne({ cityCode: "WLD" })).toMatchObject({ priority: 3, status: "done" });
  });

  it("city budget: N cities a run; the next run continues, it never starts again from the top", async () => {
    setEnv({ SBT_HOTEL_DETAILS_CITIES_PER_RUN: "2" });
    for (const c of ["A", "B", "C", "D", "E"]) await masters(c, 1);
    const r1: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r1).toMatchObject({ stopReason: "city-budget", citiesDone: 2 });
    tbo.calls = [];
    await sync.runHotelDetailsSync({ fetcher });
    expect(detailCalls().map((c) => c.body.Hotelcodes)).toEqual(["C-0", "D-0"]);
    tbo.calls = [];
    const r3: any = await sync.runHotelDetailsSync({ fetcher });
    expect(detailCalls().map((c) => c.body.Hotelcodes)).toEqual(["E-0"]);
    expect(r3.stopReason).toBe("queue-empty");
    tbo.calls = [];
    const r4: any = await sync.runHotelDetailsSync({ fetcher }); // all done: no TBO call at all
    expect(r4).toMatchObject({ stopReason: "queue-empty", tboCalls: 0 });
    expect(tbo.calls).toHaveLength(0);
  });

  it("call budget mid-city: what was stored stays; the next run asks only for the rest", async () => {
    setEnv({ SBT_HOTEL_DETAILS_MAX_CALLS: "2" });
    await masters("BIG", 35); // 4 calls of 10
    const r1: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r1).toMatchObject({ stopReason: "call-budget", tboCalls: 2, hotelsStored: 20, citiesDone: 0 });
    expect(await col("tbohoteldetailscities").findOne({ cityCode: "BIG" })).toMatchObject({ status: "pending", storedCount: 20 });

    tbo.calls = [];
    const r2: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r2).toMatchObject({ hotelsSkippedFresh: 20, hotelsStored: 15, citiesDone: 1 });
    const asked = detailCalls().flatMap((c) => String(c.body.Hotelcodes).split(","));
    expect(asked).toHaveLength(15);
    expect(await col("tbohoteldetails").countDocuments()).toBe(35);
  });

  it("time budget ends a run", async () => {
    setEnv({ SBT_HOTEL_DETAILS_MAX_MINUTES: "1" });
    await masters("T", 30);
    const slow = async (url: string, init: RequestInit) => {
      vi.setSystemTime(Date.now() + 61_000); // each call "takes" a minute
      return fetcher(url, init);
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const r: any = await sync.runHotelDetailsSync({ fetcher: slow });
      expect(r.stopReason).toBe("time-budget");
      expect(r.tboCalls).toBeLessThan(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("error tolerance: a city is done when TBO leaves out ≤ 2% of its hotels", async () => {
    await masters("OK", 100);
    tbo.omit.add("OK-7"); // 1 of 100
    const r: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r).toMatchObject({ status: "complete", citiesDone: 1, hotelsMissing: 1 });
    expect(await col("tbohoteldetailscities").findOne({ cityCode: "OK" })).toMatchObject({ status: "done", storedCount: 99 });
  });

  it("over the tolerance: the city fails, waits, and is retried later asking only for the missing hotels", async () => {
    await masters("BAD", 50);
    for (let i = 0; i < 5; i++) tbo.omit.add(`BAD-${i}`); // 10%
    const r: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r).toMatchObject({ status: "partial", citiesFailed: 1 });
    const city: any = await col("tbohoteldetailscities").findOne({ cityCode: "BAD" });
    expect(city).toMatchObject({ status: "failed", attempts: 1 });
    expect(city.retryAfter.getTime()).toBeGreaterThan(Date.now() + 5 * 3_600_000);

    tbo.calls = [];
    expect(await sync.runHotelDetailsSync({ fetcher })).toMatchObject({ stopReason: "queue-empty", tboCalls: 0 }); // waiting

    await col("tbohoteldetailscities").updateOne({ cityCode: "BAD" }, { $set: { retryAfter: new Date(Date.now() - 1000) } });
    tbo.omit.clear();
    const r3: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r3).toMatchObject({ citiesDone: 1, hotelsSkippedFresh: 45, hotelsStored: 5 });
  });

  it("TBO down: stops after 5 failed calls in a row instead of using the whole budget", async () => {
    setEnv({ SBT_HOTEL_DETAILS_CITIES_PER_RUN: "50" });
    for (const c of ["P", "Q", "R"]) await masters(c, 100);
    tbo.failAll = true;
    const r: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r).toMatchObject({ status: "failed", stopReason: "tbo-errors" });
    expect(r.tboCalls).toBeLessThanOrEqual(6 * 3); // ≤ 6 batches × 3 attempts
    expect(await col("tbohoteldetails").countDocuments()).toBe(0);
  }, 60_000);

  it("one run at a time (lock across instances); a stale lease is taken over", async () => {
    await masters("L", 1);
    await col("tbohoteldetailssynclock").insertOne({ _id: "lock" as any, runId: "other", lockedUntil: new Date(Date.now() + 60_000) });
    expect(await sync.runHotelDetailsSync({ fetcher })).toEqual({ skipped: "busy" });
    expect(await sync.startHotelDetailsSyncInBackground()).toEqual({ started: false, reason: "busy" });
    expect(tbo.calls).toHaveLength(0);

    await col("tbohoteldetailssynclock").updateOne({ _id: "lock" as any }, { $set: { lockedUntil: new Date(Date.now() - 1) } });
    const r: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r.status).toBe("complete");
    const lock: any = await col("tbohoteldetailssynclock").findOne({ _id: "lock" as any });
    expect(lock.lockedUntil).toBeNull(); // released
  });

  it("a done city is not asked again until the 15-day refresh is due", async () => {
    await masters("F", 2);
    tbo.codeList.set("F", ["F-0", "F-1"]); // by day 16 the catalogue codes are stale too
    await sync.runHotelDetailsSync({ fetcher });
    tbo.calls = [];
    const in14 = new Date(Date.now() + 14 * 86_400_000);
    expect(await sync.runHotelDetailsSync({ fetcher, now: in14 })).toMatchObject({ tboCalls: 0 });
    const in16 = new Date(Date.now() + 16 * 86_400_000);
    const r: any = await sync.runHotelDetailsSync({ fetcher, now: in16 });
    expect(r).toMatchObject({ citiesDone: 1, hotelsStored: 2 });
  });

  it("logs every run", async () => {
    await masters("G", 1);
    await sync.runHotelDetailsSync({ fetcher, triggeredBy: "manual" });
    const run: any = await col("tbohoteldetailssyncruns").findOne({});
    expect(run).toMatchObject({ triggeredBy: "manual", scope: "india", status: "complete", hotelsStored: 1, tboCalls: 1 });
    expect(run.finishedAt).toBeInstanceOf(Date);
  });
});

describe("areas (Stage 3): built when a city completes", () => {
  it("a done city gets its areas rebuilt and areasBuiltAt stamped", async () => {
    await masters("C1", 3);
    await col("tbohotelareas").insertOne({ key: "C1|stale", cityCode: "C1", searchName: "stale", words: ["stale"], builtAt: new Date(0) });
    await sync.runHotelDetailsSync({ fetcher });
    const city: any = await col("tbohoteldetailscities").findOne({ cityCode: "C1" });
    expect(city.status).toBe("done");
    expect(city.areasBuiltAt).toBeInstanceOf(Date);
    // the fixture's addresses ("1 Road") name no area: the stale row is gone
    expect(await col("tbohotelareas").countDocuments({ cityCode: "C1" })).toBe(0);
  });

  it("cities done before Stage 3 are caught up at the end of a run", async () => {
    await col("tbohoteldetailscities").insertOne({ cityCode: "OLD", status: "done", doneAt: new Date(), priority: 9 });
    await col("tbohoteldetails").insertMany(["5th Block, Koramangala", "Koramangala 80 Feet Road", "Koramangala 1st Block"].map((address, i) => ({
      hotelCode: `O${i}`, cityCode: "OLD", cityName: "Bangalore", countryName: "India", countryCode: "IN", address,
      location: { type: "Point", coordinates: [77.62 + i * 0.001, 12.93] },
    })));
    await sync.runHotelDetailsSync({ fetcher });
    expect((await col("tbohoteldetailscities").findOne({ cityCode: "OLD" }) as any).areasBuiltAt).toBeInstanceOf(Date);
    expect(await col("tbohotelareas").distinct("searchName", { cityCode: "OLD" })).toEqual(["koramangala"]);
  });

  const oldRulesCity = async (cityCode: string, areasVersion: number) => {
    const doneAt = new Date(Date.now() - 3_600_000);
    await col("tbohoteldetailscities").insertOne({
      cityCode, cityName: "Bengaluru/Bangalore,   Karnataka", status: "done", doneAt, priority: 9,
      areasBuiltAt: new Date(), areasVersion,
    });
    await col("tbohoteldetails").insertMany(["27th Main, HSR Layout", "HSR Layout Sector 2", "HSR Layout, 560102"].map((address, i) => ({
      hotelCode: `${cityCode}-${i}`, cityCode, cityName: i ? "Bangalore" : "Anekal", countryName: "India", countryCode: "IN", address,
      location: { type: "Point", coordinates: [77.638 + i * 0.001, 12.912] },
    })));
  };

  it("areas built under older rules are due again; the rebuild needs no TBO call and works with the details switch off", async () => {
    setEnv({ SBT_HOTEL_DETAILS_SYNC_ENABLED: undefined });
    await oldRulesCity("OLDRULES", AREA_RULES_VERSION - 1);
    await oldRulesCity("CURRENT", AREA_RULES_VERSION);
    expect(await sync.areasDueCount()).toBe(1);

    const r: any = await sync.rebuildStaleAreas();
    expect(r).toMatchObject({ cities: 1, rebuilt: 1, errorCount: 0 });
    expect(tbo.calls).toHaveLength(0);
    expect(await sync.areasDueCount()).toBe(0);
    const city: any = await col("tbohoteldetailscities").findOne({ cityCode: "OLDRULES" });
    expect(city.areasVersion).toBe(AREA_RULES_VERSION);
    const rows = await col("tbohotelareas").find({ cityCode: "OLDRULES" }).toArray();
    expect(rows.map((a) => [a.name, a.cityName])).toEqual([["HSR Layout", "Bengaluru"]]);
    expect(await col("tbohotelareas").countDocuments({ cityCode: "CURRENT" })).toBe(0); // not due: untouched
    const lock: any = await col("tbohoteldetailssynclock").findOne({ _id: "lock" as any });
    expect(lock.lockedUntil).toBeNull(); // released
  });

  it("never alongside a details run: the lock is held → skipped, nothing rebuilt", async () => {
    await oldRulesCity("OLDRULES", 0);
    await col("tbohoteldetailssynclock").insertOne({ _id: "lock" as any, runId: "details-run", lockedUntil: new Date(Date.now() + 60_000) });
    expect(await sync.rebuildStaleAreas()).toEqual({ skipped: "busy" });
    expect(await sync.startAreasRebuildInBackground()).toEqual({ started: false, reason: "busy", due: 1 });
    expect(await col("tbohotelareas").countDocuments({})).toBe(0);
    expect((await sync.areasRebuildStatus()).due).toBe(1);
  });

  it("the nightly catch-up also picks up cities built under older rules", async () => {
    await oldRulesCity("OLDRULES", 1);
    await sync.runHotelDetailsSync({ fetcher });
    expect((await col("tbohoteldetailscities").findOne({ cityCode: "OLDRULES" }) as any).areasVersion).toBe(AREA_RULES_VERSION);
  });
});

describe("scope (SBT_HOTEL_DETAILS_SCOPE, default india)", () => {
  beforeEach(async () => {
    await col("tbocities").insertMany([
      { code: "IN-SMALL", name: "Small Town", countryCode: "IN" },
      { code: "FR-X", name: "Lyon", countryCode: "FR" },
    ]);
    tbo.codeList.set("IN-SMALL", ["S-1"]);
    tbo.codeList.set("FR-X", ["X-1"]);
  });

  it("india (default): booked + curated + every Indian city, not the rest of the world", async () => {
    expect(sync.hotelDetailsSyncSettings().scope).toBe("india");
    await masters("CUR", 1);
    await sync.runHotelDetailsSync({ fetcher });
    const codes = (await col("tbohoteldetails").distinct("hotelCode")).sort();
    expect(codes).toEqual(["CUR-0", "S-1"]);
    expect(await col("tbohoteldetailscities").findOne({ cityCode: "IN-SMALL" })).toMatchObject({ priority: 2, status: "done" });
    expect(await col("tbohoteldetailscities").countDocuments({ cityCode: "FR-X" })).toBe(0);
  });

  it("curated: Indian cities outside the curated list wait (marked out of scope, kept)", async () => {
    await sync.runHotelDetailsSync({ fetcher }); // india: queues IN-SMALL
    await col("tbohoteldetailscities").updateOne({ cityCode: "IN-SMALL" }, { $set: { doneAt: null, status: "pending" } });
    setEnv({ SBT_HOTEL_DETAILS_SCOPE: "curated" });
    tbo.calls = [];
    await sync.runHotelDetailsSync({ fetcher });
    expect(codeListCalls()).toHaveLength(0);
    expect(await col("tbohoteldetailscities").findOne({ cityCode: "IN-SMALL" })).toMatchObject({ priority: 9 });
  });

  it("curated = the static refresh's latest run, not every city the MR !120 job put in tbohotelmasters", async () => {
    await masters("REAL", 1);
    await col("tbohotelmasters").insertOne({ hotelCode: "OLD-1", cityCode: "OLDWORLD", countryCode: "BR", refreshedAt: new Date(Date.now() - 9 * 86_400_000) });
    // a queue row left by the first Stage 2 deploy, from those masters
    await col("tbohoteldetailscities").insertOne({ cityCode: "OLDWORLD", countryCode: "BR", priority: 1, status: "pending", doneAt: null, retryAfter: null, attempts: 0 });
    await sync.runHotelDetailsSync({ fetcher });
    expect(await col("tbohoteldetails").countDocuments({ hotelCode: "OLD-1" })).toBe(0);
    expect(await col("tbohoteldetailscities").findOne({ cityCode: "OLDWORLD" })).toMatchObject({ priority: 9, status: "pending" });
    expect(await col("tbohoteldetailscities").findOne({ cityCode: "REAL" })).toMatchObject({ priority: 1, status: "done" });
  });

  it("catalogue codes older than 15 days are not trusted: TBO's code list is asked", async () => {
    await col("tbohotelmasters").insertOne({ hotelCode: "STALE-1", cityCode: "IN-SMALL", countryCode: "IN", refreshedAt: new Date(Date.now() - 20 * 86_400_000) });
    await sync.runHotelDetailsSync({ fetcher });
    expect(codeListCalls().map((c) => c.body.CityCode)).toContain("IN-SMALL");
    expect(await col("tbohoteldetails").countDocuments({ hotelCode: "S-1" })).toBe(1);
  });
});

describe("rows written by the MR !120 job", () => {
  it("are fetched again and overwritten: old field names dropped, search fields written", async () => {
    setEnv({ SBT_HOTEL_DETAILS_SCOPE: "curated" });
    await masters("MR", 1);
    await col("tbohoteldetails").insertOne({
      hotelCode: "MR-0", hotelName: "Old", hotelFacilities: "Wifi, Pool", phoneNumber: "1", hotelRating: "3",
      cityId: "MR", map: "1|2", faxNumber: "", refreshedAt: new Date(Date.now() - 86_400_000), locality: "",
      attractions: "[object Object]", countryCode: "in", searchName: "old", localitySearchName: "old",
    });
    const r: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r).toMatchObject({ hotelsSkippedFresh: 0, hotelsStored: 1 });
    const d: any = await col("tbohoteldetails").findOne({ hotelCode: "MR-0" });
    for (const k of sync.LEGACY_FIELDS) expect(d).not.toHaveProperty(k);
    expect(d).toMatchObject({
      hotelName: "Hotel MR-0", countryCode: "IN", attractions: ["Fort", "Beach"], facilities: ["Wifi", "Pool"],
      searchName: "hotel mr 0", localitySearchName: "1 road city india", source: "sync",
    });
  });

  it("the on-demand fill writes the same shape", async () => {
    await sync.rememberHotelDetails([{ ...hotelReply("OD9"), CountryCode: "in" }]);
    const d: any = await col("tbohoteldetails").findOne({ hotelCode: "OD9" });
    expect(d).toMatchObject({ countryCode: "IN", searchName: "hotel od9", localitySearchName: "1 road city india" });
  });
});

describe("on-demand fill (rememberHotelDetails)", () => {
  it("stores a hotel opened for the first time, from the reply already fetched", async () => {
    expect(await sync.rememberHotelDetails([hotelReply("OD1")])).toBe(1);
    const d: any = await col("tbohoteldetails").findOne({ hotelCode: "OD1" });
    expect(d).toMatchObject({ source: "on-demand", cityCode: "C1", countryCode: "IN" });
    expect(d.RoomDetails).toBeUndefined();
    expect(tbo.calls).toHaveLength(0);
  });

  it("leaves a fresh stored hotel alone; replaces a stale one", async () => {
    await sync.rememberHotelDetails([hotelReply("OD2")]);
    const first: any = await col("tbohoteldetails").findOne({ hotelCode: "OD2" });
    expect(await sync.rememberHotelDetails([{ ...hotelReply("OD2"), Description: "changed" }])).toBe(0);
    expect((await col("tbohoteldetails").findOne({ hotelCode: "OD2" }) as any).description).toBe(first.description);

    await col("tbohoteldetails").updateOne({ hotelCode: "OD2" }, { $set: { fetchedAt: new Date(Date.now() - 20 * 86_400_000) } });
    expect(await sync.rememberHotelDetails([{ ...hotelReply("OD2"), Description: "changed" }])).toBe(1);
    expect((await col("tbohoteldetails").findOne({ hotelCode: "OD2" }) as any).description).toBe("changed");
  });

  it("never throws on junk", async () => {
    expect(await sync.rememberHotelDetails(null as any)).toBe(0);
    expect(await sync.rememberHotelDetails([{}, null] as any)).toBe(0);
  });

  it("a hotel filled on demand is skipped by the job", async () => {
    await masters("M", 2);
    await sync.rememberHotelDetails([hotelReply("M-0")]);
    const r: any = await sync.runHotelDetailsSync({ fetcher });
    expect(r).toMatchObject({ hotelsSkippedFresh: 1, hotelsStored: 1 });
    expect(detailCalls().map((c) => c.body.Hotelcodes)).toEqual(["M-1"]);
  });
});

describe("geoPoint", () => {
  it("drops missing, out-of-range and 0,0 coordinates", () => {
    expect(sync.geoPoint("12.5", "77.1")).toEqual({ type: "Point", coordinates: [77.1, 12.5] });
    expect(sync.geoPoint("", "77")).toBeNull();
    expect(sync.geoPoint("0", "0")).toBeNull();
    expect(sync.geoPoint("95", "10")).toBeNull();
    expect(sync.geoPoint("abc", "10")).toBeNull();
  });
});

describe("status / estimate (read-only)", () => {
  it("works with the switch off and writes nothing", async () => {
    setEnv({ SBT_HOTEL_DETAILS_SYNC_ENABLED: undefined });
    await masters("S", 40);
    await col("tbocities").insertMany([{ code: "S", name: "S", countryCode: "IN" }, { code: "W", name: "W", countryCode: "FR" }]);
    const s: any = await sync.hotelDetailsSyncStatus();
    expect(s.enabled).toBe(false);
    expect(s.estimate.curated).toMatchObject({ hotels: 40, cities: 1, tboCalls: 4 });
    expect(s.estimate.india).toMatchObject({ hotels: 40, cities: 1, citiesWithHotelCodes: 1, codeListCalls: 0 });
    expect(s.estimate.world.cities).toBe(2);
    expect(s.estimate.bytesPerHotel).toEqual(sync.EST_BYTES_PER_HOTEL);
    expect(await col("tbohoteldetailscities").countDocuments()).toBe(0);
    expect(await col("tbohoteldetailssynclock").countDocuments()).toBe(0);
  });
});
