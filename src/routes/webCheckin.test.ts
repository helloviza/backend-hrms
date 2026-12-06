// Web check-in — customer + Ops routes end to end on mongodb-memory-server.
//
// Real: models (ManualBooking with its own hooks, WebCheckinRequest with its
// partial unique index, Notification, ExtractedDocument), requirePermission
// (UserPermission rows), requireHouse, canAccessBooking,
// canCustomerAccessBookingAttachments. Stubbed: requireAuth/requireWorkspace
// (req.user / req.workspace set directly, as the other my-bookings suites do)
// — the real chain is covered in server.adminMount.test.ts ("web check-in mounts"). Mocked: S3
// upload / presign / delete and the email outbox, which capture what would
// have been sent.
import { describe, it, expect, beforeAll, afterAll, vi, beforeEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

const uploads: any[] = [];
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: vi.fn(async (o: any) => {
    uploads.push(o);
    return { bucket: "b", key: `${o.keyPrefix}/${1700000000000 + uploads.length}-abc123.${o.originalName.split(".").pop()}`, url: "" };
  }),
  getObjectBuffer: vi.fn(),
}));
const presigns: any[] = [];
vi.mock("../utils/s3Presign.js", () => ({
  presignGetObject: vi.fn(async (o: any) => {
    presigns.push(o);
    return `https://signed.example/${o.key}`;
  }),
}));
const emails: any[] = [];
vi.mock("../services/emailOutbox.js", () => ({
  enqueueEmail: vi.fn(async (m: any) => {
    emails.push(m);
    return { ok: true, id: "x", status: "SENT" };
  }),
}));
const s3Sends: any[] = [];
vi.mock("@aws-sdk/client-s3", async (orig) => {
  const actual: any = await orig();
  class S3Client {
    async send(cmd: any) {
      s3Sends.push(cmd);
      return {};
    }
  }
  return { ...actual, S3Client };
});

const { default: ManualBooking } = await import("../models/ManualBooking.js");
const { default: WebCheckinRequest } = await import("../models/WebCheckinRequest.js");
const { default: Notification } = await import("../models/Notification.js");
const { UserPermission } = await import("../models/UserPermission.js");
const { ensureWebCheckinIndexes } = await import("../bootstrap/ensureWebCheckinIndexes.js");
const { requireHouse } = await import("../middleware/requireHouse.js");
const { default: customerRouter } = await import("./webCheckin.customer.js");
const { default: myBookingsRouter } = await import("./myBookings.js");
const { default: adminRouter } = await import("./admin.webCheckin.js");

const HOUSE_WS = "69679a7628330a58d29f2254";
const oid = () => new mongoose.Types.ObjectId();
let mongod: MongoMemoryServer;

const custA = oid();
const custB = oid();
const wsA = oid();

/* ── people ─────────────────────────────────────────────────────── */
const cust = (email: string, customerId: mongoose.Types.ObjectId, org = false) => {
  const id = oid();
  return { _id: String(id), sub: String(id), email, name: email.split("@")[0], roles: org ? ["CUSTOMER", "WORKSPACE_LEADER"] : ["CUSTOMER"], customerId: String(customerId) };
};
const leaderA = cust("lead@a.test", custA, true);
const pax1 = cust("pax1@a.test", custA);
const pax2 = cust("pax2@a.test", custA);
const nonPaxA = cust("other@a.test", custA);
const leaderB = cust("lead@b.test", custB, true);
const pax1InB = cust("pax1@a.test", custB); // same email, other tenant

const staff = (name: string) => {
  const id = oid();
  return { _id: String(id), sub: String(id), email: `${name}@plumtrips.com`, name, roles: ["EMPLOYEE"], workspaceId: HOUSE_WS };
};
const opsWrite = staff("opswrite");
const opsRead = staff("opsread");
const opsOwn = staff("opsown");

/* ── apps ───────────────────────────────────────────────────────── */
function customerApp(user: any) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = user;
    req.workspace = { customerId: user.customerId };
    next();
  });
  app.use("/api/my-bookings", customerRouter, myBookingsRouter);
  return app;
}
function staffApp(user: any, workspaceId = HOUSE_WS) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = user;
    req.workspaceId = workspaceId;
    req.workspaceObjectId = new mongoose.Types.ObjectId(workspaceId);
    req.workspace = { _id: workspaceId, customerId: user.customerId || "house-cust" };
    next();
  });
  app.use("/api/admin/web-checkin", requireHouse, adminRouter);
  return app;
}

/* ── time helpers (IST wall clock → fixtures) ───────────────────── */
const istParts = (d: Date) => {
  const s = new Date(d.getTime() + 330 * 60_000);
  const ymd = s.toISOString().slice(0, 10);
  const hm = s.toISOString().slice(11, 16);
  return { ymd, hm };
};
const dayUtc = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
const inDays = (n: number) => istParts(new Date(Date.now() + n * 86_400_000)).ymd;

let single: any, multi: any, soon: any, unknownTime: any, dummy: any, hotel: any, pending: any, bookingB: any, ownless: any;

