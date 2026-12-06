// apps/backend/src/routes/workspace.travellers.selfProfile.test.ts
//
// A profile someone makes for themselves is linked to their login, in every
// role (docs/audits/request-workflow-audit.md §27):
//   - My Profile set-up (forSelf) by a Workspace Leader and by an approver:
//     claimedBy = the login, linkedMemberId = the member, Work Email = the
//     login's, traveller id = the member's; no invite; GET /me resolves;
//   - typing your own email in the Travellers tab is a self create too;
//     adding a colleague is not;
//   - one self profile per person, every role;
//   - GET /me (no profile yet) says what the role may set and the login email;
//   - PUT fills an EMPTY email once, from the linked login only;
//   - the Travel Policy import links a profile to the login its email has;
//   - link-member aligns the ids and fills the email; link-candidates lists
//     the logins and who already has a profile;
//   - the Bharat-shaped profile (unlinked, no email, its own id) is fixed by
//     "Link to login".
//
// Real: workspace.travellers + customerUsers routers, the Travel Policy
// import service, models, mongodb-memory-server. Stubbed: the travellers
// router's auth/workspace middleware (x-test-* headers), mail, S3.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { MongoMemoryServer } from "mongodb-memory-server";

vi.hoisted(() => {
  for (const [k, v] of Object.entries({
    MONGO_URI: "mongodb://127.0.0.1:1/unused",
    JWT_SECRET: "self-profile-secret",
    JWT_REFRESH_SECRET: "self-profile-refresh",
    FRONTEND_ORIGIN: "http://localhost:5173",
    AWS_REGION: "ap-south-1",
    S3_BUCKET: "test-bucket",
    GEMINI_API_KEY: "test",
    OPENAI_API_KEY: "test",
  })) process.env[k] ||= v;
  process.env.NODE_ENV = "test";
});
vi.mock("../middleware/auth.js", async (orig) => {
  const real = await orig<any>();
  const requireAuth = (req: any, res: any, next: any) => (req.headers["x-test-user"] ? next() : real.requireAuth(req, res, next));
  return { ...real, requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", () => ({ requireWorkspace: (_req: any, _res: any, next: any) => next() }));
const mail = vi.hoisted(() => ({
  sendMail: vi.fn(async () => ({ messageId: "test" })),
  invite: vi.fn(async () => undefined),
}));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: mail.sendMail }));
vi.mock("../services/email.service.js", async (orig) => ({ ...(await orig<any>()), sendEmployeeInvite: mail.invite }));
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: vi.fn(async (args: any) => ({ key: `${args.keyPrefix}/qc` })),
  getObjectBuffer: vi.fn(async () => Buffer.from("")),
}));

const { default: travellerRouter } = await import("./workspace.travellers.js");
const { default: customerUsersRouter } = await import("./customerUsers.js");
const { planImport, applyImport } = await import("../services/travelPolicy/travellerImport.js");

const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.db!.collection(n);
const HOUSE_WS = oid();
const CUST = oid();
const WS = oid();
const SECRET = process.env.JWT_SECRET!;

const app = express();
app.use(express.json());
app.use("/api/customer/users", customerUsersRouter);
app.use(
  "/api/travellers",
  (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    req.workspaceObjectId = WS;
    req.workspaceId = String(WS);
    req.workspace = { _id: WS, customerId: String(CUST), status: "ACTIVE" };
    next();
  },
  travellerRouter,
);

const superAdmin = () =>
  jwt.sign({ sub: String(oid()), email: "admin@plumtrips.com", roles: ["SUPERADMIN"], workspaceId: String(HOUSE_WS) }, SECRET, { expiresIn: "1h" });
type Role = "WORKSPACE_LEADER" | "APPROVER" | "REQUESTER";
/** A login + member through POST /customer/users (mints the member's id), then the role. */
async function login(email: string, role: Role) {
  const r = await request(app).post(`/api/customer/users?customerId=${CUST}`).set("Authorization", `Bearer ${superAdmin()}`).send({ email, role: "APPROVER" });
  if (r.status >= 300) throw new Error(`add ${email}: ${r.status} ${JSON.stringify(r.body)}`);
  if (role !== "APPROVER") await col("customermembers").updateOne({ customerId: String(CUST), email }, { $set: { role } });
  const u: any = await col("users").findOne({ email });
  const id = String(u._id);
  return { _id: id, id, sub: id, email, roles: ["CUSTOMER"], workspaceId: String(WS) };
}
const as = (who: any, method: "post" | "get" | "put" | "patch", path: string) =>
  request(app)[method](`/api/travellers${path}`).set("x-test-user", JSON.stringify(who));
