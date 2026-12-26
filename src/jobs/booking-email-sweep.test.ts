// apps/backend/src/jobs/booking-email-sweep.test.ts
//
// Booking emails P1d — automatic sends (docs/audits/booking-emails-plan.md §7.3, §7.5):
//   K   BOOKING_EMAILS_KILL=1 / global switch off → the sweeper does nothing;
//   C   since cutoff, TEST rows, reissue rows ignored;
//   G   company off / product off / demo → SKIPPED with the reason, claimed (never retried);
//   P   two sweeps in parallel → exactly one email; a second tick → none;
//   M   one checkout = one email with every leg, one PDF;
//   B   Bonton SUPPLIER_PENDING → TICKETED → emailed once;
//   H   hotel not reconciled → waits, then sent; HELD waits for the voucher (one email
//       for the hold's checkout + its voucher checkout);
//   F   a failed render is FAILED and not re-claimed;
//   HB  HOUSE "Booked for" uses the client's settings;
//   S   the switch: ON sets since, OFF keeps it, OFF→ON resets it;
//   O   the old "booked" emails: oldEmailRetired (one rule) + the hotel one in
//       jobs/deferred-status-check.ts sent when off, not when on;
//   D   demo: desk send → the demo user only; automatic never.
//
// Real: the sweeper, send, documents, recipients, outbox, models.
// Stubbed: mail transport, S3, the PDF renderers, TBO GetBookingDetail.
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

const { mails, s3, renders, renderMode, tboDetail } = vi.hoisted(() => ({
  mails: [] as any[],
  s3: new Map<string, Buffer>(),
  renders: [] as Array<{ html: string }>,
  renderMode: { fail: false },
  tboDetail: { value: null as any },
}));

vi.mock("../utils/mailer.js", async (orig) => ({
  ...(await orig<any>()),
  sendMail: async (m: any) => {
    mails.push(m);
    return { messageId: "test" };
  },
}));
vi.mock("../utils/s3Upload.js", () => ({
  getObjectBuffer: async (key: string) => s3.get(key) || Buffer.from("%PDF-uploaded"),
  headObjectSize: async (key: string) => s3.get(key)?.length ?? 0,
  putObjectAtKey: async (o: { key: string; buffer: Buffer }) => {
    s3.set(o.key, o.buffer);
  },
}));
vi.mock("../services/voucherLambdaRenderer.js", () => ({
  invokeRendererLambda: async (html: string) => {
    if (renderMode.fail) throw new Error("Lambda down (test)");
    renders.push({ html });
    return Buffer.from("%PDF-lambda");
  },
}));
vi.mock("../services/voucherPdfRenderer.js", () => ({
  renderHtmlToPdf: async (html: string) => {
    if (renderMode.fail) throw new Error("Chrome crashed (test)");
    renders.push({ html });
    return Buffer.from("%PDF-local");
  },
}));
vi.mock("../services/tbo.hotel.service.js", async (orig) => ({
  ...(await orig<any>()),
  getBookingDetail: async () => tboDetail.value,
}));

import SBTBooking from "../models/SBTBooking.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import SBTPayment from "../models/SBTPayment.js";
import SBTRequest from "../models/SBTRequest.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CompanySettings from "../models/CompanySettings.js";
import User from "../models/User.js";
import EmailOutbox from "../models/EmailOutbox.js";
import BookingEmailLog from "../models/BookingEmailLog.js";
import { runBookingEmailSweep } from "./booking-email-sweep.js";
import { runDeferredStatusCheck } from "./deferred-status-check.js";
import { sendBookingEmail } from "../services/bookingEmails/send.js";
import { setBookingEmailSettingsReader, setGlobalBookingEmailBccReader, type BookingEmailSettings } from "../services/bookingEmails/settings.js";
import { oldEmailRetired, toggledBookingEmailsAuto, bookingEmailsAutoOf, BOOKING_EMAILS_AUTO_OFF } from "../services/bookingEmails/autoSwitch.js";

let mongod: MongoMemoryServer;
const oid = () => new mongoose.Types.ObjectId();
const settings = new Map<string, Partial<BookingEmailSettings>>();

