// People lists are staff-only (security check 2026-12-13).
//
// Two customer-role logins (a travel client's WORKSPACE_LEADER and REQUESTER)
// resolved into the Plumtrips HOUSE workspace and could read every staff
// member's employee record through routes that only checked "logged in and in
// a workspace". Real Mongo, real routers. Proves:
//   • GET /api/employees — customer roles 403; staff (employee, manager) get
//     directory fields only (no pay, bank, ID numbers, personal details); HR /
//     admin by role, and an L5-style `people` WRITE grant, get the full record.
//   • GET /api/users — customer roles 403; ctc only for HR / admin; pickers
//     (name, email) still work for staff.
//   • GET /api/chat/users — staff unchanged; a customer login in the house
//     workspace 403; a customer login in its own company gets name / email /
//     avatar only.
//   • GET /api/leaves/calendar — customer roles 403; staff calendar unchanged.
//   • GET /api/payroll/runs (+ /:runId) — HR / admin only.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:27017/hr-access-people-lists-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

const HOUSE = "69679a7628330a58d29f2254";
const CLIENT_WS = "66d0000000000000000000aa";

const ids = vi.hoisted(() => ({
  admin: "66d000000000000000000001",
  hr: "66d000000000000000000002",
  hrGrant: "66d000000000000000000003", // EMPLOYEE role, people WRITE grant (L5 HR)
  manager: "66d000000000000000000004",
  employee: "66d000000000000000000005",
  custLeader: "66d000000000000000000006", // customer-role leader resolved into HOUSE
  custRequester: "66d000000000000000000007", // customer-role requester resolved into HOUSE
  clientLeader: "66d000000000000000000008", // customer-role leader in its own company
  clientColleague: "66d000000000000000000009",
  superadmin: "66d00000000000000000000a",
}));

type Caller = keyof typeof ids;
const callers = vi.hoisted(() => {
  const H = "69679a7628330a58d29f2254";
  const C = "66d0000000000000000000aa";
  return {
    current: "admin" as string,
    table: {
      admin: { roles: ["ADMIN"], email: "admin@plumtrips.com", ws: H },
      hr: { roles: ["HR"], email: "hr@plumtrips.com", ws: H },
      hrGrant: { roles: ["EMPLOYEE"], email: "hrgrant@plumtrips.com", ws: H },
      manager: { roles: ["MANAGER"], email: "manager@plumtrips.com", ws: H },
      employee: { roles: ["EMPLOYEE"], email: "employee@plumtrips.com", ws: H },
      custLeader: { roles: ["CUSTOMER", "WORKSPACE_LEADER"], email: "leader@gmail.test", ws: H },
      custRequester: { roles: ["CUSTOMER", "REQUESTER"], email: "requester@gmail.test", ws: H },
      clientLeader: { roles: ["CUSTOMER", "WORKSPACE_LEADER"], email: "leader@client.test", ws: C },
      clientColleague: { roles: ["CUSTOMER", "REQUESTER"], email: "colleague@client.test", ws: C },
      superadmin: { roles: ["SUPERADMIN"], email: "root@plumtrips.com", ws: H },
    } as Record<string, { roles: string[]; email: string; ws: string }>,
  };
});

vi.mock("../middleware/auth.js", () => {
  const inject = (req: any, _res: any, next: any) => {
    const c = callers.table[callers.current];
    const id = (ids as any)[callers.current];
    req.user = { id, _id: id, sub: id, roles: c.roles, email: c.email };
    next();
  };
  return { requireAuth: inject, default: inject };
});
vi.mock("../middleware/requireWorkspace.js", async (importOriginal) => {
  const orig: any = await importOriginal();
  return {
    ...orig,
    requireWorkspace: (req: any, _res: any, next: any) => {
      const ws = callers.table[callers.current].ws;
      req.workspaceId = ws;
      req.workspaceObjectId = new mongoose.Types.ObjectId(ws);
      req.workspace = { _id: req.workspaceObjectId, status: "ACTIVE" };
      next();
    },
  };
});

const { default: User } = await import("../models/User.js");
const { default: Employee } = await import("../models/Employee.js");
const { default: LeaveRequest } = await import("../models/LeaveRequest.js");
const { default: PayrollRun } = await import("../models/PayrollRun.js");
const { UserPermission } = await import("../models/UserPermission.js");
const { default: employeesRouter } = await import("./employees.js");
const { default: usersRouter } = await import("./users.js");
const { default: chatRouter } = await import("./chat.js");
const { default: leavesRouter } = await import("./leaves.js");
const { default: payrollRunRouter } = await import("./payroll.run.js");

let mongod: MongoMemoryServer;
const oid = (s: string) => new mongoose.Types.ObjectId(s);
const RUN = new mongoose.Types.ObjectId();

function app() {
  const a = express();
  a.use(express.json());
  a.use("/api/employees", employeesRouter);
  a.use("/api/users", usersRouter);
  a.use("/api/chat", chatRouter);
  a.use("/api/leaves", leavesRouter);
  a.use("/api/payroll/runs", payrollRunRouter);
  return a;
}
const as = (c: Caller) => {
  callers.current = c;
  return request(app());
};

