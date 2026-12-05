// apps/backend/src/routes/travellerId.members.test.ts
//
// Every place that creates a member record gives it the person's one traveller
// id from the company's counter (docs/audits/request-workflow-audit.md §22.9):
// login auto-link, the owner made leader, set leader, bulk users, add one user,
// promote, workspace/invite and ensureCstepTravellerLogin. (The Access Console
// add is asserted in auth.companySwitcher.test.ts.) A sign-in does not use up
// a number, a member is reused from the person's profile id, parallel adds
// never share an id, and a CSTEP company's members stay as they were.
//
// Real: the routers, models and mongodb-memory-server. Stubbed: mail.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";

vi.hoisted(() => {
  for (const [k, v] of Object.entries({
    MONGO_URI: "mongodb://127.0.0.1:1/unused",
    JWT_SECRET: "traveller-id-members-secret",
    JWT_REFRESH_SECRET: "traveller-id-members-refresh",
    FRONTEND_ORIGIN: "http://localhost:5173",
    AWS_REGION: "ap-south-1",
    S3_BUCKET: "test-bucket",
    GEMINI_API_KEY: "test",
    OPENAI_API_KEY: "test",
  })) process.env[k] ||= v;
  process.env.NODE_ENV = "test";
  delete process.env.MULTI_WORKSPACE_LOGIN;
});
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: vi.fn(async () => ({ messageId: "test" })) }));
vi.mock("../services/email.service.js", async (orig) => ({ ...(await orig<any>()), sendEmployeeInvite: vi.fn(async () => undefined) }));

const { default: CustomerMember } = await import("../models/CustomerMember.js");
const { default: TravellerProfile } = await import("../models/TravellerProfile.js");
const { default: Onboarding } = await import("../models/Onboarding.js");
const { default: authRouter } = await import("./auth.js");
const { default: masterDataRouter } = await import("./masterData.js");
const { default: customerUsersRouter } = await import("./customerUsers.js");
const { ensureCstepTravellerLogin } = await import("./workspace.travellers.js");

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/api/auth", authRouter);
app.use("/api/master-data", masterDataRouter);
app.use("/api/customer/users", customerUsersRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const SECRET = process.env.JWT_SECRET!;
const PW = "Correct-Horse-9";
const HOUSE_WS = oid();
const CUST = oid(); // "Acme Rockets Pvt Ltd" → AR-
const WS = oid();
const CSTEP_CUST = oid(); // workspaceCode CSTEP, cstepEnabled
const CSTEP_WS = oid();

const token = (claims: Record<string, any>) => jwt.sign(claims, SECRET, { expiresIn: "1h" });
const superAdmin = () => token({ sub: String(oid()), email: "admin@plumtrips.com", roles: ["SUPERADMIN"], workspaceId: String(HOUSE_WS) });
const memberOf = async (email: string, customerId = CUST) =>
  (await col("customermembers").findOne({ customerId: String(customerId), email })) as any;
const seq = async (customerId = CUST) => ((await col("counters").findOne({ _id: `travellerId:${customerId}` } as any)) as any)?.seq;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("travellerid-members-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await Promise.all([CustomerMember.init(), TravellerProfile.init()]);
  await col("customers").insertMany([
    { _id: CUST, legalName: "Acme Rockets Pvt Ltd", email: "owner@acme.qc" },
    { _id: CSTEP_CUST, legalName: "Center For Study", workspaceCode: "CSTEP" },
  ] as any);
  await col("customerworkspaces").insertMany([
    { _id: WS, customerId: String(CUST), companyName: "Acme Rockets Pvt Ltd", status: "ACTIVE", config: { features: {} }, userCreationAllowlistEmails: ["owner@acme.qc"] },
    { _id: CSTEP_WS, customerId: String(CSTEP_CUST), companyName: "Center For Study", status: "ACTIVE", config: { features: { cstepEnabled: true } } },
  ] as any);
});

const addUser = (email: string, role = "APPROVER", customerId = CUST) =>
  request(app).post(`/api/customer/users?customerId=${customerId}`).set("Authorization", `Bearer ${superAdmin()}`).send({ email, role });

