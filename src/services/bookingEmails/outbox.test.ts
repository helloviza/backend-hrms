// apps/backend/src/services/bookingEmails/outbox.test.ts
//
// Booking emails P1a — the outbox plumbing (docs/audits/booking-emails-plan.md
// §7.8, §10):
//   O1  bcc goes end to end: stored on the row and handed to the mailer;
//   O2  the BookingEmailLog row moves with the outbox: SENT, PENDING (retry
//       queued), FAILED, and SKIPPED when the mailer skipped (DISABLE_EMAILS /
//       no SMTP) — the outbox row itself stays SENT, as before;
//   O3  "[EmailOutbox] permanently failed" logs carry recipient domains only;
//   O4  attachments over BOOKING_EMAIL_MAX_BYTES are refused before any row
//       is written (S3 HeadObject size when no size is given);
//   O5  an approval email (no subjectKind) is unchanged: no size guard, no
//       booking log;
//   O6  the log row can't be deleted; the AUTO claim is unique per group.
//
// Real: outbox, EmailOutbox / BookingEmailLog models, log hook.
// Stubbed: the mail transport, S3.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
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

const { mails, mode, s3Sizes } = vi.hoisted(() => ({
  mails: [] as any[],
  mode: { next: "ok" as "ok" | "fail" | "skip" },
  s3Sizes: new Map<string, number>(),
}));

vi.mock("../../utils/mailer.js", async (orig) => ({
  ...(await orig<any>()),
  sendMail: async (m: any) => {
    if (mode.next === "fail") return { ok: false, error: "SMTP down for alice@acme.com (test)" };
    if (mode.next === "skip") return { ok: true, skipped: true };
    mails.push(m);
    return { messageId: "test" };
  },
}));
vi.mock("../../utils/s3Upload.js", () => ({
  getObjectBuffer: async () => Buffer.from("%PDF-test"),
  headObjectSize: async (key: string) => s3Sizes.get(key) ?? 0,
  putObjectAtKey: async () => undefined,
}));

import EmailOutbox from "../../models/EmailOutbox.js";
import BookingEmailLog from "../../models/BookingEmailLog.js";
import logger from "../../utils/logger.js";
import { enqueueEmail, OutboxRefusedError, attachmentBytes, bookingEmailMaxBytes, recipientDomainsOf } from "../emailOutbox.js";

let mongod: MongoMemoryServer;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await BookingEmailLog.syncIndexes();
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  mails.length = 0;
  mode.next = "ok";
  s3Sizes.clear();
  delete process.env.BOOKING_EMAIL_MAX_BYTES;
  await EmailOutbox.collection.deleteMany({});
  await BookingEmailLog.collection.deleteMany({});
  vi.restoreAllMocks();
});

const bookingId = new mongoose.Types.ObjectId();

async function newLog(extra: Record<string, unknown> = {}) {
  return BookingEmailLog.create({
    bookingKind: "SBT_FLIGHT",
    bookingId,
    groupKey: `SBT_FLIGHT:${bookingId}`,
    trigger: "MANUAL",
    customerId: "cust-1",
    to: ["alice@acme.com"],
    cc: ["boss@acme.com"],
    bccCount: 1,
    status: "PENDING",
    ...extra,
  });
}

const msg = (logId: unknown, extra: Record<string, unknown> = {}) => ({
  event: "booking_ticket_sent",
  kind: "CONFIRMATIONS" as const,
  to: ["alice@acme.com"],
  cc: ["boss@acme.com"],
  bcc: ["archive@plumtrips.com"],
  subject: "Your e-ticket — DEL → BOM — PNR ABC123",
  html: "<p>hi</p>",
  attachments: [{ filename: "E-ticket-ABC123.pdf", s3Key: "booking-emails/SBT_FLIGHT/x/y.pdf", size: 1234 }],
  subjectKind: "SBT_FLIGHT" as const,
  subjectId: bookingId,
  bookingEmailLogId: logId,
  ...extra,
});

