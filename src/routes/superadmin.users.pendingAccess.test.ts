// apps/backend/src/routes/superadmin.users.pendingAccess.test.ts
//
// WorkspaceManager shows "Grant Access" only for people with no working login
// yet. GET /api/superadmin/users flags them (`pendingAccess`) with the SAME
// rule grant-access enforces (services/pendingAccess.ts), so the button can
// only appear where the grant will succeed.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:1/superadmin-users-pending-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

const HOUSE_ID = "69679a7628330a58d29f2254";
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
vi.mock("../utils/credentialsEmail.js", () => ({ sendCredentialsEmail: () => Promise.resolve() }));

const { default: User } = await import("../models/User.js");
const { default: superadminRouter } = await import("./superadmin.workspaces.js");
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
  a.use("/api/superadmin", superadminRouter);
  a.use("/api/users", usersRouter);
  return a;
}

const make = (email: string, roles: string[], extra: Record<string, any> = {}) =>
  User.create({
    email,
    passwordHash: "x".repeat(60),
    roles,
    workspaceId: new mongoose.Types.ObjectId(HOUSE_ID),
    status: "ACTIVE",
    ...extra,
  } as any);

beforeEach(async () => {
  await User.deleteMany({});
});

describe("GET /api/superadmin/users — pendingAccess flag", () => {
  it("is true exactly for the people grant-access accepts", async () => {
    const sa = await make("sa@plumtrips.com", ["SUPERADMIN"]);
    caller = { _id: String(sa._id), sub: String(sa._id), roles: ["SUPERADMIN"], workspaceId: HOUSE_ID };
    await make("pending@plumtrips.com", ["EMPLOYEE"], { tempPassword: true });
    await make("own-password@plumtrips.com", ["EMPLOYEE"], { tempPassword: false });
    await make("activated@plumtrips.com", ["EMPLOYEE"], { tempPassword: true, activatedByAdmin: true });
    await make("tenant-admin@plumtrips.com", ["TENANT_ADMIN"], { tempPassword: true });

    const res = await request(app()).get("/api/superadmin/users?limit=50");
    expect(res.status).toBe(200);
    const flags = Object.fromEntries((res.body.users as any[]).map((u) => [u.email, u.pendingAccess]));
    expect(flags).toEqual({
      "sa@plumtrips.com": false,
      "pending@plumtrips.com": true,
      "own-password@plumtrips.com": false,
      "activated@plumtrips.com": false,
      "tenant-admin@plumtrips.com": false,
    });

    // …and the grant agrees with every flag.
    for (const u of res.body.users as any[]) {
      if (u.email === "sa@plumtrips.com") continue;
      const g = await request(app()).post("/api/users/admin/grant-access").send({ userId: u._id, role: "EMPLOYEE" });
      expect(g.status === 200, u.email).toBe(u.pendingAccess);
    }
  });
});
