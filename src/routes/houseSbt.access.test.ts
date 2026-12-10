// apps/backend/src/routes/houseSbt.access.test.ts
//
// Travelbox for HOUSE staff (services/houseSbt.ts).
//
// Rule A: SBT for a HOUSE member is COMPUTED (stored + resolved workspace,
//   never the email domain) in /auth/me and the /sbt/* guards — not stored,
//   not from a level template. New staff have it with no admin action; a
//   level change, Apply Template or revoke → re-grant cannot remove it. A
//   customer account — even an @plumtrips.com one whose stale workspaceId
//   still says HOUSE — never qualifies.
// Rule B: every HOUSE member is in TEST mode for their own HOUSE bookings…
// Rule C: …unless they hold the Access Console permission "sbtRealBookings":
//   HOUSE rows only, NONE in every template, ON only by a platform SuperAdmin,
//   every change audit-logged (who, when).
//
// Real login → real tokens → real requireAuth / requireWorkspace / permission
// routes / SBT guards (sbt.config, sbt.wallet), in-memory Mongo.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.hoisted(() => {
  process.env.NODE_ENV = "test";
  for (const [k, v] of Object.entries({
    MONGO_URI: "mongodb://127.0.0.1:1/unused",
    JWT_SECRET: "jwt-secret-for-tests",
    JWT_REFRESH_SECRET: "refresh-secret-for-tests",
    FRONTEND_ORIGIN: "http://localhost:5173",
    AWS_REGION: "ap-south-1",
    S3_BUCKET: "test-bucket",
    GEMINI_API_KEY: "test",
    OPENAI_API_KEY: "test-key",
  })) process.env[k] ||= v;
  delete process.env.MEMBERSHIP_SESSION_DISABLED;
  delete process.env.MULTI_WORKSPACE_LOGIN;
});

const sendMail = vi.hoisted(() => vi.fn(async () => ({ messageId: "test" })));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail }));

const { default: authRouter } = await import("./auth.js");
const { default: permissionsRouter } = await import("./permissions.js");
const { default: sbtConfigRouter } = await import("./sbt.config.js");
const { default: sbtWalletRouter } = await import("./sbt.wallet.js");
const { clearMembershipCache } = await import("../middleware/requireWorkspace.js");
const houseSbt = await import("../services/houseSbt.js");

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/api/auth", authRouter);
app.use("/api/permissions", permissionsRouter);
app.use("/api/sbt/config", sbtConfigRouter);
app.use("/api/sbt/wallet", sbtWalletRouter);
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message || err) }));

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const PW = "Test-pass-123";
const HASH = bcrypt.hashSync(PW, 4);
const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const CUST_WS = oid();
const CUST_ID = oid();

const U = {
  sa: oid(),       // platform SuperAdmin (L8)
  hadmin: oid(),   // HOUSE ADMIN (L6) — a console writer who is not a SuperAdmin
  fresh: oid(),    // brand-new HOUSE staff: L1 row as onboarding creates it, sbtEnabled false
  legacy: oid(),   // @plumtrips.com staff login with NO workspaceId (domain only)
};
const EMAIL: Record<keyof typeof U, string> = {
  sa: "root@plumtrips.com", hadmin: "house.admin@plumtrips.com",
  fresh: "new.joiner@plumtrips.com", legacy: "old.login@plumtrips.com",
};
const ROLE: Record<keyof typeof U, string> = { sa: "SUPERADMIN", hadmin: "ADMIN", fresh: "EMPLOYEE", legacy: "EMPLOYEE" };
const LEVEL: Record<keyof typeof U, string> = { sa: "L8", hadmin: "L6", fresh: "L1", legacy: "L1" };

