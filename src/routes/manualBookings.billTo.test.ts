// apps/backend/src/routes/manualBookings.billTo.test.ts
//
// PUT / DELETE /api/admin/manual-bookings/:id/bill-to (traveller billing,
// services/manualBookingBillTo.ts; docs/audits/traveller-billing-audit.md §7):
//   • Plumtrips staff only — a partner's own Workspace Leader (and any client
//     caller) gets 403 and nothing is written;
//   • TRAVELLER: name + address + state required (a GSTIN decides the state);
//     stored as the bill-to snapshot, kind INDIVIDUAL, source STAFF;
//   • COMPANY: the "bill the company" marker (kind COMPANY, source STAFF, no registration);
//   • refused once invoiced, with a live payment link, or over an SBT checkout choice;
//   • every change appends a billToHistory row; DELETE clears it;
//   • GET /:id gives staff the lock, the client's billing mode and the
//     partner-case prefill; a client caller never sees a staff-set bill-to.
//
// Real: manual-bookings router, bill-to service, models, in-memory Mongo.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "jwt-secret-for-tests",
  JWT_REFRESH_SECRET: "refresh-secret-for-tests",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
  S3_BUCKET: "test-bucket",
  GEMINI_API_KEY: "test",
})) process.env[k] ||= v;

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (_req: any, _res: any, next: any) => next(); // the caller is set by the mount below
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../utils/mailer.js", () => ({ sendMail: async () => ({ messageId: "test" }) }));
vi.mock("../services/location.service.js", async (orig) => ({ ...(await orig<any>()), resolveActorFromRequest: async () => null }));

const { default: manualBookingsRouter } = await import("./manualBookings.js");
const { validatePersonBillTo } = await import("../services/sbtInvoiceTo.js");

const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const oid = () => new mongoose.Types.ObjectId();
const PARTNER_CUSTOMER = oid();
const PARTNER_WS = oid();
const OTHER_CUSTOMER = oid();

const SA = { _id: String(oid()), email: "rita@plumtrips.com", name: "Rita Menon", roles: ["SUPERADMIN"], ws: HOUSE, customerId: "PLUMTRIPS-HOUSE" };
const HOUSE_OPS = { _id: String(oid()), email: "ops@plumtrips.com", name: "Om Ops", roles: ["EMPLOYEE"], ws: HOUSE, customerId: "PLUMTRIPS-HOUSE" };
const PARTNER_LEADER = { _id: String(oid()), email: "lead@ambitio.test", name: "Lena Lead", roles: ["WORKSPACE_LEADER", "CUSTOMER"], ws: PARTNER_WS, customerId: String(PARTNER_CUSTOMER) };

const app = express();
app.use(express.json());
app.use("/api/admin/manual-bookings", (req: any, _res, next) => {
  const who = JSON.parse(String(req.headers["x-test-caller"] || JSON.stringify(SA)));
  req.user = { ...who, sub: who._id, id: who._id };
  req.workspace = { _id: who.ws, customerId: who.customerId };
  req.workspaceObjectId = new mongoose.Types.ObjectId(String(who.ws));
  req.workspaceId = String(who.ws);
  req.permissionScope = "ALL";
  next();
}, manualBookingsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const as = (who: any) => JSON.stringify(who);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("manual-bookings-bill-to-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  await col("customers").insertMany([
    { _id: PARTNER_CUSTOMER, name: "Ambitio", legalName: "Ambitio Technologies Pvt Ltd", gstRegisteredState: "Karnataka", address: { state: "Karnataka" } },
    { _id: OTHER_CUSTOMER, name: "Other", legalName: "Other Co" },
  ] as any);
  await col("customerworkspaces").insertOne({ _id: PARTNER_WS, customerId: String(PARTNER_CUSTOMER), companyName: "Ambitio", billingMode: "TRAVELLER", status: "ACTIVE" } as any);
});

let seq = 0;
async function booking(extra: Record<string, any> = {}) {
  seq += 1;
  const _id = oid();
  await col("manualbookings").insertOne({
    _id, workspaceId: PARTNER_CUSTOMER, bookingRef: `MB-BTR-${seq}`, type: "FLIGHT", status: "CONFIRMED", isActive: true,
    passengers: [{ name: "Asha Rao", email: "asha@student.test", phone: "9000000001" }],
    pricing: { actualPrice: 1000, quotedPrice: 1180, gstMode: "ON_MARKUP", gstPercent: 18 },
    createdAt: new Date(), updatedAt: new Date(),
    ...extra,
  } as any);
  return String(_id);
}
const fresh = async (id: string) => (await col("manualbookings").findOne({ _id: new mongoose.Types.ObjectId(id) })) as any;

