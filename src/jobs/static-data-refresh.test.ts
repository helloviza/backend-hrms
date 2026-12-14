import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { TBO_URLS } from "../config/tboUrls.js";

process.env.NODE_ENV = "test";

let mongod: MongoMemoryServer;
const calls: Array<{ url: string; body: any }> = [];
const failDetailBatchContaining = new Set<string>();
const transientDetailFailures = new Map<string, number>();
const noHotelsForCity = new Set<string>();

vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {} }));
vi.mock("../services/tbo.hotel.shared.js", () => ({
  hotelStaticAuthHeader: () => "Basic test",
}));

const hotelsForCity = (cityCode: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    HotelCode: `${cityCode}-H${index + 1}`,
    HotelName: `Hotel ${cityCode}-${index + 1}`,
    Latitude: "19.07",
    Longitude: "72.87",
    HotelRating: "4",
    Address: "Test address",
  }));

const collection = (name: string) => mongoose.connection.collection(name);
const scriptedFetch = (url: string, init: RequestInit) => fetch(url, init);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("static-data-refresh-test"));
  vi.stubGlobal("fetch", async (url: any, init?: any) => {
    const urlString = String(url);
    const body = JSON.parse(String(init?.body || "{}"));
    calls.push({ url: urlString, body });

    if (urlString === TBO_URLS.COUNTRY_LIST) {
      return new Response(JSON.stringify({ CountryList: [{ Code: "ZZ", Name: "Testland" }] }));
    }
    if (urlString.startsWith(TBO_URLS.CITY_LIST)) {
      return new Response(JSON.stringify({
        Status: { Code: 200 },
        CityList: [{ Code: "C1", Name: "First City" }, { Code: "C2", Name: "Second City" }],
      }));
    }
    if (urlString === TBO_URLS.TBO_HOTEL_CODE_LIST) {
      if (noHotelsForCity.has(body.CityCode)) {
        return new Response(JSON.stringify({
          Status: { Code: 500, Description: "No Hotels Found" },
        }));
      }
      const hotels = body.CityCode === "C1" ? hotelsForCity("C1", 11) : hotelsForCity("C2", 2);
      return new Response(JSON.stringify({ Hotels: hotels }));
    }
    if (urlString === TBO_URLS.HOTEL_DETAILS) {
      const codes = String(body.Hotelcodes).split(",");
      const failedCode = codes.find((code) => (transientDetailFailures.get(code) ?? 0) > 0);
      if (failedCode) {
        transientDetailFailures.set(failedCode, transientDetailFailures.get(failedCode)! - 1);
        return new Response("<html><body>502 Bad Gateway</body></html>", { status: 502 });
      }
      if (codes.some((code) => failDetailBatchContaining.has(code))) {
        throw new Error("temporary HotelDetails failure");
      }
      return new Response(JSON.stringify({
        Status: { Code: 200 },
        HotelDetails: codes.map((HotelCode) => ({
          HotelCode,
          HotelName: `Full ${HotelCode}`,
          Locality: HotelCode === "C1-H1" ? "" : "Bandra West",
          Address: "Bandra West, Mumbai",
          Map: HotelCode === "C1-H1" ? "" : "19.07|72.87",
          Description: `Description for ${HotelCode}`,
          HotelFacilities: ["Pool", "Gym"],
          Images: [{ Url: `https://images.test/${HotelCode}.jpg` }],
        })),
      }));
    }
    return new Response("{}", { status: 404 });
  });
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  calls.length = 0;
  failDetailBatchContaining.clear();
  transientDetailFailures.clear();
  noHotelsForCity.clear();
  await Promise.all([
    collection("tbocountries").deleteMany({}),
    collection("tbocities").deleteMany({}),
    collection("tbohotelmasters").deleteMany({}),
    collection("tbohoteldetails").deleteMany({}),
    collection("tbostaticrefreshlogs").deleteMany({}),
    collection("tbostaticrefreshprogresses").deleteMany({}),
  ]);
});