// Fields that must never reach a non-HR staff member or a customer.
const SENSITIVE = [
  "bankAccountNumber", "bankName", "bankIfsc", "ifsc", "pan", "taxPan", "aadhaar",
  "passportNumber", "voterId", "uanNumber", "pfNumber", "esiNumber", "dateOfBirth",
  "personalContact", "personalEmail", "currentAddress", "permanentAddress",
  "emergencyContactName", "emergencyContactNumber", "medicalHealthRecords",
  "disciplinaryRecords", "employeeNotes", "onboardingSnapshot", "ctc",
];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const staff = (id: string, name: string, email: string, roles: string[], extra: any = {}) => ({
    _id: oid(id), name, email, roles, workspaceId: oid(HOUSE), passwordHash: "x", status: "ACTIVE", ...extra,
  });
  await User.collection.insertMany([
    staff(ids.admin, "Ada Admin", "admin@plumtrips.com", ["ADMIN"]),
    staff(ids.hr, "Hema HR", "hr@plumtrips.com", ["HR"]),
    staff(ids.hrGrant, "Gita Grant", "hrgrant@plumtrips.com", ["EMPLOYEE"]),
    staff(ids.manager, "Manu Manager", "manager@plumtrips.com", ["MANAGER"]),
    staff(ids.employee, "Esha Employee", "employee@plumtrips.com", ["EMPLOYEE"], {
      ctc: 1234567, bankAccountNumber: "000111222333", pan: "ABCDE1234F",
    }),
    staff(ids.custLeader, "Lee Leader", "leader@gmail.test", ["CUSTOMER", "WORKSPACE_LEADER"]),
    staff(ids.custRequester, "Rae Requester", "requester@gmail.test", ["CUSTOMER", "REQUESTER"]),
    staff(ids.superadmin, "Root", "root@plumtrips.com", ["SUPERADMIN"]),
    { _id: oid(ids.clientLeader), name: "Cara Client", email: "leader@client.test", roles: ["CUSTOMER", "WORKSPACE_LEADER"], workspaceId: oid(CLIENT_WS), passwordHash: "x", status: "ACTIVE", hrmsAccessRole: "CUSTOMER" },
    { _id: oid(ids.clientColleague), name: "Cole Colleague", email: "colleague@client.test", roles: ["CUSTOMER", "REQUESTER"], workspaceId: oid(CLIENT_WS), passwordHash: "x", status: "ACTIVE", hrmsAccessRole: "CUSTOMER" },
  ] as any[]);
  await Employee.collection.insertMany([
    {
      fullName: "Esha Employee", email: "employee@plumtrips.com", ownerId: oid(ids.employee), workspaceId: oid(HOUSE),
      status: "ACTIVE", isActive: true, employeeCode: "PT-005", department: "Ops", designation: "Executive",
      bankAccountNumber: "000111222333", bankName: "Test Bank", pan: "ABCDE1234F", aadhaar: "123412341234",
      passportNumber: "Z1234567", dateOfBirth: "1990-01-01", personalContact: "9999999999",
      currentAddress: "1 Test Street", emergencyContactName: "Kin", medicalHealthRecords: "note",
      onboardingSnapshot: { bank: { accountNumber: "000111222333" }, ids: { pan: "ABCDE1234F" } },
    },
    {
      fullName: "Manu Manager", email: "manager@plumtrips.com", ownerId: oid(ids.manager), workspaceId: oid(HOUSE),
      status: "ACTIVE", isActive: true, employeeCode: "PT-004", department: "Ops", designation: "Manager",
    },
  ] as any[]);
  await UserPermission.collection.insertOne({
    userId: ids.hrGrant, workspaceId: HOUSE, universe: "STAFF", status: "active",
    modules: { people: { access: "WRITE", scope: "WORKSPACE" } },
  } as any);
  const now = new Date();
  await LeaveRequest.collection.insertOne({
    workspaceId: oid(HOUSE), userId: oid(ids.employee), type: "CASUAL", status: "APPROVED",
    from: now, to: now, days: 1, dayLength: "FULL",
  } as any);
  await PayrollRun.collection.insertOne({
    _id: RUN, workspaceId: oid(HOUSE), month: "2026-11", year: 2026, status: "DRAFT",
    totals: { gross: 500000, net: 420000, tds: 30000 }, headcount: 12,
  } as any);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

const month = new Date().toISOString().slice(0, 7);

