// GET /api/my-bookings — OWN-scope traveller visibility (audit F-2,
// docs/audits/web-checkin-audit.md).
//
// A concierge booking's TravelBooking mirror carries userId = the STAFF
// booker, so before this fix a plain traveller (OWN scope) got 0 concierge
// rows and never saw the Travel Documents card / Documents button. The list
// now also takes the mirror rows of ManualBookings the caller may see under
// the SAME rule as GET /manual: tenant = req.workspace.customerId and login
// email ∈ passengers[].email (case-insensitive).
//
// Real models on mongodb-memory-server: the mirror row is written by
// ManualBooking's own post-save sync, so the test exercises the real
// userId = bookedBy shape rather than a hand-built copy of it.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

const { default: ManualBooking } = await import("../models/ManualBooking.js");
const { default: TravelBooking } = await import("../models/TravelBooking.js");
const { default: router } = await import("./myBookings.js");

let mongod: MongoMemoryServer;

const custA = new mongoose.Types.ObjectId();
const custB = new mongoose.Types.ObjectId();
const staffBooker = new mongoose.Types.ObjectId();
const ownUserId = new mongoose.Types.ObjectId();
let bookingA: any;
let bookingB: any;

function appFor(user: any, customerId: mongoose.Types.ObjectId) {
  const app = express();
  app.use((req: any, _res, next) => {
    req.user = user;
    req.workspace = { customerId: String(customerId) };
    next();
  });
  app.use("/", router);
  return app;
}

const member = (email: string, customerId = custA, id = new mongoose.Types.ObjectId()) => ({
  _id: String(id),
  sub: String(id),
  email,
  roles: ["CUSTOMER"],
  customerId: String(customerId),
});
const leader = (email: string, customerId = custA) => ({
  ...member(email, customerId),
  roles: ["CUSTOMER", "WORKSPACE_LEADER"],
});

async function waitForMirror(id: any) {
  for (let i = 0; i < 50; i++) {
    const row = await TravelBooking.findOne({ referenceModel: "ManualBooking", reference: id }).lean();
    if (row) return row;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("mirror row never written");
}

function newBooking(workspaceId: mongoose.Types.ObjectId, passengers: any[]) {
  return ManualBooking.create({
    workspaceId,
    type: "FLIGHT",
    status: "CONFIRMED",
    source: "MANUAL",
    travelDate: new Date("2026-12-20T00:00:00Z"),
    bookedBy: staffBooker,
    supplierName: "Test Supplier",
    itinerary: { origin: "DEL", destination: "BOM", airline: "6E", flightNo: "6E 101" },
    passengers,
    pricing: { actualPrice: 4000, quotedPrice: 5000, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR" },
  });
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  bookingA = await newBooking(custA, [
    { name: "Pax One", email: "Pax1@A.test", type: "ADULT" },
    { name: "Pax Two", email: "pax2@a.test", type: "ADULT" },
  ]);
  // Same passenger email, different tenant.
  bookingB = await newBooking(custB, [{ name: "Pax One elsewhere", email: "pax1@a.test", type: "ADULT" }]);
  await waitForMirror(bookingA._id);
  await waitForMirror(bookingB._id);
  // An SBT-style row the OWN user booked themselves (userId = caller).
  await TravelBooking.create({
    tenantId: String(custA),
    workspaceId: new mongoose.Types.ObjectId(),
    service: "FLIGHT",
    amount: 9000,
    userId: ownUserId,
    status: "CONFIRMED",
    source: "SBT",
    bookedAt: new Date(),
  });
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("GET /my-bookings — OWN-scope concierge visibility", () => {
  it("the mirror really carries the staff booker as userId (precondition for F-2)", async () => {
    const row: any = await TravelBooking.findOne({ reference: bookingA._id }).lean();
    expect(String(row.userId)).toBe(String(staffBooker));
  });

  it("OWN passenger now sees their concierge booking (email matched case-insensitively)", async () => {
    const res = await request(appFor(member("pax1@a.test"), custA)).get("/");
    expect(res.status).toBe(200);
    expect(res.body.scope).toBe("OWN");
    const refs = res.body.bookings.map((b: any) => b.bookingRef);
    expect(refs).toContain(bookingA.bookingRef);
    // Never the other tenant's booking, even with the same passenger email.
    expect(refs).not.toContain(bookingB.bookingRef);
  });

  it("OWN passenger keeps their own userId rows alongside", async () => {
    const res = await request(appFor(member("pax1@a.test", custA, ownUserId), custA)).get("/");
    expect(res.body.bookings).toHaveLength(2);
  });

  it("OWN non-passenger still sees nothing", async () => {
    const res = await request(appFor(member("someone@a.test"), custA)).get("/");
    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(0);
  });

  it("other tenant: same email in tenant B never sees tenant A's booking", async () => {
    const res = await request(appFor(member("pax2@a.test", custB), custB)).get("/");
    expect(res.body.bookings.map((b: any) => b.bookingRef)).not.toContain(bookingA.bookingRef);
  });

  it("other tenant: attachment routes for A's booking stay 404", async () => {
    const app = appFor(leader("lead@b.test", custB), custB);
    expect((await request(app).get(`/${bookingA.bookingRef}/attachments`)).status).toBe(404);
  });

  it("an email that only matches as a substring or regex does not match", async () => {
    const res1 = await request(appFor(member("ax1@a.test"), custA)).get("/");
    expect(res1.body.bookings).toHaveLength(0);
    const res2 = await request(appFor(member("pax1@a.tes"), custA)).get("/");
    expect(res2.body.bookings).toHaveLength(0);
    const res3 = await request(appFor(member(".*"), custA)).get("/");
    expect(res3.body.bookings).toHaveLength(0);
  });

  it("ORG scope unchanged: leader sees the tenant's rows via tenantId", async () => {
    const res = await request(appFor(leader("lead@a.test"), custA)).get("/");
    expect(res.body.scope).toBe("ORG");
    const refs = res.body.bookings.map((b: any) => b.bookingRef);
    expect(refs).toContain(bookingA.bookingRef);
    expect(refs).not.toContain(bookingB.bookingRef);
  });

  it("allowlist projection: no cost / supplier / metadata fields on OWN rows", async () => {
    const res = await request(appFor(member("pax1@a.test"), custA)).get("/");
    const row = res.body.bookings.find((b: any) => b.bookingRef === bookingA.bookingRef);
    expect(Object.keys(row).sort()).toEqual(
      ["_id", "_user", "amount", "bookedAt", "bookingRef", "destination", "origin", "paymentMode", "service", "status", "travelDate", "travelDateEnd", "type"].sort(),
    );
    expect(JSON.stringify(row)).not.toMatch(/actualPrice|supplier|metadata|4000/);
  });
});
