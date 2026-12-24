// apps/backend/src/routes/approvals.flowV2.test.ts
//
// StatusNeo flow v2 (docs/audits/request-workflow-audit.md §24.3, §24.7):
//   P1  one action service (performRequestAction) — every channel goes
//       through it; acknowledge; withdraw; WhatsApp is treated as a link.
// (Later phases add their blocks below.)
//
// Real: approvals + approval-links routers, decisions, workflow engine, email
// map / dispatch / templates, outbox. Stubbed: auth (user from a header),
// requireWorkspace (workspace from a header), the mail transport.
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
const { s3 } = vi.hoisted(() => ({ s3: new Map<string, Buffer>() }));
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: async (o: any) => {
    const key = `test/${o.keyPrefix}/${s3.size}-${o.originalName}`;
    s3.set(key, o.buffer);
    return { bucket: "test", key, url: "" };
  },
  getObjectBuffer: async (key: string) => s3.get(key) || Buffer.from(""),
}));
vi.mock("../services/tbo.flight.service.js", async (orig) => {
  const { vi: v } = await import("vitest");
  return { ...(await orig<any>()), searchFlights: v.fn() };
});
vi.mock("../services/tbo.hotel.search.service.js", async (orig) => {
  const { vi: v } = await import("vitest");
  return { ...(await orig<any>()), searchHotels: v.fn() };
});

const { default: approvalsRouter } = await import("./approvals.js");
const { default: approvalLinksRouter } = await import("./approvalLinks.js");
const { saveWorkflowDraft, publishWorkflowDraft } = await import("../services/approvalWorkflow/store.js");
const { sanitizeWorkflowConfig } = await import("../services/approvalWorkflow/config.js");
const { signApprovalLink } = await import("../utils/approvalLinkToken.js");
const { performRequestAction, DecisionError } = await import("../services/requestActions.js");
const { stepClaim } = await import("../services/approvalWorkflow/engine.js");
const { actionsFor } = await import("../services/approvalEmails/events.js");
const { default: bookingHistoryRouter } = await import("./bookingHistory.js");
const { adminQueueFilter } = await import("./approvals.js");

const app = express();
app.use(express.json());
app.use("/api/public/approval-links", approvalLinksRouter);
app.use("/api/public/action-links", (await import("./actionLinks.js")).default);
app.use("/api/approvals", approvalsRouter);
app.use("/api/booking-history", bookingHistoryRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const DEPT = oid();

type Who = { sub: string; email: string; name: string; roles: string[] };
const who = (email: string, name: string, roles = ["EMPLOYEE"]): Who => ({ sub: String(oid()), email, name, roles });
const EMP = who("emp@sn.test", "Esha Employee");
const PL = who("pl@sn.test", "Priya Lead");
const RM = who("rm@sn.test", "Mira Manager");
const DEF = who("bharat@sn.test", "Bharat Default");
const WL = who("wl@sn.test", "Lata Leader", ["WORKSPACE_LEADER"]);
const TA = who("ta@sn.test", "Tara Admin");
const OTHER = who("other@sn.test", "Omar Other");
const PEOPLE = [EMP, PL, RM, DEF, WL, TA, OTHER];

const as = (r: request.Test, w: Who) =>
  r
    .set("x-test-user", JSON.stringify({ sub: w.sub, _id: w.sub, email: w.email, name: w.name, roles: w.roles, workspaceId: String(WS) }))
    .set("x-test-ws", String(WS));
const flight = {
  type: "flight", title: "BLR → BOM", qty: 1, price: 0,
  meta: { origin: "BLR", destination: "BOM", tripType: "oneway", departDate: "2027-03-12", travellers: [{ kind: "manual", firstName: "Asha", lastName: "Rao" }] },
};
const submit = (w: Who = EMP) => as(request(app).post("/api/approvals/requests"), w).send({ cartItems: [flight] });
const act = (id: any, w: Who, action: string, comment?: string) =>
  as(request(app).put(`/api/approvals/requests/${String(id)}/action`), w).send({ action, comment });
const getReq = async (id: any) => (await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) })) as any;
const oidOf = (w: Who) => new mongoose.Types.ObjectId(w.sub);

