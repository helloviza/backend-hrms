// apps/backend/src/routes/requestTrailReport.test.ts
//
// §28 piece C (docs/audits/request-workflow-audit.md §28.7, decisions §28.8 5–6):
//   R1  the rules: status words, "1d 4h" calendar durations, open steps run to now.
//   R2  the requests list: pending with whom, dates, time per step, filters.
//   R3  the trail: every action (names, never ids), step routing, desk arrival,
//       emails from the permanent log; customers never see staff-only rows.
//   R4  who may see it: the Workspace Leader (own company), staff (any company).
//   R5  NO MONEY ANYWHERE: fails if a money key or a currency figure reaches the
//       JSON or the Excel file, for the leader or for staff.
//
// Real: approvals router, decisions, workflow engine, emails, outbox, report.
// Stubbed: auth, requireWorkspace, the mail transport, S3, TBO search.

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
const { processOutbox } = await import("../services/emailOutbox.js");
const { clientRequestReportRouter, staffRequestReportRouter } = await import("./requestTrailReport.js");
const { fmtDuration, statusKeyOf, timingsOf } = await import("../services/requestTrailReport.js");
const { isPriceKey } = await import("./approvals.security.js");
const { default: ExcelJS } = await import("exceljs");

const app = express();
app.use(express.json());
app.use("/api/approvals", approvalsRouter);
const { requireAuth } = await import("../middleware/auth.js");
const { requireWorkspace } = await import("../middleware/requireWorkspace.js");
app.use("/api/workspace/request-report", requireAuth, requireWorkspace, clientRequestReportRouter);
app.use("/api/admin/request-report", requireAuth, staffRequestReportRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const WS2 = oid();
const DEPT = oid();

type Who = { sub: string; email: string; name: string; roles: string[]; ws?: any };
const who = (email: string, name: string, roles = ["EMPLOYEE"], ws: any = WS): Who => ({ sub: String(oid()), email, name, roles, ws });
const EMP = who("emp@sn.test", "Esha Employee");
const PL = who("pl@sn.test", "Priya Lead");
const RM = who("rm@sn.test", "Mira Manager");
const DEF = who("bharat@sn.test", "Bharat Default");
const WL = who("wl@sn.test", "Lata Leader", ["WORKSPACE_LEADER"]);
const TA = who("ta@sn.test", "Tara Admin");
const WL2 = who("wl@acme.test", "Ari Acme", ["WORKSPACE_LEADER"], WS2);
const PEOPLE = [EMP, PL, RM, DEF, WL, TA, WL2];
const SUPER: Who = who("root@plumtrips.com", "Sam Super", ["SUPERADMIN"]);
const AGENT: Who = { ...who("agent@plumtrips.com", "Ravi Agent", ["EMPLOYEE"]), ws: "69679a7628330a58d29f2254" };

const as = (r: request.Test, w: Who) =>
  r
    .set("x-test-user", JSON.stringify({ sub: w.sub, _id: w.sub, email: w.email, name: w.name, roles: w.roles, workspaceId: String(w.ws ?? WS) }))
    .set("x-test-ws", String(w.ws ?? WS));
const flight = {
  type: "flight", title: "BLR → BOM", qty: 1, price: 0,
  meta: { origin: "BLR", destination: "BOM", tripType: "oneway", departDate: "2027-03-12", travellers: [{ kind: "manual", firstName: "Asha", lastName: "Rao" }] },
};
const submit = (w: Who = EMP) => as(request(app).post("/api/approvals/requests"), w).send({ cartItems: [flight], purpose: { text: "Client workshop" } });
const act = (id: any, w: Who, action: string, comment?: string) =>
  as(request(app).put(`/api/approvals/requests/${String(id)}/action`), w).send({ action, comment });
const oidOf = (w: Who) => new mongoose.Types.ObjectId(w.sub);
const report = (w: Who, q = "") => as(request(app).get(`/api/workspace/request-report${q}`), w);
const trail = (w: Who, id: any) => as(request(app).get(`/api/workspace/request-report/requests/${String(id)}/trail`), w);
const staff = (path: string) => as(request(app).get(`/api/admin/request-report${path}`), SUPER);

const DESK = {
  enabled: true,
  template: "CUSTOM",
  leadersMayDecide: "OVERRIDE_WITH_REASON",
  steps: [
    { key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", fallback: "SKIP" },
    { key: "pl", label: "Project lead approval", type: "PROJECT_LEAD", role: "APPROVER", fallback: "DEFAULT_APPROVER", selfRule: "NEXT_IN_LINE", samePersonRule: "AUTO_PASS" },
  ],
  email: { travelAdminEmails: [TA.email], sender: { displayName: "StatusNeo Travel", replyTo: "travel@sn.test" } },
  travelDesk: { enabled: true, adminEmails: [TA.email] },
};
const scriptActor = { id: "", name: "test", email: "", kind: "SCRIPT" as const, roles: [] };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("request-trail-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  mails.length = 0;
  failNext.n = 0;
  await col("customerworkspaces").insertMany([
    { _id: WS, customerId: "SN", name: "StatusNeo", companyName: "StatusNeo", status: "ACTIVE", defaultApproverEmails: [DEF.email], config: { travelFlow: "APPROVAL_DIRECT", features: { approvalDirectEnabled: true } } },
    { _id: WS2, customerId: "ACME", name: "Acme", companyName: "Acme", status: "ACTIVE", config: { travelFlow: "APPROVAL_DIRECT", features: { approvalDirectEnabled: true } } },
  ] as any[]);
  await col("users").insertMany(
    PEOPLE.map((p) => ({ _id: oidOf(p), workspaceId: p.ws, email: p.email, firstName: p.name.split(" ")[0], lastName: p.name.split(" ")[1], roles: p.roles, status: "ACTIVE" })) as any[],
  );
  await col("customermembers").insertMany([
    { customerId: "SN", workspaceId: WS, email: WL.email, role: "WORKSPACE_LEADER", isActive: true },
    { customerId: "ACME", workspaceId: WS2, email: WL2.email, role: "WORKSPACE_LEADER", isActive: true },
  ] as any[]);
  await col("departments").insertOne({ _id: DEPT, workspaceId: WS, name: "Engineering", isActive: true } as any);
  await col("travellerprofiles").insertOne({
    workspaceId: WS, firstName: "Esha", lastName: "Employee", email: EMP.email, isActive: true, claimedBy: oidOf(EMP), departmentId: DEPT,
    reportingManagerId: oidOf(RM), projectLeadId: oidOf(PL),
  } as any);
  await saveWorkflowDraft({ workspaceId: WS, config: DESK, actor: scriptActor });
  await publishWorkflowDraft({ workspaceId: WS, actor: scriptActor, changeSummary: "test" });
});

/** EMP raises, PL approves (desk), TA sends to Plumtrips. Then pins the clock: known times for the timing rules. */
async function sentToPlumtrips() {
  const id = (await submit()).body.request._id;
  expect((await act(id, PL, "approved")).status).toBe(200);
  expect((await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({})).status).toBe(200);
  await processOutbox(new Date(Date.now() + 60_000));
  const _id = new mongoose.Types.ObjectId(String(id));
  const ar: any = await col("approvalrequests").findOne({ _id });
  const plIdx = ar.workflow.steps.findIndex((s: any) => s.key === "pl");
  const T = (h: number) => new Date(Date.UTC(2026, 11, 1, 4, 0) + h * 3600_000);
  await col("approvalrequests").updateOne(
    { _id },
    { $set: { createdAt: T(0), [`workflow.steps.${plIdx}.routedAt`]: T(0), [`workflow.steps.${plIdx}.decidedAt`]: T(28), "meta.travelDesk.since": T(28), "meta.travelDesk.sentAt": T(31.5) } },
  );
  return { id, T };
}

/* ───────────────────────── R1 the rules ───────────────────────── */

describe("R1 the rules", () => {
  it('shows calendar time as "1d 4h"', () => {
    const h = 3600_000;
    expect(fmtDuration(28 * h)).toBe("1d 4h");
    expect(fmtDuration(48 * h)).toBe("2d");
    expect(fmtDuration(5 * h + 20 * 60_000)).toBe("5h 20m");
    expect(fmtDuration(35 * 60_000)).toBe("35m");
    expect(fmtDuration(0)).toBe("0m");
    expect(fmtDuration(null)).toBe("");
  });

  it("names every status in plain words", () => {
    expect(statusKeyOf({ status: "pending", stage: "REQUEST_RAISED" })).toBe("awaiting_approval");
    expect(statusKeyOf({ status: "pending", stage: "REQUEST_NEEDS_CLARIFICATION" })).toBe("clarification");
    expect(statusKeyOf({ status: "approved", adminState: "client_desk" })).toBe("at_desk");
    expect(statusKeyOf({ status: "approved", adminState: "assigned" })).toBe("with_plumtrips");
    expect(statusKeyOf({ status: "approved", adminState: "done" })).toBe("booked");
    expect(statusKeyOf({ status: "approved", adminState: "cancelled" })).toBe("cancelled");
    expect(statusKeyOf({ status: "declined", adminState: "cancelled" })).toBe("declined");
    expect(statusKeyOf({ status: "declined", adminState: "cancelled", meta: { revoked: true } })).toBe("withdrawn");
  });

  it("times an open step up to now and closes the total on booking", () => {
    const t = (h: number) => new Date(Date.UTC(2026, 0, 1) + h * 3600_000);
    const ar = {
      status: "approved", adminState: "client_desk", createdAt: t(0),
      workflow: { steps: [{ label: "Lead", role: "APPROVER", status: "APPROVED", routedAt: t(0), decidedAt: t(3) }] },
      meta: { travelDesk: { since: t(3) } },
    };
    const out = timingsOf(ar, t(30));
    expect(out.map((x) => [x.label, x.text, x.open])).toEqual([["Lead", "3h", false], ["Your travel desk", "1d 3h", true], ["Total", "1d 6h", true]]);
  });
});

/* ───────────────────────── R2 list + R3 trail ───────────────────────── */

describe("R2 the requests list", () => {
  it("one row per request: requester, purpose, services, status, pending with whom, dates and time per step", async () => {
    const { id, T } = await sentToPlumtrips();
    const r = await report(WL);
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toMatch(/no-store/);
    const row = r.body.rows.find((x: any) => x.id === String(id));
    expect(row).toMatchObject({
      requester: { name: "Esha Employee", email: EMP.email },
      services: ["Flight"],
      status: { key: "with_plumtrips", label: "With Plumtrips" },
      currentStep: "Booking",
      pendingWith: "Plumtrips",
      dates: { created: T(0).toISOString(), approved: T(28).toISOString(), sentToDesk: T(28).toISOString(), booked: null },
    });
    expect(row.code).toMatch(/^REQ-|\w/);
    const tm = Object.fromEntries(row.timings.map((t: any) => [t.label, [t.text, t.open]]));
    expect(tm["Project lead approval"]).toEqual(["1d 4h", false]);
    expect(tm["Your travel desk"]).toEqual(["3h 30m", false]);
    expect(tm["Plumtrips"][1]).toBe(true);
    expect(tm["Total"][1]).toBe(true);
    expect(r.body.statuses.map((s: any) => s.key)).toContain("at_desk");
  });

  it("at the desk: pending with the desk people by name; awaiting approval: the step and its people", async () => {
    const a = (await submit()).body.request._id;
    const b = (await submit()).body.request._id;
    await act(b, PL, "approved");
    const rows = (await report(WL)).body.rows;
    expect(rows.find((x: any) => x.id === String(a))).toMatchObject({ status: { key: "awaiting_approval" }, currentStep: "Project lead approval", pendingWith: "Priya Lead" });
    expect(rows.find((x: any) => x.id === String(b))).toMatchObject({ status: { key: "at_desk" }, currentStep: "Travel desk", pendingWith: "Travel desk: Tara Admin" });
  });

  it("filters: status, person (anyone involved), dates (IST days), project", async () => {
    const a = (await submit()).body.request._id;
    const b = (await submit()).body.request._id;
    await act(b, PL, "approved");
    const PRJ = oid();
    await col("approvalrequests").updateOne({ _id: new mongoose.Types.ObjectId(String(a)) }, { $set: { createdAt: new Date("2026-11-30T20:00:00Z"), project: { projectId: PRJ, code: "P-1", name: "Apollo", leadName: "Priya Lead" } } });
    const ids = async (q: string) => (await report(WL, q)).body.rows.map((x: any) => x.id).sort();
    expect(await ids("?status=at_desk")).toEqual([String(b)]);
    expect(await ids("?person=tara")).toEqual([String(b)]); // the desk person
    expect(await ids("?person=priya")).toEqual([String(a), String(b)].sort()); // the step assignee
    expect(await ids("?person=nobody")).toEqual([]);
    // 20:00Z on 30 Nov is 01:30 IST on 1 Dec.
    expect(await ids("?from=2026-12-01&to=2026-12-01")).toEqual([String(a)]);
    expect(await ids("?to=2026-11-30")).toEqual([]);
    expect(await ids(`?project=${PRJ}`)).toEqual([String(a)]);
    const row = (await report(WL, `?project=${PRJ}`)).body.rows[0];
    expect(row).toMatchObject({ project: { code: "P-1", name: "Apollo" }, lead: "Priya Lead" });
  });
});

describe("R3 the trail", () => {
  it("every action with who and when, step routing, desk arrival and the emails — customers see only their own people's mail", async () => {
    const { id } = await sentToPlumtrips();
    const r = await trail(WL, id);
    expect(r.status).toBe(200);
    const labels = r.body.events.map((e: any) => e.label);
    expect(labels).toEqual(expect.arrayContaining(["Submitted", "Sent for approval: Project lead approval", "Approved", "Waiting for the travel desk", "Sent to Plumtrips by the travel desk"]));
    const approved = r.body.events.find((e: any) => e.label === "Approved");
    expect(approved.who).toBe("Priya Lead");
    expect(r.body.events.find((e: any) => e.label.startsWith("Sent for approval")).who).toBe("Priya Lead");
    for (const e of r.body.events) expect(e.who).not.toMatch(/^[0-9a-f]{24}$/);
    // Emails: from the permanent log, customer audience only, no Plumtrips recipients.
    expect(r.body.emails.length).toBeGreaterThan(0);
    for (const m of r.body.emails) {
      for (const to of [...m.to, ...m.cc]) expect(to).not.toMatch(/@(plumtrips|helloviza)\.com$/);
      expect(m.error).toBeUndefined();
    }
    const staffView = await staff(`/w/${WS}/requests/${id}/trail`);
    expect(staffView.status).toBe(200);
    expect(staffView.body.emails.length).toBeGreaterThanOrEqual(r.body.emails.length);
  });

  it("a step's routing shows just after the action that routed it (real clock)", async () => {
    const id = (await submit()).body.request._id;
    await act(id, PL, "approved");
    const labels = (await trail(WL, id)).body.events.filter((e: any) => e.kind !== "email").map((e: any) => e.label);
    expect(labels.indexOf("Submitted")).toBeLessThan(labels.findIndex((l: string) => l.startsWith("Sent for approval")));
    expect(labels.indexOf("Approved")).toBeLessThan(labels.indexOf("Waiting for the travel desk"));
  });

  it("customers never see staff-only rows; staff actors are the Plumtrips Travel Desk", async () => {
    const { id } = await sentToPlumtrips();
    const _id = new mongoose.Types.ObjectId(String(id));
    await col("approvalrequests").updateOne(
      { _id },
      {
        $push: {
          history: {
            $each: [
              { action: "admin_auto_assigned", at: new Date(), by: "system", assigneeName: "Ravi Agent", comment: "auto" },
              { action: "admin_assigned", at: new Date(), by: AGENT.sub, userEmail: AGENT.email, userName: "Ravi Agent", comment: "Assigned to Ravi" },
              { action: "admin_notify_sent", at: new Date(), by: "system", comment: "to boss@sn.test" },
            ],
          },
        } as any,
        $set: { "meta.adminAssigned": { agentName: "Ravi Agent", agentEmail: AGENT.email } },
      },
    );
    const wl = (await trail(WL, id)).body;
    expect(wl.events.map((e: any) => e.label)).not.toContain("Assigned to an agent (automatic)");
    expect(JSON.stringify(wl)).not.toMatch(/Ravi|agent@plumtrips|boss@sn\.test/);
    expect(wl.events.find((e: any) => e.label === "Assigned to Plumtrips travel desk")).toMatchObject({ who: "Plumtrips Travel Desk", comment: "" });
    expect((await report(WL)).body.rows[0].pendingWith).toBe("Plumtrips");
    const st = (await staff(`/w/${WS}/requests/${id}/trail`)).body;
    expect(JSON.stringify(st)).toMatch(/Ravi Agent/);
    expect((await staff(`/w/${WS}`)).body.rows[0].pendingWith).toBe("Plumtrips (Ravi Agent)");
  });
});

/* ───────────────────────── R4 who may see it ───────────────────────── */

describe("R4 access", () => {
  it("Workspace Leader: own company only; others are refused", async () => {
    const id = (await submit()).body.request._id;
    expect((await report(WL)).status).toBe(200);
    expect((await report(EMP)).status).toBe(403);
    expect((await report(PL)).status).toBe(403);
    expect((await report(SUPER)).body.code).toBe("USE_STAFF_ENTRY");
    // Acme's leader sees nothing of StatusNeo, even by id.
    expect((await report(WL2)).body.rows).toEqual([]);
    expect((await trail(WL2, id)).status).toBe(404);
    expect((await as(request(app).get(`/api/workspace/request-report/export.xlsx`), EMP)).status).toBe(403);
    await col("customermembers").updateOne({ email: WL.email }, { $set: { isActive: false } });
    expect((await report(WL)).status).toBe(403);
  });

  it("staff: any company with Admin Queue access to all cases; nobody else", async () => {
    await submit();
    expect((await staff(`/w/${WS}`)).body.rows).toHaveLength(1);
    expect((await staff("/workspaces")).body.workspaces.map((w: any) => w.name)).toEqual(["Acme", "StatusNeo"]);
    expect((await staff(`/w/${oid()}`)).status).toBe(404);
    expect((await as(request(app).get(`/api/admin/request-report/w/${WS}`), AGENT)).status).toBe(403);
    expect((await as(request(app).get(`/api/admin/request-report/w/${WS}`), WL)).status).toBe(403);
    await col("userpermissions").insertOne({ userId: AGENT.sub, status: "active", modules: { adminQueue: { access: "READ", scope: "OWN" } } } as any);
    expect((await as(request(app).get(`/api/admin/request-report/w/${WS}`), AGENT)).status).toBe(403);
    await col("userpermissions").updateOne({ userId: AGENT.sub }, { $set: { "modules.adminQueue.scope": "ALL" } });
    expect((await as(request(app).get(`/api/admin/request-report/w/${WS}`), AGENT)).status).toBe(200);
  });
});

/* ───────────────────────── R5 no money, anywhere ───────────────────────── */

const MONEY_TEXT = /₹|\bINR\b|\bRs\.?\s*\d|\d\s*\/-|12,400|32000|9,999|5432|4,200|26000/i;
function moneyKeys(v: any, path = ""): string[] {
  if (!v || typeof v !== "object") return [];
  if (Array.isArray(v)) return v.flatMap((x, i) => moneyKeys(x, `${path}[${i}]`));
  return Object.keys(v).flatMap((k) => [...(isPriceKey(k) ? [`${path}.${k}`] : []), ...moneyKeys(v[k], `${path}.${k}`)]);
}
async function workbookText(buf: Buffer): Promise<string> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as any); // exceljs types an older Buffer
  const out: string[] = [];
  wb.eachSheet((ws) => ws.eachRow((row) => row.eachCell((c) => out.push(String(c.text ?? c.value ?? "")))));
  return out.join("\n");
}
const binary = (r: request.Test) => r.buffer(true).parse((res, cb) => {
  const chunks: Buffer[] = [];
  res.on("data", (c: Buffer) => chunks.push(c));
  res.on("end", () => cb(null, Buffer.concat(chunks)));
});

