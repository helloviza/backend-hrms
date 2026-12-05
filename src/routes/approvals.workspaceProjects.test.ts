// apps/backend/src/routes/approvals.workspaceProjects.test.ts
//
// Workspace projects on the approval request (docs/audits/cstep-config-audit.md §8):
//   P2  the form's options and approver preview (request-context), the submit
//       check (project + lead), the PROJECT_LEAD step routed to the chosen
//       lead (leadSource REQUEST_THEN_PROFILE) with its fallbacks, the
//       snapshot on the request, the config rules.
// (Later pieces add their blocks below.)
//
// Real: approvals router, decisions, workflow engine, email map / dispatch /
// templates, outbox. Stubbed: auth (user from a header), requireWorkspace
// (workspace from a header), the mail transport.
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
  await mongoose.connect(mongod.getUri("approval-projects-test"));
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

/* ───────────────────────── P2 ───────────────────────── */

describe("P2 config rules", () => {
  it("leadSource defaults to PROFILE and project.mode to OFF (StatusNeo v1 / v2 untouched)", () => {
    const c = sanitizeWorkflowConfig({ ...PROJ_CFG, project: undefined, steps: [{ key: "pl", label: "PL", type: "PROJECT_LEAD", role: "APPROVER" }] });
    expect(c.project).toEqual({ mode: "OFF" });
    expect(c.steps[0].leadSource).toBe("PROFILE");
  });

  it("refuses a request-sourced lead with projects OFF, and leadSource on another step type", () => {
    expect(() => sanitizeWorkflowConfig({ ...PROJ_CFG, project: { mode: "OFF" } })).toThrow(/form must ask for a project/);
    expect(() =>
      sanitizeWorkflowConfig({ ...PROJ_CFG, steps: [{ key: "d", label: "D", type: "DEFAULT_APPROVER", role: "APPROVER", leadSource: "REQUEST_THEN_PROFILE" }] }),
    ).toThrow(WorkflowConfigError);
  });
});

describe("P2 the request form (request-context)", () => {
  it("offers the requester's projects with their leads as Name — Location; never the requester; members only for members", async () => {
    const r = await context();
    expect(r.body.workflow.project.mode).toBe("REQUIRED");
    const opts = r.body.workflow.project.options;
    expect(opts.map((o: any) => o.code)).toEqual(["ONE", "SOL-01"]);
    expect(opts[1].leads.map((l: any) => l.label)).toEqual(["Ivan India — India", "Amal Emirates — UAE", "Uma States — US"]);
    expect(JSON.stringify(r.body)).not.toMatch(/@sn\.test/); // names only, never an email
    // The India lead raising their own request is not offered as a lead.
    const ivan = (await context(IN)).body.workflow.project.options.find((o: any) => o.code === "SOL-01");
    expect(ivan.leads.map((l: any) => l.name)).toEqual(["Amal Emirates", "Uma States"]);
    // Members-only: listed for its member.
    expect((await context(OTHER)).body.workflow.project.options.map((o: any) => o.code)).toContain("PRIV");
  });

  it("the approver preview follows the chosen lead", async () => {
    const none = await context();
    expect(none.body.approver.name).toBe("Paul Profilelead"); // no project yet: the profile's lead
    const ae = await context(EMP, `?projectId=${SOLAR}&leadUserId=${AE.sub}`);
    expect(ae.body.approver).toMatchObject({ status: "ok", name: "Amal Emirates", step: "Project lead approval" });
    const one = await context(EMP, `?projectId=${ONE}`);
    expect(one.body.approver.name).toBe("Uma States"); // one lead: auto-selected
  });
});

