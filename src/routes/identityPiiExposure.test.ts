// identityPiiExposure — who may be handed a traveller's FULL passport number
// and date of birth (services/identityPiiAccess.ts; travel-clearance audit
// §4.1 / H4, 2026-12-24).
//
//   SELF              the traveller's own claimed record
//   WORKSPACE_LEADER  a leader of that workspace
//   SBT_BOOKER        sbtRole L2 / BOTH, on the booking autofill only
//   STAFF             travellerIdentityPII (SUPERADMIN always), or the
//                     audited reveal
//
// Everyone else — a plain requester, an approver, an L1 or no-role booker,
// another workspace's user — gets the passport last-4 and the DOB masked.
// Every non-self release is logged first (IdentityAccessLog, names only);
// no log row, no full value.
//
// Real database, real routers, real permission rows. Only requireAuth /
// requireWorkspace are replaced by a header-driven identity injector. All
// identity values below are made up.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.NODE_ENV = "test";
process.env.MONGO_URI ||= "mongodb://127.0.0.1:27017/identity-pii-exposure-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";
process.env.OPENAI_API_KEY ||= "test-openai-key";

vi.mock("../middleware/auth.js", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
  default: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (_req: any, _res: any, next: any) => next(),
  default: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../utils/s3Presign.js", () => ({
  presignGetObject: async ({ key }: any) => `https://s3.test/${key}?signed=1`,
}));
vi.mock("../services/visaBillingSync.js", () => ({
  syncVisaApplicationBilling: vi.fn().mockResolvedValue({ action: "noop" }),
  createVisaWorkStartBooking: vi.fn().mockResolvedValue({ action: "noop" }),
}));

const { default: TravellerProfile } = await import("../models/TravellerProfile.js");
const { default: IdentityAccessLog } = await import("../models/IdentityAccessLog.js");
const { default: VisaApplication } = await import("../models/VisaApplication.js");
const { default: VisaRequest } = await import("../models/VisaRequest.js");
const { default: workspaceTravellersRouter } = await import("./workspace.travellers.js");
const { default: adminVisaRouter } = await import("./admin.visa.js");
const { default: adminBillingRouter } = await import("./admin.billing.js");
const { applyTravellerFields } = await import("../utils/travellerMatch.js");
const { withholdIdentityDeep, isMaskedIdentityValue } = await import("../utils/piiMask.js");
const { maskIdentityForStaff } = await import("./approvals.security.js");

const HOUSE_WS = "69679a7628330a58d29f2254";
const CUSTOMER_A = new mongoose.Types.ObjectId().toHexString();
const CUSTOMER_B = new mongoose.Types.ObjectId().toHexString();
const PASSPORT = "Z1234567";
const DOB = "1990-04-12";
const DOB_MASK = "••••-••-••";
const PASSPORT_MASK = "****4567";

type Caller = {
  userId: string;
  email?: string;
  roles?: string[];
  customerId?: string | null;
  workspaceObjectId?: string;
  workspaceId?: string;
};

const app = express();
app.use(express.json());
app.use((req: any, _res, next) => {
  const c: Caller = JSON.parse(String(req.headers["x-caller"] || "{}"));
  req.user = { _id: c.userId, id: c.userId, sub: c.userId, email: c.email ?? `${c.userId}@test.local`, roles: c.roles ?? [] };
  req.workspaceId = c.workspaceId || c.workspaceObjectId || undefined;
  req.workspace = { customerId: c.customerId ?? null, _id: c.workspaceObjectId };
  req.workspaceObjectId = c.workspaceObjectId ? new mongoose.Types.ObjectId(c.workspaceObjectId) : undefined;
  next();
});
app.use("/api/workspace/travellers", workspaceTravellersRouter);
app.use("/api/admin/visa", adminVisaRouter);
app.use("/api/admin/billing", adminBillingRouter);
const hdr = (c: Caller) => ({ "x-caller": JSON.stringify(c) });

const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();

let mongod: MongoMemoryServer;
let wsA: string, wsB: string;
let traveller: any;
const ids: Record<string, string> = {};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

