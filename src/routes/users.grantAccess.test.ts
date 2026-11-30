// apps/backend/src/routes/users.grantAccess.test.ts
//
// Privilege audit F3 (docs/audits/privilege-role-assignment-audit.md):
// POST /api/users/admin/grant-access Path A found ANY user in the caller's
// workspace — active admins included — gave it a new random password,
// overwrote its roles, and mailed the set-password link to an officialEmail
// taken from the request body. Tenant HR could take over their own
// TENANT_ADMIN in one call.
//
// Now: only someone GET /admin/onboarded-without-access would list (no
// working login yet) can be granted; never yourself; and the link goes to
// the stored official email — the body may supply one only when none exists.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:1/grant-access-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

const HOUSE_ID = "69679a7628330a58d29f2254";
const TENANT_ID = "66aa000000000000000000aa";

let caller: any = null;

vi.mock("../middleware/auth.js", () => {
  const inject = (req: any, _res: any, next: any) => {
    req.user = { ...caller };
    next();
  };
  return { requireAuth: inject, default: inject };
});
vi.mock("../middleware/requireWorkspace.js", async (importOriginal) => {
  const orig: any = await importOriginal();
  return {
    ...orig,
    requireWorkspace: (req: any, _res: any, next: any) => {
      req.workspaceObjectId = new mongoose.Types.ObjectId(caller.workspaceId);
      req.workspaceId = caller.workspaceId;
      next();
    },
  };
});
vi.mock("../utils/mailer.js", () => ({ sendMail: () => Promise.resolve() }));
const sendCredentialsEmail = vi.fn((_args: any) => Promise.resolve());
vi.mock("../utils/credentialsEmail.js", () => ({ sendCredentialsEmail: (a: any) => sendCredentialsEmail(a) }));

const { default: User } = await import("../models/User.js");
const { default: usersRouter } = await import("./users.js");

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

function app() {
  const a = express();
  a.use(express.json());
  a.use("/api/users", usersRouter);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: err?.message }));
  return a;
}

async function makeUser(email: string, roles: string[], ws: string, extra: Record<string, any> = {}) {
  return User.create({
    email,
    officialEmail: email,
    name: email.split("@")[0],
    passwordHash: "x".repeat(60),
    roles,
    hrmsAccessRole: roles[0],
    workspaceId: new mongoose.Types.ObjectId(ws),
    status: "ACTIVE",
    ...extra,
  } as any);
}

function signInAs(u: any) {
  caller = {
    _id: String(u._id),
    id: String(u._id),
    sub: String(u._id),
    email: u.email,
    roles: [...u.roles],
    workspaceId: String(u.workspaceId),
  };
}

const grant = (body: any) => request(app()).post("/api/users/admin/grant-access").send(body);

async function snapshot(id: any) {
  const u: any = await User.findById(id).lean();
  return {
    passwordHash: u?.passwordHash,
    roles: u?.roles,
    officialEmail: u?.officialEmail,
    tempPassword: u?.tempPassword,
    activatedByAdmin: u?.activatedByAdmin,
    resetTokenHash: u?.resetTokenHash,
  };
}

/** The email is fire-and-forget: wait for it to go, or long enough to know it didn't. */
async function mailsSent() {
  await new Promise((r) => setTimeout(r, 150));
  return sendCredentialsEmail.mock.calls.map((c) => c[0]?.to);
}

beforeEach(async () => {
  caller = null;
  sendCredentialsEmail.mockClear();
  await User.deleteMany({});
});

