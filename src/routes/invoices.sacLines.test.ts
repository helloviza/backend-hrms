// SAC on stored invoice lines: generation and add-bookings stamp each new line
// from CompanySettings.sacCodes; sanitizeLineItem (add-bookings + edit) and the
// credit-note copy keep a stored sac instead of dropping it. Figures unchanged.
// Test codes are arbitrary digits, not real SAC values.
//
// Real: invoices router, generation service, models, mongodb-memory-server
// (replica set: generation and add-bookings run in transactions).
// Stubbed: requireAuth (user from a header), requirePermission.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

process.env.NODE_ENV = "test";

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
  requireAnyPermission: () => (_req: any, _res: any, next: any) => next(),
}));

const { default: invoicesRouter, sanitizeLineItem } = await import("./invoices.js");
const { buildCreditedLineItems } = await import("./creditNotes.js");
const { default: Customer } = await import("../models/Customer.js");
const { default: CustomerWorkspace } = await import("../models/CustomerWorkspace.js");
const { default: ManualBooking } = await import("../models/ManualBooking.js");

const app = express();
app.use(express.json());
app.use("/api/admin/invoices", invoicesRouter);

let mongod: MongoMemoryReplSet;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const SA_ID = oid();
const SA = JSON.stringify({ _id: String(SA_ID), id: String(SA_ID), sub: String(SA_ID), roles: ["SUPERADMIN"] });
const SAC = { byServiceType: { FLIGHT: "111111", HOTEL: "22222222" }, serviceFeeSac: "999999" };

let CUST: mongoose.Types.ObjectId;
let seq = 0;
async function booking(type = "FLIGHT", extra: object = {}) {
  seq += 1;
  return (await ManualBooking.create({
    workspaceId: CUST, bookedBy: SA_ID, type, supplierName: "TBO", givenBy: "Ops",
    status: "CONFIRMED", bookingRef: `MB-SAC-${seq}`,
    travelDate: new Date("2026-12-01T00:00:00Z"), returnDate: new Date("2026-12-03T00:00:00Z"),
    passengers: [{ name: "Asha Rao", type: "ADULT" }],
    pricing: { gstMode: "ON_MARKUP", gstPercent: 18, actualPrice: 10000, quotedPrice: 11180 },
    ...extra,
  })) as any;
}
const post = (path: string, body: any) =>
  request(app).post(`/api/admin/invoices${path}`).set("x-test-user", SA).send(body);
const invoices = async () => (await col("invoices").find({}).toArray()) as any[];

async function seedSettings(sacCodes?: object) {
  await col("companysettings").insertOne({
    companyName: "Plumtrips", invoiceSeriesCadence: "annual",
    gstProfiles: [{ gstin: "29ABCDE1234F1Z5", state: "Karnataka", stateCode: "29", legalName: "Plumtrips KA", addressLine1: "", addressLine2: "", city: "Bengaluru", pincode: "560001", isDefault: true, active: true, invoiceSeriesPrefix: "" }],
    ...(sacCodes ? { sacCodes } : {}),
  } as any);
}

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  await mongoose.connect(mongod.getUri("invoice-sac-lines-test"));
}, 180_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });
beforeEach(async () => {
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  const c: any = await Customer.create({ name: "Acme", legalName: "Acme Pvt Ltd", gstRegisteredState: "Karnataka" });
  CUST = c._id;
  await CustomerWorkspace.create({ customerId: String(c._id), companyName: "Acme" });
});