const WS = oid();
const CUST = oid();
const HOUSE_WS = oid();
const HOUSE_CUST = oid();
const CLIENT = oid();
const BOOKER = oid();
const SINCE = new Date("2026-12-26T08:00:00Z");
const NOW = new Date("2026-12-26T10:00:00Z");
const BY = { userId: "u1", name: "Priya Desk", email: "desk@plumtrips.test" };

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await BookingEmailLog.syncIndexes();
  await SBTPayment.syncIndexes();
  setBookingEmailSettingsReader(async (c) => settings.get(c) ?? null);
  setGlobalBookingEmailBccReader(async () => ["archive@plumtrips.com"]);
}, 120_000);

afterAll(async () => {
  setBookingEmailSettingsReader(null);
  setGlobalBookingEmailBccReader(null);
  await mongoose.disconnect();
  await mongod?.stop();
});

async function setGlobal(enabled: boolean, since: Date | null = SINCE) {
  await CompanySettings.collection.updateOne({}, { $set: { bookingEmailsAuto: { enabled, since, offAt: null, changedBy: BY, changedAt: since } } }, { upsert: true });
}

beforeEach(async () => {
  mails.length = 0;
  renders.length = 0;
  s3.clear();
  renderMode.fail = false;
  tboDetail.value = null;
  settings.clear();
  delete process.env.BOOKING_EMAILS_KILL;
  for (const M of [SBTBooking, SBTHotelBooking, SBTPayment, SBTRequest, CustomerWorkspace, CompanySettings, User, EmailOutbox, BookingEmailLog] as any[]) {
    await M.collection.deleteMany({});
  }
  await CustomerWorkspace.collection.insertMany([
    { _id: WS, customerId: String(CUST), name: "Acme" },
    { _id: HOUSE_WS, customerId: String(HOUSE_CUST), name: "Plumtrips House" },
  ] as any[]);
  await User.collection.insertOne({ _id: BOOKER, email: "booker@acme.test", status: "ACTIVE" } as any);
  settings.set(String(CUST), { enabled: true });
  await setGlobal(true);
});

function leg(over: Record<string, any> = {}): Record<string, any> {
  return {
    _id: oid(),
    workspaceId: WS, userId: BOOKER,
    pnr: "ZXQ1AB", bookingId: "90000001", status: "CONFIRMED",
    origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
    departureTime: "2027-01-20T07:00:00", arrivalTime: "2027-01-20T09:10:00",
    airlineCode: "QP", airlineName: "Akasa Air", flightNumber: "1101", cabin: 2,
    passengers: [{ title: "Mr", firstName: "Aarav", lastName: "Kulkarni", paxType: "adult", isLead: true, email: "aarav@acme.test" }],
    contactEmail: "aarav@acme.test",
    totalFare: 6400, baseFare: 5200, taxes: 1200, currency: "INR", isLCC: true,
    bookedAt: new Date("2026-12-26T09:00:00Z"), createdAt: new Date("2026-12-26T09:00:00Z"),
    ...over,
  };
}

function hotel(over: Record<string, any> = {}): Record<string, any> {
  return {
    _id: oid(),
    workspaceId: WS, userId: BOOKER,
    status: "CONFIRMED", voucherStatus: "GENERATED", isVouchered: true,
    hotelName: "Fictional Grand", hotelAddress: "1 Marine Drive", cityName: "Mumbai",
    checkIn: "2027-02-10T00:00:00", checkOut: "2027-02-12T00:00:00",
    bookingId: "7000001", confirmationNo: "CNF-77", bookingRefNo: "REF-77",
    roomName: "Deluxe King",
    guests: [{ Title: "Ms", FirstName: "Isha", LastName: "Rao", PaxType: 1, LeadPassenger: true, Email: "isha@acme.test" }],
    totalFare: 8750, currency: "INR",
    statusCheckDone: true,
    createdAt: new Date("2026-12-26T09:00:00Z"),
    ...over,
  };
}

async function paymentFor(product: "FLIGHT" | "HOTEL", docs: Array<Record<string, any>>, over: Record<string, any> = {}) {
  const row = {
    _id: oid(),
    product, mode: "OFFICIAL", kind: product === "HOTEL" ? "HOTEL_BOOK" : "FLIGHT_LCC",
    status: "TICKETED", userId: String(BOOKER), workspaceId: String(WS),
    amount: 1000, amountPaise: 100000,
    bookingDocIds: docs.map((d) => String(d._id)),
    completedAt: new Date("2026-12-26T09:00:00Z"),
    ...over,
  };
  await SBTPayment.collection.insertOne(row as any);
  return row;
}

