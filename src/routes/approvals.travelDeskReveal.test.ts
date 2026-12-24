// apps/backend/src/routes/approvals.travelDeskReveal.test.ts
//
// The client travel desk's audited "Show" (POST
// /api/approvals/requests/:id/travel-desk/passport-reveal) and the inbox's
// "Booked by our desk" rows: who may, on which request and row, until when
// (services/travelDeskReveal.ts), and the audit written before any value
// (services/requestReveal.ts). Harness from approvals.workspaceProjects.test.ts:
// real approvals router, decisions, workflow engine; stubbed auth, workspace
// (from headers) and the mail transport. Made-up values only.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "jwt-secret-for-tests",
  JWT_REFRESH_SECRET: "refresh-secret-for-tests",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
})) process.env[k] ||= v;

const { mails } = vi.hoisted(() => ({ mails: [] as any[] }));

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: async (req: any, res: any, next: any) => {
    const { default: mg } = await import("mongoose");
    const id = String(req.headers["x-test-ws"] || "");
    const ws = await mg.connection.db!.collection("customerworkspaces").findOne({ _id: new mg.Types.ObjectId(id) });
    if (!ws) return res.status(403).json({ error: "no workspace" });
    req.workspace = ws;
    req.workspaceObjectId = ws._id;
    req.workspaceId = String(ws._id);
    next();
  },
}));
vi.mock("../utils/mailer.js", async (orig) => ({
  ...(await orig<any>()),
  sendMail: async (m: any) => {
    mails.push(m);
    return { messageId: "test" };
  },
}));
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../services/documentExtraction.service.js", async (orig) => ({ ...(await orig<any>()), enqueueExtraction: async () => undefined }));
vi.mock("../services/location.service.js", async (orig) => ({ ...(await orig<any>()), resolveActorFromRequest: async () => null }));
vi.mock("../services/tbo.flight.service.js", async (orig) => {
  const { vi: v } = await import("vitest");
  return { ...(await orig<any>()), searchFlights: v.fn() };
});
vi.mock("../services/tbo.hotel.search.service.js", async (orig) => {
  const { vi: v } = await import("vitest");
  return { ...(await orig<any>()), searchHotels: v.fn() };
});

const { default: approvalsRouter } = await import("./approvals.js");
const { saveWorkflowDraft, publishWorkflowDraft } = await import("../services/approvalWorkflow/store.js");
const { sanitizeWorkflowConfig, WorkflowConfigError } = await import("../services/approvalWorkflow/config.js");
const { buildWorkflowSnapshot } = await import("../services/approvalWorkflow/engine.js");

const { default: manualBookingsRouter } = await import("./manualBookings.js");
const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");

