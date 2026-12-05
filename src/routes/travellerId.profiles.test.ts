// apps/backend/src/routes/travellerId.profiles.test.ts
//
// Traveller profiles and member records share one id per person
// (docs/audits/request-workflow-audit.md §22.9):
//   - the StatusNeo 3 Dec sequence (logins first, then profiles, no
//     linkedMemberId sent) now gives every profile its own member's id;
//   - the first profile in a workspace whose members already hold ids takes
//     the next number, never a member's;
//   - parallel creates never share an id;
//   - every profile writer: add one, a requester's own profile, claim, bulk
//     import, booking auto-capture and the Travel Policy import — each links
//     the member server-side and writes one id on both records.
// CSTEP workspaces are covered by cstep.travellerId.test.ts.
//
// Real: workspace.travellers + customerUsers routers, the Travel Policy
// import service, models, mongodb-memory-server. Stubbed: the travellers
// router's auth/workspace middleware (x-test-* headers), mail, S3.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.hoisted(() => {
  for (const [k, v] of Object.entries({
    MONGO_URI: "mongodb://127.0.0.1:1/unused",
    JWT_SECRET: "traveller-id-profiles-secret",
    JWT_REFRESH_SECRET: "traveller-id-profiles-refresh",
    FRONTEND_ORIGIN: "http://localhost:5173",
    AWS_REGION: "ap-south-1",
    S3_BUCKET: "test-bucket",
    GEMINI_API_KEY: "test",
    OPENAI_API_KEY: "test",
  })) process.env[k] ||= v;
  process.env.NODE_ENV = "test";
});
// The travellers router reads the stubbed x-test-user; customerUsers verifies a real JWT.
vi.mock("../middleware/auth.js", async (orig) => {
  const real = await orig<any>();
  const requireAuth = (req: any, res: any, next: any) => (req.headers["x-test-user"] ? next() : real.requireAuth(req, res, next));
  return { ...real, requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", () => ({ requireWorkspace: (_req: any, _res: any, next: any) => next() }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: vi.fn(async () => ({ messageId: "test" })) }));
vi.mock("../services/email.service.js", async (orig) => ({ ...(await orig<any>()), sendEmployeeInvite: vi.fn(async () => undefined) }));
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: vi.fn(async (args: any) => ({ key: `${args.keyPrefix}/qc` })),
  getObjectBuffer: vi.fn(async () => Buffer.from("")),
}));

const { default: travellerRouter } = await import("./workspace.travellers.js");
const { default: customerUsersRouter } = await import("./customerUsers.js");
const { planImport, applyImport } = await import("../services/travelPolicy/travellerImport.js");

const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.db!.collection(n);
const HOUSE_WS = oid();
const CUST = oid(); // StatusNeo Technology Consulting Pvt Ltd → ST-
const WS = oid();
const SECRET = process.env.JWT_SECRET!;

const app = express();
app.use(express.json());
app.use("/api/customer/users", customerUsersRouter);
app.use(
  "/api/travellers",
  (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    req.workspaceObjectId = WS;
    req.workspaceId = String(WS);
    req.workspace = { _id: WS, customerId: String(CUST), status: "ACTIVE" };
    next();
  },
  travellerRouter,
);

const superAdmin = () =>
  jwt.sign({ sub: String(oid()), email: "admin@plumtrips.com", roles: ["SUPERADMIN"], workspaceId: String(HOUSE_WS) }, SECRET, { expiresIn: "1h" });
// Added as APPROVER (staff adds of a REQUESTER need an approver set up); the
// role is then set in the database — the id is what is under test here.
const addUser = async (email: string, role = "APPROVER") => {
  const r = await request(app).post(`/api/customer/users?customerId=${CUST}`).set("Authorization", `Bearer ${superAdmin()}`).send({ email, role: "APPROVER" });
  if (role !== "APPROVER") await col("customermembers").updateOne({ customerId: String(CUST), email }, { $set: { role } });
  return r;
};

async function person(email: string, role: "WORKSPACE_LEADER" | "REQUESTER" = "WORKSPACE_LEADER") {
  let u: any = await col("users").findOne({ email });
  if (!u) {
    const _id = oid();
    await col("users").insertOne({ _id, email, roles: ["CUSTOMER"], status: "ACTIVE", workspaceId: WS, customerId: String(CUST) } as any);
    u = { _id };
  }
  const id = String(u._id);
  return { _id: id, id, sub: id, email, roles: ["CUSTOMER"], workspaceId: String(WS), _role: role };
}
const asUser = (who: any, method: "post" | "get" | "put", path: string) =>
  request(app)[method](`/api/travellers${path}`).set("x-test-user", JSON.stringify(who));
