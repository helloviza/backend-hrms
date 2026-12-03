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
    expect(sanitizeWorkflowConfig({ ...BASE, travelDesk: { enabled: true } }).travelDesk).toEqual({ enabled: true, adminEmails: [TA.email] });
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
    expect(row).toMatchObject({ step: "travel_desk", email: TA.email, userId: TA.sub, actions: ["travel_desk_send", "travel_desk_booked"], usedAt: null });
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