/** Today's published shape (v1-like): the RM watches, a default approver decides. */
const BASE = {
  enabled: true,
  template: "CUSTOM",
  leadersMayDecide: "OVERRIDE_WITH_REASON",
  steps: [
    { key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", fallback: "SKIP" },
    { key: "pl", label: "Approval", type: "DEFAULT_APPROVER", role: "APPROVER", fallback: "REFUSE_SUBMIT" },
  ],
  email: { travelAdminEmails: [TA.email] },
};
const actor = { id: "", name: "test", email: "", kind: "SCRIPT" as const, roles: [] };
async function publish(cfg: any = BASE) {
  await saveWorkflowDraft({ workspaceId: WS, config: cfg, actor });
  await publishWorkflowDraft({ workspaceId: WS, actor, changeSummary: "test" });
}
const profile = (w: Who, over: any = {}) => ({
  workspaceId: WS, firstName: w.name.split(" ")[0], lastName: w.name.split(" ")[1], email: w.email, isActive: true,
  claimedBy: oidOf(w), departmentId: DEPT, ...over,
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("approval-flow-v2-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  mails.length = 0;
  await col("customerworkspaces").insertOne({
    _id: WS, customerId: "SN", name: "StatusNeo", companyName: "StatusNeo", status: "ACTIVE", defaultApproverEmails: [DEF.email],
    config: { travelFlow: "APPROVAL_DIRECT", features: { approvalDirectEnabled: true } },
  } as any);
  await col("users").insertMany(
    PEOPLE.map((p) => ({ _id: oidOf(p), workspaceId: WS, email: p.email, firstName: p.name.split(" ")[0], lastName: p.name.split(" ")[1], roles: p.roles, status: "ACTIVE" })) as any[],
  );
  await col("customermembers").insertOne({ customerId: "SN", workspaceId: WS, email: WL.email, role: "WORKSPACE_LEADER", isActive: true } as any);
  await col("departments").insertOne({ _id: DEPT, workspaceId: WS, name: "Engineering", isActive: true } as any);
  await col("travellerprofiles").insertMany([profile(EMP, { reportingManagerId: oidOf(RM) })] as any[]);
  await publish();
});

/* ───────────────────────── P1 ───────────────────────── */

describe("P1 one action service", () => {
  it("in-app and email-link decisions both go through performRequestAction (same result, same rules)", async () => {
    const id = (await submit()).body.request._id;
    // email link: the approver's decision is applied by the action service
    const ar = await getReq(id);
    const token = signApprovalLink({ kind: "request", id: String(id), email: DEF.email, step: stepClaim(ar) }, 72)!;
    const r = await request(app).post(`/api/public/approval-links/${token}`).send({ action: "approve" });
    expect(r.status).toBe(200);
    const after = await getReq(id);
    expect(after.status).toBe("approved");
    expect(after.history.some((h: any) => h.action === "email_approved" && h.userEmail === DEF.email)).toBe(true);
  });

  it("a watcher can never decide, whatever the channel", async () => {
    const id = (await submit()).body.request._id;
    for (const via of ["app", "email", "whatsapp"] as const) {
      await expect(
        performRequestAction({ requestId: id, action: "approve", actor: { email: RM.email, userId: RM.sub, via } }),
      ).rejects.toMatchObject({ code: "WATCHER_CANNOT_DECIDE" });
    }
  });

  it("WhatsApp follows the link rules: a Workspace Leader override is in-app only", async () => {
    const id = (await submit()).body.request._id;
    await expect(
      performRequestAction({ requestId: id, action: "approve", actor: { email: WL.email, userId: WL.sub, via: "whatsapp" }, input: { reason: "urgent" } }),
    ).rejects.toMatchObject({ code: "NOT_AN_APPROVER" });
    const ok = await performRequestAction({ requestId: id, action: "approve", actor: { email: DEF.email, userId: DEF.sub, via: "whatsapp" } });
    expect(ok.doc.status).toBe("approved");
    expect(ok.doc.history.at(-1).action).toBe("whatsapp_approved");
  });

  it("acknowledge: watchers only, history only, once", async () => {
    const id = (await submit()).body.request._id;
    const before = await getReq(id);
    const r = await as(request(app).put(`/api/approvals/requests/${id}/acknowledge`), RM).send({});
    expect(r.status).toBe(200);
    const after = await getReq(id);
    expect(after.status).toBe(before.status);
    expect(after.stage).toBe(before.stage);
    expect(after.workflow).toEqual(before.workflow);
    expect(after.history.filter((h: any) => h.action === "acknowledged")).toHaveLength(1);
    expect(after.history.at(-1)).toMatchObject({ action: "acknowledged", userEmail: RM.email, userName: "Mira Manager" });
    // twice = no second row
    await as(request(app).put(`/api/approvals/requests/${id}/acknowledge`), RM).send({});
    expect((await getReq(id)).history.filter((h: any) => h.action === "acknowledged")).toHaveLength(1);
    // not a watcher
    const no = await as(request(app).put(`/api/approvals/requests/${id}/acknowledge`), OTHER).send({});
    expect(no.status).toBe(403);
    expect(no.body.code).toBe("NOT_A_WATCHER");
    expect(mails.filter((m) => /acknowledg/i.test(String(m.subject)))).toHaveLength(0);
  });

  it("answer: only the requester; the reply goes back to the approver", async () => {
    const id = (await submit()).body.request._id;
    await act(id, DEF, "clarify", "Which date?");
    const no = await as(request(app).post(`/api/approvals/requests/${id}/clarification`), OTHER).send({ reply: "12th" });
    expect(no.status).toBe(403);
    expect(no.body).toEqual({ error: "Only the requester can reply" });
    mails.length = 0;
    const ok = await as(request(app).post(`/api/approvals/requests/${id}/clarification`), EMP).send({ reply: "12th" });
    expect(ok.status).toBe(200);
    expect((await getReq(id)).stage).toBe("REQUEST_RAISED");
    expect(mails.some((m) => [m.to].flat().includes(DEF.email))).toBe(true);
  });

  it("withdraw: the requester; the waiting approver and the watcher hear; a stranger is refused", async () => {
    const id = (await submit()).body.request._id;
    const no = await as(request(app).put(`/api/approvals/requests/${id}/revoke`), OTHER).send({});
    expect(no.status).toBe(403);
    expect(no.body).toEqual({ error: "Only the requester can revoke this request" });
    mails.length = 0;
    const ok = await as(request(app).put(`/api/approvals/requests/${id}/revoke`), EMP).send({ comment: "Trip off" });
    expect(ok.status).toBe(200);
    const ar = await getReq(id);
    expect(ar).toMatchObject({ status: "declined", stage: "REQUEST_DECLINED", adminState: "cancelled", meta: expect.objectContaining({ revoked: true }) });
    expect(ar.workflow.steps.find((s: any) => s.key === "pl").status).toBe("WITHDRAWN");
    const to = mails.flatMap((m) => [m.to].flat());
    expect(to).toEqual(expect.arrayContaining([DEF.email, RM.email]));
    const again = await as(request(app).put(`/api/approvals/requests/${id}/revoke`), EMP).send({});
    expect(again.body).toEqual({ error: "Only pending requests can be revoked" });
  });

  it("travel-desk actions are refused while the request is not waiting for the travel desk", async () => {
    const id = (await submit()).body.request._id;
    for (const action of ["travel_desk_send", "travel_desk_booked"] as const) {
      await expect(
        performRequestAction({ requestId: id, action, actor: { email: TA.email, userId: TA.sub, via: "app" }, input: { reference: "PNR1" } }),
      ).rejects.toBeInstanceOf(DecisionError);
    }
  });

  it("an unknown action is refused", async () => {
    const id = (await submit()).body.request._id;
    await expect(performRequestAction({ requestId: id, action: "teleport" as any, actor: { email: DEF.email, via: "app" } })).rejects.toMatchObject({ code: "INVALID_ACTION" });
  });

  it("events say which actions each recipient may take", () => {
    expect(actionsFor("request_submitted_approver")).toEqual(["approve", "decline", "clarify"]);
    expect(actionsFor("request_watcher_fyi")).toEqual(["acknowledge"]);
    expect(actionsFor("clarification_asked")).toEqual(["answer"]);
    expect(actionsFor("booking_done")).toEqual([]);
  });

  it("channels: email always; WhatsApp refused until it is built", () => {
    expect(sanitizeWorkflowConfig(BASE).channels).toEqual({ email: true, whatsapp: false });
    expect(() => sanitizeWorkflowConfig({ ...BASE, channels: { whatsapp: true } })).toThrow(/WhatsApp is not available yet/);
    expect(() => sanitizeWorkflowConfig({ ...BASE, channels: { email: false } })).toThrow(/email cannot be switched off/);
  });
});

/* ───────────────────────── P2 ───────────────────────── */

/** StatusNeo v2 shape: the RM watches every stage, the project lead approves. */
const V2_STEPS = [
  { key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", fallback: "SKIP" },
  { key: "pl", label: "Project lead approval", type: "PROJECT_LEAD", role: "APPROVER", fallback: "DEFAULT_APPROVER", selfRule: "NEXT_IN_LINE", samePersonRule: "AUTO_PASS" },
];

describe("P2 PROJECT_LEAD step", () => {
  beforeEach(async () => {
    await publish({ ...BASE, steps: V2_STEPS });
  });

  it("routes to the traveller profile's project lead; the RM watches", async () => {
    await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
    const r = await submit();
    expect(r.status).toBe(200);
    const ar = await getReq(r.body.request._id);
    expect(ar.managerEmail).toBe(PL.email);
    const pl = ar.workflow.steps.find((s: any) => s.key === "pl");
    expect(pl).toMatchObject({ status: "PENDING", resolvedVia: "PROJECT_LEAD", routingNote: "" });
    expect(ar.workflow.watcherEmails).toEqual([RM.email]);
    expect(mails.some((m) => [m.to].flat().includes(PL.email) && /Approval Needed/.test(m.subject))).toBe(true);
    expect(mails.some((m) => [m.to].flat().includes(RM.email) && /^FYI/.test(m.subject))).toBe(true);
  });

  it("no project lead → the default approver, with the reason shown", async () => {
    const r = await submit();
    const ar = await getReq(r.body.request._id);
    expect(ar.managerEmail).toBe(DEF.email);
    const pl = ar.workflow.steps.find((s: any) => s.key === "pl");
    expect(pl).toMatchObject({ resolvedVia: "FALLBACK_DEFAULT_APPROVER", fallbackReason: "NO_PROJECT_LEAD", routingNote: "Routed to fallback: no project lead on the traveller profile" });
    const view = await as(request(app).get(`/api/approvals/requests/${r.body.request._id}`), DEF);
    expect(view.body.request._workflow.steps.find((s: any) => s.key === "pl").routingNote).toMatch(/no project lead/);
  });

  it("an inactive project lead → the default approver", async () => {
    await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
    await col("users").updateOne({ _id: oidOf(PL) }, { $set: { status: "INACTIVE" } });
    const ar = await getReq((await submit()).body.request._id);
    expect(ar.managerEmail).toBe(DEF.email);
    expect(ar.workflow.steps.find((s: any) => s.key === "pl").fallbackReason).toBe("PROJECT_LEAD_INACTIVE");
  });

  it("a project lead raising their own request goes to their reporting manager (NEXT_IN_LINE)", async () => {
    await col("travellerprofiles").insertOne(profile(PL, { reportingManagerId: oidOf(RM), projectLeadId: oidOf(PL) }) as any);
    const ar = await getReq((await submit(PL)).body.request._id);
    expect(ar.managerEmail).toBe(RM.email);
    const pl = ar.workflow.steps.find((s: any) => s.key === "pl");
    expect(pl).toMatchObject({ resolvedVia: "REPORTING_MANAGER_REQUESTER_IS_LEAD", fallbackReason: "REQUESTER_IS_PROJECT_LEAD" });
    // The RM approves, so is not also a watcher.
    expect(ar.workflow.steps.find((s: any) => s.key === "rm").status).toBe("SKIPPED");
  });

  it("the project lead approves by email link", async () => {
    await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
    const id = (await submit()).body.request._id;
    const token = signApprovalLink({ kind: "request", id: String(id), email: PL.email, step: stepClaim(await getReq(id)) }, 72)!;
    expect((await request(app).post(`/api/public/approval-links/${token}`).send({ action: "approve" })).status).toBe(200);
    expect((await getReq(id)).status).toBe("approved");
  });

  it("PROJECT_LEAD is a supported step type; PROJECT_SPOC stays reserved", () => {
    expect(() => sanitizeWorkflowConfig({ ...BASE, steps: V2_STEPS })).not.toThrow();
    expect(() => sanitizeWorkflowConfig({ ...BASE, steps: [{ ...V2_STEPS[1], type: "PROJECT_SPOC" }] })).toThrow(/PROJECT_SPOC is not supported yet/);
  });
});

/* ───────────────────────── P3 ───────────────────────── */

const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const OPS = who("ops@plumtrips.com", "Ops Person");
const asStaff = (r: request.Test) =>
  r.set("x-test-user", JSON.stringify({ sub: OPS.sub, _id: OPS.sub, email: OPS.email, name: OPS.name, roles: ["EMPLOYEE"] })).set("x-test-ws", String(HOUSE));
const DESK = { ...BASE, steps: V2_STEPS, travelDesk: { enabled: true, adminEmails: [TA.email] } };
const mailsTo = (email: string) => mails.filter((m) => [m.to, m.cc].flat().filter(Boolean).map(String).includes(email));

/** EMP raises; PL approves in-app; returns the request id (now at the travel desk). */
async function approvedToDesk() {
  await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
  const id = (await submit()).body.request._id;
  mails.length = 0;
  const r = await act(id, PL, "approved");
  expect(r.status).toBe(200);
  return id;
}

/** Every staff queue list, as Plumtrips staff with ALL scope. */
async function staffListIds(): Promise<string[]> {
  const paths = [
    "/api/approvals/admin/pending",
    "/api/approvals/admin/approved",
    "/api/approvals/admin/approved?includeClosed=1",
    "/api/approvals/admin/approved?adminState=any&includeClosed=1",
    "/api/approvals/admin/approved?adminState=pending",
    "/api/approvals/admin/approved?adminState=done",
    "/api/approvals/admin/approved?adminState=cancelled",
    "/api/approvals/admin/done",
    "/api/approvals/admin/rejected",
    "/api/booking-history/admin/history?states=done,cancelled,client_desk,pending",
  ];
  const ids: string[] = [];
  for (const p of paths) {
    const r = await asStaff(request(app).get(p));
    expect(r.status, p).toBe(200);
    for (const row of r.body.rows || r.body.items || r.body.data || []) ids.push(String(row._id || row.id || row.requestId));
  }
  for (const kind of ["approved_active", "pending", "done", "rejected"] as const) {
    for (const d of await col("approvalrequests").find(adminQueueFilter(kind) as any).toArray()) ids.push(String(d._id));
  }
  return ids;
}

describe("P3 travel desk", () => {
  beforeEach(async () => {
    s3.clear();
    await publish(DESK);
    await col("customerworkspaces").insertOne({ _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", name: "Plumtrips", status: "ACTIVE", config: { features: {} } } as any);
    await col("userpermissions").insertOne({
      userId: OPS.sub, email: OPS.email, workspaceId: String(HOUSE), universe: "STAFF", status: "active", source: "manual",
      level: { code: "L1", name: "Employee", designation: "" }, modules: { adminQueue: { access: "FULL", scope: "ALL" } },
    } as any);
    await col("users").insertOne({ _id: oidOf(OPS), email: OPS.email, firstName: "Ops", lastName: "Person", roles: ["EMPLOYEE"], status: "ACTIVE" } as any);
  });

  it("the last approval waits for the client's travel desk — not the ops queue", async () => {
    const id = await approvedToDesk();
    const ar = await getReq(id);
    expect(ar).toMatchObject({ status: "approved", stage: "REQUEST_APPROVED", adminState: "client_desk" });
    expect(ar.meta.travelDesk.state).toBe("WAITING");
    expect(ar.meta.adminAssigned).toBeUndefined();
    expect(mails.find((m) => /New case|Unassigned/.test(String(m.subject)))).toBeUndefined();
    const ta = mailsTo(TA.email);
    expect(ta).toHaveLength(1);
    expect(ta[0].subject).toMatch(/^Ready for your travel desk — Esha Employee's travel request/);
    expect(String(ta[0].html)).toMatch(/customer\/approvals\/inbox\?tab=travel_desk/);
    expect(String(mailsTo(EMP.email)[0].html)).toMatch(/travel desk will now book it/);
    expect(mailsTo(RM.email).map((m) => m.subject)).toEqual([expect.stringMatching(/^FYI: .* was approved/)]);
  });

  it("is in no staff queue list (and stays out once the client books it)", async () => {
    const id = await approvedToDesk();
    expect(await staffListIds()).not.toContain(String(id));
    await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA).field("reference", "PNR123");
    expect((await getReq(id)).adminState).toBe("done");
    expect(await staffListIds()).not.toContain(String(id));
  });

  it("the travel admin sees it in the Travel desk tab; others do not", async () => {
    const id = await approvedToDesk();
    const inbox = await as(request(app).get("/api/approvals/requests/inbox?view=all"), TA);
    expect(inbox.status).toBe(200);
    const row = inbox.body.rows.find((r: any) => String(r._id) === String(id));
    expect(row?._bucket).toBe("travel_desk");
    expect((await as(request(app).get("/api/approvals/client-desk/me"), TA)).body).toMatchObject({ isTravelAdmin: true, waiting: 1 });
    expect((await as(request(app).get("/api/approvals/client-desk/me"), OTHER)).body).toMatchObject({ isTravelAdmin: false, waiting: 0 });
    expect((await as(request(app).get(`/api/approvals/requests/${id}`), TA)).status).toBe(200);
    const plInbox = await as(request(app).get("/api/approvals/requests/inbox?view=all"), PL);
    expect(plInbox.body.rows.find((r: any) => String(r._id) === String(id))?._bucket).not.toBe("travel_desk");
  });

  it("Send to Plumtrips: into the ops queue exactly as an approval; the requester and the RM hear", async () => {
    const id = await approvedToDesk();
    mails.length = 0;
    const r = await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({});
    expect(r.status).toBe(200);
    const ar = await getReq(id);
    expect(["pending", "assigned"]).toContain(ar.adminState);
    expect(ar.meta.travelDesk).toMatchObject({ state: "SENT", by: { email: TA.email, name: "Tara Admin" } });
    expect(ar.history.at(-1)).toMatchObject({ action: "travel_desk_sent", userEmail: TA.email });
    expect(mails.find((m) => /^(New case|Unassigned)/.test(String(m.subject)))).toBeDefined();
    expect(mailsTo(EMP.email).map((m) => m.subject)).toEqual([expect.stringMatching(/^Sent to Plumtrips for booking/)]);
    expect(mailsTo(RM.email).map((m) => m.subject)).toEqual([expect.stringMatching(/was sent to Plumtrips/)]);
    expect(await staffListIds()).toContain(String(id));
    const again = await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({});
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("ALREADY_SENT");
  });

  it("Booked by us: reference required; files attached to the closure; no Plumtrips booking", async () => {
    const id = await approvedToDesk();
    const noRef = await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA).field("reference", "");
    expect(noRef.status).toBe(400);
    expect(noRef.body.code).toBe("REFERENCE_REQUIRED");
    expect(s3.size).toBe(0);
    mails.length = 0;
    const r = await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA)
      .field("reference", "6E-PNR42")
      .attach("files", Buffer.from("%PDF-1.4 ticket"), { filename: "ticket.pdf", contentType: "application/pdf" });
    expect(r.status).toBe(200);
    const ar = await getReq(id);
    expect(ar).toMatchObject({ status: "approved", stage: "COMPLETED", adminState: "done" });
    expect(ar.meta).toMatchObject({ completedBy: "TRAVEL_DESK", travelDesk: expect.objectContaining({ state: "BOOKED", reference: "6E-PNR42" }) });
    expect(ar.meta.bookingDocuments).toHaveLength(1);
    expect(ar.history.some((h: any) => h.action === "travel_desk_booked" && h.userEmail === TA.email)).toBe(true);
    const done = mails.find((m) => /Your Booking has been Processed/.test(String(m.subject)))!;
    expect(done).toBeDefined();
    expect([done.to].flat()).toEqual([EMP.email]);
    expect([done.cc].flat()).toEqual(expect.arrayContaining([PL.email, TA.email]));
    expect(done.attachments).toHaveLength(1);
    expect(String(done.html)).toMatch(/6E-PNR42/);
    expect(await col("travelbookings").countDocuments({ reference: ar._id })).toBe(0);
  });

  it("only the request's travel admins act; a travel admin cannot decide", async () => {
    const id = await approvedToDesk();
    for (const w of [PL, RM, EMP, OTHER]) {
      const r = await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), w).send({});
      expect(r.status, w.email).toBe(403);
      expect(r.body.code).toBe("NOT_A_TRAVEL_ADMIN");
    }
    const r = await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), OTHER).field("reference", "X");
    expect(r.status).toBe(403);
    expect(s3.size).toBe(0);
    expect((await act(id, TA, "declined", "no")).status).toBeGreaterThanOrEqual(400);
  });

  it("the requester may withdraw it while it waits; the travel admins hear; then it can't be sent", async () => {
    const id = await approvedToDesk();
    mails.length = 0;
    const w = await as(request(app).put(`/api/approvals/requests/${id}/revoke`), EMP).send({ comment: "Plans changed" });
    expect(w.status).toBe(200);
    const ar = await getReq(id);
    expect(ar).toMatchObject({ status: "declined", adminState: "cancelled", meta: expect.objectContaining({ revoked: true }) });
    expect(ar.meta.travelDesk.state).toBe("WITHDRAWN");
    const toTa = mailsTo(TA.email);
    expect(toTa.map((m) => m.subject)).toEqual([expect.stringMatching(/^Withdrawn/)]);
    expect(String(toTa[0].html)).toMatch(/no longer need to book it/);
    expect(mailsTo(PL.email)).toHaveLength(0);
    expect((await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({})).body.code).toBe("WITHDRAWN");
    expect(await staffListIds()).not.toContain(String(id));
  });

  it("travel desk off = today: straight into the ops queue, travel admins get the FYI", async () => {
    await publish({ ...DESK, travelDesk: { enabled: false } });
    const id = await approvedToDesk();
    const ar = await getReq(id);
    expect(ar.adminState === "pending" || ar.adminState === "assigned").toBe(true);
    expect(ar.meta.travelDesk).toBeUndefined();
    expect(mails.find((m) => /^(New case|Unassigned)/.test(String(m.subject)))).toBeDefined();
    expect(mailsTo(TA.email).map((m) => m.subject)).toEqual([expect.stringMatching(/^Approved — /)]);
  });

  it("config: enabled needs a travel admin; defaults to email.travelAdminEmails", () => {
    expect(() => sanitizeWorkflowConfig({ ...BASE, email: { travelAdminEmails: [] }, travelDesk: { enabled: true } })).toThrow(/name at least one travel admin/);
    expect(sanitizeWorkflowConfig({ ...BASE, travelDesk: { enabled: true } }).travelDesk).toEqual({ enabled: true, adminEmails: [TA.email], options: { edits: false, split: false } });
  });
});