const ok = (r: request.Response) => {
  if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r;
};
const member = async (email: string) => (await col("customermembers").findOne({ customerId: String(CUST), email })) as any;
const profileByEmail = async (email: string) => (await col("travellerprofiles").findOne({ workspaceId: WS, email })) as any;
const seq = async () => ((await col("counters").findOne({ _id: `travellerId:${CUST}` } as any)) as any)?.seq;
const waitFor = async (fn: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("waitFor timed out");
};

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("travellerid-profiles-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await mongoose.connection.syncIndexes();
  await col("customers").insertOne({ _id: CUST, legalName: "StatusNeo Technology Consulting Pvt Ltd" } as any);
  await col("customerworkspaces").insertOne({
    _id: WS, customerId: String(CUST), companyName: "StatusNeo Technology Consulting Pvt Ltd", status: "ACTIVE", config: { features: {} },
  } as any);
});

describe("the StatusNeo 3 Dec sequence now gives matching ids", () => {
  it("logins first (ST-001…011), then 7 profiles with no linkedMemberId: each profile carries its own member's id", async () => {
    // Step 1–2: Bharat, then the 10 logins, through POST /customer/users.
    ok(await addUser("bharat@statusneo.qc", "APPROVER"));
    const people = Array.from({ length: 10 }, (_, i) => `p${i + 1}@statusneo.qc`);
    for (const e of people) ok(await addUser(e, "APPROVER"));
    expect((await member("bharat@statusneo.qc")).travelerId).toBe("ST-001");
    expect((await member("p10@statusneo.qc")).travelerId).toBe("ST-011");
    await col("customermembers").updateOne({ email: "bharat@statusneo.qc" }, { $set: { role: "WORKSPACE_LEADER" } });

    // Step 3: 7 profiles added by Bharat, as the 3 Dec script did (no linkedMemberId).
    const bharat = await person("bharat@statusneo.qc");
    for (const e of people.slice(0, 7)) {
      ok(await asUser(bharat, "post", "/").send({ firstName: "Emp", lastName: e.split("@")[0], email: e }));
    }
    for (const e of people.slice(0, 7)) {
      const [m, p] = [await member(e), await profileByEmail(e)];
      expect(p.travelerId).toBe(m.travelerId);
      expect(String(p.linkedMemberId)).toBe(String(m._id));
    }
    // No profile carries another person's member id, and the next person gets ST-012 on both.
    expect(await seq()).toBe(11);
    // "Give sign-in access" ticked: the add makes the login (audit §23.1 piece 4).
    ok(await asUser(bharat, "post", "/").send({ firstName: "New", lastName: "Joiner", email: "joiner@statusneo.qc", giveSignInAccess: true }));
    expect((await profileByEmail("joiner@statusneo.qc")).travelerId).toBe("ST-012");
    expect((await member("joiner@statusneo.qc")).travelerId).toBe("ST-012"); // the login made with the profile
  }, 30_000);
});

describe("the first profile in a workspace whose members already hold ids", () => {
  it("takes the next number, never a member's (was XX-001 in 30 prod workspaces)", async () => {
    for (const e of ["lead@statusneo.qc", "a@statusneo.qc", "b@statusneo.qc"]) ok(await addUser(e));
    await col("customermembers").updateOne({ email: "lead@statusneo.qc" }, { $set: { role: "WORKSPACE_LEADER" } });
    const lead = await person("lead@statusneo.qc");
    const r = ok(await asUser(lead, "post", "/").send({ firstName: "Guest", lastName: "Traveller" })); // no email
    expect(r.body.traveller.travelerId).toBe("ST-004");
    expect(r.body.traveller.linkedMemberId ?? null).toBeNull();
  });
});

describe("parallel creates", () => {
  it("15 profiles at once get 15 different ids", async () => {
    ok(await addUser("lead@statusneo.qc"));
    await col("customermembers").updateOne({ email: "lead@statusneo.qc" }, { $set: { role: "WORKSPACE_LEADER" } });
    const lead = await person("lead@statusneo.qc");
    const res = await Promise.all(
      Array.from({ length: 15 }, (_, i) => asUser(lead, "post", "/").send({ firstName: "Par", lastName: `L${i}` })),
    );
    expect(res.map((r) => r.status)).toEqual(Array(15).fill(201));
    const ids = res.map((r) => r.body.traveller.travelerId);
    expect(new Set(ids).size).toBe(15);
    expect([...ids].sort()[0]).toBe("ST-002");
  });
});

