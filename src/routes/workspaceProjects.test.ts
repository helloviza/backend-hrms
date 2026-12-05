// apps/backend/src/routes/workspaceProjects.test.ts
//
// Workspace projects (docs/audits/cstep-config-audit.md §8), piece 1: the
// model, the two entry points, validation, the APPROVER grant for a new lead
// (with its audit row), the request form's options and the Excel import.
//
// Real: router, service, models (in-memory Mongo). Stubbed: auth (user from a
// header), requireWorkspace (workspace from a header).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import ExcelJS from "exceljs";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "jwt-secret-for-tests",
  JWT_REFRESH_SECRET: "refresh-secret-for-tests",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
})) process.env[k] ||= v;

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});

const { clientProjectsRouter, staffProjectsRouter } = await import("./workspaceProjects.js");
const { projectOptionsFor, PROJECT_COLUMNS } = await import("../services/workspaceProjects.js");
const { HOUSE_WORKSPACE_ID } = await import("../middleware/requirePlatformAdmin.js");

const app = express();
app.use(express.json());
const { requireAuth } = await import("../middleware/auth.js");
app.use(requireAuth);
app.use("/api/workspace/projects", async (req: any, res, next) => {
  const id = String(req.headers["x-test-ws"] || "");
  const ws = await mongoose.connection.db!.collection("customerworkspaces").findOne({ _id: new mongoose.Types.ObjectId(id) });
  if (!ws) return res.status(403).json({ error: "no workspace" });
  req.workspace = ws;
  req.workspaceObjectId = ws._id;
  next();
}, clientProjectsRouter);
app.use("/api/admin/workspace-projects", staffProjectsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const OTHER_WS = oid();
const CUST = "cust-sn";

type Who = { sub: string; email: string; name: string; roles: string[]; ws?: mongoose.Types.ObjectId };
const who = (email: string, name: string, roles = ["CUSTOMER", "REQUESTER"], ws = WS): Who => ({ sub: String(oid()), email, name, roles, ws });
const WL = who("wl@sn.test", "Lata Leader", ["CUSTOMER", "WORKSPACE_LEADER"]);
const IN = who("in@sn.test", "Ivan India");
const AE = who("ae@sn.test", "Amal Emirates");
const US = who("us@sn.test", "Uma States", ["CUSTOMER", "APPROVER"]);
const EMP = who("emp@sn.test", "Esha Employee");
const EMP2 = who("emp2@sn.test", "Eli Employee");
const ALIEN = who("alien@other.test", "Al Other", ["CUSTOMER", "REQUESTER"], OTHER_WS);
const PEOPLE = [WL, IN, AE, US, EMP, EMP2, ALIEN];

const as = (r: request.Test, w: Who) =>
  r.set("x-test-user", JSON.stringify({ sub: w.sub, _id: w.sub, email: w.email, name: w.name, roles: w.roles, workspaceId: String(w.ws) })).set("x-test-ws", String(WS));
const api = (path = "") => `/api/workspace/projects${path}`;
const lead = (w: Who, location: string, phone = "") => ({ email: w.email, location, ...(phone ? { phone } : {}) });
const SOLAR = { code: "sol-01", name: "Solar Training", locations: ["India", "UAE", "US"], leads: [lead(IN, "India", "+91 90000 00001"), lead(AE, "UAE"), lead(US, "US")] };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  const db = mongoose.connection.db!;
  for (const c of await db.collections()) await c.deleteMany({});
  await col("customerworkspaces").insertMany([
    { _id: WS, customerId: CUST, companyName: "StatusNeo", status: "ACTIVE", config: { features: { projectsEnabled: true } } },
    { _id: OTHER_WS, customerId: "cust-other", companyName: "Other", status: "ACTIVE" },
  ]);
  await col("users").insertMany(
    PEOPLE.map((w) => ({
      _id: new mongoose.Types.ObjectId(w.sub),
      email: w.email,
      firstName: w.name.split(" ")[0],
      lastName: w.name.split(" ")[1],
      roles: w.roles,
      status: "ACTIVE",
      workspaceId: w.ws,
      customerId: w.ws === WS ? CUST : "cust-other",
    })),
  );
  await col("customermembers").insertMany(
    PEOPLE.filter((w) => w.ws === WS).map((w) => ({
      customerId: CUST,
      email: w.email,
      userId: w.sub,
      role: w.roles.includes("WORKSPACE_LEADER") ? "WORKSPACE_LEADER" : w.roles.includes("APPROVER") ? "APPROVER" : "REQUESTER",
      isActive: true,
    })),
  );
});

