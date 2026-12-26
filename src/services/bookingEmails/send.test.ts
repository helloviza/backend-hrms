// apps/backend/src/services/bookingEmails/send.test.ts
//
// Booking emails P1a — the files and the send (docs/audits/booking-emails-plan.md
// §7.2, §10):
//   D1  hideFare: the e-ticket and the hotel voucher HTML attached to these
//       emails carry no fare / amount at all (and still do without hideFare,
//       so the screens are unchanged);
//   D2  a TEST booking's PDF keeps the TEST banner;
//   D3  hotel params: the server builder gives exactly what the browser's
//       Download builds (SBTHotelBookings.tsx downloadVoucher) — parity — and
//       refuses NOT_RECONCILED;
//   S1  sendBookingEmail: PDF rendered (Lambda, else Puppeteer) and stored at
//       booking-emails/<kind>/<bookingId>/<sendId>.pdf, queued with bcc,
//       reply-to the desk mailbox, the log row SENT;
//   S2  render failure = FAILED send: no email, no outbox row;
//   S3  AUTO: settings off → SKIPPED; on → sent once; a second AUTO for the
//       same group → DUPLICATE (one email);
//   S4  TEST booking: AUTO never; a desk send goes to the sender only, [TEST];
//   S5  hotel not reconciled → NOT_READY, nothing logged;
//   S6  Manual Booking: chosen customer files only, as uploaded; internal
//       files refused; over the size cap → SKIPPED ATTACHMENTS_TOO_LARGE.
//
// Real: send, documents, recipients, template, outbox, ticket / voucher
// templates, models. Stubbed: mail transport, S3, the PDF renderers.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import QRCode from "qrcode";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "jwt-secret-for-tests",
  JWT_REFRESH_SECRET: "refresh-secret-for-tests",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
})) process.env[k] ||= v;

const { mails, s3, renders, renderMode } = vi.hoisted(() => ({
  mails: [] as any[],
  s3: new Map<string, Buffer>(),
  renders: [] as Array<{ via: string; html: string }>,
  renderMode: { lambda: "ok" as "ok" | "fail", local: "ok" as "ok" | "fail" },
}));

vi.mock("../../utils/mailer.js", async (orig) => ({
  ...(await orig<any>()),
  sendMail: async (m: any) => {
    mails.push(m);
    return { messageId: "test" };
  },
}));
vi.mock("../../utils/s3Upload.js", () => ({
  getObjectBuffer: async (key: string) => s3.get(key) || Buffer.from("%PDF-uploaded"),
  headObjectSize: async (key: string) => s3.get(key)?.length ?? 0,
  putObjectAtKey: async (o: { key: string; buffer: Buffer }) => {
    s3.set(o.key, o.buffer);
  },
}));
vi.mock("../voucherLambdaRenderer.js", () => ({
  invokeRendererLambda: async (html: string) => {
    if (renderMode.lambda === "fail") throw new Error("Lambda down (test)");
    renders.push({ via: "lambda", html });
    return Buffer.from("%PDF-lambda");
  },
}));
vi.mock("../voucherPdfRenderer.js", () => ({
  renderHtmlToPdf: async (html: string) => {
    if (renderMode.local === "fail") throw new Error("Chrome crashed (test)");
    renders.push({ via: "local", html });
    return Buffer.from("%PDF-local");
  },
}));

import SBTBooking from "../../models/SBTBooking.js";
import SBTHotelBooking from "../../models/SBTHotelBooking.js";
import ManualBooking from "../../models/ManualBooking.js";
import CustomerWorkspace from "../../models/CustomerWorkspace.js";
import User from "../../models/User.js";
import EmailOutbox from "../../models/EmailOutbox.js";
import BookingEmailLog from "../../models/BookingEmailLog.js";
import SBTConfig from "../../models/SBTConfig.js";
import { sendBookingEmail } from "./send.js";
import { flightTicketHtmlForEmail, hotelVoucherHtmlForEmail, generatedPdfKey } from "./documents.js";
import { setBookingEmailSettingsReader, setGlobalBookingEmailBccReader, type BookingEmailSettings } from "./settings.js";
import { sbtTicketHTML } from "../sbtTicket.js";
import { customerHotelBooking } from "../sbtQuote.js";
import {
  generateHotelVoucherHTML,
  parseHotelPolicies,
  parseAdditionalConditions,
  withoutAmounts,
  type HotelVoucherParams,
} from "@plumtrips/shared/voucher-templates/hotelVoucherGenerator";
import { sbtHotelVoucherParamsOf, hotelMapsUrl } from "@plumtrips/shared/voucher-templates/sbtHotelVoucherParams";

