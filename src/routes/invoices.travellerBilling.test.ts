// apps/backend/src/routes/invoices.travellerBilling.test.ts
//
// Traveller billing for partner workspaces (docs/audits/traveller-billing-audit.md §7):
//   • COMPANY workspaces (no billingMode, or "COMPANY") invoice exactly as
//     before — regression pins; the staff "bill the company" marker invoices
//     identically to no bill-to at all;
//   • a TRAVELLER workspace needs a bill-to on every booking: /generate
//     (one invoice) refuses with TRAVELLER_BILL_TO_REQUIRED and writes
//     nothing; /bulk-generate skips and reports; add-bookings refuses;
//   • a traveller-billed invoice is made out to the person (B2C, their state)
//     but stays on the company's workspace — the partner's revenue share
//     still counts it (credit notes reduce it); the partner sees its status only;
//   • decision D2: every partner-facing route hides invoices made out to a
//     person — /mine, PDF, declare-payment, the admin list / by-id for a
//     tenant caller, workspace credit notes (list + PDF); staff still see
//     them, and can filter billedTo=TRAVELLER|COMPANY;
//   • the invoice.created task reads "Send invoice … to traveller";
//   • Workspace Manager's billing-mode switch: SuperAdmin only, one audit row
//     per change;
//   • cancelling the invoice keeps the booking's bill-to (the reissue path).
//
// Real: invoices / credit-notes / revenue / superadmin routers, generation
// service, models, in-memory replica set.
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
vi.mock("../middleware/requireWorkspace.js", () => ({
  requireWorkspace: async (req: any, _res: any, next: any) => {
    const id = String(req.headers["x-test-ws"] || "");
    if (id) {
      const ws = await mongoose.connection.db!.collection("customerworkspaces").findOne({ _id: new mongoose.Types.ObjectId(id) });
      req.workspace = ws;
      req.workspaceObjectId = ws?._id;
      req.workspaceId = String(ws?._id ?? "");
    }
    next();
  },
}));
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
  requireAnyPermission: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../utils/mailer.js", () => ({ sendMail: vi.fn(async () => ({ ok: true })) }));
const trigger = vi.fn(async (..._a: any[]) => undefined);
vi.mock("../services/taskAutomation.js", () => ({ triggerTaskAutomation: (...a: any[]) => trigger(...a) }));

const { default: invoicesRouter, workspaceRouter: invoicesWorkspaceRouter, invoicePersonGate } = await import("./invoices.js");
const { default: creditNotesRouter, workspaceRouter: creditNotesWorkspaceRouter } = await import("./creditNotes.js");
const { default: revenueRouter } = await import("./myBookings.revenue.js");
const { default: partnerRevenueAdminRouter } = await import("./admin.partnerRevenue.js");
const { default: superadminRouter } = await import("./superadmin.workspaces.js");
const { requireSuperAdmin } = await import("../middleware/requireSuperAdmin.js");
const { requireWorkspace } = await import("../middleware/requireWorkspace.js");
const { requireAuth } = await import("../middleware/auth.js");
const { default: ManualBooking } = await import("../models/ManualBooking.js");

const app = express();
app.use(express.json());
app.use("/api/admin/invoices", requireAuth, requireWorkspace, invoicesRouter);
app.use("/api/invoices/workspace", requireAuth, requireWorkspace, invoicesWorkspaceRouter);
app.use("/api/admin/credit-notes", requireAuth, requireWorkspace, creditNotesRouter);
app.use("/api/credit-notes/workspace", requireAuth, requireWorkspace, creditNotesWorkspaceRouter);
app.use("/api/my-bookings/revenue", requireAuth, requireWorkspace, revenueRouter);
app.use("/api/admin/partner-revenue", requireAuth, requireWorkspace, partnerRevenueAdminRouter);
app.use("/api/superadmin", requireAuth, requireSuperAdmin, superadminRouter);

let mongod: MongoMemoryReplSet;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();

const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
// Partner (TRAVELLER mode): Customer CUST_P ↔ CustomerWorkspace WS_P.
// Plain clients: CUST_N ↔ WS_N (no billingMode), CUST_C ↔ WS_C (billingMode COMPANY).
const CUST_P = oid(); const WS_P = oid();
const CUST_N = oid(); const WS_N = oid();
const CUST_C = oid(); const WS_C = oid();
const SA_ID = oid(); const WL_ID = oid(); const WL_N_ID = oid();