describe("client entry — who may manage projects", () => {
  it("a Workspace Leader may list; a requester may not", async () => {
    const ok = await as(request(app).get(api()), WL);
    expect(ok.body).toEqual(expect.objectContaining({ projects: [] }));
    const r = await as(request(app).get(api()), EMP);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("NOT_ALLOWED");
  });

  it("a deactivated leader is refused even with the role on the token", async () => {
    await col("customermembers").updateOne({ email: WL.email }, { $set: { isActive: false } });
    expect((await as(request(app).get(api()), WL)).status).toBe(403);
  });

  it("projectsEnabled off (or never set): the Workspace Leader is refused 403 FEATURE_OFF; staff still manage the workspace", async () => {
    const staff = { sub: String(oid()), email: "ops@plumtrips.com", name: "Ops Admin", roles: ["ADMIN"], ws: new mongoose.Types.ObjectId(HOUSE_WORKSPACE_ID) };
    for (const features of [{ projectsEnabled: false }, {}]) {
      await col("customerworkspaces").updateOne({ _id: WS }, { $set: { "config.features": features } });
      const list = await as(request(app).get(api()), WL);
      expect(list.status).toBe(403);
      expect(list.body.code).toBe("FEATURE_OFF");
      expect((await as(request(app).post(api()), WL).send(SOLAR)).status).toBe(403);
      expect((await as(request(app).get(api("/export")), WL)).status).toBe(403);
    }
    expect(await col("workspaceprojects").countDocuments({})).toBe(0);
    const ok = await as(request(app).post(`/api/admin/workspace-projects/w/${WS}`), staff).send(SOLAR);
    expect(ok.status).toBe(201);
    const staffList = await as(request(app).get(`/api/admin/workspace-projects/w/${WS}`), staff);
    expect(staffList.status).toBe(200);
    expect(staffList.body.projects).toHaveLength(1);
    expect(staffList.body.status).toEqual(expect.objectContaining({ projectsEnabled: false, projectMode: "OFF", staffOnly: false }));
  });

  it("staff list notes a published workflow that asks for projects while the client switch is off", async () => {
    const staff = { sub: String(oid()), email: "ops@plumtrips.com", name: "Ops Admin", roles: ["ADMIN"], ws: new mongoose.Types.ObjectId(HOUSE_WORKSPACE_ID) };
    await col("customerworkspaces").updateOne({ _id: WS }, { $set: { "config.features.projectsEnabled": false } });
    await col("approvalworkflowversions").insertOne({
      workspaceId: WS, status: "PUBLISHED", enabled: true, versionNumber: 1,
      project: { mode: "REQUIRED" },
      steps: [{ key: "pl", type: "PROJECT_LEAD", role: "APPROVER", leadSource: "REQUEST_THEN_PROFILE" }],
    });
    const r = await as(request(app).get(`/api/admin/workspace-projects/w/${WS}`), staff);
    expect(r.body.status).toEqual({ projectsEnabled: false, projectMode: "REQUIRED", requestLead: true, staffOnly: true, noProjects: true });
    // The client entry never reports it.
    await col("customerworkspaces").updateOne({ _id: WS }, { $set: { "config.features.projectsEnabled": true } });
    const c = await as(request(app).get(api()), WL);
    expect(c.status).toBe(200);
    expect(c.body.status).toBeUndefined();
  });

  it("staff entry: a HOUSE ADMIN may manage any workspace; a client leader may not", async () => {
    const staff = { sub: String(oid()), email: "ops@plumtrips.com", name: "Ops Admin", roles: ["ADMIN"], ws: new mongoose.Types.ObjectId(HOUSE_WORKSPACE_ID) };
    const ok = await as(request(app).post(`/api/admin/workspace-projects/w/${WS}`), staff).send(SOLAR);
    expect(ok.status).toBe(201);
    expect((await as(request(app).get(`/api/admin/workspace-projects/w/${WS}`), WL)).status).toBe(403);
    const audit = await col("workspaceprojectaudits").findOne({ action: "CREATED" });
    expect(audit?.actor?.kind).toBe("PLUMTRIPS_STAFF");
  });
});