async function member(name: string, role: string, customerId = CUSTOMER_A) {
  const id = oid().toHexString();
  ids[name] = id;
  await col("customermembers").insertOne({ customerId, email: `${id}@test.local`, name, role, isActive: true } as any);
  return id;
}
async function user(id: string, extra: Record<string, unknown>) {
  await col("users").insertOne({ _id: new mongoose.Types.ObjectId(id), email: `${id}@test.local`, roles: ["EMPLOYEE"], ...extra } as any);
}
async function staffGrant(userId: string, modules: Record<string, { access: string; scope: string }>) {
  await col("userpermissions").insertOne({
    userId, email: `${userId}@test.local`, workspaceId: HOUSE_WS, universe: "STAFF", source: "manual", status: "active",
    level: { code: "L6", name: "Admin", designation: "Admin" }, modules,
  } as any);
}

beforeEach(async () => {
  await Promise.all(
    ["travellerprofiles", "customerworkspaces", "customermembers", "users", "userpermissions", "identityaccesslogs", "visaapplications", "visarequests", "sbtbookings", "sbthotelbookings"].map(
      (n) => col(n).deleteMany({}),
    ),
  );
  vi.restoreAllMocks();
  wsA = String((await col("customerworkspaces").insertOne({ customerId: CUSTOMER_A, companyName: "Acme", status: "ACTIVE", createdAt: new Date() } as any)).insertedId);
  wsB = String((await col("customerworkspaces").insertOne({ customerId: CUSTOMER_B, companyName: "Other", status: "ACTIVE", createdAt: new Date() } as any)).insertedId);

  await member("leader", "WORKSPACE_LEADER");
  await member("approver", "APPROVER");
  await member("requester", "REQUESTER");
  await member("selfRequester", "REQUESTER");
  // SBT bookers: REQUESTER members whose User row carries the SBT role.
  for (const [name, sbtRole] of [["bookerL2", "L2"], ["bookerBoth", "BOTH"], ["bookerL1", "L1"], ["bookerNone", undefined]] as const) {
    const id = await member(name, "REQUESTER");
    await user(id, { customerId: CUSTOMER_A, sbtEnabled: true, ...(sbtRole ? { sbtRole } : {}) });
  }
  await member("otherLeader", "WORKSPACE_LEADER", CUSTOMER_B);

  traveller = await TravellerProfile.create({
    workspaceId: new mongoose.Types.ObjectId(wsA), travelerId: "ACM-001", firstName: "Anita", lastName: "Rao", email: "anita@acme.test",
    gender: "F", dob: DOB, nationality: "IN", passportNo: PASSPORT, passportExpiry: "2031-01-01", passportIssueCountry: "IN",
    claimedBy: new mongoose.Types.ObjectId(ids.selfRequester),
    createdBy: new mongoose.Types.ObjectId(ids.requester), source: "MANUAL", isActive: true,
  });

  ids.holder = oid().toHexString();
  ids.nonHolder = oid().toHexString();
  await staffGrant(ids.nonHolder, { visaApplication: { access: "READ", scope: "ALL" } });
  await staffGrant(ids.holder, { visaApplication: { access: "READ", scope: "ALL" }, travellerIdentityPII: { access: "READ", scope: "ALL" } });
});

const inA = (name: string): Caller => ({ userId: ids[name], customerId: CUSTOMER_A, workspaceObjectId: wsA });
const detail = (c: Caller, q = "") => request(app).get(`/api/workspace/travellers/${traveller._id}${q}`).set(hdr(c));
const logRows = () => col("identityaccesslogs").find({}).toArray();

/** No full passport number or DOB anywhere in a response body. */
function expectNoFullIdentity(body: unknown) {
  const s = JSON.stringify(body);
  expect(s).not.toContain(PASSPORT);
  expect(s).not.toContain(DOB);
}

