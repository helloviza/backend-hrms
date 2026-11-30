// apps/backend/src/routes/superadminAssignment.routes.test.ts
//
// Privilege audit F1 (docs/audits/privilege-role-assignment-audit.md):
// HOUSE ADMIN / HR could mint SUPERADMIN — themselves included — through four
// doors. Decision 2026-11-30: ONLY a Super Admin can give the SUPERADMIN role.
//
// Each door is tried by HOUSE HR and HOUSE ADMIN, against another user and
// against THEMSELVES: 403 and nothing written. A Super Admin doing the same
// succeeds.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:1/superadmin-assignment-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

const HOUSE_ID = "69679a7628330a58d29f2254";

// The caller for the current test; requireAuth copies it onto req.user.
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
      req.workspaceObjectId = new mongoose.Types.ObjectId(HOUSE_ID);
      req.workspaceId = HOUSE_ID;
      next();
    },
  };
});
vi.mock("../utils/mailer.js", () => ({ sendMail: () => Promise.resolve() }));
vi.mock("../utils/credentialsEmail.js", () => ({ sendCredentialsEmail: vi.fn(() => Promise.resolve()) }));
vi.mock("../services/email.service.js", async (importOriginal) => {
  const orig: any = await importOriginal();
  return { ...orig, sendEmployeeInvite: vi.fn(() => Promise.resolve()) };
});

const { default: User } = await import("../models/User.js");
const { default: usersRouter } = await import("./users.js");
const { default: employeesRouter } = await import("./employees.js");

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
  a.use("/api/admin", usersRouter); // the /api/admin/create-staff mount
  a.use("/api/employees", employeesRouter);
  a.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: err?.message }));
  return a;
}

const HOUSE = new mongoose.Types.ObjectId(HOUSE_ID);

async function makeUser(email: string, roles: string[], extra: Record<string, any> = {}) {
  return User.create({
    email,
    officialEmail: email,
    name: email.split("@")[0],
    passwordHash: "x".repeat(60),
    roles,
    hrmsAccessRole: roles[0],
    workspaceId: HOUSE,
    status: "ACTIVE",
    ...extra,
  } as any);
}

/** Signs in as a stored user: the token carries its id, roles and workspace. */
function signInAs(u: any) {
  caller = {
    _id: String(u._id),
    id: String(u._id),
    sub: String(u._id),
    email: u.email,
    roles: [...u.roles],
    workspaceId: HOUSE_ID,
  };
}

async function snapshot(id: any) {
  const u: any = await User.findById(id).lean();
  return { roles: u?.roles, hrmsAccessRole: u?.hrmsAccessRole, hrmsAccessLevel: u?.hrmsAccessLevel, passwordHash: u?.passwordHash };
}

const SA_SPELLINGS = ["SUPERADMIN", "SUPER_ADMIN", "super admin", "SuperAdmin", "super-admin"];

beforeEach(async () => {
  caller = null;
  await User.deleteMany({});
});

