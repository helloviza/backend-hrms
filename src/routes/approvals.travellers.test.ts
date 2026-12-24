// apps/backend/src/routes/approvals.travellers.test.ts
//
// Travellers on an approval request (Flow 2 and Flow 3):
//   - "self" is always the request owner's own profile (the TravellerProfile
//     they claimed — My Profile); whatever the client sends for it is ignored
//   - anyone raising a request (requester, approver, Workspace Leader) can add
//     manual travellers; those live on the request only and are never written
//     to travellers, members, users or anywhere else
//   - a request with no traveller is refused
//   - an incomplete own profile blocks submit while self is included
//   - passport numbers: last 4 for customer-side viewers and in emails, full
//     for Plumtrips staff; a customer's masked round-trip on edit keeps the
//     real number
//
// Real: approvals router, travel-mode/feature guards, models, in-memory Mongo.
// Stubbed: requireAuth (user from a header), requireWorkspace (workspace from
// a header), mail (recorded), email-action tokens, TBO.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";

const sent: Array<{ to: string; subject: string; html: string }> = [];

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
vi.mock("../utils/mailer.js", () => ({
  sendMail: async (m: any) => {
    sent.push({ to: String(m.to), subject: String(m.subject), html: String(m.html || "") });
    return { messageId: "test" };
  },
}));
vi.mock("../services/tbo.flight.service.js", async (orig) => {
  const { vi: v } = await import("vitest");
  return { ...(await orig<any>()), searchFlights: v.fn() };
});
vi.mock("../services/tbo.hotel.search.service.js", async (orig) => {
  const { vi: v } = await import("vitest");
  return { ...(await orig<any>()), searchHotels: v.fn() };
});
vi.mock("../utils/emailActionToken.js", () => ({
  signEmailActionToken: () => "tok",
  verifyEmailActionToken: () => null,
  hashToken: () => "hash",
}));

const { default: approvalsRouter } = await import("./approvals.js");

const app = express();
app.use(express.json());
app.use("/api/approvals", approvalsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();

// Plumtrips staff sign in to HOUSE (prod shape). STAFF is a HOUSE ADMIN —
// queue access for oversight, no Admin Queue grant needed.
const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const WS_DIRECT = oid(); // Flow 3
const WS_FLOW = oid(); // Flow 2
const APPROVER = "approver@cust.test";
const LEADER = "leader@cust.test";

type Who = { sub: string; email: string; roles?: string[] };
const REQUESTER: Who = { sub: String(oid()), email: "requestor@cust.test" };
const APPROVER_USER: Who = { sub: String(oid()), email: APPROVER };
const LEADER_USER: Who = { sub: String(oid()), email: LEADER, roles: ["WORKSPACE_LEADER"] };
const STAFF: Who = { sub: String(oid()), email: "ops@plumtrips.test", roles: ["ADMIN"] };

const as = (r: request.Test, who: Who, wsId: any) =>
  r
    .set("x-test-user", JSON.stringify({ sub: who.sub, email: who.email, name: who.email.split("@")[0], roles: who.roles || ["EMPLOYEE"] }))
    .set("x-test-ws", String(wsId));

const PROFILE_PASSPORT = "Z9876543";
const MANUAL_PASSPORT = "K1234567";

const ws = (_id: any, customerId: string, travelFlow: string) => ({
  _id, customerId, name: `WS ${customerId}`, status: "ACTIVE", tenantType: "CORPORATE",
  defaultApproverEmails: [APPROVER],
  config: {
    travelFlow,
    features: { approvalFlowEnabled: travelFlow === "APPROVAL_FLOW", approvalDirectEnabled: travelFlow === "APPROVAL_DIRECT" },
  },
});

function profileFor(who: Who, wsId: any, extra: Record<string, any> = {}) {
  return {
    workspaceId: wsId,
    travelerId: `T-${who.sub.slice(-6)}`,
    claimedBy: new mongoose.Types.ObjectId(who.sub),
    firstName: "Riya",
    lastName: "Profile",
    dob: "1990-04-02",
    gender: "Female",
    nationality: "Indian",
    passportNo: PROFILE_PASSPORT,
    passportExpiry: "2031-01-01",
    email: who.email,
    mobile: "9800000000",
    isActive: true,
    source: "MANUAL",
    createdBy: new mongoose.Types.ObjectId(who.sub),
    ...extra,
  };
}

const manual = (extra: Record<string, any> = {}) => ({
  kind: "manual", firstName: "Asha", lastName: "Guest", dob: "1988-01-01", gender: "Female",
  nationality: "Indian", passportNumber: MANUAL_PASSPORT, passportExpiry: "2030-05-05", ...extra,
});

const item = (travellers: any[], travelScope = "international") => ({
  type: "flight", title: "BLR → DXB", qty: 1, price: 0,
  meta: { origin: "BLR", destination: "DXB", departDate: "2027-03-12", travelScope, travellers },
});

const submit = (who: Who, travellers: any[], opts: { wsId?: any; scope?: string } = {}) =>
  as(request(app).post("/api/approvals/requests"), who, opts.wsId || WS_DIRECT)
    .send({ customerId: (opts.wsId || WS_DIRECT) === WS_FLOW ? "F1" : "D1", cartItems: [item(travellers, opts.scope)] });

const stored = async (id: any) => {
  const doc: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
  return doc.cartItems[0].meta.travellers as any[];
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("approval-travellers-test"));
  await mongoose.connection.db!.dropDatabase();
  await col("customerworkspaces").insertMany([
    ws(WS_DIRECT, "D1", "APPROVAL_DIRECT"),
    ws(WS_FLOW, "F1", "APPROVAL_FLOW"),
    { _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", name: "Plumtrips", status: "ACTIVE", config: { features: {} } },
  ] as any[]);
  await col("customermembers").insertMany([
    { customerId: "D1", email: LEADER, role: "WORKSPACE_LEADER", isActive: true },
    { customerId: "F1", email: LEADER, role: "WORKSPACE_LEADER", isActive: true },
  ] as any[]);
  // Every caller has a User row: approvals refuse an account they can't read.
  await col("users").insertMany([REQUESTER, APPROVER_USER, LEADER_USER, STAFF].map((w) => ({
    _id: new mongoose.Types.ObjectId(w.sub), email: w.email, roles: w.roles || ["EMPLOYEE"],
  })) as any[]);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  sent.length = 0;
  await col("approvalrequests").deleteMany({});
  await col("travellerprofiles").deleteMany({});
  await col("travellerprofiles").insertOne(profileFor(REQUESTER, WS_DIRECT) as any);
});