const sentTo = () => mails.map((m) => String(m.to));
const ticketEmails = () => mails.filter((m) => /e-ticket|voucher|booking/i.test(String(m.subject || "")));
const pay = async (id: unknown) => (await SBTPayment.findById(id).lean()) as any;

describe("K — the switches", () => {
  it("BOOKING_EMAILS_KILL=1: nothing picked, nothing sent", async () => {
    const b = leg();
    await SBTBooking.collection.insertOne(b as any);
    const row = await paymentFor("FLIGHT", [b]);
    process.env.BOOKING_EMAILS_KILL = "1";
    const r = await runBookingEmailSweep({ now: NOW });
    expect(r).toMatchObject({ ran: false, why: "KILLED", picked: 0 });
    expect(mails).toHaveLength(0);
    expect((await pay(row._id)).ticketEmail).toBeUndefined();
  });

  it("global switch off: nothing picked", async () => {
    const b = leg();
    await SBTBooking.collection.insertOne(b as any);
    await paymentFor("FLIGHT", [b]);
    await setGlobal(false);
    const r = await runBookingEmailSweep({ now: NOW });
    expect(r).toMatchObject({ ran: false, why: "OFF" });
    expect(mails).toHaveLength(0);
  });
});

describe("C — what is picked", () => {
  it("a booking completed before 'since' is ignored; TEST and reissue rows too", async () => {
    const old = leg(), test = leg({ isTest: true }), reissue = leg();
    await SBTBooking.collection.insertMany([old, test, reissue] as any[]);
    await paymentFor("FLIGHT", [old], { completedAt: new Date(SINCE.getTime() - 3600_000) });
    await paymentFor("FLIGHT", [test], { isTest: true });
    await paymentFor("FLIGHT", [reissue], { reissueOfBookingId: String(oid()) });
    const r = await runBookingEmailSweep({ now: NOW });
    expect(r.picked).toBe(0);
    expect(mails).toHaveLength(0);
    expect(await BookingEmailLog.countDocuments({})).toBe(0);
  });
});

describe("G — gates log SKIPPED, claim, never retry", () => {
  it("company off → SKIPPED SETTINGS_OFF, claimed; the next tick picks nothing", async () => {
    settings.set(String(CUST), { enabled: false });
    const b = leg();
    await SBTBooking.collection.insertOne(b as any);
    const row = await paymentFor("FLIGHT", [b]);
    await runBookingEmailSweep({ now: NOW });
    expect(mails).toHaveLength(0);
    const log: any = await BookingEmailLog.findOne({}).lean();
    expect(log).toMatchObject({ status: "SKIPPED", skipReason: "SETTINGS_OFF", trigger: "AUTO_CONFIRMED", groupKey: String(row._id) });
    const p = await pay(row._id);
    expect(p.ticketEmail.claimedAt).toBeTruthy();
    expect(p.ticketEmail).toMatchObject({ status: "SKIPPED", reason: "SETTINGS_OFF" });
    expect((await runBookingEmailSweep({ now: new Date(NOW.getTime() + 60_000) })).picked).toBe(0);
  });

  it("product off → SKIPPED PRODUCT_OFF", async () => {
    settings.set(String(CUST), { enabled: true, products: { flight: false, hotel: true } });
    const b = leg();
    await SBTBooking.collection.insertOne(b as any);
    const row = await paymentFor("FLIGHT", [b]);
    await runBookingEmailSweep({ now: NOW });
    expect(mails).toHaveLength(0);
    expect((await pay(row._id)).ticketEmail).toMatchObject({ status: "SKIPPED", reason: "PRODUCT_OFF" });
  });
});