const TRAVELLER = { kind: "TRAVELLER", name: "Asha Rao", state: "Maharashtra", address: { line1: "12 Carter Road", city: "Mumbai", pincode: "400050" }, email: "asha@student.test" };
const put = (id: string, body: any, who: any = SA) =>
  request(app).put(`/api/admin/manual-bookings/${id}/bill-to`).set("x-test-caller", as(who)).send(body);
const del = (id: string, who: any = SA) =>
  request(app).delete(`/api/admin/manual-bookings/${id}/bill-to`).set("x-test-caller", as(who)).send({});

describe("who may set it", () => {
  it("a partner's own Workspace Leader gets 403 on PUT and DELETE; nothing is written", async () => {
    const id = await booking();
    expect((await put(id, TRAVELLER, PARTNER_LEADER)).status).toBe(403);
    expect((await del(id, PARTNER_LEADER)).status).toBe(403);
    const b = await fresh(id);
    expect(b.billTo).toBeUndefined();
    expect(b.billToHistory).toBeUndefined();
  });

  it("Plumtrips staff below admin (HOUSE employee) may set it", async () => {
    const id = await booking();
    const r = await put(id, TRAVELLER, HOUSE_OPS);
    expect(r.status).toBe(200);
    expect((await fresh(id)).billToHistory[0]).toMatchObject({ action: "SET", byName: "Om Ops", toKind: "INDIVIDUAL" });
  });

  it("404 for an unknown or malformed id", async () => {
    expect((await put(String(oid()), TRAVELLER)).status).toBe(404);
    expect((await put("nope", TRAVELLER)).status).toBe(404);
  });
});

describe("TRAVELLER", () => {
  it("stores the person as the bill-to snapshot (INDIVIDUAL, STAFF) with a history row", async () => {
    const id = await booking();
    const r = await put(id, TRAVELLER);
    expect(r.status).toBe(200);
    const b = await fresh(id);
    expect(b.billTo).toMatchObject({
      kind: "INDIVIDUAL", source: "STAFF", legalName: "Asha Rao", state: "Maharashtra", stateCode: "27", gstin: null,
      address: { line1: "12 Carter Road", city: "Mumbai", pincode: "400050", country: "India" }, email: "asha@student.test",
    });
    expect(b.billToHistory).toHaveLength(1);
    expect(b.billToHistory[0]).toMatchObject({ action: "SET", byName: "Rita Menon", fromKind: null, toKind: "INDIVIDUAL", toName: "Asha Rao", toState: "Maharashtra" });
  });

  it("refuses a missing name, address or state (400, nothing written)", async () => {
    const id = await booking();
    for (const body of [
      { ...TRAVELLER, name: "" },
      { ...TRAVELLER, address: { line1: "" } },
      { ...TRAVELLER, state: "" },
      { ...TRAVELLER, state: "Atlantis" },
    ]) {
      const r = await put(id, body);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("BILL_TO_INVALID");
    }
    expect((await fresh(id)).billTo).toBeUndefined();
  });

  it("a GSTIN decides the state (the sent state is ignored)", async () => {
    const id = await booking();
    const r = await put(id, { ...TRAVELLER, state: "Kerala", gstin: "27AAPFU0939F1ZV" });
    expect(r.status).toBe(200);
    expect((await fresh(id)).billTo).toMatchObject({ gstin: "27AAPFU0939F1ZV", state: "Maharashtra", stateCode: "27" });
  });

  it("refuses an unknown kind", async () => {
    const id = await booking();
    expect((await put(id, { kind: "SOMEONE" })).status).toBe(400);
  });
});

describe("COMPANY", () => {
  it("stores the company marker (COMPANY, STAFF, no registration) with the client's name and state", async () => {
    const id = await booking();
    await put(id, TRAVELLER);
    const r = await put(id, { kind: "COMPANY" });
    expect(r.status).toBe(200);
    const b = await fresh(id);
    expect(b.billTo).toMatchObject({ kind: "COMPANY", source: "STAFF", legalName: "Ambitio Technologies Pvt Ltd", state: "Karnataka" });
    expect(b.billTo.registrationId ?? null).toBeNull();
    expect(b.billToHistory.map((h: any) => [h.action, h.fromKind, h.toKind])).toEqual([["SET", null, "INDIVIDUAL"], ["SET", "INDIVIDUAL", "COMPANY"]]);
  });
});