const user = (id: mongoose.Types.ObjectId, roles: string[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ _id: String(id), id: String(id), sub: String(id), email: `${id}@test`, roles, ...extra });
const SA = user(SA_ID, ["SUPERADMIN"]);
const WL = user(WL_ID, ["WORKSPACE_LEADER"]);
const WL_N = user(WL_N_ID, ["WORKSPACE_LEADER"]);
// A client company's own admin: the one tenant caller requireBillingStaff lets
// into the admin invoices / credit-notes routers (scoped by invoiceTenantClause).
const TENANT_ADMIN_ID = oid();
const TENANT_ADMIN = user(TENANT_ADMIN_ID, ["ADMIN"]);

const as = (r: request.Test, who = SA, ws: any = HOUSE) => r.set("x-test-user", who).set("x-test-ws", String(ws));

beforeAll(async () => {
  mongod = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongod.getUri("invoice-traveller-billing-test"));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });
beforeEach(async () => {
  trigger.mockClear();
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  const ws = (id: any, customerId: any, name: string, extra: Record<string, unknown> = {}) => ({
    _id: id, customerId: String(customerId), companyName: name, status: "ACTIVE",
    config: { features: { invoicesEnabled: true, revenueShareEnabled: false } }, ...extra,
  });
  await col("customerworkspaces").insertMany([
    { _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", companyName: "Plumtrips", status: "ACTIVE" },
    ws(WS_P, CUST_P, "Ambitio Technologies Pvt Ltd", { billingMode: "TRAVELLER" }),
    ws(WS_N, CUST_N, "Osprey Labs Pvt Ltd"),
    ws(WS_C, CUST_C, "Kestrel Pvt Ltd", { billingMode: "COMPANY" }),
  ] as any);
  const cust = (id: any, name: string) => ({
    _id: id, name, companyName: name, legalName: name, gstStatus: "REGISTERED", gstNumber: "29AAHCM5991L1ZU",
    gstRegisteredState: "Karnataka", gstRegisteredStateCode: "29",
    address: { street: "1 MG Road", city: "Bengaluru", state: "Karnataka", country: "India", pincode: "560001" },
  });
  await col("customers").insertMany([cust(CUST_P, "Ambitio Technologies Pvt Ltd"), cust(CUST_N, "Osprey Labs Pvt Ltd"), cust(CUST_C, "Osprey Labs Pvt Ltd")] as any);
  await col("users").insertMany([
    { _id: WL_ID, email: `${WL_ID}@test`, customerId: String(CUST_P) },
    { _id: WL_N_ID, email: `${WL_N_ID}@test`, customerId: String(CUST_N) },
  ] as any);
  await col("companysettings").insertOne({
    companyName: "Plumtrips", invoiceSeriesCadence: "annual", supplierState: "Karnataka", gstin: "29ABCDE1234F1Z5", state: "Karnataka", stateCode: "29",
    gstProfiles: [{ gstin: "29ABCDE1234F1Z5", state: "Karnataka", stateCode: "29", legalName: "Plumtrips KA", addressLine1: "", addressLine2: "", city: "Bengaluru", pincode: "560001", isDefault: true, active: true, invoiceSeriesPrefix: "" }],
  } as any);
});

const PERSON_MH = { kind: "INDIVIDUAL", registrationId: null, gstin: null, legalName: "Asha Rao", state: "Maharashtra", stateCode: "27", address: { line1: "12 Carter Road", city: "Mumbai", pincode: "400050", country: "India" }, email: "asha@student.test", source: "STAFF" };
const PERSON_KA = { ...PERSON_MH, legalName: "Ravi Iyer", state: "Karnataka", stateCode: "29", address: { line1: "4 Church St", city: "Bengaluru", pincode: "560001", country: "India" } };
const COMPANY_MARKER = (name = "Osprey Labs Pvt Ltd") => ({ kind: "COMPANY", registrationId: null, gstin: null, legalName: name, state: "Karnataka", source: "STAFF" });

let seq = 0;
async function booking(customerId: any, billTo?: Record<string, any>, over: Record<string, any> = {}) {
  seq += 1;
  const b: any = await ManualBooking.create({
    workspaceId: customerId, bookedBy: SA_ID, type: "FLIGHT", supplierName: "TBO", givenBy: "Ops",
    status: "CONFIRMED", bookingRef: `MB-TB-${seq}`,
    travelDate: new Date("2026-12-20T00:00:00Z"), passengers: [{ name: "Asha Rao", type: "ADULT", email: "asha@student.test" }],
    itinerary: { origin: "DEL", destination: "BOM", airline: "6E", flightNo: "6E2134" },
    pricing: { gstMode: "ON_MARKUP", gstPercent: 18, actualPrice: 10_000, quotedPrice: 11_180 },
    ...(billTo ? { billTo: { at: new Date(), ...billTo } } : {}),
    ...over,
  });
  return String(b._id);
}
const fresh = async (id: string) => (await col("manualbookings").findOne({ _id: new mongoose.Types.ObjectId(id) })) as any;

const generate = (bookingIds: string[]) =>
  as(request(app).post("/api/admin/invoices/generate")).send({ bookingIds, invoiceDate: "2026-12-01" });
const bulk = (bookingIds: string[]) =>
  as(request(app).post("/api/admin/invoices/bulk-generate")).send({ bookingIds, invoiceDate: "2026-12-01" });

/** Everything that decides what an invoice says and charges, minus its own ids/number/refs. */
function shape(inv: any) {
  const strip = (v: any): any => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object" && !(v instanceof Date)) {
      const out: any = {};
      for (const [k, x] of Object.entries(v)) {
        if (/^(_id|id|bookingRef|bookingId|bookingIds|invoiceNo|createdAt|updatedAt|generatedAt|__v|description|ref|seq|counter|workspaceId|customerId|partnerShare)$/i.test(k)) continue;
        out[k] = strip(x);
      }
      return out;
    }
    return v;
  };
  return strip({
    clientDetails: inv.clientDetails, supplyType: inv.supplyType, clientState: inv.clientState,
    subtotal: inv.subtotal, totalGST: inv.totalGST, cgstAmount: inv.cgstAmount, sgstAmount: inv.sgstAmount,
    igstAmount: inv.igstAmount, grandTotal: inv.grandTotal, status: inv.status, lineItems: inv.lineItems,
  });
}

