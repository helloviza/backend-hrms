// Leave: people act only on their reporting line (2026-12-13; any role 2026-12-14).
//
// Approve / reject / cancel of someone else's leave: HR / admin anyone in the
// workspace; anyone else, MANAGER role or not, only people below them at any depth (direct reports
// and their reports), from the same Employee.managerId data GET /team uses;
// anyone else 403 with the leave untouched. GET /team lists exactly that set.
//
// Line used here:   Mona (MANAGER) → Leo (MANAGER) → Eva (EMPLOYEE) → Ian (EMPLOYEE)
// Outside her line: Xavi (MANAGER) → Oli (EMPLOYEE)
// Bad data:         Cy1 ↔ Cy2 manage each other (the walk must still end).
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:27017/leaves-manager-line-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

const WS = "69679a7628330a58d29f2254";

const ids = vi.hoisted(() => ({
  mona: "670000000000000000000001",
  leo: "670000000000000000000002",
  eva: "670000000000000000000003",
  ian: "670000000000000000000004",
  xavi: "670000000000000000000005",
  oli: "670000000000000000000006",
  hr: "670000000000000000000007",
  cy1: "670000000000000000000008",
  cy2: "670000000000000000000009",
}));
type Who = keyof typeof ids;

const who = vi.hoisted(() => ({
  current: "mona" as string,
  roles: {
    mona: ["MANAGER"], leo: ["MANAGER"], eva: ["EMPLOYEE"], ian: ["EMPLOYEE"],
    xavi: ["MANAGER"], oli: ["EMPLOYEE"], hr: ["HR"], cy1: ["MANAGER"], cy2: ["EMPLOYEE"],
  } as Record<string, string[]>,
}));

vi.mock("../middleware/auth.js", () => {
  const inject = (req: any, _res: any, next: any) => {
    const id = (ids as any)[who.current];
    req.user = { id, _id: id, sub: id, roles: who.roles[who.current], email: `${who.current}@plumtrips.com` };
    next();
  };
  return { requireAuth: inject, default: inject };
});
vi.mock("../middleware/requireWorkspace.js", async (importOriginal) => {
  const orig: any = await importOriginal();
  return {
    ...orig,
    requireWorkspace: (req: any, _res: any, next: any) => {
      req.workspaceId = "69679a7628330a58d29f2254";
      req.workspaceObjectId = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
      next();
    },
  };
});

const { default: User } = await import("../models/User.js");
const { default: Employee } = await import("../models/Employee.js");
const { default: Leave } = await import("../models/LeaveRequest.js");
const { default: leavesRouter } = await import("./leaves.js");
const { reportingLineUserIds, hasReportingLine } = await import("../services/leaveReportingLine.js");
const { default: permissionsRouter } = await import("./permissions.js");
const { UserPermission } = await import("../models/UserPermission.js");

let mongod: MongoMemoryServer;
const oid = (s: string) => new mongoose.Types.ObjectId(s);
const emp: Record<string, mongoose.Types.ObjectId> = {};