describe("self traveller comes from the owner's own profile", () => {
  it("ignores every client-sent self value and stores the profile", async () => {
    const r = await submit(REQUESTER, [
      { kind: "self", firstName: "Forged", lastName: "Name", dob: "2001-01-01", passportNumber: "FAKE0001", nationality: "Martian" },
    ]);
    expect(r.status).toBe(200);
    const [self] = await stored(r.body.request._id);
    expect(self).toMatchObject({
      kind: "self", firstName: "Riya", lastName: "Profile", dob: "1990-04-02",
      nationality: "Indian", passportNumber: PROFILE_PASSPORT, passportExpiry: "2031-01-01",
    });
    expect(JSON.stringify(await stored(r.body.request._id))).not.toMatch(/Forged|FAKE0001|Martian/);
  });

  it("re-reads the profile on edit, also when the client edits the self card", async () => {
    const r = await submit(REQUESTER, [{ kind: "self" }]);
    await col("travellerprofiles").updateOne({ claimedBy: new mongoose.Types.ObjectId(REQUESTER.sub) }, { $set: { lastName: "Updated" } });
    const put = await as(request(app).put(`/api/approvals/requests/${r.body.request._id}`), REQUESTER, WS_DIRECT)
      .send({ cartItems: [item([{ kind: "self", lastName: "Client" }])] });
    expect(put.status).toBe(200);
    const [self] = await stored(r.body.request._id);
    expect(self.lastName).toBe("Updated");
  });

  it("GET /self-traveller returns the caller's profile with the passport masked", async () => {
    const r = await as(request(app).get("/api/approvals/self-traveller"), REQUESTER, WS_DIRECT);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("ok");
    expect(r.body.traveller.firstName).toBe("Riya");
    expect(r.body.traveller.passportNumber).toBe("****6543");
    expect(r.body.missing).toEqual([]);
    expect(r.body.missingInternational).toEqual([]);
  });
});

describe("incomplete own profile blocks submit while self is included", () => {
  it("no claimed profile → SELF_PROFILE_INCOMPLETE", async () => {
    await col("travellerprofiles").deleteMany({});
    const r = await submit(REQUESTER, [{ kind: "self" }], { scope: "domestic" });
    expect([r.status, r.body.code]).toEqual([400, "SELF_PROFILE_INCOMPLETE"]);
  });

  it("missing date of birth blocks even a domestic trip", async () => {
    await col("travellerprofiles").updateOne({}, { $unset: { dob: "" } });
    const r = await submit(REQUESTER, [{ kind: "self" }], { scope: "domestic" });
    expect([r.status, r.body.code]).toEqual([400, "SELF_PROFILE_INCOMPLETE"]);
    expect(r.body.missing).toEqual(["dob"]);
  });

  it("missing passport blocks international, not domestic", async () => {
    await col("travellerprofiles").updateOne({}, { $unset: { passportNo: "", passportExpiry: "" } });
    const intl = await submit(REQUESTER, [{ kind: "self" }]);
    expect([intl.status, intl.body.code]).toEqual([400, "SELF_PROFILE_INCOMPLETE"]);
    expect(intl.body.missing).toEqual(["passportNumber", "passportExpiry"]);
    const dom = await submit(REQUESTER, [{ kind: "self" }], { scope: "domestic" });
    expect(dom.status).toBe(200);
  });

  it("an incomplete profile does not block when self is left out", async () => {
    await col("travellerprofiles").deleteMany({});
    const r = await submit(REQUESTER, [manual()]);
    expect(r.status).toBe(200);
  });
});