/* ───────────────────────── P4 ───────────────────────── */

describe("P4 closure to all four", () => {
  beforeEach(async () => {
    s3.clear();
    await publish(DESK);
  });

  it("booked by the client: requester To; project lead, travel admin and reporting manager Cc, with the files; no separate RM FYI", async () => {
    const id = await approvedToDesk();
    mails.length = 0;
    await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA)
      .field("reference", "PNR-ALL4")
      .attach("files", Buffer.from("%PDF ticket"), { filename: "ticket.pdf", contentType: "application/pdf" });
    const done = mails.filter((m) => /Your Booking has been Processed/.test(String(m.subject)));
    expect(done).toHaveLength(1);
    expect([done[0].to].flat()).toEqual([EMP.email]);
    expect([done[0].cc].flat()).toEqual(expect.arrayContaining([PL.email, TA.email, RM.email]));
    expect(done[0].attachments).toHaveLength(1);
    // The RM is on the closure itself: no "FYI: … is booked" on top of it.
    expect(mailsTo(RM.email)).toHaveLength(1);
  });

  it("booked by Plumtrips (ops Mark Done): the RM gets the full closure too, once", async () => {
    const id = await approvedToDesk();
    await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({});
    await col("approvalrequests").updateOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { $set: { stage: "BOOKING_IN_PROGRESS", adminState: "in_progress" } });
    mails.length = 0;
    const { markRequestDone } = await import("../services/approvalProgress.js");
    const { default: ApprovalRequest } = await import("../models/ApprovalRequest.js");
    const doc: any = await ApprovalRequest.findById(id).exec();
    await markRequestDone({ doc, admin: { sub: OPS.sub, email: OPS.email, name: "Ops Person" }, comment: "Booked" });
    const done = mails.filter((m) => /Your Booking has been Processed/.test(String(m.subject)));
    expect(done).toHaveLength(1);
    expect([done[0].cc].flat()).toEqual(expect.arrayContaining([PL.email, TA.email, RM.email]));
    expect(mailsTo(RM.email)).toHaveLength(1);
  });

  it("a watcher whose step does not list booking_done is not copied on the closure", async () => {
    await publish({ ...DESK, steps: [{ ...V2_STEPS[0], watcherEvents: ["submitted", "approved"] }, V2_STEPS[1]] });
    const id = await approvedToDesk();
    mails.length = 0;
    await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA).field("reference", "PNR-X");
    const done = mails.find((m) => /Your Booking has been Processed/.test(String(m.subject)))!;
    expect([done.to, done.cc].flat()).not.toContain(RM.email);
  });

  it("watchers and travel admins can open the documents; someone off the request cannot", async () => {
    const id = await approvedToDesk();
    await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA)
      .field("reference", "PNR-DOC")
      .attach("files", Buffer.from("%PDF voucher"), { filename: "voucher.pdf", contentType: "application/pdf" });
    const ar = await getReq(id);
    const docId = `mb-${ar.meta.bookingDocuments[0].attachmentId}`;
    for (const w of [RM, TA, PL, EMP]) {
      const r = await as(request(app).get(`/api/approvals/requests/${id}/documents/${docId}/download`), w);
      expect(r.status, w.email).toBe(200);
      expect(String(r.body || r.text)).toMatch(/PDF voucher/);
    }
    expect((await as(request(app).get(`/api/approvals/requests/${id}/documents/${docId}/download`), OTHER)).status).toBe(404);
  });
});

