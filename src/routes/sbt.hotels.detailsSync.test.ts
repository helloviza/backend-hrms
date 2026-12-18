// routes/sbt.hotels.detailsSync.test.ts — hotel search Stage 2 routes:
//   POST /admin/hotel-details-sync  → 202 (runs in the background) / 409
//   GET  /admin/hotel-details-sync  → status + estimate, read-only
//   GET  /details                   → unchanged reply; stores the hotel when
//                                     the switch is on (no extra TBO call)
//
// Real: sbt.hotels router, services/hotelDetailsSync.ts, in-memory Mongo.
// Stubbed: auth (header), platform-admin gate (header), TBO HotelDetails
// fetch (services/tbo.hotel.details.service.ts), the sync's TBO fetch (the
// global fetch, which must not be reached on these paths).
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
    req.user = { sub: "u1", email: "u1@test", roles: ["ADMIN"] };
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
vi.mock("../middleware/requirePlatformAdmin.js", async (orig) => ({
  ...(await orig<any>()),
  requirePlatformAdmin: (req: any, res: any, next: any) =>
    req.headers["x-test-platform"] === "yes" ? next() : res.status(403).json({ error: "Forbidden" }),
}));
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));
const details = vi.hoisted(() => ({ reply: null as any, calls: 0 }));
vi.mock("../services/tbo.hotel.details.service.js", async (orig) => ({
  ...(await orig<any>()),
  fetchHotelDetails: async () => {
    details.calls++;
    return details.reply;
  },
}));

const { default: hotelsRouter } = await import("./sbt.hotels.js");
const { TBOHotelDetail } = await import("../models/TBOHotelDetail.js");

const app = express();
app.use(express.json());
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const tboHotel = {
  HotelCode: "777", HotelName: "Sea View", Description: "d", HotelFacilities: ["Wifi"], Images: ["https://i/1.jpg"],
  Address: "Beach Rd", CityId: "130443", CityName: "Delhi", CountryCode: "IN", CountryName: "India",
  Map: "28.6|77.2", HotelRating: 3, RoomDetails: [{ RoomName: "Deluxe" }],
};
const waitFor = async (fn: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
};

beforeAll(async () => {
  vi.stubGlobal("fetch", async () => { throw new Error("real fetch must not be called"); });
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-hotel-details-sync-routes"));
  await (TBOHotelDetail as any).init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  await Promise.all(["tbohoteldetails", "tbohoteldetailscities", "tbohoteldetailssyncruns", "tbohoteldetailssynclock", "tbohotelmasters"]
    .map((n) => col(n).deleteMany({})));
  delete process.env.SBT_HOTEL_DETAILS_SYNC_ENABLED;
  details.reply = { Status: { Code: 200 }, HotelDetails: [structuredClone(tboHotel)] };
  details.calls = 0;
});

describe("POST /admin/hotel-details-sync", () => {
  it("platform admins only", async () => {
    const r = await request(app).post("/api/sbt/hotels/admin/hotel-details-sync");
    expect(r.status).toBe(403);
  });

  it("409 while the switch is off; nothing runs", async () => {
    const r = await request(app).post("/api/sbt/hotels/admin/hotel-details-sync").set("x-test-platform", "yes");
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ started: false, reason: "off" });
    expect(await col("tbohoteldetailssyncruns").countDocuments()).toBe(0);
  });

  it("202 at once when on; the run finishes in the background", async () => {
    process.env.SBT_HOTEL_DETAILS_SYNC_ENABLED = "true";
    // One TBO call allowed; the stubbed global fetch fails it, so the
    // background run ends quickly (call budget). Enough to prove the request
    // did not wait for it.
    process.env.SBT_HOTEL_DETAILS_MAX_CALLS = "1";
    const r = await request(app).post("/api/sbt/hotels/admin/hotel-details-sync").set("x-test-platform", "yes");
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ ok: true, started: true });
    expect(await waitFor(async () => (await col("tbohoteldetailssyncruns").countDocuments({ finishedAt: { $ne: null } })) === 1)).toBe(true);
    delete process.env.SBT_HOTEL_DETAILS_MAX_CALLS;
  });

  it("409 while a run holds the lock", async () => {
    process.env.SBT_HOTEL_DETAILS_SYNC_ENABLED = "true";
    await col("tbohoteldetailssynclock").insertOne({ _id: "lock" as any, runId: "x", lockedUntil: new Date(Date.now() + 60_000) });
    const r = await request(app).post("/api/sbt/hotels/admin/hotel-details-sync").set("x-test-platform", "yes");
    expect(r.status).toBe(409);
    expect(r.body.reason).toBe("busy");
  });
});

describe("GET /admin/hotel-details-sync", () => {
  it("answers with the switch off, read-only", async () => {
    const r = await request(app).get("/api/sbt/hotels/admin/hotel-details-sync").set("x-test-platform", "yes");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, enabled: false, running: false });
    expect(r.body.estimate.curated).toBeDefined();
    expect(r.body.settings).toMatchObject({ scope: "curated", citiesPerRun: 5, maxCallsPerRun: 3000, maxMinutesPerRun: 45, errorTolerance: 0.02 });
  });
});

describe("GET /details — on-demand fill", () => {
  it("switch off: same reply, nothing stored", async () => {
    const r = await request(app).get("/api/sbt/hotels/details?hotelCodes=777");
    expect(r.status).toBe(200);
    expect(r.body.HotelDetails[0].RoomDetails).toEqual([{ RoomName: "Deluxe" }]);
    await new Promise((res) => setTimeout(res, 100));
    expect(await col("tbohoteldetails").countDocuments()).toBe(0);
  });

  it("switch on: same reply (rooms included), and the hotel is stored without rooms", async () => {
    process.env.SBT_HOTEL_DETAILS_SYNC_ENABLED = "true";
    const r = await request(app).get("/api/sbt/hotels/details?hotelCodes=777");
    expect(r.status).toBe(200);
    expect(r.body.HotelDetails[0]).toMatchObject({ HotelCode: "777", RoomDetails: [{ RoomName: "Deluxe" }] });
    expect(await waitFor(async () => (await col("tbohoteldetails").countDocuments({ hotelCode: "777" })) === 1)).toBe(true);
    const d: any = await col("tbohoteldetails").findOne({ hotelCode: "777" });
    expect(d).toMatchObject({ source: "on-demand", cityCode: "130443", hotelName: "Sea View" });
    expect(d.RoomDetails).toBeUndefined();
    expect(details.calls).toBe(1); // no second TBO call
  });

  it("an empty TBO reply stores nothing", async () => {
    process.env.SBT_HOTEL_DETAILS_SYNC_ENABLED = "true";
    details.reply = { Status: { Code: 200 }, HotelDetails: [] };
    const r = await request(app).get("/api/sbt/hotels/details?hotelCodes=777");
    expect(r.status).toBe(200);
    await new Promise((res) => setTimeout(res, 100));
    expect(await col("tbohoteldetails").countDocuments()).toBe(0);
  });
});