describe("the request form fills gaps in your own profile (audit §27)", () => {
  const fill = (who: Who, body: any, wsId: any = WS_DIRECT) =>
    as(request(app).patch("/api/approvals/self-traveller"), who, wsId).send(body);
  const mine = async () => (await col("travellerprofiles").findOne({ claimedBy: new mongoose.Types.ObjectId(REQUESTER.sub) })) as any;

  it("date of birth missing: filled from the form, then the request submits with it", async () => {
    await col("travellerprofiles").updateOne({}, { $unset: { dob: "" } });
    const blocked = await submit(REQUESTER, [{ kind: "self" }], { scope: "domestic" });
    expect(blocked.body.missing).toEqual(["dob"]);

    const r = await fill(REQUESTER, { dob: "1991-07-15" });
    expect(r.status).toBe(200);
    expect(r.body.filled).toEqual(["dob"]);
    expect(r.body.missing).toEqual([]);
    expect((await mine()).dob).toBe("1991-07-15");
    expect(String((await mine()).updatedBy)).toBe(REQUESTER.sub);

    const ok = await submit(REQUESTER, [{ kind: "self" }], { scope: "domestic" });
    expect(ok.status).toBe(200);
    expect((await stored(ok.body.request._id))[0].dob).toBe("1991-07-15");
  });

  it("every field the self check can ask for: nationality, passport number + expiry, phone", async () => {
    await col("travellerprofiles").updateOne({}, { $unset: { nationality: "", passportNo: "", passportExpiry: "", mobile: "", email: "" } });
    const r = await fill(REQUESTER, { nationality: "India", passportNumber: "k 1234567", passportExpiry: "2032-02-29", phone: "+91 98111 22233" });
    expect(r.status).toBe(200);
    expect(r.body.filled).toEqual(["nationality", "passportNumber", "passportExpiry", "phone"]);
    const p = await mine();
    expect(p).toMatchObject({ nationality: "IN", passportNo: "K1234567", passportExpiry: "2032-02-29", mobile: "9811122233", mobileCountryCode: "+91" });
    // Customers see the passport last 4 only, as on GET.
    expect(r.body.traveller.passportNumber).toBe("****4567");
    const ok = await submit(REQUESTER, [{ kind: "self" }]);
    expect(ok.status).toBe(200);
  });

  it("never overwrites a value already on the profile", async () => {
    const r = await fill(REQUESTER, { dob: "2000-01-01", passportNumber: "X0000000", nationality: "FR" });
    expect(r.status).toBe(200);
    expect(r.body.filled).toEqual([]);
    expect(await mine()).toMatchObject({ dob: "1990-04-02", passportNo: PROFILE_PASSPORT, nationality: "Indian" });
  });

  it("refuses an unusable value, naming the field, and writes nothing", async () => {
    await col("travellerprofiles").updateOne({}, { $unset: { dob: "", nationality: "" } });
    for (const [body, field] of [
      [{ dob: "2099-01-01" }, "dob"],
      [{ dob: "15/07/1991" }, "dob"],
      [{ nationality: "Atlantis" }, "nationality"],
      [{ dob: "1991-07-15", passportNumber: "****4567" }, "passportNumber"],
    ] as const) {
      await col("travellerprofiles").updateOne({}, { $unset: { passportNo: "" } });
      const r = await fill(REQUESTER, body);
      expect([r.status, r.body.code, r.body.field]).toEqual([400, "SELF_FILL_INVALID", field]);
    }
    expect((await mine()).dob).toBeUndefined();
  });

  it("only your own profile: someone else's is never touched; no profile → 409", async () => {
    // The approver has no profile here; the requester's (with gaps) must stay as it is.
    await col("travellerprofiles").updateOne({}, { $unset: { dob: "" } });
    const r = await fill(APPROVER_USER, { dob: "1980-01-01" });
    expect([r.status, r.body.code]).toEqual([409, "SELF_PROFILE_NONE"]);
    expect((await mine()).dob).toBeUndefined();
    // A profile in another workspace is not this workspace's "you".
    const other = await fill(REQUESTER, { dob: "1980-01-01" }, WS_FLOW);
    expect([other.status, other.body.code]).toEqual([409, "SELF_PROFILE_NONE"]);
    expect((await mine()).dob).toBeUndefined();
  });

  it("two linked profiles → 409, nothing written", async () => {
    await col("travellerprofiles").updateOne({}, { $unset: { dob: "" } });
    await col("travellerprofiles").insertOne(profileFor(REQUESTER, WS_DIRECT, { travelerId: "T-DUP", dob: undefined }) as any);
    const r = await fill(REQUESTER, { dob: "1980-01-01" });
    expect([r.status, r.body.code]).toEqual([409, "SELF_PROFILE_DUPLICATE"]);
    expect(await col("travellerprofiles").countDocuments({ dob: "1980-01-01" })).toBe(0);
  });
});

describe("at least one traveller", () => {
  it("refuses a request with no traveller", async () => {
    const r = await submit(REQUESTER, []);
    expect([r.status, r.body.code]).toEqual([400, "NO_TRAVELLERS"]);
    expect(await col("approvalrequests").countDocuments()).toBe(0);
  });
});