/* ───────────────────────── P5 ───────────────────────── */

describe("P5 per-actor sender (email.sender.mode ACTOR)", () => {
  const SENDER = { displayName: "StatusNeo Travel", replyTo: "travel@sn.test" };
  const cfgWith = (mode?: string) => ({ ...DESK, email: { travelAdminEmails: [TA.email], sender: { ...SENDER, ...(mode ? { mode } : {}) } } });
  const via = (name: string) => new RegExp(`^"${name} via Plumtrips" <`);
  const only = (email: string) => {
    const list = mailsTo(email);
    expect(list, email).toHaveLength(1);
    return list[0];
  };

  beforeEach(async () => {
    s3.clear();
    await publish(cfgWith("ACTOR"));
  });

  it("submit: the approver's and the watcher's emails come from the requester, replying to them", async () => {
    await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
    mails.length = 0;
    await submit();
    for (const w of [PL, RM]) {
      const m = only(w.email);
      expect(String(m.from), w.email).toMatch(via("Esha Employee"));
      expect(m.replyTo, w.email).toBe(EMP.email);
    }
  });

  it("approval: the requester's and the travel admin's emails come from the project lead", async () => {
    await approvedToDesk();
    for (const w of [EMP, TA]) {
      const m = only(w.email);
      expect(String(m.from), w.email).toMatch(via("Priya Lead"));
      expect(m.replyTo, w.email).toBe(PL.email);
    }
  });

  it("travel admin actions come from the travel admin; ops Mark Done keeps the workspace sender", async () => {
    const id = await approvedToDesk();
    mails.length = 0;
    await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({});
    const sent = mailsTo(EMP.email).find((m) => /^Sent to Plumtrips/.test(String(m.subject)))!;
    expect(String(sent.from)).toMatch(via("Tara Admin"));
    expect(sent.replyTo).toBe(TA.email);

    await col("approvalrequests").updateOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { $set: { stage: "BOOKING_IN_PROGRESS", adminState: "in_progress" } });
    mails.length = 0;
    const { markRequestDone } = await import("../services/approvalProgress.js");
    const { default: ApprovalRequest } = await import("../models/ApprovalRequest.js");
    await markRequestDone({ doc: await ApprovalRequest.findById(id).exec(), admin: { sub: OPS.sub, email: OPS.email, name: "Ops Person" }, comment: "Booked" });
    const done = mails.find((m) => /Your Booking has been Processed/.test(String(m.subject)))!;
    expect(String(done.from)).toMatch(/^"StatusNeo Travel" </);
    expect(done.replyTo).toBe(SENDER.replyTo);
  });

  it("Booked by us: the closure comes from the travel admin who booked it", async () => {
    const id = await approvedToDesk();
    mails.length = 0;
    await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA).field("reference", "PNR-ACT");
    const done = mails.find((m) => /Your Booking has been Processed/.test(String(m.subject)))!;
    expect(String(done.from)).toMatch(via("Tara Admin"));
    expect(done.replyTo).toBe(TA.email);
  });

  it("mode WORKSPACE (the default) is unchanged: every email from the workspace name", async () => {
    await publish(cfgWith());
    await approvedToDesk();
    for (const w of [EMP, TA]) {
      const m = only(w.email);
      expect(String(m.from), w.email).toMatch(/^"StatusNeo Travel" </);
      expect(m.replyTo, w.email).toBe(SENDER.replyTo);
    }
  });

  it("never a staff address or a stranger: those keep the workspace sender", async () => {
    const id = (await submit()).body.request._id;
    const { customerSenderFor } = await import("../services/approvalWorkflow/sender.js");
    const row = { event: "request_approved", kind: "DEFAULT", requestId: id };
    for (const actorEmail of [OPS.email, "ops@plumtrips.com", "stranger@elsewhere.test", ""]) {
      const s = await customerSenderFor({ ...row, actorEmail, actorName: "Someone" });
      expect(s?.from, actorEmail).toMatch(/^"StatusNeo Travel" </);
      expect(s?.replyTo).toBe(SENDER.replyTo);
    }
    // A workspace member who is not on the request still counts.
    await col("workspacememberships").insertOne({ userId: oidOf(OTHER), workspaceId: WS, status: "ACTIVE" } as any);
    expect((await customerSenderFor({ ...row, actorEmail: OTHER.email, actorName: "Omar Other" }))?.from).toMatch(via("Omar Other"));
    const { actorOf } = await import("../services/approvalEmails/channels/email.js");
    expect(actorOf("request_approved", { ar: {}, actorEmail: "x@plumtrips.com", actorName: "X" })).toEqual({ actorName: "", actorEmail: "" });
  });

  it("config: mode is WORKSPACE or ACTOR, default WORKSPACE", () => {
    expect(sanitizeWorkflowConfig(BASE).email.sender.mode).toBe("WORKSPACE");
    expect(sanitizeWorkflowConfig(cfgWith("ACTOR")).email.sender.mode).toBe("ACTOR");
    expect(() => sanitizeWorkflowConfig(cfgWith("PERSON"))).toThrow(/email\.sender\.mode/);
  });
});

/* ───────────────────────── P6 ───────────────────────── */

