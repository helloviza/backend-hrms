// "Make / Remove Workspace Leader" (PATCH /api/customer/users/:id/leader) over
// real HTTP on in-memory Mongo, with the real auth router so the next sign-in
// and token refresh are the real ones. Only the mailer is replaced.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";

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

const sendMail = vi.fn(async () => ({ messageId: "test" }));
vi.mock("../utils/mailer.js", async (importOriginal) => ({ ...(await importOriginal<any>()), sendMail }));

const { default: authRouter } = await import("./auth.js");
const { default: customerUsersRouter } = await import("./customerUsers.js");
const { requireAuth } = await import("../middleware/auth.js");
const { requireWorkspace, clearMembershipCache } = await import("../middleware/requireWorkspace.js");
const { syncMembershipFromUser } = await import("../services/workspaceMembership.service.js");
const { default: WorkspaceMembership } = await import("../models/WorkspaceMembership.js");

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/api/auth", authRouter);
app.use("/api/customer/users", customerUsersRouter);
app.get("/api/probe", requireAuth, requireWorkspace, (_req, res) => res.json({ ok: true }));

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const PW = "Test-pass-123";
const HASH = bcrypt.hashSync(PW, 4);
const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const A = oid(), A_WS = oid(), B = oid(), B_WS = oid();

const PEOPLE = {
  lead: "lead@a.test", appr: "appr@a.test", req: "req@a.test", off: "off@a.test", lead2: "lead2@a.test",
  bLead: "lead@b.test", bAppr: "appr@b.test",
} as const;
type P = keyof typeof PEOPLE;
const U = Object.fromEntries(Object.keys(PEOPLE).map((k) => [k, oid()])) as Record<P, mongoose.Types.ObjectId>;
const M = Object.fromEntries(Object.keys(PEOPLE).map((k) => [k, oid()])) as Record<P, mongoose.Types.ObjectId>;
/** b's approver, who also joined company A as a second company. */
const GUEST_ROW = oid(), STAFF_ROW = oid();
const HR = oid(), OPS = oid();

const roleOf = (k: P) => (k.toLowerCase().includes("lead") ? "WORKSPACE_LEADER" : k === "req" ? "REQUESTER" : "APPROVER");

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("ws-leader-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  sendMail.mockClear();
  clearMembershipCache();
  process.env.MULTI_WORKSPACE_LOGIN = "true";
  await mongoose.connection.db!.dropDatabase();
  await WorkspaceMembership.init();
  await col("customerworkspaces").insertMany([
    { _id: HOUSE, customerId: String(HOUSE), companyName: "Plumtrips", status: "ACTIVE", tenantType: "HOUSE" },
    { _id: A_WS, customerId: String(A), companyName: "Acme", status: "ACTIVE", defaultApproverEmails: [PEOPLE.appr] },
    { _id: B_WS, customerId: String(B), companyName: "Beta", status: "ACTIVE" },
  ] as any[]);
  await col("customers").insertMany([{ _id: A, name: "Acme" }, { _id: B, name: "Beta" }] as any[]);
  const keys = Object.keys(PEOPLE) as P[];
  const cust = (k: P) => (k.startsWith("b") ? B : A);
  await col("users").insertMany([
    ...keys.map((k) => ({
      _id: U[k], email: PEOPLE[k], name: `Name ${k}`, firstName: "Name", lastName: k, status: "ACTIVE", passwordHash: HASH,
      roles: ["CUSTOMER", roleOf(k)], customerId: String(cust(k)), businessId: String(cust(k)),
      workspaceId: cust(k) === A ? A_WS : B_WS, accountType: "CUSTOMER",
    })),
    { _id: HR, email: "hr@plumtrips.com", roles: ["HR"], workspaceId: HOUSE, status: "ACTIVE", passwordHash: HASH },
    { _id: OPS, email: "ops@plumtrips.com", roles: ["EMPLOYEE"], workspaceId: HOUSE, status: "ACTIVE", passwordHash: HASH },
  ] as any[]);
  await col("customermembers").insertMany([
    ...keys.map((k) => ({ _id: M[k], customerId: String(cust(k)), email: PEOPLE[k], name: `Name ${k}`, role: roleOf(k), isActive: k !== "off", travelerId: `T-${k}` })),
    { _id: GUEST_ROW, customerId: String(A), email: PEOPLE.bAppr, name: "Guest", role: "APPROVER", isActive: true, travelerId: "T-g" },
    { _id: STAFF_ROW, customerId: String(A), email: "ops@plumtrips.com", name: "Ops", role: "APPROVER", isActive: true, travelerId: "T-s" },
  ] as any[]);
  for (const k of keys) await syncMembershipFromUser(U[k], { source: "test" });
  await WorkspaceMembership.create({
    userId: U.bAppr, workspaceId: A_WS, customerId: String(A), kind: "CUSTOMER", roles: ["APPROVER"], memberRole: "APPROVER",
    customerMemberId: GUEST_ROW, flags: {}, status: "ACTIVE", isDefault: false, tokenVersion: 0,
  } as any);
});

