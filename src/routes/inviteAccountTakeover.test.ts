// Phase 0 of docs/audits/multi-workspace-login-audit.md §0 — the invite
// account-takeover chain and its siblings, over real HTTP against a real
// mongodb-memory-server, mounting the real routers (never server.ts).
//
// The chain this guards: any logged-in user could POST /workspace/invites/send
// for any email, read the invite's token back from GET /workspace/invites, and
// redeem it at the public POST /signup/invite/accept — which set the password
// of whichever User owned that email, in any workspace. Each attack below must
// fail; each happy path must still work.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "invite-takeover-test-secret",
  JWT_REFRESH_SECRET: "invite-takeover-refresh-secret",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
  S3_BUCKET: "test-bucket",
  GEMINI_API_KEY: "test",
  OPENAI_API_KEY: "test",
})) process.env[k] ||= v;

// The invite link only ever travels by email — capture it there.
const inviteMails: Array<{ to: string; inviteUrl: string }> = [];
vi.mock("../services/email.service.js", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendEmployeeInvite: vi.fn(async (to: string, opts: any) => {
    inviteMails.push({ to, inviteUrl: opts.inviteUrl });
  }),
}));
vi.mock("../utils/mailer.js", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  // The shared invite email (services/inviteEmail.ts) goes out through sendMail.
  sendMail: vi.fn(async (args: any) => {
    const m = String(args?.text || "").match(/https?:\/\/\S+\/join\?token=[a-f0-9]+/);
    if (m) inviteMails.push({ to: String(args.to), inviteUrl: m[0] });
    return { messageId: "test" };
  }),
}));

const { default: User } = await import("../models/User.js");
const { default: CustomerWorkspace } = await import("../models/CustomerWorkspace.js");
const { default: WorkspaceInvite } = await import("../models/WorkspaceInvite.js");
const { default: Onboarding } = await import("../models/Onboarding.js");
const { default: Customer } = await import("../models/Customer.js");
const { default: CustomerMember } = await import("../models/CustomerMember.js");
const { default: invitesRouter } = await import("./workspace.invites.js");
const { default: signupRouter } = await import("./signup.js");
const { default: authSignupRouter } = await import("./auth.signup.js");
const { default: authRouter } = await import("./auth.js");
const { default: onboardingRouter } = await import("./onboarding.js");
const { default: masterDataRouter } = await import("./masterData.js");
const { default: customerUsersRouter } = await import("./customerUsers.js");
const { ensureCstepTravellerLogin } = await import("./workspace.travellers.js");

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/api/workspace/invites", invitesRouter);
app.use("/api/signup", signupRouter);
app.use("/api/auth", authSignupRouter);
app.use("/api/auth", authRouter);
app.use("/api/onboarding", onboardingRouter);
app.use("/api/master-data", masterDataRouter);
app.use("/api/customer/users", customerUsersRouter);
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message || err) }));

let mongod: MongoMemoryServer;
const oid = () => new mongoose.Types.ObjectId();
const SECRET = process.env.JWT_SECRET!;

// Company A (the inviter) and company B (the victim's), each a real tenant.
const CUST_A = oid();
const CUST_B = oid();
let WS_A: any;
let WS_B: any;
const HOUSE_WS = oid();

function tokenFor(claims: Record<string, any>) {
  return jwt.sign(claims, SECRET, { expiresIn: "1h" });
}
const leaderA = () =>
  tokenFor({ sub: String(oid()), email: "leader@a.com", roles: ["CUSTOMER", "WORKSPACE_LEADER"], customerId: String(CUST_A) });
const requesterA = () =>
  tokenFor({ sub: String(oid()), email: "req@a.com", roles: ["CUSTOMER", "REQUESTER"], customerId: String(CUST_A) });
const superAdmin = () =>
  tokenFor({ sub: String(oid()), email: "admin@plumtrips.com", roles: ["SUPERADMIN"] });

async function makeUser(fields: Record<string, any>) {
  return User.create({
    passwordHash: await bcrypt.hash("victim-own-password", 4),
    status: "ACTIVE",
    ...fields,
  } as any);
}