/* ───────────────────────── regression pins ───────────────────────── */

describe("COMPANY workspaces invoice exactly as before", () => {
  it("no billingMode, billingMode COMPANY, and the staff company marker all produce the same invoice", async () => {
    const plain = await generate([await booking(CUST_N)]);
    const explicit = await generate([await booking(CUST_C)]);
    const marker = await generate([await booking(CUST_N, COMPANY_MARKER())]);
    for (const r of [plain, explicit, marker]) expect(r.status).toBe(201);
    expect(shape(explicit.body.invoice)).toEqual(shape(plain.body.invoice));
    expect(shape(marker.body.invoice)).toEqual(shape(plain.body.invoice));
    // The company's own block and GST: no person marker, CGST+SGST (both Karnataka).
    const inv = plain.body.invoice;
    expect(inv.clientDetails.billToKind).toBeUndefined();
    expect(inv.clientDetails.companyName).toBe("Osprey Labs Pvt Ltd");
    expect(inv.supplyType).not.toBe("IGST");
    expect(String(inv.workspaceId)).toBe(String(WS_N));
  });

  it("the TRAVELLER guard never touches a COMPANY workspace: bulk invoices every booking, no failures", async () => {
    for (const cust of [CUST_N, CUST_C]) {
      const r = await bulk([await booking(cust), await booking(cust)]);
      expect(r.status).toBe(201);
      expect(r.body.generated).toHaveLength(2);
      expect(r.body.failed).toEqual([]);
    }
  });

  it("the invoice.created task keeps its own template (no override) for a company invoice", async () => {
    await generate([await booking(CUST_N)]);
    const calls = trigger.mock.calls.filter((c: any[]) => c[0] === "invoice.created");
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c[1]?.titleOverride).toBeUndefined();
  });
});

/* ───────────────────────── TRAVELLER guard ───────────────────────── */

