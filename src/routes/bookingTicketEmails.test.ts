// apps/backend/src/routes/bookingTicketEmails.test.ts
//
// Booking ticket / voucher emails, P1c — manual send + resend
// (docs/audits/booking-emails-plan.md §7.4, §7.5, §7.6):
//   P  permissions: Manual Bookings READ-only refused; a non-assignee (scope
//      OWN) refused; a customer can't call the Manual Booking routes; an
//      enquiry is refused; SBT resend: booker / own Workspace Leader / HOUSE
//      desk staff only — another company's leader and a HOUSE employee refused;
//   V  preview pre-fills TO (travellers) and CC (company CC), BCC as a count,
//      customer files only, canGenerate only for an SBT-mirrored booking;
//   S  send: internal file refused; generate refused for a non-SBT booking;
//      generate on a mirrored one attaches the rendered e-ticket; the log row
//      carries the actor; the log list; > 20 recipients / a typo refused;
//   L  limits: same email within 60 s → 429 TOO_SOON; 6th send in an hour → 429;
//   T  TEST booking → TO = the sender only, no CC / BCC, "[TEST]" subject;
//   D  DISABLE_EMAILS → SKIPPED, "Emails are switched off on this server";
//      size guard → 413 "Attachments too large (x MB of 10 MB)";
//      hotel not reconciled → 409 with a clear message;
//      a desk send goes with the company's automatic switch OFF.
// Real: Manual Bookings router, requirePermission + canAccessBooking, send,
// documents, recipients, template, outbox, models (in-memory Mongo).
// Stubbed: auth (x-test-user header), mail transport, S3, PDF renderers.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";

const { mails, s3, s3Sizes } = vi.hoisted(() => ({
  mails: [] as any[],
  s3: new Map<string, Buffer>(),
  s3Sizes: new Map<string, number>(),
}));

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    const ws = String(req.headers["x-test-ws"] || "");
    if (ws) {
      req.workspaceObjectId = new mongoose.Types.ObjectId(ws);
      req.workspaceId = ws;
      req.workspace = { _id: req.workspaceObjectId, customerId: req.headers["x-test-customer"] || undefined };
    }
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../utils/mailer.js", async (orig) => ({
  ...(await orig<any>()),
  sendMail: async (m: any) => {
    if (["1", "true"].includes(String(process.env.DISABLE_EMAILS || ""))) return { skipped: true };
    mails.push(m);
    return { messageId: "test" };
  },
}));
vi.mock("../utils/s3Upload.js", async (orig) => ({
  ...(await orig<any>()),
  getObjectBuffer: async (key: string) => s3.get(key) || Buffer.from("%PDF-uploaded"),
  headObjectSize: async (key: string) => s3Sizes.get(key) ?? s3.get(key)?.length ?? 0,
  putObjectAtKey: async (o: { key: string; buffer: Buffer }) => {
    s3.set(o.key, o.buffer);
  },
}));
vi.mock("../services/voucherLambdaRenderer.js", () => ({
  invokeRendererLambda: async () => Buffer.from("%PDF-lambda"),
}));
vi.mock("../services/voucherPdfRenderer.js", () => ({
  renderHtmlToPdf: async () => Buffer.from("%PDF-local"),
}));

const { default: mbRouter } = await import("./manualBookings.js");
const { sbtResendHandler, sbtResendPreviewHandler } = await import("../services/bookingEmails/sbtResend.js");
const { default: ManualBooking } = await import("../models/ManualBooking.js");
const { default: SBTBooking } = await import("../models/SBTBooking.js");
const { default: SBTHotelBooking } = await import("../models/SBTHotelBooking.js");
const { default: BookingEmailLog } = await import("../models/BookingEmailLog.js");
const { UserPermission } = await import("../models/UserPermission.js");
const { setBookingEmailSettingsReader, setGlobalBookingEmailBccReader } = await import("../services/bookingEmails/settings.js");
const { requireAuth } = await import("../middleware/auth.js");