let mongod: MongoMemoryServer;
const oid = () => new mongoose.Types.ObjectId();
const settings = new Map<string, Partial<BookingEmailSettings>>();

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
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

const WS = oid();
const CUST = new mongoose.Types.ObjectId();
const BOOKER = oid();
const GROUP = "grp-fictional-1";
const NOW = new Date("2026-12-26T10:00:00Z");

/** Fare figures used below — none may appear in an email's PDF HTML. */
const AMOUNTS = ["6,400", "6400", "5,900", "5900", "12,300", "12300", "5,200", "5200", "1,200", "8,750", "8750", "7,100", "7100"];

function leg(over: Record<string, any> = {}): Record<string, any> {
  return {
    _id: oid(),
    workspaceId: WS, userId: BOOKER,
    pnr: "ZXQ1AB", bookingId: "90000001", status: "CONFIRMED",
    origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
    departureTime: "2027-01-20T07:00:00", arrivalTime: "2027-01-20T09:10:00",
    airlineCode: "QP", airlineName: "Akasa Air", flightNumber: "1101", cabin: 2,
    passengers: [{ title: "Mr", firstName: "Aarav", lastName: "Kulkarni", paxType: "adult", isLead: true, email: "aarav@acme.test", fare: { BaseFare: 5200, Tax: 1200 } }],
    contactEmail: "aarav@acme.test",
    totalFare: 6400, baseFare: 5200, taxes: 1200, extras: 0, currency: "INR",
    isLCC: true,
    tripType: "RETURN", multiCityGroupId: GROUP, legIndex: 0, legCount: 2,
    bookedAt: new Date("2026-12-26T09:00:00Z"), createdAt: new Date("2026-12-26T09:00:00Z"),
    raw: { Response: { Response: { FlightItinerary: { IsLCC: true, NonRefundable: false, Segments: [{ Baggage: "15 Kg", CabinBaggage: "7 Kg" }], Passenger: [{ FirstName: "Aarav", LastName: "Kulkarni", SeatDynamic: [{ Code: "12A" }] }] } } } },
    ...over,
  };
}
const roundTrip = () => [
  leg(),
  leg({ pnr: "ZXQ2CD", bookingId: "90000002", flightNumber: "1102", origin: { code: "BOM", city: "Mumbai" }, destination: { code: "DEL", city: "Delhi" }, departureTime: "2027-01-24T18:00:00", arrivalTime: "2027-01-24T20:05:00", totalFare: 5900, legIndex: 1 }),
];

function hotel(over: Record<string, any> = {}): Record<string, any> {
  return {
    _id: oid(),
    workspaceId: WS, userId: BOOKER,
    status: "CONFIRMED", voucherStatus: "GENERATED",
    hotelName: "Fictional Grand & Spa", hotelAddress: "1 Marine Drive", cityName: "Mumbai",
    checkIn: "2027-02-10T00:00:00", checkOut: "2027-02-12T00:00:00",
    bookingId: "7000001", confirmationNo: "CNF-77", bookingRefNo: "REF-77", invoiceNumber: "INV-77",
    roomName: "Deluxe King", inclusions: "Breakfast, Wi-Fi",
    guests: [{ Title: "Ms", FirstName: "Isha", LastName: "Rao", PaxType: 1, LeadPassenger: true, Email: "isha@acme.test" }],
    cancelPolicies: [
      { FromDate: "2027-02-01T00:00:00", ChargeType: 1, CancellationCharge: 3500, Currency: "INR" },
      { FromDate: "2027-02-08T00:00:00", ChargeType: 2, CancellationCharge: 100, Currency: "INR" },
    ],
    isRefundable: true,
    lastCancellationDate: new Date("2027-01-31T12:30:00Z"),
    totalFare: 8750, netAmount: 7100, currency: "INR",
    statusCheckDone: true,
    createdAt: new Date("2026-12-26T09:00:00Z"),
    ...over,
  };
}

