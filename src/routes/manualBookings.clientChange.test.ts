// Client change on a saved Manual Booking (2026-12-19), end to end through
// supertest against REAL collections (MongoMemoryServer) and the REAL router
// + model. Same fakes as manualBookings.hardening.test.ts (S3, geo, queue).
//
// Pinned:
//   - GET /:id carries clientName (never blank for a known client) and
//     clientLock (services/manualBookingClientLock.ts);
//   - PUT /:id changes the client for HOUSE staff while no live invoice exists
//     (any status, incl. Done), records it in clientMoves, and refuses it with
//     CLIENT_LOCKED once a live invoice / linked request / SBT link / open
//     payment link exists; a cancelled invoice unlocks it again;
//   - a tenant caller's workspaceId is still dropped unread (hardening test).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:27017/manual-bookings-client-change-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

vi.mock("../middleware/auth.js", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
  default: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../utils/s3Upload.js", () => ({ uploadBufferToS3: async () => ({ bucket: "b", key: "k", url: "u" }) }));
vi.mock("../utils/s3Presign.js", () => ({ presignGetObject: async () => "signed://k" }));
vi.mock("../config/aws.js", () => ({ s3: { send: async () => ({}) } }));
vi.mock("../services/location.service.js", () => ({
  resolveActorFromRequest: async () => ({
    location: { city: null, rawCity: null, source: "private-ip", confidence: 0, reason: "test" },
  }),
}));
vi.mock("../services/documentExtraction.service.js", () => ({ enqueueExtraction: async () => null }));
vi.mock("../services/taskAutomation.js", () => ({ triggerTaskAutomation: async () => null }));

const { HOUSE_WORKSPACE_ID } = await import("../utils/bookingAccess.js");
const { default: router } = await import("./manualBookings.js");

const CLIENT_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const CLIENT_A_WS = "bbbbbbbbbbbbbbbbbbbbbbbb";
const CLIENT_B = "cccccccccccccccccccccccc";
const CLIENT_GONE = "dddddddddddddddddddddddd";
const HOUSE_CUSTOMER_ID = "6a4e0d2ea90c293c9e129f48";
const TENANT_STAFF = "507f1f77bcf86cd799439011";
const HOUSE_STAFF = "507f1f77bcf86cd799439022";

type Caller = { userId: string; customerId?: string | null; workspaceObjectId?: string };
const HOUSE: Caller = { userId: HOUSE_STAFF, customerId: null, workspaceObjectId: HOUSE_WORKSPACE_ID };
const TENANT_A: Caller = { userId: TENANT_STAFF, customerId: CLIENT_A, workspaceObjectId: CLIENT_A_WS };

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  const c: Caller = JSON.parse(String(req.headers["x-caller"] || "{}"));
  req.user = { _id: c.userId, sub: c.userId, email: "ops@test.local", name: "Ops Person", roles: ["ADMIN"] };
  req.workspace = { customerId: c.customerId ?? null };
  req.workspaceObjectId = c.workspaceObjectId;
  req.permissionScope = "ALL";
  next();
});
app.use("/", router);
const as = (c: Caller) => ({ "x-caller": JSON.stringify(c) });
const oid = (s: string) => new mongoose.Types.ObjectId(s);
const col = (n: string) => mongoose.connection.db!.collection(n);