const app = express();
app.use(express.json());
app.use("/api/admin/manual-bookings", mbRouter);
// The SBT resend handlers as routes/sbt.{flights,hotels}.ts mount them
// (requireSBT / the feature gate are covered by those routers' own tests).
app.post("/api/sbt/flights/bookings/:id/ticket-email", requireAuth as any, sbtResendHandler("SBT_FLIGHT"));
app.get("/api/sbt/flights/bookings/:id/ticket-email", requireAuth as any, sbtResendPreviewHandler("SBT_FLIGHT"));
app.post("/api/sbt/hotels/bookings/:id/ticket-email", requireAuth as any, sbtResendHandler("SBT_HOTEL"));

const HOUSE_WS = "69679a7628330a58d29f2254";
const oid = () => new mongoose.Types.ObjectId();
const ACME_CUST = oid();
const ACME_WS = oid();
const GLOBEX_CUST = oid();
const GLOBEX_WS = oid();

type Who = { user: Record<string, unknown>; ws: string; customer?: string };
const person = (roles: string[], ws: string, email: string, extra: Record<string, unknown> = {}): Who => {
  const id = String(oid());
  return { user: { _id: id, id, sub: id, roles, email, name: email.split("@")[0], ...extra }, ws };
};
const as = (who: Who, r: request.Test) => {
  r.set("x-test-user", JSON.stringify(who.user)).set("x-test-ws", who.ws);
  if (who.customer) r.set("x-test-customer", who.customer);
  return r;
};
const grant = (who: Who, access: string, scope = "ALL") =>
  UserPermission.collection.insertOne({
    userId: String(who.user._id),
    email: who.user.email,
    status: "active",
    modules: { manualBookings: { access, scope } },
  } as any);

const DESK = person(["ADMIN"], HOUSE_WS, "priya.desk@plumtrips.com", { name: "Priya Desk" });
const SUPER = person(["SUPERADMIN"], HOUSE_WS, "boss@plumtrips.com", { name: "Boss" });

let mongod: MongoMemoryServer;
const settings = new Map<string, any>();

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("booking-ticket-emails-test"));
  await BookingEmailLog.syncIndexes();
  setBookingEmailSettingsReader(async (c) => settings.get(c) ?? null);
  setGlobalBookingEmailBccReader(async () => ["archive@plumtrips.com"]);
}, 120_000);
afterAll(async () => {
  setBookingEmailSettingsReader(null);
  setGlobalBookingEmailBccReader(null);
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  mails.length = 0;
  s3.clear();
  s3Sizes.clear();
  settings.clear();
  delete process.env.DISABLE_EMAILS;
  delete process.env.BOOKING_EMAIL_MAX_BYTES;
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  const db = mongoose.connection.db!;
  await db.collection("customerworkspaces").insertMany([
    { _id: ACME_WS, customerId: String(ACME_CUST), name: "Acme", status: "ACTIVE" },
    { _id: GLOBEX_WS, customerId: String(GLOBEX_CUST), name: "Globex", status: "ACTIVE" },
  ] as any[]);
  settings.set(String(ACME_CUST), { enabled: false, ccEmails: ["travel@acme.test"] });
  await grant(DESK, "WRITE");
});

const T1 = String(oid());
const T2 = String(oid());
const INTERNAL = String(oid());

async function mb(over: Record<string, any> = {}) {
  const _id = oid();
  await ManualBooking.collection.insertOne({
    _id,
    bookingRef: `MB-${String(_id).slice(-4)}`,
    type: "FLIGHT",
    status: "CONFIRMED",
    workspaceId: ACME_CUST,
    createdBy: String(DESK.user._id),
    source: "ADMIN",
    passengers: [{ name: "Aarav Kulkarni", email: "aarav@acme.test" }, { name: "Isha Rao", email: "isha@acme.test" }],
    itinerary: { origin: "DEL", destination: "BOM", travelDate: new Date("2027-01-20T07:00:00Z") },
    attachments: [
      { _id: new mongoose.Types.ObjectId(T1), type: "ticket", originalFilename: "ticket.pdf", s3Key: "bookings/attachments/x/ticket.pdf", size: 1000, mimeType: "application/pdf" },
      { _id: new mongoose.Types.ObjectId(T2), type: "voucher", originalFilename: "voucher.pdf", s3Key: "bookings/attachments/x/voucher.pdf", size: 2000, mimeType: "application/pdf" },
      { _id: new mongoose.Types.ObjectId(INTERNAL), type: "supplier_invoice", originalFilename: "supplier.pdf", s3Key: "bookings/attachments/x/supplier.pdf", size: 500, mimeType: "application/pdf" },
    ],
    createdAt: new Date(),
    ...over,
  } as any);
  return String(_id);
}