const sign = (c: any) => jwt.sign(c, process.env.JWT_SECRET!, { expiresIn: "1h" });
const hr = () => sign({ sub: String(HR), email: "hr@plumtrips.com", roles: ["HR"], workspaceId: String(HOUSE) });
const ops = () => sign({ sub: String(OPS), email: "ops@plumtrips.com", roles: ["EMPLOYEE"], workspaceId: String(HOUSE) });
const login = async (k: P) => {
  const res = await request(app).post("/api/auth/login").send({ email: PEOPLE[k], password: PW });
  expect(res.status).toBe(200);
  const cookie = (res.headers["set-cookie"] as any as string[]).find((c) => /^refreshToken=[^;]/.test(c))!.split(";")[0];
  return { access: res.body.accessToken as string, cookie, claims: jwt.decode(res.body.accessToken) as any };
};
const own = (k: P) =>
  sign({ sub: String(U[k]), email: PEOPLE[k], roles: ["CUSTOMER", roleOf(k)], customerId: String(k.startsWith("b") ? B : A), customerMemberRole: roleOf(k) });
const set = (t: string, row: unknown, leader: unknown, q = "") =>
  request(app).patch(`/api/customer/users/${row}/leader${q}`).set("Authorization", `Bearer ${t}`).send({ leader });
const asHr = (row: unknown, leader: boolean) => set(hr(), row, leader, `?customerId=${A}`);
const member = (id: unknown) => col("customermembers").findOne({ _id: id as any }) as Promise<any>;
const user = (k: P) => col("users").findOne({ _id: U[k] }) as Promise<any>;
const audits = () => col("workspaceleaderaudits").find({}).sort({ createdAt: 1 }).toArray() as Promise<any[]>;