describe("GET /api/workspace/travellers/:id — who gets the full values", () => {
  it("the traveller's own claimed record: full, and nothing is logged", async () => {
    const r = await detail(inA("selfRequester"));
    expect(r.status).toBe(200);
    expect([r.body.traveller.passportNo, r.body.traveller.dob, r.body.identityWithheld]).toEqual([PASSPORT, DOB, false]);
    expect(await logRows()).toHaveLength(0);
  });

  it("a Workspace Leader: full, logged first with names only (never the values)", async () => {
    const r = await detail(inA("leader"));
    expect([r.body.traveller.passportNo, r.body.traveller.dob]).toEqual([PASSPORT, DOB]);
    const rows = await logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorUserId: ids.leader, basis: "WORKSPACE_LEADER", subjectType: "TRAVELLER_PROFILE",
      subjectId: String(traveller._id), fields: ["passportNo", "dob"],
    });
    expect(rows[0].createdAt).toBeInstanceOf(Date);
    expectNoFullIdentity(rows[0]);
  });

  it("a plain requester and an approver: masked, flagged, nothing logged — booking purpose changes nothing", async () => {
    for (const who of ["requester", "approver"]) {
      for (const q of ["", "?purpose=booking"]) {
        const r = await detail(inA(who), q);
        expect(r.status, `${who}${q}`).toBe(200);
        expect([r.body.traveller.passportNo, r.body.traveller.dob, r.body.identityWithheld]).toEqual([PASSPORT_MASK, DOB_MASK, true]);
        expectNoFullIdentity(r.body);
      }
    }
    expect(await logRows()).toHaveLength(0);
  });

  it("an SBT booker (L2 / BOTH): full ONLY on the booking autofill, logged as SBT_BOOKER", async () => {
    for (const who of ["bookerL2", "bookerBoth"]) {
      const plain = await detail(inA(who));
      expect(plain.body.traveller.passportNo, who).toBe(PASSPORT_MASK);
      expectNoFullIdentity(plain.body);
      const autofill = await detail(inA(who), "?purpose=booking");
      expect([autofill.body.traveller.passportNo, autofill.body.traveller.dob], who).toEqual([PASSPORT, DOB]);
    }
    const rows = await logRows();
    expect(rows.map((r: any) => [r.actorUserId, r.basis, r.surface])).toEqual([
      [ids.bookerL2, "SBT_BOOKER", "GET /api/workspace/travellers/:id (booking autofill)"],
      [ids.bookerBoth, "SBT_BOOKER", "GET /api/workspace/travellers/:id (booking autofill)"],
    ]);
  });

  it("an L1 (approver-only) or role-less direct booker: masked even on the autofill", async () => {
    for (const who of ["bookerL1", "bookerNone"]) {
      const r = await detail(inA(who), "?purpose=booking");
      expect(r.body.traveller.passportNo, who).toBe(PASSPORT_MASK);
      expectNoFullIdentity(r.body);
    }
    expect(await logRows()).toHaveLength(0);
  });

  it("another workspace's leader cannot read the record at all", async () => {
    const r = await detail({ userId: ids.otherLeader, customerId: CUSTOMER_B, workspaceObjectId: wsB });
    expect(r.status).toBe(404);
    expectNoFullIdentity(r.body);
  });

  it("SUPERADMIN: full, logged", async () => {
    const id = oid().toHexString();
    const r = await detail({ userId: id, roles: ["SUPERADMIN"], customerId: CUSTOMER_A, workspaceObjectId: wsA });
    expect(r.body.traveller.passportNo).toBe(PASSPORT);
    expect((await logRows()).map((x: any) => x.basis)).toEqual(["SUPERADMIN"]);
  });

  it("a failed log write withholds the full values", async () => {
    vi.spyOn(IdentityAccessLog, "insertMany").mockRejectedValueOnce(new Error("db down"));
    const r = await detail(inA("leader"));
    expect(r.status).toBe(200);
    expect([r.body.traveller.passportNo, r.body.identityWithheld]).toEqual([PASSPORT_MASK, true]);
    expectNoFullIdentity(r.body);
  });
});

describe("GET /api/workspace/travellers — the list", () => {
  it("passport is last-4 for everyone; DOB full only on your own row (a list is never logged row by row)", async () => {
    const as = async (who: string) => (await request(app).get("/api/workspace/travellers").set(hdr(inA(who)))).body.travellers[0];
    for (const who of ["leader", "selfRequester", "requester", "approver", "bookerL2"]) {
      const t = await as(who);
      expect(t.passportMasked, who).toBe(PASSPORT_MASK);
      expect(JSON.stringify(t), who).not.toContain(PASSPORT);
      expect(t.dob, who).toBe(who === "selfRequester" ? DOB : DOB_MASK);
    }
  });

  it("export: the leader gets full DOBs only after one log row per traveller", async () => {
    await col("identityaccesslogs").deleteMany({});
    const res = await request(app).get("/api/workspace/travellers/export/download").set(hdr(inA("leader")));
    expect(res.status).toBe(200);
    const body = Buffer.isBuffer(res.body) ? res.body.toString("latin1") : String(res.text ?? "");
    expect(body).not.toContain(PASSPORT);
    const logs = await col("identityaccesslogs").find({ surface: "GET /api/workspace/travellers/export/download" }).toArray();
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.every((l: any) => l.basis === "WORKSPACE_LEADER" && l.fields.join() === "dob")).toBe(true);
    expect(JSON.stringify(logs)).not.toContain(DOB);
  });
});

