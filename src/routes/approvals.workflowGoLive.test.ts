// apps/backend/src/routes/approvals.workflowGoLive.test.ts
//
// StatusNeo go-live fixes (docs/audits/request-workflow-audit.md Part 4):
//   D11 / F1  "Mark done (rest not needed)" — PUT /admin/:id/finish-partly-booked
//             completes a partly booked request with a note; refusals.
//   D13 / F4  withdraw (revoke) tells the approver and the watcher and clears
//             the waiting step; ops cancel / close tell the watcher, the travel
//             admins, and the approver while the request was still pending.
//   D15 / F6  the fallback reason is in the fallback approver's email.
//   F5        a decision while a question is open says so (AWAITING_REPLY),
//             in-app and on the email-link page.
//   Requests without a workflow: unchanged (no new emails, old codes).
//
// Harness copied from approvals.workflowCompletion.test.ts (real approvals,
// approval-links and manual-bookings routers, outbox, in-memory Mongo).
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
  S3_BUCKET: "test-bucket",
  GEMINI_API_KEY: "test",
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
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../utils/mailer.js", async (orig) => ({
  ...(await orig<any>()),
  sendMail: async (m: any) => {
    mails.push(m);
    return { messageId: "test" };
  },
}));
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: async (o: any) => ({ bucket: "test-bucket", key: `${o.keyPrefix}/${o.originalName}`, url: "" }),
  getObjectBuffer: async (key: string) => Buffer.from(`BYTES:${key}`),
}));
vi.mock("../services/documentExtraction.service.js", async (orig) => ({
  ...(await orig<any>()),
  enqueueExtraction: async () => undefined,
}));
vi.mock("../services/location.service.js", async (orig) => ({
  ...(await orig<any>()),
  resolveActorFromRequest: async () => null,
}));
vi.mock("../services/tbo.flight.service.js", async (orig) => {
  const { vi: v } = await import("vitest");
  return { ...(await orig<any>()), searchFlights: v.fn() };
});
vi.mock("../services/tbo.hotel.search.service.js", async (orig) => {
  const { vi: v } = await import("vitest");
  return { ...(await orig<any>()), searchHotels: v.fn() };
});
vi.mock("../utils/emailActionToken.js", () => ({ signEmailActionToken: () => "tok", verifyEmailActionToken: () => null, hashToken: () => "hash" }));

const { default: approvalsRouter } = await import("./approvals.js");
const { default: approvalLinksRouter } = await import("./approvalLinks.js");
const { default: manualBookingsRouter } = await import("./manualBookings.js");
const { saveWorkflowDraft, publishWorkflowDraft } = await import("../services/approvalWorkflow/store.js");
const { signApprovalLink } = await import("../utils/approvalLinkToken.js");

const app = express();
app.use(express.json());
app.use("/api/approvals", approvalsRouter);
app.use("/api/public/approval-links", approvalLinksRouter);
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

const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const ACME = oid();
const ACME_CUSTOMER = oid();

type Who = { sub: string; email: string; name: string; roles: string[]; ws: any };
const person = (email: string, name: string, roles: string[], ws: any): Who => ({ sub: String(oid()), email, name, roles, ws });
const ASHA = person("asha@acme.test", "Asha Rao", ["CUSTOMER"], ACME); // employee
const RAVI = person("ravi@acme.test", "Ravi Kumar", ["CUSTOMER"], ACME); // her reporting manager (watcher)
const MEERA = person("meera@acme.test", "Meera Iyer", ["CUSTOMER"], ACME); // default approver (the fallback)
const LEELA = person("leela@acme.test", "Leela Shah", ["CUSTOMER"], ACME); // Workspace Leader
const OPS = person("neel@plumtrips.com", "Neel Bhatia", ["SUPERADMIN"], HOUSE);
const TRAVEL_ADMIN = "travel@acme.test";

const as = (r: request.Test, who: Who) =>
  r
    .set("x-test-user", JSON.stringify({ sub: who.sub, _id: who.sub, email: who.email, name: who.name, roles: who.roles, workspaceId: String(who.ws), customerId: String(who.ws) }))
    .set("x-test-ws", String(who.ws));