describe("grant-access refuses anyone who already has a working login", () => {
  const ACTIVE_SHAPES: [string, Record<string, any>][] = [
    ["set their own password (tempPassword false)", { tempPassword: false }],
    ["already activated by an admin", { tempPassword: false, activatedByAdmin: true }],
    ["activated by an admin, tempPassword left true", { tempPassword: true, activatedByAdmin: true }],
  ];

  for (const [label, extra] of ACTIVE_SHAPES) {
    it(`active user — ${label} → 409, password hash + roles unchanged, no email`, async () => {
      const hr = await makeUser("hr@plumtrips.com", ["HR"], HOUSE_ID);
      const active = await makeUser("active@plumtrips.com", ["EMPLOYEE", "MANAGER"], HOUSE_ID, extra);
      signInAs(hr);
      const before = await snapshot(active._id);

      const res = await grant({ userId: String(active._id), role: "ADMIN", officialEmail: "hr-inbox@plumtrips.com" });
      expect(res.status).toBe(409);
      expect(res.body?.code).toBe("ALREADY_HAS_ACCESS");
      expect(await snapshot(active._id)).toEqual(before);
      expect(await mailsSent()).toEqual([]);
    });
  }

  it("legacy login with no tempPassword field at all → 409 (treated as having a login)", async () => {
    const hr = await makeUser("hr-legacy@plumtrips.com", ["HR"], HOUSE_ID);
    const { insertedId } = await User.collection.insertOne({
      email: "legacy@plumtrips.com",
      officialEmail: "legacy@plumtrips.com",
      passwordHash: "y".repeat(60),
      roles: ["EMPLOYEE"],
      workspaceId: new mongoose.Types.ObjectId(HOUSE_ID),
      status: "ACTIVE",
    });
    signInAs(hr);
    const before = await snapshot(insertedId);
    const res = await grant({ userId: String(insertedId), role: "EMPLOYEE" });
    expect(res.status).toBe(409);
    expect(await snapshot(insertedId)).toEqual(before);
    expect(await mailsSent()).toEqual([]);
  });

  it("tenant HR trying it on their TENANT_ADMIN → 409, nothing changed (both TENANT_ADMIN shapes)", async () => {
    const hr = await makeUser("hr@cust.test", ["HR"], TENANT_ID);
    // SaaS signup (own password) and SuperAdmin-created (tempPassword true) admins.
    const signedUp = await makeUser("owner@cust.test", ["TENANT_ADMIN", "WORKSPACE_LEADER"], TENANT_ID, { tempPassword: false });
    const created = await makeUser("owner2@cust.test", ["TENANT_ADMIN", "WORKSPACE_LEADER"], TENANT_ID, { tempPassword: true });
    signInAs(hr);
    for (const admin of [signedUp, created]) {
      const before = await snapshot(admin._id);
      const res = await grant({ userId: String(admin._id), role: "EMPLOYEE", officialEmail: "hr-own@cust.test" });
      expect(res.status, admin.email).toBe(409);
      expect(await snapshot(admin._id)).toEqual(before);
    }
    expect(await mailsSent()).toEqual([]);
  });
});

describe("grant-access refuses the caller's own account", () => {
  for (const [label, roles, ws, extra] of [
    ["HOUSE HR", ["HR"], HOUSE_ID, { tempPassword: true }],
    ["HOUSE ADMIN", ["ADMIN"], HOUSE_ID, {}],
    ["tenant HR", ["HR"], TENANT_ID, { tempPassword: true }],
    ["Super Admin", ["SUPERADMIN"], HOUSE_ID, {}],
  ] as const) {
    it(`${label} on self → 403, nothing changed, no email`, async () => {
      const me = await makeUser(`me-${label.replace(/\s/g, "")}@plumtrips.com`, [...roles], ws, { ...extra });
      signInAs(me);
      const before = await snapshot(me._id);
      const res = await grant({ userId: String(me._id), role: "ADMIN" });
      expect(res.status).toBe(403);
      expect(res.body?.code).toBe("GRANT_ACCESS_SELF");
      expect(await snapshot(me._id)).toEqual(before);
      expect(await mailsSent()).toEqual([]);
    });
  }
});