describe("P2 submit", () => {
  it("REQUIRED: a request without a project is refused", async () => {
    const r = await submit();
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "PROJECT_REQUIRED", field: "project" });
  });

  it("goes to the chosen lead; the project is stamped on the request and in history; the RM only watches", async () => {
    const r = await submit(EMP, { projectId: String(SOLAR), leadUserId: AE.sub });
    expect(r.status).toBe(200);
    const ar = await getReq(r.body.request._id);
    expect(ar.project).toMatchObject({ code: "SOL-01", name: "Solar Training", leadUserId: AE.sub, leadName: "Amal Emirates", leadLocation: "UAE" });
    expect(String(ar.project.projectId)).toBe(String(SOLAR));
    expect(step(ar, "pl")).toMatchObject({ status: "PENDING", resolvedVia: "PROJECT_LEAD_CHOSEN", routingNote: "" });
    expect(step(ar, "pl").assignees.map((a: any) => a.email)).toEqual([AE.email]);
    expect(step(ar, "rm")).toMatchObject({ status: "WATCHING", role: "WATCHER" });
    expect(ar.workflow.pendingEmails).toEqual([AE.email]);
    expect(ar.history.find((h: any) => h.action === "project_selected").comment).toBe(
      "Project SOL-01 — Solar Training · Project Lead: Amal Emirates — UAE",
    );
    expect(mails.some((m) => [m.to].flat().includes(AE.email) && /Approval Needed/.test(m.subject))).toBe(true);
  });

  it("a one-lead project needs no lead in the body: it is that lead", async () => {
    const r = await submit(EMP, { projectId: String(ONE) });
    expect(r.status).toBe(200);
    const ar = await getReq(r.body.request._id);
    expect(ar.project.leadName).toBe("Uma States");
    expect(ar.workflow.pendingEmails).toEqual([US.email]);
  });

  it("refuses: no lead for a multi-lead project, a lead of another project, the requester as lead, a project not theirs", async () => {
    expect((await submit(EMP, { projectId: String(SOLAR) })).body.code).toBe("PROJECT_LEAD_REQUIRED");
    expect((await submit(EMP, { projectId: String(SOLAR), leadUserId: PLP.sub })).body.code).toBe("PROJECT_LEAD_NOT_AVAILABLE");
    expect((await submit(IN, { projectId: String(SOLAR), leadUserId: IN.sub })).body.code).toBe("PROJECT_LEAD_NOT_AVAILABLE");
    expect((await submit(EMP, { projectId: String(PRIV), leadUserId: AE.sub })).body.code).toBe("PROJECT_NOT_AVAILABLE");
    expect((await submit(EMP, { projectId: String(oid()), leadUserId: AE.sub })).body.code).toBe("PROJECT_NOT_AVAILABLE");
    expect(await col("approvalrequests").countDocuments()).toBe(0);
  });

  it("the project's only lead raising a request: no lead chosen, it goes up their line (reporting manager)", async () => {
    const r = await submit(US, { projectId: String(ONE), leadUserId: US.sub });
    expect(r.status).toBe(200);
    const ar = await getReq(r.body.request._id);
    expect(ar.project.leadUserId).toBe("");
    expect(step(ar, "pl")).toMatchObject({ resolvedVia: "REPORTING_MANAGER_REQUESTER_IS_LEAD", fallbackReason: "REQUESTER_IS_PROJECT_LEAD" });
    expect(ar.workflow.pendingEmails).toEqual([RM.email]);
  });

  it("OPTIONAL and no project: the profile's lead, exactly as PROFILE", async () => {
    await publish({ ...PROJ_CFG, project: { mode: "OPTIONAL" } });
    const ar = await getReq((await submit()).body.request._id);
    expect(ar.project).toBeUndefined();
    expect(step(ar, "pl")).toMatchObject({ resolvedVia: "PROJECT_LEAD" });
    expect(ar.workflow.pendingEmails).toEqual([PLP.email]);
    expect(ar.history.some((h: any) => h.action === "project_selected")).toBe(false);
  });

  it("project mode OFF: a project in the body is ignored, nothing is stored", async () => {
    await publish({ ...PROJ_CFG, project: { mode: "OFF" }, steps: [PROJ_CFG.steps[0], { ...PROJ_CFG.steps[1], leadSource: "PROFILE" }] });
    const ar = await getReq((await submit(EMP, { projectId: String(SOLAR), leadUserId: AE.sub })).body.request._id);
    expect(ar.project).toBeUndefined();
    expect(ar.workflow.pendingEmails).toEqual([PLP.email]);
  });
});

