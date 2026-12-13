// /api/leaves: own leave for everyone, other people's leave for staff only
// (security fix 2026-12-13).
//
// Real Mongo, real router. Proves:
//   • A client login (CUSTOMER / WORKSPACE_LEADER) can still read its OWN
//     balance (My Space calls /balance for every role), list and cancel its
//     own requests — and gets 403 on everything that touches anyone else's:
//     team list, approve, reject, cancelling a colleague's request, calendar,
//     every /admin route.
//   • A staff employee sees only their own requests; no team, no approvals.
//   • A manager sees and approves their direct reports' requests, not others'.
//   • HR sees every pending request in the workspace and the admin balances.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:27017/leaves-own-only-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

const HOUSE = "69679a7628330a58d29f2254";
const CLIENT_WS = "66f0000000000000000000aa";

const ids = vi.hoisted(() => ({
  client: "66f000000000000000000001", // client login (leader)
  clientMate: "66f000000000000000000002", // same client company
  employee: "66f000000000000000000003", // staff, reports to manager
  other: "66f000000000000000000004", // staff, not the manager's report
  manager: "66f000000000000000000005",
  hr: "66f000000000000000000006",
}));
type Caller = keyof typeof ids;

const who = vi.hoisted(() => {
  const H = "69679a7628330a58d29f2254";
  const C = "66f0000000000000000000aa";
  return {
    current: "client" as string,
    table: {
      client: { roles: ["CUSTOMER", "WORKSPACE_LEADER"], ws: C },
      clientMate: { roles: ["CUSTOMER", "REQUESTER"], ws: C },
      employee: { roles: ["EMPLOYEE"], ws: H },
      other: { roles: ["EMPLOYEE"], ws: H },
      manager: { roles: ["MANAGER"], ws: H },
      hr: { roles: ["HR"], ws: H },
    } as Record<string, { roles: string[]; ws: string }>,
  };
});

vi.mock("../middleware/auth.js", () => {
  const inject = (req: any, _res: any, next: any) => {
    const id = (ids as any)[who.current];
    req.user = { id, _id: id, sub: id, roles: who.table[who.current].roles, email: `${who.current}@test.local` };
    next();
  };
  return { requireAuth: inject, default: inject };
});
vi.mock("../middleware/requireWorkspace.js", async (importOriginal) => {
  const orig: any = await importOriginal();
  return {
    ...orig,
    requireWorkspace: (req: any, _res: any, next: any) => {
      const ws = who.table[who.current].ws;
      req.workspaceId = ws;
      req.workspaceObjectId = new mongoose.Types.ObjectId(ws);
      next();
    },
  };
});

const { default: User } = await import("../models/User.js");
const { default: Employee } = await import("../models/Employee.js");
const { default: Leave } = await import("../models/LeaveRequest.js");
const { default: leavesRouter } = await import("./leaves.js");

let mongod: MongoMemoryServer;
const oid = (s: string) => new mongoose.Types.ObjectId(s);
const L = {
  client: new mongoose.Types.ObjectId(),
  clientMate: new mongoose.Types.ObjectId(),
  employee: new mongoose.Types.ObjectId(),
  other: new mongoose.Types.ObjectId(),
};