describe("manual travellers — any role, on this request only", () => {
  it.each([
    ["requester", REQUESTER, WS_DIRECT],
    ["approver", APPROVER_USER, WS_FLOW],
    ["Workspace Leader", LEADER_USER, WS_FLOW],
  ])("%s can add manual travellers", async (_label, who, wsId) => {
    const r = await submit(who as Who, [manual(), manual({ firstName: "Vikram", passportNumber: "P7654321" })], { wsId });
    expect(r.status).toBe(200);
    const trs = await stored(r.body.request._id);
    expect(trs.map((t) => [t.kind, t.firstName, t.passportNumber])).toEqual([
      ["manual", "Asha", MANUAL_PASSPORT],
      ["manual", "Vikram", "P7654321"],
    ]);
    expect(trs.every((t) => /^m-[a-f0-9]{16}$/.test(t.travellerId))).toBe(true);
  });

  it("are never written to travellers, members, users or any other collection", async () => {
    const counts = async () => {
      const out: Record<string, number> = {};
      for (const c of await mongoose.connection.db!.listCollections().toArray()) {
        // emailoutboxes / requestemaillogs: the sent-email record (services/emailOutbox.ts,
        // services/requestEmailLog.ts), not a people store.
        if (!["approvalrequests", "emailoutboxes", "requestemaillogs"].includes(c.name)) out[c.name] = await col(c.name).countDocuments();
      }
      return out;
    };
    const before = await counts();
    const r = await submit(REQUESTER, [{ kind: "self" }, manual({ email: "asha@guest.test", phone: "9811111111" })]);
    expect(r.status).toBe(200);
    expect(await counts()).toEqual(before);
    for (const c of Object.keys(before)) {
      expect(await col(c).countDocuments({ $or: [{ firstName: "Asha" }, { email: "asha@guest.test" }, { passportNo: MANUAL_PASSPORT }] })).toBe(0);
    }
  });

  it("international manual travellers need passport number, expiry and nationality", async () => {
    const r = await submit(REQUESTER, [manual({ passportNumber: "", nationality: "" })]);
    expect([r.status, r.body.code]).toEqual([400, "TRAVELLER_INCOMPLETE"]);
    expect(r.body.missing).toEqual(["passportNumber", "nationality"]);
    const dom = await submit(REQUESTER, [{ kind: "manual", firstName: "Asha", lastName: "Guest" }], { scope: "domestic" });
    expect(dom.status).toBe(200);
  });
});

describe("staff work every tenant's requests from the ops queue", () => {
  // STAFF's token workspace (HOUSE) is not the request's workspace
  // (WS_DIRECT). Ops actions must still find the request.
  it("staff from another workspace can open, assign and reveal; a Workspace Leader from another workspace cannot", async () => {
    const r = await submit(REQUESTER, [manual()]);
    const id = r.body.request._id;
    await col("approvalrequests").updateOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { $set: { status: "approved", adminState: "pending" } });

    expect((await as(request(app).get(`/api/approvals/admin/requests/${id}`), STAFF, HOUSE)).status).toBe(200);
    expect((await as(request(app).get(`/api/approvals/requests/${id}`), STAFF, HOUSE)).status).toBe(200);
    expect((await as(request(app).get(`/api/approvals/admin/requests/${id}/selection-snapshot`), STAFF, HOUSE)).status).toBe(200);
    // Found (a 404 would mean the lookup failed); refused only because the user is not on the Travel Desk.
    const assign = await as(request(app).put(`/api/approvals/admin/${id}/assign`), STAFF, HOUSE).send({ agentUserId: String(oid()) });
    expect([assign.status, assign.body.code]).toEqual([400, "NOT_TEAM_AGENT"]);
    const reveal = await as(request(app).post(`/api/approvals/admin/requests/${id}/passport-reveal`), STAFF, HOUSE)
      .send({ itemIndex: 0, travellerIndex: 0 });
    expect([reveal.status, reveal.body.passportNumber]).toEqual([200, MANUAL_PASSPORT]);
    const hold = await as(request(app).put(`/api/approvals/admin/${id}/on-hold`), STAFF, HOUSE).send({ comment: "waiting" });
    expect(hold.status).toBe(200);

    // Non-staff stay inside their own workspace.
    expect((await as(request(app).get(`/api/approvals/admin/requests/${id}`), LEADER_USER, WS_FLOW)).status).toBe(404);
    expect((await as(request(app).get(`/api/approvals/requests/${id}`), APPROVER_USER, WS_FLOW)).status).toBe(404);
  });
});