describe("grant-access still works for someone onboarded without a login", () => {
  it("tempPassword user → 200; link goes to the STORED officialEmail, not the body's", async () => {
    const hr = await makeUser("hr2@plumtrips.com", ["HR"], HOUSE_ID);
    const pending = await makeUser("pending@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, {
      tempPassword: true,
      officialEmail: "pending.official@plumtrips.com",
    });
    signInAs(hr);
    const before = await snapshot(pending._id);

    const res = await grant({ userId: String(pending._id), role: "MANAGER", officialEmail: "attacker@evil.test" });
    expect(res.status).toBe(200);

    const after = await snapshot(pending._id);
    expect(after.officialEmail).toBe("pending.official@plumtrips.com");
    expect(after.roles).toEqual(["MANAGER"]);
    expect(after.tempPassword).toBe(false);
    expect(after.activatedByAdmin).toBe(true);
    expect(after.passwordHash).not.toBe(before.passwordHash);
    await vi.waitFor(() => expect(sendCredentialsEmail).toHaveBeenCalledTimes(1));
    expect(sendCredentialsEmail.mock.calls[0][0].to).toBe("pending.official@plumtrips.com");
    expect(await mailsSent()).not.toContain("attacker@evil.test");
  });

  it("user with no officialEmail → the body's email is stored and used", async () => {
    const hr = await makeUser("hr3@plumtrips.com", ["HR"], HOUSE_ID);
    const pending = await makeUser("noofficial@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { tempPassword: true, officialEmail: "" });
    signInAs(hr);

    const res = await grant({ userId: String(pending._id), role: "EMPLOYEE", officialEmail: " New.Official@Plumtrips.com " });
    expect(res.status).toBe(200);
    expect((await snapshot(pending._id)).officialEmail).toBe("new.official@plumtrips.com");
    await vi.waitFor(() => expect(sendCredentialsEmail).toHaveBeenCalledTimes(1));
    expect(sendCredentialsEmail.mock.calls[0][0].to).toBe("new.official@plumtrips.com");
  });

  it("no officialEmail and none in the body → falls back to the login email, as before", async () => {
    const hr = await makeUser("hr4@plumtrips.com", ["HR"], HOUSE_ID);
    const pending = await makeUser("loginonly@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { tempPassword: true, officialEmail: "" });
    signInAs(hr);
    const res = await grant({ userId: String(pending._id), role: "EMPLOYEE" });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(sendCredentialsEmail).toHaveBeenCalledTimes(1));
    expect(sendCredentialsEmail.mock.calls[0][0].to).toBe("loginonly@plumtrips.com");
  });

  it("a Super Admin granting EMPLOYEE (the WorkspaceManager call) to a pending user → 200", async () => {
    const sa = await makeUser("sa@plumtrips.com", ["SUPERADMIN"], HOUSE_ID);
    const pending = await makeUser("wm-pending@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { tempPassword: true });
    signInAs(sa);
    const res = await grant({ userId: String(pending._id), role: "EMPLOYEE" });
    expect(res.status).toBe(200);
    expect((await snapshot(pending._id)).roles).toEqual(["EMPLOYEE"]);
  });

  it("the role still goes through the F1 check: HR cannot grant SUPERADMIN to a pending user", async () => {
    const hr = await makeUser("hr5@plumtrips.com", ["HR"], HOUSE_ID);
    const pending = await makeUser("p5@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { tempPassword: true });
    signInAs(hr);
    const before = await snapshot(pending._id);
    const res = await grant({ userId: String(pending._id), role: "SUPERADMIN" });
    expect(res.status).toBe(403);
    expect(await snapshot(pending._id)).toEqual(before);
  });
});

describe("the modal's list and the grant agree", () => {
  it("GET /admin/onboarded-without-access lists exactly the people grant-access accepts", async () => {
    const hr = await makeUser("hr6@plumtrips.com", ["HR"], HOUSE_ID);
    const pending = await makeUser("listed@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { tempPassword: true });
    await makeUser("active1@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { tempPassword: false });
    await makeUser("active2@plumtrips.com", ["EMPLOYEE"], HOUSE_ID, { tempPassword: true, activatedByAdmin: true });
    await makeUser("tadmin@plumtrips.com", ["TENANT_ADMIN"], HOUSE_ID, { tempPassword: true });
    await makeUser("elsewhere@cust.test", ["EMPLOYEE"], TENANT_ID, { tempPassword: true });
    signInAs(hr);

    const list = await request(app()).get("/api/users/admin/onboarded-without-access");
    expect(list.status).toBe(200);
    const listed = (list.body as any[]).map((u) => u.email).sort();
    expect(listed).toEqual(["listed@plumtrips.com"]);

    const all = await User.find({ workspaceId: new mongoose.Types.ObjectId(HOUSE_ID), _id: { $ne: hr._id } }).lean();
    for (const u of all as any[]) {
      const res = await grant({ userId: String(u._id), role: "EMPLOYEE" });
      expect(res.status === 200, u.email).toBe(listed.includes(u.email));
    }
    expect(String(pending._id)).toBeTruthy();
  });
});