beforeEach(async () => {
  mails.length = 0;
  renders.length = 0;
  s3.clear();
  renderMode.lambda = "ok";
  renderMode.local = "ok";
  settings.clear();
  delete process.env.BOOKING_EMAIL_MAX_BYTES;
  for (const M of [SBTBooking, SBTHotelBooking, ManualBooking, CustomerWorkspace, User, EmailOutbox, BookingEmailLog, SBTConfig] as any[]) await M.collection.deleteMany({});
  await CustomerWorkspace.collection.insertOne({ _id: WS, customerId: String(CUST), name: "Acme" });
  await User.collection.insertOne({ _id: BOOKER, email: "booker@acme.test", status: "ACTIVE" });
});

/**
 * What a reader sees: no <script> / <style>, no tags or attributes (the
 * e-ticket's font loader asks for "A₹" to load the glyph; colours like
 * #ab3500 are not amounts), entities decoded.
 */
const visibleText = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#8377;|&#x20b9;/gi, "₹")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

const noAmounts = (html: string) => {
  const t = visibleText(html);
  expect(t).not.toContain("₹");
  expect(t).not.toMatch(/\bINR\s?\d|\bRs\.?\s?\d/i);
  for (const a of AMOUNTS) expect(t, `amount ${a} leaked`).not.toContain(a);
};