const ok = (r: request.Response) => {
  if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r;
};
const member = async (email: string) => (await col("customermembers").findOne({ customerId: String(CUST), email })) as any;
const profile = async (id: any) => (await col("travellerprofiles").findOne({ _id: new mongoose.Types.ObjectId(String(id)) })) as any;

// Each case adds several logins through the real customerUsers route (~3 s).
vi.setConfig({ testTimeout: 30_000 });

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("self-profile-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await mongoose.connection.syncIndexes();
  await col("customers").insertOne({ _id: CUST, legalName: "StatusNeo Technology Consulting Pvt Ltd" } as any);
  await col("customerworkspaces").insertOne({
    _id: WS, customerId: String(CUST), companyName: "StatusNeo Technology Consulting Pvt Ltd", status: "ACTIVE", config: { features: {} },
  } as any);
});

/** The StatusNeo shape: WL ST-001, then three approvers, then a requester. */
async function statusNeo() {
  const wl = await login("wl@statusneo.qc", "WORKSPACE_LEADER"); // ST-001
  const ap = await login("ap@statusneo.qc", "APPROVER"); // ST-002
  const ap2 = await login("ap2@statusneo.qc", "APPROVER"); // ST-003
  const rq = await login("rq@statusneo.qc", "REQUESTER"); // ST-004
  mail.sendMail.mockClear();
  mail.invite.mockClear();
  return { wl, ap, ap2, rq };
}

describe("My Profile set-up links the profile, in every role", () => {
  for (const who of ["wl", "ap"] as const) {
    it(`${who === "wl" ? "Workspace Leader" : "approver"}: linked, login email, member id, no invite, /me resolves`, async () => {
      const people = await statusNeo();
      const me = people[who];
      const before = ok(await as(me, "get", "/me"));
      expect(before.body.resolved).toBe(false);
      expect(before.body.capabilities.canCreateSelf).toBe(true);
      expect(before.body.loginEmail).toBe(me.email);

      // What My Profile sends: no email (locked, shown read-only), forSelf.
      const r = ok(await as(me, "post", "/").send({ firstName: "Self", lastName: who.toUpperCase(), dob: "1990-02-03", forSelf: true }));
      const p = await profile(r.body.traveller._id);
      const m = await member(me.email);
      expect(String(p.claimedBy)).toBe(me.id);
      expect(String(p.linkedMemberId)).toBe(String(m._id));
      expect(p.email).toBe(me.email);
      expect(p.travelerId).toBe(m.travelerId);
      expect(m.travelerId).toBe(who === "wl" ? "ST-001" : "ST-002");
      expect(mail.sendMail).not.toHaveBeenCalled();
      expect(mail.invite).not.toHaveBeenCalled();

      const after = ok(await as(me, "get", "/me"));
      expect(after.body.resolved).toBe(true);
      expect(after.body.traveller.travelerId).toBe(m.travelerId);
    });
  }

  it("the server takes the login email, whatever the set-up sends", async () => {
    const { wl } = await statusNeo();
    const r = ok(await as(wl, "post", "/").send({ firstName: "Self", lastName: "Wl", email: "someone.else@statusneo.qc", forSelf: true }));
    expect((await profile(r.body.traveller._id)).email).toBe("wl@statusneo.qc");
    expect(await col("users").findOne({ email: "someone.else@statusneo.qc" })).toBeNull();
  });

  it("typing your own email in the Travellers tab is a self create; a colleague's is not", async () => {
    const { wl, ap } = await statusNeo();
    const own = ok(await as(wl, "post", "/").send({ firstName: "Own", lastName: "Wl", email: "WL@statusneo.qc" }));
    const ownP = await profile(own.body.traveller._id);
    expect(String(ownP.claimedBy)).toBe(wl.id);
    expect(ownP.travelerId).toBe("ST-001");

    const colleague = ok(await as(wl, "post", "/").send({ firstName: "Col", lastName: "League", email: "ap@statusneo.qc" }));
    const colP = await profile(colleague.body.traveller._id);
    // Linked to the colleague's existing login, not the leader's.
    expect(String(colP.claimedBy)).toBe(ap.id);
    expect(colP.travelerId).toBe("ST-002");
  });

  it("one self profile per person, every role", async () => {
    const { wl, ap, rq } = await statusNeo();
    for (const me of [wl, ap, rq]) {
      ok(await as(me, "post", "/").send({ firstName: "First", lastName: "One", forSelf: true }));
      const again = await as(me, "post", "/").send({ firstName: "Second", lastName: "One", forSelf: true });
      expect(again.status).toBe(409);
      const me2 = ok(await as(me, "get", "/me"));
      expect(me2.body.resolved).toBe(true);
    }
    // A leader can still add other people.
    ok(await as(wl, "post", "/").send({ firstName: "Guest", lastName: "Traveller" }));
  });

  it("/me says what each role may set at create: a leader may set Employee ID, a requester may not", async () => {
    const { wl, rq } = await statusNeo();
    const l = ok(await as(wl, "get", "/me")).body;
    const r = ok(await as(rq, "get", "/me")).body;
    expect(l.createEditableFields).toEqual(expect.arrayContaining(["employeeId", "departmentId", "firstName", "dob"]));
    expect(r.createEditableFields).toEqual(expect.arrayContaining(["firstName", "lastName", "dob", "passportNo"]));
    expect(r.createEditableFields).not.toContain("employeeId");
    expect(r.createEditableFields).not.toContain("email");
    expect(l.createEditableFields).not.toContain("email");
  });

  it("a requester set-up stays as before: linked, member id", async () => {
    const { rq } = await statusNeo();
    const r = ok(await as(rq, "post", "/").send({ firstName: "Re", lastName: "Quester" }));
    const p = await profile(r.body.traveller._id);
    expect(String(p.claimedBy)).toBe(rq.id);
    expect(p.travelerId).toBe("ST-004");
    expect(p.email).toBe("rq@statusneo.qc");
  });
});