describe("R5 no money fields anywhere (§28.8 5)", () => {
  it("a request full of prices leaks no money key and no currency figure — list, trail and Excel, leader and staff", async () => {
    const { id } = await sentToPlumtrips();
    const _id = new mongoose.Types.ObjectId(String(id));
    await col("approvalrequests").updateOne(
      { _id },
      {
        $set: {
          "cartItems.0.price": 5432, "cartItems.0.meta.fare": 5432, "cartItems.0.meta.totalAmount": 5432,
          bookingAmount: 26000, actualBookingPrice: 32000, "meta.quotedPrice": 4200, "meta.travelDesk.note": "Fare ₹ 4,200 per night",
          "workflow.purpose": { code: "", text: "Client visit, budget Rs. 9,999" },
        },
        $push: {
          history: { $each: [
            { action: "admin_done", at: new Date(), by: SUPER.sub, userName: "Sam Super", userEmail: SUPER.email, comment: "Booked at ₹ 12,400 [ACTUAL_PRICE:32000] total 26000/-" },
            { action: "clarification_requested", at: new Date(), by: PL.sub, userEmail: PL.email, comment: "Is INR 9,999 ok?" },
          ] },
          clarifications: { kind: "question", text: "Fare: 12,400 — too high?", at: new Date(), byEmail: PL.email, byName: "Priya Lead" },
        } as any,
      },
    );
    await col("requestemaillogs").insertOne({
      workspaceId: WS, requestId: _id, outboxId: oid(), event: "request_submitted_approver", audience: "customer", to: [PL.email], cc: [],
      subject: "Approval needed — quote ₹ 9,999", status: "FAILED", attempts: 1, queuedAt: new Date(), lastError: "SMTP said INR 5432", source: "LIVE",
    } as any);

    const bodies: Array<[string, any]> = [
      ["leader list", (await report(WL)).body],
      ["leader trail", (await trail(WL, id)).body],
      ["staff list", (await staff(`/w/${WS}`)).body],
      ["staff trail", (await staff(`/w/${WS}/requests/${id}/trail`)).body],
    ];
    for (const [what, body] of bodies) {
      expect(moneyKeys(body), what).toEqual([]);
      // Durations (ms), timestamps and ids are numbers by design; every other figure must be gone.
      const json = JSON.stringify(body).replace(/"ms":\d+/g, "").replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "").replace(/[0-9a-f]{24}/g, "");
      expect((json.match(MONEY_TEXT) || []).map((m) => json.slice(Math.max(0, json.indexOf(m) - 60), json.indexOf(m) + 30)), what).toEqual([]);
    }
    // The trail still carries the rows, just without the figures.
    expect(bodies[1][1].events.some((e: any) => e.label === "Booked by Plumtrips")).toBe(true);

    for (const [what, r] of [
      ["leader xlsx", binary(as(request(app).get("/api/workspace/request-report/export.xlsx"), WL))],
      ["staff xlsx", binary(as(request(app).get(`/api/admin/request-report/w/${WS}/export.xlsx`), SUPER))],
    ] as Array<[string, request.Test]>) {
      const res = await r;
      expect(res.status, what).toBe(200);
      expect(res.headers["content-disposition"]).toMatch(/StatusNeo-travel-requests-.*\.xlsx/);
      const text = await workbookText(res.body);
      expect(text, what).toMatch(/Booked by Plumtrips/);
      expect(text, what).not.toMatch(MONEY_TEXT);
    }
  });

  it("the row shape is a fixed whitelist", async () => {
    await submit();
    const row = (await report(WL)).body.rows[0];
    expect(Object.keys(row).sort()).toEqual(["code", "currentStep", "dates", "elapsed", "id", "lead", "pendingWith", "project", "purpose", "requester", "services", "status", "timings"]);
  });
});
