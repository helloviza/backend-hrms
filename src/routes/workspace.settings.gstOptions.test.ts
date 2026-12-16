// apps/backend/src/routes/workspace.settings.gstOptions.test.ts
//
// The GST details SBT pre-fills (GET /workspace/settings → gstOptions) come
// from the company's own record — the one Company & Billing shows — not from
// the workspace's partial copy. Real router, models and in-memory Mongo; only
// requireAuth / requireWorkspace are stubbed (headers).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => { req.user = JSON.parse(String(req.headers["x-test-user"])); next(); };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (req: any, _res: any, next: any) => { req.workspaceId = String(req.headers["x-test-ws"] || ""); next(); },
}));

const { default: router } = await import("./workspace.settings.js");
const { gstinChecksumValid } = await import("../utils/customerGst.js");

const app = express();
app.use("/", router);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = "69679a7628330a58d29f2254";
const WS = oid(), CO = oid(), OTHER_WS = oid(), OTHER_CO = oid(), HOUSE_LINKED = oid();

// Made-up GSTINs with a correct check digit.
const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const gstin = (state: string, pan: string) => [...CHARS].map((c) => `${state}${pan}1Z${c}`).find(gstinChecksumValid)!;
const DL = gstin("07", "AAACT1234A"), KA = gstin("29", "AAACT1234A"), MH = gstin("27", "AAACT1234A");
const OTHER_GSTIN = gstin("07", "BBBCT9876B");

const get = (ws: unknown, roles = ["CUSTOMER"]) =>
  request(app).get("/").set("x-test-user", JSON.stringify({ sub: "u1", roles })).set("x-test-ws", String(ws));
const reg = (g: string, state: string, over: Record<string, unknown> = {}) => ({ _id: oid(), gstin: g, state, stateCode: g.slice(0, 2), active: true, isDefault: false, ...over });
const company = (over: Record<string, unknown> = {}) => col("customers").insertOne({
  _id: CO, name: "Kestrel", legalName: "Kestrel Labs Pvt Ltd", gstStatus: "REGISTERED", registeredAddress: "1 Test Road, New Delhi",
  email: "accounts@kestrel.test", contacts: { primaryPhone: "+91 98100 00001" }, ...over,
} as any);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("gst-options-test"));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  // The workspace copy is blank, as it is for most companies on prod.
  await col("customerworkspaces").insertMany([
    { _id: WS, customerId: String(CO), companyName: "Kestrel", status: "ACTIVE" },
    { _id: OTHER_WS, customerId: String(OTHER_CO), companyName: "Merlin", status: "ACTIVE" },
    { _id: new mongoose.Types.ObjectId(HOUSE), customerId: String(HOUSE_LINKED), companyName: "Plumtrips", status: "ACTIVE" },
  ] as any);
  // HOUSE's workspace record points at an unrelated client, as on prod.
  for (const _id of [OTHER_CO, HOUSE_LINKED]) await col("customers").insertOne({
    _id, name: "Merlin", legalName: "Merlin Pvt Ltd", gstStatus: "REGISTERED", gstNumber: OTHER_GSTIN,
    registeredAddress: "9 Merlin Street", email: "ap@merlin.test", phone: "9822200000",
  } as any);
});

describe("one GSTIN", () => {
  it("GSTIN on the company, blank on the workspace copy → one complete option", async () => {
    await company({ gstNumber: DL });
    const res = await get(WS);
    expect(res.body.gstOptions).toEqual([{
      id: "", gstin: DL, state: "Delhi", label: "", isDefault: true, companyName: "Kestrel Labs Pvt Ltd",
      address: "1 Test Road, New Delhi", email: "accounts@kestrel.test", phone: "9810000001",
    }]);
    // Pages opened before gstOptions existed get the same details.
    expect(res.body).toMatchObject({ gstNumber: DL, companyName: "Kestrel Labs Pvt Ltd", address: { line1: "1 Test Road, New Delhi" }, companyPhone: "9810000001" });
  });

  it("a structured address and the form's email are read the way Company & Billing reads them", async () => {
    await company({
      gstNumber: DL, registeredAddress: "", address: { street: "2 Lane", city: "Delhi", pincode: "110001" },
      onboardingSnapshot: { officialEmail: "office@kestrel.test" },
    });
    expect((await get(WS)).body.gstOptions[0]).toMatchObject({ address: "2 Lane, Delhi, 110001", email: "office@kestrel.test" });
  });

  it("an old GSTIN that cannot be valid is not offered", async () => {
    await company({ gstNumber: "07AAACT1234A1ZZZ" });
    expect((await get(WS)).body.gstOptions).toEqual([]);
  });
});