describe("O1 — bcc end to end", () => {
  it("stores bcc on the row and hands it to the mailer", async () => {
    const log = await newLog();
    const r = await enqueueEmail(msg(log._id));
    expect(r.status).toBe("SENT");
    expect(mails).toHaveLength(1);
    expect(mails[0].bcc).toEqual(["archive@plumtrips.com"]);
    const row: any = await EmailOutbox.findById(r.id).lean();
    expect(row.bcc).toEqual(["archive@plumtrips.com"]);
    expect(row.subjectKind).toBe("SBT_FLIGHT");
    expect(String(row.subjectId)).toBe(String(bookingId));
    expect(String(row.bookingEmailLogId)).toBe(String(log._id));
  });
});

describe("O2 — the booking log follows the outbox", () => {
  it("SENT: status, sentAt, attempts and the outbox id", async () => {
    const log = await newLog();
    const r = await enqueueEmail(msg(log._id));
    const l: any = await BookingEmailLog.findById(log._id).lean();
    expect(l.status).toBe("SENT");
    expect(l.sentAt).toBeInstanceOf(Date);
    expect(l.attempts).toBe(1);
    expect(String(l.outboxId)).toBe(r.id);
  });

  it("PENDING: the first try failed and a retry is queued; the error is redacted", async () => {
    const log = await newLog();
    mode.next = "fail";
    const r = await enqueueEmail(msg(log._id));
    expect(r.status).toBe("PENDING");
    const l: any = await BookingEmailLog.findById(log._id).lean();
    expect(l.status).toBe("PENDING");
    expect(l.attempts).toBe(1);
    expect(l.lastError).toContain("***@acme.com");
    expect(l.lastError).not.toContain("alice@acme.com");
  });

  it("FAILED: no tries left", async () => {
    const log = await newLog();
    mode.next = "fail";
    const r = await enqueueEmail(msg(log._id), { maxAttempts: 1 });
    expect(r.status).toBe("FAILED");
    const l: any = await BookingEmailLog.findById(log._id).lean();
    expect(l.status).toBe("FAILED");
    expect(l.failedAt).toBeInstanceOf(Date);
  });

  it("SKIPPED: the mailer skipped (DISABLE_EMAILS / no SMTP) — logged SKIPPED, never SENT", async () => {
    const log = await newLog();
    mode.next = "skip";
    const r = await enqueueEmail(msg(log._id));
    const l: any = await BookingEmailLog.findById(log._id).lean();
    expect(l.status).toBe("SKIPPED");
    expect(l.skipReason).toBe("MAILER_SKIPPED");
    expect(l.sentAt ?? null).toBeNull();
    // The outbox row itself is unchanged behaviour (approval emails rely on it).
    const row: any = await EmailOutbox.findById(r.id).lean();
    expect(row.status).toBe("SENT");
  });

  it("the log never stores a body", async () => {
    const log = await newLog();
    await enqueueEmail(msg(log._id));
    const l: any = await BookingEmailLog.findById(log._id).lean();
    expect(l).not.toHaveProperty("html");
    expect(l).not.toHaveProperty("text");
    expect(JSON.stringify(l)).not.toContain("<p>hi</p>");
  });
});

describe("O3 — permanent-failure logs carry domains only", () => {
  it("first-try failure with maxAttempts 1", async () => {
    const spy = vi.spyOn(logger, "error");
    const log = await newLog();
    mode.next = "fail";
    await enqueueEmail(msg(log._id), { maxAttempts: 1 });
    const call = spy.mock.calls.find((c) => String(c[0]).includes("[EmailOutbox] permanently failed"));
    expect(call).toBeTruthy();
    const meta = call![1] as any;
    expect(meta.domains.sort()).toEqual(["acme.com", "plumtrips.com"]);
    expect(meta.recipients).toBe(3);
    expect(meta).not.toHaveProperty("to");
    expect(JSON.stringify(meta)).not.toMatch(/alice@|boss@|archive@/);
  });

  it("retry-path failure (processOutbox)", async () => {
    const { processOutbox } = await import("../emailOutbox.js");
    const spy = vi.spyOn(logger, "error");
    const log = await newLog();
    mode.next = "fail";
    const r = await enqueueEmail(msg(log._id), { maxAttempts: 2 });
    expect(r.status).toBe("PENDING");
    await processOutbox(new Date(Date.now() + 60 * 60_000));
    const call = spy.mock.calls.find((c) => String(c[0]).includes("[EmailOutbox] permanently failed"));
    expect(call).toBeTruthy();
    expect(JSON.stringify(call![1])).not.toMatch(/alice@|boss@|archive@/);
    expect((call![1] as any).domains).toContain("acme.com");
    const l: any = await BookingEmailLog.findById(log._id).lean();
    expect(l.status).toBe("FAILED");
    expect(l.attempts).toBe(2);
  });

  it("recipientDomainsOf dedupes and counts", () => {
    expect(recipientDomainsOf(["a@x.com", "B@X.com"], "c@y.in", [])).toEqual({ domains: ["x.com", "y.in"], recipients: 3 });
  });
});