describe("every profile writer links the member and writes one id", () => {
  async function leader() {
    ok(await addUser("lead@statusneo.qc"));
    await col("customermembers").updateOne({ email: "lead@statusneo.qc" }, { $set: { role: "WORKSPACE_LEADER" } });
    return person("lead@statusneo.qc");
  }

  it("a requester's own profile (no email sent) takes their member id", async () => {
    await leader();
    ok(await addUser("req@statusneo.qc", "REQUESTER"));
    await col("customermembers").updateOne({ email: "req@statusneo.qc" }, { $set: { role: "REQUESTER" } });
    const req = await person("req@statusneo.qc", "REQUESTER");
    const r = ok(await asUser(req, "post", "/").send({ firstName: "Re", lastName: "Quester" }));
    const m = await member("req@statusneo.qc");
    expect(r.body.traveller.travelerId).toBe(m.travelerId);
    expect(String(r.body.traveller.linkedMemberId)).toBe(String(m._id));
  });

  it("a member with no id gets the profile's id when the profile is created", async () => {
    const lead = await leader();
    await col("customermembers").insertOne({ customerId: String(CUST), email: "legacy@statusneo.qc", role: "REQUESTER", isActive: true, travelerId: "" } as any);
    const r = ok(await asUser(lead, "post", "/").send({ firstName: "Leg", lastName: "Acy", email: "legacy@statusneo.qc" }));
    expect(r.body.traveller.travelerId).toBe("ST-002");
    expect((await member("legacy@statusneo.qc")).travelerId).toBe("ST-002");
  });

  it("claim: the profile adopts the member's id when nobody else holds it", async () => {
    await leader();
    ok(await addUser("claim@statusneo.qc", "REQUESTER")); // ST-002
    const p = await col("travellerprofiles").insertOne({
      workspaceId: WS, firstName: "Old", lastName: "Id", email: "claim@statusneo.qc", travelerId: "ST-090", isActive: true, source: "MANUAL", createdBy: oid(),
    } as any);
    const me = await person("claim@statusneo.qc", "REQUESTER");
    ok(await asUser(me, "post", `/${p.insertedId}/claim`).send({}));
    const after: any = await col("travellerprofiles").findOne({ _id: p.insertedId });
    expect(after.travelerId).toBe("ST-002");
    expect(String(after.linkedMemberId)).toBe(String((await member("claim@statusneo.qc"))._id));
  });

  it("bulk import", async () => {
    const lead = await leader();
    ok(await addUser("bulk@statusneo.qc", "REQUESTER")); // ST-002
    const csv = Buffer.from("First Name,Last Name,Email\nBulk,Person,bulk@statusneo.qc\nNo,Email,\n");
    const r = ok(await asUser(lead, "post", "/bulk/commit").attach("file", csv, { filename: "t.csv", contentType: "text/csv" }));
    expect(r.body.results.map((x: any) => x.travelerId)).toEqual(["ST-002", "ST-003"]);
    expect(String((await profileByEmail("bulk@statusneo.qc")).linkedMemberId)).toBe(String((await member("bulk@statusneo.qc"))._id));
  });

  it("booking auto-capture", async () => {
    const lead = await leader();
    ok(await addUser("flyer@statusneo.qc", "REQUESTER")); // ST-002
    ok(await asUser(lead, "post", "/auto-capture").send({
      passengers: [{ FirstName: "Fly", LastName: "Er", Email: "flyer@statusneo.qc", DateOfBirth: "1990-01-01T00:00:00", SaveToTravellers: true }],
    }));
    await waitFor(async () => !!(await profileByEmail("flyer@statusneo.qc")));
    const p = await profileByEmail("flyer@statusneo.qc");
    expect(p.travelerId).toBe("ST-002");
    expect(String(p.linkedMemberId)).toBe(String((await member("flyer@statusneo.qc"))._id));
  });

  it("Travel Policy import", async () => {
    const lead = await leader();
    ok(await addUser("policy@statusneo.qc", "REQUESTER")); // ST-002
    const rows = [{ Name: "Pol Icy", Email: "policy@statusneo.qc" }, { Name: "Fresh Hire", Email: "fresh@statusneo.qc" }];
    const plan = await planImport(WS, rows);
    await applyImport(WS, { id: lead.id, name: "Lead", email: lead.email, kind: "CLIENT_ADMIN", roles: ["WORKSPACE_LEADER"] } as any, rows, { planId: plan.planId });
    const p = await profileByEmail("policy@statusneo.qc");
    expect(p.travelerId).toBe("ST-002");
    expect(String(p.linkedMemberId)).toBe(String((await member("policy@statusneo.qc"))._id));
    expect((await profileByEmail("fresh@statusneo.qc")).travelerId).toBe("ST-003");
  });
});