describe("saving a masked value never replaces the real one", () => {
  it("the save reply carries masks for everyone but the owner (it is never a release)", async () => {
    for (const who of ["approver", "leader", "selfRequester"]) {
      const put = await request(app).put(`/api/workspace/travellers/${traveller._id}`).set(hdr(inA(who))).send({ mobile: "9800000999" });
      expect(put.status, who).toBe(200);
      const body = JSON.stringify(put.body);
      if (who === "selfRequester") {
        expect(put.body.traveller.passportNo, who).toBe(PASSPORT);
        expect(put.body.traveller.dob, who).toBe(DOB);
      } else {
        expect(body, who).not.toContain(PASSPORT);
        expect(put.body.traveller.dob, who).toBe(DOB_MASK);
        expect(put.body.traveller.passportNo, who).toBe(PASSPORT_MASK);
      }
    }
  });

  it("the masked values sent back unchanged leave the stored ones untouched", async () => {
    // An approver may edit workspace travellers (canApproverManageTravellers,
    // default ON) but is handed the masks.
    const got = await detail(inA("approver"));
    expect(got.body.identityWithheld).toBe(true);
    const put = await request(app).put(`/api/workspace/travellers/${traveller._id}`).set(hdr(inA("approver")))
      .send({ firstName: "Anitha", passportNo: got.body.traveller.passportNo, dob: got.body.traveller.dob });
    expect(put.status).toBe(200);
    const stored: any = await col("travellerprofiles").findOne({ _id: traveller._id });
    expect([stored.firstName, stored.passportNo, stored.dob]).toEqual(["Anitha", PASSPORT, DOB]);
  });

  it("a mask that is not the stored value's is refused with 400, and nothing is saved", async () => {
    const put = await request(app).put(`/api/workspace/travellers/${traveller._id}`).set(hdr(inA("leader")))
      .send({ firstName: "Changed", passportNo: "****9999" });
    expect(put.status).toBe(400);
    expect(put.body.fields).toEqual(["passportNo"]);
    const stored: any = await col("travellerprofiles").findOne({ _id: traveller._id });
    expect([stored.firstName, stored.passportNo]).toEqual(["Anita", PASSPORT]);
  });

  it("creating with a masked value is refused", async () => {
    const r = await request(app).post("/api/workspace/travellers").set(hdr(inA("leader")))
      .send({ firstName: "New", lastName: "Person", passportNo: "****1234" });
    expect(r.status).toBe(400);
    expect(r.body.fields).toEqual(["passportNo"]);
  });

  it("the model refuses a mask, but an old masked row still saves when another field changes", async () => {
    await expect(
      TravellerProfile.create({ workspaceId: new mongoose.Types.ObjectId(wsA), firstName: "M", lastName: "K", passportNo: "****1111", createdBy: oid(), source: "MANUAL" }),
    ).rejects.toThrow(/masked value/);
    await expect(
      TravellerProfile.create({ workspaceId: new mongoose.Types.ObjectId(wsA), firstName: "M", lastName: "K", dob: DOB_MASK, createdBy: oid(), source: "MANUAL" }),
    ).rejects.toThrow(/masked value/);

    const raw = await col("travellerprofiles").insertOne({
      workspaceId: new mongoose.Types.ObjectId(wsA), firstName: "Old", lastName: "Row", passportNo: "****2222", isActive: true, createdBy: oid(), source: "MANUAL",
    } as any);
    const doc: any = await TravellerProfile.findById(raw.insertedId);
    doc.firstName = "Older";
    await expect(doc.save()).resolves.toBeTruthy();
  });

  it("auto-capture / import never write a masked passport or DOB over a real one", () => {
    const doc: any = { passportNo: PASSPORT, dob: DOB, firstName: "Anita" };
    applyTravellerFields(doc, { passportNo: PASSPORT_MASK, dob: DOB_MASK, firstName: "Anitha" } as any);
    expect(doc).toEqual({ passportNo: PASSPORT, dob: DOB, firstName: "Anitha" });
  });
});