describe("P2 fallback paths (the chosen lead can no longer act at submit)", () => {
  const build = (requester: Who, leadUserId: string, projectId = String(SOLAR)) =>
    buildWorkflowSnapshot({
      version: sanitizeWorkflowConfig(PROJ_CFG) as any,
      ws: { _id: WS, defaultApproverEmails: [DEF.email] },
      workspaceId: WS,
      requester: { id: requester.sub, email: requester.email },
      leaderEmails: [WL.email],
      actorIsLeader: false,
      project: { projectId, leadUserId },
    });

  it("lead paused on the project → the profile's project lead, with the reason", async () => {
    await col("workspaceprojects").updateOne({ _id: SOLAR, "leads.email": AE.email }, { $set: { "leads.$.isActive": false } });
    const { workflow } = await build(EMP, AE.sub);
    expect(workflow.steps[1]).toMatchObject({
      resolvedVia: "PROJECT_LEAD",
      fallbackReason: "CHOSEN_LEAD_INACTIVE",
      routingNote: "Routed to fallback: the project lead chosen on the request is no longer active",
    });
    expect(workflow.pendingEmails).toEqual([PLP.email]);
  });

  it("lead's login deactivated, and no project lead on the profile → the default approver", async () => {
    await col("users").updateOne({ email: AE.email }, { $set: { status: "INACTIVE" } });
    const { workflow } = await build(OTHER, AE.sub);
    expect(workflow.steps[1]).toMatchObject({ resolvedVia: "FALLBACK_DEFAULT_APPROVER", fallbackReason: "CHOSEN_LEAD_INACTIVE" });
    expect(workflow.pendingEmails).toEqual([DEF.email]);
  });

  it("lead removed from the project → the profile's lead, noted", async () => {
    await col("workspaceprojects").updateOne({ _id: SOLAR }, { $pull: { leads: { email: AE.email } } } as any);
    const { workflow } = await build(EMP, AE.sub);
    expect(workflow.steps[1]).toMatchObject({ fallbackReason: "CHOSEN_LEAD_NOT_ON_PROJECT" });
    expect(workflow.pendingEmails).toEqual([PLP.email]);
  });

  it("project deactivated → profile lead; neither → default approver", async () => {
    await col("workspaceprojects").updateOne({ _id: SOLAR }, { $set: { isActive: false } });
    expect((await build(EMP, AE.sub)).workflow.pendingEmails).toEqual([PLP.email]);
    expect((await build(OTHER, AE.sub)).workflow.pendingEmails).toEqual([DEF.email]);
  });
});

/* ───────────────────────── P3 ───────────────────────── */

const { performRequestAction } = await import("../services/requestActions.js");
const mailTo = (email: string, rx?: RegExp) => mails.filter((m) => [m.to].flat().join(",").includes(email) && (!rx || rx.test(String(m.subject))));
const pass = (id: any, w: Who, toLeadUserId: string, reason = "On leave until the 20th") =>
  as(request(app).put(`/api/approvals/requests/${String(id)}/pass-to-lead`), w).send({ toLeadUserId, reason });
const act = (id: any, w: Who, action: string, comment?: string) =>
  as(request(app).put(`/api/approvals/requests/${String(id)}/action`), w).send({ action, comment });

