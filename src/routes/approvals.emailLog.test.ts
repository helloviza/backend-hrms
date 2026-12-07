// apps/backend/src/routes/approvals.emailLog.test.ts
//
// §28 piece A (docs/audits/request-workflow-audit.md §28.5, §28.8):
//   E1  every approval email about a request is in the permanent
//       RequestEmailLog — type, to / cc, from name, reply-to, subject,
//       attachment names, sent time, status — never a body; retries and
//       failures update the same row; rows can't be deleted; other mail
//       (CSTEP, payment links…) is not logged.
//   E2  the backfill script: dry run writes nothing; apply copies one
//       workspace's outbox rows once; never overwrites a live row.
//   E3  a history row when a request arrives at the client's travel desk.
//   E4  a travel admin with SBT on still sees the Travel desk tab.
//
// Real: approvals router, decisions, workflow engine, email map / dispatch /
// templates, outbox, log. Stubbed: auth, requireWorkspace, the mail transport.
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

const { mails, failNext } = vi.hoisted(() => ({ mails: [] as any[], failNext: { n: 0, to: "", subject: /./ as RegExp } }));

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
    if (failNext.n > 0 && [m.to].flat().map(String).includes(failNext.to) && failNext.subject.test(String(m.subject))) {
      failNext.n--;
      return { ok: false, error: "SMTP down (test)" };
    }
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
const { saveWorkflowDraft, publishWorkflowDraft } = await import("../services/approvalWorkflow/store.js");
const { processOutbox, enqueueEmail, RETRY_DELAYS_MS } = await import("../services/emailOutbox.js");
const { default: RequestEmailLog, EMAIL_LOG_KEEP } = await import("../models/RequestEmailLog.js");
const { runEmailLogBackfill } = await import("../scripts/request-email-log-backfill.js");
const { splitFrom } = await import("../services/requestEmailLog.js");

const app = express();
app.use(express.json());
app.use("/api/approvals", approvalsRouter);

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
const TB = who("tb@sn.test", "Tom Booker");
const OTHER = who("other@sn.test", "Omar Other");
const PEOPLE = [EMP, PL, RM, DEF, WL, TA, TB, OTHER];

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
const logsOf = async (id: any) => col("requestemaillogs").find({ requestId: new mongoose.Types.ObjectId(String(id)) }).sort({ queuedAt: 1, _id: 1 }).toArray();