describe("several GSTINs", () => {
  it("every active one, the default first; own name / address / email, else the company's", async () => {
    await company({
      gstNumber: KA,
      gstRegistrations: [
        reg(MH, "Maharashtra", { legalName: "Kestrel West", address: { line1: "5 Sea Face", city: "Mumbai", pincode: "400001" }, billingEmail: "west@kestrel.test", label: "West" }),
        reg(KA, "Karnataka", { isDefault: true }),
        reg(DL, "Delhi", { active: false }),
      ],
    });
    const { gstOptions } = (await get(WS)).body;
    expect(gstOptions.map((o: any) => [o.gstin, o.isDefault])).toEqual([[KA, true], [MH, false]]);
    expect(gstOptions[0]).toMatchObject({ companyName: "Kestrel Labs Pvt Ltd", address: "1 Test Road, New Delhi", email: "accounts@kestrel.test" });
    expect(gstOptions[1]).toMatchObject({ companyName: "Kestrel West", address: "5 Sea Face, Mumbai, Maharashtra, 400001", email: "west@kestrel.test", label: "West" });
  });
});

describe("none", () => {
  it("no GST saved → 200 with no options", async () => {
    await company({ gstStatus: "NOT_SET" });
    const res = await get(WS);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ gstOptions: [], gstNumber: "" });
  });

  it("UNREGISTERED company, or every registration inactive → no options", async () => {
    await company({ gstStatus: "UNREGISTERED", gstNumber: DL });
    expect((await get(WS)).body).toMatchObject({ gstStatus: "UNREGISTERED", gstOptions: [], gstNumber: "" });
    await col("customers").updateOne({ _id: CO }, { $set: { gstStatus: "REGISTERED", gstRegistrations: [reg(DL, "Delhi", { active: false })] } });
    expect((await get(WS)).body.gstOptions).toEqual([]);
  });

  it("a workspace whose Customer record does not exist → no error", async () => {
    const res = await get(WS);
    expect(res.status).toBe(200);
    expect(res.body.gstOptions).toEqual([]);
  });
});

describe("another company's GST is never shown", () => {
  it("each workspace sees only its own company", async () => {
    await company({ gstNumber: DL });
    expect(JSON.stringify((await get(WS)).body)).not.toMatch(/merlin/i);
    expect((await get(OTHER_WS)).body.gstOptions.map((o: any) => o.gstin)).toEqual([OTHER_GSTIN]);
  });

  it("Plumtrips staff on HOUSE never get the client its workspace record points at", async () => {
    for (const roles of [["SUPERADMIN"], ["EMPLOYEE"], ["CUSTOMER"]]) {
      const res = await get(HOUSE, roles);
      expect(res.body).toMatchObject({ gstOptions: [], gstNumber: "", companyEmail: "", companyPhone: "" });
      expect(JSON.stringify(res.body)).not.toContain(OTHER_GSTIN);
      expect(JSON.stringify(res.body)).not.toMatch(/merlin/i);
    }
  });

  it("a session that carries the customer id resolves to that same company", async () => {
    await company({ gstNumber: DL });
    expect((await get(CO, ["SUPERADMIN"])).body.gstOptions.map((o: any) => o.gstin)).toEqual([DL]);
  });
});