describe("an empty email is filled once, from the linked login only", () => {
  it("PUT fills it on a linked profile and ignores an email in the body", async () => {
    const { wl, ap } = await statusNeo();
    const p = await col("travellerprofiles").insertOne({
      workspaceId: WS, firstName: "Ap", lastName: "Prover", travelerId: "ST-002", isActive: true, source: "MANUAL",
      claimedBy: new mongoose.Types.ObjectId(ap.id), linkedMemberId: (await member(ap.email))._id, createdBy: oid(),
    } as any);
    ok(await as(wl, "put", `/${p.insertedId}`).send({ mobile: "9999999999", email: "typed@statusneo.qc" }));
    expect((await profile(p.insertedId)).email).toBe("ap@statusneo.qc");
    // Never changed afterwards, by anyone.
    ok(await as(wl, "put", `/${p.insertedId}`).send({ email: "other@statusneo.qc" }));
    expect((await profile(p.insertedId)).email).toBe("ap@statusneo.qc");
  });

  it("an unlinked profile's empty email stays empty on PUT", async () => {
    const { wl } = await statusNeo();
    const p = await col("travellerprofiles").insertOne({
      workspaceId: WS, firstName: "Guest", lastName: "Only", travelerId: "ST-020", isActive: true, source: "MANUAL", createdBy: oid(),
    } as any);
    ok(await as(wl, "put", `/${p.insertedId}`).send({ mobile: "9999999999", email: "typed@statusneo.qc" }));
    expect((await profile(p.insertedId)).email).toBeUndefined();
  });
});