describe("GET /api/employees", () => {
  it("customer leader and requester in the house get 403", async () => {
    for (const c of ["custLeader", "custRequester", "clientLeader"] as Caller[]) {
      const r = await as(c).get("/api/employees");
      expect(r.status, c).toBe(403);
      expect(r.body.code).toBe("STAFF_ONLY");
      expect(JSON.stringify(r.body)).not.toContain("000111222333");
    }
  });

  it("a staff employee and a manager see the directory, never a colleague's bank / ID / personal fields", async () => {
    for (const c of ["employee", "manager"] as Caller[]) {
      const r = await as(c).get("/api/employees");
      expect(r.status, c).toBe(200);
      const esha = r.body.employees.find((e: any) => e.email === "employee@plumtrips.com");
      expect(esha).toMatchObject({ name: "Esha Employee", employeeCode: "PT-005", department: "Ops", designation: "Executive" });
      for (const f of SENSITIVE) expect(esha[f], `${c} sees ${f}`).toBeUndefined();
      const body = JSON.stringify(r.body);
      for (const secret of ["000111222333", "ABCDE1234F", "123412341234", "Z1234567", "9999999999"]) {
        expect(body, `${c} body leaks ${secret}`).not.toContain(secret);
      }
    }
  });

  it("HR / admin by role, an HR `people` WRITE grant and SUPERADMIN still get the full record", async () => {
    for (const c of ["admin", "hr", "hrGrant", "superadmin"] as Caller[]) {
      const r = await as(c).get("/api/employees");
      expect(r.status, c).toBe(200);
      const esha = r.body.employees.find((e: any) => e.email === "employee@plumtrips.com");
      expect(esha.bankAccountNumber, c).toBe("000111222333");
      expect(esha.pan, c).toBe("ABCDE1234F");
      expect(esha.aadhaar, c).toBe("123412341234");
    }
  });
});

describe("GET /api/users", () => {
  it("customer roles get 403", async () => {
    for (const c of ["custLeader", "custRequester", "clientLeader"] as Caller[]) {
      expect((await as(c).get("/api/users")).status, c).toBe(403);
    }
  });

  it("staff pickers still get name + email, without ctc", async () => {
    for (const c of ["employee", "manager"] as Caller[]) {
      const r = await as(c).get("/api/users?limit=200");
      expect(r.status, c).toBe(200);
      const esha = r.body.users.find((u: any) => u.email === "employee@plumtrips.com");
      expect(esha.name).toBe("Esha Employee");
      expect(esha.ctc, c).toBeUndefined();
    }
  });

  it("HR / admin still get ctc (salary structure page)", async () => {
    for (const c of ["admin", "hr", "hrGrant"] as Caller[]) {
      const r = await as(c).get("/api/users?limit=500");
      const esha = r.body.users.find((u: any) => u.email === "employee@plumtrips.com");
      expect(esha.ctc, c).toBe(1234567);
    }
  });
});

describe("GET /api/chat/users", () => {
  it("staff chat contacts unchanged (role + presence fields)", async () => {
    const r = await as("employee").get("/api/chat/users");
    expect(r.status).toBe(200);
    const mgr = r.body.users.find((u: any) => u.email === "manager@plumtrips.com");
    expect(mgr).toMatchObject({ displayName: "Manu Manager", isOnline: false });
    expect(r.body.users.some((u: any) => u.email === "leader@client.test")).toBe(false);
  });

  it("a customer login in the house workspace gets 403", async () => {
    for (const c of ["custLeader", "custRequester"] as Caller[]) {
      const r = await as(c).get("/api/chat/users");
      expect(r.status, c).toBe(403);
      expect(JSON.stringify(r.body)).not.toContain("plumtrips.com");
    }
  });

  it("a customer login in its own company sees only its colleagues: name, email, avatar", async () => {
    const r = await as("clientLeader").get("/api/chat/users");
    expect(r.status).toBe(200);
    expect(r.body.users.map((u: any) => u.email)).toEqual(["colleague@client.test"]);
    const u = r.body.users[0];
    expect(u.displayName).toBe("Cole Colleague");
    expect(u.hrmsAccessRole).toBeUndefined();
    expect(u.lastSeenAt).toBeUndefined();
  });
});

describe("GET /api/leaves/calendar", () => {
  it("customer roles get 403", async () => {
    for (const c of ["custLeader", "custRequester", "clientLeader"] as Caller[]) {
      expect((await as(c).get(`/api/leaves/calendar?month=${month}`)).status, c).toBe(403);
    }
  });

  it("staff team calendar still lists approved leave", async () => {
    for (const c of ["employee", "hr"] as Caller[]) {
      const r = await as(c).get(`/api/leaves/calendar?month=${month}`);
      expect(r.status, c).toBe(200);
      expect(r.body.leaves.map((l: any) => l.userName), c).toContain("Esha Employee");
    }
  });
});

describe("GET /api/payroll/runs", () => {
  it("employees, managers and customer roles get 403", async () => {
    for (const c of ["employee", "manager", "custLeader", "custRequester"] as Caller[]) {
      expect((await as(c).get("/api/payroll/runs")).status, c).toBe(403);
      expect((await as(c).get(`/api/payroll/runs/${RUN}`)).status, c).toBe(403);
    }
  });

  it("HR / admin still list and open runs", async () => {
    for (const c of ["admin", "hr", "superadmin"] as Caller[]) {
      const list = await as(c).get("/api/payroll/runs");
      expect(list.status, c).toBe(200);
      expect(list.body.items).toHaveLength(1);
      expect((await as(c).get(`/api/payroll/runs/${RUN}`)).status, c).toBe(200);
    }
  });
});