describe("mask helpers", () => {
  it("withholdIdentityDeep masks supplier-shaped passengers, comparison rows and MRZ line 2", () => {
    const out: any = withholdIdentityDeep({
      FlightItinerary: { Passenger: [{ FirstName: "A", PassportNo: PASSPORT, DateOfBirth: "1990-04-12T00:00:00" }] },
      rows: [{ field: "documentNumber", typedValue: PASSPORT, extractedValue: PASSPORT }, { field: "dateOfBirth", value: "1990-04-12" }],
      mrz: { line2: "Z1234567<0IND9004126F3101019<<<<<<<<<<<<<<04" },
    });
    expect(out.FlightItinerary.Passenger[0].FirstName).toBe("A");
    expect(isMaskedIdentityValue(out.FlightItinerary.Passenger[0].PassportNo)).toBe(true);
    expect(isMaskedIdentityValue(out.FlightItinerary.Passenger[0].DateOfBirth)).toBe(true);
    expect(JSON.stringify(out)).not.toContain(PASSPORT);
    expect(JSON.stringify(out)).not.toContain("900412");
  });

  it("maskIdentityForStaff masks passports and DOBs at any depth and keeps the rest", () => {
    const out: any = maskIdentityForStaff({ price: 10, meta: { travellers: [{ dob: DOB, passportNumber: PASSPORT, name: "A" }] } });
    expect(out).toEqual({ price: 10, meta: { travellers: [{ dob: DOB_MASK, passportNumber: PASSPORT_MASK, name: "A" }] } });
  });
});

describe("visa ops case detail — masked by default, audited reveal", () => {
  async function visaCase(status = "submitted") {
    const req = await VisaRequest.collection.insertOne({ workspaceId: new mongoose.Types.ObjectId(wsA), referenceNumber: `HV-TEST-${oid().toHexString().slice(-6)}`, status: "submitted" } as any);
    const app2 = await VisaApplication.collection.insertOne({
      requestId: req.insertedId, workspaceId: new mongoose.Types.ObjectId(wsA), travellerProfileId: traveller._id,
      status, destinationCountry: "GB", nationality: "IN", createdAt: new Date(),
    } as any);
    return String(app2.insertedId);
  }
  const ops = (userId: string): Caller => ({ userId, workspaceId: HOUSE_WS, workspaceObjectId: HOUSE_WS, roles: ["EMPLOYEE"] });

  it("an agent without the identity grant gets masks and a flag; nothing is logged", async () => {
    const id = await visaCase();
    const r = await request(app).get(`/api/admin/visa/applications/${id}`).set(hdr(ops(ids.nonHolder)));
    expect(r.status).toBe(200);
    expect([r.body.traveller.passportNo, r.body.traveller.dob, r.body.identityWithheld]).toEqual([PASSPORT_MASK, DOB_MASK, true]);
    expectNoFullIdentity(r.body);
    expect(await logRows()).toHaveLength(0);
  });

  it("an agent with travellerIdentityPII gets the full values, logged against the case", async () => {
    const id = await visaCase();
    const r = await request(app).get(`/api/admin/visa/applications/${id}`).set(hdr(ops(ids.holder)));
    expect([r.body.traveller.passportNo, r.body.traveller.dob, r.body.identityWithheld]).toEqual([PASSPORT, DOB, false]);
    const rows = await logRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorUserId: ids.holder, basis: "STAFF_IDENTITY_PII", contextId: id, subjectId: String(traveller._id) });
    expectNoFullIdentity(rows[0]);
  });

  it("the reveal returns both values only after writing the audit row", async () => {
    const id = await visaCase();
    const r = await request(app).post(`/api/admin/visa/applications/${id}/identity-reveal`).set(hdr(ops(ids.nonHolder)));
    expect(r.status).toBe(200);
    expect([r.body.passportNo, r.body.dob]).toEqual([PASSPORT, DOB]);
    expect(r.headers["cache-control"]).toMatch(/no-store/);
    const rows = await logRows();
    expect(rows.map((x: any) => [x.actorUserId, x.basis, x.contextId, x.fields])).toEqual([[ids.nonHolder, "AUDITED_REVEAL", id, ["passportNo", "dob"]]]);
    expectNoFullIdentity(rows[0]);
  });

  it("a failed audit write means no values; a case held at the customer's gate 404s; no READ means 403", async () => {
    const id = await visaCase();
    vi.spyOn(IdentityAccessLog, "insertMany").mockRejectedValueOnce(new Error("db down"));
    const failed = await request(app).post(`/api/admin/visa/applications/${id}/identity-reveal`).set(hdr(ops(ids.nonHolder)));
    expect(failed.status).toBe(500);
    expectNoFullIdentity(failed.body);

    const held = await visaCase("pending_approval");
    expect((await request(app).post(`/api/admin/visa/applications/${held}/identity-reveal`).set(hdr(ops(ids.nonHolder)))).status).toBe(404);

    const nobody = oid().toHexString();
    const denied = await request(app).post(`/api/admin/visa/applications/${id}/identity-reveal`).set(hdr(ops(nobody)));
    expect(denied.status).toBe(403);
    expect(await logRows()).toHaveLength(0);
  });
});