const as = (c: Who) => {
  who.current = c;
  const a = express();
  a.use(express.json());
  a.use("/api/leaves", leavesRouter);
  a.use("/api/permissions", permissionsRouter);
  return request(a);
};
async function pendingLeave(owner: Who) {
  const day = new Date();
  const doc = await Leave.collection.insertOne({
    userId: oid(ids[owner]), workspaceId: oid(WS), type: "CL", status: "PENDING",
    from: day, to: day, days: 1, dayLength: "FULL", reason: "personal", history: [],
  } as any);
  return String(doc.insertedId);
}
const statusOf = async (id: string) => (await Leave.findById(id).lean())!.status;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await User.collection.insertMany(
    (Object.keys(ids) as Who[]).map((k) => ({
      _id: oid(ids[k]), name: k, email: `${k}@plumtrips.com`, roles: who.roles[k], workspaceId: oid(WS),
      passwordHash: "x", status: "ACTIVE",
    })) as any[],
  );
  for (const k of Object.keys(ids)) emp[k] = new mongoose.Types.ObjectId();
  const row = (k: Who, manager: Who | null) => ({
    _id: emp[k], fullName: k, email: `${k}@plumtrips.com`, ownerId: oid(ids[k]), workspaceId: oid(WS),
    status: "ACTIVE", isActive: true, managerId: manager ? emp[manager] : null,
  });
  await Employee.collection.insertMany([
    row("mona", null), row("leo", "mona"), row("eva", "leo"), row("ian", "eva"),
    row("xavi", null), row("oli", "xavi"), row("hr", null),
    row("cy1", "cy2"), row("cy2", "cy1"),
  ] as any[]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("reporting line", () => {
  it("is direct + indirect reports at any depth, never the manager, and ends on a cycle", async () => {
    expect([...(await reportingLineUserIds(ids.mona))].sort()).toEqual([ids.leo, ids.eva, ids.ian].sort());
    expect([...(await reportingLineUserIds(ids.leo))].sort()).toEqual([ids.eva, ids.ian].sort());
    expect([...(await reportingLineUserIds(ids.ian))]).toEqual([]);
    expect([...(await reportingLineUserIds(ids.cy1))]).toEqual([ids.cy2]);
  });
});

describe("approve / reject / cancel", () => {
  it("a manager approves a direct report's leave", async () => {
    const id = await pendingLeave("leo");
    expect((await as("mona").post(`/api/leaves/${id}/approve`).send({})).status).toBe(200);
    expect(await statusOf(id)).toBe("APPROVED");
  });

  it("a manager approves, rejects and cancels for indirect reports (depth 2 and 3)", async () => {
    const a = await pendingLeave("ian");
    expect((await as("mona").post(`/api/leaves/${a}/approve`).send({})).status).toBe(200);
    const b = await pendingLeave("eva");
    expect((await as("mona").post(`/api/leaves/${b}/reject`).send({ remarks: "clash" })).status).toBe(200);
    expect(await statusOf(b)).toBe("REJECTED");
    const c = await pendingLeave("ian");
    expect((await as("mona").post(`/api/leaves/${c}/cancel`).send({})).status).toBe(200);
    expect(await statusOf(c)).toBe("CANCELLED");
  });

  it("a manager outside the line gets 403 and the leave is untouched", async () => {
    const id = await pendingLeave("oli");
    for (const [path, body] of [["approve", {}], ["reject", { remarks: "no" }], ["cancel", {}]] as const) {
      const r = await as("mona").post(`/api/leaves/${id}/${path}`).send(body);
      expect(r.status, path).toBe(403);
      expect(r.body.code, path).toBe("NOT_IN_REPORTING_LINE");
    }
    expect(await statusOf(id)).toBe("PENDING");
    // Upwards is outside the line too, and so is the manager's own leave.
    const up = await pendingLeave("mona");
    expect((await as("leo").post(`/api/leaves/${up}/approve`).send({})).status).toBe(403);
    expect((await as("mona").post(`/api/leaves/${up}/approve`).send({})).status).toBe(403);
    expect(await statusOf(up)).toBe("PENDING");
  });

  it("a team leader without the MANAGER role acts on their own report", async () => {
    // Eva is EMPLOYEE-only, and Ian reports to her.
    const a = await pendingLeave("ian");
    expect((await as("eva").post(`/api/leaves/${a}/approve`).send({})).status).toBe(200);
    expect(await statusOf(a)).toBe("APPROVED");
    const b = await pendingLeave("ian");
    expect((await as("eva").post(`/api/leaves/${b}/reject`).send({ remarks: "clash" })).status).toBe(200);
    const c = await pendingLeave("ian");
    expect((await as("eva").post(`/api/leaves/${c}/cancel`).send({})).status).toBe(200);
  });

  it("that team leader gets 403 outside their line and on their own leave; the leave is untouched", async () => {
    const out = await pendingLeave("oli");
    const up = await pendingLeave("leo");
    const own = await pendingLeave("eva");
    for (const id of [out, up, own]) {
      for (const [path, body] of [["approve", {}], ["reject", { remarks: "no" }]] as const) {
        const r = await as("eva").post(`/api/leaves/${id}/${path}`).send(body);
        expect(r.status, path).toBe(403);
        expect(r.body.code).toBe("NOT_IN_REPORTING_LINE");
      }
      expect(await statusOf(id)).toBe("PENDING");
    }
    expect((await as("eva").post(`/api/leaves/${out}/cancel`).send({})).status).toBe(403);
    expect(await statusOf(out)).toBe("PENDING");
  });

  it("someone with nobody below them can't act on anyone's leave", async () => {
    const id = await pendingLeave("eva");
    expect((await as("ian").post(`/api/leaves/${id}/approve`).send({})).status).toBe(403);
    expect(await statusOf(id)).toBe("PENDING");
  });

  it("HR acts on anyone in the workspace", async () => {
    const a = await pendingLeave("oli");
    expect((await as("hr").post(`/api/leaves/${a}/approve`).send({})).status).toBe(200);
    const b = await pendingLeave("mona");
    expect((await as("hr").post(`/api/leaves/${b}/reject`).send({ remarks: "no" })).status).toBe(200);
    const c = await pendingLeave("leo");
    expect((await as("hr").post(`/api/leaves/${c}/cancel`).send({})).status).toBe(200);
  });
});

describe("my-access hasReports (opens Team Approvals in the app)", () => {
  it("is true for anyone with people below them, MANAGER role or not, and false otherwise", async () => {
    expect(await hasReportingLine(ids.eva)).toBe(true);
    expect(await hasReportingLine(ids.ian)).toBe(false);
    expect(await hasReportingLine(ids.hr)).toBe(false);

    await UserPermission.collection.insertMany(
      (["mona", "eva", "ian"] as Who[]).map((k) => ({
        userId: ids[k], universe: "STAFF", level: { code: "L1", name: "Employee", designation: "" },
        modules: {}, grantedModules: [],
      })) as any[],
    );
    const flag = async (k: Who) => {
      const r = await as(k).get("/api/permissions/my-access");
      expect(r.status).toBe(200);
      return r.body.hasReports;
    };
    expect(await flag("mona")).toBe(true); // manager
    expect(await flag("eva")).toBe(true); // team leader, EMPLOYEE role only
    expect(await flag("ian")).toBe(false); // plain employee, nobody below
  });
});

describe("GET /team", () => {
  it("lists the manager's whole reporting line (direct + indirect), nothing outside it", async () => {
    await Leave.deleteMany({});
    const leo = await pendingLeave("leo");
    const eva = await pendingLeave("eva");
    const ian = await pendingLeave("ian");
    const oli = await pendingLeave("oli");
    const own = await pendingLeave("mona");

    const mona = await as("mona").get("/api/leaves/team");
    expect(mona.status).toBe(200);
    expect(mona.body.map((l: any) => String(l._id)).sort()).toEqual([leo, eva, ian].sort());

    const leoTeam = await as("leo").get("/api/leaves/team");
    expect(leoTeam.body.map((l: any) => String(l._id)).sort()).toEqual([eva, ian].sort());

    // A team leader without the MANAGER role sees their line too.
    const evaTeam = await as("eva").get("/api/leaves/team");
    expect(evaTeam.body.map((l: any) => String(l._id))).toEqual([ian]);

    const hr = await as("hr").get("/api/leaves/team");
    expect(hr.body.map((l: any) => String(l._id)).sort()).toEqual([leo, eva, ian, oli, own].sort());
  });
});