describe("P3 pass to another lead of this project", () => {
  async function toAmal() {
    const id = (await submit(EMP, { projectId: String(SOLAR), leadUserId: AE.sub })).body.request._id;
    mails.length = 0;
    return id;
  }

  it("the lead on leave passes it on: the new lead decides, history + emails, the old lead's links stop working", async () => {
    const id = await toAmal();
    const leads = await as(request(app).get(`/api/approvals/requests/${id}/pass-leads`), AE);
    expect(leads.body).toEqual({ ok: true, canPass: true, leads: [{ userId: IN.sub, label: "Ivan India — India" }, { userId: US.sub, label: "Uma States — US" }] });

    const r = await pass(id, AE, US.sub);
    expect(r.status).toBe(200);
    const ar = await getReq(id);
    expect(step(ar, "pl")).toMatchObject({ status: "PENDING", resolvedVia: "PROJECT_LEAD_PASSED", routingNote: "Passed on by Amal Emirates: On leave until the 20th" });
    expect(step(ar, "pl").assignees.map((a: any) => a.email)).toEqual([US.email]);
    expect(ar.workflow.pendingEmails).toEqual([US.email]);
    expect(ar).toMatchObject({ managerEmail: US.email, managerName: "Uma States" });
    expect(ar.project).toMatchObject({ code: "SOL-01", leadUserId: US.sub, leadName: "Uma States", leadLocation: "US" });
    expect(ar.history.at(-1)).toMatchObject({ action: "passed_to_lead", comment: "Passed to Uma States — US: On leave until the 20th", userEmail: AE.email, actorKind: "customer" });

    // The new lead: decision email with links, from the person who passed it (sender mode ACTOR).
    const toUma = mailTo(US.email, /Approval Needed/);
    expect(toUma).toHaveLength(1);
    expect(toUma[0].html).toMatch(/Passed to you/);
    expect(toUma[0].html).toMatch(/On leave until the 20th/);
    expect(toUma[0].from).toMatch(/^"Amal Emirates via Plumtrips" </);
    expect(toUma[0].replyTo).toBe(AE.email);
    // The requester and the reporting manager: an FYI, no links. The lead who passed it: nothing.
    for (const w of [EMP, RM]) {
      const fyi = mailTo(w.email, /Passed to another project lead/);
      expect(fyi, w.email).toHaveLength(1);
      expect(fyi[0].html).toMatch(/is now with Uma States/);
      expect(fyi[0].html).not.toMatch(/approval-links/);
    }
    expect(mailTo(AE.email)).toHaveLength(0);

    // The old lead can no longer decide (any channel); the new one can, and it goes on to the travel desk as before.
    await expect(performRequestAction({ requestId: id, action: "approve", actor: { email: AE.email, userId: AE.sub, via: "email" } })).rejects.toBeTruthy();
    expect((await act(id, AE, "approved")).status).toBeGreaterThanOrEqual(400);
    expect((await act(id, US, "approved")).status).toBe(200);
    const done = await getReq(id);
    expect(done.status).toBe("approved");
    expect(done.adminState).toBe("client_desk");
  });

  it("a Workspace Leader may pass it on; the requester, another lead and a stranger may not", async () => {
    const id = await toAmal();
    for (const w of [EMP, IN, OTHER]) {
      const r = await pass(id, w, US.sub);
      expect(r.status, w.email).toBe(403);
      expect(r.body.code).toBe("NOT_ALLOWED");
    }
    expect((await as(request(app).get(`/api/approvals/requests/${id}/pass-leads`), EMP)).body.canPass).toBe(false);
    const r = await pass(id, WL, IN.sub, "Amal is travelling");
    expect(r.status).toBe(200);
    expect((await getReq(id)).history.at(-1)).toMatchObject({ action: "passed_to_lead", userEmail: WL.email, comment: "Passed to Ivan India — India: Amal is travelling" });
  });

  it("refuses: no reason, the lead it is with, a lead of another project, the requester, a paused lead", async () => {
    const id = await toAmal();
    expect((await pass(id, AE, US.sub, "")).body.code).toBe("REASON_REQUIRED");
    expect((await pass(id, AE, AE.sub)).body.code).toBe("LEAD_NOT_AVAILABLE");
    expect((await pass(id, AE, PLP.sub)).body.code).toBe("LEAD_NOT_AVAILABLE");
    await col("workspaceprojects").updateOne({ _id: SOLAR, "leads.email": US.email }, { $set: { "leads.$.isActive": false } });
    expect((await pass(id, AE, US.sub)).body.code).toBe("LEAD_NOT_AVAILABLE");
    // Raised by the India lead: Amal cannot pass it back to them.
    const mine = (await submit(IN, { projectId: String(SOLAR), leadUserId: AE.sub })).body.request._id;
    expect((await pass(mine, AE, IN.sub)).body.code).toBe("LEAD_NOT_AVAILABLE");
    expect((await getReq(id)).workflow.pendingEmails).toEqual([AE.email]);
  });

  it("not while a question is open, and not once decided", async () => {
    const id = await toAmal();
    await act(id, AE, "clarify", "Which hotel?");
    const q = await pass(id, AE, US.sub);
    expect(q.status).toBe(409);
    expect(q.body.error).toMatch(/question to the requester is open/);
    const rep = await as(request(app).post(`/api/approvals/requests/${id}/clarification`), EMP).send({ reply: "Any" });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const ok = await act(id, AE, "approved");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await pass(id, AE, US.sub)).status).toBe(400); // no longer waiting on a project lead
  });

  it("a request without a project (or a non-project step) cannot be passed", async () => {
    await publish({ ...PROJ_CFG, project: { mode: "OPTIONAL" } });
    const id = (await submit()).body.request._id;
    expect((await pass(id, PLP, US.sub)).body.code).toBe("NOT_AT_PROJECT_LEAD");
  });
});

/* ───────────────────────── P4 ───────────────────────── */

const OPS = who("ops@plumtrips.com", "Ops Person", ["EMPLOYEE"]);
const asStaff = (r: request.Test) =>
  r.set("x-test-user", JSON.stringify({ sub: OPS.sub, _id: OPS.sub, email: OPS.email, name: OPS.name, roles: ["EMPLOYEE"] })).set("x-test-ws", String(HOUSE));

