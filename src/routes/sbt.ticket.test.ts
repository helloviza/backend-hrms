// GET /api/sbt/flights/bookings/:id/ticket — the SBT e-ticket (shared v3
// design) for the booking's whole trip, with the same visibility as
// GET /bookings. All names and references are fictional.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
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
      _id: req.workspaceObjectId, status: "ACTIVE", tenantType: "CORPORATE", customerId: String(req.headers["x-test-customer"] || ""),
      config: { features: { sbtEnabled: true, flightBookingEnabled: true, hotelBookingEnabled: true } },
    };
    next();
  },
}));
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));
vi.mock("../services/tbo.log.consolidator.js", () => ({ consolidateCertificationLogs: async () => {} }));
vi.mock("../jobs/static-data-refresh.js", () => ({
  resolveCityCodeAgainstCatalog: () => null,
  resolveCityCode: () => null,
  TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));

const { default: flightsRouter } = await import("./sbt.flights.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const CUSTOMER = oid();
const OTHER_CUSTOMER = oid();
const TRAVELLER = oid();
const COLLEAGUE = oid();
const LEADER = oid();
const GROUP = "grp-fictional-route";

const as = (r: request.Test, user: mongoose.Types.ObjectId, roles = ["CUSTOMER"], customer = CUSTOMER) =>
  r.set("x-test-user", JSON.stringify({ _id: String(user), id: String(user), sub: String(user), email: `${user}@test`, roles }))
    .set("x-test-ws", String(WS)).set("x-test-customer", String(customer));

function leg(over: Record<string, any>) {
  return {
    _id: oid(), userId: TRAVELLER, customerId: String(CUSTOMER), workspaceId: WS,
    status: "CONFIRMED", pnr: "ZXQ1AB", bookingId: "90000001", ticketId: "",
    origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
    departureTime: "2026-12-20T07:00:00", arrivalTime: "2026-12-20T09:10:00",
    airlineCode: "QP", airlineName: "Akasa Air", flightNumber: "QP 1101", cabin: 2,
    passengers: [{ title: "Ms", firstName: "Meera", lastName: "Joshi", paxType: "adult", isLead: true }],
    totalFare: 6400, currency: "INR", isLCC: true,
    raw: { Response: { Response: { FlightItinerary: { IsLCC: true, NonRefundable: false } } } },
    bookedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    ...over,
  };
}
const OB = leg({ tripType: "RETURN", multiCityGroupId: GROUP, legIndex: 0, legCount: 2 });
const IB = leg({ pnr: "ZXQ2CD", flightNumber: "QP 1102", origin: { code: "BOM", city: "Mumbai" }, destination: { code: "DEL", city: "Delhi" }, tripType: "RETURN", multiCityGroupId: GROUP, legIndex: 1, legCount: 2, totalFare: 5900 });
const ONE_WAY = leg({ pnr: "ZXQ9ZZ", flightNumber: "QP 1999", raw: { Response: { Response: { FlightItinerary: { IsLCC: true, NonRefundable: true } } } } });
const OTHER_COMPANY = leg({ customerId: String(OTHER_CUSTOMER), userId: oid(), pnr: "ZXQ7YY" });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-ticket-test"));
  await col("users").insertMany([TRAVELLER, COLLEAGUE, LEADER].map((_id, i) => ({
    _id, email: `user${i}@fictional.test`, customerId: CUSTOMER, sbtEnabled: true, roles: ["CUSTOMER"],
  })) as any[]);
  await col("sbtbookings").insertMany([OB, IB, ONE_WAY, OTHER_COMPANY] as any[]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

const get = (id: unknown) => request(app).get(`/api/sbt/flights/bookings/${id}/ticket`);

describe("GET /bookings/:id/ticket", () => {
  it("a round-trip leg → one v3 document with both flights, refundable (the booked fare, not the LCC flag)", async () => {
    for (const id of [OB._id, IB._id]) {
      const r = await as(get(id), TRAVELLER);
      expect(r.status).toBe(200);
      const h: string = r.body.html;
      expect(h).toContain("E-Ticket ZXQ1AB | PlumTrips");
      expect(h.split('data-block="flight"').length - 1).toBe(2);
      expect(h).toContain("ZXQ2CD");
      expect(h).toContain("Refundable (cancellation charges as per fare rules)");
      expect(h).not.toContain('data-block="non-refundable"');
    }
  });
  it("a one-way non-refundable fare → one flight, Non-refundable", async () => {
    const r = await as(get(ONE_WAY._id), TRAVELLER);
    expect(r.status).toBe(200);
    expect(r.body.html.split('data-block="flight"').length - 1).toBe(1);
    expect(r.body.html).toContain('data-block="non-refundable"');
  });
  it("someone else's booking → 404; a workspace leader sees the company's, not another company's", async () => {
    expect((await as(get(OB._id), COLLEAGUE)).status).toBe(404);
    expect((await as(get(OB._id), LEADER, ["WORKSPACE_LEADER"])).status).toBe(200);
    expect((await as(get(OTHER_COMPANY._id), LEADER, ["WORKSPACE_LEADER"])).status).toBe(404);
  });
  it("bad id → 404; no user → 401", async () => {
    expect((await as(get("not-an-id"), TRAVELLER)).status).toBe(404);
    expect((await as(get(oid()), TRAVELLER)).status).toBe(404);
    const r = await get(OB._id).set("x-test-user", "{}").set("x-test-ws", String(WS));
    expect([401, 403]).toContain(r.status);
  });
});