const traveller = [{ kind: "manual", firstName: "Asha", lastName: "Rao" }];
const flightItem = {
  type: "flight", title: "BLR → DEL", qty: 1, price: 0,
  meta: { origin: "BLR", destination: "DEL", tripType: "oneway", departDate: "2027-04-02", travelScope: "domestic", travellers: traveller },
};
const hotelItem = {
  type: "hotel", title: "Delhi hotel", qty: 1, price: 0,
  meta: { city: "Delhi", travelScope: "domestic", checkIn: "2027-04-02", checkOut: "2027-04-04", rooms: 1, adults: 1, travellers: traveller },
};
const cabItem = {
  type: "cab", title: "Airport → hotel", qty: 1, price: 0,
  meta: { city: "Delhi", travelScope: "domestic", tripType: "oneway", pickup: "DEL T1", drop: "Aerocity", pickupDate: "2027-04-02", pickupTime: "10:30", travellers: traveller },
};

const sysActor = { id: "", name: "test", email: "", kind: "SCRIPT" as const, roles: [] };
/** StatusNeo's shape: department head (falls back to the default approver) + reporting-manager watcher. */
async function publishStatusNeoLike() {
  await saveWorkflowDraft({
    workspaceId: ACME,
    actor: sysActor,
    config: {
      enabled: true,
      template: "DEPT_HEAD_WATCHER",
      requestOnlyMode: true,
      completion: "ALL_SERVICES_BOOKED",
      leadersMayDecide: "OVERRIDE_WITH_REASON",
      steps: [
        { key: "head", label: "Department head approval", type: "DEPARTMENT_HEAD", role: "APPROVER", fallback: "DEFAULT_APPROVER", selfRule: "NEXT_IN_LINE" },
        { key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", fallback: "SKIP" },
      ],
      email: { travelAdminEmails: [TRAVEL_ADMIN], sender: { level: "A", displayName: "Acme Travel via Plumtrips", replyTo: TRAVEL_ADMIN } },
    },
  });
  await publishWorkflowDraft({ workspaceId: ACME, actor: sysActor, changeSummary: "test" });
}

const getDoc = (id: string) => col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(id) }) as Promise<any>;
const mailsTo = (email: string) => mails.filter((m) => [m.to, m.cc].flat().filter(Boolean).join(",").toLowerCase().includes(email));
const subjects = (email: string) => mailsTo(email).map((m) => String(m.subject));

async function submit(items: any[] = [flightItem]) {
  const created = await as(request(app).post("/api/approvals/requests"), ASHA).send({ cartItems: items });
  expect(created.status, JSON.stringify(created.body)).toBe(200);
  return String(created.body.request._id);
}
async function approve(id: string) {
  const r = await as(request(app).put(`/api/approvals/requests/${id}/action`), MEERA).send({ action: "approved" });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}
