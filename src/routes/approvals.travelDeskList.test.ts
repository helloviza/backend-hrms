// apps/backend/src/routes/approvals.travelDeskList.test.ts
//
// §28 piece B (docs/audits/request-workflow-audit.md §28.4, §28.8 1–4):
//   L1  scripts/travel-desk-list-migrate.ts — dry run, apply, refusals.
//   L2  the live list: a person added sees waiting requests at once with no
//       backlog email; a person removed loses them at once (email links too);
//       the last person can't be removed; new requests use the live list;
//       closed requests keep theirs; every change is audited and noted on
//       the waiting requests' trail.
//   L3  who may change it: the Workspace Leader (own company), Plumtrips staff.
//   L4  a company without a live list is unchanged.
//
// Real: approvals router, action links, decisions, workflow engine, emails,
// outbox, travel desk list. Stubbed: auth, requireWorkspace, the mail transport.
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
const { default: WorkspaceTravelDesk } = await import("../models/WorkspaceTravelDesk.js");
const { runDeskListMigration } = await import("../scripts/travel-desk-list-migrate.js");
const { clientTravelDeskRouter, staffTravelDeskRouter } = await import("./travelDeskList.js");
const { DESK_CHANGED_ACTION } = await import("../services/travelDeskList.js");

const app = express();
app.use(express.json());
app.use("/api/approvals", approvalsRouter);
app.use("/api/public/action-links", (await import("./actionLinks.js")).default);
const { requireAuth } = await import("../middleware/auth.js");
const { requireWorkspace } = await import("../middleware/requireWorkspace.js");
app.use("/api/workspace/travel-desk", requireAuth, requireWorkspace, clientTravelDeskRouter);
app.use("/api/admin/travel-desk", requireAuth, staffTravelDeskRouter);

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
  await mongoose.connect(mongod.getUri("travel-desk-list-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await WorkspaceTravelDesk.syncIndexes();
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


const SN_DB = "travel-desk-list-test";
const SUPER: Who = who("root@plumtrips.com", "Sam Super", ["SUPERADMIN"]);
const mailsTo = (email: string) => mails.filter((m) => [m.to, m.cc].flat().filter(Boolean).map(String).includes(email));
const migrate = (apply: boolean, extra: Record<string, any> = {}) =>
  runDeskListMigration({ workspaceId: String(WS), expectDb: SN_DB, actor: "Imran (test)", apply, log: () => {}, ...extra });
const desk = (w: Who) => as(request(app).get("/api/workspace/travel-desk"), w);
const addP = (w: Who, body: any) => as(request(app).post("/api/workspace/travel-desk/people"), w).send(body);
const removeP = (w: Who, p: Who, reason?: string) => as(request(app).post(`/api/workspace/travel-desk/people/${p.sub}/remove`), w).send({ reason });
const inboxRow = async (w: Who, id: any) => {
  const r = await as(request(app).get("/api/approvals/requests/inbox?view=all"), w);
  return r.status === 200 ? r.body.rows.find((x: any) => String(x._id) === String(id)) : undefined;
};
const deskAudits = () => col("approvalworkflowaudits").find({ action: /^DESK_/ }).sort({ createdAt: 1 }).toArray();
const linkOf = (html: string, intent: string) => (new RegExp(`/a/([A-Za-z0-9_-]{22})\\?do=${intent}`).exec(html) || [])[1] || "";
const deskMailTo = (w: Who) => mailsTo(w.email).find((m) => /^Ready for your travel desk/.test(String(m.subject)));

/* ───────────────────────── L1 migration ───────────────────────── */

describe("L1 moving a company to the live list (script)", () => {
  it("refuses a wrong --expect-db, no --actor, a bad id, and a person who is not an active login", async () => {
    await expect(migrate(false, { expectDb: "prod" })).rejects.toThrow(/REFUSING: --expect-db/);
    await expect(migrate(false, { actor: "" })).rejects.toThrow(/--actor/);
    await expect(migrate(false, { workspaceId: "nope" })).rejects.toThrow(/--workspace/);
    await publish({ ...DESK, travelDesk: { enabled: true, adminEmails: [TA.email, "ghost@sn.test"] } });
    await expect(migrate(false)).rejects.toThrow(/ghost@sn.test: not an active login/);
    await col("users").updateOne({ email: TB.email }, { $set: { status: "INACTIVE" } });
    await publish({ ...DESK, travelDesk: { enabled: true, adminEmails: [TA.email, TB.email] } });
    await expect(migrate(false)).rejects.toThrow(/tb@sn.test: not an active login/);
  });

  it("dry run writes nothing; apply makes one list (desk + FYI people), syncs open requests, audits; a second run is refused", async () => {
    const id = await approvedToDesk();
    const dry = await migrate(false);
    expect(dry).toMatchObject({ outcome: "dry-run", people: [TA.email, TB.email], openRequests: 1, waiting: 1 });
    expect(await col("workspacetraveldesks").countDocuments()).toBe(0);
    expect((await getReq(id)).workflow.deskListRev).toBeUndefined();

    const out = await migrate(true);
    expect(out).toMatchObject({ outcome: "applied", synced: 1 });
    const row: any = await col("workspacetraveldesks").findOne({ workspaceId: WS });
    expect(row.rev).toBe(1);
    expect(row.people.map((p: any) => [p.email, p.name, p.addedBy.kind])).toEqual([
      [TA.email, "Tara Admin", "SCRIPT"],
      [TB.email, "Tom Booker", "SCRIPT"],
    ]);
    const ar = await getReq(id);
    expect(ar.workflow).toMatchObject({ deskListRev: 1, travelAdminEmails: [TA.email, TB.email], travelDesk: { adminEmails: [TA.email, TB.email] } });
    const audits = await deskAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: "DESK_LIST_CREATED", actor: { kind: "SCRIPT", name: "Imran (test)" } });
    // No emails, no history rows from a migration.
    expect(ar.history.some((h: any) => h.action === DESK_CHANGED_ACTION)).toBe(false);
    await expect(migrate(false)).rejects.toThrow(/already has a live/);
  });
});