describe("a TRAVELLER workspace needs a bill-to on every booking", () => {
  it("/generate refuses a booking with no bill-to (400 TRAVELLER_BILL_TO_REQUIRED) and writes nothing", async () => {
    const id = await booking(CUST_P);
    const r = await generate([id]);
    expect(r.status).toBe(400);
    expect(r.body.code ?? r.body.error).toBe("TRAVELLER_BILL_TO_REQUIRED");
    expect(JSON.stringify(r.body)).toContain((await fresh(id)).bookingRef);
    expect(await col("invoices").countDocuments()).toBe(0);
    expect((await fresh(id)).status).toBe("CONFIRMED");
  });

  it("/generate refuses the whole batch when any one booking lacks it", async () => {
    const r = await generate([await booking(CUST_P, PERSON_KA), await booking(CUST_P)]);
    // Refused either way: one invoice can't mix a traveller with no bill-to (MIXED_BILL_TO answers first).
    expect([400, 409]).toContain(r.status);
    expect(await col("invoices").countDocuments()).toBe(0);
  });

  it("/bulk-generate invoices the ones with a bill-to and reports the rest with the code", async () => {
    const ok = await booking(CUST_P, PERSON_KA);
    const missing = await booking(CUST_P);
    const r = await bulk([ok, missing]);
    expect(r.status).toBe(201);
    expect(r.body.generated.map((g: any) => g.bookingId)).toEqual([ok]);
    expect(r.body.failed).toEqual([{
      bookingId: missing, bookingRef: (await fresh(missing)).bookingRef,
      error: "Bill-to not set: this client's invoices are made out to the traveller", code: "TRAVELLER_BILL_TO_REQUIRED",
    }]);
    expect((await fresh(missing)).status).toBe("CONFIRMED");
  });

  it("a traveller bill-to: the person's B2C invoice in their state, on the COMPANY's workspace; task says 'to traveller'", async () => {
    const r = await generate([await booking(CUST_P, PERSON_MH)]);
    expect(r.status).toBe(201);
    const inv = r.body.invoice;
    expect(String(inv.workspaceId)).toBe(String(WS_P));
    expect(inv.clientDetails).toMatchObject({ companyName: "Asha Rao", gstin: "", state: "Maharashtra", billToKind: "INDIVIDUAL" });
    expect(inv.supplyType).toBe("IGST");
    const call = trigger.mock.calls.find((c: any[]) => c[0] === "invoice.created");
    expect(call?.[1]?.titleOverride).toBe("Send invoice {{invoiceNo}} to traveller");
  });

  it("a traveller in the seller's state (Karnataka) → CGST + SGST", async () => {
    const r = await generate([await booking(CUST_P, PERSON_KA)]);
    expect(r.status).toBe(201);
    const inv = r.body.invoice;
    expect(inv.clientDetails).toMatchObject({ companyName: "Ravi Iyer", state: "Karnataka", billToKind: "INDIVIDUAL" });
    expect(inv.igstAmount).toBe(0);
    expect(inv.cgstAmount).toBeGreaterThan(0);
    expect(inv.sgstAmount).toBe(inv.cgstAmount);
  });

  it("the company marker in a TRAVELLER workspace invoices the company, exactly like a COMPANY workspace", async () => {
    const r = await generate([await booking(CUST_P, COMPANY_MARKER("Ambitio Technologies Pvt Ltd"))]);
    expect(r.status).toBe(201);
    expect(r.body.invoice.clientDetails.billToKind).toBeUndefined();
    expect(r.body.invoice.clientDetails.companyName).toBe("Ambitio Technologies Pvt Ltd");
    // Same as the plain client's invoice, bar the client's name.
    const plain = await generate([await booking(CUST_N)]);
    const norm = (s: any) => ({ ...s, clientDetails: { ...s.clientDetails, companyName: "X" } });
    expect(norm(shape(r.body.invoice))).toEqual(norm(shape(plain.body.invoice)));
  });

  it("add-bookings: refuses a booking with no bill-to; a different traveller is still MIXED_BILL_TO", async () => {
    const first = await generate([await booking(CUST_P, PERSON_MH)]);
    const invId = first.body.invoice._id;
    const add = (ids: string[]) => as(request(app).post(`/api/admin/invoices/${invId}/add-bookings`)).send({ bookingIds: ids });
    const none = await add([await booking(CUST_P)]);
    expect(none.status).toBe(400);
    expect(none.body.code ?? none.body.error).toBe("TRAVELLER_BILL_TO_REQUIRED");
    const other = await add([await booking(CUST_P, PERSON_KA)]);
    expect(other.status).toBe(409);
    expect(JSON.stringify(other.body)).toContain("MIXED_BILL_TO");
    expect(((await col("invoices").findOne({ _id: new mongoose.Types.ObjectId(invId) })) as any).bookingIds).toHaveLength(1);
  });

  it("cancelling the invoice keeps the booking's bill-to; reissuing makes it out to the traveller again", async () => {
    const id = await booking(CUST_P, PERSON_MH);
    const first = await generate([id]);
    const cancel = await as(request(app).post(`/api/admin/invoices/${first.body.invoice._id}/cancel`)).send({ reason: "wrong date" });
    expect(cancel.status).toBe(200);
    const b = await fresh(id);
    expect(b.status).not.toBe("INVOICED");
    expect(b.billTo).toMatchObject({ kind: "INDIVIDUAL", legalName: "Asha Rao" });
    const again = await generate([id]);
    expect(again.status).toBe(201);
    expect(again.body.invoice.clientDetails).toMatchObject({ companyName: "Asha Rao", billToKind: "INDIVIDUAL" });
  });
});

