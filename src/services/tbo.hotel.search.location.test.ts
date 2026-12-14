import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { TBO_URLS } from "../config/tboUrls.js";

process.env.NODE_ENV = "test";

const state = vi.hoisted(() => ({ requests: [] as any[] }));

vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {} }));
vi.mock("./tbo.hotel.shared.js", () => ({
  hotelAuthHeader: () => "Basic test",
  hotelNameIndex: [],
  validatePaxRooms: () => null,
  normalizeRoom: (room: any) => room,
  chunk: (items: any[], size: number) => {
    const chunks: any[][] = [];
    for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
    return chunks;
  },
  fetchCityList: vi.fn(),
  fetchHotelCodeList: vi.fn(),
}));
vi.mock("./sbtMargin.js", () => ({
  resolveMargin: vi.fn(async () => ({ pct: 0 })),
  hotelCountries: vi.fn(async (codes: string[]) => new Map(codes.map((code) => [code, "IN"]))),
  isInternationalCountry: vi.fn(() => false),
}));

import { TBOCity, TBOHotelDetail, TBOHotelMaster } from "../jobs/static-data-refresh.js";
import { searchHotels } from "./tbo.hotel.search.service.js";

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("hotel-location-search-test"));
  await Promise.all([
    (TBOCity as any).init(),
    (TBOHotelDetail as any).init(),
    (TBOHotelMaster as any).init(),
  ]);
}, 120_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  state.requests.length = 0;
  await Promise.all([
    (TBOCity as any).deleteMany({}),
    (TBOHotelDetail as any).deleteMany({}),
    (TBOHotelMaster as any).deleteMany({}),
  ]);
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    if (String(url) !== TBO_URLS.SEARCH) throw new Error(`Unexpected request: ${url}`);
    const payload = JSON.parse(String(init?.body || "{}"));
    state.requests.push(payload);
    return new Response(JSON.stringify({
      ResponseStatus: 1,
      HotelResult: String(payload.HotelCodes).split(",").map((HotelCode) => ({
        HotelCode,
        HotelName: "Supplier hotel name",
        Address: "Supplier address",
        Latitude: "0",
        Longitude: "0",
        Rooms: [{ TotalFare: 5000 }],
      })),
    }));
  });
});

describe("nearby hotel search candidates", () => {
  it("uses nearby hotel details from the local database before requesting live rates", async () => {
    await (TBOHotelDetail as any).create([
      {
        hotelCode: "NEAR",
        hotelName: "Local hotel",
        address: "Bandra West, Mumbai",
        cityName: "Mumbai",
        countryName: "India",
        countryCode: "IN",
        hotelRating: "FiveStar",
        description: "Local database description",
        hotelFacilities: "Pool, Gym",
        images: ["https://images.test/near.jpg"],
        locality: "Bandra West",
        location: { type: "Point", coordinates: [72.878, 19.078] },
      },
      {
        hotelCode: "FAR",
        hotelName: "Distant hotel",
        address: "Pune",
        cityName: "Pune",
        countryName: "India",
        countryCode: "IN",
        location: { type: "Point", coordinates: [73.8567, 18.5204] },
      },
    ]);

    const result = await searchHotels({
      CheckIn: "2027-03-12",
      CheckOut: "2027-03-14",
      LocationSearch: {
        SearchType: "Nearby",
        LocationName: "Bandra West",
        Latitude: 19.076,
        Longitude: 72.8777,
        RadiusKm: 10,
      },
    });

    expect(result.ok).toBe(true);
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0].HotelCodes).toBe("NEAR");
    if (result.ok) {
      expect(result.hotels).toMatchObject([
        {
          HotelCode: "NEAR",
          HotelName: "Local hotel",
          Address: "Bandra West, Mumbai",
          Description: "Local database description",
          HotelFacilities: ["Pool", "Gym"],
          Images: ["https://images.test/near.jpg"],
          Locality: "Bandra West",
          Rooms: [{ TotalFare: 5000 }],
        },
      ]);
    }
  });

  it("uses local city and detail records, then adds live prices without a live city-list request", async () => {
    const shared = await import("./tbo.hotel.shared.js");
    const cityList = vi.mocked(shared.fetchCityList);
    cityList.mockClear();
    await (TBOCity as any).create({
      code: "DELHI1",
      name: "Delhi",
      searchName: "delhi",
      countryCode: "IN",
    });
    await (TBOHotelMaster as any).create({
      hotelCode: "LOCAL1",
      hotelName: "Master hotel name",
      cityCode: "DELHI1",
      countryCode: "IN",
      rating: "FourStar",
      searchName: "master hotel name",
    });
    await (TBOHotelDetail as any).create({
      hotelCode: "LOCAL1",
      hotelName: "Full local hotel name",
      description: "Loaded from Mongo",
      hotelFacilities: "WiFi, Restaurant",
      images: ["https://images.test/local1.jpg"],
      locality: "Nehru Enclave",
      address: "Nehru Enclave, Delhi",
      cityName: "Delhi",
      countryName: "India",
      countryCode: "IN",
    });

    const result = await searchHotels({
      CityCode: "DELHI1",
      CityName: "Delhi",
      CountryCode: "IN",
      CheckIn: "2027-03-12",
      CheckOut: "2027-03-14",
    });

    expect(result.ok).toBe(true);
    expect(cityList).not.toHaveBeenCalled();
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0].HotelCodes).toBe("LOCAL1");
    if (result.ok) {
      expect(result.hotels).toMatchObject([{
        HotelCode: "LOCAL1",
        HotelName: "Full local hotel name",
        Description: "Loaded from Mongo",
        HotelFacilities: ["WiFi", "Restaurant"],
        Images: ["https://images.test/local1.jpg"],
        Locality: "Nehru Enclave",
        Rooms: [{ TotalFare: 5000 }],
      }]);
    }
  });

  it("does not call TBO when the local database has no hotels in the requested radius", async () => {
    const result = await searchHotels({
      CheckIn: "2027-03-12",
      CheckOut: "2027-03-14",
      LocationSearch: {
        SearchType: "Nearby",
        LocationName: "Remote area",
        Latitude: 40.7128,
        Longitude: -74.006,
        RadiusKm: 10,
      },
    });

    expect(result).toMatchObject({ ok: true, hotels: [], totalBatches: 0 });
    expect(state.requests).toEqual([]);
  });
});