const tokenFromMail = (to: string) => {
  const m = inviteMails.find((x) => x.to === to);
  return m ? new URL(m.inviteUrl).searchParams.get("token") : null;
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("invite-takeover-test"));
  await Promise.all([User.init(), WorkspaceInvite.init(), CustomerMember.init(), Customer.init()]);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  inviteMails.length = 0;
  await Promise.all(
    [User, CustomerWorkspace, WorkspaceInvite, Onboarding, Customer, CustomerMember].map((m: any) => m.deleteMany({})),
  );
  // The companies themselves: a member's traveller id needs the company's code.
  await Customer.collection.insertMany([
    { _id: CUST_A, legalName: "Company A" },
    { _id: CUST_B, legalName: "Company B" },
  ] as any);
  WS_A = await CustomerWorkspace.create({ customerId: String(CUST_A), companyName: "Company A", status: "ACTIVE" } as any);
  WS_B = await CustomerWorkspace.create({ customerId: String(CUST_B), companyName: "Company B", status: "ACTIVE" } as any);
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("workspace invites: only a workspace admin may send or list", () => {
  it("a non-admin member cannot send an invite", async () => {
    const res = await request(app)
      .post("/api/workspace/invites/send")
      .set("Authorization", `Bearer ${requesterA()}`)
      .send({ emails: ["new.person@a.com"] });
    expect(res.status).toBe(403);
    expect(await WorkspaceInvite.countDocuments()).toBe(0);
  });

  it("a non-admin member cannot use bulk-csv either", async () => {
    const res = await request(app)
      .post("/api/workspace/invites/bulk-csv")
      .set("Authorization", `Bearer ${requesterA()}`)
      .send({ rows: [{ email: "new.person@a.com" }] });
    expect(res.status).toBe(403);
    expect(await WorkspaceInvite.countDocuments()).toBe(0);
  });

  it("a non-admin member cannot list invites", async () => {
    const res = await request(app)
      .get("/api/workspace/invites")
      .set("Authorization", `Bearer ${requesterA()}`);
    expect(res.status).toBe(403);
  });

  it("the list an admin sees never carries the invite token", async () => {
    await request(app)
      .post("/api/workspace/invites/send")
      .set("Authorization", `Bearer ${leaderA()}`)
      .send({ emails: ["new.person@a.com"] })
      .expect(200);
    expect(tokenFromMail("new.person@a.com")).toBeTruthy();

    const res = await request(app)
      .get("/api/workspace/invites")
      .set("Authorization", `Bearer ${leaderA()}`);
    expect(res.status).toBe(200);
    expect(res.body.invites).toHaveLength(1);
    expect(res.body.invites[0]).not.toHaveProperty("token");
    expect(JSON.stringify(res.body)).not.toContain(tokenFromMail("new.person@a.com")!);
  });

  it("refuses to invite an email that already has a login in another workspace", async () => {
    await makeUser({ email: "victim@b.com", workspaceId: WS_B._id, customerId: String(CUST_B), roles: ["CUSTOMER"] });
    const res = await request(app)
      .post("/api/workspace/invites/send")
      .set("Authorization", `Bearer ${leaderA()}`)
      .send({ emails: ["victim@b.com"] });
    expect(res.status).toBe(200);
    expect(res.body.sent).toEqual([]);
    expect(res.body.errors[0]).toMatch(/already has a Plumbox login in another company/);
    expect(await WorkspaceInvite.countDocuments()).toBe(0);
    expect(inviteMails).toHaveLength(0);
  });

  it("refuses a role an invite may not confer (no SUPERADMIN by invite)", async () => {
    const res = await request(app)
      .post("/api/workspace/invites/send")
      .set("Authorization", `Bearer ${leaderA()}`)
      .send({ emails: ["new.person@a.com"], role: "SUPERADMIN" });
    expect(res.status).toBe(200);
    expect(res.body.sent).toEqual([]);
    expect(res.body.errors[0]).toMatch(/can't be granted by invite/);
    expect(await WorkspaceInvite.countDocuments()).toBe(0);
  });

  it("a SuperAdmin may still send (explicit workspace)", async () => {
    const res = await request(app)
      .post("/api/workspace/invites/send")
      .set("Authorization", `Bearer ${superAdmin()}`)
      .set("x-workspace-id", String(WS_A._id))
      .send({ emails: ["new.person@a.com"] });
    expect(res.status).toBe(200);
    expect(res.body.sent).toEqual(["new.person@a.com"]);
  });
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("POST /signup/invite/accept is gone (audit §23.1 I-3)", () => {
  // It set the password of a temp-password login from a WorkspaceInvite token;
  // no email or page linked to it. Removed, so /join (POST /auth/accept-invite)
  // is the one accept path. A token sent to the old route changes nothing.
  it("404 for every caller; no password set, no invite used", async () => {
    const victim = await makeUser({ email: "victim@b.com", workspaceId: WS_B._id, customerId: String(CUST_B), roles: ["CUSTOMER"] });
    const hire = await makeUser({ email: "new.hire@a.com", workspaceId: WS_A._id, roles: ["EMPLOYEE"], tempPassword: true });
    for (const [u, email] of [[victim, "victim@b.com"], [hire, "new.hire@a.com"]] as const) {
      const inv = await WorkspaceInvite.create({
        workspaceId: WS_A._id, email, role: "EMPLOYEE", invitedBy: String(oid()),
        token: `tok-${Math.random().toString(36).slice(2)}`, expiresAt: new Date(Date.now() + 86400_000), status: "pending",
      } as any);
      const res = await request(app).post("/api/signup/invite/accept").send({ token: inv.token, password: "attacker-pass-123" });
      expect(res.status).toBe(404);
      expect(((await User.findById(u._id).lean()) as any).passwordHash).toBe(u.passwordHash);
      expect(((await WorkspaceInvite.findById(inv._id).lean()) as any).status).toBe("pending");
    }
  });
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("POST /auth/accept-invite (/join) only creates, never takes over", () => {
  it("does not touch an existing user and leaves the invite unused", async () => {
    const victim = await makeUser({ email: "victim@b.com", workspaceId: WS_B._id, customerId: String(CUST_B), roles: ["CUSTOMER"] });
    const inv = await WorkspaceInvite.create({
      workspaceId: WS_A._id, email: "victim@b.com", role: "EMPLOYEE", invitedBy: oid(),
      token: "join-tok-1", expiresAt: new Date(Date.now() + 86400_000), status: "pending",
    } as any);
    const res = await request(app).post("/api/auth/accept-invite").send({ token: inv.token, name: "X", password: "attacker-pass-123" });
    expect(res.status).toBe(409);
    expect(((await User.findById(victim._id).lean()) as any).passwordHash).toBe(victim.passwordHash);
    expect(((await WorkspaceInvite.findById(inv._id).lean()) as any).status).toBe("pending");
  });

  it("refuses an invite stored with a role invites may not confer", async () => {
    await WorkspaceInvite.create({
      workspaceId: WS_A._id, email: "climber@a.com", role: "SUPERADMIN", invitedBy: oid(),
      token: "join-tok-2", expiresAt: new Date(Date.now() + 86400_000), status: "pending",
    } as any);
    const res = await request(app).post("/api/auth/accept-invite").send({ token: "join-tok-2", name: "C", password: "climber-pass-123" });
    expect(res.status).toBe(400);
    expect(await User.countDocuments({ email: "climber@a.com" })).toBe(0);
  });

  it("happy path: admin invites a brand-new email → accept → login", async () => {
    const send = await request(app)
      .post("/api/workspace/invites/send")
      .set("Authorization", `Bearer ${leaderA()}`)
      .send({ emails: ["fresh@a.com"], role: "APPROVER" });
    expect(send.status).toBe(200);
    expect(send.body.sent).toEqual(["fresh@a.com"]);
    const token = tokenFromMail("fresh@a.com");
    expect(token).toBeTruthy();

    const accept = await request(app).post("/api/auth/accept-invite").send({ token, name: "Fresh Person", password: "fresh-pass-123" });
    expect(accept.status, JSON.stringify(accept.body)).toBe(201);
    const created: any = await User.findOne({ email: "fresh@a.com" }).lean();
    expect(String(created.workspaceId)).toBe(String(WS_A._id));
    expect(created.roles).toEqual(["APPROVER"]);
    expect(((await WorkspaceInvite.findOne({ email: "fresh@a.com" }).lean()) as any).status).toBe("accepted");

    const login = await request(app).post("/api/auth/login").send({ email: "fresh@a.com", password: "fresh-pass-123" });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    expect(login.body.accessToken).toBeTruthy();

    // A second redemption of the same link creates nothing.
    const again = await request(app).post("/api/auth/accept-invite").send({ token, name: "Fresh Person", password: "other-pass-123" });
    expect(again.status).toBe(400);
    expect(await User.countDocuments({ email: "fresh@a.com" })).toBe(1);
  });

  // I-2 (audit §23.1): a /join login was a weaker member — no CustomerMember
  // row and no customerId until a later sign-in. The accept now writes both,
  // with the invite's travel role, as User Creation and the Permissions
  // invite do.
  it("the accept writes the member row with the invite's role and links the login to the company", async () => {
    for (const [email, role, memberRole] of [
      ["m.approver@a.com", "APPROVER", "APPROVER"],
      ["m.requester@a.com", "REQUESTER", "REQUESTER"],
      ["m.employee@a.com", "EMPLOYEE", "REQUESTER"],
    ] as const) {
      await request(app).post("/api/workspace/invites/send").set("Authorization", `Bearer ${leaderA()}`).send({ emails: [email], role });
      const accept = await request(app).post("/api/auth/accept-invite").send({ token: tokenFromMail(email), name: "Mem Ber", password: "member-pass-123" });
      expect(accept.status, JSON.stringify(accept.body)).toBe(201);
      const m: any = await CustomerMember.findOne({ customerId: String(CUST_A), email }).lean();
      expect(m, email).toBeTruthy();
      expect(m.role).toBe(memberRole);
      expect(m.isActive).toBe(true);
      expect(m.name).toBe("Mem Ber");
      expect(m.travelerId).toBeTruthy();
      const u: any = await User.findOne({ email }).lean();
      expect(String(u.customerId)).toBe(String(CUST_A));
    }
  });

  it("a traveller added earlier without sign-in access: the /join accept links their profile; the member takes its id (piece 4)", async () => {
    const col = (n: string) => mongoose.connection.db!.collection(n);
    await col("travellerprofiles").deleteMany({});
    const mgr = oid();
    await col("travellerprofiles").insertOne({
      workspaceId: WS_A._id, email: "joiner@a.com", firstName: "Jo", lastName: "Iner", travelerId: "CA-050", isActive: true, reportingManagerId: mgr,
    } as any);
    await request(app).post("/api/workspace/invites/send").set("Authorization", `Bearer ${leaderA()}`).send({ emails: ["joiner@a.com"], role: "REQUESTER" });
    const accept = await request(app).post("/api/auth/accept-invite").send({ token: tokenFromMail("joiner@a.com"), name: "Jo Iner", password: "joiner-pass-123" });
    expect(accept.status, JSON.stringify(accept.body)).toBe(201);
    const u: any = await User.findOne({ email: "joiner@a.com" }).lean();
    const m: any = await CustomerMember.findOne({ customerId: String(CUST_A), email: "joiner@a.com" }).lean();
    const p: any = await col("travellerprofiles").findOne({ email: "joiner@a.com" });
    expect(String(p.claimedBy)).toBe(String(u._id));
    expect(String(p.linkedMemberId)).toBe(String(m._id));
    expect(m.travelerId).toBe("CA-050");
    expect(String(p.reportingManagerId)).toBe(String(mgr));
    await col("travellerprofiles").deleteMany({});
  });

  it("an existing roster row is updated, not duplicated, and keeps its traveller id", async () => {
    await CustomerMember.create({ customerId: String(CUST_A), email: "req.row@a.com", role: "REQUESTER", isActive: false, travelerId: "CA-901" } as any);
    await request(app).post("/api/workspace/invites/send").set("Authorization", `Bearer ${leaderA()}`).send({ emails: ["req.row@a.com"], role: "APPROVER" });
    const accept = await request(app).post("/api/auth/accept-invite").send({ token: tokenFromMail("req.row@a.com"), name: "Row Person", password: "row-pass-1234" });
    expect(accept.status, JSON.stringify(accept.body)).toBe(201);
    const rows: any[] = await CustomerMember.find({ email: "req.row@a.com" }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: "APPROVER", isActive: true, travelerId: "CA-901", name: "Row Person" });
  });

  it("a half-accepted invite (login made before this fix, no member row) gets its row on the retry", async () => {
    await request(app).post("/api/workspace/invites/send").set("Authorization", `Bearer ${leaderA()}`).send({ emails: ["half@a.com"], role: "REQUESTER" });
    const token = tokenFromMail("half@a.com");
    expect((await request(app).post("/api/auth/accept-invite").send({ token, name: "Half Way", password: "half-pass-1234" })).status).toBe(201);
    // As a login made by an accept before this change: no member row, no customerId.
    await CustomerMember.deleteMany({ email: "half@a.com" });
    await User.updateOne({ email: "half@a.com" }, { $unset: { customerId: 1, businessId: 1 } });
    const again = await request(app).post("/api/auth/accept-invite").send({ token, name: "Half Way", password: "half-pass-1234" });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(((await CustomerMember.findOne({ email: "half@a.com" }).lean()) as any)?.role).toBe("REQUESTER");
    expect(String(((await User.findOne({ email: "half@a.com" }).lean()) as any).customerId)).toBe(String(CUST_A));
  });

  it("a CSTEP workspace's /join accept writes no member row at accept time (unchanged)", async () => {
    await CustomerWorkspace.updateOne({ _id: WS_A._id }, { $set: { "config.features.cstepEnabled": true } });
    await WorkspaceInvite.create({
      workspaceId: WS_A._id, email: "cs.join@a.com", role: "EMPLOYEE", invitedBy: oid(),
      token: "join-tok-cstep", expiresAt: new Date(Date.now() + 86400_000), status: "pending",
    } as any);
    const { writeJoinMember } = await import("./auth.signup.js");
    expect(typeof writeJoinMember).toBe("function");
    const u = await makeUser({ email: "cs.join@a.com", workspaceId: WS_A._id, roles: ["EMPLOYEE"] });
    expect(await writeJoinMember({ workspace: await CustomerWorkspace.findById(WS_A._id).lean(), user: u, inviteRole: "EMPLOYEE" })).toBe(false);
    expect(await CustomerMember.countDocuments({ email: "cs.join@a.com" })).toBe(0);
  });

  // I-1 (audit §23.1): the page read `accessToken`, the route answered `token`.
  it("the accept signs the person in: accessToken in the body and the refresh cookie set", async () => {
    await request(app).post("/api/workspace/invites/send").set("Authorization", `Bearer ${leaderA()}`).send({ emails: ["now@a.com"], role: "REQUESTER" });
    const token = tokenFromMail("now@a.com");
    const accept = await request(app).post("/api/auth/accept-invite").send({ token, name: "Now Person", password: "now-pass-1234" });
    expect(accept.status, JSON.stringify(accept.body)).toBe(201);
    expect(accept.body.accessToken).toBeTruthy();
    expect(accept.body.token).toBe(accept.body.accessToken);
    expect(accept.body.refreshToken).toBeUndefined();
    expect(String(accept.headers["set-cookie"] || "")).toMatch(/refreshToken=/);
    const inv: any = await WorkspaceInvite.findOne({ email: "now@a.com" }).lean();
    expect(String(inv.acceptedUserId)).toBe(String(((await User.findOne({ email: "now@a.com" }).lean()) as any)._id));
    expect(inv.sessionIssuedAt).toBeTruthy();
    // the same link with the same password just signs in again (a lost answer)
    const again = await request(app).post("/api/auth/accept-invite").send({ token, name: "Now Person", password: "now-pass-1234" });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body.accessToken).toBeTruthy();
  });

  it("a half-accepted invite (login made, never signed in) can be finished on the same link", async () => {
    // the state the old page left people in: invite accepted, login created, no session
    await WorkspaceInvite.create({
      workspaceId: WS_A._id, email: "half@a.com", role: "REQUESTER", invitedBy: oid(),
      token: "half-tok", expiresAt: new Date(Date.now() + 86400_000), status: "accepted", acceptedAt: new Date(),
    } as any);
    const u = await makeUser({ email: "half@a.com", workspaceId: WS_A._id, roles: ["REQUESTER"], name: "Half Person" });
    const preview = await request(app).get("/api/auth/invite-preview?token=half-tok");
    expect(preview.status).toBe(200);
    expect(preview.body.accepted).toBe(true);
    expect(preview.body.companyName).toBe("Company A");

    const retry = await request(app).post("/api/auth/accept-invite").send({ token: "half-tok", name: "Half Person", password: "brand-new-pass-1" });
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body.accessToken).toBeTruthy();
    const after: any = await User.findById(u._id).lean();
    expect(await bcrypt.compare("brand-new-pass-1", after.passwordHash)).toBe(true);
    expect(await User.countDocuments({ email: "half@a.com" })).toBe(1);

    // once signed in, the link can no longer change the password
    const third = await request(app).post("/api/auth/accept-invite").send({ token: "half-tok", name: "X", password: "attacker-pass-99" });
    expect(third.status).toBe(400);
    expect(await bcrypt.compare("brand-new-pass-1", ((await User.findById(u._id).lean()) as any).passwordHash)).toBe(true);
  });

  it("an accepted invite never reaches a login it did not create", async () => {
    // an older login with the same email (made long before the accept)
    await WorkspaceInvite.create({
      workspaceId: WS_A._id, email: "older@a.com", role: "REQUESTER", invitedBy: oid(),
      token: "older-tok", expiresAt: new Date(Date.now() + 86400_000), status: "accepted", acceptedAt: new Date(),
    } as any);
    const older = await makeUser({ email: "older@a.com", workspaceId: WS_A._id, roles: ["REQUESTER"] });
    await User.collection.updateOne({ _id: older._id }, { $set: { createdAt: new Date(Date.now() - 30 * 86400_000) } });
    const r1 = await request(app).post("/api/auth/accept-invite").send({ token: "older-tok", name: "X", password: "attacker-pass-99" });
    expect(r1.status).toBe(400);
    expect(((await User.findById(older._id).lean()) as any).passwordHash).toBe(older.passwordHash);

    // a login in another workspace
    await WorkspaceInvite.create({
      workspaceId: WS_A._id, email: "victim@b.com", role: "REQUESTER", invitedBy: oid(),
      token: "cross-tok", expiresAt: new Date(Date.now() + 86400_000), status: "accepted", acceptedAt: new Date(),
    } as any);
    const victim = await makeUser({ email: "victim@b.com", workspaceId: WS_B._id, customerId: String(CUST_B), roles: ["CUSTOMER"] });
    const r2 = await request(app).post("/api/auth/accept-invite").send({ token: "cross-tok", name: "X", password: "attacker-pass-99" });
    expect(r2.status).toBe(400);
    expect(((await User.findById(victim._id).lean()) as any).passwordHash).toBe(victim.passwordHash);
  });
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("public onboarding submit never touches another workspace's user", () => {
  const empForm = (email: string) => ({
    fullName: "Overwritten Name",
    contact: { personalEmail: email, personalMobile: "9999999999" },
    bank: { bankName: "Attacker Bank", accountNumber: "000111", ifsc: "ATTK0000001" },
    ids: { pan: "ATTKP1234Z", aadhaar: "999988887777" },
  });

  it("skips a user in another workspace — no Object.assign", async () => {
    const victim = await makeUser({
      email: "victim@b.com", workspaceId: WS_B._id, roles: ["EMPLOYEE"],
      name: "Real Victim", bankAccountNumber: "REAL-ACC", pan: "REALP0000R",
    });
    await Onboarding.create({
      workspaceId: WS_A._id, type: "employee", email: "victim@b.com", status: "submitted",
      token: "ob-tok-1", expiresAt: new Date(Date.now() + 86400_000), formPayload: empForm("victim@b.com"),
    } as any);

    const res = await request(app).post("/api/onboarding/submit/ob-tok-1").send({});
    expect(res.status).toBe(200);
    const after: any = await User.findById(victim._id).lean();
    expect(after.name).toBe("Real Victim");
    expect(after.bankAccountNumber).toBe("REAL-ACC");
    expect(after.pan).toBe("REALP0000R");
    expect(String(after.workspaceId)).toBe(String(WS_B._id));
  });

  it("happy path: still updates a user in the onboarding's own workspace", async () => {
    const u = await makeUser({ email: "own@a.com", workspaceId: WS_A._id, roles: ["EMPLOYEE"], name: "Old Name" });
    await Onboarding.create({
      workspaceId: WS_A._id, type: "employee", email: "own@a.com", status: "submitted",
      token: "ob-tok-2", expiresAt: new Date(Date.now() + 86400_000), formPayload: empForm("own@a.com"),
    } as any);
    expect((await request(app).post("/api/onboarding/submit/ob-tok-2").send({})).status).toBe(200);
    const after: any = await User.findById(u._id).lean();
    expect(after.name).toBe("Overwritten Name");
    expect(after.bankAccountNumber).toBe("000111");
  });
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("promote-customer never moves or re-roles another workspace's login", () => {
  let tokSeq = 0;
  async function bizOnboarding(email: string, legalName: string) {
    return Onboarding.create({
      workspaceId: HOUSE_WS, type: "business", email, status: "approved", source: "invite",
      token: `biz-${++tokSeq}`, expiresAt: new Date(Date.now() + 86400_000),
      formPayload: { legalName, officialEmail: email },
    } as any);
  }
  const promote = (id: any) =>
    request(app)
      .post(`/api/master-data/${id}/promote-customer`)
      .set("Authorization", `Bearer ${superAdmin()}`)
      .set("x-workspace-id", String(HOUSE_WS))
      .send({ sendEmail: false });

  it("refuses when the contact email is a login in another workspace — user untouched, nothing created", async () => {
    const staff = await makeUser({ email: "ops@plumtrips.com", workspaceId: HOUSE_WS, roles: ["ADMIN"], role: "ADMIN" });
    const ob = await bizOnboarding("ops@plumtrips.com", "NEW CO PRIVATE LIMITED");

    const res = await promote(ob._id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("EMAIL_IN_OTHER_WORKSPACE");

    const after: any = await User.findById(staff._id).lean();
    expect(String(after.workspaceId)).toBe(String(HOUSE_WS));
    expect(after.roles).toEqual(["ADMIN"]);
    expect(await Customer.countDocuments({ legalName: "NEW CO PRIVATE LIMITED" })).toBe(0);
  });

  it("refuses a customer user of a different company too", async () => {
    const other = await makeUser({ email: "lead@b.com", workspaceId: WS_B._id, customerId: String(CUST_B), roles: ["CUSTOMER"], role: "CUSTOMER" });
    const ob = await bizOnboarding("lead@b.com", "ANOTHER CO LIMITED");
    const res = await promote(ob._id);
    expect(res.status).toBe(409);
    const after: any = await User.findById(other._id).lean();
    expect(String(after.workspaceId)).toBe(String(WS_B._id));
    expect(after.roles).toEqual(["CUSTOMER"]);
  });

  it("happy path: a brand-new contact is promoted and gets a login in the new tenant", async () => {
    const ob = await bizOnboarding("founder@newco.com", "BRAND NEW CO LIMITED");
    const res = await promote(ob._id);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const u: any = await User.findOne({ email: "founder@newco.com" }).lean();
    expect(u).toBeTruthy();
    const tenant: any = await CustomerWorkspace.findOne({ customerId: String(res.body.customer._id) }).lean();
    expect(String(u.workspaceId)).toBe(String(tenant._id));
  });

  it("happy path: re-promoting the same customer re-links its own login without moving it", async () => {
    const ob = await bizOnboarding("founder@newco.com", "BRAND NEW CO LIMITED");
    const first = await promote(ob._id);
    expect(first.status).toBe(200);
    const u1: any = await User.findOne({ email: "founder@newco.com" }).lean();
    // Its first login stamps customerId (auth.ts) — model that.
    await User.updateOne({ _id: u1._id }, { $set: { customerId: String(first.body.customer._id) } });

    const second = await promote(ob._id);
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const u2: any = await User.findById(u1._id).lean();
    expect(String(u2.workspaceId)).toBe(String(u1.workspaceId));
  });
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("a refused cross-workspace add leaves no orphan CustomerMember", () => {
  it("POST /customer/users: 409 and no member row", async () => {
    await makeUser({ email: "victim@b.com", workspaceId: WS_B._id, customerId: String(CUST_B), roles: ["CUSTOMER"] });
    const res = await request(app)
      .post(`/api/customer/users?customerId=${CUST_A}`)
      .set("Authorization", `Bearer ${superAdmin()}`)
      .send({ email: "victim@b.com", role: "APPROVER" });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe("CROSS_WORKSPACE_EMAIL_CONFLICT");
    expect(await CustomerMember.countDocuments({ customerId: String(CUST_A), email: "victim@b.com" })).toBe(0);
  });

  it("POST /customer/users happy path: a new email gets a login AND a member row", async () => {
    const res = await request(app)
      .post(`/api/customer/users?customerId=${CUST_A}`)
      .set("Authorization", `Bearer ${superAdmin()}`)
      .send({ email: "approver@a.com", role: "APPROVER" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await CustomerMember.countDocuments({ customerId: String(CUST_A), email: "approver@a.com" })).toBe(1);
    expect(await User.countDocuments({ email: "approver@a.com" })).toBe(1);
  });

  it("CSTEP traveller login: conflict note and no member row", async () => {
    await makeUser({ email: "victim@b.com", workspaceId: WS_B._id, customerId: String(CUST_B), roles: ["CUSTOMER"] });
    const out = await ensureCstepTravellerLogin({
      email: "victim@b.com", customerId: String(CUST_A), workspaceId: WS_A._id, sendInvite: false,
    });
    expect(out.userId).toBeNull();
    expect(out.note).toMatch(/different workspace/);
    expect(await CustomerMember.countDocuments({ customerId: String(CUST_A), email: "victim@b.com" })).toBe(0);
  });

  it("CSTEP traveller login happy path: new traveller gets a login and a REQUESTER member row", async () => {
    const out = await ensureCstepTravellerLogin({
      email: "traveller@a.com", customerId: String(CUST_A), workspaceId: WS_A._id, sendInvite: false,
    });
    expect(out.userId).toBeTruthy();
    const m: any = await CustomerMember.findOne({ customerId: String(CUST_A), email: "traveller@a.com" }).lean();
    expect(m?.role).toBe("REQUESTER");
  });
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("the one invite email (audit §23.1)", () => {
  const sentMails = async () => {
    const { sendMail } = await import("../utils/mailer.js");
    return (sendMail as any).mock.calls.map((c: any[]) => c[0]);
  };
  beforeEach(async () => {
    const { sendMail } = await import("../utils/mailer.js");
    (sendMail as any).mockClear();
  });

  it("names the client and role, is from '<Client> via Plumtrips', replies to the Workspace Leader, greets by saved name", async () => {
    await CustomerMember.create({ customerId: String(CUST_A), email: "leader@a.com", name: "Lena Leader", role: "WORKSPACE_LEADER", isActive: true } as any);
    await ensureCstepTravellerLogin({ email: "saved@a.com", name: "Sita Saved", customerId: String(CUST_A), workspaceId: WS_A._id, sendInvite: false });
    const res = await request(app)
      .post(`/api/customer/users/workspace/invite`)
      .set("Authorization", `Bearer ${superAdmin()}`)
      .send({ email: "saved@a.com", role: "APPROVER", customerId: String(CUST_A) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.inviteEmailSent).toBe(true);
    const mail = (await sentMails()).find((m: any) => m.to === "saved@a.com");
    expect(mail.subject).toBe("Company A invited you to Plumtrips");
    expect(mail.from).toMatch(/^"Company A via Plumtrips" <[^>]+>$/);
    expect(mail.replyTo).toBe("leader@a.com");
    expect(mail.text).toMatch(/\n\nHi Sita Saved,\n\n/);
    // A Plumtrips staff inviter is never named; the role once, in plain words.
    expect(mail.text).toContain("You've been added as an approver, so you can review and approve your team's travel requests.");
    expect(mail.text).toContain("Sent by Plumtrips for Company A. Reply to this email to reach Lena Leader.");
    expect(mail.text).toMatch(/\/reset-password\?token=/);
    expect(mail.html).not.toMatch(/Hi there|HRMS/);
  });

  it("a published workflow's sender wins: its reply-to and display name; an unpublished or disabled one does not", async () => {
    const wfs = mongoose.connection.db!.collection("approvalworkflowversions");
    await wfs.deleteMany({});
    await CustomerMember.create({ customerId: String(CUST_A), email: "leader@a.com", name: "Lena Leader", role: "WORKSPACE_LEADER", isActive: true } as any);
    const invite = async (email: string) => {
      const res = await request(app)
        .post(`/api/customer/users/workspace/invite`)
        .set("Authorization", `Bearer ${superAdmin()}`)
        .send({ email, role: "REQUESTER", customerId: String(CUST_A) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (await sentMails()).find((m: any) => m.to === email);
    };
    const sender = { level: "A", mode: "WORKSPACE", displayName: "Company A Travel via Plumtrips", replyTo: "Travel@A.com" };

    // A draft only: the Workspace Leader, as before.
    await wfs.insertOne({ workspaceId: WS_A._id, status: "DRAFT", enabled: true, versionNumber: 1, email: { sender } });
    let mail = await invite("one@a.com");
    expect(mail.replyTo).toBe("leader@a.com");
    expect(mail.from).toMatch(/^"Company A via Plumtrips" </);

    // Published and enabled: the workflow's sender.
    await wfs.insertOne({ workspaceId: WS_A._id, status: "PUBLISHED", enabled: true, versionNumber: 2, email: { sender } });
    mail = await invite("two@a.com");
    expect(mail.replyTo).toBe("travel@a.com");
    expect(mail.from).toMatch(/^"Company A Travel via Plumtrips" </);
    expect(mail.text).toMatch(/Reply to this email to reach travel@a\.com\./);

    // The reply-to address inviting itself: never reply to the invitee.
    mail = await invite("travel@a.com");
    expect(mail.replyTo).toBe("leader@a.com");

    // No replyTo / displayName on the workflow: the defaults.
    await wfs.updateOne({ versionNumber: 2 }, { $set: { "email.sender": { level: "A", mode: "WORKSPACE", displayName: "", replyTo: "" } } });
    mail = await invite("three@a.com");
    expect(mail.replyTo).toBe("leader@a.com");
    expect(mail.from).toMatch(/^"Company A via Plumtrips" </);

    // Published but switched off: ignored.
    await wfs.updateOne({ versionNumber: 2 }, { $set: { enabled: false, "email.sender": sender } });
    mail = await invite("four@a.com");
    expect(mail.replyTo).toBe("leader@a.com");
    await wfs.deleteMany({});
  });

  it("a CSTEP workspace keeps the email it has today", async () => {
    await CustomerWorkspace.updateOne({ _id: WS_A._id }, { $set: { "config.features.cstepEnabled": true } });
    await ensureCstepTravellerLogin({ email: "cs.traveller@a.com", name: "Cee Traveller", customerId: String(CUST_A), workspaceId: WS_A._id });
    const mail = (await sentMails()).find((m: any) => m.to === "cs.traveller@a.com");
    expect(mail.subject).toBe("You're invited to PlumTrips HRMS");
    expect(mail.from).toBeUndefined();
    expect(mail.html).toMatch(/This link expires in 72 hours/);
  });
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("Permissions-page invite (POST /customer/users/workspace/invite)", () => {
  it("an APPROVER invite does not add the person to the default approvers (audit §23.1 I-6)", async () => {
    await CustomerWorkspace.updateOne({ _id: WS_A._id }, { $set: { defaultApproverEmails: ["boss@a.com"] } });
    const res = await request(app)
      .post("/api/customer/users/workspace/invite")
      .set("Authorization", `Bearer ${superAdmin()}`)
      .send({ email: "new.approver@a.com", role: "APPROVER", customerId: String(CUST_A) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const m: any = await CustomerMember.findOne({ customerId: String(CUST_A), email: "new.approver@a.com" }).lean();
    expect(m?.role).toBe("APPROVER");
    const ws: any = await CustomerWorkspace.findById(WS_A._id).lean();
    expect(ws.defaultApproverEmails).toEqual(["boss@a.com"]);
  });

  it("'Also make them a default approver' (setAsDefaultApprover: true) appends them; only a real true, only for APPROVER", async () => {
    await CustomerWorkspace.updateOne({ _id: WS_A._id }, { $set: { defaultApproverEmails: ["boss@a.com"] } });
    const invite = (body: Record<string, any>) =>
      request(app)
        .post("/api/customer/users/workspace/invite")
        .set("Authorization", `Bearer ${superAdmin()}`)
        .send({ customerId: String(CUST_A), ...body });
    const defaults = async () => ((await CustomerWorkspace.findById(WS_A._id).lean()) as any).defaultApproverEmails;

    // Not a real boolean: ignored.
    expect((await invite({ email: "str@a.com", role: "APPROVER", setAsDefaultApprover: "true" })).status).toBe(200);
    // A requester never becomes a default approver.
    expect((await invite({ email: "req.only@a.com", role: "REQUESTER", setAsDefaultApprover: true })).status).toBe(200);
    expect(await defaults()).toEqual(["boss@a.com"]);

    expect((await invite({ email: "Picked.Approver@a.com", role: "APPROVER", setAsDefaultApprover: true })).status).toBe(200);
    expect(await defaults()).toEqual(["boss@a.com", "picked.approver@a.com"]);
    // Inviting again does not duplicate.
    expect((await invite({ email: "picked.approver@a.com", role: "APPROVER", setAsDefaultApprover: true })).status).toBe(200);
    expect(await defaults()).toEqual(["boss@a.com", "picked.approver@a.com"]);
  });
});

/* ─────────────────────────────────────────────────────────────────────────── */
describe("bulk import (POST /customer/users/bulk) — audit §23.1 I-4", () => {
  const upload = (csv: string, sendInvites?: string) => {
    const r = request(app).post(`/api/customer/users/bulk?customerId=${CUST_A}`).set("Authorization", `Bearer ${superAdmin()}`);
    if (sendInvites !== undefined) r.field("sendInvites", sendInvites);
    return r.attach("file", Buffer.from(csv), { filename: "people.csv", contentType: "text/csv" });
  };
  const mailsTo = async (to: string) => {
    const { sendMail } = await import("../utils/mailer.js");
    return (sendMail as any).mock.calls.map((c: any[]) => c[0]).filter((m: any) => m.to === to);
  };
  beforeEach(async () => {
    const { sendMail } = await import("../utils/mailer.js");
    (sendMail as any).mockClear();
    await CustomerWorkspace.updateOne({ _id: WS_A._id }, { $set: { defaultApproverEmails: ["boss@a.com"] } });
  });

  it("'Send invites now' invites everyone, even with a blank sendInvite column; no temp passwords returned", async () => {
    const res = await upload("email,name,role,sendInvite\nb1@a.com,Bee One,REQUESTER,\nb2@a.com,Bee Two,REQUESTER,false\n", "true");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.invited).toBe(2);
    expect(res.body.notInvited).toBe(0);
    expect(JSON.stringify(res.body)).not.toMatch(/tempPassword/);
    expect((await mailsTo("b1@a.com")).length).toBe(1);
    expect((await mailsTo("b2@a.com")).length).toBe(1);
  });

  it("without the option nobody is emailed, and the response says so", async () => {
    const res = await upload("email,name,role,password\nq1@a.com,Quiet One,REQUESTER,\nq2@a.com,Quiet Two,REQUESTER,Typed-pass-123\n,No Email,REQUESTER,Secret-123\n");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.sendInvites).toBe(false);
    expect(res.body.invited).toBe(0);
    expect(res.body.notInvited).toBe(2);
    expect(JSON.stringify(res.body)).not.toMatch(/tempPassword|Typed-pass-123|Secret-123/);
    expect((await mailsTo("q1@a.com")).length).toBe(0);
  });

  it("the template has no per-row sendInvite column", async () => {
    const res = await request(app).get(`/api/customer/users/template/download?format=csv&customerId=${CUST_A}`).set("Authorization", `Bearer ${superAdmin()}`);
    expect(res.status).toBe(200);
    expect(res.text.trim()).toBe("email,name,role,approverEmail,password,setAsDefaultApprover");
  });
});