const startBooking = (id: string) => as(request(app).put(`/api/approvals/admin/${id}/start-booking`), OPS).send({});
async function book(rid: string, type: string, over: any = {}) {
  const first = !(await col("manualbookings").countDocuments({ sourceBookingId: new mongoose.Types.ObjectId(rid) }));
  const res = await as(request(app).post("/api/admin/manual-bookings"), OPS).send({
    workspaceId: String(ACME_CUSTOMER),
    type,
    status: "PENDING",
    source: "ADMIN_QUEUE",
    sourceBookingId: rid,
    supplierName: "Supplier",
    givenBy: "Asha Rao",
    travelDate: "2027-04-02",
    passengers: [{ name: "Asha Rao", type: "ADULT" }],
    pricing: { actualPrice: 9800, quotedPrice: 12000 },
    ...(type === "HOTEL" ? { sector: "Delhi", returnDate: "2027-04-04" } : {}),
    ...(first ? {} : { additional: true }),
    ...over,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const booking = res.body.booking;
  // A flight / hotel is confirmed with its ticket / voucher.
  const file = type === "FLIGHT" ? ["ticket", "ticket.pdf"] : type === "HOTEL" ? ["voucher", "voucher.pdf"] : null;
  if (file) {
    const up = await as(request(app).post(`/api/admin/manual-bookings/${booking._id}/attachments`), OPS)
      .field("type", file[0])
      .attach("file", Buffer.from("%PDF-1.4 fake"), { filename: file[1], contentType: "application/pdf" });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
  }
  return booking;
}
const confirm = (bookingId: string) => as(request(app).put(`/api/admin/manual-bookings/${bookingId}`), OPS).send({ status: "CONFIRMED" });
const finish = (rid: string, note?: string) => as(request(app).put(`/api/approvals/admin/${rid}/finish-partly-booked`), OPS).send(note === undefined ? {} : { note });

/** Flight + hotel + cab approved; flight and hotel confirmed → Partly booked, cab missing. */
async function partlyBooked() {
  const rid = await submit([flightItem, hotelItem, cabItem]);
  await approve(rid);
  expect((await startBooking(rid)).status).toBe(200);
  for (const t of ["FLIGHT", "HOTEL"]) {
    const b = await book(rid, t);
    expect((await confirm(b._id)).body.requestSync).toBe("partly_booked");
  }
  const doc = await getDoc(rid);
  expect(doc.meta.partlyBooked.missing).toEqual(["CAB"]);
  return rid;
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("approval-workflow-golive-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  mails.length = 0;
  await mongoose.connection.db!.dropDatabase();
  const direct = { travelFlow: "APPROVAL_DIRECT", features: { approvalDirectEnabled: true } };
  await col("customerworkspaces").insertMany([
    { _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", name: "Plumtrips", status: "ACTIVE", config: { features: {} } },
    { _id: ACME, customerId: String(ACME_CUSTOMER), name: "Acme", companyName: "Acme", status: "ACTIVE", tenantType: "CORPORATE", defaultApproverEmails: [MEERA.email], config: direct },
  ] as any[]);
  await col("users").insertMany([
    ...[ASHA, RAVI, MEERA, LEELA].map((u) => ({ _id: new mongoose.Types.ObjectId(u.sub), workspaceId: u.ws, email: u.email, name: u.name, firstName: u.name.split(" ")[0], lastName: u.name.split(" ")[1], roles: u.roles, status: "ACTIVE", passwordHash: "x" })),
    { _id: new mongoose.Types.ObjectId(OPS.sub), workspaceId: HOUSE, email: OPS.email, firstName: "Neel", lastName: "Bhatia", roles: OPS.roles, status: "ACTIVE", passwordHash: "x" },
  ] as any[]);
  // No department on Asha's profile: the head step falls back to the default approver (D2).
  await col("travellerprofiles").insertOne({
    workspaceId: ACME, travelerId: "ACM-001", firstName: "Asha", lastName: "Rao", isActive: true,
    claimedBy: new mongoose.Types.ObjectId(ASHA.sub), reportingManagerId: new mongoose.Types.ObjectId(RAVI.sub),
  } as any);
  await col("customermembers").insertMany([
    { email: LEELA.email, customerId: String(ACME_CUSTOMER), workspaceId: ACME, role: "WORKSPACE_LEADER", isActive: true },
  ] as any[]);
});

describe("D11 / F1 — Mark done (rest not needed)", () => {
  beforeEach(() => publishStatusNeoLike());

  it("completes a partly booked request, records what was not needed, and tells employee, watcher and travel admins", async () => {
    const rid = await partlyBooked();
    mails.length = 0;
    const r = await finish(rid, "The client no longer needs the cab");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.notNeeded).toEqual(["CAB"]);

    const doc = await getDoc(rid);
    expect(doc).toMatchObject({ stage: "COMPLETED", adminState: "done" });
    expect(doc.meta.partlyBooked).toMatchObject({ booked: ["FLIGHT", "HOTEL"], missing: [], notNeeded: ["CAB"], notNeededNote: "The client no longer needs the cab" });
    expect(doc.history.some((h: any) => h.action === "admin_done" && /Not needed: Cab/.test(h.comment))).toBe(true);

    // booking_done → employee, copying the approver, Workspace Leaders and travel admins.
    const done = mails.filter((m) => /Processed/.test(String(m.subject)));
    expect(done).toHaveLength(1);
    expect(String(done[0].to)).toContain(ASHA.email);
    expect([done[0].cc].flat().join(",")).toContain(TRAVEL_ADMIN);
    expect(done[0].html).toContain("Not needed: Cab");
    // The watcher (booking_done listed) is copied on the closure itself (§24.3 c), which
    // names what was not needed — no separate "booked" FYI on top of it.
    const fyi = mailsTo(RAVI.email);
    expect(fyi.map((m) => m.subject)).toEqual([expect.stringMatching(/Processed/)]);
    expect([done[0].cc].flat()).toContain(RAVI.email);
    expect(fyi[0].html).toContain("Not needed: Cab");
    // No price leaks into any customer email.
    for (const m of mails) expect(String(m.html)).not.toMatch(/9800|12000|9,800|12,000/);
  });

  it("refuses: no note, nothing booked yet, already booked, not a workflow request", async () => {
    const rid = await partlyBooked();
    expect((await finish(rid)).body.code).toBe("NOTE_REQUIRED");
    expect((await finish(rid, "  ")).status).toBe(400);

    const fresh = await submit([flightItem, cabItem]);
    await approve(fresh);
    await startBooking(fresh);
    const nothing = await finish(fresh, "no longer needed");
    expect(nothing.status).toBe(409);
    expect(nothing.body.code).toBe("NOTHING_BOOKED");

    expect((await finish(rid, "cab not needed")).status).toBe(200);
    const again = await finish(rid, "cab not needed");
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("ALREADY_BOOKED");
  });

  it("a request raised before any workflow is refused (NOT_PARTLY_BOOKED)", async () => {
    await col("approvalworkflowversions").deleteMany({});
    const rid = await submit([flightItem, cabItem]);
    await approve(rid);
    await startBooking(rid);
    const r = await finish(rid, "cab not needed");
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("NOT_PARTLY_BOOKED");
  });
});

describe("D13 / F4 — withdraw, cancel and close", () => {
  beforeEach(() => publishStatusNeoLike());

  it("withdraw: the approver and the watcher are told, the waiting step is cleared, and a resubmit restarts the chain", async () => {
    const rid = await submit();
    mails.length = 0;
    const r = await as(request(app).put(`/api/approvals/requests/${rid}/revoke`), ASHA).send({ comment: "Trip postponed" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);

    const doc = await getDoc(rid);
    expect(doc.workflow.currentStep).toBe(-1);
    expect(doc.workflow.pendingEmails).toEqual([]);
    expect(doc.workflow.steps[0].status).toBe("WITHDRAWN");
    expect(doc.workflow.steps[1].status).toBe("WATCHING");

    expect(subjects(MEERA.email)).toEqual([expect.stringMatching(/^Withdrawn — Asha Rao's travel request/)]);
    expect(mailsTo(MEERA.email)[0].html).toContain("Trip postponed");
    expect(subjects(RAVI.email)).toEqual([expect.stringMatching(/was withdrawn/)]);
    expect(mailsTo(ASHA.email)).toHaveLength(0);
    expect(mailsTo(LEELA.email)).toHaveLength(0);
    expect(mailsTo(TRAVEL_ADMIN)).toHaveLength(0);
    for (const m of mails) expect(m.html).not.toMatch(/approval-links\//);

    // The inbox no longer lists it as waiting for Meera.
    const inbox = await as(request(app).get("/api/approvals/requests/inbox"), MEERA);
    expect((inbox.body.rows || inbox.body.items || []).filter((x: any) => String(x._id) === rid && x.status === "pending")).toHaveLength(0);

    // Resubmit after a withdrawal: the same chain, round 2, step pending again.
    const again = await as(request(app).put(`/api/approvals/requests/${rid}/resubmit`), ASHA).send({});
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    const re = await getDoc(rid);
    expect(re.workflow).toMatchObject({ round: 2, currentStep: 0, pendingEmails: [MEERA.email] });
    expect(re.workflow.steps[0].status).toBe("PENDING");
  });

  it("ops cancel a pending request: employee, approver, watcher and travel admins are told; nothing stays pending", async () => {
    const rid = await submit();
    mails.length = 0;
    const r = await as(request(app).put(`/api/approvals/admin/${rid}/cancel`), OPS).send({ comment: "Duplicate of another request" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const doc = await getDoc(rid);
    expect(doc.workflow).toMatchObject({ currentStep: -1, pendingEmails: [] });
    expect(doc.workflow.steps[0].status).toBe("CANCELLED");

    expect(subjects(ASHA.email)).toEqual([expect.stringMatching(/Request Cancelled/)]);
    expect(subjects(MEERA.email)).toEqual([expect.stringMatching(/^Cancelled — /)]);
    expect(mailsTo(MEERA.email)[0].html).toContain("You no longer need to approve or decline it.");
    expect(subjects(TRAVEL_ADMIN)).toEqual([expect.stringMatching(/^Cancelled — /)]);
    // One email each: the travel admin reads the admin line and never sees the approver's address.
    const ta = mailsTo(TRAVEL_ADMIN)[0];
    expect(ta.html).toContain("You get this as a travel admin");
    expect(ta.html).not.toContain("You no longer need to approve");
    expect([ta.to, ta.cc].flat().filter(Boolean).join(",")).not.toContain(MEERA.email);
    expect(subjects(RAVI.email)).toEqual([expect.stringMatching(/was cancelled/)]);
    expect(mailsTo(RAVI.email)[0].html).toContain("Duplicate of another request");
  });

  it("ops close an approved request: watcher and travel admins are told, the approver is not", async () => {
    const rid = await submit([flightItem, cabItem]);
    await approve(rid);
    mails.length = 0;
    const r = await as(request(app).put(`/api/approvals/admin/${rid}/close`), OPS).send({ reason: "CANCELLED_BY_CLIENT", note: "Trip off" });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(subjects(ASHA.email)).toEqual([expect.stringMatching(/Request Cancelled/)]);
    expect(subjects(TRAVEL_ADMIN)).toEqual([expect.stringMatching(/^Cancelled — /)]);
    expect(subjects(RAVI.email)).toEqual([expect.stringMatching(/was cancelled/)]);
    expect(mailsTo(MEERA.email)).toHaveLength(0);
    expect(mailsTo(TRAVEL_ADMIN)[0].html).toContain("Trip off");
  });
});

describe("D15 / F6 and F5", () => {
  beforeEach(() => publishStatusNeoLike());

  it("the fallback approver's email says why it came to them", async () => {
    mails.length = 0;
    await submit();
    const toMeera = mailsTo(MEERA.email);
    expect(toMeera).toHaveLength(1);
    expect(toMeera[0].html).toContain("Why this came to you");
    expect(toMeera[0].html).toContain("Routed to fallback: no department set");
    // The employee's and the watcher's emails do not carry it.
    for (const m of [...mailsTo(ASHA.email), ...mailsTo(RAVI.email)]) expect(m.html).not.toContain("Why this came to you");
  });

  it("a decision while a question is open says AWAITING_REPLY, in-app and on the link page", async () => {
    const rid = await submit();
    const q = await as(request(app).put(`/api/approvals/requests/${rid}/action`), MEERA).send({ action: "clarify", comment: "Which hotel area?" });
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const r = await as(request(app).put(`/api/approvals/requests/${rid}/action`), MEERA).send({ action: "approved" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("AWAITING_REPLY");
    expect(r.body.error).toMatch(/question is open/);

    const doc = await getDoc(rid);
    const claim = `${doc.workflow.round}.0.head`;
    const token = signApprovalLink({ kind: "request", id: rid, email: MEERA.email, step: claim }, 72)!;
    const view = await request(app).get(`/api/public/approval-links/${token}`);
    expect(view.status, JSON.stringify(view.body)).toBe(200);
    expect(view.body.link.state).toBe("AWAITING_REPLY");
    expect(view.body.link.decided).toBeUndefined();
    const post = await request(app).post(`/api/public/approval-links/${token}`).send({ action: "approve" });
    expect(post.body.code).toBe("AWAITING_REPLY");
  });
});

describe("revoke after an ops cancel", () => {
  it("a request ops cancelled before a decision (status still pending) cannot be revoked, and nobody is emailed", async () => {
    await publishStatusNeoLike();
    const rid = await submit();
    expect((await as(request(app).put(`/api/approvals/admin/${rid}/cancel`), OPS).send({ comment: "Duplicate" })).status).toBe(200);
    expect((await getDoc(rid)).status).toBe("pending");
    mails.length = 0;
    const r = await as(request(app).put(`/api/approvals/requests/${rid}/revoke`), ASHA).send({ comment: "changed my mind" });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("ALREADY_CANCELLED");
    expect(mails).toHaveLength(0);
    const doc = await getDoc(rid);
    expect(doc).toMatchObject({ status: "pending", stage: "BOOKING_CANCELLED", adminState: "cancelled" });
    expect(doc.meta?.revoked).toBeUndefined();
  });

  it("the same for a request without a workflow", async () => {
    const rid = await submit();
    await as(request(app).put(`/api/approvals/admin/${rid}/cancel`), OPS).send({ comment: "Duplicate" });
    const r = await as(request(app).put(`/api/approvals/requests/${rid}/revoke`), ASHA).send({});
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("ALREADY_CANCELLED");
  });
});

describe("requests without a workflow are unchanged", () => {
  it("withdraw sends nothing; cancel tells the requester only; a decision during a question is still ALREADY_DECIDED", async () => {
    const rid = await submit();
    mails.length = 0;
    expect((await as(request(app).put(`/api/approvals/requests/${rid}/revoke`), ASHA).send({})).status).toBe(200);
    expect(mails).toHaveLength(0);
    expect((await getDoc(rid)).workflow).toBeUndefined();

    const rid2 = await submit();
    mails.length = 0;
    expect((await as(request(app).put(`/api/approvals/admin/${rid2}/cancel`), OPS).send({ comment: "dup" })).status).toBe(200);
    expect(mails.map((m) => String(m.to))).toEqual([ASHA.email]);

    const rid3 = await submit();
    await as(request(app).put(`/api/approvals/requests/${rid3}/action`), MEERA).send({ action: "clarify", comment: "Which hotel?" });
    const r = await as(request(app).put(`/api/approvals/requests/${rid3}/action`), MEERA).send({ action: "approved" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("ALREADY_DECIDED");
  });
});