describe("Travel Policy import links to an existing login", () => {
  it("a created row with the email of an existing login is linked; a new email is not", async () => {
    const { wl, ap2 } = await statusNeo();
    const rows = [{ Name: "Ap Two", Email: "ap2@statusneo.qc" }, { Name: "Fresh Hire", Email: "fresh@statusneo.qc" }];
    const plan = await planImport(WS, rows);
    await applyImport(WS, { id: wl.id, name: "Lead", email: wl.email, kind: "CLIENT_ADMIN", roles: ["WORKSPACE_LEADER"] } as any, rows, { planId: plan.planId });
    const linked: any = await col("travellerprofiles").findOne({ workspaceId: WS, email: "ap2@statusneo.qc" });
    expect(String(linked.claimedBy)).toBe(ap2.id);
    expect(linked.travelerId).toBe("ST-003");
    const fresh: any = await col("travellerprofiles").findOne({ workspaceId: WS, email: "fresh@statusneo.qc" });
    expect(fresh.claimedBy).toBeUndefined();
    expect(await col("users").findOne({ email: "fresh@statusneo.qc" })).toBeNull();
    expect(mail.sendMail).not.toHaveBeenCalled();
  });

  it("an update that fills an empty email links it too", async () => {
    const { wl, ap2 } = await statusNeo();
    await col("travellerprofiles").insertOne({
      workspaceId: WS, firstName: "Ap", lastName: "Two", employeeId: "E2", travelerId: "ST-003", isActive: true, source: "MANUAL", createdBy: oid(),
    } as any);
    const rows = [{ "Employee ID": "E2", Name: "Ap Two", Email: "ap2@statusneo.qc" }];
    const plan = await planImport(WS, rows);
    await applyImport(WS, { id: wl.id, name: "Lead", email: wl.email, kind: "CLIENT_ADMIN", roles: ["WORKSPACE_LEADER"] } as any, rows, { planId: plan.planId });
    const p: any = await col("travellerprofiles").findOne({ workspaceId: WS, employeeId: "E2" });
    expect(p.email).toBe("ap2@statusneo.qc");
    expect(String(p.claimedBy)).toBe(ap2.id);
  });
});

describe("Link to login", () => {
  it("the Bharat shape: unlinked, no email, its own id → linked, login email, the member's id", async () => {
    const { wl } = await statusNeo();
    // What the pre-fix set-up left behind on prod (ST-012 next to member ST-001).
    const p = await col("travellerprofiles").insertOne({
      workspaceId: WS, firstName: "Wl", lastName: "Leader", dob: "1990-01-01", travelerId: "ST-012", isActive: true, source: "MANUAL",
      createdBy: new mongoose.Types.ObjectId(wl.id),
    } as any);
    const list = ok(await as(wl, "get", "/")).body;
    expect(list.capabilities.canLinkLogin).toBe(true);
    expect(list.travellers.find((t: any) => String(t._id) === String(p.insertedId)).isLinked).toBe(false);

    const cands = ok(await as(wl, "get", "/link-candidates")).body.candidates;
    const mine = cands.find((c: any) => c.email === "wl@statusneo.qc");
    expect(mine).toMatchObject({ travelerId: "ST-001", hasProfile: false });

    ok(await as(wl, "patch", `/${p.insertedId}/link-member`).send({ memberId: mine.memberId }));
    const after = await profile(p.insertedId);
    expect(String(after.claimedBy)).toBe(wl.id);
    expect(after.email).toBe("wl@statusneo.qc");
    expect(after.travelerId).toBe("ST-001");
    expect(ok(await as(wl, "get", "/me")).body.resolved).toBe(true);

    const again = ok(await as(wl, "get", "/link-candidates")).body.candidates;
    expect(again.find((c: any) => c.email === "wl@statusneo.qc").hasProfile).toBe(true);
    expect(ok(await as(wl, "get", "/")).body.travellers[0].isLinked).toBe(true);
  });

  it("keeps the profile's id when another profile already holds the member's", async () => {
    const { wl, ap } = await statusNeo();
    await col("travellerprofiles").insertOne({ workspaceId: WS, firstName: "Holds", lastName: "It", travelerId: "ST-002", isActive: true, source: "MANUAL", createdBy: oid() } as any);
    const p = await col("travellerprofiles").insertOne({ workspaceId: WS, firstName: "Ap", lastName: "Prover", travelerId: "ST-030", isActive: true, source: "MANUAL", createdBy: oid() } as any);
    ok(await as(wl, "patch", `/${p.insertedId}/link-member`).send({ memberId: String((await member(ap.email))._id) }));
    const after = await profile(p.insertedId);
    expect(after.travelerId).toBe("ST-030");
    expect(String(after.claimedBy)).toBe(ap.id);
  });

  it("approvers and requesters cannot link, and do not see the control", async () => {
    const { ap, rq, wl } = await statusNeo();
    const p = await col("travellerprofiles").insertOne({ workspaceId: WS, firstName: "X", lastName: "Y", travelerId: "ST-040", isActive: true, source: "MANUAL", createdBy: oid() } as any);
    for (const who of [ap, rq]) {
      expect(ok(await as(who, "get", "/")).body.capabilities.canLinkLogin).toBe(false);
      expect((await as(who, "get", "/link-candidates")).status).toBe(403);
      expect((await as(who, "patch", `/${p.insertedId}/link-member`).send({ memberId: String((await member(wl.email))._id) })).status).toBe(403);
    }
  });
});