describe("DELETE", () => {
  it("clears the bill-to with a CLEAR row; clearing nothing writes nothing", async () => {
    const id = await booking();
    expect((await del(id)).status).toBe(200);
    expect((await fresh(id)).billToHistory).toBeUndefined();
    await put(id, TRAVELLER);
    expect((await del(id)).status).toBe(200);
    const b = await fresh(id);
    expect(b.billTo).toBeUndefined();
    expect(b.billToHistory.at(-1)).toMatchObject({ action: "CLEAR", fromKind: "INDIVIDUAL", fromName: "Asha Rao", toKind: null });
  });
});

describe("locks", () => {
  it("409 BILL_TO_LOCKED once a live invoice covers the booking (DRAFT counts); open again after the invoice is cancelled", async () => {
    const invId = oid();
    await col("invoices").insertOne({ _id: invId, invoiceNo: "INV-1", status: "DRAFT", workspaceId: PARTNER_WS } as any);
    const id = await booking({ status: "INVOICED", invoiceId: invId });
    const r = await put(id, TRAVELLER);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "BILL_TO_LOCKED", reason: "INVOICED", invoiceNo: "INV-1" });
    expect((await del(id)).status).toBe(409);
    // Cancelled: the booking goes back to CONFIRMED with no invoice (as the invoice routes do).
    await col("invoices").updateOne({ _id: invId }, { $set: { status: "CANCELLED" } });
    await col("manualbookings").updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { status: "CONFIRMED", invoiceId: null } });
    expect((await put(id, TRAVELLER)).status).toBe(200);
  });

  it("409 while a payment link for it is open or paid; a cancelled link doesn't lock", async () => {
    const id = await booking();
    const linkId = oid();
    await col("paymentrequests").insertOne({ _id: linkId, bookingIds: [new mongoose.Types.ObjectId(id)], status: "OPEN" } as any);
    const r = await put(id, TRAVELLER);
    expect(r.status).toBe(409);
    expect(r.body.reason).toBe("PAYMENT_LINKS");
    await col("paymentrequests").updateOne({ _id: linkId }, { $set: { status: "CANCELLED" } });
    expect((await put(id, TRAVELLER)).status).toBe(200);
  });

  it("409 over a bill-to the booker chose at SBT checkout", async () => {
    const id = await booking({ billTo: { kind: "INDIVIDUAL", legalName: "Booker", state: "Delhi", source: "SBT_CHECKOUT" } });
    const r = await put(id, TRAVELLER);
    expect(r.status).toBe(409);
    expect(r.body.reason).toBe("SBT_CHECKOUT");
    expect((await fresh(id)).billTo.legalName).toBe("Booker");
  });
});