describe("P / M — one email per checkout", () => {
  it("two sweeps in parallel send exactly one email", async () => {
    const b = leg();
    await SBTBooking.collection.insertOne(b as any);
    const row = await paymentFor("FLIGHT", [b]);
    const [a, c] = await Promise.all([runBookingEmailSweep({ now: NOW }), runBookingEmailSweep({ now: NOW })]);
    const outcomes = [...a.results, ...c.results].map((x) => x.outcome).sort();
    expect(outcomes.filter((o) => o === "SENT_OR_LOGGED")).toHaveLength(1);
    expect(mails).toHaveLength(1);
    expect(await BookingEmailLog.countDocuments({ groupKey: String(row._id), trigger: "AUTO_CONFIRMED" })).toBe(1);
    await runBookingEmailSweep({ now: new Date(NOW.getTime() + 60_000) });
    expect(mails).toHaveLength(1);
  });

  it("round trip / multi-city: one email, every leg in one PDF (by the checkout's own rows)", async () => {
    const l0 = leg({ legIndex: 0 });
    const l1 = leg({ legIndex: 1, pnr: "ZXQ2CD", bookingId: "90000002", flightNumber: "1102", origin: { code: "BOM", city: "Mumbai" }, destination: { code: "GOI", city: "Goa" } });
    const l2 = leg({ legIndex: 2, pnr: "ZXQ3EF", bookingId: "90000003", flightNumber: "1103", origin: { code: "GOI", city: "Goa" }, destination: { code: "DEL", city: "Delhi" } });
    await SBTBooking.collection.insertMany([l2, l0, l1] as any[]);
    await paymentFor("FLIGHT", [l2, l0, l1], { kind: "FLIGHT_MULTI" });
    await runBookingEmailSweep({ now: NOW });
    expect(mails).toHaveLength(1);
    expect(renders).toHaveLength(1);
    for (const pnr of ["ZXQ1AB", "ZXQ2CD", "ZXQ3EF"]) expect(renders[0].html).toContain(pnr);
    expect(list(mails[0].to)).toContain("aarav@acme.test");
    expect(list(mails[0].bcc)).toContain("archive@plumtrips.com");
  });
});

describe("B — Bonton", () => {
  it("SUPPLIER_PENDING is not emailed; once TICKETED it is, once", async () => {
    const b = leg({ status: "PENDING" });
    await SBTBooking.collection.insertOne(b as any);
    const row = await paymentFor("FLIGHT", [b], { status: "SUPPLIER_PENDING", completedAt: null });
    await runBookingEmailSweep({ now: NOW });
    expect(mails).toHaveLength(0);
    // bontonSync: SUPPLIER_PENDING → TICKETED with completedAt.
    await SBTPayment.updateOne({ _id: row._id }, { $set: { status: "TICKETED", completedAt: NOW } });
    await SBTBooking.updateOne({ _id: b._id }, { $set: { status: "CONFIRMED" } });
    const later = new Date(NOW.getTime() + 60_000);
    await runBookingEmailSweep({ now: later });
    await runBookingEmailSweep({ now: new Date(later.getTime() + 60_000) });
    expect(mails).toHaveLength(1);
  });
});

describe("H — hotels", () => {
  it("not reconciled: waits (nothing claimed or logged), then sent once reconciled", async () => {
    const h = hotel({ statusCheckDone: false, createdAt: new Date(NOW.getTime() - 60_000) });
    await SBTHotelBooking.collection.insertOne(h as any);
    const row = await paymentFor("HOTEL", [h], { completedAt: new Date(NOW.getTime() - 60_000) });
    const r1 = await runBookingEmailSweep({ now: NOW });
    expect(r1.results[0]).toMatchObject({ outcome: "WAIT", code: "NOT_RECONCILED" });
    expect(mails).toHaveLength(0);
    expect(await BookingEmailLog.countDocuments({})).toBe(0);
    const p1 = await pay(row._id);
    expect(p1.ticketEmail.claimedAt).toBeUndefined();
    // Not due yet: the next minute's tick does not even look at it before nextCheckAt.
    expect((await runBookingEmailSweep({ now: new Date(NOW.getTime() + 30_000) })).picked).toBe(0);
    // Six minutes on: past the reconcile grace.
    await runBookingEmailSweep({ now: new Date(NOW.getTime() + 6 * 60_000) });
    expect(mails).toHaveLength(1);
    expect(list(mails[0].to)).toContain("isha@acme.test");
  });

  it("HELD waits for the voucher; the hold's checkout and the voucher checkout make ONE email", async () => {
    const h = hotel({ status: "HELD", isHeld: true, isVouchered: false, voucherStatus: null });
    await SBTHotelBooking.collection.insertOne(h as any);
    const holdRow = await paymentFor("HOTEL", [h]);
    const r1 = await runBookingEmailSweep({ now: NOW });
    expect(r1.results[0]).toMatchObject({ outcome: "WAIT", code: "HELD" });
    expect(mails).toHaveLength(0);
    // Generate voucher (HOTEL_VOUCHER checkout: bookingDocIds = [heldBookingId]).
    await SBTHotelBooking.updateOne({ _id: h._id }, { $set: { status: "CONFIRMED", isHeld: false, isVouchered: true, voucherStatus: "GENERATED" } });
    const t2 = new Date(NOW.getTime() + 15 * 60_000);
    const vRow = await paymentFor("HOTEL", [h], { kind: "HOTEL_VOUCHER", heldBookingId: String(h._id), completedAt: t2 });
    await runBookingEmailSweep({ now: new Date(t2.getTime() + 1000) });
    await runBookingEmailSweep({ now: new Date(t2.getTime() + 61_000) });
    expect(mails).toHaveLength(1);
    const states = [(await pay(holdRow._id)).ticketEmail, (await pay(vRow._id)).ticketEmail];
    expect(states.map((s) => s.status).sort()).toEqual(["SENT", "SKIPPED"].sort());
    expect(states.find((s) => s.status === "SKIPPED").reason).toBe("ALREADY_SENT");
  });
});