describe("POST /customer/users (add one user)", () => {
  it("draws from the company's counter, starting after the highest id on members AND profiles", async () => {
    await col("customermembers").insertOne({ customerId: String(CUST), email: "lead@acme.qc", role: "WORKSPACE_LEADER", isActive: true, travelerId: "AR-001" } as any);
    await col("travellerprofiles").insertOne({ workspaceId: WS, firstName: "P", lastName: "Q", email: "elsewhere@acme.qc", travelerId: "AR-004", isActive: true } as any);
    const r = await addUser("new@acme.qc");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await memberOf("new@acme.qc")).travelerId).toBe("AR-005");
  });

  it("a member for a person who already has a profile takes the profile's id", async () => {
    await col("travellerprofiles").insertOne({ workspaceId: WS, firstName: "Has", lastName: "Profile", email: "has.profile@acme.qc", travelerId: "AR-009", isActive: true } as any);
    expect((await addUser("has.profile@acme.qc")).status).toBe(200);
    expect((await memberOf("has.profile@acme.qc")).travelerId).toBe("AR-009");
    expect(await seq()).toBeUndefined(); // reused, no number drawn
  });

  it("10 parallel adds get 10 different ids", async () => {
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => addUser(`p${i}@acme.qc`)));
    expect(res.every((r) => r.status === 200)).toBe(true);
    const ids = (await col("customermembers").find({ customerId: String(CUST) }).toArray()).map((m: any) => m.travelerId);
    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
    expect(ids.every((id: string) => /^AR-0(0[1-9]|10)$/.test(id))).toBe(true);
  });

  it("re-adding an existing member keeps its id and draws nothing", async () => {
    expect((await addUser("again@acme.qc")).status).toBe(200);
    const first = (await memberOf("again@acme.qc")).travelerId;
    expect((await addUser("again@acme.qc", "APPROVER")).status).toBe(200);
    expect((await memberOf("again@acme.qc")).travelerId).toBe(first);
    expect(await seq()).toBe(1);
  });

  it("an unknown company fails loudly — no member without an id", async () => {
    const ghost = oid();
    await col("customerworkspaces").insertOne({ _id: oid(), customerId: String(ghost), status: "ACTIVE" } as any);
    const r = await addUser("x@ghost.qc", "APPROVER", ghost);
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).toMatch(/Traveller id: company .* not found/);
  });
});