const app = express();
app.use(express.json());
app.use("/api/approvals", approvalsRouter);
app.use("/api/admin/manual-bookings", (req: any, _res, next) => {
  req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
  req.user._id = req.user.sub;
  req.workspace = { customerId: "PLUMTRIPS-HOUSE" };
  req.workspaceObjectId = HOUSE;
  req.permissionScope = "ALL";
  next();
}, manualBookingsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const SN = String(oid()); // the workspace's Customer _id
const DEPT = oid();
const SOLAR = oid();
const ONE = oid();
const PRIV = oid();

type Who = { sub: string; email: string; name: string; roles: string[] };
const who = (email: string, name: string, roles = ["CUSTOMER", "REQUESTER"]): Who => ({ sub: String(oid()), email, name, roles });
const EMP = who("emp@sn.test", "Esha Employee");
const IN = who("in@sn.test", "Ivan India", ["CUSTOMER", "APPROVER"]);
const AE = who("ae@sn.test", "Amal Emirates", ["CUSTOMER", "APPROVER"]);
const US = who("us@sn.test", "Uma States", ["CUSTOMER", "APPROVER"]);
const PLP = who("plp@sn.test", "Paul Profilelead", ["CUSTOMER", "APPROVER"]);
const RM = who("rm@sn.test", "Mira Manager");
const DEF = who("bharat@sn.test", "Bharat Default", ["CUSTOMER", "APPROVER"]);
const WL = who("wl@sn.test", "Lata Leader", ["CUSTOMER", "WORKSPACE_LEADER"]);
const TA = who("ta@sn.test", "Tara Admin");
const OTHER = who("other@sn.test", "Omar Other");
const PEOPLE = [EMP, IN, AE, US, PLP, RM, DEF, WL, TA, OTHER];
const oidOf = (w: Who) => new mongoose.Types.ObjectId(w.sub);

const as = (r: request.Test, w: Who) =>
  r
    .set("x-test-user", JSON.stringify({ sub: w.sub, _id: w.sub, email: w.email, name: w.name, roles: w.roles, workspaceId: String(WS) }))
    .set("x-test-ws", String(WS));
const flight = {
  type: "flight", title: "BLR → DXB", qty: 1, price: 0,
  meta: { origin: "BLR", destination: "DXB", tripType: "oneway", departDate: "2027-03-12", travellers: [{ kind: "manual", firstName: "Asha", lastName: "Rao" }] },
};
const submit = (w: Who = EMP, project?: any) =>
  as(request(app).post("/api/approvals/requests"), w).send({ cartItems: [flight], purpose: { code: "Training" }, ...(project ? { project } : {}) });
const context = (w: Who = EMP, q = "") => as(request(app).get(`/api/approvals/request-context${q}`), w);
const getReq = async (id: any) => (await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) })) as any;
const step = (ar: any, key: string) => ar.workflow.steps.find((s: any) => s.key === key);

/** The §8 shape: the RM watches (view-only), the project lead chosen on the form approves. */
const PROJ_CFG = {
  enabled: true,
  template: "CUSTOM",
  requestOnlyMode: true,
  purpose: { required: true, options: ["Training", "Other"] },
  project: { mode: "REQUIRED" },
  completion: "ALL_SERVICES_BOOKED",
  leadersMayDecide: "OVERRIDE_WITH_REASON",
  steps: [
    { key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", fallback: "SKIP" },
    {
      key: "pl", label: "Project lead approval", type: "PROJECT_LEAD", role: "APPROVER",
      leadSource: "REQUEST_THEN_PROFILE", fallback: "DEFAULT_APPROVER", selfRule: "NEXT_IN_LINE",
    },
  ],
  email: { travelAdminEmails: [TA.email], sender: { level: "A", mode: "ACTOR", displayName: "StatusNeo Travel via Plumtrips" } },
  travelDesk: { enabled: true, adminEmails: [TA.email] },
};
const actor = { id: "", name: "test", email: "", kind: "SCRIPT" as const, roles: [] };
async function publish(cfg: any = PROJ_CFG) {
  await saveWorkflowDraft({ workspaceId: WS, config: cfg, actor });
  await publishWorkflowDraft({ workspaceId: WS, actor, changeSummary: "test" });
}
const leadRow = (w: Who, location: string, over: any = {}) => ({ userId: oidOf(w), name: w.name, email: w.email, phone: "", location, isActive: true, ...over });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("approval-desk-reveal-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  mails.length = 0;
  await col("customerworkspaces").insertOne({
    _id: WS, customerId: SN, name: "StatusNeo", companyName: "StatusNeo", status: "ACTIVE", defaultApproverEmails: [DEF.email],
    config: { travelFlow: "APPROVAL_DIRECT", features: { approvalDirectEnabled: true } },
  } as any);
  await col("users").insertMany(
    PEOPLE.map((p) => ({ _id: oidOf(p), workspaceId: WS, customerId: SN, email: p.email, firstName: p.name.split(" ")[0], lastName: p.name.split(" ")[1], roles: p.roles, status: "ACTIVE" })) as any[],
  );
  await col("customermembers").insertMany(
    PEOPLE.map((p) => ({
      customerId: SN, workspaceId: WS, email: p.email, userId: p.sub, isActive: true,
      role: p.roles.includes("WORKSPACE_LEADER") ? "WORKSPACE_LEADER" : p.roles.includes("APPROVER") ? "APPROVER" : "REQUESTER",
    })) as any[],
  );
  await col("workspacememberships").insertMany(
    PEOPLE.map((p) => ({ userId: oidOf(p), workspaceId: WS, customerId: SN, kind: "CUSTOMER", roles: p.roles, status: "ACTIVE", isDefault: true })) as any[],
  );
  await col("departments").insertOne({ _id: DEPT, workspaceId: WS, name: "Engineering", isActive: true } as any);
  const profile = (w: Who, over: any = {}) => ({
    workspaceId: WS, firstName: w.name.split(" ")[0], lastName: w.name.split(" ")[1], email: w.email, isActive: true,
    claimedBy: oidOf(w), departmentId: DEPT, reportingManagerId: oidOf(RM), ...over,
  });
  await col("travellerprofiles").insertMany([profile(EMP, { projectLeadId: oidOf(PLP) }), profile(IN), profile(US), profile(OTHER)] as any[]);
  await col("workspaceprojects").insertMany([
    { _id: SOLAR, workspaceId: WS, code: "SOL-01", name: "Solar Training", locations: ["India", "UAE", "US"], isActive: true, memberUserIds: [], leads: [leadRow(IN, "India"), leadRow(AE, "UAE"), leadRow(US, "US")] },
    { _id: ONE, workspaceId: WS, code: "ONE", name: "One-lead project", locations: ["US"], isActive: true, memberUserIds: [], leads: [leadRow(US, "US")] },
    { _id: PRIV, workspaceId: WS, code: "PRIV", name: "Members only", locations: [], isActive: true, memberUserIds: [oidOf(OTHER)], leads: [leadRow(AE, "UAE")] },
  ] as any[]);
  await publish();
});