const BOOKER = person(["EMPLOYEE"], String(ACME_WS), "aarav@acme.test");
function sbtLeg(over: Record<string, any> = {}) {
  return {
    _id: oid(),
    workspaceId: ACME_WS,
    customerId: String(ACME_CUST),
    userId: new mongoose.Types.ObjectId(String(BOOKER.user._id)),
    pnr: "ZXQ1AB", bookingId: "90000001", status: "CONFIRMED",
    origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
    departureTime: "2027-01-20T07:00:00", arrivalTime: "2027-01-20T09:10:00",
    airlineCode: "QP", airlineName: "Akasa Air", flightNumber: "1101", cabin: 2,
    passengers: [{ title: "Mr", firstName: "Aarav", lastName: "Kulkarni", paxType: "adult", isLead: true, email: "aarav@acme.test" }],
    contactEmail: "aarav@acme.test",
    totalFare: 6400, currency: "INR", isLCC: true,
    bookedAt: new Date(), createdAt: new Date(),
    ...over,
  };
}

const mbPreview = (who: Who, id: string, q = "") => as(who, request(app).get(`/api/admin/manual-bookings/${id}/ticket-email/preview${q}`));
const mbSend = (who: Who, id: string, body: Record<string, unknown>) => as(who, request(app).post(`/api/admin/manual-bookings/${id}/ticket-email`)).send(body);
const mbLog = (who: Who, id: string) => as(who, request(app).get(`/api/admin/manual-bookings/${id}/ticket-emails`));
const list = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean);
const filenames = (m: any) => (m.attachments || []).map((a: any) => a.filename);

/* ── P: permissions ────────────────────────────────────────────────────── */

describe("P — who may send", () => {
  it("Manual Bookings READ-only is refused (preview, send, log)", async () => {
    const id = await mb();
    const reader = person(["EMPLOYEE"], HOUSE_WS, "reader@plumtrips.com");
    await grant(reader, "READ");
    expect((await mbPreview(reader, id)).status).toBe(403);
    expect((await mbSend(reader, id, { to: ["a@acme.test"], attachmentIds: [T1] })).status).toBe(403);
    expect((await mbLog(reader, id)).status).toBe(403);
    expect(mails).toHaveLength(0);
  });

  it("a non-assignee (scope OWN, someone else's booking) is refused", async () => {
    const id = await mb({ createdBy: String(oid()), assignPerson: oid() });
    const other = person(["EMPLOYEE"], HOUSE_WS, "other@plumtrips.com");
    await grant(other, "WRITE", "OWN");
    const r = await mbSend(other, id, { to: ["a@acme.test"], attachmentIds: [T1] });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ success: false, message: "Not found" });
    // …the assignee may.
    const assignee = person(["EMPLOYEE"], HOUSE_WS, "assignee@plumtrips.com");
    await grant(assignee, "WRITE", "OWN");
    const mine = await mb({ createdBy: String(oid()), assignPerson: new mongoose.Types.ObjectId(String(assignee.user._id)) });
    expect((await mbPreview(assignee, mine)).status).toBe(200);
  });

  it("a customer (no Manual Bookings permission) can't call the routes", async () => {
    const id = await mb();
    const leader = person(["WORKSPACE_LEADER"], String(ACME_WS), "leader@acme.test");
    expect((await mbPreview(leader, id)).status).toBe(403);
    expect((await mbSend(leader, id, { to: ["a@acme.test"], attachmentIds: [T1] })).status).toBe(403);
  });

  it("an enquiry is refused", async () => {
    for (const channel of ["ADMIN_ENQUIRY", "TRAVEL_INTAKE_FORM"]) {
      const id = await mb({ metadata: { channel } });
      const r = await mbPreview(DESK, id);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe("ENQUIRY");
    }
  });
});