describe("F — failures", () => {
  it("a failed render is logged FAILED and is not re-claimed", async () => {
    renderMode.fail = true;
    const b = leg();
    await SBTBooking.collection.insertOne(b as any);
    const row = await paymentFor("FLIGHT", [b]);
    await runBookingEmailSweep({ now: NOW });
    expect(mails).toHaveLength(0);
    expect((await pay(row._id)).ticketEmail.status).toBe("FAILED");
    expect(await BookingEmailLog.countDocuments({ status: "FAILED" })).toBe(1);
    renderMode.fail = false;
    expect((await runBookingEmailSweep({ now: new Date(NOW.getTime() + 60_000) })).picked).toBe(0);
    expect(mails).toHaveLength(0);
  });
});

describe("HB — HOUSE 'Booked for'", () => {
  it("uses the client's settings, not the house company's", async () => {
    settings.set(String(HOUSE_CUST), { enabled: false });
    settings.set(String(CLIENT), { enabled: true });
    const b = leg({ workspaceId: HOUSE_WS, bookedForCustomerId: CLIENT });
    await SBTBooking.collection.insertOne(b as any);
    await paymentFor("FLIGHT", [b], { workspaceId: String(HOUSE_WS), bookedForCustomerId: CLIENT });
    await runBookingEmailSweep({ now: NOW });
    expect(mails).toHaveLength(1);
    expect(await oldEmailRetired("flight", b)).toBe(true);
    // And the reverse: client off → skipped even though the house company is on.
    settings.set(String(HOUSE_CUST), { enabled: true });
    settings.set(String(CLIENT), { enabled: false });
    expect(await oldEmailRetired("flight", b)).toBe(false);
  });
});

describe("S — the switch's since", () => {
  const t0 = new Date("2026-12-01T00:00:00Z");
  const t1 = new Date("2026-12-02T00:00:00Z");
  const t2 = new Date("2026-12-03T00:00:00Z");

  it("turning ON sets since = now", () => {
    const on = toggledBookingEmailsAuto(BOOKING_EMAILS_AUTO_OFF, true, BY, t0)!;
    expect(on).toMatchObject({ enabled: true, since: t0, changedAt: t0, changedBy: BY });
  });

  it("OFF keeps since; OFF→ON resets since to the new time", () => {
    const on = toggledBookingEmailsAuto(BOOKING_EMAILS_AUTO_OFF, true, BY, t0)!;
    const off = toggledBookingEmailsAuto(on, false, BY, t1)!;
    expect(off).toMatchObject({ enabled: false, since: t0, offAt: t1 });
    const again = toggledBookingEmailsAuto(off, true, BY, t2)!;
    expect(again.since).toEqual(t2);
  });

  it("no change when already in that state; a stored since newer than the last OFF is kept", () => {
    const on = toggledBookingEmailsAuto(BOOKING_EMAILS_AUTO_OFF, true, BY, t0)!;
    expect(toggledBookingEmailsAuto(on, true, BY, t1)).toBeNull();
    const odd = bookingEmailsAutoOf({ enabled: false, since: t2, offAt: t1 });
    expect(toggledBookingEmailsAuto(odd, true, BY, new Date("2026-12-04T00:00:00Z"))!.since).toEqual(t2);
  });
});