describe("Make Workspace Leader", () => {
  it("staff: roster + login + membership change, audited; nothing else moves and no email goes out", async () => {
    const before = await user("appr");
    const res = await asHr(M.appr, true);
    expect(res.body).toMatchObject({ ok: true, changed: true, role: "WORKSPACE_LEADER" });
    expect((await member(M.appr)).role).toBe("WORKSPACE_LEADER");
    const after = await user("appr");
    expect(after.roles.sort()).toEqual(["APPROVER", "CUSTOMER", "WORKSPACE_LEADER"]);
    for (const k of ["passwordHash", "name", "firstName", "lastName", "email"]) expect(after[k]).toEqual(before[k]);
    expect(((await col("customerworkspaces").findOne({ _id: A_WS })) as any).defaultApproverEmails).toEqual([PEOPLE.appr]);
    expect((await col("workspacememberships").findOne({ userId: U.appr }) as any).memberRole).toBe("WORKSPACE_LEADER");
    expect(sendMail).not.toHaveBeenCalled();
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: "MADE", fromRole: "APPROVER", toRole: "WORKSPACE_LEADER", via: "staff", actorEmail: "hr@plumtrips.com", email: PEOPLE.appr, secondCompany: false });
  });

  it("the company's leader can; it survives the next sign-in; asking again writes nothing", async () => {
    expect((await set(own("lead"), M.req, true)).status).toBe(200);
    expect((await audits())[0]).toMatchObject({ via: "workspace_leader", fromRole: "REQUESTER", actorEmail: PEOPLE.lead });
    expect((await login("req")).claims.customerMemberRole).toBe("WORKSPACE_LEADER");
    expect((await member(M.req)).role).toBe("WORKSPACE_LEADER");
    expect((await set(own("lead"), M.req, true)).body.changed).toBe(false);
    expect(await audits()).toHaveLength(1);
  });

  it("refuses an approver, a requester, another company's leader and non-admin staff", async () => {
    for (const t of [own("appr"), own("req"), own("bLead")]) expect([403, 404]).toContain((await set(t, M.appr, true)).status);
    expect((await set(own("bLead"), M.appr, true, `?customerId=${A}`)).status).toBe(404);
    expect((await set(ops(), M.appr, true, `?customerId=${A}`)).status).toBe(403);
    expect((await member(M.appr)).role).toBe("APPROVER");
    expect(await audits()).toHaveLength(0);
  });

  it("refuses a deactivated member, a Plumtrips login, an unknown member and a bad body", async () => {
    expect((await asHr(M.off, true)).body.code).toBe("MEMBER_INACTIVE");
    expect((await asHr(STAFF_ROW, true)).status).toBe(403);
    expect((await asHr(oid(), true)).status).toBe(404);
    expect((await asHr("nope", true)).status).toBe(404);
    expect((await set(hr(), M.appr, "yes", `?customerId=${A}`)).status).toBe(400);
  });

  it("a person whose main company is elsewhere: only this company's membership changes", async () => {
    expect((await asHr(GUEST_ROW, true)).status).toBe(200);
    const m: any = await col("workspacememberships").findOne({ userId: U.bAppr, workspaceId: A_WS });
    expect(m).toMatchObject({ memberRole: "WORKSPACE_LEADER" });
    expect(m.roles).toContain("WORKSPACE_LEADER");
    expect((await user("bAppr")).roles).toEqual(["CUSTOMER", "APPROVER"]);
    expect((await member(M.bAppr)).role).toBe("APPROVER");
    expect((await audits())[0].secondCompany).toBe(true);

    expect((await asHr(GUEST_ROW, false)).body.role).toBe("APPROVER");
    const back: any = await col("workspacememberships").findOne({ userId: U.bAppr, workspaceId: A_WS });
    expect(back).toMatchObject({ memberRole: "APPROVER", tokenVersion: 1 });
    expect(back.roles).not.toContain("WORKSPACE_LEADER");
  });
});