/* ── V: preview ────────────────────────────────────────────────────────── */

describe("V — preview", () => {
  it("follows the TO / CC the desk typed (P1d follow-up: the modal refreshes the preview as chips change)", async () => {
    const id = await mb();
    const r = await mbPreview(DESK, id, "?to=pa%40acme.test,isha%40acme.test&cc=");
    expect(r.status).toBe(200);
    expect(r.body.to).toEqual(["pa@acme.test", "isha@acme.test"]);
    expect(r.body.cc).toEqual([]);
    const bad = await mbPreview(DESK, id, "?to=not-an-address");
    expect(bad.status).toBe(400);
  });

  it("pre-fills TO = travellers, CC = company CC, BCC as a count; customer files only", async () => {
    const id = await mb();
    const r = await mbPreview(DESK, id);
    expect(r.status).toBe(200);
    expect(r.body.to).toEqual(["aarav@acme.test", "isha@acme.test"]);
    expect(r.body.cc).toEqual(["travel@acme.test"]);
    expect(r.body.bccCount).toBe(1);
    expect(JSON.stringify(r.body)).not.toContain("archive@plumtrips.com");
    expect(r.body.attachments.map((a: any) => a.id)).toEqual([T1, T2]);
    expect(r.body.attachments[0]).toEqual({ id: T1, name: "ticket.pdf", type: "ticket", size: 1000 });
    expect(r.body.canGenerate).toBe(false);
    expect(r.body.subject).toBeTruthy();
    expect(r.body.html).toContain("<html");
    expect(r.body.maxBytes).toBe(10 * 1024 * 1024);
    // Automatic sends are off for Acme: the desk is told, and may still send.
    expect(r.body.warnings.join(" ")).toMatch(/Automatic ticket & voucher emails are off/);
  });

  it("an SBT-mirrored booking can generate", async () => {
    const leg = sbtLeg();
    await SBTBooking.collection.insertOne(leg as any);
    const id = await mb({ source: "SBT_AUTO", sbtLink: { model: "SBTBooking", bookingId: leg._id } });
    const r = await mbPreview(DESK, id, "?generate=1");
    expect(r.body.canGenerate).toBe(true);
    expect(r.body.generateKind).toBe("SBT_FLIGHT");
    expect(r.body.html).toContain("E-ticket-ZXQ1AB.pdf");
  });

  it("a request-linked booking shows when the request emailed its documents", async () => {
    const reqId = oid();
    const db = mongoose.connection.db!;
    await db.collection("approvalrequests").insertOne({ _id: reqId, meta: { documentsEmailed: [T1] } } as any);
    await db.collection("requestemaillogs").insertOne({ requestId: reqId, event: "booking_done", status: "SENT", sentAt: new Date("2026-12-20T08:30:00Z") } as any);
    const id = await mb({ source: "ADMIN_QUEUE", sourceBookingId: String(reqId) });
    const r = await mbPreview(DESK, id);
    expect(r.body.requestNote).toMatchObject({ attachmentIds: [T1], emailedAtText: "20 Dec 2026, 14:00 IST" });
  });
});

/* ── S: send ───────────────────────────────────────────────────────────── */