describe("static data hotel detail refresh", () => {
  it("handles a prematurely closed upstream response as a retryable request error", async () => {
    const { fetchStaticData } = await import("./static-data-refresh.js");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Length": "64" });
      res.write('{"Status":');
      res.socket?.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test HTTP server did not start");

    try {
      await expect(fetchStaticData(`http://127.0.0.1:${address.port}`, { method: "GET" }))
        .rejects.toThrow();
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => err ? reject(err) : resolve()),
      );
    }
  });

  it("syncs details for hotels in every city with small requests and immediate persistence", async () => {
    const { runStaticDataRefresh } = await import("./static-data-refresh.js");
    calls.length = 0;

    const result = await runStaticDataRefresh("manual", scriptedFetch);

    expect(result.hotelCodesCount).toBe(13);
    expect(result.hotelDetailsCount).toBe(13);
    expect(result.refreshStatus).toBe("complete");
    expect(result.errors).toEqual([]);
    expect(calls.filter((call) => call.url === TBO_URLS.TBO_HOTEL_CODE_LIST)
      .map((call) => call.body.CityCode).sort()).toEqual(["C1", "C2"]);

    const detailCalls = calls.filter((call) => call.url === TBO_URLS.HOTEL_DETAILS);
    expect(detailCalls.map((call) => call.body.Hotelcodes.split(",").length).sort((a, b) => a - b))
      .toEqual([1, 2, 10]);
    expect(detailCalls.every((call) => call.body.IsRoomDetailRequired === false)).toBe(true);

    expect(await collection("tbohotelmasters").countDocuments()).toBe(13);
    expect(await collection("tbohoteldetails").countDocuments()).toBe(13);
    const savedHotel = await collection("tbohoteldetails").findOne({ hotelCode: "C1-H1" });
    expect(savedHotel).toMatchObject({
      description: "Description for C1-H1",
      hotelFacilities: "Pool, Gym",
      images: ["https://images.test/C1-H1.jpg"],
      locality: "",
      localitySearchName: "bandra west mumbai first city testland",
      location: { type: "Point", coordinates: [72.87, 19.07] },
      cityId: "C1",
      cityName: "First City",
      countryCode: "ZZ",
    });

    const { searchHotelCatalog } = await import("../services/hotelCatalogSearch.js");
    const localitySearch = await searchHotelCatalog(
      "Bandra West Mumbai First City Testland",
      { priorityCode: "ZZ", cityCap: 10, hotelCap: 8 },
    );
    expect(localitySearch.hotels).toContainEqual(expect.objectContaining({
      hotelCode: "C1-H1",
      locality: "",
      cityName: "First City",
      countryName: "Testland",
    }));
  }, 120_000);

  it("continues after a failed details batch and records the error", async () => {
    const { runStaticDataRefresh } = await import("./static-data-refresh.js");
    calls.length = 0;
    failDetailBatchContaining.add("C1-H1");

    const result = await runStaticDataRefresh("manual", scriptedFetch);

    expect(result.hotelDetailsCount).toBe(3);
    expect(result.refreshStatus).toBe("partial");
    expect(result.errors).toHaveLength(1);
    expect(await collection("tbohoteldetails").countDocuments()).toBe(3);
    expect(await collection("tbohoteldetails").findOne({ hotelCode: "C1-H11" })).not.toBeNull();
    expect(await collection("tbohoteldetails").findOne({ hotelCode: "C2-H1" })).not.toBeNull();
    expect(await collection("tbohoteldetails").findOne({ hotelCode: "C1-H1" })).toBeNull();
  }, 120_000);

  it("treats TBO's No Hotels Found response as an empty completed city", async () => {
    const { runStaticDataRefresh } = await import("./static-data-refresh.js");
    noHotelsForCity.add("C1");

    const result = await runStaticDataRefresh("manual", scriptedFetch);

    expect(result.refreshStatus).toBe("complete");
    expect(result.errors).toEqual([]);
    expect(await collection("tbohotelmasters").countDocuments({ cityCode: "C1" })).toBe(0);
    expect(await collection("tbohotelmasters").countDocuments({ cityCode: "C2" })).toBe(2);
    expect(await collection("tbostaticrefreshprogresses").countDocuments({ cityCode: "C1" })).toBe(1);
  }, 120_000);

  it("retries a transient HotelDetails 502 and saves the batch", async () => {
    const { runStaticDataRefresh } = await import("./static-data-refresh.js");
    transientDetailFailures.set("C1-H1", 1);

    const result = await runStaticDataRefresh("manual", scriptedFetch);

    expect(result.refreshStatus).toBe("complete");
    expect(result.errors).toEqual([]);
    expect(await collection("tbohoteldetails").countDocuments()).toBe(13);
    expect(calls.filter((call) => call.url === TBO_URLS.HOTEL_DETAILS)).toHaveLength(4);
  }, 120_000);

  it("runs the all-city seed when countries exist but the new catalog version is absent", async () => {
    const { seedStaticDataIfEmpty } = await import("./static-data-refresh.js");
    calls.length = 0;
    await collection("tbocountries").insertOne({ code: "OLD", name: "Existing country" });
    await collection("tbohoteldetails").insertOne({
      hotelCode: "OLD-HOTEL",
      hotelName: "Previously indexed hotel",
    });

    await seedStaticDataIfEmpty(scriptedFetch);

    expect(calls.some((call) => call.url === TBO_URLS.COUNTRY_LIST)).toBe(true);
    expect(await collection("tbostaticrefreshlogs").countDocuments({
      hotelCatalogVersion: "all-cities-v4",
      refreshStatus: "complete",
    })).toBe(1);
  }, 120_000);

  it("resumes a partial seed without re-fetching cities already completed", async () => {
    const { seedStaticDataIfEmpty } = await import("./static-data-refresh.js");
    failDetailBatchContaining.add("C1-H1");

    await seedStaticDataIfEmpty(scriptedFetch);
    expect(await collection("tbostaticrefreshprogresses").countDocuments({ cityCode: "C2" })).toBe(1);
    expect(await collection("tbostaticrefreshprogresses").countDocuments({ cityCode: "C1" })).toBe(0);

    calls.length = 0;
    failDetailBatchContaining.clear();
    await seedStaticDataIfEmpty(scriptedFetch);

    expect(calls.filter((call) => call.url === TBO_URLS.TBO_HOTEL_CODE_LIST)
      .map((call) => call.body.CityCode)).toEqual(["C1"]);
    expect(await collection("tbohotelmasters").countDocuments()).toBe(13);
    expect(await collection("tbohoteldetails").countDocuments()).toBe(13);
    expect(await collection("tbostaticrefreshlogs").countDocuments({
      hotelCatalogVersion: "all-cities-v4",
      refreshStatus: "complete",
    })).toBe(1);
  }, 120_000);
});