/* ───────────────────────── L2 the Workspace Leader changes the list ───────────────────────── */

describe("L2 live list: add / remove", () => {
  it("before the move: the WL sees the workflow's people read-only, and a change is refused", async () => {
    const r = await desk(WL);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ live: false, deskEnabled: true, people: [], workflowPeople: [TA.email, TB.email], entry: "CLIENT" });
    const add = await addP(WL, { email: OTHER.email });
    expect(add.status).toBe(409);
    expect(add.body.code).toBe("NOT_LIVE");
  });

  it("a person added sees the waiting request at once (tab, request, actions) — no backlog email; the trail and the audit say who did it", async () => {
    const id = await approvedToDesk();
    await migrate(true);
    expect(await inboxRow(OTHER, id)).toBeUndefined();
    const before = mails.length;

    const add = await addP(WL, { email: OTHER.email });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ person: { email: OTHER.email, name: "Omar Other" }, waiting: 1 });
    expect(mails.length).toBe(before); // §28.8 3: no backlog emails

    expect((await inboxRow(OTHER, id))?._bucket).toBe("travel_desk");
    const me = await as(request(app).get("/api/approvals/client-desk/me"), OTHER);
    expect(me.body).toMatchObject({ isTravelAdmin: true, waiting: 1 });
    expect((await as(request(app).get(`/api/approvals/requests/${id}`), OTHER)).status).toBe(200);

    const ar = await getReq(id);
    expect(ar.workflow.travelDesk.adminEmails).toEqual([TA.email, TB.email, OTHER.email]);
    expect(ar.workflow.travelAdminEmails).toEqual([TA.email, TB.email, OTHER.email]);
    const row = ar.history.find((h: any) => h.action === DESK_CHANGED_ACTION);
    expect(row).toMatchObject({ comment: "Travel desk changed by Lata Leader: Omar Other added", actorName: "Lata Leader", actorKind: "customer" });
    // The requester sees that row.
    const view = await as(request(app).get(`/api/approvals/requests/${id}`), EMP);
    expect(view.body.request.history.some((h: any) => h.action === DESK_CHANGED_ACTION)).toBe(true);

    const audits = await deskAudits();
    expect(audits.at(-1)).toMatchObject({
      action: "DESK_PERSON_ADDED",
      actor: { kind: "CLIENT_ADMIN", name: "Lata Leader", email: WL.email },
      changes: [{ field: "travelDesk.people", from: [TA.email, TB.email], to: [TA.email, TB.email, OTHER.email] }],
    });
    const list = await desk(WL);
    expect(list.body).toMatchObject({ live: true, waiting: 1 });
    expect(list.body.people.map((p: any) => p.email)).toEqual([TA.email, TB.email, OTHER.email]);
    expect(list.body.people[2]).toMatchObject({ addedBy: "Lata Leader", addedByKind: "CLIENT_ADMIN" });
    const audit = await as(request(app).get("/api/workspace/travel-desk/audit"), WL);
    expect(audit.body.rows[0]).toMatchObject({ action: "DESK_PERSON_ADDED", by: "Lata Leader" });

    // ...and can act on it.
    expect((await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), OTHER).send({})).status).toBe(200);
  });

  it("only active logins of this company; never a Plumtrips address; never twice", async () => {
    await migrate(true);
    for (const [body, code] of [
      [{ email: "stranger@else.test" }, "NOT_ACTIVE_LOGIN"],
      [{ email: "ops@plumtrips.com" }, "STAFF_ADDRESS"],
      [{}, "PERSON_REQUIRED"],
    ] as const) {
      const r = await addP(WL, body);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe(code);
    }
    await col("users").updateOne({ email: OTHER.email }, { $set: { status: "INACTIVE" } });
    expect((await addP(WL, { email: OTHER.email })).body.code).toBe("NOT_ACTIVE_LOGIN");
    const dup = await addP(WL, { userId: TA.sub });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe("ALREADY_ON_DESK");
    // The picker lists active logins of the company only.
    const c = await as(request(app).get("/api/workspace/travel-desk/candidates?q=o"), WL);
    expect(c.status).toBe(200);
    const emails = c.body.people.map((p: any) => p.email);
    expect(emails).toContain(TB.email);
    expect(emails).not.toContain(OTHER.email);
  });

  it("a person removed loses the waiting request at once: tab, request, in-app actions and their email link; the others keep it", async () => {
    const id = await approvedToDesk();
    const taLink = linkOf(String(deskMailTo(TA)!.html), "send");
    expect(taLink).toHaveLength(22);
    await migrate(true);

    const r = await removeP(WL, TA, "Left the travel team");
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ person: { email: TA.email }, waiting: 1 });

    expect(await inboxRow(TA, id)).toBeUndefined();
    expect((await as(request(app).get(`/api/approvals/requests/${id}`), TA)).status).toBe(403);
    expect((await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TA).send({})).status).toBeGreaterThanOrEqual(400);
    const view = await request(app).get(`/api/public/action-links/${taLink}`);
    expect(view.body.link.state).toBe("NOT_ALLOWED");
    const post = await request(app).post(`/api/public/action-links/${taLink}`).send({ action: "send" });
    expect(post.status).toBeGreaterThanOrEqual(400);
    expect((await getReq(id)).adminState).toBe("client_desk");

    const audits = await deskAudits();
    expect(audits.at(-1)).toMatchObject({ action: "DESK_PERSON_REMOVED", reason: "Left the travel team" });
    expect((await getReq(id)).history.at(-1)).toMatchObject({ action: DESK_CHANGED_ACTION, comment: "Travel desk changed by Lata Leader: Tara Admin removed" });

    // TB still can.
    expect((await inboxRow(TB, id))?._bucket).toBe("travel_desk");
    expect((await as(request(app).put(`/api/approvals/requests/${id}/travel-desk/send`), TB).send({})).status).toBe(200);
  });

  it("the last person can't be removed (the message counts what is waiting)", async () => {
    await approvedToDesk();
    await migrate(true);
    expect((await removeP(WL, TA)).status).toBe(200);
    const last = await removeP(WL, TB);
    expect(last.status).toBe(409);
    expect(last.body).toMatchObject({ code: "LAST_PERSON" });
    expect(last.body.error).toMatch(/only person.*Add someone else first; 1 request is waiting/);
    const row: any = await col("workspacetraveldesks").findOne({ workspaceId: WS });
    expect(row.people.map((p: any) => p.email)).toEqual([TB.email]);
    expect((await removeP(WL, OTHER)).status).toBe(404);
  });

  it("a new request uses the live list: the desk email goes to the people on it now", async () => {
    await migrate(true);
    await addP(WL, { email: OTHER.email });
    await removeP(WL, TA);
    mails.length = 0;
    const id = await approvedToDesk();
    expect((await getReq(id)).workflow).toMatchObject({ travelAdminEmails: [TB.email, OTHER.email], travelDesk: { adminEmails: [TB.email, OTHER.email] }, deskListRev: 3 });
    expect(deskMailTo(OTHER)).toBeDefined();
    expect(deskMailTo(TB)).toBeDefined();
    expect(deskMailTo(TA)).toBeUndefined();
  });

  it("a closed request keeps the list it had; an older change landing late changes nothing", async () => {
    const done = await approvedToDesk();
    await as(request(app).post(`/api/approvals/requests/${done}/travel-desk/booked`), TA).field("reference", "6E-PNR1");
    const closed = await getReq(done);
    expect(closed.adminState).not.toBe("client_desk");
    const open = await approvedToDesk();
    await migrate(true);
    await addP(WL, { email: OTHER.email });
    expect(closed.adminState).toBe("done");
    expect((await getReq(done)).workflow.travelDesk.adminEmails).toEqual([TA.email, TB.email]);
    expect((await getReq(done)).workflow.deskListRev).toBeUndefined();
    expect((await getReq(open)).workflow.deskListRev).toBe(2);
    // A stale sync (rev 1) after rev 2 is a no-op.
    const { syncOpenRequests } = await import("../services/travelDeskList.js");
    await syncOpenRequests(WS, { people: [{ userId: TA.sub, email: TA.email, name: "", addedAt: new Date(), addedBy: {} as any }], rev: 1 });
    expect((await getReq(open)).workflow.travelDesk.adminEmails).toEqual([TA.email, TB.email, OTHER.email]);
  });
});