/* ───────────────────────── portal hiding (D2) ───────────────────────── */

describe("partner-facing routes hide invoices made out to a person", () => {
  let companyInv: any; let personInv: any;
  beforeEach(async () => {
    companyInv = (await generate([await booking(CUST_P, COMPANY_MARKER("Ambitio Technologies Pvt Ltd"))])).body.invoice;
    personInv = (await generate([await booking(CUST_P, PERSON_MH)])).body.invoice;
    await col("invoices").updateMany({}, { $set: { status: "SENT" } });
    expect(companyInv?._id && personInv?._id).toBeTruthy();
  });
  const ids = (rows: any[]) => rows.map((r: any) => String(r._id));

  it("/mine lists the company invoice only", async () => {
    const r = await as(request(app).get("/api/invoices/workspace/mine"), WL, WS_P);
    expect(r.status).toBe(200);
    const rows = r.body.invoices ?? r.body.docs ?? r.body.items;
    expect(ids(rows)).toEqual([String(companyInv._id)]);
    expect(JSON.stringify(r.body)).not.toContain(personInv.invoiceNo);
    expect(JSON.stringify(r.body)).not.toContain("Carter Road");
  });

  it("PDF and declare-payment: 404 for the person's invoice", async () => {
    expect((await as(request(app).post(`/api/invoices/workspace/${personInv._id}/pdf`), WL, WS_P).send({})).status).toBe(404);
    expect((await as(request(app).put(`/api/invoices/workspace/${personInv._id}/declare-payment`), WL, WS_P).send({ reference: "UTR1" })).status).toBe(404);
    expect(((await col("invoices").findOne({ _id: new mongoose.Types.ObjectId(personInv._id) })) as any).status).toBe("SENT");
    // The company's own invoice still declares.
    const ok = await as(request(app).put(`/api/invoices/workspace/${companyInv._id}/declare-payment`), WL, WS_P).send({ reference: "UTR1", amount: companyInv.grandTotal, paymentDate: "2026-12-02", mode: "NEFT" });
    expect(ok.status).not.toBe(404);
  });

  it("admin list / by-id: a tenant caller never gets it; staff do, and can filter billedTo", async () => {
    // A partner's Workspace Leader never reaches the admin router at all.
    expect((await as(request(app).get("/api/admin/invoices"), WL, WS_P)).status).toBe(403);
    const tenant = await as(request(app).get("/api/admin/invoices"), TENANT_ADMIN, WS_P);
    expect(tenant.status).toBe(200);
    expect(ids(tenant.body.docs ?? tenant.body.invoices)).toEqual([String(companyInv._id)]);
    const byId = await as(request(app).get(`/api/admin/invoices/${personInv._id}`), TENANT_ADMIN, WS_P);
    expect(byId.status).not.toBe(200);
    expect(JSON.stringify(byId.body)).not.toContain(personInv.invoiceNo);

    const staff = await as(request(app).get("/api/admin/invoices"));
    expect(ids(staff.body.docs ?? staff.body.invoices).sort()).toEqual([String(companyInv._id), String(personInv._id)].sort());
    const trav = await as(request(app).get("/api/admin/invoices?billedTo=TRAVELLER"));
    expect(ids(trav.body.docs ?? trav.body.invoices)).toEqual([String(personInv._id)]);
    const comp = await as(request(app).get("/api/admin/invoices?billedTo=COMPANY"));
    expect(ids(comp.body.docs ?? comp.body.invoices)).toEqual([String(companyInv._id)]);
    expect((await as(request(app).get(`/api/admin/invoices/${personInv._id}`))).status).toBe(200);
  });

  it("cross-tenant: another company's leader sees neither", async () => {
    const mine = await as(request(app).get("/api/invoices/workspace/mine"), WL_N, WS_N);
    expect([mine.status, mine.body.invoices]).toEqual([200, []]);
    const list = await as(request(app).get("/api/admin/invoices"), user(oid(), ["ADMIN"]), WS_N);
    expect([list.status, list.body.docs ?? list.body.invoices]).toEqual([200, []]);
    expect((await as(request(app).get(`/api/admin/invoices/${personInv._id}`), user(oid(), ["ADMIN"]), WS_N)).status).not.toBe(200);
    expect((await as(request(app).post(`/api/invoices/workspace/${companyInv._id}/pdf`), WL_N, WS_N).send({})).status).toBe(404);
  });

  it("the read-scope gate: a tenant request carries the person gate, staff don't", () => {
    expect(invoicePersonGate({ user: JSON.parse(SA), workspaceObjectId: HOUSE })).toBeNull();
    expect(invoicePersonGate({ user: JSON.parse(WL), workspaceObjectId: WS_P, workspace: { customerId: String(CUST_P) } }))
      .toEqual({ "clientDetails.billToKind": { $ne: "INDIVIDUAL" } });
  });

  it("workspace credit notes: the person's invoice's credit note is hidden (list + PDF); staff see both", async () => {
    const cn = (inv: any, no: string, kind?: string) => ({
      _id: oid(), creditNoteNo: no, workspaceId: WS_P, originalInvoiceId: new mongoose.Types.ObjectId(inv._id), originalInvoiceNo: inv.invoiceNo,
      status: "ISSUED", isFullCredit: false, generatedAt: new Date(), grandTotal: 100, totalGST: 0, subtotal: 100, lineItems: [],
      clientDetails: { companyName: inv.clientDetails.companyName, ...(kind ? { billToKind: kind } : {}) },
    });
    const cCo = cn(companyInv, "CN-CO-1"); const cPe = cn(personInv, "CN-PE-1", "INDIVIDUAL");
    await col("creditnotes").insertMany([cCo, cPe] as any);
    const mine = await as(request(app).get("/api/credit-notes/workspace/mine"), WL, WS_P);
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.body)).toContain("CN-CO-1");
    expect(JSON.stringify(mine.body)).not.toContain("CN-PE-1");
    expect((await as(request(app).post(`/api/credit-notes/workspace/${cPe._id}/pdf`), WL, WS_P).send({})).status).toBe(404);
    expect((await as(request(app).post(`/api/credit-notes/workspace/not-an-id/pdf`), WL, WS_P).send({})).status).toBe(404);
    const tenantAdmin = await as(request(app).get("/api/admin/credit-notes"), TENANT_ADMIN, WS_P);
    expect(tenantAdmin.status).toBe(200);
    expect(JSON.stringify(tenantAdmin.body)).toContain("CN-CO-1");
    expect(JSON.stringify(tenantAdmin.body)).not.toContain("CN-PE-1");
    const staff = await as(request(app).get("/api/admin/credit-notes"));
    expect(JSON.stringify(staff.body)).toContain("CN-PE-1");
    expect(JSON.stringify(staff.body)).toContain("CN-CO-1");
  });
});

