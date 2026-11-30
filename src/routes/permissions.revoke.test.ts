// apps/backend/src/routes/permissions.revoke.test.ts
//
// Privilege audit F5 (docs/audits/privilege-role-assignment-audit.md).
// Decision 2026-11-30: revoke = back to plain employee AND the current
// session ends immediately.
//
// Before: POST /permissions/revoke only deleted the UserPermission row. The
// User kept roles:['ADMIN'], and /auth/refresh (which never reads
// UserPermission) kept rotating the 7-day cookie, so a revoked admin stayed
// an admin for as long as their browser kept refreshing.
//
// Real login → real tokens → real requireAuth / requireWorkspace / refresh,
// so the session-end assertions exercise the actual mver mechanism.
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
const { requireAuth } = await import("../middleware/auth.js");
const { requireWorkspace, clearMembershipCache } = await import("../middleware/requireWorkspace.js");
const { requireRoles } = await import("../middleware/roles.js");
const { requirePermission, requireAnyPermission, hasModulePermission } = await import("../middleware/requirePermission.js");

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/api/auth", authRouter);
app.use("/api/permissions", permissionsRouter);
app.get("/api/admin-only", requireAuth, requireWorkspace, requireRoles("ADMIN"), (_req, res) => res.json({ ok: true }));
app.get("/api/reports", requireAuth, requireWorkspace, requirePermission("reports", "READ"), (_req, res) => res.json({ ok: true }));
app.get("/api/reports-any", requireAuth, requireWorkspace, requireAnyPermission(["reports", "analytics"], "READ"), (_req, res) => res.json({ ok: true }));
app.get("/api/reports-has", requireAuth, requireWorkspace, async (req, res) =>
  res.json({ ok: await hasModulePermission(req, "reports", "READ") }),
);
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message || err) }));

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const PW = "Test-pass-123";
const HASH = bcrypt.hashSync(PW, 4);
const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");

const U = {
  sa: oid(),         // SuperAdmin (L8)
  sa2: oid(),        // a second SuperAdmin — target of a non-SA revoke
  hadmin: oid(),     // HOUSE ADMIN (L6) — the non-SA caller
  victim: oid(),     // HOUSE ADMIN (L6) — gets revoked
  bystander: oid(),  // HOUSE ADMIN (L6) — logged in throughout, never revoked
  susp: oid(),       // L1 row + reports READ, suspended mid-session
  legacy: oid(),     // L1 row with NO status field + reports READ
  susa: oid(),       // roleType SUPERADMIN row (tenant-admin shim), suspended mid-session
};
const EMAIL: Record<keyof typeof U, string> = {
  sa: "root.one@plumtrips.com", sa2: "root.two@plumtrips.com", hadmin: "house.admin@plumtrips.com",
  victim: "leaving.admin@plumtrips.com", bystander: "staying.admin@plumtrips.com",
  susp: "suspended.person@plumtrips.com", legacy: "legacy.person@plumtrips.com", susa: "suspended.sa@plumtrips.com",
};
const ROLE: Record<keyof typeof U, string> = {
  sa: "SUPERADMIN", sa2: "SUPERADMIN", hadmin: "ADMIN", victim: "ADMIN", bystander: "ADMIN",
  susp: "EMPLOYEE", legacy: "EMPLOYEE", susa: "EMPLOYEE",
};
const LEVEL: Record<keyof typeof U, string> = {
  sa: "L8", sa2: "L8", hadmin: "L6", victim: "L6", bystander: "L6", susp: "L1", legacy: "L1", susa: "L1",
};

