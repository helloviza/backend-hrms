// apps/backend/src/routes/travellerSignInAccess.test.ts
//
// Audit §23.1 piece 4 — adding a traveller no longer silently invites them.
//   - add one / bulk import, outside CSTEP: a login (and its invite email) is
//     made only with "Give sign-in access" (giveSignInAccess); off by default.
//     A login the workspace already has for the email is still linked (no mail).
//   - CSTEP: unchanged — every traveller with an email gets a login + invite.
//   - a login created LATER (User Creation single / bulk, Permissions invite;
//     /join is in inviteAccountTakeover.test.ts) is linked to the one unlinked
//     profile with that email in the workspace; the member takes the profile's
//     traveller id. More than one such profile: none linked, logged.
//
// Real: workspace.travellers + customerUsers routers, models,
// mongodb-memory-server. Stubbed: the travellers router's auth/workspace
// middleware (x-test-* headers), mail, S3.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.hoisted(() => {
  for (const [k, v] of Object.entries({
    MONGO_URI: "mongodb://127.0.0.1:1/unused",
    JWT_SECRET: "traveller-signin-secret",
    JWT_REFRESH_SECRET: "traveller-signin-refresh",
    FRONTEND_ORIGIN: "http://localhost:5173",
    AWS_REGION: "ap-south-1",
    S3_BUCKET: "test-bucket",
    GEMINI_API_KEY: "test",
    OPENAI_API_KEY: "test",
  })) process.env[k] ||= v;
  process.env.NODE_ENV = "test";
});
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
const { sendMail } = await import("../utils/mailer.js");
const { default: logger } = await import("../utils/logger.js");
const { linkLoginToUnlinkedProfile } = await import("../services/travellerProfileLink.js");

const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.db!.collection(n);
const HOUSE_WS = oid();
const CUST = oid();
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
const ok = (r: request.Response) => {
  if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r;
};
const mailsTo = (to: string) => (sendMail as any).mock.calls.filter((c: any[]) => c[0]?.to === to).length;
const member = async (email: string) => (await col("customermembers").findOne({ customerId: String(CUST), email })) as any;
const profile = async (email: string) => (await col("travellerprofiles").findOne({ workspaceId: WS, email })) as any;
const user = async (email: string) => (await col("users").findOne({ email })) as any;

let lead: any;
async function makeLeader() {
  ok(await request(app).post(`/api/customer/users?customerId=${CUST}`).set("Authorization", `Bearer ${superAdmin()}`).send({ email: "lead@sn.qc", role: "APPROVER" }));
  await col("customermembers").updateOne({ email: "lead@sn.qc" }, { $set: { role: "WORKSPACE_LEADER" } });
  const u = await user("lead@sn.qc");
  const id = String(u._id);
  lead = { _id: id, id, sub: id, email: "lead@sn.qc", roles: ["CUSTOMER"], workspaceId: String(WS) };
}
const asLead = (method: "post" | "get", path: string) => request(app)[method](`/api/travellers${path}`).set("x-test-user", JSON.stringify(lead));
const addTraveller = (email: string, extra: Record<string, any> = {}) =>
  asLead("post", "/").send({ firstName: "Tra", lastName: email.split("@")[0], email, ...extra });

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("traveller-signin-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await mongoose.connection.syncIndexes();
  (sendMail as any).mockClear();
  await col("customers").insertOne({ _id: CUST, legalName: "StatusNeo Technology Consulting Pvt Ltd" } as any);
  await col("customerworkspaces").insertOne({
    _id: WS, customerId: String(CUST), companyName: "StatusNeo", status: "ACTIVE", config: { travelFlow: "APPROVAL_DIRECT", features: {} },
  } as any);
  await makeLeader();
});