// Pending flight: clears the create rules without an attachment.
const flight = (over: Record<string, any> = {}) => ({
  workspaceId: CLIENT_A,
  type: "FLIGHT",
  supplierName: "Test Supplier",
  givenBy: "Ops Desk",
  travelDate: "2027-01-10",
  passengers: [{ name: "Priya", type: "ADULT" }],
  pricing: { actualPrice: 1000, quotedPrice: 1200, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR" },
  ...over,
});
async function newBooking(): Promise<string> {
  const r = await request(app).post("/").set(as(HOUSE)).send(flight());
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return String(r.body.booking._id);
}
const getOne = (id: string, c: Caller = HOUSE) => request(app).get(`/${id}`).set(as(c));
const put = (id: string, body: any, c: Caller = HOUSE) => request(app).put(`/${id}`).set(as(c)).send(body);
const row = (id: string) => col("manualbookings").findOne({ _id: oid(id) }) as Promise<any>;

/** What invoice generation writes (services/invoiceGeneration.service.ts claim). */
async function invoiceIt(id: string, status = "SENT") {
  const invId = new mongoose.Types.ObjectId();
  await col("invoices").insertOne({ _id: invId, invoiceNo: "PT/26-27/0042", status, bookingIds: [oid(id)] });
  await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { status: "INVOICED", invoiceId: invId, invoiceRaisedDate: new Date() } });
  return invId;
}
/** What POST /invoices/:id/cancel and cancel-for-reissue write. */
async function cancelInvoice(id: string, invId: mongoose.Types.ObjectId, deleteIt = false) {
  if (deleteIt) await col("invoices").deleteOne({ _id: invId });
  else await col("invoices").updateOne({ _id: invId }, { $set: { status: "CANCELLED" } });
  await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { status: "CONFIRMED", invoiceId: null, invoiceRaisedDate: null } });
}

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await col("customers").insertMany([
    { _id: oid(CLIENT_A), name: "Acme", legalName: "Acme Travel Pvt Ltd", status: "ACTIVE" },
    { _id: oid(CLIENT_B), name: "Beta", legalName: "Beta Industries Ltd", status: "ACTIVE" },
    { _id: oid(CLIENT_GONE), name: "Gone", legalName: "Gone Ltd", status: "INACTIVE" },
    { _id: oid(HOUSE_CUSTOMER_ID), name: "Plumtrips (House)", legalName: "Plumtrips (House)", status: "ACTIVE" },
  ]);
});

describe("GET /:id — client name and lock", () => {
  it("new booking: name shown, editable for staff, locked (HOUSE_ONLY) for a tenant", async () => {
    const id = await newBooking();
    const staff = await getOne(id);
    expect(staff.status).toBe(200);
    expect(staff.body.booking.clientName).toBe("Acme Travel Pvt Ltd");
    expect(staff.body.booking.clientLock).toEqual({ locked: false });
    const tenant = await getOne(id, TENANT_A);
    expect(tenant.body.booking.clientName).toBe("Acme Travel Pvt Ltd");
    expect(tenant.body.booking.clientLock).toMatchObject({ locked: true, reason: "HOUSE_ONLY" });
  });

  it("Done (authorized) but not invoiced: still editable, name shown", async () => {
    const id = await newBooking();
    await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { status: "CONFIRMED" } });
    const r = await getOne(id);
    expect(r.body.booking.clientName).toBe("Acme Travel Pvt Ltd");
    expect(r.body.booking.clientLock).toEqual({ locked: false });
  });

  it("live invoice: locked with the invoice number; cancelled or cancelled-for-reissue: unlocked again", async () => {
    for (const deleteIt of [false, true]) {
      const id = await newBooking();
      const invId = await invoiceIt(id);
      const locked = await getOne(id);
      expect(locked.body.booking.clientName).toBe("Acme Travel Pvt Ltd");
      expect(locked.body.booking.clientLock).toMatchObject({ locked: true, reason: "INVOICED", invoiceNo: "PT/26-27/0042" });
      await cancelInvoice(id, invId, deleteIt);
      const open = await getOne(id);
      expect(open.body.booking.clientName).toBe("Acme Travel Pvt Ltd");
      expect(open.body.booking.clientLock).toEqual({ locked: false });
    }
  });

  it("a DRAFT invoice counts as live", async () => {
    const id = await newBooking();
    await invoiceIt(id, "DRAFT");
    expect((await getOne(id)).body.booking.clientLock).toMatchObject({ locked: true, reason: "INVOICED" });
  });

  it("linked request, SBT link and open payment link lock it", async () => {
    const a = await newBooking();
    await col("manualbookings").updateOne({ _id: oid(a) }, { $set: { sourceBookingId: new mongoose.Types.ObjectId() } });
    expect((await getOne(a)).body.booking.clientLock).toMatchObject({ locked: true, reason: "LINKED_REQUEST" });

    const c = await newBooking();
    await col("paymentrequests").insertOne({ subject: "BOOKING", subjectId: oid(c), bookingIds: [oid(c)], status: "OPEN" });
    expect((await getOne(c)).body.booking.clientLock).toMatchObject({ locked: true, reason: "PAYMENT_LINKS" });
    await col("paymentrequests").updateMany({}, { $set: { status: "CANCELLED" } });
    expect((await getOne(c)).body.booking.clientLock).toEqual({ locked: false });
  });
});