/* ─────────────── the travel desk's audited "Show" (made-up values only) ─────────────── */

const { default: IdentityAccessLog } = await import("../models/IdentityAccessLog.js");
const { default: ApprovalRequestModel } = await import("../models/ApprovalRequest.js");

const SELF_PP = "Z1234567", SELF_DOB = "1990-04-12";
const ASHA_PP = "K7654321", ASHA_DOB = "1985-05-05";
const KIRAN_PP = "H7777777", KIRAN_DOB = "1992-02-02";
/** An IST day relative to today, YYYY-MM-DD. */
const istDay = (n: number) => new Date(Date.now() + 330 * 60_000 + n * 86_400_000).toISOString().slice(0, 10);
const manual = (first: string, last: string, pp: string, dob: string, over: any = {}) => ({
  kind: "manual", firstName: first, lastName: last, gender: "Female", nationality: "Indian", dob, passportNumber: pp, passportExpiry: "2031-01-01", ...over,
});
const intlFlight = (travellers: any[], meta: any = {}) => ({
  type: "flight", title: "BLR → DXB", qty: 1, price: 0,
  meta: { origin: "BLR", destination: "DXB", tripType: "oneway", departDate: istDay(40), travelScope: "international", travellers, ...meta },
});
const reveal = (w: Who, id: any, itemIndex: number, travellerIndex: number) =>
  as(request(app).post(`/api/approvals/requests/${id}/travel-desk/passport-reveal`), w).send({ itemIndex, travellerIndex });
const setReq = (id: any, set: any) => col("approvalrequests").updateOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { $set: set });

async function selfProfileWithIdentity() {
  await col("travellerprofiles").updateOne(
    { claimedBy: oidOf(EMP) },
    { $set: { dob: SELF_DOB, passportNo: SELF_PP, passportExpiry: "2031-01-01", nationality: "Indian", phone: "+910000000001", gender: "F" } },
  );
}
/** EMP raises (project lead AE chosen on the form), AE approves: the request is at TA's desk. */
async function atDesk(items: any[]) {
  await selfProfileWithIdentity();
  const sub = await as(request(app).post("/api/approvals/requests"), EMP).send({ cartItems: items, purpose: { code: "Training" }, project: { projectId: String(SOLAR), leadUserId: AE.sub } });
  expect(sub.status).toBe(200);
  const id = sub.body.request._id;
  const ok = await as(request(app).put(`/api/approvals/requests/${id}/action`), AE).send({ action: "approved" });
  expect(ok.status).toBe(200);
  const ar = await getReq(id);
  expect(ar.adminState).toBe("client_desk");
  return id;
}
const bookedByUs = (id: any) => as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA).field("reference", "PNR123");