/* ───────────────────────── partner revenue ───────────────────────── */

describe("the partner's revenue share still counts traveller-billed invoices", () => {
  beforeEach(async () => {
    const put = await as(request(app).put(`/api/admin/partner-revenue/${WS_P}`)).send({ visiblePct: 50, sharePct: 40, reason: "agreement" });
    expect(put.status).toBeLessThan(300);
    const view = await request(app).put(`/api/superadmin/workspaces/${WS_P}/features`).set("x-test-user", SA).send({ feature: "revenueShareEnabled", enabled: true });
    expect(view.status).toBe(200);
  });
  const get = (path: string) => as(request(app).get(`/api/my-bookings/revenue${path}`), WL, WS_P);

  it("a traveller-billed booking earns the same share as a company-billed one; the partner sees its status only", async () => {
    const person = await booking(CUST_P, PERSON_KA);
    const company = await booking(CUST_P, COMPANY_MARKER("Ambitio Technologies Pvt Ltd"));
    const personInv = (await generate([person])).body.invoice;
    await generate([company]);
    expect((await fresh(person)).partnerShare?.share).toBe((await fresh(company)).partnerShare?.share);
    expect((await fresh(person)).partnerShare?.share).toBeGreaterThan(0);

    const stats = await get("/stats");
    expect(stats.status).toBe(200);
    const one = (await fresh(company)).partnerShare.share;
    expect(stats.body.primary.totalShare).toBeCloseTo(2 * one, 2);

    const rows = (await get("/bookings")).body.bookings;
    const text = JSON.stringify(rows);
    expect(text).not.toContain(personInv.invoiceNo);
    expect(rows).toHaveLength(2);
  });

  it("a credit note on the traveller's invoice reduces the share", async () => {
    const person = await booking(CUST_P, PERSON_KA);
    const inv = (await generate([person])).body.invoice;
    const full = (await get("/stats")).body.primary.totalShare;
    const raw: any = await col("invoices").findOne({ _id: new mongoose.Types.ObjectId(inv._id) });
    const feeLine = raw.lineItems.find((l: any) => l.rowType === "SERVICE_FEE");
    expect(feeLine).toBeTruthy();
    await col("creditnotes").insertOne({
      creditNoteNo: "CN-T-1", workspaceId: WS_P, originalInvoiceId: raw._id, status: "ISSUED", isFullCredit: false,
      clientDetails: { companyName: "Ravi Iyer", billToKind: "INDIVIDUAL" },
      lineItems: [{ ...feeLine, originalAmount: feeLine.amount, creditedAmount: feeLine.amount / 2, amount: feeLine.amount / 2 }],
    } as any);
    const after = (await get("/stats")).body.primary.totalShare;
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(full);
  });
});

