// Manual Booking prices on edit (2026-12-20): their own lock, end to end
// through supertest against REAL collections (MongoMemoryServer) and the REAL
// router + model. Same harness as manualBookings.clientChange.test.ts.
//
// Pinned (services/manualBookingClientLock.ts pricingLockFor):
//   - manual booking, not invoiced: both prices editable, totals recomputed;
//   - staff-booked SBT: actual AND quoted editable (2026-12-20), each
//     recomputed and recorded in pricingLocked.history (ACTUAL_EDIT /
//     QUOTED_EDIT), the original SBT figures kept; GST refused;
//   - client-booked SBT (and an older link with no bookerKind): all refused;
//   - live invoice or open/paid payment link: all refused; reopened after
//     the invoice / link is cancelled;
//   - approval-request booking and a tenant caller: still editable.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:27017/manual-bookings-pricing-lock-test";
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

const PRICES = (over: Record<string, any> = {}) => ({
  pricing: { actualPrice: 1000, quotedPrice: 1200, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR", ...over },
});
const lockOf = async (id: string, c: Caller = HOUSE) => (await getOne(id, c)).body.booking.pricingLock;
const OPEN = { actualPrice: false, quotedPrice: false, gst: false };

/** Shaped as services/sbtManualLink.ts links it: Done, SBT price lock set. */
async function sbtLinked(bookerKind: "CLIENT" | "HOUSE_STAFF" | null, workspaceId = HOUSE_CUSTOMER_ID) {
  const id = await newBooking();
  const sbtId = new mongoose.Types.ObjectId();
  await col("manualbookings").updateOne({ _id: oid(id) }, {
    $set: {
      workspaceId: oid(workspaceId), source: "SBT_AUTO", sourceBookingId: sbtId, status: "CONFIRMED",
      sbtLink: {
        model: "SBTBooking", bookingId: sbtId, createdVia: "AUTO", pricingBasis: "MARGIN_RECORD", sbtStatus: "CONFIRMED",
        ...(bookerKind ? { bookerKind } : {}),
      },
      pricingLocked: {
        at: new Date(), by: "SYSTEM", reason: "SBT_API_PRICE",
        actualPrice: 1000, quotedPrice: 1200, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR", type: "FLIGHT",
      },
    },
  });
  return id;
}

describe("manual booking, not invoiced", () => {
  it("both prices editable; the save recomputes diff / GST / grand total", async () => {
    const id = await newBooking();
    expect(await lockOf(id)).toEqual(OPEN);
    const r = await put(id, PRICES({ actualPrice: 2000, quotedPrice: 2590 }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const doc = await row(id);
    // ON_MARKUP 18%: diff 590 → GST 90, base 500; client pays the quoted price.
    expect(doc.pricing).toMatchObject({ actualPrice: 2000, quotedPrice: 2590, diff: 590, gstAmount: 90, basePrice: 500, grandTotal: 2590 });
  });

  it("GST mode / % editable too (ON_FULL recompute)", async () => {
    const id = await newBooking();
    const r = await put(id, PRICES({ gstMode: "ON_FULL", gstPercent: 5 }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await row(id)).pricing).toMatchObject({ gstMode: "ON_FULL", gstPercent: 5, gstAmount: 60, grandTotal: 1260 });
  });
});

describe("staff-booked SBT (bookerKind HOUSE_STAFF)", () => {
  it("lock: GST locked, actual AND quoted editable", async () => {
    const id = await sbtLinked("HOUSE_STAFF");
    expect(await lockOf(id)).toMatchObject({ actualPrice: false, quotedPrice: false, gst: true, reason: "SBT_ACTUAL" });
  });

  it("a quoted change saves, recomputes, is recorded (QUOTED_EDIT); the SBT figures are kept", async () => {
    const id = await sbtLinked("HOUSE_STAFF");
    const r = await put(id, PRICES({ quotedPrice: 1500 }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const doc = await row(id);
    expect(doc.pricing).toMatchObject({ actualPrice: 1000, quotedPrice: 1500, diff: 500, grandTotal: 1500 });
    expect(doc.pricingLocked).toMatchObject({ actualPrice: 1000, quotedPrice: 1200 });
    expect(doc.pricingLocked.history).toHaveLength(1);
    expect(doc.pricingLocked.history.at(-1)).toMatchObject({
      action: "QUOTED_EDIT", by: "Ops Person", before: { quotedPrice: 1200 }, after: { quotedPrice: 1500 },
    });
    // A later edit that re-sends the new figures is fine (the model guard agrees).
    const again = await put(id, { ...PRICES({ quotedPrice: 1500 }), notes: "later" });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect((await row(id)).pricingLocked.history).toHaveLength(1);
  });

  it("an actual change saves, recomputes, is recorded (ACTUAL_EDIT); the SBT figures are kept", async () => {
    const id = await sbtLinked("HOUSE_STAFF");
    const r = await put(id, PRICES({ actualPrice: 900 }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const doc = await row(id);
    // ON_MARKUP 18% (fixed): diff 300 → GST 45.76, base 254.24; client pays the quoted price.
    expect(doc.pricing).toMatchObject({ actualPrice: 900, quotedPrice: 1200, diff: 300, gstMode: "ON_MARKUP", gstPercent: 18, grandTotal: 1200 });
    expect(doc.pricing.gstAmount).toBeCloseTo(45.76, 2);
    expect(doc.pricing.basePrice).toBeCloseTo(254.24, 2);
    expect(doc.pricingLocked).toMatchObject({ actualPrice: 1000, quotedPrice: 1200 });
    expect(doc.pricingLocked.history).toHaveLength(1);
    expect(doc.pricingLocked.history[0]).toMatchObject({
      action: "ACTUAL_EDIT", by: "Ops Person", before: { actualPrice: 1000 }, after: { actualPrice: 900 },
    });
    expect(doc.pricingLocked.history[0].at).toBeInstanceOf(Date);
    // Re-sending the edited actual with another change: no new entry.
    expect((await put(id, { ...PRICES({ actualPrice: 900 }), notes: "later" })).status).toBe(200);
    expect((await row(id)).pricingLocked.history).toHaveLength(1);
  });

  it("both changed in one save → one ACTUAL_EDIT + one QUOTED_EDIT; later edits chain from the edited figures", async () => {
    const id = await sbtLinked("HOUSE_STAFF");
    const r = await put(id, PRICES({ actualPrice: 1100, quotedPrice: 1600 }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    let doc = await row(id);
    expect(doc.pricing).toMatchObject({ actualPrice: 1100, quotedPrice: 1600, diff: 500, grandTotal: 1600 });
    expect(doc.pricingLocked.history.map((h: any) => h.action)).toEqual(["ACTUAL_EDIT", "QUOTED_EDIT"]);
    const second = await put(id, PRICES({ actualPrice: 1050, quotedPrice: 1600 }));
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    doc = await row(id);
    expect(doc.pricingLocked.history).toHaveLength(3);
    expect(doc.pricingLocked.history[2]).toMatchObject({ action: "ACTUAL_EDIT", before: { actualPrice: 1100 }, after: { actualPrice: 1050 } });
    // The original SBT charge is never overwritten.
    expect(doc.pricingLocked).toMatchObject({ actualPrice: 1000, quotedPrice: 1200 });
  });

  it("a GST mode / % change is still refused with PRICE_LOCKED; nothing saved", async () => {
    const id = await sbtLinked("HOUSE_STAFF");
    const g = await put(id, PRICES({ gstPercent: 5 }));
    expect(g.status).toBe(400);
    expect(g.body).toMatchObject({ code: "PRICE_LOCKED", reason: "SBT_ACTUAL", fields: ["gstPercent"] });
    const m = await put(id, PRICES({ actualPrice: 900, gstMode: "ON_FULL" }));
    expect(m.status).toBe(400);
    expect(m.body).toMatchObject({ code: "PRICE_LOCKED", fields: ["gstMode"] });
    const doc = await row(id);
    expect(doc.pricing).toMatchObject({ actualPrice: 1000, quotedPrice: 1200, gstPercent: 18, gstMode: "ON_MARKUP" });
    expect(doc.pricingLocked.history ?? []).toHaveLength(0);
  });

  it("the model backstop agrees: a direct .save() may move actual on staff SBT, never on client SBT", async () => {
    const { default: ManualBooking } = await import("../models/ManualBooking.js");
    const staff = await sbtLinked("HOUSE_STAFF");
    const s = await ManualBooking.findById(staff);
    s!.set("pricing.actualPrice", 950);
    await expect(s!.save()).resolves.toBeTruthy();
    const client = await sbtLinked("CLIENT", CLIENT_A);
    const c = await ManualBooking.findById(client);
    c!.set("pricing.actualPrice", 950);
    await expect(c!.save()).rejects.toMatchObject({ code: "PRICE_LOCKED", fields: ["actualPrice"] });
  });

  it("invoiced: actual refused; after the invoice is cancelled, back to SBT_ACTUAL and actual saves", async () => {
    const id = await sbtLinked("HOUSE_STAFF");
    const invId = await invoiceIt(id);
    expect(await lockOf(id)).toMatchObject({ actualPrice: true, quotedPrice: true, gst: true, reason: "INVOICED" });
    const r = await put(id, PRICES({ actualPrice: 900 }));
    expect(r.status).toBe(400);
    expect((await row(id)).pricing.actualPrice).toBe(1000);
    await cancelInvoice(id, invId);
    expect(await lockOf(id)).toMatchObject({ actualPrice: false, quotedPrice: false, gst: true, reason: "SBT_ACTUAL" });
    const ok = await put(id, PRICES({ actualPrice: 900 }));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await row(id)).pricing.actualPrice).toBe(900);
  });

  it("live invoice on a booking not (yet) INVOICED: actual refused with PRICE_LOCKED INVOICED", async () => {
    const id = await sbtLinked("HOUSE_STAFF");
    const invId = new mongoose.Types.ObjectId();
    await col("invoices").insertOne({ _id: invId, invoiceNo: "PT/26-27/0044", status: "DRAFT", bookingIds: [oid(id)] });
    await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { invoiceId: invId } });
    const r = await put(id, PRICES({ actualPrice: 900 }));
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "PRICE_LOCKED", reason: "INVOICED", fields: ["actualPrice"] });
  });

  it("payment link (open / paid): actual refused; after the link is cancelled, actual saves", async () => {
    for (const status of ["OPEN", "PAID"]) {
      await col("paymentrequests").deleteMany({});
      const id = await sbtLinked("HOUSE_STAFF");
      await col("paymentrequests").insertOne({ subject: "BOOKING", subjectId: oid(id), bookingIds: [oid(id)], status });
      expect(await lockOf(id)).toMatchObject({ actualPrice: true, reason: "PAYMENT_LINKS" });
      const r = await put(id, PRICES({ actualPrice: 900 }));
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: "PRICE_LOCKED", reason: "PAYMENT_LINKS", fields: ["actualPrice"] });
      await col("paymentrequests").updateMany({}, { $set: { status: "CANCELLED" } });
      expect(await lockOf(id)).toMatchObject({ actualPrice: false, reason: "SBT_ACTUAL" });
      const ok = await put(id, PRICES({ actualPrice: 900 }));
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect((await row(id)).pricingLocked.history.at(-1)).toMatchObject({ action: "ACTUAL_EDIT", after: { actualPrice: 900 } });
    }
  });
});

describe("client-booked SBT (bookerKind CLIENT) and older links", () => {
  it("all locked; PUT refuses actual and quoted", async () => {
    for (const kind of ["CLIENT", null] as const) {
      const id = await sbtLinked(kind, CLIENT_A);
      expect(await lockOf(id)).toMatchObject({ actualPrice: true, quotedPrice: true, gst: true, reason: "SBT_PRICE" });
      const q = await put(id, PRICES({ quotedPrice: 1500 }));
      expect(q.status).toBe(400);
      expect(q.body).toMatchObject({ code: "PRICE_LOCKED", fields: ["quotedPrice"] });
      const a = await put(id, PRICES({ actualPrice: 900 }));
      expect(a.status).toBe(400);
      expect(a.body).toMatchObject({ code: "PRICE_LOCKED", reason: "SBT_PRICE", fields: ["actualPrice"] });
      expect((await row(id)).pricing.actualPrice).toBe(1000);
      // Unchanged figures re-sent with a note: fine.
      expect((await put(id, { ...PRICES(), notes: "ok" })).status).toBe(200);
    }
  });
});

describe("invoiced or payment-link locked", () => {
  it("live invoice: all locked with the invoice number; PUT refused; reopens after cancel / reissue", async () => {
    for (const deleteIt of [false, true]) {
      const id = await newBooking();
      const invId = await invoiceIt(id);
      expect(await lockOf(id)).toMatchObject({ actualPrice: true, quotedPrice: true, gst: true, reason: "INVOICED", invoiceNo: "PT/26-27/0042" });
      const r = await put(id, PRICES({ quotedPrice: 1500 }));
      expect(r.status).toBe(400); // the existing INVOICED refusal, unchanged
      expect(r.body.message).toBe("Cannot edit an invoiced booking");
      await cancelInvoice(id, invId, deleteIt);
      expect(await lockOf(id)).toEqual(OPEN);
      const ok = await put(id, PRICES({ quotedPrice: 1500 }));
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect((await row(id)).pricing.quotedPrice).toBe(1500);
    }
  });

  it("a live invoice on a booking not (yet) INVOICED still refuses a price change", async () => {
    const id = await newBooking();
    const invId = new mongoose.Types.ObjectId();
    await col("invoices").insertOne({ _id: invId, invoiceNo: "PT/26-27/0043", status: "DRAFT", bookingIds: [oid(id)] });
    await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { invoiceId: invId } });
    const r = await put(id, PRICES({ actualPrice: 900, quotedPrice: 1500 }));
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "PRICE_LOCKED", reason: "INVOICED", fields: ["actualPrice", "quotedPrice"] });
  });

  it("open / paid payment link: all locked, PUT refused, other edits fine; reopens once cancelled", async () => {
    for (const status of ["OPEN", "PAID"]) {
      await col("paymentrequests").deleteMany({});
      const id = await newBooking();
      await col("paymentrequests").insertOne({ subject: "BOOKING", subjectId: oid(id), bookingIds: [oid(id)], status });
      expect(await lockOf(id)).toMatchObject({ actualPrice: true, quotedPrice: true, gst: true, reason: "PAYMENT_LINKS" });
      const r = await put(id, PRICES({ quotedPrice: 1500 }));
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ code: "PRICE_LOCKED", reason: "PAYMENT_LINKS", fields: ["quotedPrice"] });
      expect((await put(id, { ...PRICES(), notes: "n" })).status).toBe(200);
      await col("paymentrequests").updateMany({}, { $set: { status: "CANCELLED" } });
      expect(await lockOf(id)).toEqual(OPEN);
      expect((await put(id, PRICES({ quotedPrice: 1500 }))).status).toBe(200);
    }
  });
});

describe("no regression: approval-request and non-staff bookings", () => {
  it("approval-request booking: prices editable (the client lock does not apply)", async () => {
    const id = await newBooking();
    await col("manualbookings").updateOne({ _id: oid(id) }, { $set: { sourceBookingId: new mongoose.Types.ObjectId() } });
    expect((await getOne(id)).body.booking.clientLock).toMatchObject({ locked: true, reason: "LINKED_REQUEST" });
    expect(await lockOf(id)).toEqual(OPEN);
    const r = await put(id, PRICES({ actualPrice: 1100, quotedPrice: 1400 }));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await row(id)).pricing).toMatchObject({ actualPrice: 1100, quotedPrice: 1400 });
  });

  it("tenant (non-staff) caller: prices editable (HOUSE_ONLY is the client's rule only)", async () => {
    const id = await newBooking();
    const g = await getOne(id, TENANT_A);
    expect(g.body.booking.clientLock).toMatchObject({ locked: true, reason: "HOUSE_ONLY" });
    expect(g.body.booking.pricingLock).toEqual(OPEN);
    const r = await put(id, PRICES({ quotedPrice: 1300 }), TENANT_A);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await row(id)).pricing.quotedPrice).toBe(1300);
  });
});