async function mb(o: any) {
  return ManualBooking.create({
    status: "CONFIRMED",
    source: "MANUAL",
    travelDate: new Date(Date.now() + 3 * 86_400_000),
    bookedBy: oid(),
    supplierName: "Supplier",
    pricing: { actualPrice: 4000, quotedPrice: 5000, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR" },
    ...o,
  });
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  expect(await ensureWebCheckinIndexes({ log() {}, warn() {} } as any)).toBe(true);

  const db = mongoose.connection.db!;
  await db.collection("users").insertMany(
    [opsWrite, opsRead, opsOwn].map((u) => ({ _id: new mongoose.Types.ObjectId(u._id), email: u.email, name: u.name, workspaceId: new mongoose.Types.ObjectId(HOUSE_WS) })),
  );
  await db.collection("customers").insertMany([
    { _id: custA, legalName: "Alpha Pvt Ltd" },
    { _id: custB, legalName: "Beta Pvt Ltd" },
  ]);
  const grant = (u: any, access: string, scope: string) =>
    UserPermission.collection.insertOne({ userId: u._id, email: u.email, level: { code: "L2" }, modules: { manualBookings: { access, scope } } } as any);
  await grant(opsWrite, "WRITE", "ALL");
  await grant(opsRead, "READ", "ALL");
  await grant(opsOwn, "WRITE", "OWN");

  const paxes = [
    { name: "Pax One", email: "Pax1@A.test", type: "ADULT" },
    { name: "Pax Two", email: "pax2@a.test", type: "ADULT" },
    { name: "Baby Three", type: "INFANT" },
  ];
  single = await mb({
    workspaceId: custA,
    type: "FLIGHT",
    supplierPNR: "PNRA1",
    createdBy: opsWrite._id,
    itinerary: { origin: "DEL", destination: "BOM", airline: "6E", flightNo: "6E 101" },
    passengers: paxes,
  });
  multi = await mb({
    workspaceId: custA,
    type: "FLIGHT",
    createdBy: opsWrite._id,
    assignPerson: new mongoose.Types.ObjectId(opsRead._id),
    itinerary: {
      tripType: "ROUND_TRIP",
      legs: [
        { origin: "DEL", destination: "DXB", airline: "EK", flightNo: "EK 511", departDate: dayUtc(inDays(3)), departTime: "10:00" },
        { origin: "DXB", destination: "DEL", airline: "EK", flightNo: "EK 510", departDate: dayUtc(inDays(10)), departTime: "22:15" },
      ],
    },
    passengers: paxes.slice(0, 2),
  });
  const s = istParts(new Date(Date.now() + 90 * 60_000));
  soon = await mb({
    workspaceId: custA,
    type: "FLIGHT",
    createdBy: opsWrite._id,
    itinerary: { legs: [{ origin: "BOM", destination: "BLR", airline: "AI", flightNo: "AI 1", departDate: dayUtc(s.ymd), departTime: s.hm }] },
    passengers: paxes.slice(0, 1),
  });
  unknownTime = await mb({
    workspaceId: custA,
    type: "FLIGHT_RESCHEDULE",
    createdBy: opsWrite._id,
    itinerary: { legs: [{ origin: "BLR", destination: "GOI", airline: "6E", departDate: dayUtc(inDays(1)), departTimeUnknown: true }] },
    passengers: paxes.slice(0, 1),
  });
  dummy = await mb({ workspaceId: custA, type: "DUMMY_FLIGHT", createdBy: opsWrite._id, itinerary: { origin: "DEL", destination: "BOM" }, passengers: paxes.slice(0, 1) });
  hotel = await mb({ workspaceId: custA, type: "HOTEL", createdBy: opsWrite._id, itinerary: { hotelName: "H", destination: "Goa" }, passengers: paxes.slice(0, 1) });
  pending = await mb({ workspaceId: custA, type: "FLIGHT", status: "PENDING", createdBy: opsWrite._id, itinerary: { origin: "DEL", destination: "BOM" }, passengers: paxes.slice(0, 1) });
  // Not created by / assigned to opsOwn — invisible to an OWN-scope staffer.
  ownless = await mb({ workspaceId: custA, type: "FLIGHT", createdBy: String(oid()), itinerary: { origin: "PNQ", destination: "DEL" }, passengers: paxes.slice(0, 1) });
  bookingB = await mb({ workspaceId: custB, type: "FLIGHT", createdBy: opsWrite._id, itinerary: { origin: "DEL", destination: "BOM" }, passengers: [{ name: "B pax", email: "pax1@a.test" }] });

  // The multi-leg booking has no supplierPNR: its extracted ticket carries one PNR per segment.
  await db.collection("extracteddocuments").insertOne({
    sourceModule: "manualBookings", sourceId: multi._id, bookingId: multi._id, workspaceId: custA,
    attachmentRef: "k", originalFilename: "t.pdf", mimeType: "application/pdf", size: 1, status: "extracted", docType: "flight",
    attempts: 1, verified: false, createdAt: new Date(),
    flightRows: [
      { passengerIndex: 0, segmentIndex: 0, depAirport: "DEL", depDate: inDays(3), depTime: "10:00", flightNo: "EK511", pnr: "OUTPNR" },
      { passengerIndex: 0, segmentIndex: 1, depAirport: "DXB", depDate: inDays(10), depTime: "22:15", flightNo: "EK510", pnr: "RETPNR" },
    ],
  });
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(() => {
  emails.length = 0;
  presigns.length = 0;
});

const post = (u: any, p: string, body: any = {}) => request(customerApp(u)).post(`/api/my-bookings${p}`).send(body);
const get = (u: any, p: string) => request(customerApp(u)).get(`/api/my-bookings${p}`);
const sGet = (u: any, p: string) => request(staffApp(u)).get(`/api/admin/web-checkin${p}`);
const sPatch = (u: any, p: string, body: any = {}) => request(staffApp(u)).patch(`/api/admin/web-checkin${p}`).send(body);
const sUpload = (u: any, p: string, name = "bp.pdf", type = "application/pdf", seat = "") => {
  const r = request(staffApp(u)).post(`/api/admin/web-checkin${p}`).attach("file", Buffer.from("%PDF-1.4 test"), { filename: name, contentType: type });
  return seat ? r.field("seat", seat) : r;
};

/* ═══════════════════════════ customer ═══════════════════════════ */
describe("customer — GET /:bookingRef/web-checkin", () => {
  it("OWN passenger: eligible, one leg, sees only themself as a passenger", async () => {
    const res = await get(pax1, `/${single.bookingRef}/web-checkin`);
    expect(res.status).toBe(200);
    expect(res.body.eligible).toBe(true);
    expect(res.body.legs).toHaveLength(1);
    expect(res.body.legs[0]).toMatchObject({ legIndex: 0, origin: "DEL", destination: "BOM", request: null, blocked: null });
    expect(res.body.passengers).toEqual([{ index: 0, name: "Pax One", isMe: true }]);
  });

  it("ORG leader sees every passenger", async () => {
    const res = await get(leaderA, `/${single.bookingRef}/web-checkin`);
    expect(res.body.passengers.map((p: any) => p.name)).toEqual(["Pax One", "Pax Two", "Baby Three"]);
  });

  it("DUMMY_FLIGHT / HOTEL / PENDING are not eligible", async () => {
    expect((await get(leaderA, `/${dummy.bookingRef}/web-checkin`)).body).toMatchObject({ eligible: false, reason: "NOT_FLIGHT" });
    expect((await get(leaderA, `/${hotel.bookingRef}/web-checkin`)).body).toMatchObject({ eligible: false, reason: "NOT_FLIGHT" });
    expect((await get(leaderA, `/${pending.bookingRef}/web-checkin`)).body).toMatchObject({ eligible: false, reason: "NOT_CONFIRMED" });
  });

  it("multi-leg: departure per leg from the leg's own date + origin-zone time", async () => {
    const res = await get(leaderA, `/${multi.bookingRef}/web-checkin`);
    const [out, back] = res.body.legs;
    // DEL 10:00 IST = 04:30Z; DXB 22:15 Gulf (UTC+4) = 18:15Z.
    expect(out.departureAt).toBe(`${inDays(3)}T04:30:00.000Z`);
    expect(back.departureAt).toBe(`${inDays(10)}T18:15:00.000Z`);
  });

  it("a leg leaving in 90 minutes is closed (cutoff 120)", async () => {
    const res = await get(pax1, `/${soon.bookingRef}/web-checkin`);
    expect(res.body.legs[0].blocked).toBe("TOO_LATE");
    expect(res.body.legs[0].blockedMessage).toBe("Check-in closes 2h before departure.");
  });
});

describe("customer — POST /:bookingRef/web-checkin", () => {
  let singleReqId = "";

  it("OWN may not request for another passenger", async () => {
    const res = await post(pax1, `/${single.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [1] });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("PASSENGER_NOT_ALLOWED");
  });

  it("validates input", async () => {
    expect((await post(pax1, `/${single.bookingRef}/web-checkin`, { legIndexes: [], passengerIndexes: [0] })).status).toBe(400);
    expect((await post(pax1, `/${single.bookingRef}/web-checkin`, { legIndexes: [5], passengerIndexes: [0] })).status).toBe(400);
    expect((await post(pax1, `/${single.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0], seatPreference: "MIDDLE" })).status).toBe(400);
  });

  it("OWN passenger creates a request: PNR from supplierPNR, notification to the booking's creator", async () => {
    const res = await post(pax1, `/${single.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0], seatPreference: "WINDOW", note: "Front rows please" });
    expect(res.status).toBe(201);
    expect(res.body.results).toHaveLength(1);
    expect(res.body.results[0]).toMatchObject({ created: true, added: 1 });
    singleReqId = res.body.results[0].request._id;
    const doc: any = await WebCheckinRequest.findById(singleReqId).lean();
    expect(doc).toMatchObject({ status: "REQUESTED", pnr: "PNRA1", seatPreference: "WINDOW", customerNote: "Front rows please", legIndex: 0, departureAt: null });
    expect(String(doc.workspaceId)).toBe(String(custA));
    expect(doc.items.map((i: any) => [i.passengerIndex, i.passengerEmail])).toEqual([[0, "pax1@a.test"]]);
    const n: any[] = await Notification.find({ type: "WEBCHECKIN_REQUESTED" }).lean();
    expect(n).toHaveLength(1);
    expect(String(n[0].userId)).toBe(opsWrite._id);
    expect(n[0].workspaceId).toBe(HOUSE_WS);
    expect(n[0].linkUrl).toBe(`/admin/manual-bookings/web-checkin?id=${singleReqId}`);
  });

  it("a second passenger on the same leg is MERGED into the open request — no second request, no second notification", async () => {
    const res = await post(pax2, `/${single.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [1] });
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ created: false, added: 1 });
    expect(res.body.results[0].request._id).toBe(singleReqId);
    expect(await WebCheckinRequest.countDocuments({ manualBookingId: single._id })).toBe(1);
    expect(await Notification.countDocuments({ type: "WEBCHECKIN_REQUESTED" })).toBe(1);
    // Re-asking for someone already on it adds nothing.
    const again = await post(pax1, `/${single.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    expect(again.body.results[0]).toMatchObject({ created: false, added: 0 });
    const doc: any = await WebCheckinRequest.findById(singleReqId).lean();
    expect(doc.items.map((i: any) => i.passengerIndex)).toEqual([0, 1]);
  });

  it("the partial unique index refuses a second OPEN request for the leg", async () => {
    await expect(
      WebCheckinRequest.create({ workspaceId: custA, manualBookingId: single._id, bookingRef: single.bookingRef, legIndex: 0, requestedBy: oid(), status: "REQUESTED", items: [] }),
    ).rejects.toMatchObject({ code: 11000 });
  });

  it("OWN sees only their own item; ORG sees all", async () => {
    const own = await get(pax1, `/${single.bookingRef}/web-checkin`);
    expect(own.body.legs[0].request.items.map((i: any) => i.passengerName)).toEqual(["Pax One"]);
    const org = await get(leaderA, `/${single.bookingRef}/web-checkin`);
    expect(org.body.legs[0].request.items.map((i: any) => i.passengerName)).toEqual(["Pax One", "Pax Two"]);
    // Customer shape: no PNR, assignee or S3 key.
    expect(JSON.stringify(org.body)).not.toMatch(/PNRA1|s3Key|assignedTo|opsNote/);
  });

  it("multi-leg booking → one request per leg, PNR per leg from the extracted ticket; notification to the assignee", async () => {
    const res = await post(leaderA, `/${multi.bookingRef}/web-checkin`, { legIndexes: [0, 1], passengerIndexes: [0, 1] });
    expect(res.status).toBe(201);
    expect(res.body.results.map((r: any) => r.request.legIndex)).toEqual([0, 1]);
    const docs: any[] = await WebCheckinRequest.find({ manualBookingId: multi._id }).sort({ legIndex: 1 }).lean();
    expect(docs).toHaveLength(2);
    expect(docs.map((d) => d.pnr)).toEqual(["OUTPNR", "RETPNR"]);
    expect(docs.map((d) => d.leg.origin)).toEqual(["DEL", "DXB"]);
    const n: any[] = await Notification.find({ type: "WEBCHECKIN_REQUESTED", userId: new mongoose.Types.ObjectId(opsRead._id) }).lean();
    expect(n).toHaveLength(2);
  });

  it("cutoff: a leg inside 2h is refused", async () => {
    const res = await post(pax1, `/${soon.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "LEG_CLOSED", error: "Check-in closes 2h before departure." });
    expect(await WebCheckinRequest.countDocuments({ manualBookingId: soon._id })).toBe(0);
  });

  it("unknown departure time is allowed, departureAt null", async () => {
    const res = await post(pax1, `/${unknownTime.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    expect(res.status).toBe(201);
    expect(res.body.results[0].request.departureAt).toBeNull();
  });

  it("DUMMY_FLIGHT, HOTEL and PENDING bookings are refused", async () => {
    for (const b of [dummy, hotel]) {
      const res = await post(leaderA, `/${b.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("NOT_ELIGIBLE");
    }
    const p = await post(leaderA, `/${pending.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    expect(p.body.code).toBe("NOT_CONFIRMED");
  });
});

describe("customer — tenant isolation (uniform 404, guessed ids included)", () => {
  it("other tenant, and same email in another tenant, get 404 on GET/POST", async () => {
    for (const u of [leaderB, pax1InB]) {
      expect((await get(u, `/${single.bookingRef}/web-checkin`)).status).toBe(404);
      expect((await post(u, `/${single.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] })).status).toBe(404);
    }
  });
  it("non-passenger in the same tenant gets 404", async () => {
    expect((await get(nonPaxA, `/${single.bookingRef}/web-checkin`)).status).toBe(404);
  });
  it("request-id routes: other tenant, guessed and malformed ids → 404", async () => {
    const r: any = await WebCheckinRequest.findOne({ manualBookingId: single._id }).lean();
    const item = String(r.items[0]._id);
    for (const u of [leaderB, pax1InB]) {
      expect((await post(u, `/web-checkin/${r._id}/cancel`)).status).toBe(404);
      expect((await get(u, `/web-checkin/${r._id}/items/${item}/download`)).status).toBe(404);
    }
    expect((await post(leaderA, `/web-checkin/${oid()}/cancel`)).status).toBe(404);
    expect((await get(leaderA, `/web-checkin/${oid()}/items/${item}/download`)).status).toBe(404);
    expect((await post(leaderA, `/web-checkin/not-an-id/cancel`)).status).toBe(404);
    expect((await post(nonPaxA, `/web-checkin/${r._id}/cancel`)).status).toBe(404);
  });
  it("the plain my-bookings routes still answer behind the web check-in router", async () => {
    const res = await get(pax1, "/");
    expect(res.status).toBe(200);
    expect(res.body.bookings.map((b: any) => b.bookingRef)).toContain(single.bookingRef);
  });
});