describe("Travellers list: what the Columns picker shows", () => {
  it("reporting manager, department, designation and project lead by name, linked flag, never the ids", async () => {
    const { wl, ap, rq } = await statusNeo();
    const dept = await col("departments").insertOne({ workspaceId: WS, name: "Zoho Testing", isActive: true } as any);
    const desig = await col("designations").insertOne({ workspaceId: WS, name: "Analyst", isActive: true } as any);
    await col("users").updateOne({ email: ap.email }, { $set: { name: "Ap Prover", workspaceId: WS } });
    await col("users").updateOne({ email: wl.email }, { $set: { name: "Wl Leader", workspaceId: WS } });
    // Someone else's workspace: never named here.
    const outsider = oid();
    await col("users").insertOne({ _id: outsider, email: "x@other.qc", name: "Out Sider", workspaceId: oid() } as any);
    await col("travellerprofiles").insertMany([
      {
        workspaceId: WS, firstName: "Re", lastName: "Quester", travelerId: "ST-004", isActive: true, source: "MANUAL", createdBy: oid(),
        claimedBy: new mongoose.Types.ObjectId(rq.id), departmentId: dept.insertedId, designationId: desig.insertedId,
        reportingManagerId: new mongoose.Types.ObjectId(ap.id), projectLeadId: new mongoose.Types.ObjectId(wl.id),
        employeeId: "PMS001", gender: "Female", passportExpiry: "2031-01-01", costCenterId: "CC-9", workLocation: "Gurugram", homeAirport: "DEL",
      },
      {
        workspaceId: WS, firstName: "Un", lastName: "Linked", travelerId: "ST-050", isActive: true, source: "MANUAL", createdBy: oid(),
        reportingManagerId: outsider,
      },
    ] as any[]);
    const body = ok(await as(wl, "get", "/")).body;
    const [linked, unlinked] = [body.travellers.find((t: any) => t.travelerId === "ST-004"), body.travellers.find((t: any) => t.travelerId === "ST-050")];
    expect(linked).toMatchObject({
      isLinked: true, reportingManagerName: "Ap Prover", departmentName: "Zoho Testing", designationName: "Analyst", projectLeadName: "Wl Leader",
      employeeId: "PMS001", gender: "Female", passportExpiry: "2031-01-01", costCenterId: "CC-9", workLocation: "Gurugram", homeAirport: "DEL",
    });
    expect(unlinked).toMatchObject({ isLinked: false, reportingManagerName: null });
    for (const t of body.travellers) {
      for (const k of ["reportingManagerId", "projectLeadId", "designationId", "claimedBy", "linkedMemberId", "passportNo"]) expect(t).not.toHaveProperty(k);
    }
    // A profile with a project lead offers the Project Lead column.
    expect(body.capabilities.showProjectLead).toBe(true);
  });

  it("no project lead anywhere and no workflow step: the column is not offered", async () => {
    const { wl } = await statusNeo();
    await col("travellerprofiles").insertOne({ workspaceId: WS, firstName: "A", lastName: "B", travelerId: "ST-060", isActive: true, source: "MANUAL", createdBy: oid() } as any);
    expect(ok(await as(wl, "get", "/")).body.capabilities.showProjectLead).toBe(false);
  });
});