const DESK = {
  enabled: true,
  template: "CUSTOM",
  leadersMayDecide: "OVERRIDE_WITH_REASON",
  steps: [
    { key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", fallback: "SKIP" },
    { key: "pl", label: "Project lead approval", type: "PROJECT_LEAD", role: "APPROVER", fallback: "DEFAULT_APPROVER", selfRule: "NEXT_IN_LINE", samePersonRule: "AUTO_PASS" },
  ],
  email: { travelAdminEmails: [TA.email], sender: { displayName: "StatusNeo Travel", replyTo: "travel@sn.test" } },
  travelDesk: { enabled: true, adminEmails: [TA.email, TB.email] },
};
const actor = { id: "", name: "test", email: "", kind: "SCRIPT" as const, roles: [] };
async function publish(cfg: any = DESK) {
  await saveWorkflowDraft({ workspaceId: WS, config: cfg, actor });
  await publishWorkflowDraft({ workspaceId: WS, actor, changeSummary: "test" });
}

/** EMP raises; PL approves in-app; the request is now at the travel desk. */
async function approvedToDesk() {
  const id = (await submit()).body.request._id;
  const r = await act(id, PL, "approved");
  expect(r.status).toBe(200);
  return id;
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("approval-email-log-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await RequestEmailLog.syncIndexes();
  mails.length = 0;
  failNext.n = 0;
  s3.clear();
  await col("customerworkspaces").insertOne({
    _id: WS, customerId: "SN", name: "StatusNeo", companyName: "StatusNeo", status: "ACTIVE", defaultApproverEmails: [DEF.email],
    config: { travelFlow: "APPROVAL_DIRECT", features: { approvalDirectEnabled: true } },
  } as any);
  await col("users").insertMany(
    PEOPLE.map((p) => ({ _id: oidOf(p), workspaceId: WS, email: p.email, firstName: p.name.split(" ")[0], lastName: p.name.split(" ")[1], roles: p.roles, status: "ACTIVE" })) as any[],
  );
  await col("customermembers").insertOne({ customerId: "SN", workspaceId: WS, email: WL.email, role: "WORKSPACE_LEADER", isActive: true } as any);
  await col("departments").insertOne({ _id: DEPT, workspaceId: WS, name: "Engineering", isActive: true } as any);
  await col("travellerprofiles").insertOne({
    workspaceId: WS, firstName: "Esha", lastName: "Employee", email: EMP.email, isActive: true, claimedBy: oidOf(EMP), departmentId: DEPT,
    reportingManagerId: oidOf(RM), projectLeadId: oidOf(PL),
  } as any);
  await publish();
});

/* ───────────────────────── E1 the permanent log ───────────────────────── */

describe("E1 permanent email log", () => {
  it("every approval email about the request has one log row: type, to / cc, from name, reply-to, subject, sent time, status — no body", async () => {
    const id = await approvedToDesk();
    const outbox = await col("emailoutboxes").find({ requestId: new mongoose.Types.ObjectId(String(id)) }).toArray();
    const logs = await logsOf(id);
    expect(outbox.length).toBeGreaterThan(4);
    expect(logs).toHaveLength(outbox.length);
    expect(new Set(logs.map((l) => String(l.outboxId)))).toEqual(new Set(outbox.map((o) => String(o._id))));
    for (const l of logs) {
      expect(l.workspaceId).toEqual(WS);
      expect(l.status).toBe("SENT");
      expect(l.sentAt).toBeInstanceOf(Date);
      expect(l.attempts).toBe(1);
      expect(l.source).toBe("LIVE");
      expect(l.subject).toBeTruthy();
      expect(l.fromAddress).toMatch(/@/);
      // Never a body or file bytes.
      for (const k of ["html", "text", "body", "attachments"]) expect(l).not.toHaveProperty(k);
    }
    const events = logs.map((l) => l.event);
    expect(events).toEqual(expect.arrayContaining(["request_submitted_approver", "request_submitted_confirmation", "request_approved", "travel_desk_pending"]));
    // Customer emails carry the workspace's sender name and reply-to (email level A).
    const desk = logs.filter((l) => l.event === "travel_desk_pending");
    expect(desk.map((l) => l.to).flat().sort()).toEqual([TA.email, TB.email].sort());
    for (const l of desk) expect(l).toMatchObject({ audience: "customer", fromName: "StatusNeo Travel", replyTo: "travel@sn.test" });
    // Each logged mail matches what actually went out.
    const approver = logs.find((l) => l.event === "request_submitted_approver")!;
    const sent = mails.find((m) => [m.to].flat().includes(PL.email) && m.subject === approver.subject);
    expect(sent).toBeDefined();
    expect(approver.to).toEqual([PL.email]);
  });

  it("staff emails are logged as audience staff", async () => {
    const id = await approvedToDesk();
    await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({});
    const ops = (await logsOf(id)).filter((l) => l.event === "ops_new_case" || l.event === "ops_unassigned");
    expect(ops.length).toBeGreaterThan(0);
    for (const l of ops) expect(l.audience).toBe("staff");
  });

  it("a closure with files logs the file names only", async () => {
    const id = await approvedToDesk();
    await as(request(app).post(`/api/approvals/requests/${id}/travel-desk/booked`), TA)
      .field("reference", "6E-PNR42")
      .attach("files", Buffer.from("%PDF-1.4 ticket"), { filename: "ticket.pdf", contentType: "application/pdf" });
    const done = (await logsOf(id)).find((l) => l.event === "booking_done")!;
    expect(done).toBeDefined();
    expect(done.attachmentNames).toEqual(["ticket.pdf"]);
    expect(done.cc).toEqual(expect.arrayContaining([PL.email, TA.email]));
  });

  it("a failed first try is PENDING; the retry that delivers it makes the same row SENT (attempts 2)", async () => {
    failNext.n = 1;
    failNext.to = PL.email;
    failNext.subject = /Approval Needed/;
    const id = (await submit()).body.request._id;
    let row = (await logsOf(id)).find((l) => l.event === "request_submitted_approver")!;
    expect(row).toMatchObject({ status: "PENDING", attempts: 1, lastError: "SMTP down (test)", sentAt: null });
    const r = await processOutbox(new Date(Date.now() + RETRY_DELAYS_MS[0] + 1000));
    expect(r.sent).toBeGreaterThanOrEqual(1);
    const rows = (await logsOf(id)).filter((l) => l.event === "request_submitted_approver");
    expect(rows).toHaveLength(1);
    row = rows[0];
    expect(row).toMatchObject({ status: "SENT", attempts: 2, lastError: "" });
    expect(row.sentAt).toBeInstanceOf(Date);
  });

  it("a permanent failure is FAILED with the error", async () => {
    failNext.n = 5;
    failNext.to = PL.email;
    failNext.subject = /Approval Needed/;
    const id = (await submit()).body.request._id;
    await processOutbox(new Date(Date.now() + RETRY_DELAYS_MS[0] + 1000));
    await processOutbox(new Date(Date.now() + RETRY_DELAYS_MS[0] + RETRY_DELAYS_MS[1] + 5000));
    const row = (await logsOf(id)).find((l) => l.event === "request_submitted_approver")!;
    expect(row).toMatchObject({ status: "FAILED", attempts: 3, lastError: "SMTP down (test)" });
    expect(row.failedAt).toBeInstanceOf(Date);
  });

  it("rows can't be deleted", async () => {
    const id = await approvedToDesk();
    await expect(RequestEmailLog.deleteMany({ workspaceId: WS })).rejects.toThrow(EMAIL_LOG_KEEP);
    await expect(RequestEmailLog.deleteOne({ workspaceId: WS })).rejects.toThrow(EMAIL_LOG_KEEP);
    const one: any = await RequestEmailLog.findOne({ workspaceId: WS });
    await expect(one.deleteOne()).rejects.toThrow(EMAIL_LOG_KEEP);
    expect((await logsOf(id)).length).toBeGreaterThan(0);
  });

  it("other mail is not logged: an unknown event, CSTEP mail, no request", async () => {
    const id = (await submit()).body.request._id;
    const before = (await logsOf(id)).length;
    await enqueueEmail({ event: "payment_link_sent", to: ["x@y.test"], subject: "Pay", html: "<p>x</p>", requestId: id });
    await enqueueEmail({ event: "request_approved", transport: "CSTEP", workspaceId: WS, to: ["x@y.test"], subject: "C", html: "<p>x</p>", requestId: id });
    await enqueueEmail({ event: "request_approved", to: ["x@y.test"], subject: "No request", html: "<p>x</p>" });
    expect((await logsOf(id)).length).toBe(before);
    expect(await col("requestemaillogs").countDocuments({ subject: "No request" })).toBe(0);
  });

  it("splitFrom reads a quoted name, a bare name and a bare address", () => {
    expect(splitFrom('"StatusNeo Travel" <approvals@plumtrips.com>')).toEqual({ name: "StatusNeo Travel", address: "approvals@plumtrips.com" });
    expect(splitFrom("Plumtrips <Confirmations@plumtrips.com>")).toEqual({ name: "Plumtrips", address: "confirmations@plumtrips.com" });
    expect(splitFrom("ops@plumtrips.com")).toEqual({ name: "", address: "ops@plumtrips.com" });
  });
});

/* ───────────────────────── E2 backfill ───────────────────────── */

describe("E2 backfill from the outbox", () => {
  const OTHER_WS = oid();

  async function outboxOnly() {
    // Emails sent before the log existed: outbox rows, no log rows.
    const id = await approvedToDesk();
    await col("requestemaillogs").deleteMany({}); // raw driver: the model refuses deletes
    await col("approvalrequests").insertOne({ _id: oid(), workspaceId: OTHER_WS, frontlinerEmail: "z@o.test", cartItems: [], history: [] } as any);
    const otherReq = (await col("approvalrequests").findOne({ workspaceId: OTHER_WS })) as any;
    await col("emailoutboxes").insertOne({ event: "request_approved", to: ["z@o.test"], cc: [], subject: "Other company", html: "x", status: "SENT", attempts: 1, sentAt: new Date(), requestId: otherReq._id, createdAt: new Date() } as any);
    await col("emailoutboxes").insertOne({ event: "payment_link_sent", to: ["z@o.test"], cc: [], subject: "Not approval", html: "x", status: "SENT", attempts: 1, sentAt: new Date(), requestId: new mongoose.Types.ObjectId(String(id)), createdAt: new Date() } as any);
    return id;
  }

  it("refuses a wrong --expect-db and a bad workspace id", async () => {
    await expect(runEmailLogBackfill({ workspaceId: String(WS), expectDb: "prod", log: () => {} })).rejects.toThrow(/REFUSING: --expect-db/);
    await expect(runEmailLogBackfill({ workspaceId: "nope", expectDb: mongoose.connection.name, log: () => {} })).rejects.toThrow(/REFUSING: --workspace/);
  });

  it("dry run writes nothing; apply copies this workspace's approval emails once; a second run writes nothing", async () => {
    const id = await outboxOnly();
    const approvalRows = (await col("emailoutboxes").find({ requestId: new mongoose.Types.ObjectId(String(id)) }).toArray()).filter((r) => r.event !== "payment_link_sent");
    const dry = await runEmailLogBackfill({ workspaceId: String(WS), expectDb: mongoose.connection.name, log: () => {} });
    expect(dry).toMatchObject({ outcome: "dry-run", logged: approvalRows.length, alreadyLogged: 0, skippedOther: 1, written: 0 });
    expect(await col("requestemaillogs").countDocuments({})).toBe(0);

    const applied = await runEmailLogBackfill({ workspaceId: String(WS), expectDb: mongoose.connection.name, apply: true, log: () => {} });
    expect(applied.written).toBe(approvalRows.length);
    const logs = await logsOf(id);
    expect(logs).toHaveLength(approvalRows.length);
    for (const l of logs) expect(l).toMatchObject({ source: "BACKFILL", status: "SENT", workspaceId: WS });
    expect(logs.find((l) => l.event === "travel_desk_pending")).toMatchObject({ fromName: "StatusNeo Travel", replyTo: "travel@sn.test" });
    // Another company's emails and non-approval emails are left alone.
    expect(await col("requestemaillogs").countDocuments({ subject: { $in: ["Other company", "Not approval"] } })).toBe(0);

    const again = await runEmailLogBackfill({ workspaceId: String(WS), expectDb: mongoose.connection.name, apply: true, log: () => {} });
    expect(again).toMatchObject({ alreadyLogged: approvalRows.length, written: 0 });
  });

  it("never overwrites a row the live code wrote", async () => {
    const id = await approvedToDesk();
    const live = await logsOf(id);
    const r = await runEmailLogBackfill({ workspaceId: String(WS), expectDb: mongoose.connection.name, apply: true, log: () => {} });
    expect(r.written).toBe(0);
    expect((await logsOf(id)).map((l) => l.source)).toEqual(live.map(() => "LIVE"));
  });
});

/* ───────────────────────── E3 arrival at the travel desk ───────────────────────── */

describe("E3 history row on arrival at the travel desk", () => {
  it("the approval adds one 'waiting for the travel desk' row naming the desk, at the arrival time; the requester sees it", async () => {
    const id = await approvedToDesk();
    const ar = await getReq(id);
    const rows = ar.history.filter((h: any) => h.action === "travel_desk_waiting");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ by: "system", actorKind: "system", actorName: "System", comment: "Waiting for the travel desk: Tara Admin, Tom Booker" });
    expect(new Date(rows[0].at).getTime()).toBe(new Date(ar.meta.travelDesk.since).getTime());
    // After the approval row.
    const actions = ar.history.map((h: any) => h.action);
    expect(actions.indexOf("travel_desk_waiting")).toBeGreaterThan(actions.indexOf("approved"));
    const view = await as(request(app).get(`/api/approvals/requests/${id}`), EMP);
    expect(view.body.request.history.some((h: any) => h.action === "travel_desk_waiting" && /Tara Admin/.test(h.comment))).toBe(true);
    // The approver's response already carries it.
    const again = await act((await submit()).body.request._id, PL, "approved");
    expect(again.body.request.history.some((h: any) => h.action === "travel_desk_waiting")).toBe(true);
  });

  it("a Workspace Leader's own request with nobody to approve goes straight to the desk with the same row", async () => {
    // No project lead for the WL, and the step skips → nobody to approve → auto-approved.
    await publish({ ...DESK, steps: [{ ...DESK.steps[1], fallback: "SKIP" }] });
    const r = await submit(WL);
    expect(r.status).toBe(200);
    const ar = await getReq(r.body.request._id);
    expect(ar.adminState).toBe("client_desk");
    expect(ar.history.filter((h: any) => h.action === "travel_desk_waiting")).toHaveLength(1);
  });

  it("no travel desk: no such row", async () => {
    await publish({ ...DESK, travelDesk: { enabled: false } });
    const id = await approvedToDesk();
    expect((await getReq(id)).history.some((h: any) => h.action === "travel_desk_waiting")).toBe(false);
  });
});

/* ───────────────────────── E4 SBT-on travel admin ───────────────────────── */

describe("E4 travel admin with SBT on", () => {
  it("still sees the waiting request in the Travel desk tab; an SBT member who is not a travel admin is still refused", async () => {
    await col("users").updateMany({ email: { $in: [TA.email, OTHER.email] } }, { $set: { sbtEnabled: true } });
    const id = await approvedToDesk();
    const inbox = await as(request(app).get("/api/approvals/requests/inbox?view=all"), TA);
    expect(inbox.status).toBe(200);
    expect(inbox.body.rows.find((r: any) => String(r._id) === String(id))?._bucket).toBe("travel_desk");
    // Prices never reach the client side.
    expect(JSON.stringify(inbox.body)).not.toMatch(/"price"\s*:/);
    const other = await as(request(app).get("/api/approvals/requests/inbox?view=all"), OTHER);
    expect(other.status).toBe(403);
    expect(other.body.code).toBe("SBT_USER_CANNOT_ACCESS_APPROVALS");
    // ...and can act on it.
    expect((await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({})).status).toBe(200);
  });
});