describe("add one traveller", () => {
  it("box off (default): a profile only — no login, no member row, no email", async () => {
    const r = ok(await addTraveller("guest@sn.qc"));
    expect(r.body.signInAccess).toBe(false);
    expect(r.body.loginNote).toBeUndefined();
    expect(await user("guest@sn.qc")).toBeNull();
    expect(await member("guest@sn.qc")).toBeNull();
    expect((await profile("guest@sn.qc")).claimedBy).toBeFalsy();
    expect(mailsTo("guest@sn.qc")).toBe(0);
    // A non-boolean is not a yes.
    ok(await addTraveller("guest2@sn.qc", { giveSignInAccess: "true" }));
    expect(await user("guest2@sn.qc")).toBeNull();
  });

  it("box on: login, REQUESTER member, linked profile, one invite email", async () => {
    const r = ok(await addTraveller("emp@sn.qc", { giveSignInAccess: true }));
    const u = await user("emp@sn.qc");
    expect(u).toBeTruthy();
    expect(String((await profile("emp@sn.qc")).claimedBy)).toBe(String(u._id));
    expect((await member("emp@sn.qc")).role).toBe("REQUESTER");
    expect((await member("emp@sn.qc")).travelerId).toBe(r.body.traveller.travelerId);
    expect(mailsTo("emp@sn.qc")).toBe(1);
  });

  it("box off but the workspace already has a login for the email: linked, nothing sent", async () => {
    ok(await request(app).post(`/api/customer/users?customerId=${CUST}`).set("Authorization", `Bearer ${superAdmin()}`).send({ email: "has.login@sn.qc", role: "APPROVER", sendInvite: false }));
    (sendMail as any).mockClear();
    ok(await addTraveller("has.login@sn.qc"));
    expect(String((await profile("has.login@sn.qc")).claimedBy)).toBe(String((await user("has.login@sn.qc"))._id));
    expect(mailsTo("has.login@sn.qc")).toBe(0);
  });

  it("CSTEP: unchanged — login and invite with no box", async () => {
    await col("customerworkspaces").updateOne({ _id: WS }, { $set: { "config.features.cstepEnabled": true } });
    ok(await addTraveller("cs@sn.qc", { employeeId: "E100" }));
    expect(await user("cs@sn.qc")).toBeTruthy();
    expect((await profile("cs@sn.qc")).claimedBy).toBeTruthy();
    expect(mailsTo("cs@sn.qc")).toBe(1);
  });
});

describe("bulk import", () => {
  const csv = Buffer.from("First Name,Last Name,Email\nBulk,One,b1@sn.qc\nBulk,Two,b2@sn.qc\n");
  const commit = (give?: string, file = csv) => {
    const r = asLead("post", "/bulk/commit");
    if (give !== undefined) r.field("giveSignInAccess", give);
    return r.attach("file", file, { filename: "t.csv", contentType: "text/csv" });
  };

  it("box off (absent or false): profiles only, no logins, no email", async () => {
    for (const give of [undefined, "false"]) {
      await col("travellerprofiles").deleteMany({});
      const r = ok(await commit(give));
      expect(r.body.created).toBe(2);
      expect(r.body.loginsCreated).toBe(0);
    }
    expect(await col("users").countDocuments({ email: { $in: ["b1@sn.qc", "b2@sn.qc"] } })).toBe(0);
    expect(mailsTo("b1@sn.qc") + mailsTo("b2@sn.qc")).toBe(0);
  });

  it("box on: a login, linked profile and invite for each row", async () => {
    const r = ok(await commit("true"));
    expect(r.body.loginsCreated).toBe(2);
    for (const e of ["b1@sn.qc", "b2@sn.qc"]) {
      expect(String((await profile(e)).claimedBy)).toBe(String((await user(e))._id));
      expect(mailsTo(e)).toBe(1);
    }
  });

  it("CSTEP: unchanged — logins and invites with the box off", async () => {
    await col("customerworkspaces").updateOne({ _id: WS }, { $set: { "config.features.cstepEnabled": true } });
    const cs = Buffer.from("Employee ID,First Name,Last Name,Email\nE1,Cs,One,c1@sn.qc\n");
    const r = ok(await commit("false", cs));
    expect(r.body.loginsCreated).toBe(1);
    expect(mailsTo("c1@sn.qc")).toBe(1);
  });
});