describe("S — send", () => {
  it("sends the chosen files to TO / CC with the global BCC; the log row carries the actor", async () => {
    const id = await mb();
    const r = await mbSend(DESK, id, { to: ["aarav@acme.test"], cc: ["travel@acme.test"], attachmentIds: [T1, T2] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, status: "SENT" });
    expect(mails).toHaveLength(1);
    expect(list(mails[0].to)).toEqual(["aarav@acme.test"]);
    expect(list(mails[0].cc)).toEqual(["travel@acme.test"]);
    expect(list(mails[0].bcc)).toEqual(["archive@plumtrips.com"]);
    expect(filenames(mails[0])).toEqual(["ticket.pdf", "voucher.pdf"]);
    const log: any = await BookingEmailLog.findById(r.body.logId).lean();
    expect(log).toMatchObject({ trigger: "MANUAL", bookingKind: "MANUAL", status: "SENT", bccCount: 1 });
    expect(log.sentBy.name).toBe("Priya Desk");
    expect(String(log.sentBy.userId)).toBe(String(DESK.user._id));

    const l = await mbLog(DESK, id);
    expect(l.status).toBe(200);
    expect(l.body.logs).toHaveLength(1);
    expect(l.body.logs[0]).toMatchObject({ status: "SENT", to: ["aarav@acme.test"], cc: ["travel@acme.test"], bccCount: 1, sentBy: "Priya Desk" });
    expect(l.body.logs[0].attachments.map((a: any) => a.name)).toEqual(["ticket.pdf", "voucher.pdf"]);
  });

  it("an internal file is refused (400), nothing logged", async () => {
    const id = await mb();
    const r = await mbSend(DESK, id, { to: ["aarav@acme.test"], attachmentIds: [T1, INTERNAL] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("INVALID_ATTACHMENT");
    expect(await BookingEmailLog.countDocuments({})).toBe(0);
    expect(mails).toHaveLength(0);
  });

  it("generate is refused for a booking that doesn't mirror an SBT booking", async () => {
    const id = await mb();
    const r = await mbSend(DESK, id, { to: ["aarav@acme.test"], attachmentIds: [], generate: true });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("NOT_SBT_LINKED");
    expect(mails).toHaveLength(0);
  });

  it("generate on an SBT-mirrored booking attaches the rendered e-ticket (alone or with uploads)", async () => {
    const leg = sbtLeg();
    await SBTBooking.collection.insertOne(leg as any);
    const id = await mb({ source: "SBT_AUTO", sbtLink: { model: "SBTBooking", bookingId: leg._id } });
    const r = await mbSend(DESK, id, { to: ["aarav@acme.test"], attachmentIds: [T1], generate: true });
    expect(r.body.status).toBe("SENT");
    expect(filenames(mails[0])).toEqual(["ticket.pdf", "E-ticket-ZXQ1AB.pdf"]);
    expect([...s3.keys()].some((k) => k.startsWith(`booking-emails/MANUAL/${id}/`))).toBe(true);
  });

  it("no file and no generate → 400 NO_ATTACHMENTS", async () => {
    const id = await mb();
    const r = await mbSend(DESK, id, { to: ["aarav@acme.test"], attachmentIds: [] });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("NO_ATTACHMENTS");
  });

  it("recipients are validated: a typo or more than 20 is refused", async () => {
    const id = await mb();
    const typo = await mbSend(DESK, id, { to: ["aarav@acme"], attachmentIds: [T1] });
    expect(typo.status).toBe(400);
    expect(typo.body.error).toBe('To: "aarav@acme" is not a valid email address');
    const many = Array.from({ length: 21 }, (_, i) => `p${i}@acme.test`);
    const big = await mbSend(DESK, id, { to: many.slice(0, 15), cc: many.slice(15), attachmentIds: [T1] });
    expect(big.status).toBe(400);
    expect(big.body.error).toMatch(/At most 20 recipients/);
    expect(mails).toHaveLength(0);
  });
});

/* ── L: limits ─────────────────────────────────────────────────────────── */

describe("L — rate limits", () => {
  it("the same email again within 60 s → 429 TOO_SOON; different recipients go", async () => {
    const id = await mb();
    const body = { to: ["aarav@acme.test"], cc: [], attachmentIds: [T1] };
    expect((await mbSend(DESK, id, body)).status).toBe(200);
    const again = await mbSend(DESK, id, { ...body, to: ["AARAV@acme.test"] });
    expect(again.status).toBe(429);
    expect(again.body.code).toBe("TOO_SOON");
    expect(again.body.error).toMatch(/Wait \d+ seconds?/);
    expect((await mbSend(DESK, id, { ...body, to: ["isha@acme.test"] })).status).toBe(200);
    expect(mails).toHaveLength(2);
  });

  it("at most 5 sends per booking per hour → the 6th is 429 RATE_LIMITED", async () => {
    const id = await mb();
    for (let i = 0; i < 5; i++) {
      const r = await mbSend(DESK, id, { to: [`p${i}@acme.test`], attachmentIds: [T1] });
      expect(r.status, `send ${i + 1}`).toBe(200);
    }
    const sixth = await mbSend(DESK, id, { to: ["p9@acme.test"], attachmentIds: [T1] });
    expect(sixth.status).toBe(429);
    expect(sixth.body.code).toBe("RATE_LIMITED");
    expect(sixth.body.error).toMatch(/emailed 5 times in the last hour/);
    expect(mails).toHaveLength(5);
  });
});

/* ── T: TEST booking ───────────────────────────────────────────────────── */

describe("T — TEST booking", () => {
  it("TO forced to the sender, no CC / BCC, [TEST] subject", async () => {
    const leg = sbtLeg({ isTest: true, testSimulated: true, pnr: "TEST-ABC" });
    await SBTBooking.collection.insertOne(leg as any);
    const id = await mb({ source: "SBT_AUTO", sbtLink: { model: "SBTBooking", bookingId: leg._id } });
    const p = await mbPreview(DESK, id);
    expect(p.body).toMatchObject({ to: ["priya.desk@plumtrips.com"], cc: [], bccCount: 0, isTest: true });
    expect(p.body.subject).toMatch(/^\[TEST\] /);
    const r = await mbSend(DESK, id, { to: ["aarav@acme.test"], cc: ["travel@acme.test"], attachmentIds: [T1] });
    expect(r.body.status).toBe("SENT");
    expect(list(mails[0].to)).toEqual(["priya.desk@plumtrips.com"]);
    expect(list(mails[0].cc)).toEqual([]);
    expect(list(mails[0].bcc)).toEqual([]);
    expect(mails[0].subject).toMatch(/^\[TEST\] /);
  });
});

/* ── D: switched off, size, hotel, company switch ──────────────────────── */

describe("D — outcomes the desk must see", () => {
  it("DISABLE_EMAILS → SKIPPED with 'Emails are switched off on this server' (preview warns too)", async () => {
    process.env.DISABLE_EMAILS = "true";
    const id = await mb();
    const p = await mbPreview(DESK, id);
    expect(p.body.emailsOff).toBe(true);
    expect(p.body.warnings[0]).toBe("Emails are switched off on this server");
    const r = await mbSend(DESK, id, { to: ["aarav@acme.test"], attachmentIds: [T1] });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: false, status: "SKIPPED", code: "MAILER_SKIPPED", message: "Emails are switched off on this server" });
    const log: any = await BookingEmailLog.findById(r.body.logId).lean();
    expect(log).toMatchObject({ status: "SKIPPED", skipReason: "MAILER_SKIPPED" });
  });

  it("size guard → 413 'Attachments too large (x MB of 10 MB)'", async () => {
    const id = await mb({
      attachments: [{ _id: new mongoose.Types.ObjectId(T1), type: "ticket", originalFilename: "huge.pdf", s3Key: "k/huge.pdf", size: 12.3 * 1048576, mimeType: "application/pdf" }],
    });
    const r = await mbSend(DESK, id, { to: ["aarav@acme.test"], attachmentIds: [T1] });
    expect(r.status).toBe(413);
    expect(r.body.code).toBe("ATTACHMENTS_TOO_LARGE");
    expect(r.body.message).toBe("Attachments too large (12.3 MB of 10 MB)");
    expect(mails).toHaveLength(0);
  });

  it("a manual send goes with the company's automatic switch OFF (CC still pre-filled from it)", async () => {
    settings.set(String(ACME_CUST), { enabled: false, ccEmails: ["travel@acme.test"] });
    const id = await mb();
    const p = await mbPreview(DESK, id);
    expect(p.body.cc).toEqual(["travel@acme.test"]);
    const r = await mbSend(DESK, id, { to: p.body.to, cc: p.body.cc, attachmentIds: [T1] });
    expect(r.body.status).toBe("SENT");
    expect(mails).toHaveLength(1);
  });
});