describe("travel desk audited Show — allowed", () => {
  it("at the desk: one traveller per click, full passport + DOB from the request, audited first", async () => {
    const id = await atDesk([intlFlight([{ kind: "self" }, manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    // The request itself stays masked for the desk (the button is the only way).
    const view = await as(request(app).get(`/api/approvals/requests/${id}`), TA);
    expect(JSON.stringify(view.body)).not.toContain(ASHA_PP);
    expect(JSON.stringify(view.body)).not.toContain(ASHA_DOB);

    const r = await reveal(TA, id, 0, 1);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, passportNumber: ASHA_PP, dob: ASHA_DOB, travellerName: "Asha Rao" });
    expect(r.headers["cache-control"]).toMatch(/no-store/);
    // Profile traveller (the requester, rebuilt from their profile).
    const s = await reveal(TA, id, 0, 0);
    expect(s.body).toMatchObject({ ok: true, passportNumber: SELF_PP, dob: SELF_DOB });

    const doc: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(doc.passportReveals).toHaveLength(2);
    expect(doc.passportReveals[0]).toMatchObject({ via: "TRAVEL_DESK", byEmail: TA.email, byUserId: TA.sub, itemIndex: 0, travellerIndex: 1, travellerName: "Asha Rao", fields: ["passportNumber", "dob"] });
    const logs = await col("identityaccesslogs").find({ subjectId: String(id) }).toArray();
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({ actorEmail: TA.email, basis: "AUDITED_REVEAL", subjectType: "APPROVAL_REQUEST", contextId: "item:0/traveller:1", fields: ["passportNumber", "dob"] });
    // The audit rows hold names of fields, never the values.
    expect(JSON.stringify(logs)).not.toContain(ASHA_PP);
    expect(JSON.stringify(doc.passportReveals)).not.toContain(ASHA_PP);
  }, 60_000);

  it("after Booked by us, until the day after the trip's last date (IST); a one-way trip uses its date", async () => {
    const id = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    const b = await bookedByUs(id);
    expect(b.status).toBe(200);
    expect((await getReq(id)).meta.travelDesk.state).toBe("BOOKED");
    expect((await reveal(TA, id, 0, 0)).body.passportNumber).toBe(ASHA_PP);
    // One-way, flown yesterday: today is the last allowed day.
    await setReq(id, { "cartItems.0.meta.departDate": istDay(-1) });
    expect((await reveal(TA, id, 0, 0)).status).toBe(200);
    // Flown two days ago: the day after its last date has passed.
    await setReq(id, { "cartItems.0.meta.departDate": istDay(-2) });
    const late = await reveal(TA, id, 0, 0);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("TRIP_ENDED");
    expect(late.body.passportNumber).toBeUndefined();
    // Round trip: the return date counts.
    await setReq(id, { "cartItems.0.meta.tripType": "roundtrip", "cartItems.0.meta.departDate": istDay(-9), "cartItems.0.meta.returnDate": istDay(-1) });
    expect((await reveal(TA, id, 0, 0)).status).toBe(200);
  }, 60_000);

  it("a request back at the client desk after going to Plumtrips is allowed again (state, not history)", async () => {
    const id = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    const sent = await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({});
    expect(sent.status).toBe(200);
    const r = await reveal(TA, id, 0, 0);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("WITH_PLUMTRIPS");
    // No hand-back feature exists: set the state directly.
    await setReq(id, { status: "approved", adminState: "client_desk", "meta.travelDesk.state": "WAITING" });
    expect((await reveal(TA, id, 0, 0)).body.passportNumber).toBe(ASHA_PP);
  }, 60_000);

  it("two travellers with the same name: each row gives its own values", async () => {
    const id = await atDesk([intlFlight([manual("Ravi", "Kumar", "R1111111", "1980-01-01"), manual("Ravi", "Kumar", "R2222222", "2001-01-01", { gender: "Male" })])]);
    expect((await reveal(TA, id, 0, 0)).body).toMatchObject({ passportNumber: "R1111111", dob: "1980-01-01" });
    expect((await reveal(TA, id, 0, 1)).body).toMatchObject({ passportNumber: "R2222222", dob: "2001-01-01" });
  }, 60_000);

  it("a missing passport number is said so — never filled in from another row or a profile", async () => {
    const id = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    // A traveller with the same name and no passport on the request.
    await setReq(id, { "cartItems.0.meta.travellers.1": { kind: "manual", travellerId: "t-other", firstName: "Asha", lastName: "Rao", dob: "1999-09-09" } });
    const r = await reveal(TA, id, 0, 1);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, passportNumber: null, dob: "1999-09-09", passportMissing: true });
    expect(r.body.message).toMatch(/no passport number/i);
    expect(JSON.stringify(r.body)).not.toContain(ASHA_PP);
    // Nothing at all: refused with a clear message.
    await setReq(id, { "cartItems.0.meta.travellers.1.dob": "" });
    const none = await reveal(TA, id, 0, 1);
    expect(none.status).toBe(404);
    expect(none.body.error).toMatch(/no passport number or date of birth/i);
  }, 60_000);
});