describe("generate stamps sac on stored lines", () => {
  it("FLIGHT ON_MARKUP: COST → service SAC, Transaction Fees → agent-fee SAC; totals as before", async () => {
    await seedSettings(SAC);
    const b = await booking();
    const r = await post("/generate", { bookingIds: [String(b._id)], invoiceDate: "2026-12-01" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const [inv] = await invoices();
    expect(inv.lineItems.map((l: any) => [l.rowType, l.sac])).toEqual([["COST", "111111"], ["SERVICE_FEE", "999999"]]);
    expect([inv.subtotal, inv.totalGST, inv.grandTotal]).toEqual([11000, 180, 11180]);
  });

  it("no sacCodes configured → sac \"\" on every line, same totals", async () => {
    await seedSettings();
    const b = await booking();
    const r = await post("/generate", { bookingIds: [String(b._id)], invoiceDate: "2026-12-01" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const [inv] = await invoices();
    expect(inv.lineItems.map((l: any) => l.sac)).toEqual(["", ""]);
    expect([inv.subtotal, inv.totalGST, inv.grandTotal]).toEqual([11000, 180, 11180]);
  });
});

describe("add-bookings: new lines stamped, stored sac kept", () => {
  it("stamps the added booking's lines and keeps (or cleans) the stored lines' sac", async () => {
    await seedSettings(SAC);
    const first = await booking();
    const second = await booking("HOTEL", { pricing: { gstMode: "ON_FULL", gstPercent: 18, quotedPrice: 5000, grandTotal: 5900 } });
    const invId = oid();
    await col("invoices").insertOne({
      _id: invId, invoiceNo: `INV-${invId}`, workspaceId: CUST, status: "DRAFT", supplyType: "IGST",
      bookingIds: [first._id],
      lineItems: [
        { bookingRef: first.bookingRef, rowType: "COST", description: "Flight Cost", subDescription: "", qty: 1, rate: 10000, igst: 0, amount: 10000, passengerNames: [], type: "FLIGHT", sac: "123456" },
        { bookingRef: first.bookingRef, rowType: "SERVICE_FEE", description: "Transaction Fees", subDescription: "", qty: 1, rate: 1000, igst: 180, amount: 1180, passengerNames: [], type: "FLIGHT", sac: "not-a-sac" },
      ],
      subtotal: 11000, totalGST: 180, grandTotal: 11180,
    } as any);
    await col("manualbookings").updateOne({ _id: first._id }, { $set: { status: "INVOICED", invoiceId: invId } });

    const r = await post(`/${invId}/add-bookings`, { bookingIds: [String(second._id)] });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    const inv: any = await col("invoices").findOne({ _id: invId });
    expect(inv.lineItems.map((l: any) => [l.bookingRef, l.rowType, l.sac])).toEqual([
      [first.bookingRef, "COST", "123456"],
      [first.bookingRef, "SERVICE_FEE", ""],
      [second.bookingRef, "COST", "22222222"],
    ]);
    expect(inv.grandTotal).toBe(11180 + 5900);
  });
});

describe("sanitizeLineItem (add-bookings + edit) keeps sac", () => {
  const line = { bookingRef: "MB-1", rowType: "COST", description: "Flight Cost", qty: 1, rate: 100, igst: 0, amount: 100, type: "FLIGHT" };
  it("keeps a valid 6- or 8-digit sac (trimmed)", () => {
    expect(sanitizeLineItem({ ...line, sac: "111111" }).sac).toBe("111111");
    expect(sanitizeLineItem({ ...line, sac: " 22222222 " }).sac).toBe("22222222");
  });
  it("absent or invalid → \"\"; the figures are untouched", () => {
    expect(sanitizeLineItem(line).sac).toBe("");
    expect(sanitizeLineItem({ ...line, sac: "12345" }).sac).toBe("");
    expect(sanitizeLineItem({ ...line, sac: 123456 }).sac).toBe("");
    const { sac, ...rest } = sanitizeLineItem({ ...line, sac: "111111" });
    const { sac: _s, ...restNoSac } = sanitizeLineItem(line);
    expect(rest).toEqual(restNoSac);
  });
});

describe("credit-note copy carries sac", () => {
  const invoice = {
    lineItems: [
      { bookingRef: "MB-1", rowType: "COST", description: "Flight Cost", qty: 1, rate: 10000, igst: 0, amount: 10000, type: "FLIGHT", sac: "111111" },
      { bookingRef: "MB-1", rowType: "SERVICE_FEE", description: "Transaction Fees", qty: 1, rate: 1000, igst: 180, amount: 1180, type: "FLIGHT", sac: "999999" },
      { bookingRef: "MB-2", rowType: "COST", description: "Hotel Cost", qty: 1, rate: 5000, igst: 900, amount: 5900, type: "HOTEL" },
    ],
  };

  it("full credit copies each line's sac (absent → \"\")", () => {
    const { lines, grandTotal } = buildCreditedLineItems(invoice, { isFullCredit: true });
    expect(lines.map((l: any) => l.sac)).toEqual(["111111", "999999", ""]);
    expect(grandTotal).toBe(17080);
  });

  it("partial credit takes the matched invoice line's sac, not the browser's", () => {
    const { lines } = buildCreditedLineItems(invoice, {
      isFullCredit: false,
      lineItems: [
        { bookingRef: "MB-1", rowType: "SERVICE_FEE", description: "Transaction Fees", creditedAmount: 590, sac: "000000" },
        { bookingRef: "MB-1", rowType: "COST", description: "Flight Cost", creditedAmount: 5000 },
      ],
    });
    expect(lines.map((l: any) => [l.rowType, l.sac, l.amount, l.igst])).toEqual([
      ["SERVICE_FEE", "999999", 590, 90],
      ["COST", "111111", 5000, 0],
    ]);
  });
});