describe("P6 one-time action links (travel desk email)", () => {
  const TA2 = who("ta2@sn.test", "Tanvi Admin");
  const linkOf = (html: string, intent: string) => {
    const m = new RegExp(`/a/([A-Za-z0-9_-]{22})\\?do=${intent}`).exec(html);
    return m ? m[1] : "";
  };
  const getLink = (t: string) => request(app).get(`/api/public/action-links/${t}`);
  const postLink = (t: string) => request(app).post(`/api/public/action-links/${t}`);

  beforeEach(async () => {
    s3.clear();
    await col("users").insertOne({ _id: oidOf(TA2), workspaceId: WS, email: TA2.email, firstName: "Tanvi", lastName: "Admin", status: "ACTIVE" } as any);
    await publish({ ...DESK, travelDesk: { enabled: true, adminEmails: [TA.email, TA2.email] } });
  });

  /** Approved into the desk; each travel admin's token from their own email. */
  async function deskTokens() {
    const id = await approvedToDesk();
    const html = (w: Who) => String(mailsTo(w.email).find((m) => /^Ready for your travel desk/.test(String(m.subject)))!.html);
    return { id, ta: linkOf(html(TA), "send"), ta2: linkOf(html(TA2), "send"), taBooked: linkOf(html(TA), "booked") };
  }

  it("each travel admin's email carries their own short single-use link, bound to request + step + login + actions", async () => {
    const { id, ta, ta2, taBooked } = await deskTokens();
    expect(ta).toHaveLength(22);
    expect(ta2).toHaveLength(22);
    expect(ta).not.toBe(ta2);
    expect(taBooked).toBe(ta);
    const row: any = await col("actiontokens").findOne({ _id: ta as any });
    expect(row).toMatchObject({ step: "travel_desk", email: TA.email, userId: TA.sub, actions: ["travel_desk_send", "travel_desk_booked", "travel_desk_split"], usedAt: null });
    expect(String(row.requestId)).toBe(String(id));
    const hours = (new Date(row.expiresAt).getTime() - Date.now()) / 3600_000;
    expect(hours).toBeGreaterThan(71);
    expect(hours).toBeLessThanOrEqual(72);
  });

  it("opening the link changes nothing; it shows the request without prices or contacts", async () => {
    const { id, ta } = await deskTokens();
    const r = await getLink(ta);
    expect(r.status).toBe(200);
    expect(r.body.link).toMatchObject({ kind: "travel_desk", state: "OPEN", actions: ["send", "booked"], requesterName: "Esha Employee" });
    expect(JSON.stringify(r.body)).not.toMatch(/@sn\.test|₹|INR/);
    expect((await getReq(id)).adminState).toBe("client_desk");
  });

  it("Send to Plumtrips by link: as that travel admin, once; the other admin's link then says it is sent", async () => {
    const { id, ta, ta2 } = await deskTokens();
    mails.length = 0;
    const r = await postLink(ta).send({ action: "send" });
    expect(r.status).toBe(200);
    const ar = await getReq(id);
    expect(["pending", "assigned"]).toContain(ar.adminState);
    expect(ar.meta.travelDesk).toMatchObject({ state: "SENT", by: expect.objectContaining({ email: TA.email }) });
    expect(ar.history.some((h: any) => /travel_desk_sent$/.test(h.action) && h.userEmail === TA.email)).toBe(true);
    expect(mails.find((m) => /^(New case|Unassigned)/.test(String(m.subject)))).toBeDefined();

    const again = await postLink(ta).send({ action: "send" });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("LINK_USED");
    expect((await getLink(ta)).body.link.state).toBe("USED");

    expect((await getLink(ta2)).body.link).toMatchObject({ state: "SENT", doneBy: "Tara Admin", actions: [] });
    const late = await postLink(ta2).send({ action: "send" });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("ALREADY_SENT");
    // Refused, so not spent.
    expect((await col("actiontokens").findOne({ _id: ta2 as any }))!.usedAt).toBeNull();
  });

  it("Booked by us by link: a reference is required (nothing stored, link still works); then files reach the closure", async () => {
    const { id, ta } = await deskTokens();
    const noRef = await postLink(ta).field("action", "booked").field("reference", "").attach("files", Buffer.from("%PDF x"), { filename: "t.pdf", contentType: "application/pdf" });
    expect(noRef.status).toBe(400);
    expect(noRef.body.code).toBe("REFERENCE_REQUIRED");
    expect(s3.size).toBe(0);
    expect((await col("actiontokens").findOne({ _id: ta as any }))!.usedAt).toBeNull();

    mails.length = 0;
    const r = await postLink(ta)
      .field("action", "booked")
      .field("reference", "AI-PNR9")
      .attach("files", Buffer.from("%PDF-1.4 ticket"), { filename: "ticket.pdf", contentType: "application/pdf" });
    expect(r.status).toBe(200);
    const ar = await getReq(id);
    expect(ar).toMatchObject({ stage: "COMPLETED", adminState: "done" });
    expect(ar.meta.travelDesk).toMatchObject({ state: "BOOKED", reference: "AI-PNR9" });
    const done = mails.find((m) => /Your Booking has been Processed/.test(String(m.subject)))!;
    expect(done.attachments).toHaveLength(1);
    expect([done.cc].flat()).toEqual(expect.arrayContaining([PL.email, TA.email, RM.email]));
    expect((await col("actiontokens").findOne({ _id: ta as any }))!.usedAction).toBe("travel_desk_booked");
  });

  it("refuses an unknown, expired or wrong-action link, and a withdrawn request", async () => {
    const { id, ta, ta2 } = await deskTokens();
    expect((await getLink("A".repeat(22))).status).toBe(404);
    expect((await getLink("short")).status).toBe(404);
    expect((await postLink(ta).send({ action: "approve" })).status).toBe(400);
    await col("actiontokens").updateOne({ _id: ta as any }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await postLink(ta).send({ action: "send" })).status).toBe(410);
    expect((await getLink(ta)).body.link.state).toBe("EXPIRED");
    await as(request(app).put(`/api/approvals/requests/${id}/revoke`), EMP).send({ comment: "Plans changed" });
    expect((await getLink(ta2)).body.link.state).toBe("WITHDRAWN");
    expect((await postLink(ta2).send({ action: "send" })).body.code).toBe("WITHDRAWN");
  });

  it("existing email decision links are unchanged (signed /approval/email links)", async () => {
    await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
    mails.length = 0;
    await submit();
    const html = String(mailsTo(PL.email)[0].html);
    expect(html).toMatch(/\/approval\/email\?token=/);
    expect(html).not.toMatch(/\/a\/[A-Za-z0-9_-]{22}/);
  });

  it("button payloads: ra.<token>.<code> round-trips", async () => {
    const { actionPayload, parseActionPayload } = await import("../services/actionTokens.js");
    const t = "abcdefghijklmnopqrstuv";
    expect(actionPayload(t, "travel_desk_send")).toBe(`ra.${t}.s`);
    expect(parseActionPayload(`ra.${t}.b`)).toEqual({ token: t, action: "travel_desk_booked" });
    expect(parseActionPayload(`ra.${t}.z`)).toBeNull();
    expect(parseActionPayload("ra.short.s")).toBeNull();
  });
});

/* ───────────────────────── §25 C ───────────────────────── */