describe("saving a project", () => {
  it("creates Solar Training with 3 leads; the code is upper-cased; leads are logins with name, phone, location", async () => {
    const r = await as(request(app).post(api()), WL).send(SOLAR);
    expect(r.status).toBe(201);
    const p = r.body.project;
    expect(p.code).toBe("SOL-01");
    expect(p.locations).toEqual(["India", "UAE", "US"]);
    expect(p.leads.map((l: any) => l.label)).toEqual(["Ivan India — India", "Amal Emirates — UAE", "Uma States — US"]);
    expect(p.leads[0].phone).toBe("+91 90000 00001");
    expect(p.leads[0].userId).toBe(IN.sub);
  });

  it("grants APPROVER to a lead who lacks it — member role, login roles, one audit row each — and not to one who has it", async () => {
    const r = await as(request(app).post(api()), WL).send(SOLAR);
    expect(r.body.granted.sort()).toEqual([AE.email, IN.email].sort());
    for (const w of [IN, AE]) {
      expect((await col("customermembers").findOne({ email: w.email }))?.role).toBe("APPROVER");
      expect((await col("users").findOne({ email: w.email }))?.roles).toContain("APPROVER");
    }
    const grants = await col("workspaceprojectaudits").find({ action: "APPROVER_GRANTED" }).toArray();
    expect(grants.map((g) => g.subject.email).sort()).toEqual([AE.email, IN.email].sort());
    expect(grants[0].subject.memberRoleBefore).toBe("REQUESTER");
    // Saving again grants nothing more.
    const again = await as(request(app).put(api(`/${r.body.project._id}`)), WL).send({ name: "Solar Training (2027)" });
    expect(again.body.granted).toEqual([]);
    expect(await col("workspaceprojectaudits").countDocuments({ action: "APPROVER_GRANTED" })).toBe(2);
  });

  it("refuses: an email that is no login here, another company's login, a lead twice, six leads, no lead, a duplicate code", async () => {
    const bad = await as(request(app).post(api()), WL).send({
      code: "X1",
      name: "X",
      leads: [{ email: "ghost@sn.test" }, lead(ALIEN, "UK"), lead(IN, "India"), lead(IN, "India")],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.errors.join("\n")).toMatch(/ghost@sn\.test is not an active login/);
    expect(bad.body.errors.join("\n")).toMatch(/alien@other\.test is not an active login/);
    expect(bad.body.errors.join("\n")).toMatch(/listed twice/);

    const six = await as(request(app).post(api()), WL).send({ code: "X2", name: "X", leads: [IN, AE, US, EMP, EMP2, WL].map((w) => lead(w, "IN")) });
    expect(six.body.errors).toContain("At most 5 Project Leads");
    const none = await as(request(app).post(api()), WL).send({ code: "X3", name: "X", leads: [] });
    expect(none.body.errors).toContain("Add at least one active Project Lead");

    expect((await as(request(app).post(api()), WL).send(SOLAR)).status).toBe(201);
    expect((await as(request(app).post(api()), WL).send(SOLAR)).status).toBe(409);
  });

  it("an inactive user cannot be a lead", async () => {
    await col("users").updateOne({ email: AE.email }, { $set: { status: "INACTIVE" } });
    const r = await as(request(app).post(api()), WL).send(SOLAR);
    expect(r.status).toBe(400);
    expect(r.body.errors.join()).toMatch(/ae@sn\.test is not an active login/);
  });

  it("the code cannot change; a lead can be paused; members are resolved by email; every edit is audited", async () => {
    const id = (await as(request(app).post(api()), WL).send(SOLAR)).body.project._id;
    const code = await as(request(app).put(api(`/${id}`)), WL).send({ code: "SOL-02" });
    expect(code.status).toBe(400);
    expect(code.body.errors).toContain("The code of a project cannot be changed");
    const r = await as(request(app).put(api(`/${id}`)), WL).send({
      leads: [lead(IN, "India"), { ...lead(AE, "UAE"), isActive: false }, lead(US, "US")],
      members: [EMP.email],
    });
    expect(r.status).toBe(200);
    expect(r.body.project.leads[1].isActive).toBe(false);
    expect(r.body.project.leads[0].phone).toBe("+91 90000 00001"); // kept: not in the input
    expect(r.body.project.members).toEqual([{ userId: EMP.sub, email: EMP.email, name: "Esha Employee" }]);
    const upd = await col("workspaceprojectaudits").findOne({ action: "UPDATED" });
    expect(upd?.changes.map((c: any) => c.field).sort()).toEqual(["leads", "memberUserIds"]);
  });
});

describe("the request form's options", () => {
  it("lists active projects with their active leads, never the requester; members restrict who sees a project", async () => {
    await as(request(app).post(api()), WL).send(SOLAR);
    await as(request(app).post(api()), WL).send({ code: "ONE", name: "One-lead project", leads: [lead(US, "US")] });
    await as(request(app).post(api()), WL).send({ code: "PRIV", name: "Members only", leads: [lead(US, "US")], members: [EMP2.email] });
    await as(request(app).post(api()), WL).send({ code: "OFF", name: "Closed", leads: [lead(US, "US")], isActive: false });
    const id = String((await col("workspaceprojects").findOne({ code: "SOL-01" }))!._id);
    await as(request(app).put(api(`/${id}`)), WL).send({ leads: [lead(IN, "India"), { ...lead(AE, "UAE"), isActive: false }, lead(US, "US")] });

    const emp = await projectOptionsFor(WS, { id: EMP.sub, email: EMP.email });
    expect(emp.map((o) => o.code)).toEqual(["ONE", "SOL-01"]);
    expect(emp[1].leads.map((l) => l.label)).toEqual(["Ivan India — India", "Uma States — US"]);

    // The India lead raising their own request: they are not offered as a lead.
    const ivan = await projectOptionsFor(WS, { id: IN.sub, email: IN.email });
    expect(ivan.find((o) => o.code === "SOL-01")!.leads.map((l) => l.name)).toEqual(["Uma States"]);
    // The only lead of a project: offered, flagged, no lead to pick.
    const uma = await projectOptionsFor(WS, { id: US.sub, email: US.email });
    const one = uma.find((o) => o.code === "ONE")!;
    expect(one.leads).toEqual([]);
    expect(one.requesterIsOnlyLead).toBe(true);
    // A member sees the members-only project.
    expect((await projectOptionsFor(WS, { id: EMP2.sub, email: EMP2.email })).map((o) => o.code)).toContain("PRIV");
  });

  it("a lead deactivated after saving drops out of the options", async () => {
    await as(request(app).post(api()), WL).send(SOLAR);
    await col("users").updateOne({ email: AE.email }, { $set: { status: "INACTIVE" } });
    const opts = await projectOptionsFor(WS, { id: EMP.sub, email: EMP.email });
    expect(opts[0].leads.map((l) => l.name)).toEqual(["Ivan India", "Uma States"]);
  });
});

describe("Excel import / export (keyed on Code)", () => {
  async function xlsx(rows: Record<string, string>[]) {
    const wb = new ExcelJS.Workbook();
    const sh = wb.addWorksheet("Projects");
    sh.addRow(PROJECT_COLUMNS);
    for (const r of rows) sh.addRow(PROJECT_COLUMNS.map((c) => r[c] ?? ""));
    return Buffer.from(await wb.xlsx.writeBuffer());
  }
  const upload = (path: string, buf: Buffer) => as(request(app).post(api(path)), WL).attach("file", buf, "projects.xlsx");

  it("preview writes nothing; commit creates and updates; a blank cell never clears a value", async () => {
    await as(request(app).post(api()), WL).send(SOLAR);
    const file = await xlsx([
      { Code: "SOL-01", Name: "", Locations: "", Active: "", "Lead 1 Email": "" }, // nothing given: unchanged
      { Code: "NEW-1", Name: "New project", Locations: "Dubai; Abu Dhabi", "Lead 1 Name": "Amal E.", "Lead 1 Email": AE.email, "Lead 1 Phone": "+971 5000", "Lead 1 Location": "Dubai" },
      { Code: "BAD", Name: "Bad", "Lead 1 Email": "ghost@sn.test" },
      { Code: "", Name: "No code" },
    ]);
    const pre = await upload("/import/preview", file);
    expect(pre.status).toBe(200);
    expect(pre.body.outcomes.map((o: any) => o.action)).toEqual(["update", "create", "skip", "skip"]);
    expect(await col("workspaceprojects").countDocuments()).toBe(1);

    const com = await upload("/import/commit", file);
    expect([com.body.created, com.body.updated, com.body.skipped]).toEqual([1, 1, 2]);
    const sol: any = await col("workspaceprojects").findOne({ code: "SOL-01" });
    expect(sol.name).toBe("Solar Training");
    expect(sol.leads).toHaveLength(3);
    const nw: any = await col("workspaceprojects").findOne({ code: "NEW-1" });
    expect(nw.locations).toEqual(["Dubai", "Abu Dhabi"]);
    expect(nw.leads[0]).toMatchObject({ name: "Amal E.", email: AE.email, phone: "+971 5000", location: "Dubai" });
    expect(await col("workspaceprojectaudits").countDocuments({ source: "import" })).toBe(1);
  });

  it("export → import round-trips unchanged", async () => {
    await as(request(app).post(api()), WL).send({ ...SOLAR, members: [EMP.email] });
    const exp = await as(request(app).get(api("/export?format=xlsx")), WL).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(exp.status).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(exp.body);
    const sh = wb.worksheets[0];
    expect(sh.getRow(1).values).toEqual([undefined, ...PROJECT_COLUMNS]);
    expect(sh.getRow(2).getCell(1).value).toBe("SOL-01");
    const before: any = await col("workspaceprojects").findOne({ code: "SOL-01" });
    const com = await upload("/import/commit", exp.body);
    expect(com.body.updated).toBe(1);
    const after: any = await col("workspaceprojects").findOne({ code: "SOL-01" });
    expect(after.updatedAt).toEqual(before.updatedAt); // nothing changed, nothing written
    expect(await col("workspaceprojectaudits").countDocuments({ action: "UPDATED" })).toBe(0);
  });
});