describe("GET /:id", () => {
  it("staff get the lock, the client's billing mode and the partner case's contact as prefill", async () => {
    const caseId = oid();
    await col("approvalrequests").insertOne({
      _id: caseId, customerId: String(PARTNER_CUSTOMER), workspaceId: PARTNER_WS, meta: { source: "PARTNER_LINK", partnerLead: { contact: { name: "Asha R. (student)", email: "asha.case@student.test", phone: "9111111111" } } },
    } as any);
    const id = await booking({ source: "ADMIN_QUEUE", sourceBookingId: caseId });
    const r = await request(app).get(`/api/admin/manual-bookings/${id}`).set("x-test-caller", as(SA));
    expect(r.status).toBe(200);
    expect(r.body.booking.billingMode).toBe("TRAVELLER");
    expect(r.body.booking.billToLock).toEqual({ locked: false });
    expect(r.body.booking.billToPrefill).toEqual({ name: "Asha R. (student)", email: "asha.case@student.test", phone: "9111111111" });
  });

  it("no partner case → the lead passenger; a client with no mode reads COMPANY", async () => {
    await col("customerworkspaces").updateOne({ _id: PARTNER_WS }, { $unset: { billingMode: "" } });
    const id = await booking();
    const r = await request(app).get(`/api/admin/manual-bookings/${id}`).set("x-test-caller", as(SA));
    expect(r.body.booking.billingMode).toBe("COMPANY");
    expect(r.body.booking.billToPrefill).toMatchObject({ name: "Asha Rao", email: "asha@student.test" });
  });

  it("another client's case never feeds the prefill", async () => {
    const caseId = oid();
    await col("approvalrequests").insertOne({
      _id: caseId, customerId: String(OTHER_CUSTOMER), meta: { source: "PARTNER_LINK", partnerLead: { contact: { name: "Someone Else", email: "x@other.test" } } },
    } as any);
    const id = await booking({ source: "ADMIN_QUEUE", sourceBookingId: caseId });
    const r = await request(app).get(`/api/admin/manual-bookings/${id}`).set("x-test-caller", as(SA));
    expect(r.body.booking.billToPrefill.name).toBe("Asha Rao");
  });

  it("a client caller never sees a staff-set bill-to, its history, or the staff extras (GET /:id and the list)", async () => {
    const id = await booking();
    await put(id, TRAVELLER);
    const one = await request(app).get(`/api/admin/manual-bookings/${id}`).set("x-test-caller", as(PARTNER_LEADER));
    expect(one.status).toBe(200);
    for (const k of ["billTo", "billToHistory", "billToLock", "billingMode", "billToPrefill"]) expect(one.body.booking).not.toHaveProperty(k);
    const list = await request(app).get(`/api/admin/manual-bookings`).set("x-test-caller", as(PARTNER_LEADER));
    expect(list.status).toBe(200);
    const row = list.body.docs.find((d: any) => String(d._id) === id);
    expect(row).toBeTruthy();
    expect(row).not.toHaveProperty("billTo");
    expect(row).not.toHaveProperty("billToHistory");
    // Staff see it.
    const staffList = await request(app).get(`/api/admin/manual-bookings`).set("x-test-caller", as(SA));
    expect(staffList.body.docs.find((d: any) => String(d._id) === id).billTo).toMatchObject({ kind: "INDIVIDUAL" });
  });

  it("a client caller keeps a bill-to its own booker chose at SBT checkout", async () => {
    const id = await booking({ billTo: { kind: "INDIVIDUAL", legalName: "Booker", state: "Delhi", source: "SBT_CHECKOUT" } });
    const one = await request(app).get(`/api/admin/manual-bookings/${id}`).set("x-test-caller", as(PARTNER_LEADER));
    expect(one.body.booking.billTo).toMatchObject({ legalName: "Booker", source: "SBT_CHECKOUT" });
  });

  it("PUT /:id can't set or overwrite the bill-to (not in the whitelist)", async () => {
    const id = await booking();
    await put(id, TRAVELLER);
    await request(app).put(`/api/admin/manual-bookings/${id}`).set("x-test-caller", as(SA))
      .send({ billTo: { kind: "INDIVIDUAL", legalName: "Hacker", state: "Goa", source: "STAFF" }, billToHistory: [] });
    const b = await fresh(id);
    expect(b.billTo.legalName).toBe("Asha Rao");
    expect(b.billToHistory).toHaveLength(1);
  });
});

describe("validatePersonBillTo (pulled out of SBT checkout)", () => {
  it("keeps the SBT source and output shape", () => {
    const v: any = validatePersonBillTo({ name: "Riya", state: "Karnataka", address: { line1: "4 Church St", city: "Bengaluru", pincode: "560001" }, email: "r@x.test" }, "SBT_CHECKOUT");
    expect(v.ok).toBe(true);
    expect(v.billTo).toMatchObject({ kind: "INDIVIDUAL", registrationId: null, gstin: null, stateCode: "29", state: "Karnataka", legalName: "Riya", source: "SBT_CHECKOUT", email: "r@x.test" });
  });
  it("same refusals and messages", () => {
    expect(validatePersonBillTo({ name: "R" }, "STAFF")).toMatchObject({ ok: false, status: 400, code: "INVOICE_TO_INVALID", error: "Enter the name to invoice" });
    expect(validatePersonBillTo({ name: "Riya" }, "STAFF")).toMatchObject({ ok: false, error: "Enter the address to invoice" });
    expect(validatePersonBillTo({ name: "Riya", address: { line1: "x" } }, "STAFF")).toMatchObject({ ok: false, error: "Choose the state to invoice (it sets the GST)" });
  });
});