describe("O4 — the size guard runs before any row", () => {
  it("refuses ATTACHMENTS_TOO_LARGE over the default 10 MB; no outbox row, no mail", async () => {
    expect(bookingEmailMaxBytes()).toBe(10 * 1024 * 1024);
    const log = await newLog();
    const big = { filename: "big.pdf", s3Key: "k/big.pdf", size: 10 * 1024 * 1024 + 1 };
    await expect(enqueueEmail(msg(log._id, { attachments: [big] }))).rejects.toBeInstanceOf(OutboxRefusedError);
    await expect(enqueueEmail(msg(log._id, { attachments: [big] }))).rejects.toMatchObject({ code: "ATTACHMENTS_TOO_LARGE", status: 413 });
    expect(await EmailOutbox.countDocuments({})).toBe(0);
    expect(mails).toHaveLength(0);
  });

  it("sums the files and reads S3 HeadObject when no size is known; honours BOOKING_EMAIL_MAX_BYTES", async () => {
    process.env.BOOKING_EMAIL_MAX_BYTES = "1000";
    s3Sizes.set("k/a.pdf", 600);
    s3Sizes.set("k/b.pdf", 500);
    const files = [{ filename: "a.pdf", s3Key: "k/a.pdf" }, { filename: "b.pdf", s3Key: "k/b.pdf" }];
    expect(await attachmentBytes(files)).toBe(1100);
    const log = await newLog();
    await expect(enqueueEmail(msg(log._id, { attachments: files }))).rejects.toMatchObject({ code: "ATTACHMENTS_TOO_LARGE" });
    expect(await EmailOutbox.countDocuments({})).toBe(0);
    s3Sizes.set("k/b.pdf", 400);
    const r = await enqueueEmail(msg(log._id, { attachments: files }));
    expect(r.status).toBe("SENT");
  });
});

describe("O5 — approval emails are unchanged", () => {
  it("no subjectKind: no size guard, no booking-log write, bcc absent stays absent", async () => {
    process.env.BOOKING_EMAIL_MAX_BYTES = "10";
    const r = await enqueueEmail({
      event: "booking_done",
      kind: "CONFIRMATIONS",
      to: ["alice@acme.com"],
      subject: "Booking done",
      html: "<p>x</p>",
      attachments: [{ filename: "t.pdf", s3Key: "k/t.pdf", size: 5000 } as any],
    });
    expect(r.status).toBe("SENT");
    expect(await BookingEmailLog.countDocuments({})).toBe(0);
    expect(mails[0].bcc ?? []).toEqual([]);
  });
});

describe("O6 — the log is permanent and the AUTO claim is unique", () => {
  it("deletes throw", async () => {
    const log = await newLog();
    await expect(BookingEmailLog.deleteOne({ _id: log._id })).rejects.toThrow(/permanent/);
    await expect(BookingEmailLog.deleteMany({})).rejects.toThrow(/permanent/);
    await expect(BookingEmailLog.findOneAndDelete({ _id: log._id })).rejects.toThrow(/permanent/);
    expect(await BookingEmailLog.countDocuments({})).toBe(1);
  });

  it("one AUTO_CONFIRMED row per group; MANUAL / RESEND rows are unlimited", async () => {
    await newLog({ trigger: "AUTO_CONFIRMED", groupKey: "g1" });
    await expect(newLog({ trigger: "AUTO_CONFIRMED", groupKey: "g1" })).rejects.toThrow(/E11000/);
    await newLog({ trigger: "MANUAL", groupKey: "g1" });
    await newLog({ trigger: "MANUAL", groupKey: "g1" });
    await newLog({ trigger: "RESEND", groupKey: "g1" });
    expect(await BookingEmailLog.countDocuments({ groupKey: "g1" })).toBe(4);
  });
});
