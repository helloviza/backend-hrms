// GET /api/sbt/flights/bookings/:id — the passengers' passport numbers and
// DOBs, on the passenger rows AND inside the stored TBO replies (raw carries
// FlightItinerary.Passenger[]), follow services/identityPiiAccess.ts
// (travel-clearance audit H4, 2026-12-24): full only for a Workspace Leader
// or staff with the identity grant, logged first; masked for everyone else,
// the booker included. All values are made up.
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
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (req: any, _res: any, next: any) => {
    const id = String(req.headers["x-test-ws"] || "");
    req.workspaceId = id;
    req.workspaceObjectId = new mongoose.Types.ObjectId(id);
    req.workspace = {
      _id: req.workspaceObjectId, status: "ACTIVE", tenantType: "CORPORATE",
      customerId: String(req.headers["x-test-ws-customer"] || ""),
      config: { features: { sbtEnabled: true, flightBookingEnabled: true, hotelBookingEnabled: true } },
    };
    next();
  },
}));
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));
vi.mock("../services/tbo.log.consolidator.js", () => ({ consolidateCertificationLogs: async () => {} }));
vi.mock("../services/tbo.session.helper.js", () => ({
  withTBOSessionRetry: async (fn: (t: string) => Promise<unknown>) => fn("tok"),
}));
vi.mock("../jobs/static-data-refresh.js", () => ({
  resolveCityCodeAgainstCatalog: () => null,
  resolveCityCode: () => null,
  TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));
vi.mock("../jobs/deferred-status-check.js", () => ({ runDeferredStatusCheck: async () => {} }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: async () => ({}) }));

const { default: flightsRouter } = await import("./sbt.flights.js");
const { default: IdentityAccessLog } = await import("../models/IdentityAccessLog.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const CUSTOMER = oid().toHexString();
const PASSPORT = "Z1234567";
const DOB = "1990-04-12";

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-booking-identity-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

let booker: mongoose.Types.ObjectId;
let bookingId: mongoose.Types.ObjectId;

beforeEach(async () => {
  await Promise.all(["users", "customermembers", "sbtbookings", "identityaccesslogs"].map((n) => col(n).deleteMany({})));
  vi.restoreAllMocks();
  booker = oid();
  await col("users").insertOne({ _id: booker, email: "booker@acme.test", roles: ["EMPLOYEE"], customerId: CUSTOMER, sbtEnabled: true, sbtRole: "L2" } as any);
  bookingId = oid();
  await col("sbtbookings").insertOne({
    _id: bookingId, userId: booker, workspaceId: WS, status: "CONFIRMED", pnr: "TEST01",
    origin: { code: "BLR", city: "Bengaluru" }, destination: { code: "DXB", city: "Dubai" },
    passengers: [{ title: "Ms", firstName: "Anita", lastName: "Rao", paxType: "ADULT", isLead: true, passportNo: PASSPORT, dob: DOB, dateOfBirth: `${DOB}T00:00:00` }],
    raw: { FlightItinerary: { PNR: "TEST01", Passenger: [{ FirstName: "Anita", PassportNo: PASSPORT, DateOfBirth: `${DOB}T00:00:00` }] } },
    createdAt: new Date(),
  } as any);
});

const get = () =>
  request(app).get(`/api/sbt/flights/bookings/${bookingId}`)
    .set("x-test-user", JSON.stringify({ _id: String(booker), id: String(booker), sub: String(booker), email: "booker@acme.test", roles: ["EMPLOYEE"] }))
    .set("x-test-ws", String(WS)).set("x-test-ws-customer", CUSTOMER);

describe("GET /api/sbt/flights/bookings/:id — passenger identity", () => {
  it("the booker (not a leader) gets masks on the passenger rows and in raw", async () => {
    const r = await get();
    expect(r.status).toBe(200);
    const s = JSON.stringify(r.body);
    expect(s).not.toContain(PASSPORT);
    expect(s).not.toContain(DOB);
    expect(r.body.booking.passengers[0].passportNo).toBe("****4567");
    expect(r.body.booking.raw.FlightItinerary.Passenger[0].PassportNo).toBe("****4567");
    expect(r.body.booking.raw.FlightItinerary.PNR).toBe("TEST01");
    expect(await col("identityaccesslogs").countDocuments()).toBe(0);
  });

  it("a booker who is the Workspace Leader gets the full values, logged first", async () => {
    await col("customermembers").insertOne({ customerId: CUSTOMER, email: "booker@acme.test", role: "WORKSPACE_LEADER", isActive: true } as any);
    const r = await get();
    expect(r.body.booking.passengers[0].passportNo).toBe(PASSPORT);
    expect(r.body.booking.raw.FlightItinerary.Passenger[0].PassportNo).toBe(PASSPORT);
    const rows = await col("identityaccesslogs").find({}).toArray();
    expect(rows.map((x: any) => [x.basis, x.subjectType, x.subjectId])).toEqual([["WORKSPACE_LEADER", "SBT_FLIGHT_BOOKING", String(bookingId)]]);
    expect(JSON.stringify(rows)).not.toContain(PASSPORT);
  });

  it("a failed log write masks even for the leader", async () => {
    await col("customermembers").insertOne({ customerId: CUSTOMER, email: "booker@acme.test", role: "WORKSPACE_LEADER", isActive: true } as any);
    vi.spyOn(IdentityAccessLog, "insertMany").mockRejectedValueOnce(new Error("db down"));
    const r = await get();
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(PASSPORT);
  });
});