describe("O — the old 'booked' emails", () => {
  it("oldEmailRetired: only when global on, not killed, company + product on, not TEST / demo", async () => {
    const b = leg();
    expect(await oldEmailRetired("flight", b)).toBe(true);
    expect(await oldEmailRetired("flight", { ...b, isTest: true })).toBe(false);
    expect(await oldEmailRetired("flight", { ...b, isDemo: true })).toBe(false);
    settings.set(String(CUST), { enabled: true, products: { flight: false, hotel: true } });
    expect(await oldEmailRetired("flight", b)).toBe(false);
    expect(await oldEmailRetired("hotel", hotel())).toBe(true);
    settings.set(String(CUST), { enabled: false });
    expect(await oldEmailRetired("flight", b)).toBe(false);
    settings.set(String(CUST), { enabled: true });
    process.env.BOOKING_EMAILS_KILL = "1";
    expect(await oldEmailRetired("flight", b)).toBe(false);
    delete process.env.BOOKING_EMAILS_KILL;
    await setGlobal(false);
    expect(await oldEmailRetired("flight", b)).toBe(false);
  });

  async function deferredHotelForRequest() {
    const requester = oid();
    await User.collection.insertOne({ _id: requester, email: "lata@acme.test", name: "Lata Iyer", status: "ACTIVE" } as any);
    const reqId = oid();
    await SBTRequest.collection.insertOne({
      _id: reqId, workspaceId: WS, customerId: CUST, requesterId: requester, assignedBookerId: BOOKER, type: "hotel",
      searchParams: {}, selectedOption: {}, status: "BOOKED", requestedAt: new Date(),
    } as any);
    const h = hotel({ statusCheckDone: false, status: "CONFIRMED", sbtRequestId: reqId });
    await SBTHotelBooking.collection.insertOne(h as any);
    tboDetail.value = { HotelBookingStatus: "Confirmed", Status: 1, VoucherStatus: true };
    return h;
  }

  it("hotel (deferred-status-check): the old 'booked' email still goes when the feature is off", async () => {
    await setGlobal(false);
    const h = await deferredHotelForRequest();
    await runDeferredStatusCheck(String(h._id));
    expect(mails.filter((m) => m.template === "sbt.hotel.booked")).toHaveLength(1);
    expect(sentTo()).toContain("lata@acme.test");
  });

  it("hotel (deferred-status-check): NOT sent when the feature is on for the company", async () => {
    const h = await deferredHotelForRequest();
    await runDeferredStatusCheck(String(h._id));
    expect(mails.filter((m) => m.template === "sbt.hotel.booked")).toHaveLength(0);
    // Reconciliation itself still ran.
    expect(((await SBTHotelBooking.findById(h._id).lean()) as any).statusCheckDone).toBe(true);
  });

  it("hotel: still sent when the global switch is on but this company is off", async () => {
    settings.set(String(CUST), { enabled: false });
    const h = await deferredHotelForRequest();
    await runDeferredStatusCheck(String(h._id));
    expect(mails.filter((m) => m.template === "sbt.hotel.booked")).toHaveLength(1);
  });
});

describe("D — demo bookings", () => {
  it("automatic: never (SKIPPED DEMO_BOOKING)", async () => {
    const b = leg({ isDemo: true });
    await SBTBooking.collection.insertOne(b as any);
    const row = await paymentFor("FLIGHT", [b], { isDemo: true });
    await runBookingEmailSweep({ now: NOW });
    expect(mails).toHaveLength(0);
    expect((await pay(row._id)).ticketEmail).toMatchObject({ status: "SKIPPED", reason: "DEMO_BOOKING" });
  });

  it("desk send: the demo user only, whatever was typed, no copies", async () => {
    const b = leg({ isDemo: true });
    await SBTBooking.collection.insertOne(b as any);
    const r = await sendBookingEmail({
      kind: "SBT_FLIGHT", bookingId: String(b._id), trigger: "RESEND",
      to: ["someone@else.test"], cc: ["cc@else.test"],
      actor: { userId: String(oid()), name: "Priya Desk", email: "desk@plumtrips.test" }, now: NOW,
    });
    expect(r.status).toBe("SENT");
    expect(mails).toHaveLength(1);
    expect(list(mails[0].to)).toEqual(["booker@acme.test"]);
    expect(list(mails[0].cc)).toEqual([]);
    expect(list(mails[0].bcc)).toEqual([]);
  });
});

/** The outbox hands the mailer comma-joined strings; compare as lists. */
function list(v: unknown): string[] {
  return (Array.isArray(v) ? v : String(v ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean);
}
void ticketEmails;