describe("the other member writers", () => {
  it("set workspace leader", async () => {
    const r = await request(app)
      .post(`/api/customer/users/workspace/leader?customerId=${CUST}`)
      .set("Authorization", `Bearer ${superAdmin()}`)
      .send({ email: "leader@acme.qc", name: "Lea Der", customerId: String(CUST) });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect((await memberOf("leader@acme.qc")).travelerId).toBe("AR-001");
  });

  it("bulk users", async () => {
    await col("customermembers").insertOne({ customerId: String(CUST), email: "boss@acme.qc", role: "APPROVER", isActive: true, travelerId: "AR-001" } as any);
    await col("users").insertOne({ email: "boss@acme.qc", status: "ACTIVE", roles: ["CUSTOMER", "APPROVER"], customerId: String(CUST), workspaceId: WS } as any);
    const csv = "email,name,role,approverEmail\nb1@acme.qc,Bee One,REQUESTER,boss@acme.qc\nb2@acme.qc,Bee Two,REQUESTER,boss@acme.qc\n";
    const r = await request(app)
      .post(`/api/customer/users/bulk?customerId=${CUST}`)
      .set("Authorization", `Bearer ${superAdmin()}`)
      .attach("file", Buffer.from(csv), "users.csv");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.results.map((x: any) => x.ok), JSON.stringify(r.body.results)).toEqual([true, true]);
    expect([(await memberOf("b1@acme.qc")).travelerId, (await memberOf("b2@acme.qc")).travelerId].sort()).toEqual(["AR-002", "AR-003"]);
  });

  it("workspace/invite — it used to leave the id blank", async () => {
    const r = await request(app)
      .post("/api/customer/users/workspace/invite")
      .set("Authorization", `Bearer ${token({ sub: String(oid()), email: "admin@plumtrips.com", roles: ["SUPERADMIN"], workspaceId: String(HOUSE_WS) })}`)
      .send({ email: "invited@acme.qc", role: "REQUESTER", customerId: String(CUST) });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    expect((await memberOf("invited@acme.qc")).travelerId).toBe("AR-001");
  });

  it("promote an onboarding to a client login", async () => {
    const ob = await Onboarding.create({
      workspaceId: HOUSE_WS, type: "business", email: "founder@newco.qc", status: "approved", source: "invite",
      token: "biz-1", expiresAt: new Date(Date.now() + 86400_000),
      formPayload: { legalName: "Brand New Co Limited", officialEmail: "founder@newco.qc" },
    } as any);
    const r = await request(app)
      .post(`/api/master-data/${ob._id}/promote-customer`)
      .set("Authorization", `Bearer ${superAdmin()}`)
      .set("x-workspace-id", String(HOUSE_WS))
      .send({ sendEmail: false });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const m: any = await col("customermembers").findOne({ customerId: String(r.body.customer._id), email: "founder@newco.qc" });
    expect(m.travelerId).toBe("BNC-001");
  });

  it("the owner made leader on their first visit (GET /customer/users)", async () => {
    const owner = await col("users").insertOne({ email: "owner@acme.qc", status: "ACTIVE", roles: ["CUSTOMER"], customerId: String(CUST), workspaceId: WS } as any);
    const r = await request(app)
      .get(`/api/customer/users`)
      .set("Authorization", `Bearer ${token({ sub: String(owner.insertedId), email: "owner@acme.qc", roles: ["CUSTOMER"], customerId: String(CUST) })}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const m = await memberOf("owner@acme.qc");
    expect(m).toMatchObject({ role: "WORKSPACE_LEADER", travelerId: "AR-001" });
  });
});

describe("login auto-link", () => {
  async function customerLogin(email: string, customerId = CUST, ws = WS) {
    if (!(await col("users").findOne({ email }))) {
      await col("users").insertOne({
        email, passwordHash: await bcrypt.hash(PW, 4), status: "ACTIVE", workspaceId: ws, customerId: String(customerId),
        roles: ["CUSTOMER", "REQUESTER"], accountType: "CUSTOMER", firstName: "Log", lastName: "In",
      } as any);
      await col("userpermissions").insertOne({ email, status: "active", universe: "CUSTOMER", source: "manual" } as any);
    }
    return request(app).post("/api/auth/login").send({ email, password: PW });
  }

  it("creates the member with an id once; later sign-ins use up no number", async () => {
    expect((await customerLogin("login@acme.qc")).status).toBe(200);
    expect((await memberOf("login@acme.qc")).travelerId).toBe("AR-001");
    for (let i = 0; i < 3; i++) expect((await customerLogin("login@acme.qc")).status).toBe(200);
    expect(await seq()).toBe(1);
    expect((await memberOf("login@acme.qc")).travelerId).toBe("AR-001");
  });

  it("heals an existing blank member, but a blank CSTEP member stays blank", async () => {
    await col("customermembers").insertMany([
      { customerId: String(CUST), email: "blank@acme.qc", role: "REQUESTER", isActive: true, travelerId: "" },
      { customerId: String(CSTEP_CUST), email: "blank@cstep.qc", role: "REQUESTER", isActive: true, travelerId: "" },
    ] as any);
    expect((await customerLogin("blank@acme.qc")).status).toBe(200);
    expect((await memberOf("blank@acme.qc")).travelerId).toBe("AR-001");
    expect((await customerLogin("blank@cstep.qc", CSTEP_CUST, CSTEP_WS)).status).toBe(200);
    expect((await memberOf("blank@cstep.qc", CSTEP_CUST)).travelerId).toBe("");
  });
});

describe("ensureCstepTravellerLogin (runs for every workspace)", () => {
  it("an ordinary company's new member gets an id — the profile's when there is one", async () => {
    await col("travellerprofiles").insertOne({ workspaceId: WS, firstName: "T", lastName: "R", email: "trav@acme.qc", travelerId: "AR-003", isActive: true } as any);
    const out = await ensureCstepTravellerLogin({ email: "trav@acme.qc", customerId: String(CUST), workspaceId: WS, sendInvite: false });
    expect(out.userId).toBeTruthy();
    expect((await memberOf("trav@acme.qc")).travelerId).toBe("AR-003");
    await ensureCstepTravellerLogin({ email: "noprofile@acme.qc", customerId: String(CUST), workspaceId: WS, sendInvite: false });
    expect((await memberOf("noprofile@acme.qc")).travelerId).toBe("AR-004");
  });

  it("a CSTEP company's member stays blank, as before", async () => {
    await ensureCstepTravellerLogin({ email: "emp@cstep.qc", customerId: String(CSTEP_CUST), workspaceId: CSTEP_WS, sendInvite: false });
    expect((await memberOf("emp@cstep.qc", CSTEP_CUST)).travelerId).toBe("");
    expect(await seq(CSTEP_CUST)).toBeUndefined();
  });
});