describe("a login created later is linked to the traveller's profile", () => {
  async function travellerWithoutLogin(email: string, extra: Record<string, any> = {}) {
    const r = ok(await addTraveller(email, extra));
    expect(await user(email)).toBeNull();
    return r.body.traveller;
  }

  it("User Creation (single): claimedBy, linkedMemberId, and the member takes the profile's id; the reporting manager stays", async () => {
    const mgr = await user("lead@sn.qc");
    const t = await travellerWithoutLogin("later@sn.qc", { reportingManagerId: String(mgr._id) });
    ok(await request(app).post(`/api/customer/users?customerId=${CUST}`).set("Authorization", `Bearer ${superAdmin()}`).send({ email: "later@sn.qc", role: "APPROVER" }));
    const p = await profile("later@sn.qc");
    const m = await member("later@sn.qc");
    expect(String(p.claimedBy)).toBe(String((await user("later@sn.qc"))._id));
    expect(String(p.linkedMemberId)).toBe(String(m._id));
    expect(m.travelerId).toBe(t.travelerId);
    expect(p.travelerId).toBe(t.travelerId);
    expect(String(p.reportingManagerId)).toBe(String(mgr._id));
  });

  it("User Creation (bulk)", async () => {
    const t = await travellerWithoutLogin("bulklater@sn.qc");
    const csv = Buffer.from("email,name,role\nbulklater@sn.qc,Bulk Later,APPROVER\n");
    ok(await request(app).post(`/api/customer/users/bulk?customerId=${CUST}`).set("Authorization", `Bearer ${superAdmin()}`)
      .attach("file", csv, { filename: "u.csv", contentType: "text/csv" }));
    const p = await profile("bulklater@sn.qc");
    expect(String(p.claimedBy)).toBe(String((await user("bulklater@sn.qc"))._id));
    expect((await member("bulklater@sn.qc")).travelerId).toBe(t.travelerId);
  });

  it("Permissions-page invite", async () => {
    const t = await travellerWithoutLogin("perm@sn.qc");
    ok(await request(app).post("/api/customer/users/workspace/invite").set("Authorization", `Bearer ${superAdmin()}`)
      .send({ email: "perm@sn.qc", role: "REQUESTER", customerId: String(CUST) }));
    const p = await profile("perm@sn.qc");
    expect(String(p.claimedBy)).toBe(String((await user("perm@sn.qc"))._id));
    expect(String(p.linkedMemberId)).toBe(String((await member("perm@sn.qc"))._id));
    expect((await member("perm@sn.qc")).travelerId).toBe(t.travelerId);
  });

  it("two unlinked profiles with the email: neither is linked, and it is logged", async () => {
    await travellerWithoutLogin("twice@sn.qc");
    await travellerWithoutLogin("twice@sn.qc");
    const warn = vi.spyOn(logger, "warn");
    ok(await request(app).post(`/api/customer/users?customerId=${CUST}`).set("Authorization", `Bearer ${superAdmin()}`).send({ email: "twice@sn.qc", role: "APPROVER" }));
    const rows: any[] = await col("travellerprofiles").find({ workspaceId: WS, email: "twice@sn.qc" }).toArray();
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => !r.claimedBy)).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("several unlinked profiles"))).toBe(true);
    warn.mockRestore();
  });

  it("a claimed profile, an inactive one, or one in another workspace is never taken", async () => {
    const other = oid();
    const someone = oid();
    await col("travellerprofiles").insertMany([
      { workspaceId: WS, email: "x@sn.qc", firstName: "C", lastName: "Laimed", travelerId: "ST-500", isActive: true, claimedBy: someone },
      { workspaceId: WS, email: "x@sn.qc", firstName: "In", lastName: "Active", travelerId: "ST-501", isActive: false },
      { workspaceId: other, email: "x@sn.qc", firstName: "Other", lastName: "Ws", travelerId: "OT-001", isActive: true },
    ] as any);
    const u = oid();
    expect(await linkLoginToUnlinkedProfile({ workspaceId: WS, customerId: String(CUST), email: "x@sn.qc", userId: u, where: "test" }))
      .toEqual({ linked: false, reason: "NO_PROFILE" });
  });

  it("a login that already claims a profile here is left alone", async () => {
    const u = oid();
    await col("travellerprofiles").insertMany([
      { workspaceId: WS, email: "mine@sn.qc", firstName: "My", lastName: "Own", travelerId: "ST-600", isActive: true, claimedBy: u },
      { workspaceId: WS, email: "mine@sn.qc", firstName: "Un", lastName: "Linked", travelerId: "ST-601", isActive: true },
    ] as any);
    expect(await linkLoginToUnlinkedProfile({ workspaceId: WS, customerId: String(CUST), email: "mine@sn.qc", userId: u, where: "test" }))
      .toEqual({ linked: false, reason: "ALREADY_CLAIMED" });
  });

  it("CSTEP: no later linking (it keeps today's behaviour)", async () => {
    await col("customerworkspaces").updateOne({ _id: WS }, { $set: { "config.features.cstepEnabled": true } });
    await col("travellerprofiles").insertOne({ workspaceId: WS, email: "cs.later@sn.qc", firstName: "Cs", lastName: "Later", travelerId: "E9", isActive: true } as any);
    expect(await linkLoginToUnlinkedProfile({ workspaceId: WS, customerId: String(CUST), email: "cs.later@sn.qc", userId: oid(), where: "test" }))
      .toEqual({ linked: false, reason: "CSTEP" });
    expect((await profile("cs.later@sn.qc")).claimedBy).toBeFalsy();
  });
});