describe("P4 the project on emails, inbox, Admin Queue and bookings", () => {
  beforeEach(async () => {
    await col("customerworkspaces").insertOne({ _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", name: "Plumtrips", status: "ACTIVE", config: { features: {} } } as any);
    await col("userpermissions").insertOne({
      userId: OPS.sub, email: OPS.email, workspaceId: String(HOUSE), universe: "STAFF", status: "active", source: "manual",
      level: { code: "L1", name: "Employee", designation: "" }, modules: { adminQueue: { access: "FULL", scope: "ALL" } },
    } as any);
    await col("users").insertOne({ _id: oidOf(OPS), email: OPS.email, firstName: "Ops", lastName: "Person", roles: ["EMPLOYEE"], status: "ACTIVE" } as any);
  });

  it("the approver's email and the requester's confirmation name the project and its lead", async () => {
    await submit(EMP, { projectId: String(SOLAR), leadUserId: AE.sub });
    const line = "SOL-01 — Solar Training · Project Lead: Amal Emirates (UAE)";
    expect(mailTo(AE.email, /Approval Needed/)[0].html).toContain(line);
    expect(mailTo(EMP.email, /received your travel request/)[0].html).toContain(line);
    // A request without a project shows no project block.
    await publish({ ...PROJ_CFG, project: { mode: "OPTIONAL" } });
    mails.length = 0;
    await submit();
    expect(mailTo(PLP.email, /Approval Needed/)[0].html).not.toMatch(/>Project</);
  });

  it("the inbox row and the Admin Queue row carry the project and the current lead", async () => {
    const id = (await submit(EMP, { projectId: String(SOLAR), leadUserId: AE.sub })).body.request._id;
    await pass(id, AE, US.sub);
    const inbox = await as(request(app).get("/api/approvals/requests/inbox"), US);
    expect(inbox.status).toBe(200);
    expect(inbox.body.rows.find((r: any) => String(r._id) === String(id)).project).toMatchObject({ code: "SOL-01", leadName: "Uma States", leadLocation: "US" });
    await act(id, US, "approved");
    await performRequestAction({ requestId: id, action: "travel_desk_send", actor: { email: TA.email, userId: TA.sub, via: "app" } });
    const q = await asStaff(request(app).get("/api/approvals/admin/approved?adminState=any&includeClosed=1"));
    expect(q.status).toBe(200);
    expect(q.body.rows.find((r: any) => String(r._id) === String(id)).project).toMatchObject({ code: "SOL-01", name: "Solar Training", leadName: "Uma States" });
  });

  it("Book Now stamps the project on the ManualBooking and its TravelBooking mirror; the body cannot set it", async () => {
    const id = (await submit(EMP, { projectId: String(ONE) })).body.request._id;
    await act(id, US, "approved");
    await performRequestAction({ requestId: id, action: "travel_desk_send", actor: { email: TA.email, userId: TA.sub, via: "app" } });
    const ar = await getReq(id);
    const r = await asStaff(request(app).post("/api/admin/manual-bookings")).send({
      workspaceId: SN, type: "FLIGHT", status: "PENDING", source: "ADMIN_QUEUE", sourceBookingId: id, sourceItemKey: ar.cartItems[0].itemKey,
      supplierName: "IndiGo", givenBy: "Ops", travelDate: "2027-03-12", passengers: [{ name: "Asha Rao", type: "ADULT" }],
      pricing: { actualPrice: 9800, quotedPrice: 12000 },
      project: { projectId: String(SOLAR), code: "HACK", name: "From the body" },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const mb: any = await col("manualbookings").findOne({ _id: new mongoose.Types.ObjectId(r.body.booking._id) });
    expect(mb.project).toEqual({ projectId: ONE, code: "ONE", name: "One-lead project" });
    let tb: any = null;
    for (let i = 0; i < 40 && !tb; i++) {
      tb = await col("travelbookings").findOne({ reference: mb._id });
      if (!tb) await new Promise((res) => setTimeout(res, 50));
    }
    expect(tb).toMatchObject({ projectId: ONE, projectCode: "ONE" });
  });

  it("a booking for a request without a project carries none", async () => {
    await publish({ ...PROJ_CFG, project: { mode: "OPTIONAL" } });
    const id = (await submit()).body.request._id;
    await act(id, PLP, "approved");
    await performRequestAction({ requestId: id, action: "travel_desk_send", actor: { email: TA.email, userId: TA.sub, via: "app" } });
    const ar = await getReq(id);
    const r = await asStaff(request(app).post("/api/admin/manual-bookings")).send({
      workspaceId: SN, type: "FLIGHT", status: "PENDING", source: "ADMIN_QUEUE", sourceBookingId: id, sourceItemKey: ar.cartItems[0].itemKey,
      supplierName: "IndiGo", givenBy: "Ops", travelDate: "2027-03-12", passengers: [{ name: "Asha Rao", type: "ADULT" }],
      pricing: { actualPrice: 9800, quotedPrice: 12000 },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const mb: any = await col("manualbookings").findOne({ _id: new mongoose.Types.ObjectId(r.body.booking._id) });
    expect(mb.project).toBeUndefined();
  });
});