// SBT-linked bookings (2026-12-19 narrowing). Shaped as services/sbtManualLink.ts
// links them: sourceBookingId = the SBT booking's id, sbtLink.bookerKind set,
// a staff booking on the House customer.
describe("SBT-linked bookings — only the client's own SBT bookings lock the client", () => {
  async function sbtLinked(bookerKind: "CLIENT" | "HOUSE_STAFF" | null, workspaceId: string) {
    const id = await newBooking();
    const sbtId = new mongoose.Types.ObjectId();
    await col("manualbookings").updateOne({ _id: oid(id) }, {
      $set: {
        workspaceId: oid(workspaceId), source: "SBT_AUTO", sourceBookingId: sbtId, status: "CONFIRMED",
        sbtLink: {
          model: "SBTBooking", bookingId: sbtId, createdVia: "AUTO", pricingBasis: "MARGIN_RECORD", sbtStatus: "CONFIRMED",
          ...(bookerKind ? { bookerKind } : {}),
        },
      },
    });
    return id;
  }

  it("staff-booked (HOUSE_STAFF), not invoiced: editable, and staff can set the real customer", async () => {
    const id = await sbtLinked("HOUSE_STAFF", HOUSE_CUSTOMER_ID);
    const r = await getOne(id);
    expect(r.body.booking.clientName).toBe("Plumtrips (House)");
    expect(r.body.booking.clientLock).toEqual({ locked: false });
    const moved = await put(id, { workspaceId: CLIENT_B });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    const doc = await row(id);
    expect(String(doc.workspaceId)).toBe(CLIENT_B);
    expect(doc.clientMoves[0]).toMatchObject({ fromName: "Plumtrips (House)", toName: "Beta Industries Ltd" });
    expect(doc.sbtLink.bookerKind).toBe("HOUSE_STAFF");
    // Still a staff booking after the move: Ops can correct it again.
    expect((await getOne(id)).body.booking.clientLock).toEqual({ locked: false });
  });

  it("client-booked (CLIENT): locked as SBT_LINKED with the SBT message, not the approval-request one", async () => {
    const id = await sbtLinked("CLIENT", CLIENT_A);
    const lock = (await getOne(id)).body.booking.clientLock;
    expect(lock).toMatchObject({ locked: true, reason: "SBT_LINKED" });
    expect(lock.message).toContain("linked to an SBT booking");
    expect(lock.message).not.toContain("approval request");
    const r = await put(id, { workspaceId: CLIENT_B });
    expect([r.status, r.body.code, r.body.reason]).toEqual([400, "CLIENT_LOCKED", "SBT_LINKED"]);
    expect(String((await row(id)).workspaceId)).toBe(CLIENT_A);
  });

  it("staff-booked with a live invoice: still locked (INVOICED guard unchanged)", async () => {
    const id = await sbtLinked("HOUSE_STAFF", HOUSE_CUSTOMER_ID);
    const invId = await invoiceIt(id);
    expect((await getOne(id)).body.booking.clientLock).toMatchObject({ locked: true, reason: "INVOICED" });
    await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { status: "CONFIRMED" } }); // invoice still live
    const r = await put(id, { workspaceId: CLIENT_B });
    expect([r.status, r.body.reason]).toEqual([400, "INVOICED"]);
    await cancelInvoice(id, invId);
    expect((await getOne(id)).body.booking.clientLock).toEqual({ locked: false });
  });

  it("staff-booked with an open payment link, or seen by a tenant: still locked", async () => {
    const id = await sbtLinked("HOUSE_STAFF", HOUSE_CUSTOMER_ID);
    await col("paymentrequests").insertOne({ subject: "BOOKING", subjectId: oid(id), bookingIds: [oid(id)], status: "PAID" });
    expect((await getOne(id)).body.booking.clientLock).toMatchObject({ locked: true, reason: "PAYMENT_LINKS" });
    // (a tenant can't read a House booking at all, so: one moved to its company)
    const other = await sbtLinked("HOUSE_STAFF", CLIENT_A);
    expect((await getOne(other, TENANT_A)).body.booking.clientLock).toMatchObject({ locked: true, reason: "HOUSE_ONLY" });
  });

  it("no bookerKind (older rows): editable on House, locked on a real customer", async () => {
    const onHouse = await sbtLinked(null, HOUSE_CUSTOMER_ID);
    expect((await getOne(onHouse)).body.booking.clientLock).toEqual({ locked: false });
    const onClient = await sbtLinked(null, CLIENT_A);
    expect((await getOne(onClient)).body.booking.clientLock).toMatchObject({ locked: true, reason: "SBT_LINKED" });
  });
});