/* ── SBT resend ────────────────────────────────────────────────────────── */

describe("SBT resend — scope", () => {
  const send = (who: Who, kind: "flights" | "hotels", id: string) => as(who, request(app).post(`/api/sbt/${kind}/bookings/${id}/ticket-email`)).send({ to: ["evil@x.test"] });

  it("the booker may: settings recipients, never a free-text TO", async () => {
    const leg = sbtLeg();
    await SBTBooking.collection.insertOne(leg as any);
    const r = await send(BOOKER, "flights", String(leg._id));
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("SENT");
    expect(list(mails[0].to)).toEqual(["aarav@acme.test"]);
    expect(list(mails[0].cc)).toEqual(["travel@acme.test"]);
    expect(JSON.stringify(mails[0])).not.toContain("evil@x.test");
    const log: any = await BookingEmailLog.findById(r.body.logId).lean();
    expect(log).toMatchObject({ trigger: "RESEND", bookingKind: "SBT_FLIGHT" });
    // The confirm: who will receive it; no BCC for a customer.
    const p = await as(BOOKER, request(app).get(`/api/sbt/flights/bookings/${leg._id}/ticket-email`));
    expect(p.body.to).toEqual(["aarav@acme.test"]);
    expect(p.body).not.toHaveProperty("bccCount");
    expect(p.body.last).toMatchObject({ status: "SENT" });
  });

  it("the company's Workspace Leader may; another company's leader may not (404)", async () => {
    const leg = sbtLeg();
    await SBTBooking.collection.insertOne(leg as any);
    const own: Who = { ...person(["WORKSPACE_LEADER"], String(ACME_WS), "leader@acme.test"), customer: String(ACME_CUST) };
    expect((await send(own, "flights", String(leg._id))).status).toBe(200);
    const other: Who = { ...person(["WORKSPACE_LEADER"], String(GLOBEX_WS), "leader@globex.test"), customer: String(GLOBEX_CUST) };
    expect((await send(other, "flights", String(leg._id))).status).toBe(404);
  });

  it("another traveller in the same company may not; a HOUSE employee may not; HOUSE desk staff may", async () => {
    const leg = sbtLeg();
    await SBTBooking.collection.insertOne(leg as any);
    const colleague = person(["EMPLOYEE"], String(ACME_WS), "colleague@acme.test");
    expect((await send(colleague, "flights", String(leg._id))).status).toBe(404);
    const houseEmployee = person(["EMPLOYEE"], HOUSE_WS, "emp@plumtrips.com");
    expect((await send(houseEmployee, "flights", String(leg._id))).status).toBe(404);
    expect((await send(DESK, "flights", String(leg._id))).status).toBe(200);
    expect((await send(SUPER, "flights", String(leg._id))).status).not.toBe(404);
  });

  it("hotel not reconciled → 409 with a clear message, nothing logged", async () => {
    const h = {
      _id: oid(), workspaceId: ACME_WS, userId: new mongoose.Types.ObjectId(String(BOOKER.user._id)),
      status: "CONFIRMED", voucherStatus: "PENDING", statusCheckDone: false,
      hotelName: "Fictional Grand", cityName: "Mumbai", checkIn: "2027-02-10T00:00:00", checkOut: "2027-02-12T00:00:00",
      guests: [{ FirstName: "Aarav", LastName: "Kulkarni", LeadPassenger: true, Email: "aarav@acme.test" }],
      createdAt: new Date(),
    };
    await SBTHotelBooking.collection.insertOne(h as any);
    const r = await send(BOOKER, "hotels", String(h._id));
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("NOT_RECONCILED");
    expect(r.body.message).toBe("The booking is still being confirmed with the hotel. Try again in a few minutes.");
    expect(await BookingEmailLog.countDocuments({})).toBe(0);
  });
});