async function seed() {
  await mongoose.connection.db!.dropDatabase();
  clearMembershipCache();
  const at = new Date();
  await col("customerworkspaces").insertMany([
    { _id: HOUSE, customerId: String(HOUSE), companyName: "Plumtrips", status: "ACTIVE", tenantType: "HOUSE" },
    { _id: CUST_WS, customerId: CUST_ID, companyName: "Acme", status: "ACTIVE", tenantType: "CORPORATE" },
  ] as any[]);
  await col("users").insertMany(
    (Object.keys(U) as (keyof typeof U)[]).map((k) => ({
      _id: U[k], email: EMAIL[k], name: k, passwordHash: HASH, status: "ACTIVE",
      roles: [ROLE[k]], hrmsAccessRole: ROLE[k], hrmsAccessLevel: ROLE[k],
      ...(k === "legacy" ? {} : { workspaceId: HOUSE }),
      sbtEnabled: false, canRaiseRequest: true, createdAt: at, updatedAt: at,
    })) as any[],
  );
  await col("userpermissions").insertMany(
    (Object.keys(U) as (keyof typeof U)[]).map((k) => ({
      userId: String(U[k]), email: EMAIL[k], workspaceId: String(HOUSE), universe: "STAFF",
      level: { code: LEVEL[k], name: LEVEL[k], designation: "" },
      modules: { sbt: { access: "NONE", scope: "NONE" } },
      tier: LEVEL[k] === "L8" ? 3 : LEVEL[k] === "L6" ? 2 : 0,
      roleType: LEVEL[k] === "L8" ? "SUPERADMIN" : "EMPLOYEE",
      status: "active", source: "onboarding", grantedBy: "seed", grantedAt: at,
    })) as any[],
  );
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("house-sbt-access-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(seed);

async function login(k: keyof typeof U) {
  const res = await request(app).post("/api/auth/login").send({ email: EMAIL[k], password: PW });
  expect(res.status, `${k} login: ${JSON.stringify(res.body)}`).toBe(200);
  return { access: res.body.accessToken as string, user: res.body.user };
}
const get = (path: string, token: string) => request(app).get(path).set("Authorization", `Bearer ${token}`);
const me = async (token: string) => {
  const r = await get("/api/auth/me", token);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body.user;
};
const sbtGuard = async (token: string) => (await get("/api/sbt/config/wallet", token)).status;
const walletGuard = async (token: string) => (await get("/api/sbt/wallet/summary", token)).status;
const send = (method: "post" | "patch", path: string, token: string, body: any) =>
  request(app)[method](path).set("Authorization", `Bearer ${token}`).send(body);
const permRow = async (id: any) => (await col("userpermissions").findOne({ userId: String(id) })) as any;
const audits = async (id: any) =>
  (await col("sbtrealbookingsaudits").find({ userId: String(id) }).sort({ createdAt: 1 }).toArray()) as any[];
const ON = { access: "FULL", scope: "OWN" };

/* ═════════════════════════ Rule A ═════════════════════════ */

describe("rule A — Travelbox for a HOUSE member is computed, not stored", () => {
  it("a new HOUSE user has Travelbox with no admin action: login, /auth/me and both /sbt guards", async () => {
    expect(((await col("users").findOne({ _id: U.fresh })) as any).sbtEnabled).toBe(false);
    const s = await login("fresh");
    expect(s.user.sbtEnabled).toBe(true);
    const u = await me(s.access);
    expect(u.sbtEnabled).toBe(true);
    expect(u.houseSbt).toBe(true);
    expect(u.sbtTestMode).toBe(true); // rule B: test by default
    expect(await sbtGuard(s.access)).toBe(200);
    expect(await walletGuard(s.access)).toBe(200);
    // computed, not written
    expect(((await col("users").findOne({ _id: U.fresh })) as any).sbtEnabled).toBe(false);
  });

  it("a level change, Apply Template and revoke → re-grant all leave it on", async () => {
    const sa = await login("sa");

    expect((await send("patch", "/api/permissions/update", sa.access, { userId: String(U.fresh), levelCode: "L3" })).status).toBe(200);
    let s = await login("fresh");
    expect((await me(s.access)).sbtEnabled).toBe(true);
    expect(await sbtGuard(s.access)).toBe(200);

    expect((await send("post", "/api/permissions/apply-template", sa.access, { userId: String(U.fresh), levelCode: "L1" })).status).toBe(200);
    s = await login("fresh");
    expect((await me(s.access)).sbtEnabled).toBe(true);
    expect(await sbtGuard(s.access)).toBe(200);

    // even an explicit SBT NONE on the row changes nothing for a HOUSE member
    expect((await send("patch", "/api/permissions/update", sa.access, { userId: String(U.fresh), modules: { sbt: { access: "NONE", scope: "NONE" } } })).status).toBe(200);
    s = await login("fresh");
    expect((await me(s.access)).sbtEnabled).toBe(true);
    expect(await sbtGuard(s.access)).toBe(200);

    expect((await send("post", "/api/permissions/revoke", sa.access, { userId: String(U.fresh) })).status).toBe(200);
    expect((await send("post", "/api/permissions/grant", sa.access, { email: EMAIL.fresh, universe: "STAFF", levelCode: "L2", workspaceId: String(HOUSE) })).status).toBe(200);
    s = await login("fresh");
    expect((await me(s.access)).sbtEnabled).toBe(true);
    expect(await sbtGuard(s.access)).toBe(200);
  });

  it("a customer account with an @plumtrips.com email never qualifies — even with a stale HOUSE workspaceId", () => {
    const demo1 = { _id: oid(), email: "demo1@plumtrips.com", roles: ["CUSTOMER"], customerId: CUST_ID, workspaceId: HOUSE };
    // whatever the session resolved to, a customer account is out
    expect(houseSbt.isHouseSbtMemberDoc(demo1, HOUSE)).toBe(false);
    expect(houseSbt.isHouseSbtMemberDoc(demo1, CUST_WS)).toBe(false);
    expect(houseSbt.isHouseSbtMemberDoc({ ...demo1, customerId: undefined, businessId: CUST_ID }, HOUSE)).toBe(false);
    expect(houseSbt.isHouseSbtMemberDoc({ ...demo1, customerId: undefined, roles: ["BUSINESS"] }, HOUSE)).toBe(false);
    // a demo-platform user is out too
    expect(houseSbt.isHouseSbtMemberDoc({ _id: oid(), workspaceId: HOUSE, roles: ["EMPLOYEE"], isDemoUser: true }, HOUSE)).toBe(false);
    // a HOUSE staff member carrying REQUESTER / APPROVER for approval flows stays in
    expect(houseSbt.isHouseSbtMemberDoc({ _id: oid(), workspaceId: HOUSE, roles: ["EMPLOYEE", "REQUESTER", "APPROVER"] }, HOUSE)).toBe(true);
    // a HOUSE member in a second company's session is out (that company's flags apply)
    expect(houseSbt.isHouseSbtMemberDoc({ _id: oid(), workspaceId: HOUSE, roles: ["EMPLOYEE"] }, CUST_WS)).toBe(false);
  });

  it("the /sbt guard refuses a customer @plumtrips.com account even if its session claims HOUSE", async () => {
    const id = oid();
    await col("users").insertOne({ _id: id, email: "demo1@plumtrips.com", roles: ["CUSTOMER"], customerId: CUST_ID, workspaceId: HOUSE, sbtEnabled: false } as any);
    const req: any = { user: { _id: String(id), roles: ["CUSTOMER"], customerMemberRole: "REQUESTER" }, workspaceObjectId: HOUSE };
    expect(await houseSbt.isHouseSbtMember(req)).toBe(false);
    const req2: any = { user: { _id: String(id), roles: ["EMPLOYEE"] }, workspaceObjectId: HOUSE }; // token says staff; the stored doc says customer
    expect(await houseSbt.isHouseSbtMember(req2)).toBe(false);
  });

  it("no email-domain fallback: an @plumtrips.com login with no stored HOUSE workspace gets no computed Travelbox", async () => {
    const s = await login("legacy");
    const u = await me(s.access);
    expect(u.sbtEnabled).toBe(false);
    expect(u.houseSbt).toBeUndefined();
    expect(await sbtGuard(s.access)).toBe(403);
  });
});

/* ═════════════════════════ Rules B + C ═════════════════════════ */

describe("rules B + C — test by default; real bookings = a HOUSE permission", () => {
  it("every template carries sbtRealBookings NONE", async () => {
    const { LEVEL_TEMPLATES } = await import("../config/levelTemplates.js");
    for (const [code, t] of Object.entries(LEVEL_TEMPLATES as Record<string, any>)) {
      expect((t.modules ?? t).sbtRealBookings, code).toEqual({ access: "NONE", scope: "NONE" });
    }
  });

  it("a SuperAdmin turns it on → real (no TEST banner), audit row names them; off again → test", async () => {
    const sa = await login("sa");
    const r = await send("patch", "/api/permissions/update", sa.access, { userId: String(U.fresh), modules: { sbtRealBookings: ON } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(true);
    let s = await login("fresh");
    expect((await me(s.access)).sbtTestMode).toBe(false);
    expect((await me(s.access)).sbtEnabled).toBe(true);

    const off = await send("patch", "/api/permissions/update", sa.access, { userId: String(U.fresh), modules: { sbtRealBookings: { access: "NONE", scope: "NONE" } } });
    expect(off.status).toBe(200);
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(false);
    s = await login("fresh");
    expect((await me(s.access)).sbtTestMode).toBe(true);

    const a = await audits(U.fresh);
    expect(a.map((x) => [x.from, x.to, x.via, x.actorEmail])).toEqual([
      [false, true, "update", EMAIL.sa],
      [true, false, "update", EMAIL.sa],
    ]);
    expect(a[0].createdAt).toBeInstanceOf(Date);
  });

  it("a non-SuperAdmin console writer cannot turn it on, but can turn it off", async () => {
    const hadmin = await login("hadmin");
    const refused = await send("patch", "/api/permissions/update", hadmin.access, { userId: String(U.fresh), modules: { sbtRealBookings: ON } });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("REAL_BOOKINGS_SUPERADMIN_ONLY");
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(false);
    const g = await send("post", "/api/permissions/grant", hadmin.access, { email: EMAIL.fresh, universe: "STAFF", levelCode: "L2", modules: { sbtRealBookings: ON } });
    expect(g.status).toBe(403);

    const sa = await login("sa");
    await send("patch", "/api/permissions/update", sa.access, { userId: String(U.fresh), modules: { sbtRealBookings: ON } });
    const off = await send("patch", "/api/permissions/update", hadmin.access, { userId: String(U.fresh), modules: { sbtRealBookings: { access: "NONE", scope: "NONE" } } });
    expect(off.status).toBe(200);
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(false);
    expect((await audits(U.fresh)).at(-1)).toMatchObject({ from: true, to: false, via: "update", actorEmail: EMAIL.hadmin });
  });

  it("a level change keeps it; Apply Template and revoke turn it off (audited)", async () => {
    const sa = await login("sa");
    await send("patch", "/api/permissions/update", sa.access, { userId: String(U.fresh), modules: { sbtRealBookings: ON } });

    expect((await send("patch", "/api/permissions/update", sa.access, { userId: String(U.fresh), levelCode: "L3" })).status).toBe(200);
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(true);

    expect((await send("post", "/api/permissions/apply-template", sa.access, { userId: String(U.fresh), levelCode: "L3" })).status).toBe(200);
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(false);
    expect((await audits(U.fresh)).at(-1)).toMatchObject({ from: true, to: false, via: "apply-template" });

    await send("patch", "/api/permissions/update", sa.access, { userId: String(U.fresh), modules: { sbtRealBookings: ON } });
    expect((await send("post", "/api/permissions/revoke", sa.access, { userId: String(U.fresh) })).status).toBe(200);
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(false);
    expect((await audits(U.fresh)).at(-1)).toMatchObject({ from: true, to: false, via: "revoke" });
  });

  it("a SuperAdmin grant with it on is recorded; a re-grant without it turns it off", async () => {
    const sa = await login("sa");
    expect((await send("post", "/api/permissions/grant", sa.access, { email: EMAIL.fresh, universe: "STAFF", levelCode: "L2", workspaceId: String(HOUSE), modules: { sbtRealBookings: ON } })).status).toBe(200);
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(true);
    expect((await send("post", "/api/permissions/grant", sa.access, { email: EMAIL.fresh, universe: "STAFF", levelCode: "L2", workspaceId: String(HOUSE) })).status).toBe(200);
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(false);
    expect((await audits(U.fresh)).map((x) => [x.from, x.to, x.via])).toEqual([[false, true, "grant"], [true, false, "grant"]]);
  });

  it("HOUSE only: on a customer workspace's row it is forced off and never counts", async () => {
    const sa = await login("sa");
    const cust = oid();
    await col("users").insertOne({ _id: cust, email: "member@acme.test", roles: ["EMPLOYEE"], workspaceId: CUST_WS, passwordHash: HASH, status: "ACTIVE" } as any);
    const g = await send("post", "/api/permissions/grant", sa.access, { email: "member@acme.test", universe: "STAFF", levelCode: "L2", workspaceId: String(CUST_WS), modules: { sbtRealBookings: ON } });
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    expect((await permRow(cust)).modules.sbtRealBookings.access).toBe("NONE");
    // a hand-written row outside HOUSE still does not count
    await col("userpermissions").updateOne({ userId: String(cust) }, { $set: { "modules.sbtRealBookings": ON } });
    expect(await houseSbt.holdsRealBookings(cust)).toBe(false);
    // nor does a suspended HOUSE row
    await col("userpermissions").updateOne({ userId: String(U.fresh) }, { $set: { "modules.sbtRealBookings": ON, status: "suspended" } });
    expect(await houseSbt.holdsRealBookings(U.fresh)).toBe(false);
  });
});