for (const callerRole of ["HR", "ADMIN"] as const) {
  describe(`HOUSE ${callerRole} cannot give SUPERADMIN`, () => {
    let me: any;
    let other: any;
    beforeEach(async () => {
      me = await makeUser(`me-${callerRole.toLowerCase()}@plumtrips.com`, [callerRole]);
      other = await makeUser("other@plumtrips.com", ["EMPLOYEE"]);
      signInAs(me);
    });

    for (const target of ["self", "other"] as const) {
      const pick = () => (target === "self" ? me : other);

      it.each(SA_SPELLINGS)(`PUT /api/employees/:id (${target}) hrmsAccessRole %j → 403, unchanged`, async (sa) => {
        const t = pick();
        const before = await snapshot(t._id);
        const res = await request(app()).put(`/api/employees/${t._id}`).send({ hrmsAccessRole: sa });
        expect(res.status).toBe(403);
        expect(String(res.body?.error)).toMatch(/only a super admin/i);
        expect(await snapshot(t._id)).toEqual(before);
      });

      it(`PUT /api/employees/:id (${target}) hrmsAccessLevel SUPERADMIN → 403, unchanged`, async () => {
        const t = pick();
        const before = await snapshot(t._id);
        const res = await request(app()).put(`/api/employees/${t._id}`).send({ hrmsAccessLevel: "SUPER_ADMIN", designation: "x" });
        expect(res.status).toBe(403);
        expect(await snapshot(t._id)).toEqual(before);
      });

      it(`POST /api/employees (${target}) with SUPERADMIN in any role field → 403, unchanged`, async () => {
        const t = pick();
        const before = await snapshot(t._id);
        for (const body of [
          { roles: ["EMPLOYEE", "SUPERADMIN"] },
          { roles: "super admin" },
          { role: "SuperAdmin" },
          { hrmsAccessRole: "SUPER_ADMIN" },
          { hrmsAccessLevel: "super-admin" },
        ]) {
          const res = await request(app())
            .post("/api/employees")
            .send({ officialEmail: t.email, firstName: "X", ...body });
          expect(res.status, JSON.stringify(body)).toBe(403);
        }
        expect(await snapshot(t._id)).toEqual(before);
      });

      it.each(SA_SPELLINGS)(`POST /api/users/admin/grant-access (${target}) role %j → 403, unchanged`, async (sa) => {
        const t = pick();
        const before = await snapshot(t._id);
        const res = await request(app()).post("/api/users/admin/grant-access").send({ userId: String(t._id), role: sa });
        expect(res.status).toBe(403);
        expect(await snapshot(t._id)).toEqual(before);
      });

      it(`POST /api/users/admin/grant-access (${target}) role ["SUPERADMIN"] array → 403, unchanged`, async () => {
        const t = pick();
        const before = await snapshot(t._id);
        const res = await request(app()).post("/api/users/admin/grant-access").send({ userId: String(t._id), role: ["SUPERADMIN"] });
        expect(res.status).toBe(403);
        expect(await snapshot(t._id)).toEqual(before);
      });
    }

    for (const path of ["/api/users/create-staff", "/api/admin/create-staff"]) {
      it.each(SA_SPELLINGS)(`POST ${path} role %j → 403, nobody created`, async (sa) => {
        const res = await request(app())
          .post(path)
          .send({ name: "New SA", email: "new-sa@plumtrips.com", password: "secret-123", role: sa });
        expect(res.status).toBe(403);
        expect(await User.countDocuments({ email: "new-sa@plumtrips.com" })).toBe(0);
      });

      it(`POST ${path} for their OWN email with SUPERADMIN → 403 (refused before the duplicate check), unchanged`, async () => {
        const before = await snapshot(me._id);
        const res = await request(app())
          .post(path)
          .send({ name: "Me", email: me.email, password: "secret-123", role: "SUPERADMIN" });
        expect(res.status).toBe(403);
        expect(await snapshot(me._id)).toEqual(before);
      });
    }

    it("can still give ordinary roles: PUT hrmsAccessRole ADMIN, grant-access OPS", async () => {
      const put = await request(app()).put(`/api/employees/${other._id}`).send({ hrmsAccessRole: "ADMIN" });
      expect(put.status).toBe(200);
      expect((await snapshot(other._id)).roles).toEqual(["EMPLOYEE", "ADMIN"]);

      // grant-access only reaches someone with no working login yet (F3).
      const pending = await makeUser("pending@plumtrips.com", ["EMPLOYEE"], { tempPassword: true });
      const grant = await request(app()).post("/api/users/admin/grant-access").send({ userId: String(pending._id), role: "OPS" });
      expect(grant.status).toBe(200);
      expect((await snapshot(pending._id)).roles).toEqual(["OPS"]);
    });

    it("a profile save that round-trips the target's roles is not refused", async () => {
      const sa = await makeUser("existing-sa@plumtrips.com", ["SUPERADMIN"]);
      const res = await request(app())
        .put(`/api/employees/${sa._id}`)
        .send({ roles: ["SUPERADMIN"], role: "SUPERADMIN", designation: "Platform Owner" });
      expect(res.status).toBe(200);
      expect((await snapshot(sa._id)).roles).toEqual(["SUPERADMIN"]);
    });
  });
}

describe("a Super Admin can give SUPERADMIN through every door", () => {
  let sa: any;
  let other: any;
  beforeEach(async () => {
    sa = await makeUser("sa@plumtrips.com", ["SUPERADMIN"]);
    other = await makeUser("other@plumtrips.com", ["EMPLOYEE"]);
    signInAs(sa);
  });

  it("PUT /api/employees/:id hrmsAccessRole SUPERADMIN", async () => {
    const res = await request(app()).put(`/api/employees/${other._id}`).send({ hrmsAccessRole: "SUPERADMIN" });
    expect(res.status).toBe(200);
    const after = await snapshot(other._id);
    expect(after.roles).toEqual(["EMPLOYEE", "SUPERADMIN"]);
    expect(after.hrmsAccessRole).toBe("SUPERADMIN");
  });

  it("PUT /api/employees/:id on themselves", async () => {
    const res = await request(app()).put(`/api/employees/${sa._id}`).send({ hrmsAccessRole: "SUPERADMIN" });
    expect(res.status).toBe(200);
    expect((await snapshot(sa._id)).roles).toContain("SUPERADMIN");
  });

  it("POST /api/employees roles [SUPERADMIN]", async () => {
    const res = await request(app())
      .post("/api/employees")
      .send({ officialEmail: "new-sa@plumtrips.com", firstName: "New", roles: ["SUPERADMIN"], hrmsAccessRole: "SUPERADMIN" });
    expect(res.status).toBe(201);
    const u: any = await User.findOne({ email: "new-sa@plumtrips.com" }).lean();
    expect(u?.roles).toEqual(["SUPERADMIN"]);
  });

  it("POST /api/users/admin/grant-access role SUPERADMIN (someone with no login yet)", async () => {
    const pending = await makeUser("pending-sa@plumtrips.com", ["EMPLOYEE"], { tempPassword: true });
    const res = await request(app()).post("/api/users/admin/grant-access").send({ userId: String(pending._id), role: "SUPERADMIN" });
    expect(res.status).toBe(200);
    expect((await snapshot(pending._id)).roles).toEqual(["SUPERADMIN"]);

    // Self-grant is refused for everyone since F3 — the Super Admin included.
    const self = await request(app()).post("/api/users/admin/grant-access").send({ userId: String(sa._id), role: "SUPERADMIN" });
    expect(self.status).toBe(403);
  });

  it.each(["/api/users/create-staff", "/api/admin/create-staff"])("POST %s role SUPERADMIN", async (path) => {
    const res = await request(app())
      .post(path)
      .send({ name: "New SA", email: "created-sa@plumtrips.com", password: "secret-123", role: "SUPERADMIN" });
    expect(res.status).toBe(201);
    const u: any = await User.findOne({ email: "created-sa@plumtrips.com" }).lean();
    expect(u?.roles).toEqual(["SUPERADMIN"]);
  });
});