describe("Remove Workspace Leader", () => {
  it("sticks: sign-in twice and a refresh later they are still an Approver", async () => {
    // As promote-customer leaves a first leader.
    await col("users").updateOne({ _id: U.lead2 }, { $set: { roles: ["WORKSPACE_LEADER"], role: "WORKSPACE_LEADER", hrmsAccessRole: "WORKSPACE_LEADER" } });
    expect((await login("lead2")).claims.customerMemberRole).toBe("WORKSPACE_LEADER");
    expect((await asHr(M.lead2, false)).body).toMatchObject({ changed: true, role: "APPROVER" });

    for (let i = 0; i < 2; i++) {
      const s = await login("lead2");
      expect(s.claims.customerMemberRole).toBe("APPROVER");
      expect(s.claims.roles).not.toContain("WORKSPACE_LEADER");
      const r = await request(app).post("/api/auth/refresh").set("Cookie", [s.cookie]);
      expect(r.status).toBe(200);
      expect((jwt.decode(r.body.accessToken) as any).roles).not.toContain("WORKSPACE_LEADER");
      expect((await member(M.lead2)).role).toBe("APPROVER");
    }
    const u = await user("lead2");
    expect(u.role).toBeUndefined();
    expect(u.hrmsAccessRole).toBe("EMPLOYEE");
    expect((await audits()).at(-1)).toMatchObject({ action: "REMOVED", fromRole: "WORKSPACE_LEADER", toRole: "APPROVER" });
  });

  it("ends their open session", async () => {
    const s = await login("lead2");
    const probe = () => request(app).get("/api/probe").set("Authorization", `Bearer ${s.access}`);
    expect((await probe()).status).toBe(200);
    await asHr(M.lead2, false);
    expect((await probe()).body.code).toBe("MEMBERSHIP_REVOKED");
    expect((await request(app).post("/api/auth/refresh").set("Cookie", [s.cookie])).status).toBe(401);
    // Their old token cannot make leaders either.
    expect((await set(s.access, M.appr, true)).status).toBe(403);
  });

  it("someone made leader from Requester goes back to Requester", async () => {
    await asHr(M.req, true);
    expect((await asHr(M.req, false)).body.role).toBe("REQUESTER");
    expect((await login("req")).claims.customerMemberRole).toBe("REQUESTER");
  });

  it("is staff only", async () => {
    for (const t of [own("lead"), own("appr"), own("bLead"), ops()]) {
      expect((await set(t, M.lead2, false, `?customerId=${A}`)).status).toBe(403);
    }
    expect((await member(M.lead2)).role).toBe("WORKSPACE_LEADER");
  });

  it("the last leader can't be removed; a deactivated leader or login doesn't count as another", async () => {
    expect((await asHr(M.lead2, false)).status).toBe(200);
    const last = await asHr(M.lead, false);
    expect([last.status, last.body.code]).toEqual([409, "LAST_LEADER"]);

    await asHr(M.lead2, true);
    await col("customermembers").updateOne({ _id: M.lead2 }, { $set: { isActive: false } });
    expect((await asHr(M.lead, false)).body.code).toBe("LAST_LEADER");
    await col("customermembers").updateOne({ _id: M.lead2 }, { $set: { isActive: true } });
    await col("users").updateOne({ _id: U.lead2 }, { $set: { status: "INACTIVE" } });
    expect((await asHr(M.lead, false)).body.code).toBe("LAST_LEADER");
    expect((await member(M.lead)).role).toBe("WORKSPACE_LEADER");
    expect((await user("lead")).roles).toContain("WORKSPACE_LEADER");
  });

  it("two leaders removed at the same moment: at least one stays", async () => {
    await Promise.all([asHr(M.lead, false), asHr(M.lead2, false)]);
    expect(await col("customermembers").countDocuments({ customerId: String(A), role: "WORKSPACE_LEADER" })).toBeGreaterThan(0);
  });
});

describe("the other forms can't half-remove a leader", () => {
  const post = (t: string, path: string, body: any) => request(app).post(`/api/customer/users${path}`).set("Authorization", `Bearer ${t}`).send(body);
  it("create and invite answer 409, bulk import skips the row; the leader stays", async () => {
    const body = { email: PEOPLE.lead2, name: "Name lead2", role: "APPROVER", sendInvite: false };
    expect((await post(own("lead"), "", body)).body.code).toBe("IS_WORKSPACE_LEADER");
    expect((await post(hr(), `?customerId=${A}`, body)).status).toBe(409);
    expect((await post(own("lead"), "/workspace/invite", { email: PEOPLE.lead2, role: "APPROVER", customerId: String(A) })).status).toBe(409);
    const bulk = await request(app).post(`/api/customer/users/bulk?customerId=${A}`).set("Authorization", `Bearer ${hr()}`)
      .attach("file", Buffer.from(`email,name,role\n${PEOPLE.lead2},X,APPROVER\n`), "u.csv");
    expect(bulk.body.results[0].ok).toBe(false);
    expect((await member(M.lead2)).role).toBe("WORKSPACE_LEADER");
  });
});

describe("GET /api/customer/users says which buttons to show", () => {
  const actor = async (t: string, q = "") => (await request(app).get(`/api/customer/users${q}`).set("Authorization", `Bearer ${t}`)).body.actor;
  it("staff admin both, leader only make, other staff neither", async () => {
    expect(await actor(hr(), `?customerId=${A}`)).toMatchObject({ canMakeLeader: true, canRemoveLeader: true });
    expect(await actor(own("lead"))).toMatchObject({ canMakeLeader: true, canRemoveLeader: false });
    expect(await actor(ops(), `?customerId=${A}`)).toMatchObject({ canMakeLeader: false, canRemoveLeader: false });
  });
});