/* ═══════════════════════════ ops ═══════════════════════════ */
describe("ops — gates", () => {
  it("a customer never reaches the Ops routes (requireHouse)", async () => {
    const app = staffApp(leaderA, String(wsA));
    expect((await request(app).get("/api/admin/web-checkin")).status).toBe(403);
    const r: any = await WebCheckinRequest.findOne({}).lean();
    expect((await request(app).patch(`/api/admin/web-checkin/${r._id}/pick-up`)).status).toBe(403);
  });

  it("READ-only staff can list and view but not act or upload", async () => {
    expect((await sGet(opsRead, "/")).status).toBe(200);
    const r: any = await WebCheckinRequest.findOne({ manualBookingId: single._id }).lean();
    expect((await sGet(opsRead, `/${r._id}`)).status).toBe(200);
    for (const [p, body] of [
      [`/${r._id}/pick-up`, {}],
      [`/${r._id}/departure`, { departureAt: new Date().toISOString() }],
      [`/${r._id}/complete`, {}],
      [`/${r._id}/fail`, { reason: "x" }],
    ] as const) {
      expect((await sPatch(opsRead, p, body)).status, p).toBe(403);
    }
    expect((await sUpload(opsRead, `/${r._id}/items/${r.items[0]._id}/boarding-pass`)).status).toBe(403);
    expect(uploads).toHaveLength(0);
  });

  it("OWN-scope staff don't see requests on bookings they neither created nor are assigned", async () => {
    const created = await post(leaderA, `/${ownless.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    const id = created.body.results[0].request._id;
    const list = await sGet(opsOwn, "/");
    expect(list.body.requests.map((x: any) => x._id)).not.toContain(id);
    expect((await sGet(opsOwn, `/${id}`)).status).toBe(404);
    expect((await sPatch(opsOwn, `/${id}/pick-up`)).status).toBe(404);
    // ALL-scope staff do see it.
    expect((await sGet(opsWrite, "/")).body.requests.map((x: any) => x._id)).toContain(id);
  });

  it("list: departure ascending, unknown last; filters by status, company, scope", async () => {
    const res = await sGet(opsWrite, "/?status=REQUESTED,IN_PROGRESS");
    expect(res.status).toBe(200);
    const deps = res.body.requests.map((r: any) => r.departureAt);
    const known = deps.filter(Boolean);
    expect(known).toEqual([...known].sort());
    expect(deps.slice(deps.indexOf(null)).every((d: any) => d === null)).toBe(true);
    expect(res.body.companies.map((c: any) => c.name)).toContain("Alpha Pvt Ltd");
    expect((await sGet(opsWrite, `/?company=${custB}`)).body.requests).toHaveLength(0);
    expect((await sGet(opsWrite, "/?scope=my")).body.requests).toHaveLength(0);
    expect((await sGet(opsWrite, "/?scope=unassigned")).body.requests.length).toBeGreaterThan(0);
  });
});

describe("ops — work a request", () => {
  let id = "";
  let items: any[] = [];

  it("pick up → IN_PROGRESS, assigned to me", async () => {
    const r: any = await WebCheckinRequest.findOne({ manualBookingId: single._id }).lean();
    id = String(r._id);
    const res = await sPatch(opsWrite, `/${id}/pick-up`);
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: "IN_PROGRESS", assignedTo: opsWrite._id, assignedToName: "opswrite" });
    items = res.body.request.items;
    expect((await sGet(opsWrite, "/?scope=my")).body.requests.map((x: any) => x._id)).toContain(id);
  });

  it("customer can no longer cancel once it is in progress", async () => {
    const res = await post(pax1, `/web-checkin/${id}/cancel`);
    expect(res.status).toBe(409);
  });

  it("set departure time while unknown; refused when it came from the booking", async () => {
    const at = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const res = await sPatch(opsWrite, `/${id}/departure`, { departureAt: at });
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ departureAt: at, departureAtSetByOps: true });
    expect((await sPatch(opsWrite, `/${id}/departure`, { departureAt: "nope" })).status).toBe(400);
    const m: any = await WebCheckinRequest.findOne({ manualBookingId: multi._id, legIndex: 0 }).lean();
    expect((await sPatch(opsWrite, `/${m._id}/departure`, { departureAt: at })).status).toBe(409);
  });

  it("complete without any boarding pass is refused", async () => {
    const res = await sPatch(opsWrite, `/${id}/complete`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("NO_BOARDING_PASS");
  });

  it("upload: wrong type / two files refused; PDF lands under webcheckin/<id>/<itemId>/ and nowhere else", async () => {
    expect((await sUpload(opsWrite, `/${id}/items/${items[0]._id}/boarding-pass`, "bp.txt", "text/plain")).status).toBe(400);
    expect((await sUpload(opsWrite, `/${id}/items/${items[0]._id}/boarding-pass`, "bp.webp", "image/webp")).status).toBe(400);
    const res = await sUpload(opsWrite, `/${id}/items/${items[0]._id}/boarding-pass`, "pax1.pdf", "application/pdf", "12A");
    expect(res.status).toBe(200);
    const it0 = res.body.request.items[0];
    expect(it0).toMatchObject({ status: "CHECKED_IN", seat: "12A", file: { originalFilename: "pax1.pdf" } });
    expect(uploads.at(-1).keyPrefix).toBe(`webcheckin/${id}/${items[0]._id}`);
    const doc: any = await WebCheckinRequest.findById(id).lean();
    expect(doc.items[0].file.s3Key).toMatch(new RegExp(`^webcheckin/${id}/${items[0]._id}/\\d+-[a-z0-9]+\\.pdf$`));
    // Not on the booking, not queued for extraction.
    const b: any = await ManualBooking.findById(single._id).lean();
    expect(b.attachments || []).toHaveLength(0);
    expect(await mongoose.connection.db!.collection("extracteddocuments").countDocuments({ bookingId: single._id })).toBe(0);
    // Staff response never carries the S3 key.
    expect(JSON.stringify(res.body)).not.toMatch(/s3Key/);
  });

  it("re-upload replaces the file and deletes the old object", async () => {
    const before: any = await WebCheckinRequest.findById(id).lean();
    const oldKey = before.items[0].file.s3Key;
    s3Sends.length = 0;
    const res = await sUpload(opsWrite, `/${id}/items/${items[0]._id}/boarding-pass`, "pax1-v2.pdf");
    expect(res.status).toBe(200);
    expect(s3Sends.map((c) => c.input?.Key)).toEqual([oldKey]);
  });

  it("fail is refused once someone has a boarding pass", async () => {
    const res = await sPatch(opsWrite, `/${id}/fail`, { reason: "Airline site down" });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("HAS_BOARDING_PASS");
  });

  it("complete needs a reason for every passenger not checked in", async () => {
    const res = await sPatch(opsWrite, `/${id}/complete`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("ITEM_REASON_REQUIRED");
    expect(res.body.error).toContain("Pax Two");
    expect(emails).toHaveLength(0);
  });

  it("complete → COMPLETED, ONE email to requester + passengers, portal link only, no PNR, no attachment", async () => {
    const res = await sPatch(opsWrite, `/${id}/complete`, { itemFailures: { [items[1]._id]: "Passport details missing" } });
    expect(res.status).toBe(200);
    expect(res.body.request.status).toBe("COMPLETED");
    expect(res.body.request.items.map((i: any) => i.status)).toEqual(["CHECKED_IN", "FAILED"]);
    expect(emails).toHaveLength(1);
    const m = emails[0];
    expect(m.event).toBe("webcheckin_completed");
    expect(m.to.sort()).toEqual(["pax1@a.test", "pax2@a.test"]);
    expect(m.attachments).toBeUndefined();
    expect(m.html + m.text).not.toMatch(/PNRA1|12A|barcode/i);
    expect(m.html).toContain("/profile/customer?tab=travel-documents");
    expect(m.text).toContain("Passport details missing");
    // A second complete is refused and sends nothing.
    expect((await sPatch(opsWrite, `/${id}/complete`)).status).toBe(409);
    expect(emails).toHaveLength(1);
  });

  it("per-passenger download: pax1 gets their own pass, NOT pax2's; ORG gets any", async () => {
    const own = await get(pax1, `/web-checkin/${id}/items/${items[0]._id}/download`);
    expect(own.status).toBe(200);
    // Server-built name, not Ops' "pax1-v2.pdf"; no doubled airline code ("6E 101" with airline "6E").
    expect(presigns.at(-1)).toMatchObject({ forceDownload: true, filename: "6E101-Pax-One-DEL-BOM.pdf" });
    // pax2's item has no file here; make the F-1 case explicit with a pass on both.
    expect((await get(pax1, `/web-checkin/${id}/items/${items[1]._id}/download`)).status).toBe(404);
    expect((await get(pax2, `/web-checkin/${id}/items/${items[0]._id}/download`)).status).toBe(404);
    expect((await get(leaderA, `/web-checkin/${id}/items/${items[0]._id}/download`)).status).toBe(200);
  });

  it("F-1: with a pass for each passenger, neither can download the other's", async () => {
    const m: any = await WebCheckinRequest.findOne({ manualBookingId: multi._id, legIndex: 1 }).lean();
    const mid = String(m._id);
    await sPatch(opsWrite, `/${mid}/pick-up`);
    // Pax One gets a PDF, Pax Two a PNG, both under Ops-chosen names the customer must never see.
    const [up1, up2] = m.items;
    expect((await sUpload(opsWrite, `/${mid}/items/${up1._id}/boarding-pass`, "OPS scan 001.pdf")).status).toBe(200);
    expect((await sUpload(opsWrite, `/${mid}/items/${up2._id}/boarding-pass`, "OPS scan 002.PNG", "image/png")).status).toBe(200);
    // Not downloadable until COMPLETED.
    expect((await get(pax1, `/web-checkin/${mid}/items/${m.items[0]._id}/download`)).status).toBe(404);
    expect((await sPatch(opsWrite, `/${mid}/complete`)).status).toBe(200);
    const [i1, i2] = m.items;
    expect((await get(pax1, `/web-checkin/${mid}/items/${i1._id}/download`)).status).toBe(200);
    expect(presigns.at(-1)).toMatchObject({ forceDownload: true, filename: "EK510-Pax-One-DXB-DEL.pdf" });
    expect((await get(pax1, `/web-checkin/${mid}/items/${i2._id}/download`)).status).toBe(404);
    expect((await get(pax2, `/web-checkin/${mid}/items/${i2._id}/download`)).status).toBe(200);
    expect(presigns.at(-1)).toMatchObject({ forceDownload: true, filename: "EK510-Pax-Two-DXB-DEL.png" });
    expect((await get(pax2, `/web-checkin/${mid}/items/${i1._id}/download`)).status).toBe(404);
    // OWN view lists only their own item, with the pass flag.
    const view = await get(pax2, `/${multi.bookingRef}/web-checkin`);
    // Ops' file name never reaches a customer response.
    for (const who of [pax1, pax2, leaderA]) {
      const body = JSON.stringify((await get(who, `/${multi.bookingRef}/web-checkin`)).body);
      expect(body).not.toMatch(/OPS scan|originalFilename/);
    }
    expect(view.body.legs[1].request.items).toEqual([expect.objectContaining({ passengerName: "Pax Two", hasBoardingPass: true })]);
  });

  it("fail: reason required; FAILED sends one email with the reason", async () => {
    const r: any = await WebCheckinRequest.findOne({ manualBookingId: unknownTime._id }).lean();
    expect((await sPatch(opsWrite, `/${r._id}/fail`, {})).status).toBe(400);
    expect((await sPatch(opsWrite, `/${r._id}/fail`, { reason: "   " })).body.code).toBe("REASON_REQUIRED");
    const res = await sPatch(opsWrite, `/${r._id}/fail`, { reason: "Airline does not offer web check-in" });
    expect(res.status).toBe(200);
    expect(res.body.request).toMatchObject({ status: "FAILED", failureReason: "Airline does not offer web check-in" });
    expect(emails).toHaveLength(1);
    expect(emails[0].event).toBe("webcheckin_failed");
    expect(emails[0].to).toEqual(["pax1@a.test"]);
    // The customer sees the reason and can ask again: a new request, since the old one is closed.
    const view = await get(pax1, `/${unknownTime.bookingRef}/web-checkin`);
    expect(view.body.legs[0].request).toMatchObject({ status: "FAILED", failureReason: "Airline does not offer web check-in" });
    const again = await post(pax1, `/${unknownTime.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    expect(again.status).toBe(201);
  });
});

describe("customer — cancel", () => {
  it("only REQUESTED; requester or ORG; another passenger is refused", async () => {
    // Leg 0 of the multi-leg booking was requested by the leader; pax1 is on it but didn't raise it.
    const r: any = await WebCheckinRequest.findOne({ manualBookingId: multi._id, legIndex: 0 }).lean();
    expect((await post(pax1, `/web-checkin/${r._id}/cancel`)).status).toBe(403);
    const ok = await post(leaderA, `/web-checkin/${r._id}/cancel`);
    expect(ok.status).toBe(200);
    expect(ok.body.request.status).toBe("CANCELLED");
    expect((await post(leaderA, `/web-checkin/${r._id}/cancel`)).status).toBe(409);
    // Requester cancels their own.
    const mine = await post(pax1, `/${multi.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    expect(mine.status).toBe(201);
    expect((await post(pax1, `/web-checkin/${mine.body.results[0].request._id}/cancel`)).status).toBe(200);
  });

  it("a cancel bumps the version, so a stale Ops copy can't revive it", async () => {
    const created = await post(pax1, `/${multi.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    const rid = created.body.results[0].request._id;
    const stale: any = await WebCheckinRequest.findById(rid);
    expect((await post(pax1, `/web-checkin/${rid}/cancel`)).status).toBe(200);
    stale.status = "IN_PROGRESS";
    await expect(stale.save()).rejects.toMatchObject({ name: "VersionError" });
    expect(((await WebCheckinRequest.findById(rid).lean()) as any).status).toBe("CANCELLED");
  });
});

/* ═══════════════════ booking changed under a request ═══════════════════ */
describe("bookingChanged — the request's snapshot vs the booking now (read-only)", async () => {
  const { bookingChangeReport } = await import("../services/webCheckin.js");
  const d1 = new Date("2027-03-10T00:00:00.000Z");
  const req = {
    legIndex: 1,
    leg: { origin: "DXB", destination: "DEL", flightNo: "EK 510", departDate: d1, departTime: "22:15" },
    items: [
      { passengerName: "Pax One", passengerEmail: "pax1@a.test" },
      { passengerName: "Baby Three" },
    ],
  };
  const booking = () => ({
    status: "CONFIRMED",
    isActive: true,
    itinerary: {
      legs: [
        { origin: "DEL", destination: "DXB", flightNo: "EK 511", departDate: new Date("2027-03-03T00:00:00.000Z"), departTime: "10:00" },
        { origin: "DXB", destination: "DEL", flightNo: "EK510", departDate: new Date("2027-03-09T18:30:00.000Z"), departTime: "22:15" },
      ],
    },
    passengers: [{ name: "Pax One", email: "PAX1@a.test" }, { name: "baby three" }],
  });
  const reasons = (b: any) => bookingChangeReport(req, b).reasons;

  it("unchanged booking → changed: false (flight number spacing, case and IST-midnight dates are not changes)", () => {
    expect(bookingChangeReport(req, booking())).toEqual({ changed: false, reasons: [] });
  });
  it("cancelled (Manual Bookings or SBT)", () => {
    expect(reasons({ ...booking(), status: "CANCELLED" })).toEqual(["The booking has been cancelled."]);
    expect(reasons({ ...booking(), sbtLink: { sbtStatus: "CANCEL_PENDING" } })).toEqual(["The booking is being cancelled."]);
  });
  it("back to pending", () => {
    expect(reasons({ ...booking(), status: "WIP" })).toEqual(["The booking is no longer confirmed (now wip)."]);
  });
  it("deleted: soft (isActive false) and gone", () => {
    expect(reasons({ ...booking(), isActive: false })).toEqual(["The booking has been deleted."]);
    expect(bookingChangeReport(req, null)).toEqual({ changed: true, reasons: ["The booking has been deleted."] });
  });
  it("flight number / date / time / sector changed — each named", () => {
    const b: any = booking();
    b.itinerary.legs[1] = { ...b.itinerary.legs[1], flightNo: "EK 512", departDate: new Date("2027-03-11T00:00:00.000Z"), departTime: "02:40", origin: "SHJ" };
    expect(reasons(b)).toEqual([
      "Sector changed from DXB → DEL to SHJ → DEL.",
      "Flight number changed from EK 510 to EK 512.",
      "Departure date changed from 10 Mar 2027 to 11 Mar 2027.",
      "Departure time changed from 22:15 to 02:40.",
    ]);
  });
  it("destination changed", () => {
    const b: any = booking();
    b.itinerary.legs[1].destination = "BOM";
    expect(reasons(b)).toEqual(["Sector changed from DXB → DEL to DXB → BOM."]);
  });
  it("leg removed", () => {
    const b: any = booking();
    b.itinerary.legs = b.itinerary.legs.slice(0, 1);
    expect(reasons(b)).toEqual(["This flight (leg 2) is no longer on the booking."]);
  });
  it("a passenger on the request is no longer on the booking (by email, else by name)", () => {
    expect(reasons({ ...booking(), passengers: [{ name: "Baby Three" }] })).toEqual(["Pax One is no longer on the booking."]);
    expect(reasons({ ...booking(), passengers: [{ name: "Pax 1 renamed", email: "pax1@a.test" }] })).toEqual(["Baby Three is no longer on the booking."]);
  });
});

describe("bookingChanged through the routes", () => {
  let b: any;
  let id = "";
  beforeAll(async () => {
    b = await mb({
      workspaceId: custA,
      type: "FLIGHT",
      createdBy: opsWrite._id,
      itinerary: { legs: [{ origin: "DEL", destination: "BLR", airline: "6E", flightNo: "6E 202", departDate: dayUtc(inDays(5)), departTime: "07:05" }] },
      passengers: [{ name: "Pax One", email: "pax1@a.test" }],
    });
    const r = await post(pax1, `/${b.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    expect(r.status).toBe(201);
    id = r.body.results[0].request._id;
  });
  const raw = (set: any) => ManualBooking.collection.updateOne({ _id: b._id }, { $set: set });

  it("unchanged → changed: false on list and detail", async () => {
    expect((await sGet(opsWrite, `/${id}`)).body.request.bookingChanged).toEqual({ changed: false, reasons: [] });
    const row = (await sGet(opsWrite, "/")).body.requests.find((x: any) => x._id === id);
    expect(row.bookingChanged).toEqual({ changed: false, reasons: [] });
  });

  it("time edited on the booking → warning on read; the request itself is NOT rewritten", async () => {
    const before: any = await WebCheckinRequest.findById(id).lean();
    await raw({ "itinerary.legs.0.departTime": "09:40" });
    const res = await sGet(opsWrite, `/${id}`);
    expect(res.body.request.bookingChanged).toEqual({ changed: true, reasons: ["Departure time changed from 07:05 to 09:40."] });
    const after: any = await WebCheckinRequest.findById(id).lean();
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(after.__v).toBe(before.__v);
    expect(after.leg.departTime).toBe("07:05");
    await raw({ "itinerary.legs.0.departTime": "07:05" });
  });

  it("cancelled booking: customer gets no Initiate (eligible false, CANCELLED) and POST is 409; the open request stays visible to both", async () => {
    await raw({ status: "CANCELLED" });
    const g = await get(pax1, `/${b.bookingRef}/web-checkin`);
    expect(g.status).toBe(200);
    expect(g.body).toMatchObject({ eligible: false, reason: "CANCELLED", passengers: [] });
    expect(g.body.legs[0].request).toMatchObject({ _id: id, status: "REQUESTED" });
    const p = await post(pax1, `/${b.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    expect(p.status).toBe(409);
    expect(p.body.code).toBe("BOOKING_CANCELLED");
    const d = await sGet(opsWrite, `/${id}`);
    expect(d.body.request.bookingChanged).toEqual({ changed: true, reasons: ["The booking has been cancelled."] });
  });

  it("Ops can still fail it with a reason; complete also stays possible (Ops decides)", async () => {
    const other = await mb({
      workspaceId: custA, type: "FLIGHT", createdBy: opsWrite._id,
      itinerary: { legs: [{ origin: "DEL", destination: "HYD", flightNo: "AI 5", departDate: dayUtc(inDays(6)), departTime: "11:00" }] },
      passengers: [{ name: "Pax One", email: "pax1@a.test" }],
    });
    const c = await post(pax1, `/${other.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    const cid = c.body.results[0].request._id;
    await ManualBooking.collection.updateOne({ _id: other._id }, { $set: { status: "CANCELLED" } });
    await sPatch(opsWrite, `/${cid}/pick-up`);
    const item = (await sGet(opsWrite, `/${cid}`)).body.request.items[0]._id;
    expect((await sUpload(opsWrite, `/${cid}/items/${item}/boarding-pass`)).status).toBe(200);
    expect((await sPatch(opsWrite, `/${cid}/complete`)).status).toBe(200);

    const f = await sPatch(opsWrite, `/${id}/fail`, { reason: "Booking cancelled" });
    expect(f.status).toBe(200);
    expect(f.body.request.status).toBe("FAILED");
  });

  it("soft-deleted booking: warning for Ops, uniform 404 for the customer", async () => {
    const x = await mb({
      workspaceId: custA, type: "FLIGHT", createdBy: opsWrite._id,
      itinerary: { legs: [{ origin: "DEL", destination: "CCU", flightNo: "6E 9", departDate: dayUtc(inDays(7)), departTime: "06:00" }] },
      passengers: [{ name: "Pax One", email: "pax1@a.test" }],
    });
    const c = await post(pax1, `/${x.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    const xid = c.body.results[0].request._id;
    await ManualBooking.collection.updateOne({ _id: x._id }, { $set: { isActive: false } });
    expect((await sGet(opsWrite, `/${xid}`)).body.request.bookingChanged.reasons).toEqual(["The booking has been deleted."]);
    expect((await get(pax1, `/${x.bookingRef}/web-checkin`)).status).toBe(404);
  });

  it("hard-deleted booking: still listed for ALL-scope staff with the warning, and can be failed; hidden from OWN-scope staff", async () => {
    const x = await mb({
      workspaceId: custA, type: "FLIGHT", createdBy: opsOwn._id,
      itinerary: { legs: [{ origin: "DEL", destination: "IXC", flightNo: "6E 7", departDate: dayUtc(inDays(8)), departTime: "08:00" }] },
      passengers: [{ name: "Pax One", email: "pax1@a.test" }],
    });
    const c = await post(pax1, `/${x.bookingRef}/web-checkin`, { legIndexes: [0], passengerIndexes: [0] });
    const xid = c.body.results[0].request._id;
    expect((await sGet(opsOwn, `/${xid}`)).status).toBe(200); // creator sees it while the booking exists
    await ManualBooking.collection.deleteOne({ _id: x._id });
    const row = (await sGet(opsWrite, "/")).body.requests.find((r: any) => r._id === xid);
    expect(row.bookingChanged).toEqual({ changed: true, reasons: ["The booking has been deleted."] });
    expect((await sGet(opsOwn, `/${xid}`)).status).toBe(404);
    expect((await sPatch(opsWrite, `/${xid}/fail`, { reason: "Booking deleted" })).status).toBe(200);
  });
});