describe("visa wallet — visa numbers under the identity rule", () => {
  const VISA_NO = "V99887766";
  let holdingId: string;
  beforeEach(async () => {
    await col("visaholdings").deleteMany({});
    holdingId = String(
      (await col("visaholdings").insertOne({
        workspaceId: new mongoose.Types.ObjectId(wsA), travellerProfileId: traveller._id, countryIso2: "AE", countryName: "United Arab Emirates",
        visaType: "Tourist", visaNumber: VISA_NO, issueDate: "2026-01-01", expiryDate: "2027-12-31", source: "MANUAL", createdBy: oid(),
        createdAt: new Date(), updatedAt: new Date(),
      } as any)).insertedId,
    );
  });
  const wallet = (c: Caller) => request(app).get(`/api/workspace/travellers/${traveller._id}/visa-holdings`).set(hdr(c));

  it("masked for an approver who may edit the wallet, no log row", async () => {
    const r = await wallet(inA("approver"));
    expect(r.status).toBe(200);
    expect(r.body.identityWithheld).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain(VISA_NO);
    expect(await logRows()).toHaveLength(0);
  });

  it("full for the Workspace Leader, logged first", async () => {
    const r = await wallet(inA("leader"));
    expect(r.body.holdings[0].visaNumber).toBe(VISA_NO);
    const logs = await logRows();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ basis: "WORKSPACE_LEADER", fields: ["visaNumber"] });
  });

  it("saving the masked number back untouched keeps the stored one; another mask is refused", async () => {
    const shown = (await wallet(inA("approver"))).body.holdings[0];
    const body = { country: "AE", visaType: "Tourist", visaNumber: shown.visaNumber, issueDate: "2026-01-01", expiryDate: "2028-01-31" };
    const ok = await request(app).put(`/api/workspace/travellers/${traveller._id}/visa-holdings/${holdingId}`).set(hdr(inA("approver"))).send(body);
    expect([ok.status, ok.body.error]).toEqual([200, undefined]);
    expect(JSON.stringify(ok.body)).not.toContain(VISA_NO);
    let stored: any = await col("visaholdings").findOne({ _id: new mongoose.Types.ObjectId(holdingId) });
    expect([stored.visaNumber, stored.expiryDate]).toEqual([VISA_NO, "2028-01-31"]);

    const bad = await request(app).put(`/api/workspace/travellers/${traveller._id}/visa-holdings/${holdingId}`).set(hdr(inA("approver")))
      .send({ ...body, visaNumber: "*****1111" });
    expect(bad.status).toBe(400);
    stored = await col("visaholdings").findOne({ _id: new mongoose.Types.ObjectId(holdingId) });
    expect(stored.visaNumber).toBe(VISA_NO);
  });
});