/** The outbox hands the mailer comma-joined strings; compare as lists. */
const list = (v: unknown) => (Array.isArray(v) ? v : String(v ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean);

describe("D1 — hideFare: no fare or amount in either PDF", () => {
  it("e-ticket (whole round trip)", async () => {
    const legs = roundTrip();
    expect(await sbtTicketHTML(legs, { now: NOW })).toContain("₹"); // the screen still shows it
    const html = await flightTicketHtmlForEmail(legs);
    noAmounts(html);
    expect(html).toContain("ZXQ1AB");
    expect(html).toContain("ZXQ2CD");
  });

  it("hotel voucher: displayPrice and fixed-amount cancellation tiers", async () => {
    const params = await sbtHotelVoucherParamsOf(hotel(), { qrUrl: "data:x", now: NOW });
    const shown = await generateHotelVoucherHTML({ ...params, displayPrice: { amount: 8750, currency: "INR", inclusiveOfTaxes: true } as any });
    expect(shown).toContain("₹"); // without hideFare: unchanged
    expect(shown).toMatch(/INR\s?3,?500 cancellation charge/);
    const hidden = await generateHotelVoucherHTML({ ...params, displayPrice: { amount: 8750, currency: "INR", inclusiveOfTaxes: true } as any, hideFare: true });
    noAmounts(hidden);
    expect(visibleText(hidden)).not.toMatch(/3,?500/);
    expect(hidden).toContain("Cancellation charge");
    // The email path (customer view + hideFare) too.
    noAmounts(await hotelVoucherHtmlForEmail(hotel(), NOW));
  });

  it("withoutAmounts keeps percentages", () => {
    const lines = [{ text: "INR 3,500 cancellation charge from 1 Feb" }, { text: "₹1200 cancellation charge from 3 Feb" }, { text: "100% cancellation charge from 8 Feb" }];
    expect(withoutAmounts(lines, true)!.map((l) => l.text)).toEqual([
      "Cancellation charge from 1 Feb",
      "Cancellation charge from 3 Feb",
      "100% cancellation charge from 8 Feb",
    ]);
    expect(withoutAmounts(lines, false)).toBe(lines);
  });
});

describe("D2 — TEST bookings keep the TEST banner", () => {
  it("flight and hotel", async () => {
    expect(await flightTicketHtmlForEmail([leg({ isTest: true })])).toContain("TEST BOOKING — NOT A REAL TICKET");
    expect(await hotelVoucherHtmlForEmail(hotel({ isTest: true }), NOW)).toContain("TEST BOOKING — NOT A REAL TICKET");
    expect(await flightTicketHtmlForEmail([leg()])).not.toContain("TEST BOOKING");
  });
});

/** SBTHotelBookings.tsx downloadVoucher, copied (fetch/api replaced by inputs). */
async function feParamsOf(b: any, inp: { logoBodyBase64: string; hotelOffers: any[]; supportEmail: string; now: number }): Promise<HotelVoucherParams> {
  const extractFirstName = (s: string) => String(s || "").trim().split(/\s+/)[0] || "";
  const rawGuestName: string =
    b.guestName || b.leadGuestName || b.guests?.[0]?.name ||
    (b.guests?.[0]?.FirstName ? `${b.guests[0].FirstName} ${b.guests[0].LastName || ""}`.trim() : "") ||
    b.primaryGuest || b.leadGuest || "";
  const guestFirstName: string = extractFirstName(b.guests?.[0]?.FirstName || rawGuestName);
  const leadGuestName: string = rawGuestName || "—";
  const inclusionsRaw = b.inclusions || b.roomInclusion || "";
  const inclusions: string[] = typeof inclusionsRaw === "string"
    ? inclusionsRaw.split(",").map((s: string) => s.trim()).filter(Boolean)
    : Array.isArray(inclusionsRaw) ? inclusionsRaw : [];
  const displayVoucherStatus: string =
    b.voucherStatus === "GENERATED" ? "CONFIRMED"
      : b.voucherStatus === "FAILED" && b.status === "CONFIRMED" ? "CONFIRMED"
        : b.isHeld ? "HOLD" : "CONFIRMED";
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent((b.hotelName || "Hotel") + " " + (b.hotelAddress || ""))}`;
  const qrUrl = await QRCode.toDataURL(mapsUrl);
  const hotelOffers = (inp.hotelOffers ?? []).filter((o: any) => o.enabled);
  const dvAgeMs = b.createdAt ? inp.now - new Date(b.createdAt).getTime() : (b.bookedAt ? inp.now - new Date(b.bookedAt).getTime() : Infinity);
  const dvReconciled = b.statusCheckDone === true || dvAgeMs > 5 * 60 * 1000;
  return {
    hotelName: b.hotelName || "Hotel",
    hotelAddress: b.hotelAddress || "",
    checkIn: b.checkIn,
    checkOut: b.checkOut,
    bookingId: b.bookingId || b._id,
    confirmationNo: b.confirmationNo || "",
    bookingRefNo: b.bookingRefNo || "",
    invoiceNumber: b.invoiceNumber || "",
    roomName: b.roomName || b.roomType || "",
    guestFirstName,
    leadGuestName,
    inclusions,
    cancelPolicies: b.cancelPolicies || b.cancellationPolicies || [],
    refundable: typeof b.isRefundable === "boolean" ? b.isRefundable : null,
    displayVoucherStatus,
    totalFare: b.totalFare || b.amount || 0,
    tboReferenceNo: b.tboReferenceNo ?? null,
    hotelPolicies: parseHotelPolicies(b.bookingDetailRaw),
    additionalConditions: parseAdditionalConditions(b.bookingDetailRaw),
    qrUrl,
    logoBodyBase64: inp.logoBodyBase64,
    offers: hotelOffers,
    supportEmail: inp.supportEmail,
    reconciled: dvReconciled,
  } as HotelVoucherParams;
}

describe("D3 — server hotel params = the browser's Download", () => {
  const offers = [{ enabled: true, title: "10% off spa", image: "", url: "" }, { enabled: false, title: "hidden" }];
  const inp = { logoBodyBase64: "data:image/png;base64,AAAA", hotelOffers: offers, supportEmail: "support@plumtrips.com", now: NOW.getTime() };

  for (const [name, b] of [
    ["typical booking", hotel()],
    ["held, no guests' Title, inclusions array, no address", hotel({ voucherStatus: "PENDING", isHeld: true, guests: [{ FirstName: "Isha", LastName: "", LeadPassenger: true }], inclusions: ["Breakfast"], hotelAddress: "" })],
    ["refundable unknown, policies JSON in detail", hotel({ isRefundable: undefined, bookingDetailRaw: { HotelPolicyDetail: "Check-in time: 2 PM" } })],
  ] as const) {
    it(name, async () => {
      const view = customerHotelBooking(b); // both sides read the customer view
      const fe = await feParamsOf(view, inp);
      const server = await sbtHotelVoucherParamsOf(view, { logoBodyBase64: inp.logoBodyBase64, offers: offers as any, supportEmail: inp.supportEmail, now: NOW });
      expect(server).toEqual(fe);
      expect(hotelMapsUrl(view)).toBe(`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent((view.hotelName || "Hotel") + " " + (view.hotelAddress || ""))}`);
      expect(await generateHotelVoucherHTML(server)).toBe(await generateHotelVoucherHTML(fe));
    });
  }

  it("the customer view never carries the net cost", () => {
    const view = customerHotelBooking(hotel());
    expect(view).not.toHaveProperty("netAmount");
  });

  it("refuses NOT_RECONCILED within 5 minutes unless statusCheckDone", async () => {
    const fresh = hotel({ statusCheckDone: false, createdAt: new Date(NOW.getTime() - 60_000) });
    await expect(sbtHotelVoucherParamsOf(fresh, { now: NOW, qrUrl: "x" })).rejects.toMatchObject({ code: "NOT_RECONCILED" });
    const old = hotel({ statusCheckDone: false, createdAt: new Date(NOW.getTime() - 6 * 60_000) });
    await expect(sbtHotelVoucherParamsOf(old, { now: NOW, qrUrl: "x" })).resolves.toBeTruthy();
  });
});

async function insertTrip() {
  const legs = roundTrip();
  await SBTBooking.collection.insertMany(legs as any[]);
  return legs;
}

describe("S1 — a desk send end to end", () => {
  it("renders, stores, queues with bcc + reply-to, logs SENT", async () => {
    const legs = await insertTrip();
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[1]._id), trigger: "MANUAL", actor: { userId: String(oid()), name: "Desk Agent", email: "agent@plumtrips.com" }, now: NOW });
    expect(r.status).toBe("SENT");
    expect(mails).toHaveLength(1);
    const m = mails[0];
    expect(list(m.to)).toEqual(["aarav@acme.test", "booker@acme.test"]);
    expect(list(m.bcc)).toEqual(["archive@plumtrips.com"]);
    expect(m.replyTo).toBe("ops@plumtrips.com");
    expect(m.subject).toBe("Your e-ticket — DEL → BOM → DEL — PNR ZXQ1AB / ZXQ2CD");
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0].filename).toBe("E-ticket-ZXQ1AB.pdf");
    const key = generatedPdfKey("SBT_FLIGHT", legs[1]._id, r.logId);
    expect(s3.has(key)).toBe(true);
    // The email body and the rendered PDF: no amounts.
    noAmounts(String(m.html));
    noAmounts(String(m.text));
    expect(renders).toHaveLength(1);
    expect(renders[0].via).toBe("lambda");
    noAmounts(renders[0].html);
    const log: any = await BookingEmailLog.findById(r.logId).lean();
    expect(log).toMatchObject({ status: "SENT", trigger: "MANUAL", bookingKind: "SBT_FLIGHT", groupKey: `trip:${GROUP}`, bccCount: 1, customerId: String(CUST) });
    expect(log.sentBy.name).toBe("Desk Agent");
    expect(log.attachments[0]).toMatchObject({ s3Key: key, source: "GENERATED", size: "%PDF-lambda".length });
    expect(log.subject).toBe(m.subject);
  });

  it("Lambda down → in-process Puppeteer", async () => {
    const legs = await insertTrip();
    renderMode.lambda = "fail";
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "MANUAL", now: NOW });
    expect(r.status).toBe("SENT");
    expect(renders.map((x) => x.via)).toEqual(["local"]);
  });

  it("desk-typed recipients are cleaned; the BCC is not editable; a typo is refused (P1c)", async () => {
    const legs = await insertTrip();
    await expect(
      sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "MANUAL", to: ["X@Acme.test", "bad"], now: NOW }),
    ).rejects.toMatchObject({ code: "NO_RECIPIENTS", status: 400, message: 'To: "bad" is not a valid email address' });
    expect(await BookingEmailLog.countDocuments({})).toBe(0);
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "MANUAL", to: ["X@Acme.test"], cc: ["x@acme.test", "y@acme.test"], now: NOW });
    expect(r.status).toBe("SENT");
    expect(list(mails[0].to)).toEqual(["x@acme.test"]);
    expect(list(mails[0].cc)).toEqual(["y@acme.test"]);
    expect(list(mails[0].bcc)).toEqual(["archive@plumtrips.com"]);
  });
});

describe("S2 — render failure = failed send", () => {
  it("both renderers down: FAILED, no email, no outbox row", async () => {
    const legs = await insertTrip();
    renderMode.lambda = "fail";
    renderMode.local = "fail";
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "MANUAL", now: NOW });
    expect(r).toMatchObject({ status: "FAILED", code: "RENDER_FAILED" });
    expect(mails).toHaveLength(0);
    expect(await EmailOutbox.countDocuments({})).toBe(0);
    const log: any = await BookingEmailLog.findById(r.logId).lean();
    expect(log.status).toBe("FAILED");
    expect(log.lastError).toMatch(/^RENDER_FAILED/);
  });
});

describe("S3 — AUTO: settings gate and exactly once", () => {
  it("off by default → SKIPPED SETTINGS_OFF", async () => {
    const legs = await insertTrip();
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "AUTO_CONFIRMED", now: NOW });
    expect(r).toMatchObject({ status: "SKIPPED", code: "SETTINGS_OFF" });
    expect(mails).toHaveLength(0);
  });

  it("product off → SKIPPED PRODUCT_OFF", async () => {
    const legs = await insertTrip();
    settings.set(String(CUST), { enabled: true, products: { flight: false, hotel: true } });
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "AUTO_CONFIRMED", now: NOW });
    expect(r).toMatchObject({ status: "SKIPPED", code: "PRODUCT_OFF" });
  });

  it("on → sent once; both legs of the trip claim the same group", async () => {
    const legs = await insertTrip();
    settings.set(String(CUST), { enabled: true });
    const a = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "AUTO_CONFIRMED", now: NOW });
    const b = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[1]._id), trigger: "AUTO_CONFIRMED", now: NOW });
    expect(a.status).toBe("SENT");
    expect(b.status).toBe("DUPLICATE");
    expect(mails).toHaveLength(1);
    expect(await BookingEmailLog.countDocuments({ trigger: "AUTO_CONFIRMED" })).toBe(1);
    // A desk resend is still allowed.
    const c = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "RESEND", now: NOW });
    expect(c.status).toBe("SENT");
  });
});

describe("S4 — TEST bookings", () => {
  it("AUTO never sends", async () => {
    const t = leg({ isTest: true, multiCityGroupId: undefined });
    await SBTBooking.collection.insertOne(t as any);
    settings.set(String(CUST), { enabled: true });
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(t._id), trigger: "AUTO_CONFIRMED", now: NOW });
    expect(r).toMatchObject({ status: "SKIPPED", code: "TEST_BOOKING" });
    expect(mails).toHaveLength(0);
  });

  it("a desk send goes to the sender only, [TEST], no copies, banner on the PDF", async () => {
    const t = leg({ isTest: true, multiCityGroupId: undefined });
    await SBTBooking.collection.insertOne(t as any);
    settings.set(String(CUST), { enabled: true, ccEmails: ["travel@acme.test"] });
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(t._id), trigger: "MANUAL", actor: { name: "Desk", email: "agent@plumtrips.com", userId: String(oid()) }, now: NOW });
    expect(r.status).toBe("SENT");
    expect(list(mails[0].to)).toEqual(["agent@plumtrips.com"]);
    expect(list(mails[0].cc)).toEqual([]);
    expect(list(mails[0].bcc)).toEqual([]);
    expect(mails[0].subject).toMatch(/^\[TEST\] /);
    expect(renders[0].html).toContain("TEST BOOKING — NOT A REAL TICKET");
  });
});

describe("S5 — hotel", () => {
  it("not reconciled → NOT_READY, nothing logged or sent", async () => {
    const h = hotel({ statusCheckDone: false, createdAt: new Date(NOW.getTime() - 60_000) });
    await SBTHotelBooking.collection.insertOne(h as any);
    const r = await sendBookingEmail({ kind: "SBT_HOTEL", bookingId: String(h._id), trigger: "MANUAL", now: NOW });
    expect(r).toMatchObject({ status: "NOT_READY", code: "NOT_RECONCILED" });
    expect(await BookingEmailLog.countDocuments({})).toBe(0);
    expect(mails).toHaveLength(0);
  });

  it("reconciled → the voucher, no amounts, lead guest in TO", async () => {
    const h = hotel();
    await SBTHotelBooking.collection.insertOne(h as any);
    const r = await sendBookingEmail({ kind: "SBT_HOTEL", bookingId: String(h._id), trigger: "MANUAL", now: NOW });
    expect(r.status).toBe("SENT");
    expect(list(mails[0].to)).toEqual(["isha@acme.test", "booker@acme.test"]);
    expect(mails[0].subject).toBe("Your hotel voucher — Fictional Grand & Spa — 10 Feb 2027");
    expect(mails[0].attachments[0].filename).toBe("Hotel-voucher-CNF-77.pdf");
    noAmounts(renders[0].html);
    noAmounts(String(mails[0].html));
    expect(String(mails[0].html)).toContain("Fictional Grand &amp; Spa");
  });
});

describe("S6 — Manual Booking files", () => {
  async function mb() {
    const doc = {
      _id: oid(),
      workspaceId: CUST,
      bookingRef: "MB-2701-0001",
      type: "FLIGHT",
      status: "CONFIRMED",
      itinerary: { origin: "DEL", destination: "GOI", airline: "IndiGo", flightNo: "6E 501" },
      travelDate: new Date("2027-01-15T00:00:00Z"),
      passengers: [{ name: "Neel Shah", email: "neel@acme.test" }],
      attachments: [
        { _id: oid(), type: "ticket", originalFilename: "Ticket-Neel.pdf", s3Key: "mb/ticket.pdf", size: 2048, mimeType: "application/pdf" },
        { _id: oid(), type: "internal", originalFilename: "Supplier-invoice.pdf", s3Key: "mb/internal.pdf", size: 1024, mimeType: "application/pdf" },
        { _id: oid(), type: "voucher", originalFilename: "Huge.pdf", s3Key: "mb/huge.pdf", size: 11 * 1024 * 1024, mimeType: "application/pdf" },
      ],
    };
    await ManualBooking.collection.insertOne(doc as any);
    return doc;
  }

  it("the chosen customer file, as uploaded; no render", async () => {
    const d = await mb();
    const r = await sendBookingEmail({ kind: "MANUAL", bookingId: String(d._id), trigger: "MANUAL", attachmentIds: [String(d.attachments[0]._id)], now: NOW });
    expect(r.status).toBe("SENT");
    expect(renders).toHaveLength(0);
    expect(list(mails[0].to)).toEqual(["neel@acme.test"]);
    expect(mails[0].attachments.map((a: any) => a.filename)).toEqual(["Ticket-Neel.pdf"]);
    const log: any = await BookingEmailLog.findById(r.logId).lean();
    expect(log.attachments[0]).toMatchObject({ s3Key: "mb/ticket.pdf", source: "UPLOAD", size: 2048 });
  });

  it("an internal file is refused before anything is logged", async () => {
    const d = await mb();
    await expect(sendBookingEmail({ kind: "MANUAL", bookingId: String(d._id), trigger: "MANUAL", attachmentIds: [String(d.attachments[1]._id)], now: NOW }))
      .rejects.toMatchObject({ code: "INVALID_ATTACHMENT" });
    await expect(sendBookingEmail({ kind: "MANUAL", bookingId: String(d._id), trigger: "MANUAL", attachmentIds: [], now: NOW }))
      .rejects.toMatchObject({ code: "NO_ATTACHMENTS" });
    expect(await BookingEmailLog.countDocuments({})).toBe(0);
    expect(mails).toHaveLength(0);
  });

  it("over the size cap → SKIPPED ATTACHMENTS_TOO_LARGE, no outbox row", async () => {
    const d = await mb();
    const r = await sendBookingEmail({ kind: "MANUAL", bookingId: String(d._id), trigger: "MANUAL", attachmentIds: [String(d.attachments[0]._id), String(d.attachments[2]._id)], now: NOW });
    expect(r).toMatchObject({ status: "SKIPPED", code: "ATTACHMENTS_TOO_LARGE" });
    expect(await EmailOutbox.countDocuments({})).toBe(0);
    expect(mails).toHaveLength(0);
    const log: any = await BookingEmailLog.findById(r.logId).lean();
    expect(log).toMatchObject({ status: "SKIPPED", skipReason: "ATTACHMENTS_TOO_LARGE" });
  });
});

describe("P2 — email offers from /admin/sbt/offers", () => {
  const offer = (o: Record<string, any>) => ({ enabled: true, active: true, title: "", description: "", ctaText: "", ctaUrl: "", bgColor: "", imageUrl: "", updatedAt: "2026-12-20T00:00:00Z", ...o });
  const OFFERS = {
    flight: [
      // a pre-P2 PDF offer: no email fields
      offer({ title: "PDF lounge offer", description: "Old style, PDF only" }),
      offer({ id: "visas01", headline: "Helloviza visas", body: "Visas made simple", linkUrl: "https://helloviza.example/visa?src=mail", surfaces: ["email"], emailTypes: ["flight_ticket", "hotel_voucher"], slot: 1 }),
      offer({ id: "mice001", headline: "MICE & group bookings", surfaces: ["email"], emailTypes: ["flight_ticket"], slot: 2, startsAt: "2026-12-27T00:00:00Z" }),
    ],
    hotel: [offer({ id: "transf1", headline: "Airport transfers", surfaces: ["email"], emailTypes: ["hotel_voucher"], slot: 2 })],
  };

  it("flight: slot 1 only (slot 2 not started) — full width; the log records the id; the PDF keeps the old offer, not the email one", async () => {
    await SBTConfig.collection.insertOne({ key: "offers", value: OFFERS } as any);
    const legs = await insertTrip();
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "MANUAL", now: NOW });
    expect(r.status).toBe("SENT");
    const html = String(mails[0].html);
    expect(html.split('data-block="promo"').length - 1).toBe(1);
    expect(html).toContain('data-offer="visas01"');
    expect(html).not.toContain("MICE");
    expect(html).toContain("utm_campaign=flight_ticket");
    expect(html).toContain("src=mail");
    expect(String(mails[0].text)).toContain("OFFERS FOR YOU");
    const log: any = await BookingEmailLog.findById(r.logId).lean();
    expect(log.offerIds).toEqual(["visas01"]);
    expect(renders[0].html).toContain("PDF lounge offer");
    expect(renders[0].html).not.toContain("Helloviza visas");
  });

  it("flight once MICE has started: both slots; hotel: visas + transfers", async () => {
    await SBTConfig.collection.insertOne({ key: "offers", value: OFFERS } as any);
    const legs = await insertTrip();
    const later = new Date("2026-12-27T06:00:00Z");
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "MANUAL", now: later });
    expect(((await BookingEmailLog.findById(r.logId).lean()) as any).offerIds).toEqual(["visas01", "mice001"]);
    const h = hotel();
    await SBTHotelBooking.collection.insertOne(h as any);
    const rh = await sendBookingEmail({ kind: "SBT_HOTEL", bookingId: String(h._id), trigger: "MANUAL", now: NOW });
    expect(((await BookingEmailLog.findById(rh.logId).lean()) as any).offerIds).toEqual(["visas01", "transf1"]);
    expect(String(mails[1].html)).toContain("utm_campaign=hotel_voucher");
  });

  it("no offers saved: no offer row, offerIds empty", async () => {
    const legs = await insertTrip();
    const r = await sendBookingEmail({ kind: "SBT_FLIGHT", bookingId: String(legs[0]._id), trigger: "MANUAL", now: NOW });
    expect(String(mails[0].html)).not.toContain('data-block="promo"');
    expect(((await BookingEmailLog.findById(r.logId).lean()) as any).offerIds).toEqual([]);
  });
});