describe("travel desk audited Show — refused", () => {
  const code = async (w: Who, id: any, i = 0, j = 0) => {
    const r = await reveal(w, id, i, j);
    expect(r.body.passportNumber).toBeUndefined();
    expect(r.body.dob).toBeUndefined();
    expect(JSON.stringify(r.body)).not.toContain(ASHA_PP);
    return [r.status, r.body.code];
  };
  const raise = async () => {
    await selfProfileWithIdentity();
    const sub = await as(request(app).post("/api/approvals/requests"), EMP).send({ cartItems: [intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])], purpose: { code: "Training" }, project: { projectId: String(SOLAR), leadUserId: AE.sub } });
    return sub.body.request._id;
  };

  it("before approval, declined, withdrawn, cancelled", async () => {
    const id = await raise();
    expect(await code(TA, id)).toEqual([409, "NOT_APPROVED"]);
    const d = await as(request(app).put(`/api/approvals/requests/${id}/action`), AE).send({ action: "declined", comment: "Not this quarter" });
    expect(d.status).toBe(200);
    expect(await code(TA, id)).toEqual([409, "DECLINED"]);

    const w = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    await setReq(w, { "meta.revoked": true, "meta.travelDesk.state": "WITHDRAWN" });
    expect(await code(TA, w)).toEqual([409, "WITHDRAWN"]);

    const c = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    expect((await bookedByUs(c)).status).toBe(200);
    await setReq(c, { adminState: "cancelled", stage: "BOOKING_CANCELLED" });
    expect(await code(TA, c)).toEqual([409, "CANCELLED"]);
  }, 90_000);

  it("project lead, watcher, requester, leader and strangers not on the desk list; the lead still sees masks and approved", async () => {
    const id = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    for (const w of [AE, RM, EMP, WL, OTHER, DEF]) expect(await code(w, id)).toEqual([403, "NOT_ON_TRAVEL_DESK"]);
    const lead = await as(request(app).get(`/api/approvals/requests/${id}`), AE);
    expect(lead.status).toBe(200);
    expect(JSON.stringify(lead.body)).not.toContain(ASHA_PP);
    expect(JSON.stringify(lead.body)).not.toContain(ASHA_DOB);
    expect((await getReq(id)).status).toBe("approved");
  }, 60_000);

  it("removed from the live desk list, or deactivated: refused at the next click", async () => {
    const id = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    expect((await reveal(TA, id, 0, 0)).status).toBe(200);
    await col("workspacetraveldesks").insertOne({ workspaceId: WS, people: [{ email: OTHER.email, name: OTHER.name }], rev: 5 } as any);
    expect(await code(TA, id)).toEqual([403, "NOT_ON_TRAVEL_DESK"]);
    await col("workspacetraveldesks").updateOne({ workspaceId: WS }, { $set: { people: [{ email: TA.email, name: TA.name }], rev: 6 } });
    expect((await reveal(TA, id, 0, 0)).status).toBe(200);
    await col("users").updateOne({ _id: oidOf(TA) }, { $set: { status: "INACTIVE" } });
    expect(await code(TA, id)).toEqual([403, "NOT_ON_TRAVEL_DESK"]);
    await col("users").updateOne({ _id: oidOf(TA) }, { $set: { status: "ACTIVE" } });
    await col("customermembers").updateOne({ email: TA.email }, { $set: { isActive: false } });
    await col("workspacememberships").updateOne({ userId: oidOf(TA) }, { $set: { status: "SUSPENDED" } });
    expect(await code(TA, id)).toEqual([403, "NOT_ON_TRAVEL_DESK"]);
  }, 60_000);

  it("another company: its own desk admin gets nothing from this request", async () => {
    const id = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    const WS2 = oid();
    await col("customerworkspaces").insertOne({ _id: WS2, customerId: String(oid()), name: "Beta", status: "ACTIVE", config: { travelFlow: "APPROVAL_DIRECT", features: { approvalDirectEnabled: true } } } as any);
    const r = await request(app)
      .post(`/api/approvals/requests/${id}/travel-desk/passport-reveal`)
      .set("x-test-user", JSON.stringify({ sub: TA.sub, email: TA.email, name: TA.name, roles: TA.roles, workspaceId: String(WS2) }))
      .set("x-test-ws", String(WS2))
      .send({ itemIndex: 0, travellerIndex: 0 });
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain(ASHA_PP);
  }, 60_000);

  it("a failed audit write returns no values (either row)", async () => {
    const id = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    const spy = vi.spyOn(IdentityAccessLog, "insertMany").mockRejectedValueOnce(new Error("disk full"));
    const r = await reveal(TA, id, 0, 0);
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ error: "Could not record the reveal", code: "AUDIT_FAILED" });
    const spy2 = vi.spyOn(ApprovalRequestModel, "updateOne").mockResolvedValueOnce({ modifiedCount: 0 } as any);
    const r2 = await reveal(TA, id, 0, 0);
    spy2.mockRestore();
    expect(r2.status).toBe(500);
    expect(JSON.stringify(r2.body)).not.toContain(ASHA_PP);
  }, 60_000);

  it("bad input: no row, bad indexes, bad id", async () => {
    const id = await atDesk([intlFlight([manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    expect((await reveal(TA, id, 0, 5)).status).toBe(404);
    expect((await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/passport-reveal`), TA).send({})).status).toBe(400);
    expect((await as(request(app).post(`/api/approvals/requests/nope/travel-desk/passport-reveal`), TA).send({ itemIndex: 0, travellerIndex: 0 })).status).toBe(400);
  }, 60_000);
});

describe("travel desk audited Show — split requests", () => {
  /** Flight [self, Asha] + hotel [self, Kiran]; the desk books the hotel itself and sends the flight. */
  async function split(hotelOver: any = {}) {
    const id = await atDesk([intlFlight([{ kind: "self" }, manual("Asha", "Rao", ASHA_PP, ASHA_DOB)])]);
    const ar = await getReq(id);
    const self = ar.cartItems[0].meta.travellers[0];
    const hotel = {
      type: "hotel", title: "Dubai hotel", qty: 1, price: 0, itemKey: "h1",
      meta: { city: "Dubai", checkIn: istDay(41), checkOut: istDay(44), travellers: [self, manual("Kiran", "Das", KIRAN_PP, KIRAN_DOB, { travellerId: "t-kiran" })], ...hotelOver },
    };
    await setReq(id, { "cartItems.1": hotel, "workflow.travelDesk.options": { split: true } });
    const flightKey = ar.cartItems[0].itemKey || "i0";
    const s = await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/split`), TA)
      .field("items", JSON.stringify([{ key: flightKey, choice: "send" }, { key: "h1", choice: "booked", reference: "HTL-1" }]))
      .field("fileKeys", "[]");
    expect(s.status).toBe(200);
    const after = await getReq(id);
    expect(after.meta.travelDesk.state).toBe("SENT");
    expect(after.meta.services.h1.status).toBe("CLIENT_BOOKED");
    return id;
  }

  it("the desk's own travellers are allowed; one only on the Plumtrips part is refused", async () => {
    const id = await split();
    expect((await reveal(TA, id, 1, 1)).body).toMatchObject({ passportNumber: KIRAN_PP, dob: KIRAN_DOB });
    const asha = await reveal(TA, id, 0, 1);
    expect(asha.status).toBe(403);
    expect(asha.body.code).toBe("NOT_ON_DESK_SERVICE");
    expect(JSON.stringify(asha.body)).not.toContain(ASHA_PP);
    // The requester is on both parts: their flight row resolves to the hotel row (same travellerId, never by name).
    const self = await reveal(TA, id, 0, 0);
    expect(self.body).toMatchObject({ passportNumber: SELF_PP });
    const doc: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(doc.passportReveals.at(-1)).toMatchObject({ itemIndex: 1, travellerIndex: 0 });
  }, 90_000);

  it("the desk's part ended while the Plumtrips part still runs: refused; last allowed day vs the day after", async () => {
    const id = await split();
    await setReq(id, { "cartItems.1.meta.checkIn": istDay(-3), "cartItems.1.meta.checkOut": istDay(-1) });
    expect((await reveal(TA, id, 1, 1)).status).toBe(200);
    await setReq(id, { "cartItems.1.meta.checkIn": istDay(-4), "cartItems.1.meta.checkOut": istDay(-2) });
    const r = await reveal(TA, id, 1, 1);
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("TRIP_ENDED");
    expect((await getReq(id)).cartItems[0].meta.departDate >= istDay(0)).toBe(true);
  }, 90_000);

  it("a desk service with no usable date, a cancelled one, or no recorded booker: refused", async () => {
    const id = await split();
    await setReq(id, { "cartItems.1.meta.checkIn": "", "cartItems.1.meta.checkOut": "" });
    const nd = await reveal(TA, id, 1, 1);
    expect([nd.status, nd.body.code]).toEqual([409, "NO_TRIP_DATE"]);
    expect(nd.body.error).toMatch(/no travel date/i);
    await setReq(id, { "cartItems.1.meta.checkIn": istDay(41), "cartItems.1.meta.checkOut": istDay(44), "meta.services.h1.status": "CANCELLED" });
    expect((await reveal(TA, id, 1, 1)).status).toBe(409);
    await setReq(id, { "meta.services.h1.status": "CLIENT_BOOKED", "meta.services.h1.by": {} });
    expect((await reveal(TA, id, 1, 1)).status).toBe(409);
  }, 90_000);

  it("a desk service with no traveller list counts for every traveller on the request", async () => {
    const id = await split();
    await setReq(id, { "cartItems.1.meta.travellers": [] });
    expect((await reveal(TA, id, 0, 1)).body).toMatchObject({ passportNumber: ASHA_PP });
  }, 90_000);

  it("the inbox lists it under Booked by our desk while Show is open, and not after", async () => {
    const id = await split();
    const rows = async () => (await as(request(app).get(`/api/approvals/requests/inbox?view=all`), TA)).body.rows || [];
    const row = (await rows()).find((r: any) => String(r._id) === String(id));
    expect(row).toMatchObject({ _bucket: "desk_booked", _deskBooked: true });
    expect(JSON.stringify(row)).not.toContain(KIRAN_PP);
    await setReq(id, { "cartItems.1.meta.checkIn": istDay(-6), "cartItems.1.meta.checkOut": istDay(-5) });
    expect((await rows()).some((r: any) => String(r._id) === String(id))).toBe(false);
  }, 90_000);
});