/* ───────────────────────── billing mode switch ───────────────────────── */

describe("PUT /api/superadmin/workspaces/:id/billing-mode", () => {
  const put = (body: any, who = SA, id: any = WS_N) => request(app).put(`/api/superadmin/workspaces/${id}/billing-mode`).set("x-test-user", who).send(body);
  const audits = () => col("workspacefeatureaudits").find({ workspaceId: WS_N, feature: "billingModeTraveller" }).sort({ _id: 1 }).toArray();

  it("SuperAdmin sets TRAVELLER then COMPANY; one audit row per change (from null = was absent)", async () => {
    expect((await put({ billingMode: "TRAVELLER" })).body).toMatchObject({ success: true, billingMode: "TRAVELLER" });
    expect(((await col("customerworkspaces").findOne({ _id: WS_N })) as any).billingMode).toBe("TRAVELLER");
    expect((await put({ billingMode: "TRAVELLER" })).body.unchanged).toBe(true);
    expect((await put({ billingMode: "company" })).status).toBe(200);
    expect(((await col("customerworkspaces").findOne({ _id: WS_N })) as any).billingMode).toBe("COMPANY");
    const rows: any[] = await audits();
    expect(rows.map((r) => [r.from, r.to])).toEqual([[null, true], [true, false]]);
    expect(String(rows[0].actorId)).toBe(String(SA_ID));
  });

  it("400 on a bad value, 404 on an unknown workspace; nothing written", async () => {
    expect((await put({ billingMode: "PERSON" })).status).toBe(400);
    expect((await put({ billingMode: "TRAVELLER" }, SA, oid())).status).toBe(404);
    expect(((await col("customerworkspaces").findOne({ _id: WS_N })) as any).billingMode).toBeUndefined();
    expect(await audits()).toEqual([]);
  });

  it("a client's Workspace Leader is refused", async () => {
    expect((await put({ billingMode: "TRAVELLER" }, WL, WS_P)).status).toBe(403);
    expect(((await col("customerworkspaces").findOne({ _id: WS_P })) as any).billingMode).toBe("TRAVELLER");
  });

  it("GET /workspaces/:id returns it", async () => {
    const r = await request(app).get(`/api/superadmin/workspaces/${WS_P}`).set("x-test-user", SA);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).toContain('"billingMode":"TRAVELLER"');
  });
});