describe("passport masking", () => {
  it("customer-side viewers and staff payloads get last 4 (staff read the full number only through the audited reveal)", async () => {
    const r = await submit(REQUESTER, [{ kind: "self" }, manual()]);
    const id = r.body.request._id;
    expect(r.body.request.cartItems[0].meta.travellers.map((t: any) => t.passportNumber)).toEqual(["****6543", "****4567"]);

    for (const who of [REQUESTER, APPROVER_USER, LEADER_USER]) {
      const got = await as(request(app).get(`/api/approvals/requests/${id}`), who, WS_DIRECT);
      expect(got.status).toBe(200);
      const body = JSON.stringify(got.body);
      expect(body).not.toContain(PROFILE_PASSPORT);
      expect(body).not.toContain(MANUAL_PASSPORT);
    }
    const mine = await as(request(app).get("/api/approvals/requests/mine"), REQUESTER, WS_DIRECT);
    expect(JSON.stringify(mine.body)).not.toContain(MANUAL_PASSPORT);

    const staff = await as(request(app).get(`/api/approvals/requests/${id}`), STAFF, HOUSE);
    expect(staff.body.request.cartItems[0].meta.travellers.map((t: any) => t.passportNumber)).toEqual(["****6543", "****4567"]);
    const staffQueue = await as(request(app).get("/api/approvals/admin/pending"), STAFF, HOUSE);
    expect(staffQueue.status).toBe(200);
    expect(JSON.stringify(staffQueue.body)).not.toMatch(new RegExp(`${PROFILE_PASSPORT}|${MANUAL_PASSPORT}`));
  });

  it("emails never carry a passport number", async () => {
    await submit(REQUESTER, [{ kind: "self" }, manual()]);
    expect(sent.length).toBeGreaterThan(0);
    for (const m of sent) {
      expect(m.html).not.toContain(PROFILE_PASSPORT);
      expect(m.html).not.toContain(MANUAL_PASSPORT);
      expect(m.html).not.toContain("4567");
    }
    expect(sent.some((m) => m.html.includes("Asha Guest"))).toBe(true);
  });

  it("a customer's edit round-trip keeps the real passport behind the mask", async () => {
    const r = await submit(REQUESTER, [{ kind: "self" }, manual()]);
    const id = r.body.request._id;
    const got = await as(request(app).get(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT);
    const put = await as(request(app).put(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT)
      .send({ cartItems: got.body.request.cartItems, comments: "edited" });
    expect(put.status).toBe(200);
    const trs = await stored(id);
    expect(trs.map((t) => t.passportNumber)).toEqual([PROFILE_PASSPORT, MANUAL_PASSPORT]);
  });

  it("customers (requester, approver, Workspace Leader) cannot call the reveal endpoints; nothing is recorded", async () => {
    const r = await submit(REQUESTER, [{ kind: "self" }, manual()]);
    const id = r.body.request._id;
    for (const who of [REQUESTER, APPROVER_USER, LEADER_USER]) {
      const reveal = await as(request(app).post(`/api/approvals/admin/requests/${id}/passport-reveal`), who, WS_DIRECT)
        .send({ itemIndex: 0, travellerIndex: 1 });
      expect(reveal.status).toBe(403);
      expect(JSON.stringify(reveal.body)).not.toContain(MANUAL_PASSPORT);
      const audit = await as(request(app).get(`/api/approvals/admin/requests/${id}/passport-reveals`), who, WS_DIRECT);
      expect(audit.status).toBe(403);
    }
    const raw: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(raw.passportReveals).toBeUndefined();
  });

  it("staff reveal returns the full number and records who, which request, which traveller, when", async () => {
    const r = await submit(REQUESTER, [{ kind: "self" }, manual()]);
    const id = r.body.request._id;
    const before: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });

    const reveal = await as(request(app).post(`/api/approvals/admin/requests/${id}/passport-reveal`), STAFF, HOUSE)
      .send({ itemIndex: 0, travellerIndex: 1 });
    expect(reveal.status).toBe(200);
    expect(reveal.body.passportNumber).toBe(MANUAL_PASSPORT);
    expect(reveal.headers["cache-control"]).toMatch(/no-store/);

    const raw: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(raw.passportReveals).toHaveLength(1);
    expect(raw.passportReveals[0]).toMatchObject({
      byUserId: STAFF.sub, byEmail: STAFF.email, itemIndex: 0, travellerIndex: 1, travellerName: "Asha Guest",
    });
    expect(raw.passportReveals[0].at).toBeInstanceOf(Date);
    // Not in history (customers read it; booking history parses its latest entry) and no "Last update" bump.
    expect(raw.history.map((h: any) => h.action)).not.toContain("passport_revealed");
    expect(raw.history).toHaveLength(before.history.length);
    expect(raw.updatedAt.getTime()).toBe(before.updatedAt.getTime());

    const audit = await as(request(app).get(`/api/approvals/admin/requests/${id}/passport-reveals`), STAFF, HOUSE);
    expect(audit.status).toBe(200);
    expect(audit.body.reveals).toHaveLength(1);
    expect(audit.body.reveals[0]).toMatchObject({ byEmail: STAFF.email, travellerName: "Asha Guest" });

    // Customers never see the audit, nor the number, after a reveal.
    for (const who of [REQUESTER, APPROVER_USER, LEADER_USER]) {
      const got = await as(request(app).get(`/api/approvals/requests/${id}`), who, WS_DIRECT);
      const body = JSON.stringify(got.body);
      expect(body).not.toContain(MANUAL_PASSPORT);
      expect(body).not.toContain("passportReveals");
    }
    const leaderQueue = await as(request(app).get("/api/approvals/admin/pending"), LEADER_USER, WS_DIRECT);
    expect(JSON.stringify(leaderQueue.body)).not.toMatch(new RegExp(`${MANUAL_PASSPORT}|passportReveals`));
  });

  it("reveal refuses a traveller with no passport and a bad index, recording nothing", async () => {
    const r = await submit(REQUESTER, [{ kind: "manual", firstName: "No", lastName: "Passport" }], { scope: "domestic" });
    const id = r.body.request._id;
    const none = await as(request(app).post(`/api/approvals/admin/requests/${id}/passport-reveal`), STAFF, HOUSE)
      .send({ itemIndex: 0, travellerIndex: 0 });
    expect(none.status).toBe(404);
    const bad = await as(request(app).post(`/api/approvals/admin/requests/${id}/passport-reveal`), STAFF, HOUSE)
      .send({ itemIndex: "x", travellerIndex: 0 });
    expect(bad.status).toBe(400);
    const raw: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(raw.passportReveals).toBeUndefined();
  });

  it("staff payloads mask DOBs too; the reveal returns the DOB and records which fields were opened (2026-12-24)", async () => {
    const r = await submit(REQUESTER, [{ kind: "self" }, manual()]);
    const id = r.body.request._id;
    for (const path of [`/api/approvals/requests/${id}`, `/api/approvals/admin/requests/${id}`]) {
      const staff = await as(request(app).get(path), STAFF, HOUSE);
      expect(staff.status, path).toBe(200);
      const trs = (staff.body.request || staff.body).cartItems[0].meta.travellers;
      expect(trs.map((t: any) => t.dob), path).toEqual(["••••-••-••", "••••-••-••"]);
      expect(JSON.stringify(staff.body), path).not.toMatch(/1988-01-01|1990-04-02/);
    }
    const history = await as(request(app).get("/api/approvals/requests/mine"), STAFF, HOUSE);
    expect(JSON.stringify(history.body)).not.toMatch(new RegExp(`${MANUAL_PASSPORT}|1988-01-01`));

    const reveal = await as(request(app).post(`/api/approvals/admin/requests/${id}/passport-reveal`), STAFF, HOUSE)
      .send({ itemIndex: 0, travellerIndex: 1 });
    expect([reveal.status, reveal.body.passportNumber, reveal.body.dob]).toEqual([200, MANUAL_PASSPORT, "1988-01-01"]);
    const raw: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(raw.passportReveals[0].fields).toEqual(["passportNumber", "dob"]);
    expect(JSON.stringify(raw.passportReveals)).not.toMatch(new RegExp(`${MANUAL_PASSPORT}|1988-01-01`));
  });

  it("a masked DOB sent back on edit keeps the stored DOB", async () => {
    const r = await submit(REQUESTER, [manual()]);
    const id = r.body.request._id;
    const got = await as(request(app).get(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT);
    const cartItems = got.body.request.cartItems;
    cartItems[0].meta.travellers[0].dob = "••••-••-••";
    const put = await as(request(app).put(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT).send({ cartItems, comments: "edited" });
    expect(put.status).toBe(200);
    expect((await stored(id))[0].dob).toBe("1988-01-01");
  });

  it("a masked passport that matches nothing stored must be re-entered", async () => {
    const r = await submit(REQUESTER, [manual({ passportNumber: "****4567" })]);
    expect([r.status, r.body.code]).toEqual([400, "PASSPORT_REENTER"]);
  });

  // A mask is never a DOB, and silently dropping it would change the
  // traveller (and their adult / child / infant type): refused instead.
  it("a masked DOB with nothing stored to put back must be re-entered", async () => {
    const r = await submit(REQUESTER, [manual({ dob: "••••-••-••" })]);
    expect([r.status, r.body.code]).toEqual([400, "DOB_REENTER"]);
  });
});

// ─── Travel Clearance step 1, option 2 (2026-12-24) ───────────────────────
// Customer-side DOBs: the requester's own record and a Workspace Leader (on
// the one request opened, logged) see them in full; everyone else the mask.
// Every traveller carries its type (ADULT / CHILD / INFANT / UNKNOWN) from
// the shared age rule, so counts agree on screen, in the stored request and
// in the ops view. A masked DOB comes back by stable traveller id only.
describe("customer DOBs and traveller types", async () => {
  const { deriveCounts } = await import("../services/approvalItemRules.js");
  const KID = manual({ firstName: "Kiran", lastName: "Kid", dob: "2018-06-01", passportNumber: "C7654321" });
  const BABY = manual({ firstName: "Mira", lastName: "Baby", dob: "2026-06-01", passportNumber: "B1112223" });
  const family = () => [{ kind: "self" }, manual(), KID, BABY];
  const DOBS = ["1990-04-02", "1988-01-01", "2018-06-01", "2026-06-01"];
  const MASK = "••••-••-••";
  const trs = (body: any) => body.request.cartItems[0].meta.travellers as any[];
  const meta = (body: any) => body.request.cartItems[0].meta;
  const leaderLogs = () => col("identityaccesslogs").find({ subjectType: "APPROVAL_REQUEST" }).toArray();

  beforeEach(async () => {
    await col("identityaccesslogs").deleteMany({});
  });

  it("adult + child + infant: same types and counts for requester, approver, leader and ops", async () => {
    const r = await submit(REQUESTER, family());
    expect(r.status).toBe(200);
    const id = r.body.request._id;
    const raw: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    const want = { adults: 2, children: 1, infants: 1 };
    expect(raw.cartItems[0].meta).toMatchObject(want);
    expect(raw.cartItems[0].meta.ageUnknown).toBeUndefined();
    expect(raw.cartItems[0].meta.travellers.map((t: any) => t.dob)).toEqual(DOBS); // stored in full

    const views: Array<[string, Who, any, (string | null)[]]> = [
      ["requester", REQUESTER, WS_DIRECT, [DOBS[0], MASK, MASK, MASK]],
      ["approver", APPROVER_USER, WS_DIRECT, [MASK, MASK, MASK, MASK]],
      ["leader", LEADER_USER, WS_DIRECT, DOBS],
      ["ops", STAFF, HOUSE, [MASK, MASK, MASK, MASK]],
    ];
    for (const [label, who, wsId, dobs] of views) {
      const got = await as(request(app).get(`/api/approvals/requests/${id}`), who, wsId);
      expect([label, got.status]).toEqual([label, 200]);
      const list = trs(got.body);
      expect([label, list.map((t) => t.dob)]).toEqual([label, dobs]);
      expect([label, list.map((t) => t.paxType)]).toEqual([label, ["ADULT", "ADULT", "CHILD", "INFANT"]]);
      expect([label, meta(got.body)]).toMatchObject([label, want]);
      // The screen recounts from what it was sent (masked DOBs included).
      const screen = deriveCounts("flight", meta(got.body), list);
      expect([label, screen]).toEqual([label, want]);
    }
    const ops = await as(request(app).get(`/api/approvals/admin/requests/${id}`), STAFF, HOUSE);
    expect(ops.status).toBe(200);
    const opsTrs = (ops.body.request || ops.body).cartItems[0].meta.travellers;
    expect(opsTrs.map((t: any) => t.paxType)).toEqual(["ADULT", "ADULT", "CHILD", "INFANT"]);
    expect(JSON.stringify(ops.body)).not.toMatch(/1988-01-01|2018-06-01|2026-06-01/);

    // Only the leader's full read is logged — fields, never values.
    const logs = await leaderLogs();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ basis: "WORKSPACE_LEADER", subjectId: String(id), fields: ["dob"] });
    expect(JSON.stringify(logs)).not.toMatch(/1988-01-01|2018-06-01|2026-06-01/);
  });

  it("lists stay masked, also for the leader", async () => {
    await submit(REQUESTER, family());
    const q = await as(request(app).get("/api/approvals/admin/pending"), LEADER_USER, WS_DIRECT);
    expect(q.status).toBe(200);
    expect(JSON.stringify(q.body)).not.toMatch(/1988-01-01|2018-06-01|2026-06-01/);
    const mine = await as(request(app).get("/api/approvals/requests/mine"), REQUESTER, WS_DIRECT);
    expect(JSON.stringify(mine.body)).not.toMatch(/1988-01-01|2018-06-01|2026-06-01/);
  });

  it("a moved travel date recounts from the type only while the date is the one it was worked out on", async () => {
    const r = await submit(REQUESTER, family());
    const got = await as(request(app).get(`/api/approvals/requests/${r.body.request._id}`), APPROVER_USER, WS_DIRECT);
    const m = { ...meta(got.body) };
    expect(deriveCounts("flight", m, trs(got.body))).toEqual({ adults: 2, children: 1, infants: 1 });
    // Date changed, DOBs hidden: nobody is guessed to be an adult.
    expect(deriveCounts("flight", { ...m, departDate: "2028-09-01" }, trs(got.body)))
      .toEqual({ adults: 0, children: 0, infants: 0, ageUnknown: 4 });
    // A DOB typed in counts at once (on the new date the baby is 2: a child).
    const typed = trs(got.body).map((t, i) => (i === 3 ? { ...t, dob: "2026-06-01" } : t));
    expect(deriveCounts("flight", { ...m, departDate: "2028-09-01" }, typed))
      .toEqual({ adults: 0, children: 1, infants: 0, ageUnknown: 3 });
  });

  it("domestic, no DOB: counted as an adult, 'age not given'; never 0 adults; nothing blocked", async () => {
    const r = await submit(REQUESTER, [manual({ dob: "" })], { scope: "domestic" });
    expect(r.status).toBe(200);
    const raw: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(r.body.request._id)) });
    expect(raw.cartItems[0].meta).toMatchObject({ adults: 1, children: 0, infants: 0, ageNotGiven: 1 });
    expect(raw.cartItems[0].meta.ageUnknown).toBeUndefined();
    expect(raw.cartItems[0].qty).toBe(1);
    expect(trs(r.body)[0].paxType).toBe("UNKNOWN");
  });

  it("domestic, mixed: DOB adult + known child + infant + no-DOB traveller → 2 adults (1 age not given), 1 child, 1 infant", async () => {
    const r = await submit(REQUESTER, [manual(), KID, BABY, manual({ firstName: "Nila", lastName: "Guest", dob: "" })], { scope: "domestic" });
    expect(r.status).toBe(200);
    const id = r.body.request._id;
    const raw: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(raw.cartItems[0].meta).toMatchObject({ adults: 2, children: 1, infants: 1, ageNotGiven: 1 });
    expect(raw.cartItems[0].qty).toBe(4);
    for (const [who, wsId] of [[REQUESTER, WS_DIRECT], [APPROVER_USER, WS_DIRECT], [LEADER_USER, WS_DIRECT], [STAFF, HOUSE]] as const) {
      const got = await as(request(app).get(`/api/approvals/requests/${id}`), who, wsId);
      expect(trs(got.body).map((t) => t.paxType)).toEqual(["ADULT", "CHILD", "INFANT", "UNKNOWN"]);
      // The approver's screen recounts from the types (DOBs masked): same answer.
      expect(deriveCounts("flight", meta(got.body), trs(got.body))).toEqual({ adults: 2, children: 1, infants: 1, ageNotGiven: 1 });
    }
    // Domestic, DOBs hidden, date changed: the known child / infant are NOT
    // guessed to be adults — only the traveller with no DOB at all is.
    const approver = await as(request(app).get(`/api/approvals/requests/${id}`), APPROVER_USER, WS_DIRECT);
    expect(deriveCounts("flight", { ...meta(approver.body), departDate: "2028-09-01" }, trs(approver.body)))
      .toEqual({ adults: 1, children: 0, infants: 0, ageNotGiven: 1, ageUnknown: 3 });
  });

  it("international, no DOB: still refused (DOB required); a hidden DOB on a changed date is 'date of birth needed'", async () => {
    const r = await submit(REQUESTER, [manual({ dob: "" })], { scope: "international" });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/dob|date of birth/i);
    expect(deriveCounts("flight", { travelScope: "international", departDate: "2028-09-01" }, [{ dob: "" }])).toEqual({ adults: 0, children: 0, infants: 0, ageUnknown: 1 });
  });

  it("an old saved domestic request (adults = n, no DOB, no type) reads the same and re-saves with the same total", async () => {
    const r = await submit(REQUESTER, [manual({ dob: "" }), manual({ firstName: "Nila", lastName: "Guest", dob: "" })], { scope: "domestic" });
    const id = r.body.request._id;
    const _id = new mongoose.Types.ObjectId(String(id));
    // Shape stored before this branch: 2 adults, nothing else.
    await col("approvalrequests").updateOne({ _id }, { $set: { "cartItems.0.meta.adults": 2 }, $unset: { "cartItems.0.meta.ageNotGiven": "", "cartItems.0.meta.ageUnknown": "" } });
    const got = await as(request(app).get(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT);
    expect(meta(got.body)).toMatchObject({ adults: 2, children: 0, infants: 0 });
    expect(deriveCounts("flight", meta(got.body), trs(got.body))).toEqual({ adults: 2, children: 0, infants: 0, ageNotGiven: 2 });
    const put = await as(request(app).put(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT).send({ cartItems: got.body.request.cartItems, comments: "edited" });
    expect(put.status).toBe(200);
    const raw: any = await col("approvalrequests").findOne({ _id });
    expect(raw.cartItems[0].meta).toMatchObject({ adults: 2, children: 0, infants: 0, ageNotGiven: 2 });
    expect(raw.cartItems[0].qty).toBe(2);
  });

  // Masked edit round-trips (the approver's / requester's form sends the mask back).
  const roundTrip = async (edit: (list: any[]) => any[]) => {
    const r = await submit(REQUESTER, [{ kind: "self" }, manual(), KID, BABY]);
    const id = r.body.request._id;
    const got = await as(request(app).get(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT);
    const cartItems = got.body.request.cartItems;
    expect(cartItems[0].meta.travellers.slice(1).every((t: any) => t.dob === MASK)).toBe(true);
    cartItems[0].meta.travellers = edit(cartItems[0].meta.travellers);
    const put = await as(request(app).put(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT).send({ cartItems, comments: "edited" });
    return { put, id };
  };
  const dobByName = async (id: any) => Object.fromEntries((await stored(id)).map((t) => [`${t.firstName} ${t.lastName}`, t.dob]));

  it("reorder: each DOB follows its traveller id", async () => {
    const { put, id } = await roundTrip((l) => [l[0], l[3], l[1], l[2]]);
    expect(put.status).toBe(200);
    expect(await dobByName(id)).toEqual({ "Riya Profile": "1990-04-02", "Mira Baby": "2026-06-01", "Asha Guest": "1988-01-01", "Kiran Kid": "2018-06-01" });
  });

  it("remove: the others keep their own DOBs", async () => {
    const { put, id } = await roundTrip((l) => [l[0], l[2], l[3]]);
    expect(put.status).toBe(200);
    expect(await dobByName(id)).toEqual({ "Riya Profile": "1990-04-02", "Kiran Kid": "2018-06-01", "Mira Baby": "2026-06-01" });
  });

  it("rename: same id, same DOB", async () => {
    const { put, id } = await roundTrip((l) => l.map((t) => (t.firstName === "Kiran" ? { ...t, firstName: "Kiran R" } : t)));
    expect(put.status).toBe(200);
    expect((await dobByName(id))["Kiran R Kid"]).toBe("2018-06-01");
  });

  it("two travellers with the same name keep their own DOBs when swapped", async () => {
    const a = manual({ firstName: "Sam", lastName: "Same", dob: "1985-05-05", passportNumber: "S0000001" });
    const b = manual({ firstName: "Sam", lastName: "Same", dob: "2019-09-09", passportNumber: "S0000002" });
    const r = await submit(REQUESTER, [a, b]);
    const id = r.body.request._id;
    const got = await as(request(app).get(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT);
    const cartItems = got.body.request.cartItems;
    const before = cartItems[0].meta.travellers.map((t: any) => [t.travellerId, t.paxType]);
    cartItems[0].meta.travellers.reverse();
    const put = await as(request(app).put(`/api/approvals/requests/${id}`), REQUESTER, WS_DIRECT).send({ cartItems });
    expect(put.status).toBe(200);
    const after = await stored(id);
    const byId = Object.fromEntries(after.map((t) => [t.travellerId, t.dob]));
    expect(byId[before[0][0]]).toBe("1985-05-05");
    expect(byId[before[1][0]]).toBe("2019-09-09");
    const raw: any = await col("approvalrequests").findOne({ _id: new mongoose.Types.ObjectId(String(id)) });
    expect(raw.cartItems[0].meta).toMatchObject({ adults: 1, children: 1, infants: 0 });
  });

  it("no certain match (id dropped or unknown): refused, the DOB must be re-entered", async () => {
    for (const change of [
      (t: any) => { delete t.travellerId; return t; },
      (t: any) => ({ ...t, travellerId: "m-0000000000000000" }),
    ]) {
      const { put, id } = await roundTrip((l) => l.map((t, i) => (i === 2 ? change({ ...t }) : t)));
      expect([put.status, put.body.code]).toEqual([400, "DOB_REENTER"]);
      expect((await stored(id)).map((t) => t.dob)).toEqual(DOBS); // nothing changed
    }
  });
});