describe("§25 C per-service options and the queue's per-service data", () => {
  const PER = (options: any, extra: any = {}) => ({ ...DESK, completion: "ALL_SERVICES_BOOKED", travelDesk: { enabled: true, adminEmails: [TA.email], options }, ...extra });

  beforeEach(async () => {
    await col("customerworkspaces").insertOne({ _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", name: "Plumtrips", status: "ACTIVE", config: { features: {} } } as any);
    await col("userpermissions").insertOne({
      userId: OPS.sub, email: OPS.email, workspaceId: String(HOUSE), universe: "STAFF", status: "active", source: "manual",
      level: { code: "L1", name: "Employee", designation: "" }, modules: { adminQueue: { access: "FULL", scope: "ALL" } },
    } as any);
    await col("users").insertOne({ _id: oidOf(OPS), email: OPS.email, firstName: "Ops", lastName: "Person", roles: ["EMPLOYEE"], status: "ACTIVE" } as any);
  });

  it("config: off by default; split needs ALL_SERVICES_BOOKED; either needs the travel desk on", () => {
    expect(sanitizeWorkflowConfig(DESK).travelDesk.options).toEqual({ edits: false, split: false });
    expect(sanitizeWorkflowConfig(PER({ edits: true, split: true })).travelDesk.options).toEqual({ edits: true, split: true });
    expect(() => sanitizeWorkflowConfig(PER({ split: true }, { completion: "FIRST_BOOKING" }))).toThrow(/split: needs completion ALL_SERVICES_BOOKED/);
    expect(() => sanitizeWorkflowConfig({ ...BASE, travelDesk: { enabled: false, options: { edits: true } } })).toThrow(/turn the travel desk on first/);
    expect(() => sanitizeWorkflowConfig(PER({ edits: "yes" }))).toThrow(/options.edits: must be true or false/);
  });

  it("the request's snapshot carries the options only when one is on (plain desks unchanged)", async () => {
    await publish(PER({ edits: true, split: false }));
    const on = await approvedToDesk();
    expect((await getReq(on)).workflow.travelDesk).toEqual({ enabled: true, adminEmails: [TA.email], options: { edits: true, split: false } });
    await publish(DESK);
    const plain = await approvedToDesk();
    expect((await getReq(plain)).workflow.travelDesk).toEqual({ enabled: true, adminEmails: [TA.email] });
  });

  it("staff rows: the snapshot, each service's key, and each booking's service + handler", async () => {
    await publish(PER({ edits: true, split: true }));
    const id = await approvedToDesk();
    await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({});
    const ar = await getReq(id);
    const key = ar.cartItems[0].itemKey;
    expect(key).toMatch(/^s[0-9a-f]{10}$/);
    await col("manualbookings").insertOne({
      source: "ADMIN_QUEUE", sourceBookingId: ar._id, sourceItemKey: key, type: "FLIGHT", status: "WIP", bookingRef: "MB-QC1",
      assignPersonName: "Ops Person", isActive: true, workspaceId: "x", createdAt: new Date(),
    } as any);
    const r = await asStaff(request(app).get("/api/approvals/admin/approved?adminState=any&includeClosed=1"));
    const row = (r.body.rows || []).find((x: any) => String(x._id) === String(id));
    expect(row.workflow.travelDesk.options).toEqual({ edits: true, split: true });
    expect(row.cartItems[0].itemKey).toBe(key);
    expect(row._bookings[0]).toMatchObject({ bookingRef: "MB-QC1", sourceItemKey: key, assignPersonName: "Ops Person", status: "WIP" });
  });
});

/* ───────────────────────── §25 A ───────────────────────── */

describe("§25 A travel admin: note, preferences, added service, not needed (on Send to Plumtrips)", () => {
  const EDITS = { ...DESK, completion: "ALL_SERVICES_BOOKED", travelDesk: { enabled: true, adminEmails: [TA.email], options: { edits: true, split: false } } };
  const trav = [{ kind: "manual", firstName: "Asha", lastName: "Rao" }];
  const hotelA = { type: "hotel", title: "Delhi hotel", qty: 1, price: 0, meta: { city: "Delhi", travelScope: "domestic", checkIn: "2027-03-12", checkOut: "2027-03-14", rooms: 1, adults: 1, starRating: "3 Star", travellers: trav } };
  const cabA = { type: "cab", title: "Airport → hotel", qty: 1, price: 0, meta: { city: "Delhi", travelScope: "domestic", tripType: "oneway", pickup: "DEL T1", drop: "Aerocity", pickupDate: "2027-03-12", pickupTime: "10:30", travellers: trav } };

  beforeEach(async () => {
    await col("customerworkspaces").insertOne({ _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", name: "Plumtrips", status: "ACTIVE", config: { features: {} } } as any);
  });

  /** Flight + hotel, approved by the project lead, waiting at the desk. */
  async function twoServicesAtDesk() {
    await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
    const sub = await as(request(app).post("/api/approvals/requests"), EMP).send({ cartItems: [flight, hotelA] });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    const id = sub.body.request._id;
    expect((await act(id, PL, "approved")).status).toBe(200);
    expect((await getReq(id)).adminState).toBe("client_desk");
    mails.length = 0;
    return id;
  }
  const send = (id: any, body: any) => as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send(body);

  it("option off: edits are refused (nothing changes); a plain send works as before", async () => {
    await publish({ ...EDITS, travelDesk: { enabled: true, adminEmails: [TA.email] } });
    const id = await twoServicesAtDesk();
    const r = await send(id, { note: "Prefer morning flights" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("EDITS_NOT_ENABLED");
    expect((await getReq(id)).adminState).toBe("client_desk");
    expect((await send(id, {})).status).toBe(200);
  });

  it("note + a preference + an added cab + a service not needed: stored beside the requester's values, in the history and the emails", async () => {
    await publish(EDITS);
    const id = await twoServicesAtDesk();
    const before = await getReq(id);
    const [fKey, hKey] = before.cartItems.map((i: any) => i.itemKey);
    const r = await send(id, {
      note: "Client meeting moved to 11 am; please book close to Aerocity.",
      changes: [{ key: hKey, preferences: { starRating: "5 Star", locationPreference: "Aerocity" } }],
      added: [cabA],
      notNeeded: [{ key: fKey, reason: "Travelling by company car" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ar = await getReq(id);
    expect(["pending", "assigned"]).toContain(ar.adminState);
    expect(ar.meta.travelDesk).toMatchObject({ state: "SENT", note: "Client meeting moved to 11 am; please book close to Aerocity." });
    // The requester's values stay; the travel desk's sit beside them.
    expect(ar.cartItems[1].meta.starRating).toBe("3 Star");
    expect(ar.cartItems[1].meta.deskPreferences).toEqual({ starRating: "5 Star", locationPreference: "Aerocity" });
    expect(ar.cartItems).toHaveLength(3);
    expect(ar.cartItems[2]).toMatchObject({ type: "cab", itemKey: expect.stringMatching(/^s[0-9a-f]{10}$/), meta: expect.objectContaining({ addedBy: expect.objectContaining({ email: TA.email, name: "Tara Admin" }) }) });
    expect(ar.meta.services[fKey]).toMatchObject({ status: "NOT_NEEDED", reason: "Travelling by company car", via: "travel_desk" });
    expect(ar.cartItems[0].itemKey).toBe(fKey); // never deleted
    const h = ar.history.at(-1);
    expect(h.action).toBe("travel_desk_sent");
    expect(h.comment).toMatch(/Note: Client meeting moved.*Star rating: 5 Star.*Added: Cab.*Not needed: Flight · BLR → BOM — Travelling by company car/);
    const ops = mails.find((m) => /^(New case|Unassigned)/.test(String(m.subject)))!;
    expect(String(ops.html)).toMatch(/Travel desk note/);
    expect(String(ops.html)).toMatch(/Star rating: 5 Star/);
    expect(String(ops.html)).toMatch(/Added: Cab/);
    expect(String(mailsTo(EMP.email).find((m) => /^Sent to Plumtrips/.test(String(m.subject)))!.html)).toMatch(/Client meeting moved to 11 am/);
    expect(String(mailsTo(RM.email)[0].html)).toMatch(/Travel desk changes/);
    // Completion counts the not-needed flight: hotel + cab booked = done.
    const { serviceCoverage } = await import("../services/bookingDocuments.js");
    await col("manualbookings").insertMany([
      { source: "ADMIN_QUEUE", sourceBookingId: ar._id, sourceItemKey: hKey, type: "HOTEL", status: "CONFIRMED", isActive: true },
      { source: "ADMIN_QUEUE", sourceBookingId: ar._id, sourceItemKey: ar.cartItems[2].itemKey, type: "CAB", status: "CONFIRMED", isActive: true },
    ] as any[]);
    const cover = await serviceCoverage(ar, {});
    expect(cover.missing).toEqual([]);
    expect(cover.lines.map((l: any) => l.state)).toEqual(["NOT_NEEDED", "BOOKED", "BOOKED"]);
  });

  it("refused with nothing changed: a field it can't set, a service not on the request, every service not needed, a bad added service", async () => {
    await publish(EDITS);
    const id = await twoServicesAtDesk();
    const [fKey, hKey] = (await getReq(id)).cartItems.map((i: any) => i.itemKey);
    const cases: Array<[any, string]> = [
      [{ changes: [{ key: hKey, preferences: { price: "100" } }] }, "INVALID_PREFERENCE"],
      [{ changes: [{ key: "s0000000000", preferences: { notes: "x" } }] }, "ITEM_NOT_ON_REQUEST"],
      [{ notNeeded: [{ key: fKey, reason: "no" }] }, "REASON_REQUIRED"],
      [{ notNeeded: [{ key: fKey, reason: "Not going" }, { key: hKey, reason: "Not going" }] }, "NOTHING_TO_SEND"],
      [{ added: [{ type: "hotel", meta: { city: "" } }] }, ""],
      [{ note: "x".repeat(1001) }, "NOTE_TOO_LONG"],
    ];
    for (const [body, code] of cases) {
      const r = await send(id, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      if (code) expect(r.body.code).toBe(code);
    }
    const ar = await getReq(id);
    expect(ar.adminState).toBe("client_desk");
    expect(ar.cartItems).toHaveLength(2);
    expect(ar.meta.services).toBeUndefined();
    expect(mails).toHaveLength(0);
  });

  it("the one-time link carries the same edits; its page lists the services (no prices)", async () => {
    await publish(EDITS);
    const id = await twoServicesAtDesk();
    // The approval issued the links; take Tara's.
    const tok: any = await col("actiontokens").findOne({ email: TA.email, requestId: new mongoose.Types.ObjectId(String(id)) });
    const view = await request(app).get(`/api/public/action-links/${tok._id}`);
    expect(view.body.link.edits).toBe(true);
    expect(view.body.link.services.map((s: any) => [s.type, s.label])).toEqual([
      ["FLIGHT", "Flight · BLR → BOM · 2027-03-12"],
      ["HOTEL", "Hotel · Delhi · 2027-03-12"],
    ]);
    expect(view.body.link.services[1].preferences).toEqual({ starRating: "3 Star" });
    const hKey = view.body.link.services[1].key;
    const r = await request(app).post(`/api/public/action-links/${tok._id}`).send({ action: "send", note: "By link", changes: [{ key: hKey, preferences: { mealPlan: "Breakfast" } }] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ar = await getReq(id);
    expect(ar.meta.travelDesk.note).toBe("By link");
    expect(ar.cartItems[1].meta.deskPreferences).toEqual({ mealPlan: "Breakfast" });
    expect(ar.history.at(-1)).toMatchObject({ action: "email_travel_desk_sent" });
  });
});

/* ───────────────────────── §25 B ───────────────────────── */

describe("§25 B per-service split: booked by us / send to Plumtrips / not needed", () => {
  const SPLIT = { ...DESK, completion: "ALL_SERVICES_BOOKED", travelDesk: { enabled: true, adminEmails: [TA.email], options: { edits: true, split: true } } };
  const trav = [{ kind: "manual", firstName: "Asha", lastName: "Rao" }];
  const hotelB = { type: "hotel", title: "Delhi hotel", qty: 1, price: 0, meta: { city: "Delhi", travelScope: "domestic", checkIn: "2027-03-12", checkOut: "2027-03-14", rooms: 1, adults: 1, travellers: trav } };
  const cabB = { type: "cab", title: "Airport → hotel", qty: 1, price: 0, meta: { city: "Delhi", travelScope: "domestic", tripType: "oneway", pickup: "DEL T1", drop: "Aerocity", pickupDate: "2027-03-12", pickupTime: "10:30", travellers: trav } };

  beforeEach(async () => {
    s3.clear();
    await col("customerworkspaces").insertOne({ _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", name: "Plumtrips", status: "ACTIVE", config: { features: {} } } as any);
    await col("userpermissions").insertOne({
      userId: OPS.sub, email: OPS.email, workspaceId: String(HOUSE), universe: "STAFF", status: "active", source: "manual",
      level: { code: "L1", name: "Employee", designation: "" }, modules: { adminQueue: { access: "FULL", scope: "ALL" } },
    } as any);
    await col("users").insertOne({ _id: oidOf(OPS), email: OPS.email, firstName: "Ops", lastName: "Person", roles: ["EMPLOYEE"], status: "ACTIVE" } as any);
    await publish(SPLIT);
  });

  async function threeAtDesk() {
    await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
    const sub = await as(request(app).post("/api/approvals/requests"), EMP).send({ cartItems: [flight, hotelB, cabB] });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    const id = sub.body.request._id;
    expect((await act(id, PL, "approved")).status).toBe(200);
    const keys = (await getReq(id)).cartItems.map((i: any) => i.itemKey);
    mails.length = 0;
    return { id, keys };
  }
  const split = (id: any, items: any[], files: Array<[string, string]> = [], note = "") => {
    let r = as(request(app).post(`/api/approvals/requests/${id}/travel-desk/split`), TA).field("items", JSON.stringify(items)).field("fileKeys", JSON.stringify(files.map(([k]) => k)));
    if (note) r = r.field("note", note);
    for (const [, name] of files) r = r.attach("files", Buffer.from(`%PDF ${name}`), { filename: name, contentType: "application/pdf" });
    return r;
  };

  it("mixed: the flight booked by us, the hotel sent, the cab not needed — ops gets only the hotel; its booking completes it; the closure lists who booked what", async () => {
    const { id, keys } = await threeAtDesk();
    const [f, h, c] = keys;
    const r = await split(id, [
      { key: f, choice: "booked", reference: "6E-SPLIT1" },
      { key: h, choice: "send" },
      { key: c, choice: "not_needed", reason: "Office car" },
    ], [[f, "eticket.pdf"]], "Hotel near the office please");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    let ar = await getReq(id);
    expect(["pending", "assigned"]).toContain(ar.adminState);
    expect(ar.meta.travelDesk).toMatchObject({ state: "SENT", split: true, note: "Hotel near the office please" });
    expect(ar.meta.services[f]).toMatchObject({ status: "CLIENT_BOOKED", reference: "6E-SPLIT1", by: expect.objectContaining({ name: "Tara Admin" }) });
    expect(ar.meta.services[c]).toMatchObject({ status: "NOT_NEEDED", reason: "Office car" });
    expect(ar.meta.services[h]).toBeUndefined();
    expect(ar.meta.bookingDocuments).toEqual([expect.objectContaining({ filename: "eticket.pdf", itemKey: f, manualBookingId: "travel-desk", source: "TRAVEL_DESK" })]);
    expect(ar.history.at(-1)).toMatchObject({ action: "travel_desk_split", comment: expect.stringMatching(/Booked by the travel desk: Flight · BLR → BOM — 6E-SPLIT1; Sent to Plumtrips: Hotel · Delhi; Not needed: Cab · Delhi — Office car/) });
    // In the ops queue (staff lists), with only the hotel to book.
    const { serviceCoverage, syncRequestFromManualBooking } = await import("../services/bookingDocuments.js");
    expect((await serviceCoverage(ar, {})).missingKeys).toEqual([h]);
    expect(String(mails.find((m) => /^(New case|Unassigned)/.test(String(m.subject)))!.html)).toMatch(/Sent to Plumtrips: Hotel · Delhi/);
    // Ops books the hotel → complete, closure with the table and both files.
    await col("approvalrequests").updateOne({ _id: ar._id }, { $set: { stage: "BOOKING_IN_PROGRESS", adminState: "in_progress" } });
    const bookingId = new mongoose.Types.ObjectId();
    const booking = {
      _id: bookingId, source: "ADMIN_QUEUE", sourceBookingId: ar._id, sourceItemKey: h, type: "HOTEL", status: "CONFIRMED", isActive: true, bookingRef: "MB-HTL1", supplierName: "Taj",
      attachments: [{ _id: new mongoose.Types.ObjectId(), type: "voucher", originalFilename: "voucher.pdf", s3Key: "test/voucher.pdf", mimeType: "application/pdf" }],
    };
    await col("manualbookings").insertOne(booking as any);
    mails.length = 0;
    const out = await syncRequestFromManualBooking(booking, { sub: OPS.sub, email: OPS.email, name: "Ops Person" });
    expect(out).toBe("completed");
    ar = await getReq(id);
    expect(ar.stage).toBe("COMPLETED");
    expect(ar.meta.bookingDocuments.map((d: any) => d.filename).sort()).toEqual(["eticket.pdf", "voucher.pdf"]);
    const done = mails.find((m) => /Your Booking has been Processed/.test(String(m.subject)))!;
    const html = String(done.html);
    expect(html).toMatch(/Who booked what/);
    expect(html).toMatch(/Booked by StatusNeo&#39;s travel desk \(Tara Admin, 6E-SPLIT1\)|Booked by StatusNeo's travel desk \(Tara Admin, 6E-SPLIT1\)/);
    expect(html).toMatch(/Booked by Plumtrips \(MB-HTL1, Taj\)/);
    expect(html).toMatch(/Not needed — Office car/);
    expect((done.attachments || []).map((a: any) => a.filename).sort()).toEqual(["eticket.pdf", "voucher.pdf"]);
  });

  it("nothing sent: all booked by us (or not needed) — complete now, not in any staff queue, closure lists each service", async () => {
    const { id, keys } = await threeAtDesk();
    const [f, h, c] = keys;
    const r = await split(id, [
      { key: f, choice: "booked", reference: "PNR-A" },
      { key: h, choice: "booked", reference: "HTL-B" },
      { key: c, choice: "not_needed", reason: "Office car" },
    ], [[f, "ticket.pdf"], [h, "voucher.pdf"]]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ar = await getReq(id);
    expect(ar).toMatchObject({ stage: "COMPLETED", adminState: "done" });
    expect(ar.meta.travelDesk).toMatchObject({ state: "BOOKED", reference: "PNR-A, HTL-B" });
    expect(await staffListIds()).not.toContain(String(id));
    const done = mails.find((m) => /Your Booking has been Processed/.test(String(m.subject)))!;
    expect(done.attachments).toHaveLength(2);
    expect(String(done.html)).toMatch(/Who booked what/);
    expect(String(done.html)).toMatch(/Not needed — Office car/);
    expect(await col("travelbookings").countDocuments({ reference: ar._id })).toBe(0);
  });

  it("refused before any file is stored: option off, a missing choice, no reference, a file for a sent service, everything not needed", async () => {
    const { id, keys } = await threeAtDesk();
    const [f, h, c] = keys;
    const all = (over: any = {}) => [{ key: f, choice: "booked", reference: "X" }, { key: h, choice: "send" }, { key: c, choice: "send" }].map((x) => ({ ...x, ...(over[x.key] || {}) }));
    const cases: Array<[any[], Array<[string, string]>, string]> = [
      [[{ key: f, choice: "send" }, { key: h, choice: "send" }], [], "CHOICE_REQUIRED"],
      [all({ [f]: { reference: "" } }), [], "REFERENCE_REQUIRED"],
      [all(), [[h, "x.pdf"]], "FILE_NOT_FOR_BOOKED"],
      [[{ key: f, choice: "not_needed", reason: "no trip" }, { key: h, choice: "not_needed", reason: "no trip" }, { key: c, choice: "not_needed", reason: "no trip" }], [], "NOTHING_TO_SEND"],
      [[...all(), { key: "s0000000000", choice: "send" }], [], "ITEM_NOT_ON_REQUEST"],
    ];
    for (const [items, files, code] of cases) {
      const r = await split(id, items, files);
      expect(r.status, code).toBe(400);
      expect(r.body.code).toBe(code);
    }
    expect(s3.size).toBe(0);
    expect((await getReq(id)).adminState).toBe("client_desk");
    await publish({ ...SPLIT, travelDesk: { enabled: true, adminEmails: [TA.email], options: { edits: true, split: false } } });
    const two = await threeAtDesk();
    const off = await split(two.id, two.keys.map((k: string) => ({ key: k, choice: "send" })));
    expect(off.body.code).toBe("SPLIT_NOT_ENABLED");
  });

  it("the one-time link can split too (links issued before split also work); only the travel admin", async () => {
    const { id, keys } = await threeAtDesk();
    const tok: any = await col("actiontokens").findOne({ email: TA.email, requestId: new mongoose.Types.ObjectId(String(id)) });
    const view = await request(app).get(`/api/public/action-links/${tok._id}`);
    expect(view.body.link).toMatchObject({ split: true, actions: ["send", "booked", "split"] });
    // An older link (send + booked only) may split.
    await col("actiontokens").updateOne({ _id: tok._id }, { $set: { actions: ["travel_desk_send", "travel_desk_booked"] } });
    const r = await request(app)
      .post(`/api/public/action-links/${tok._id}`)
      .field("action", "split")
      .field("items", JSON.stringify([{ key: keys[0], choice: "booked", reference: "LINK-1" }, { key: keys[1], choice: "send" }, { key: keys[2], choice: "send" }]))
      .field("fileKeys", JSON.stringify([keys[0]]))
      .attach("files", Buffer.from("%PDF link"), { filename: "link.pdf", contentType: "application/pdf" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ar = await getReq(id);
    expect(ar.meta.services[keys[0]]).toMatchObject({ status: "CLIENT_BOOKED", reference: "LINK-1" });
    expect(ar.history.at(-1).action).toBe("email_travel_desk_split");
    const other = await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/split`), PL).field("items", "[]").field("fileKeys", "[]");
    expect(other.status).toBe(403);
  });
});

/* ───────────────────────── §25 D ───────────────────────── */

describe("§25 D the project lead sees the travel desk's edits", () => {
  const OPT = (options: any) => ({ ...DESK, completion: "ALL_SERVICES_BOOKED", travelDesk: { enabled: true, adminEmails: [TA.email], options } });
  const trav = [{ kind: "manual", firstName: "Asha", lastName: "Rao" }];
  const hotelD = { type: "hotel", title: "Delhi hotel", qty: 1, price: 0, meta: { city: "Delhi", travelScope: "domestic", checkIn: "2027-03-12", checkOut: "2027-03-14", rooms: 1, adults: 1, starRating: "3 Star", travellers: trav } };
  const cabD = { type: "cab", meta: { city: "Delhi", pickup: "DEL T1", drop: "Aerocity", pickupDate: "2027-03-12", pickupTime: "10:30", tripType: "oneway", travelScope: "domestic" } };

  beforeEach(async () => {
    s3.clear();
    await col("customerworkspaces").insertOne({ _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", name: "Plumtrips", status: "ACTIVE", config: { features: {} } } as any);
  });
  async function atDesk() {
    await col("travellerprofiles").updateOne({ claimedBy: oidOf(EMP) }, { $set: { projectLeadId: oidOf(PL) } });
    const sub = await as(request(app).post("/api/approvals/requests"), EMP).send({ cartItems: [flight, hotelD] });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    const id = sub.body.request._id;
    expect((await act(id, PL, "approved")).status).toBe(200);
    mails.length = 0;
    return { id, keys: (await getReq(id)).cartItems.map((i: any) => i.itemKey) };
  }

  it("send with edits: the project lead gets the FYI with the note and every change", async () => {
    await publish(OPT({ edits: true, split: false }));
    const { id, keys } = await atDesk();
    const r = await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({
      note: "Moved to 11 am",
      changes: [{ key: keys[1], preferences: { starRating: "5 Star" } }],
      added: [cabD],
      notNeeded: [{ key: keys[0], reason: "Company car" }],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const toPl = mailsTo(PL.email);
    expect(toPl.map((m) => m.subject)).toEqual([expect.stringMatching(/^FYI: Esha Employee's travel request was sent to Plumtrips — /)]);
    const html = String(toPl[0].html);
    expect(html).toMatch(/You approved this request/);
    expect(html).toMatch(/Moved to 11 am/);
    expect(html).toMatch(/Star rating: 5 Star/);
    expect(html).toMatch(/Added: Cab · Delhi/);
    expect(html).toMatch(/Not needed: Flight · BLR → BOM — Company car/);
    expect(toPl[0].to).toEqual(PL.email);
  });

  it("split: the project lead gets the FYI too; the closure table marks the added service and the changed preferences", async () => {
    await publish(OPT({ edits: true, split: true }));
    const { id, keys } = await atDesk();
    // Edits first? A split is its own action: here the travel admin books the flight and sends the hotel.
    const r = await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/split`), TA)
      .field("items", JSON.stringify([{ key: keys[0], choice: "booked", reference: "6E-D1" }, { key: keys[1], choice: "send" }]))
      .field("fileKeys", "[]");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(mailsTo(PL.email).map((m) => m.subject)).toEqual([expect.stringMatching(/was sent to Plumtrips/)]);
    expect(String(mailsTo(PL.email)[0].html)).toMatch(/Booked by the travel desk: Flight · BLR → BOM — 6E-D1/);
    // The closure table: an added service and changed preferences (set directly, as a send with edits leaves them).
    const ar = await getReq(id);
    await col("approvalrequests").updateOne({ _id: ar._id }, { $set: { "cartItems.1.meta.deskPreferences": { starRating: "5 Star" }, stage: "BOOKING_IN_PROGRESS", adminState: "in_progress" } } as any);
    await col("approvalrequests").updateOne({ _id: ar._id }, { $push: { cartItems: { type: "cab", itemKey: "sadded00001", meta: { city: "Delhi", addedBy: { name: "Tara Admin" } } } } } as any);
    await col("manualbookings").insertMany([
      { source: "ADMIN_QUEUE", sourceBookingId: ar._id, sourceItemKey: keys[1], type: "HOTEL", status: "CONFIRMED", isActive: true, bookingRef: "MB-H", supplierName: "Taj" },
      { source: "ADMIN_QUEUE", sourceBookingId: ar._id, sourceItemKey: "sadded00001", type: "CAB", status: "CONFIRMED", isActive: true, bookingRef: "MB-C" },
    ] as any[]);
    const { serviceTableRows } = await import("../services/bookingDocuments.js");
    expect(await serviceTableRows(await getReq(id))).toEqual([
      { label: "Flight · BLR → BOM", text: "Booked by StatusNeo's travel desk (Tara Admin, 6E-D1)" },
      { label: "Hotel · Delhi", text: "Booked by Plumtrips (MB-H, Taj). Travel desk changed: Star rating: 3 Star → 5 Star" },
      { label: "Cab · Delhi (added by travel desk)", text: "Booked by Plumtrips (MB-C)" },
    ]);
  });

  it("options off: no FYI to the project lead (a plain travel desk stays as it was)", async () => {
    await publish(OPT({ edits: false, split: false }));
    const { id } = await atDesk();
    expect((await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({})).status).toBe(200);
    expect(mailsTo(PL.email)).toHaveLength(0);
  });
});

/* ─────────── Traveller DOBs on GET /requests/:id, by approval flow ─────────── */

// Travel Clearance 2026-12-24: whoever the "manager" is (the current approver —
// default approver, reporting manager, department head or project lead — or a
// watcher), only the traveller themself and a live Workspace Leader get a full
// DOB. Everyone else gets the mask and the traveller type. Made-up values.
describe("traveller DOBs on GET /requests/:id, for every kind of approver", () => {
  const MASK = "••••-••-••";
  const SELF_DOB = "1991-02-03";
  const KID_DOB = "2018-06-01";
  const familyFlight = {
    ...flight,
    meta: {
      ...flight.meta,
      travelScope: "domestic",
      travellers: [
        { kind: "self" },
        { kind: "manual", firstName: "Kiran", lastName: "Rao", dob: KID_DOB },
        { kind: "manual", firstName: "Asha", lastName: "Rao" }, // domestic, no DOB: "age not given"
      ],
    },
  };
  const logs = () => col("identityaccesslogs").find({}).toArray();
  const dobsSeenBy = async (id: any, w: Who) => {
    const r = await as(request(app).get(`/api/approvals/requests/${String(id)}`), w);
    expect([w.email, r.status]).toEqual([w.email, 200]);
    const item = r.body.request.cartItems[0];
    expect([w.email, item.meta.travellers.map((t: any) => t.paxType)]).toEqual([w.email, ["ADULT", "CHILD", "UNKNOWN"]]);
    expect([w.email, item.meta]).toMatchObject([w.email, { adults: 2, children: 1, infants: 0, ageNotGiven: 1 }]);
    return item.meta.travellers.map((t: any) => t.dob || null);
  };

  beforeEach(async () => {
    await col("travellerprofiles").updateOne(
      { claimedBy: oidOf(EMP) },
      { $set: { dob: SELF_DOB, nationality: "Indian", phone: "+910000000001", projectLeadId: oidOf(PL) } },
    );
    await col("departments").updateOne({ _id: DEPT }, { $set: { managerId: oidOf(OTHER) } });
  });

  const FLOWS: Array<[string, any[], Who, Who[]]> = [
    ["default approver (RM watches)", BASE.steps, DEF, [RM]],
    ["project lead (RM watches)", V2_STEPS, PL, [RM]],
    ["reporting manager approves", [{ key: "rm", label: "Reporting manager approval", type: "REPORTING_MANAGER", role: "APPROVER", fallback: "REFUSE_SUBMIT" }], RM, []],
    ["department head approves", [{ key: "head", label: "Department head approval", type: "DEPARTMENT_HEAD", role: "APPROVER", fallback: "REFUSE_SUBMIT" }], OTHER, []],
  ];
  for (const [label, steps, approver, watchers] of FLOWS) {
    it(`${label}: the approver and watchers get masks; the owner their own; the leader all, logged`, async () => {
      await publish({ ...BASE, steps });
      const r = await as(request(app).post("/api/approvals/requests"), EMP).send({ cartItems: [familyFlight] });
      expect(r.status).toBe(200);
      const id = r.body.request._id;
      const ar = await getReq(id);
      expect(ar.managerEmail).toBe(approver.email);
      expect(ar.cartItems[0].meta.travellers.map((t: any) => t.dob || null)).toEqual([SELF_DOB, KID_DOB, null]); // stored in full

      await col("identityaccesslogs").deleteMany({});
      for (const w of [approver, ...watchers]) expect(await dobsSeenBy(id, w)).toEqual([MASK, MASK, null]);
      expect(await dobsSeenBy(id, EMP)).toEqual([SELF_DOB, MASK, null]);
      expect(await logs()).toHaveLength(0);

      expect(await dobsSeenBy(id, WL)).toEqual([SELF_DOB, KID_DOB, null]);
      const rows = await logs();
      expect(rows.map((x: any) => [String(x.actorUserId), x.basis, x.fields])).toEqual([[WL.sub, "WORKSPACE_LEADER", ["dob"]]]);
      expect(JSON.stringify(rows)).not.toMatch(/1991-02-03|2018-06-01/);
    });
  }

  it("a leader demoted after submit can still open the request, but gets masks; a stranger cannot open it", async () => {
    const id = (await as(request(app).post("/api/approvals/requests"), EMP).send({ cartItems: [familyFlight] })).body.request._id;
    await col("customermembers").updateOne({ email: WL.email }, { $set: { role: "REQUESTER" } });
    expect(await dobsSeenBy(id, WL)).toEqual([MASK, MASK, null]);
    const stranger = await as(request(app).get(`/api/approvals/requests/${String(id)}`), who("nobody@sn.test", "No Body"));
    expect([403, 404]).toContain(stranger.status);
    expect(JSON.stringify(stranger.body)).not.toMatch(/1991-02-03|2018-06-01/);
  });
});