describe("PUT /:id — client change", () => {
  it("staff change the client on a Done, un-invoiced booking; the move is recorded", async () => {
    const id = await newBooking();
    await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { status: "CONFIRMED" } });
    const r = await put(id, { workspaceId: CLIENT_B, notes: "moved" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const doc = await row(id);
    expect(String(doc.workspaceId)).toBe(CLIENT_B);
    expect(doc.notes).toBe("moved");
    expect(doc.clientMoves).toHaveLength(1);
    expect(doc.clientMoves[0]).toMatchObject({ fromName: "Acme Travel Pvt Ltd", toName: "Beta Industries Ltd", byName: "Ops Person" });
    expect(String(doc.clientMoves[0].from)).toBe(CLIENT_A);
    expect((await getOne(id)).body.booking.clientName).toBe("Beta Industries Ltd");
  });

  it("an unchanged workspaceId is not a change (the form always sends it)", async () => {
    const id = await newBooking();
    const r = await put(id, { workspaceId: CLIENT_A, notes: "x" });
    expect(r.status).toBe(200);
    expect((await row(id)).clientMoves).toBeUndefined();
  });

  it("refused once a live invoice exists; allowed again after it is cancelled", async () => {
    const id = await newBooking();
    const invId = await invoiceIt(id);
    const refused = await put(id, { workspaceId: CLIENT_B });
    expect(refused.status).toBe(400); // the existing "Cannot edit an invoiced booking"
    expect(String((await row(id)).workspaceId)).toBe(CLIENT_A);

    // An invoice live but the booking not (yet) INVOICED: the lock itself answers.
    await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { status: "CONFIRMED" } });
    const locked = await put(id, { workspaceId: CLIENT_B });
    expect([locked.status, locked.body.code, locked.body.reason]).toEqual([400, "CLIENT_LOCKED", "INVOICED"]);

    await cancelInvoice(id, invId);
    const ok = await put(id, { workspaceId: CLIENT_B });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(String((await row(id)).workspaceId)).toBe(CLIENT_B);
  });

  it("refused for a request-linked booking, an inactive client or House", async () => {
    const id = await newBooking();
    expect((await put(id, { workspaceId: CLIENT_GONE })).body.code).toBe("TARGET_NOT_FOUND");
    expect((await put(id, { workspaceId: HOUSE_CUSTOMER_ID })).body.code).toBe("TARGET_INVALID");
    expect((await put(id, { workspaceId: "not-an-id" })).body.code).toBe("TARGET_INVALID");
    await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { sourceBookingId: new mongoose.Types.ObjectId() } });
    const r = await put(id, { workspaceId: CLIENT_B, sourceBookingId: (await row(id)).sourceBookingId.toHexString() });
    expect([r.status, r.body.reason]).toEqual([400, "LINKED_REQUEST"]);
    expect(String((await row(id)).workspaceId)).toBe(CLIENT_A);
  });

  it("a tenant caller's workspaceId is still dropped unread", async () => {
    const id = await newBooking();
    const r = await put(id, { workspaceId: CLIENT_B, notes: "tenant" }, TENANT_A);
    expect(r.status).toBe(200);
    const doc = await row(id);
    expect(String(doc.workspaceId)).toBe(CLIENT_A);
    expect(doc.notes).toBe("tenant");
  });
});