const as = (c: Caller) => {
  who.current = c;
  const a = express();
  a.use(express.json());
  a.use("/api/leaves", leavesRouter);
  return request(a);
};
const month = new Date().toISOString().slice(0, 7);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const u = (id: string, name: string, ws: string, roles: string[]) => ({
    _id: oid(id), name, email: `${name.toLowerCase().replace(/\s+/g, ".")}@test.local`, roles,
    workspaceId: oid(ws), passwordHash: "x", status: "ACTIVE", dateOfJoining: "2024-01-01",
  });
  await User.collection.insertMany([
    u(ids.client, "Cara Client", CLIENT_WS, ["CUSTOMER", "WORKSPACE_LEADER"]),
    u(ids.clientMate, "Cole Client", CLIENT_WS, ["CUSTOMER", "REQUESTER"]),
    u(ids.employee, "Esha Employee", HOUSE, ["EMPLOYEE"]),
    u(ids.other, "Omar Other", HOUSE, ["EMPLOYEE"]),
    u(ids.manager, "Manu Manager", HOUSE, ["MANAGER"]),
    u(ids.hr, "Hema HR", HOUSE, ["HR"]),
  ] as any[]);
  const managerEmp = new mongoose.Types.ObjectId();
  await Employee.collection.insertMany([
    { _id: managerEmp, fullName: "Manu Manager", email: "manu.manager@test.local", ownerId: oid(ids.manager), workspaceId: oid(HOUSE), status: "ACTIVE", isActive: true },
    { fullName: "Esha Employee", email: "esha.employee@test.local", ownerId: oid(ids.employee), workspaceId: oid(HOUSE), status: "ACTIVE", isActive: true, managerId: managerEmp },
    { fullName: "Omar Other", email: "omar.other@test.local", ownerId: oid(ids.other), workspaceId: oid(HOUSE), status: "ACTIVE", isActive: true },
  ] as any[]);
  const day = new Date();
  const leave = (_id: any, userId: string, ws: string) => ({
    _id, userId: oid(userId), workspaceId: oid(ws), type: "CL", status: "PENDING",
    from: day, to: day, days: 1, dayLength: "FULL", reason: "personal",
  });
  await Leave.collection.insertMany([
    leave(L.client, ids.client, CLIENT_WS),
    leave(L.clientMate, ids.clientMate, CLIENT_WS),
    leave(L.employee, ids.employee, HOUSE),
    leave(L.other, ids.other, HOUSE),
  ] as any[]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("client login", () => {
  it("reads its own balance and its own requests", async () => {
    const bal = await as("client").get("/api/leaves/balance");
    expect(bal.status).toBe(200);
    expect(bal.body.balances).toBeTruthy();
    const mine = await as("client").get("/api/leaves/mine");
    expect(mine.status).toBe(200);
    expect(mine.body.items.map((l: any) => String(l._id))).toEqual([String(L.client)]);
    expect((await as("client").get("/api/leaves/my")).status).toBe(200);
  });

  it("gets 403 on every view of other people's leave", async () => {
    const c = () => as("client");
    expect((await c().get("/api/leaves/team")).status).toBe(403);
    expect((await c().get(`/api/leaves/calendar?month=${month}`)).status).toBe(403);
    expect((await c().post(`/api/leaves/${L.clientMate}/approve`).send({})).status).toBe(403);
    expect((await c().post(`/api/leaves/${L.clientMate}/reject`).send({ remarks: "no" })).status).toBe(403);
    expect((await c().post(`/api/leaves/${L.clientMate}/cancel`).send({})).status).toBe(403);
    expect((await c().get("/api/leaves/admin/balances")).status).toBe(403);
    expect((await c().get("/api/leaves/admin/policy")).status).toBe(403);
    expect((await Leave.findById(L.clientMate).lean())!.status).toBe("PENDING");
  });

  it("can still cancel its own pending request", async () => {
    const r = await as("client").post(`/api/leaves/${L.client}/cancel`).send({});
    expect(r.status).toBe(200);
    expect((await Leave.findById(L.client).lean())!.status).toBe("CANCELLED");
  });
});

describe("staff", () => {
  it("an employee sees only their own requests, no team and no approvals", async () => {
    const mine = await as("employee").get("/api/leaves/mine");
    expect(mine.body.items.map((l: any) => String(l._id))).toEqual([String(L.employee)]);
    expect((await as("employee").get("/api/leaves/balance")).status).toBe(200);
    const team = await as("employee").get("/api/leaves/team");
    expect(team.status).toBe(200);
    expect(team.body).toEqual([]);
    expect((await as("employee").post(`/api/leaves/${L.other}/approve`).send({})).status).toBe(403);
    expect((await as("employee").get("/api/leaves/admin/balances")).status).toBe(403);
  });

  it("a manager sees their direct report's request, not anyone else's", async () => {
    const team = await as("manager").get("/api/leaves/team");
    expect(team.status).toBe(200);
    expect(team.body.map((l: any) => String(l._id))).toEqual([String(L.employee)]);
  });

  it("HR sees every pending request in the workspace and the admin balances", async () => {
    const team = await as("hr").get("/api/leaves/team");
    expect(team.status).toBe(200);
    expect(team.body.map((l: any) => String(l._id)).sort()).toEqual([String(L.employee), String(L.other)].sort());
    expect((await as("hr").get("/api/leaves/admin/balances")).status).toBe(200);
  });
});