describe("traveller PAN / Aadhaar follow the same rule", () => {
  it("masked for an approver, full on the booking purpose for an L2 booker (logged)", async () => {
    await col("travellerprofiles").updateOne({ _id: traveller._id }, { $set: { pan: { number: "ABCDE1234F" }, aadhaar: { number: "123412341234" } } });
    const masked = await detail(inA("approver"));
    expect(JSON.stringify(masked.body)).not.toContain("ABCDE1234F");
    expect(JSON.stringify(masked.body)).not.toContain("123412341234");
    const booker = await detail(inA("bookerL2"), "?purpose=booking");
    expect(booker.body.traveller.pan.number).toBe("ABCDE1234F");
    const logs = await logRows();
    expect(logs.at(-1)).toMatchObject({ basis: "SBT_BOOKER" });
    expect(logs.at(-1)!.fields).toEqual(expect.arrayContaining(["pan", "aadhaar"]));
  });

  it("a masked PAN sent back on save is refused unless it is the stored one's", async () => {
    await col("travellerprofiles").updateOne({ _id: traveller._id }, { $set: { pan: { number: "ABCDE1234F" } } });
    const bad = await request(app).put(`/api/workspace/travellers/${traveller._id}`).set(hdr(inA("leader"))).send({ panNumber: "******9999" });
    expect(bad.status).toBe(400);
    expect(bad.body.fields).toEqual(["panNumber"]);
  });
});

describe("the staff identity grant is for Plumtrips staff only", () => {
  it("a client approver holding travellerIdentityPII still gets masks; nothing is logged", async () => {
    await col("userpermissions").insertOne({
      userId: ids.approver, email: `${ids.approver}@test.local`, workspaceId: wsA, universe: "CUSTOMER", source: "manual", status: "active",
      level: { code: "L1", name: "Approver", designation: "Approver" }, modules: { travellerIdentityPII: { access: "FULL", scope: "ALL" } },
    } as any);
    const r = await detail(inA("approver"));
    expect(r.status).toBe(200);
    expect([r.body.traveller.passportNo, r.body.traveller.dob, r.body.identityWithheld]).toEqual([PASSPORT_MASK, DOB_MASK, true]);
    expectNoFullIdentity(r.body);
    expect(await logRows()).toHaveLength(0);
  });
});

describe("GET /api/admin/billing/bookings — staff get the booking without full identity", () => {
  it("passport, DOB and PAN are masked in passengers, paxDetails and stored supplier replies; the rest is kept", async () => {
    const userId = new mongoose.Types.ObjectId();
    await col("sbtbookings").insertOne({
      userId, customerId: CUSTOMER_A, status: "CONFIRMED", pnr: "PNR123", totalFare: 5000, bookedAt: new Date(),
      passengers: [{ firstName: "Anita", lastName: "Rao", paxType: "ADULT", passportNo: PASSPORT, dob: DOB, dateOfBirth: DOB }],
      raw: { Response: { FlightItinerary: { Passenger: [{ FirstName: "Anita", PassportNo: PASSPORT, DateOfBirth: `${DOB}T00:00:00` }] } } },
    } as any);
    await col("sbthotelbookings").insertOne({
      userId, customerId: CUSTOMER_A, status: "CONFIRMED", totalFare: 7000, bookedAt: new Date(), heldLeadPAN: "ABCDE1234F",
      guests: [{ FirstName: "Anita", LastName: "Rao", PaxType: 1 }], paxDetails: [{ firstName: "Anita", pan: "ABCDE1234F" }],
    } as any);
    const staff: Caller = { userId: oid().toHexString(), roles: ["ADMIN"], workspaceId: HOUSE_WS, workspaceObjectId: HOUSE_WS };
    const r = await request(app).get("/api/admin/billing/bookings").set(hdr(staff));
    expect(r.status).toBe(200);
    expect(r.body.flights).toHaveLength(1);
    expect(r.body.hotels).toHaveLength(1);
    const f = r.body.flights[0];
    expect([f.passengers[0].passportNo, f.passengers[0].dob, f.passengers[0].firstName, f.pnr, f.totalFare]).toEqual([PASSPORT_MASK, DOB_MASK, "Anita", "PNR123", 5000]);
    expect(f.raw.Response.FlightItinerary.Passenger[0].PassportNo).toBe(PASSPORT_MASK);
    const h = r.body.hotels[0];
    expect([h.heldLeadPAN, h.paxDetails[0].pan, h.guests[0].FirstName, h.totalFare]).toEqual(["******234F", "******234F", "Anita", 7000]);
    expectNoFullIdentity(r.body);
    expect(JSON.stringify(r.body)).not.toContain("ABCDE1234F");
    expect(await logRows()).toHaveLength(0);
  });
});