/* ───────────────────────── L3 who may change it ───────────────────────── */

describe("L3 gates", () => {
  it("client entry: Workspace Leader only; staff are sent to their own entry", async () => {
    for (const w of [EMP, TA, PL]) {
      const r = await desk(w);
      expect(r.status).toBe(403);
      expect(r.body.code).toBe("NOT_ALLOWED");
    }
    const s = await desk(SUPER);
    expect(s.status).toBe(403);
    expect(s.body.code).toBe("USE_STAFF_ENTRY");
    // A deactivated leader is refused.
    await col("customermembers").updateOne({ email: WL.email }, { $set: { isActive: false } });
    expect((await desk(WL)).status).toBe(403);
  });

  it("staff entry: any company, audited as Plumtrips staff; others refused", async () => {
    await migrate(true);
    const base = `/api/admin/travel-desk/w/${String(WS)}`;
    const staffAs = (r: request.Test, w: Who) => r.set("x-test-user", JSON.stringify({ sub: w.sub, email: w.email, roles: w.roles }));
    expect((await staffAs(request(app).get(base), EMP)).status).toBe(403);
    expect((await staffAs(request(app).get(`/api/admin/travel-desk/w/${String(oid())}`), SUPER)).status).toBe(404);
    const pick = await staffAs(request(app).get("/api/admin/travel-desk/workspaces?q=status"), SUPER);
    expect(pick.body.workspaces.map((w: any) => w.name)).toEqual(["StatusNeo"]);
    const g = await staffAs(request(app).get(base), SUPER);
    expect(g.body).toMatchObject({ live: true, entry: "STAFF" });
    const add = await staffAs(request(app).post(`${base}/people`), SUPER).send({ email: OTHER.email });
    expect(add.status).toBe(201);
    expect((await deskAudits()).at(-1)).toMatchObject({ action: "DESK_PERSON_ADDED", actor: { kind: "PLUMTRIPS_STAFF", email: SUPER.email } });
  });
});

/* ───────────────────────── L4 no live list: nothing changes ───────────────────────── */

describe("L4 a company without a live list", () => {
  it("requests keep the workflow version's lists, as before", async () => {
    const id = await approvedToDesk();
    const ar = await getReq(id);
    expect(ar.workflow.travelDesk.adminEmails).toEqual([TA.email, TB.email]);
    expect(ar.workflow.travelAdminEmails).toEqual([TA.email]);
    expect(ar.workflow.deskListRev).toBeUndefined();
  });
});