async function seed() {
  await mongoose.connection.db!.dropDatabase();
  clearMembershipCache();
  const at = new Date();
  await col("customerworkspaces").insertOne({ _id: HOUSE, customerId: String(HOUSE), companyName: "Plumtrips", status: "ACTIVE", tenantType: "HOUSE" } as any);
  await col("users").insertMany(
    (Object.keys(U) as (keyof typeof U)[]).map((k) => ({
      _id: U[k], email: EMAIL[k], name: k, passwordHash: HASH, status: "ACTIVE",
      roles: [ROLE[k]], hrmsAccessRole: ROLE[k], hrmsAccessLevel: ROLE[k],
      workspaceId: HOUSE, sbtEnabled: k === "victim", canRaiseRequest: k !== "victim",
      createdAt: at, updatedAt: at,
    })) as any[],
  );
  await col("userpermissions").insertMany(
    (Object.keys(U) as (keyof typeof U)[]).map((k) => {
      const row: any = {
        userId: String(U[k]), email: EMAIL[k], workspaceId: String(HOUSE), universe: "STAFF",
        level: { code: LEVEL[k], name: LEVEL[k], designation: "" },
        modules: { reports: { access: "READ", scope: "ALL" }, sbt: { access: k === "victim" ? "FULL" : "NONE", scope: "OWN" } },
        tier: LEVEL[k] === "L8" ? 3 : LEVEL[k] === "L6" ? 2 : 1,
        roleType: k === "susa" || LEVEL[k] === "L8" ? "SUPERADMIN" : "EMPLOYEE",
        source: "manual", grantedBy: "seed", grantedAt: at, createdAt: at, updatedAt: at,
      };
      // susp / susa sign in while active and are suspended mid-session below
      // (login already refuses a suspended row; the hole was the open session).
      if (k !== "legacy") row.status = "active";
      return row;
    }) as any[],
  );
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("permissions-revoke-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(seed);

const refreshCookie = (res: any) =>
  ((res.headers["set-cookie"] as string[] | undefined) ?? []).find((c) => /^refreshToken=[^;]/.test(c))?.split(";")[0].slice("refreshToken=".length);

async function login(k: keyof typeof U) {
  const res = await request(app).post("/api/auth/login").send({ email: EMAIL[k], password: PW });
  expect(res.status, `${k} login: ${JSON.stringify(res.body)}`).toBe(200);
  const refresh = refreshCookie(res)!;
  expect(refresh, `${k} refresh cookie`).toBeTruthy();
  return { access: res.body.accessToken as string, refresh };
}
const refreshWith = (token: string) => request(app).post("/api/auth/refresh").set("Cookie", [`refreshToken=${token}`]);
const get = (path: string, token: string) => request(app).get(path).set("Authorization", `Bearer ${token}`);
const revoke = (token: string, userId: any) =>
  request(app).post("/api/permissions/revoke").set("Authorization", `Bearer ${token}`).send({ userId: String(userId) });
const userDoc = async (id: any) => (await col("users").findOne({ _id: id })) as any;

describe("revoke = back to plain employee, and the session ends now", () => {
  it("revoking an L6 ADMIN: roles EMPLOYEE, SBT flags reset, admin route 403, old refresh → 401", async () => {
    const victim = await login("victim");
    const sa = await login("sa");

    // Before: the victim is an admin with a working session.
    expect((await get("/api/admin-only", victim.access)).status).toBe(200);

    const res = await revoke(sa.access, U.victim);
    expect(res.status, JSON.stringify(res.body)).toBe(200);

    const after = await userDoc(U.victim);
    expect(after.roles).toEqual(["EMPLOYEE"]);
    expect(after.hrmsAccessRole).toBe("EMPLOYEE");
    expect(after.hrmsAccessLevel).toBe("EMPLOYEE");
    expect(after.sbtEnabled).toBe(false);
    expect(after.canRaiseRequest).toBe(true);
    expect(await col("userpermissions").countDocuments({ userId: String(U.victim) })).toBe(0);

    // The open session is over: the access token they hold is refused…
    const stale = await get("/api/admin-only", victim.access);
    expect(stale.status).toBe(401);
    expect(stale.body?.code).toBe("MEMBERSHIP_REVOKED");
    // …and so is the refresh cookie.
    const r = await refreshWith(victim.refresh);
    expect(r.status).toBe(401);
    expect(r.body?.code).toBe("MEMBERSHIP_REVOKED");
  });

  it("the admin-only route is 403 for the revoked person's new identity (roles now EMPLOYEE)", async () => {
    const sa = await login("sa");
    expect((await revoke(sa.access, U.victim)).status).toBe(200);
    // Restore a row so they can sign in again (see the lockout test below),
    // then check the fresh session carries EMPLOYEE only.
    await col("userpermissions").insertOne({
      userId: String(U.victim), email: EMAIL.victim, workspaceId: String(HOUSE), universe: "STAFF",
      level: { code: "L1", name: "Employee", designation: "" }, modules: {}, tier: 1, roleType: "EMPLOYEE",
      status: "active", source: "manual", grantedBy: "test", grantedAt: new Date(),
    } as any);
    const again = await login("victim");
    expect((await get("/api/admin-only", again.access)).status).toBe(403);
  });

  it("after revoke the person cannot sign in at all — the row is gone, so login says not activated", async () => {
    const sa = await login("sa");
    expect((await revoke(sa.access, U.victim)).status).toBe(200);
    const res = await request(app).post("/api/auth/login").send({ email: EMAIL.victim, password: PW });
    expect(res.status).toBe(403);
    expect(String(res.body?.error)).toMatch(/not been activated/i);
  });

  it("revoking someone does NOT affect anyone else's session", async () => {
    const bystander = await login("bystander");
    const hadmin = await login("hadmin");
    expect((await revoke(hadmin.access, U.victim)).status).toBe(200);

    expect((await get("/api/admin-only", bystander.access)).status).toBe(200);
    expect((await refreshWith(bystander.refresh)).status).toBe(200);
    expect((await get("/api/admin-only", hadmin.access)).status).toBe(200);
    expect((await refreshWith(hadmin.refresh)).status).toBe(200);
    expect((await userDoc(U.bystander)).roles).toEqual(["ADMIN"]);
  });
});

describe("who may revoke", () => {
  it("a non-SuperAdmin revoking an L8 SuperAdmin → 403, row + roles + session intact", async () => {
    const sa2 = await login("sa2");
    const hadmin = await login("hadmin");
    const res = await revoke(hadmin.access, U.sa2);
    expect(res.status).toBe(403);
    expect(String(res.body?.message)).toMatch(/only a platform superadmin/i);
    expect(await col("userpermissions").countDocuments({ userId: String(U.sa2) })).toBe(1);
    expect((await userDoc(U.sa2)).roles).toEqual(["SUPERADMIN"]);
    expect((await refreshWith(sa2.refresh)).status).toBe(200);
  });

  it("a SuperAdmin can revoke another SuperAdmin", async () => {
    const sa = await login("sa");
    expect((await revoke(sa.access, U.sa2)).status).toBe(200);
    expect((await userDoc(U.sa2)).roles).toEqual(["EMPLOYEE"]);
  });

  for (const k of ["hadmin", "sa"] as const) {
    it(`self-revoke is refused (${k}) — nothing changes`, async () => {
      const me = await login(k);
      const res = await revoke(me.access, U[k]);
      expect(res.status).toBe(403);
      expect(String(res.body?.message)).toMatch(/your own access/i);
      expect(await col("userpermissions").countDocuments({ userId: String(U[k]) })).toBe(1);
      expect((await userDoc(U[k])).roles).toEqual([ROLE[k]]);
      expect((await refreshWith(me.refresh)).status).toBe(200);
    });
  }
});

const suspend = (k: keyof typeof U) =>
  col("userpermissions").updateOne({ userId: String(U[k]) }, { $set: { status: "suspended" } });

describe("only an active permission row grants anything", () => {
  it("status 'suspended' → requirePermission / requireAnyPermission 403, hasModulePermission false, my-access notGranted", async () => {
    const s = await login("susp");
    expect((await get("/api/reports", s.access)).status).toBe(200);
    await suspend("susp");
    expect((await get("/api/reports", s.access)).status).toBe(403);
    expect((await get("/api/reports-any", s.access)).status).toBe(403);
    expect((await get("/api/reports-has", s.access)).body.ok).toBe(false);
    const my = await get("/api/permissions/my-access", s.access);
    expect(my.status).toBe(200);
    expect(my.body.notGranted).toBe(true);
  });

  it("a suspended roleType SUPERADMIN row no longer synthesises SuperAdmin in my-access", async () => {
    const s = await login("susa");
    expect((await get("/api/permissions/my-access", s.access)).body.isSuperAdmin).toBe(true);
    await suspend("susa");
    const my = await get("/api/permissions/my-access", s.access);
    expect(my.body.notGranted).toBe(true);
    expect(my.body.isSuperAdmin).not.toBe(true);
  });

  it("a row with NO status (legacy) is still admitted everywhere", async () => {
    const l = await login("legacy");
    expect((await get("/api/reports", l.access)).status).toBe(200);
    expect((await get("/api/reports-any", l.access)).status).toBe(200);
    expect((await get("/api/reports-has", l.access)).body.ok).toBe(true);
    const my = await get("/api/permissions/my-access", l.access);
    expect(my.body.notGranted).toBeUndefined();
  });

  it("an active row is admitted (control)", async () => {
    const a = await login("bystander");
    expect((await get("/api/reports", a.access)).status).toBe(200);
  });
});
