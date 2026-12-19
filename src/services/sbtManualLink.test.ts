// apps/backend/src/services/sbtManualLink.test.ts
//
// SBT → Manual Booking link, P1 (docs/specs/sbt-to-manual-booking-spec.md
// §3.1 / §3.3 / §8.1): mapping per kind, pricing (grandTotal === totalFare),
// bookedBy = the SBT user, idempotency (parallel + E11000), the old import
// row, test / demo / held, the switch and its start date, the hooks (save and
// query writes), failures + the 3rd-failure alert, fail-closed without the
// index, the sweep, the minimal cancellation note — and that the dashboard
// mirror still holds exactly ONE row per trip (the SBT one).
//
// Real: models, hooks, service, in-memory Mongo. Stubbed: the mailer.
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
  S3_BUCKET: "test-bucket",
  GEMINI_API_KEY: "test",
})) process.env[k] ||= v;

const mail = vi.hoisted(() => ({ sent: [] as any[] }));
vi.mock("../utils/mailer.js", () => ({
  sendMail: async (m: any) => { mail.sent.push(m); return { messageId: "test" }; },
}));

const { default: ManualBooking } = await import("../models/ManualBooking.js");
const { saveWithBookingRefRetry, lockedPricingChanges } = await import("../utils/sbtLinkLock.js");
const { default: SBTBooking } = await import("../models/SBTBooking.js");
const { default: SBTHotelBooking } = await import("../models/SBTHotelBooking.js");
const { default: SBTConfig } = await import("../models/SBTConfig.js");
const { default: TravelBooking } = await import("../models/TravelBooking.js");
const svc = await import("./sbtManualLink.js");
const { manualLinksSettled } = await import("./sbtManualLinkTrigger.js");
const idx = await import("../bootstrap/ensureSbtManualLinkIndexes.js");

const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.db!.collection(n);
const CUSTOMER = oid();
const CWS = oid();
const USER = oid();
const BOOKED_AT = new Date("2026-12-02T09:00:00Z");
const SWITCH_ON = new Date("2026-12-01T00:00:00Z");

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-manual-link-test"));
}, 120_000);
afterAll(async () => {
  await manualLinksSettled();
  await mongoose.disconnect();
  await mongod?.stop();
});

async function setSwitch(enabled: boolean, enabledAt: Date | null = SWITCH_ON) {
  await SBTConfig.updateOne({ key: "global" }, { $set: { manualLinkEnabled: enabled, manualLinkEnabledAt: enabledAt } }, { upsert: true });
  svc.resetManualLinkSettingsCache();
}

beforeEach(async () => {
  await manualLinksSettled();
  await mongoose.connection.db!.dropDatabase();
  mail.sent.length = 0;
  await idx.ensureSbtManualLinkIndexes({ log: () => {}, error: () => {} } as any);
  await col("customers").insertOne({ _id: CUSTOMER, name: "Osprey Labs", legalName: "Osprey Labs Pvt Ltd" });
  await col("customerworkspaces").insertOne({ _id: CWS, customerId: String(CUSTOMER), companyName: "Osprey Labs" });
  await col("users").insertOne({ _id: USER, email: "riya@osprey.test", phone: "+91 98100 00001", name: "Riya Sen" });
  await setSwitch(false);
});

/* ── fixtures ─────────────────────────────────────────────────────── */

const seg = (o: string, oc: string, d: string, dc: string, dep: string, arr: string, no: string, extra: Record<string, any> = {}) => ({
  Origin: { DepTime: dep, Airport: { AirportCode: oc, CityName: o } },
  Destination: { ArrTime: arr, Airport: { AirportCode: dc, CityName: d } },
  Airline: { AirlineCode: "6E", AirlineName: "IndiGo", FlightNumber: no },
  CabinClass: 2,
  ...extra,
});

/** One-way LCC flight (single-nested TicketLCC response) with a seat add-on. */
function flight(over: Record<string, any> = {}) {
  return {
    userId: USER,
    workspaceId: CWS,
    pnr: "QX7P2L",
    bookingId: "1882001",
    status: "CONFIRMED",
    origin: { code: "DEL", city: "Delhi" },
    destination: { code: "BOM", city: "Mumbai" },
    departureTime: "2026-12-20T06:30:00",
    arrivalTime: "2026-12-20T08:45:00",
    airlineCode: "6E",
    airlineName: "IndiGo",
    flightNumber: "6E2134",
    cabin: 2,
    passengers: [
      { title: "Ms", firstName: "Riya", lastName: "Sen", paxType: "ADULT", isLead: true, email: "riya@osprey.test", contactNo: "9810000001" },
      { title: "Mr", firstName: "Arun", lastName: "Sen", paxType: "CHILD", isLead: false },
    ],
    contactEmail: "riya@osprey.test",
    contactPhone: "9810000001",
    baseFare: 8000,
    totalFare: 10790,
    netAmount: 9800,
    extras: 500,
    marginAmount: 490,
    marginSource: "DEFAULT",
    paymentMode: "official",
    paymentStatus: "paid",
    bookedAt: BOOKED_AT,
    raw: { Response: { FlightItinerary: { Segments: [seg("Delhi", "DEL", "Mumbai", "BOM", "2026-12-20T06:30:00", "2026-12-20T08:45:00", "2134")] } } },
    ...over,
  };
}

function hotel(over: Record<string, any> = {}) {
  return {
    userId: USER,
    workspaceId: CWS,
    bookingId: "H-55",
    confirmationNo: "CNF889911",
    bookingRefNo: "BR-1",
    hotelCode: "1001",
    hotelName: "Taj Lands End",
    cityName: "Mumbai",
    checkIn: "2026-12-20",
    checkOut: "2026-12-23",
    rooms: 2,
    guests: [{ Title: "Ms", FirstName: "Riya", LastName: "Sen", PaxType: 1, LeadPassenger: true }],
    roomName: "Deluxe Sea View",
    mealType: "BB",
    totalFare: 31860,
    netAmount: 30000,
    marginAmount: 1860,
    marginSource: "DEFAULT",
    currency: "INR",
    isRefundable: true,
    cancelPolicies: [],
    status: "CONFIRMED",
    paymentStatus: "paid",
    paymentId: "pay_1",
    razorpayOrderId: "order_1",
    razorpayAmount: 31860,
    isVouchered: true,
    paymentMode: "personal",
    bookedAt: BOOKED_AT,
    ...over,
  };
}

async function rawFlight(over: Record<string, any> = {}) {
  const doc = { _id: oid(), ...flight(over) };
  await col("sbtbookings").insertOne(doc);
  return doc;
}

/* ── mapping ──────────────────────────────────────────────────────── */

describe("mapping (§3.1)", () => {
  it("the GST sent to the supplier is copied from the SBT booking; none sent → none stored", async () => {
    const supplierGst = { gstin: "07AAHCM5991L1ZS", companyName: "Osprey Labs", address: "New Delhi", phone: "9810000001", email: "ap@osprey.test" };
    const withGst = await rawFlight({ supplierGst });
    const without = await rawFlight({ pnr: "NOGST1", bookingId: "1882999" });
    for (const s of [withGst, without]) await svc.ensureLinkedManualBooking("SBTBooking", s, { via: "AUTO" });
    expect(((await ManualBooking.findOne({ "sbtLink.bookingId": withGst._id }).lean()) as any).supplierGst).toEqual(supplierGst);
    expect(((await ManualBooking.findOne({ "sbtLink.bookingId": without._id }).lean()) as any).supplierGst).toBeUndefined();
  });

  it("one-way flight: locked API + charged price, grandTotal === totalFare, legs, passengers, bookedBy = the SBT user", async () => {
    const sbt = await rawFlight();
    const r = await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    expect(r.status).toBe("created");
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();

    expect(String(mb.workspaceId)).toBe(String(CUSTOMER));
    expect(mb).toMatchObject({ type: "FLIGHT", source: "SBT_AUTO", status: "CONFIRMED", clientSelfBooked: true, supplierPNR: "QX7P2L", sourceBookingRef: "QX7P2L" });
    expect(String(mb.bookedBy)).toBe(String(USER));
    expect(mb.createdBy).toBe(String(USER));
    expect(mb.createdByEmail).toBe("riya@osprey.test");
    expect(new Date(mb.bookingDate).toISOString()).toBe(BOOKED_AT.toISOString());
    expect(new Date(mb.confirmedAt).getTime()).toBeGreaterThan(0);

    // API price = charge − recorded margin (the seat add-on is at cost).
    expect(mb.pricing).toMatchObject({ actualPrice: 10300, quotedPrice: 10790, gstMode: "ON_MARKUP", gstPercent: 18 });
    expect(mb.pricing.grandTotal).toBe(10790);
    expect(mb.pricing.gstAmount).toBeCloseTo((490 * 18) / 118, 2);
    expect(mb.pricingLocked).toMatchObject({ actualPrice: 10300, quotedPrice: 10790, reason: "SBT_API_PRICE", type: "FLIGHT" });

    expect(mb.itinerary.tripType).toBe("ONE_WAY");
    expect(mb.itinerary.legs).toHaveLength(1);
    expect(mb.itinerary.legs[0]).toMatchObject({ origin: "Delhi", destination: "Mumbai", flightNo: "6E2134", airline: "IndiGo", departTime: "06:30", arriveTime: "08:45", cabinClass: "Economy" });
    expect(new Date(mb.travelDate).toISOString()).toBe("2026-12-20T00:00:00.000Z");

    expect(mb.passengers).toEqual([
      expect.objectContaining({ name: "Riya Sen", email: "riya@osprey.test", phone: "9810000001", type: "ADULT" }),
      expect.objectContaining({ name: "Arun Sen", type: "CHILD" }),
    ]);
    expect(mb.sbtLink).toMatchObject({ model: "SBTBooking", createdVia: "AUTO", pricingBasis: "MARGIN_RECORD", paymentMode: "official", sbtStatus: "CONFIRMED" });

    const back: any = await col("sbtbookings").findOne({ _id: sbt._id });
    expect(String(back.manualBookingId)).toBe(String(mb._id));
  });

  it("return trip (GDS double-nested + returnTicketResult): every segment, ROUND_TRIP, returnDate, layover", async () => {
    const out = [
      seg("Delhi", "DEL", "Dubai", "DXB", "2026-12-20T02:10:00", "2026-12-20T04:40:00", "1451"),
      seg("Dubai", "DXB", "London", "LHR", "2026-12-20T07:55:00", "2026-12-20T12:10:00", "0007", { GroundTime: 195 }),
    ];
    const back = [seg("London", "LHR", "Delhi", "DEL", "2026-12-28T21:00:00", "2026-12-29T10:30:00", "0018")];
    const sbt = await rawFlight({
      returnPnr: "RT9KQ1",
      destination: { code: "LHR", city: "London" },
      raw: {
        Response: { Response: { FlightItinerary: { Segments: out } } },
        returnTicketResult: { Response: { Response: { FlightItinerary: { Segments: back } } } },
      },
    });
    await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(mb.itinerary.tripType).toBe("ROUND_TRIP");
    expect(mb.itinerary.legs.map((l: any) => `${l.origin}-${l.destination}`)).toEqual(["Delhi-Dubai", "Dubai-London", "London-Delhi"]);
    expect(mb.itinerary.legs[0].layover).toBe("3h 15m");
    expect(mb.itinerary.legs[1].layover).toBeUndefined();
    expect(new Date(mb.returnDate).toISOString()).toBe("2026-12-28T00:00:00.000Z");
    expect(mb.sbtLink.returnPnr).toBe("RT9KQ1");
  });

  it("multi-city leg keeps its group and index; no margin record → NET_FALLBACK", async () => {
    const sbt = await rawFlight({ multiCityGroupId: "grp-1", legIndex: 1, legCount: 3, marginSource: undefined, marginAmount: 0, netAmount: 9000, extras: 300, raw: undefined });
    await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(mb.sbtLink).toMatchObject({ multiCityGroupId: "grp-1", legIndex: 1, pricingBasis: "NET_FALLBACK" });
    expect(mb.pricing).toMatchObject({ actualPrice: 9300, quotedPrice: 10790, grandTotal: 10790 });
    // No supplier response kept → one leg from the booking's own fields.
    expect(mb.itinerary.legs).toEqual([expect.objectContaining({ origin: "Delhi", destination: "Mumbai", flightNo: "6E2134", departTime: "06:30" })]);
  });

  it("hotel: nights, rooms, check-in/out, lead guest takes the booker's email and phone", async () => {
    const h = { _id: oid(), ...hotel() };
    await col("sbthotelbookings").insertOne(h);
    await svc.ensureLinkedManualBooking("SBTHotelBooking", h, { via: "AUTO" });
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": h._id }).lean();
    expect(mb).toMatchObject({ type: "HOTEL", supplierName: "TBO", supplierPNR: "CNF889911", sector: "Mumbai" });
    expect(mb.itinerary).toMatchObject({ hotelName: "Taj Lands End", roomType: "Deluxe Sea View", destination: "Mumbai", nights: 3, roomCount: 2 });
    expect(new Date(mb.travelDate).toISOString()).toBe("2026-12-20T00:00:00.000Z");
    expect(new Date(mb.returnDate).toISOString()).toBe("2026-12-23T00:00:00.000Z");
    expect(mb.passengers[0]).toMatchObject({ name: "Riya Sen", email: "riya@osprey.test", phone: "+91 98100 00001" });
    expect(mb.pricing).toMatchObject({ actualPrice: 30000, quotedPrice: 31860, grandTotal: 31860 });
    expect(mb.sbtLink).toMatchObject({ model: "SBTHotelBooking", paymentMode: "personal" });
  });
});

/* ── idempotency + exclusions ─────────────────────────────────────── */

describe("idempotency and exclusions", () => {
  it("parallel links of one booking create ONE row; the rest answer exists", async () => {
    const sbt = await rawFlight();
    const rs = await Promise.all([1, 2, 3, 4].map(() => svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" })));
    expect(rs.filter((r) => r.status === "created")).toHaveLength(1);
    expect(rs.every((r) => r.status === "created" || r.status === "exists")).toBe(true);
    expect(await ManualBooking.countDocuments({ "sbtLink.bookingId": sbt._id })).toBe(1);
  });

  it("a row from the old import counts as linked — no second booking", async () => {
    const sbt = await rawFlight();
    await col("manualbookings").insertOne({ bookingRef: "MB-2612-0001", source: "SBT", sourceBookingId: sbt._id, workspaceId: CUSTOMER, type: "FLIGHT", status: "CONFIRMED", travelDate: new Date(), bookedBy: oid() });
    const r = await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    expect(r).toMatchObject({ status: "exists", legacy: true });
    expect(await ManualBooking.countDocuments({})).toBe(1);
  });

  it("test bookings never link; demo bookings link flagged as demo; only CONFIRMED links", async () => {
    expect((await svc.ensureLinkedManualBooking("SBTBooking", await rawFlight({ isTest: true }), { via: "AUTO" })).status).toBe("skipped");
    expect((await svc.ensureLinkedManualBooking("SBTBooking", await rawFlight({ status: "PENDING" }), { via: "AUTO" }))).toMatchObject({ status: "skipped", reason: "NOT_CONFIRMED" });
    const demo = await rawFlight({ isDemo: true, createdByDemoUser: true });
    expect((await svc.ensureLinkedManualBooking("SBTBooking", demo, { via: "AUTO" })).status).toBe("created");
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": demo._id }).lean();
    expect(mb).toMatchObject({ isDemo: true, createdByDemoUser: true });
    expect(await ManualBooking.countDocuments({})).toBe(1);
  });

  it("bookingRef collision in the same instant is retried, other duplicates are not", async () => {
    const yymm = (() => { const n = new Date(); return `${String(n.getFullYear()).slice(2)}${String(n.getMonth() + 1).padStart(2, "0")}`; })();
    // dropDatabase removed the unique bookingRef index; autoIndex rebuilds it unawaited.
    await col("manualbookings").createIndex({ bookingRef: 1 }, { unique: true, name: "bookingRef_1" }).catch(() => {});
    // count = 1 → the next ref would be …0002, which is already taken.
    await col("manualbookings").insertOne({ bookingRef: `MB-${yymm}-0002`, workspaceId: CUSTOMER, type: "OTHER", status: "PENDING", travelDate: new Date(), bookedBy: oid() });
    const doc = new ManualBooking({ workspaceId: CUSTOMER, type: "OTHER", status: "PENDING", travelDate: new Date(), bookedBy: oid(), pricing: { actualPrice: 0, quotedPrice: 0 } });
    const saved = await saveWithBookingRefRetry(doc);
    expect(saved.bookingRef).toBe(`MB-${yymm}-0003`);
  });
});

/* ── hooks + switch ───────────────────────────────────────────────── */

describe("save / query hooks and the switch", () => {
  it("switch OFF: a confirmed SBT save links nothing", async () => {
    await SBTBooking.create(flight());
    await manualLinksSettled();
    expect(await ManualBooking.countDocuments({})).toBe(0);
  });

  it("switch ON: the save hook links it; bookings made before the switch went on are left to the backfill", async () => {
    await setSwitch(true);
    const f = await SBTBooking.create(flight());
    const old = await SBTBooking.create(flight({ pnr: "OLD001", bookedAt: new Date("2026-11-20T09:00:00Z") }));
    await manualLinksSettled();
    expect(await ManualBooking.countDocuments({ "sbtLink.bookingId": f._id })).toBe(1);
    expect(await ManualBooking.countDocuments({ "sbtLink.bookingId": old._id })).toBe(0);
  });

  it("a hotel HOLD links only when it is vouchered (CONFIRMED)", async () => {
    await setSwitch(true);
    const h: any = await SBTHotelBooking.create(hotel({ status: "HELD", isHeld: true, isVouchered: false }));
    await manualLinksSettled();
    expect(await ManualBooking.countDocuments({})).toBe(0);
    h.status = "CONFIRMED";
    h.isVouchered = true;
    await h.save();
    await manualLinksSettled();
    expect(await ManualBooking.countDocuments({ "sbtLink.bookingId": h._id })).toBe(1);
  });

  it("hotel /book stamps CONFIRMED before bookings/save prices it: no link until the charge and payment are written", async () => {
    await setSwitch(true);
    // /book: the skeleton (net + margin, no charge yet) …
    const skel: any = await SBTHotelBooking.create(hotel({ status: "PENDING", totalFare: 0, paymentStatus: "pending", clientReferenceId: "PLM-1" }));
    // … then TBO answers "vouchered" → CONFIRMED, still unpriced and unpaid.
    await SBTHotelBooking.findOneAndUpdate({ clientReferenceId: "PLM-1" }, { $set: { status: "CONFIRMED", isVouchered: true } });
    await manualLinksSettled();
    expect(await ManualBooking.countDocuments({})).toBe(0);
    // bookings/save fills the skeleton from the payment row.
    const doc: any = await SBTHotelBooking.findById(skel._id);
    doc.set({ totalFare: 31860, paymentStatus: "paid" });
    await doc.save();
    await manualLinksSettled();
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": skel._id }).lean();
    expect(mb.pricing).toMatchObject({ actualPrice: 30000, quotedPrice: 31860, grandTotal: 31860 });
  });

  it("an unpaid flight never links automatically; the staff import still can", async () => {
    await setSwitch(true);
    const f = await SBTBooking.create(flight({ paymentStatus: "pending" }));
    await manualLinksSettled();
    expect(await ManualBooking.countDocuments({})).toBe(0);
    const lean: any = await col("sbtbookings").findOne({ _id: f._id });
    expect(await svc.ensureLinkedManualBooking("SBTBooking", lean, { via: "AUTO" })).toMatchObject({ status: "skipped", reason: "NOT_PAID" });
    expect((await svc.ensureLinkedManualBooking("SBTBooking", lean, { via: "IMPORT" })).status).toBe("created");
    expect(svc.linkableReason({ status: "CONFIRMED", totalFare: 0, paymentStatus: "paid" })).toBe("NOT_PRICED");
    expect(svc.linkableReason({ status: "CONFIRMED", totalFare: 100, isDemo: true })).toBeNull();
  });

  it("a query write (updateOne → CONFIRMED) links through the resync hook", async () => {
    await setSwitch(true);
    const f = await SBTBooking.create(flight({ status: "PENDING" }));
    await manualLinksSettled();
    expect(await ManualBooking.countDocuments({})).toBe(0);
    await SBTBooking.updateOne({ _id: f._id }, { $set: { status: "CONFIRMED" } });
    await manualLinksSettled();
    expect(await ManualBooking.countDocuments({ "sbtLink.bookingId": f._id })).toBe(1);
  });

  it("the dashboard mirror keeps ONE row per trip — the SBT one (P1 does not switch it)", async () => {
    await setSwitch(true);
    const f = await SBTBooking.create(flight());
    const h = await SBTHotelBooking.create(hotel());
    await manualLinksSettled();
    const mbs: any[] = await ManualBooking.find({}).lean();
    expect(mbs).toHaveLength(2);
    const refs = [f._id, h._id, ...mbs.map((m) => m._id)];
    const rows: any[] = await TravelBooking.find({ reference: { $in: refs } }).lean();
    expect(rows.map((r) => r.referenceModel).sort()).toEqual(["SBTBooking", "SBTHotelBooking"]);
    expect(rows.reduce((s, r) => s + r.amount, 0)).toBe(10790 + 31860);
    // A later edit of the linked booking still writes no mirror row.
    const mb: any = await ManualBooking.findById(mbs[0]._id);
    mb.notes = "Seat 12A confirmed";
    await mb.save();
    expect(await TravelBooking.countDocuments({ reference: mb._id })).toBe(0);
  });
});

/* ── failures ─────────────────────────────────────────────────────── */

describe("failures never block the booking", () => {
  it("records the error and attempts; the 3rd failure alerts ops once", async () => {
    const sbt = await rawFlight({ workspaceId: oid() }); // a workspace with no client company
    for (let i = 0; i < 4; i++) {
      const r = await svc.ensureLinkedManualBooking("SBTBooking", await col("sbtbookings").findOne({ _id: sbt._id }) as any, { via: "AUTO" });
      expect(r).toMatchObject({ status: "failed", reason: "NO_CUSTOMER" });
    }
    const row: any = await col("sbtbookings").findOne({ _id: sbt._id });
    expect(row.manualLinkAttempts).toBe(4);
    expect(row.manualLinkError).toMatch(/NO_CUSTOMER/);
    expect(row.manualLinkAlertedAt).toBeInstanceOf(Date);
    expect(mail.sent.filter((m) => /Manual Booking link failed/.test(m.subject))).toHaveLength(1);
    expect(await ManualBooking.countDocuments({})).toBe(0);
  });

  it("a failing link inside the save hook still saves the SBT booking", async () => {
    await setSwitch(true);
    const f = await SBTBooking.create(flight({ workspaceId: oid() }));
    await manualLinksSettled();
    expect(await SBTBooking.countDocuments({ _id: f._id })).toBe(1);
    const row: any = await col("sbtbookings").findOne({ _id: f._id });
    expect(row.manualLinkAttempts).toBe(1);
  });

  it("fails CLOSED while the unique link index is missing", async () => {
    await col("manualbookings").dropIndex("sbtLink_bookingId_unique");
    idx.resetSbtLinkIndexCheck();
    const sbt = await rawFlight();
    const r = await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    expect(r).toMatchObject({ status: "failed", reason: "INDEX_MISSING" });
    expect(await ManualBooking.countDocuments({})).toBe(0);
    await idx.ensureSbtManualLinkIndexes({ log: () => {}, error: () => {} } as any);
    expect((await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" })).status).toBe("created");
  });
});

/* ── sweep ────────────────────────────────────────────────────────── */

describe("sweep", () => {
  it("links confirmed bookings the hook missed, since the switch, after a 2-minute grace", async () => {
    await setSwitch(true);
    const now = new Date("2026-12-02T10:00:00Z");
    const missed = await rawFlight({ bookedAt: new Date("2026-12-02T09:00:00Z") });
    const fresh = await rawFlight({ pnr: "FRESH1", bookedAt: new Date("2026-12-02T09:59:30Z") });
    const before = await rawFlight({ pnr: "OLD002", bookedAt: new Date("2026-11-30T09:00:00Z") });
    const r = await svc.sweepManualLinks(now);
    expect(r).toMatchObject({ created: 1, failed: 0 });
    expect(await ManualBooking.countDocuments({ "sbtLink.bookingId": missed._id })).toBe(1);
    expect(await ManualBooking.countDocuments({ "sbtLink.bookingId": { $in: [fresh._id, before._id] } })).toBe(0);
    // Second run: nothing left to do.
    expect((await svc.sweepManualLinks(now)).scanned).toBe(0);
  });

  it("does nothing while the switch is off", async () => {
    await rawFlight();
    expect(await svc.sweepManualLinks(new Date("2026-12-03T00:00:00Z"))).toMatchObject({ scanned: 0 });
  });
});

/* ── cancellation (minimal, P1) ───────────────────────────────────── */

describe("cancellation of a linked booking", () => {
  it("CANCEL_PENDING then CANCELLED: pending only notes; CANCELLED closes the Manual Booking; price untouched", async () => {
    await setSwitch(true);
    const h: any = await SBTHotelBooking.create(hotel());
    await manualLinksSettled();
    const before: any = await ManualBooking.findOne({ "sbtLink.bookingId": h._id }).lean();

    h.status = "CANCEL_PENDING";
    await h.save();
    await manualLinksSettled();
    await SBTHotelBooking.updateOne({ _id: h._id }, { $set: { status: "CANCELLED", refundedAmount: 28000, cancellationCharge: 3860 } });
    await manualLinksSettled();

    const mb: any = await ManualBooking.findById(before._id).lean();
    expect(mb.status).toBe("CANCELLED");
    expect(mb.cancellationReason).toBe("Cancelled in SBT");
    expect(mb.cancelledAt).toBeInstanceOf(Date);
    expect(mb.pricing).toMatchObject({ actualPrice: 30000, quotedPrice: 31860, grandTotal: 31860 });
    expect(mb.sbtLink).toMatchObject({ sbtStatus: "CANCELLED", refundedAmount: 28000, cancellationCharge: 3860 });
    expect(mb.notes).toMatch(/Cancellation requested in SBT .*Status and price not changed until the supplier confirms/);
    expect(mb.notes).toMatch(/Cancelled in SBT — refund ₹28,000, charge ₹3,860\. Manual Booking cancelled; price not changed\./);
    expect(mail.sent.filter((m) => /in SBT/.test(m.subject) && /Linked booking/.test(m.subject))).toHaveLength(2);

    // Same status again → nothing new.
    await SBTHotelBooking.updateOne({ _id: h._id }, { $set: { status: "CANCELLED", hotelName: "Taj Lands End " } });
    await manualLinksSettled();
    expect(mail.sent.filter((m) => /Linked booking/.test(m.subject))).toHaveLength(2);
  });
});

/* ── price lock (model level) ─────────────────────────────────────── */

describe("price lock — model guards (§3.3)", () => {
  async function linked() {
    const sbt = await rawFlight();
    await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    return ManualBooking.findOne({ "sbtLink.bookingId": sbt._id });
  }

  it("a save that moves a locked figure is refused; other fields save", async () => {
    const mb: any = await linked();
    mb.pricing.quotedPrice = 9999;
    await expect(mb.save()).rejects.toMatchObject({ code: "PRICE_LOCKED" });
    const again: any = await ManualBooking.findById(mb._id);
    again.notes = "Window seat";
    again.givenBy = "Riya";
    await again.save();
    again.lineItems = [{ sNo: 1, itemDescription: "x", quantity: 1, actualRate: 1, quotedRate: 2 }];
    await expect(again.save()).rejects.toMatchObject({ code: "PRICE_LOCKED" });
    const fresh: any = (await ManualBooking.findById(mb._id))!.toObject();
    expect(lockedPricingChanges({ ...fresh, type: "HOTEL" })).toEqual(["type"]);
    expect(lockedPricingChanges(fresh)).toEqual([]);
  });

  it("query writes to pricing / lineItems / type on a locked row are refused; other query writes pass", async () => {
    const mb: any = await linked();
    await expect(ManualBooking.updateOne({ _id: mb._id }, { $set: { "pricing.quotedPrice": 1 } })).rejects.toMatchObject({ code: "PRICE_LOCKED" });
    await expect(ManualBooking.updateMany({}, { $set: { type: "HOTEL" } })).rejects.toMatchObject({ code: "PRICE_LOCKED" });
    await ManualBooking.updateOne({ _id: mb._id }, { $set: { notes: "ok" } });
    await ManualBooking.updateMany({ _id: mb._id }, { $set: { status: "INVOICED" } });
    const after: any = await ManualBooking.findById(mb._id).lean();
    expect(after).toMatchObject({ notes: "ok", status: "INVOICED" });
    expect(after.pricing.quotedPrice).toBe(10790);
  });

  it("the sanctioned writer can still change it (opt-out flag)", async () => {
    const mb: any = await linked();
    mb.$locals.allowLockedPricingWrite = true;
    mb.pricing.quotedPrice = 10000;
    await mb.save();
    await ManualBooking.updateOne({ _id: mb._id }, { $set: { "pricing.actualPrice": 9000 } }, { allowLockedPricingWrite: true } as any);
    const after: any = await ManualBooking.findById(mb._id).lean();
    expect(after.pricing).toMatchObject({ actualPrice: 9000, quotedPrice: 10000 });
  });
});

/* ── client = the workspace's own customer (2026-12-13 fix) ───────── */

const HOUSE_WS = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const HOUSE_CUST = new mongoose.Types.ObjectId("6a4e0d2ea90c293c9e129f48");

/** The prod shape: the house CustomerWorkspace's customerId names an individual customer, not the house one. */
async function seedHouse() {
  const decoy = oid();
  await col("customers").insertMany([
    { _id: HOUSE_CUST, name: "Plumtrips House", workspaceId: HOUSE_WS },
    { _id: decoy, name: "Walk-in Person", workspaceId: HOUSE_WS, customerType: "BUSINESS" },
  ]);
  await col("customerworkspaces").insertOne({ _id: HOUSE_WS, customerId: String(decoy), companyName: "Plumtrips" });
  return { decoy };
}

describe("client of a linked booking", () => {
  it("HOUSE workspace → the Plumtrips house customer (never the customer the house workspace names), labelled Plumtrips staff", async () => {
    const { decoy } = await seedHouse();
    const sbt = await rawFlight({ workspaceId: HOUSE_WS });
    expect((await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" })).status).toBe("created");
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(String(mb.workspaceId)).toBe(String(HOUSE_CUST));
    expect(String(mb.workspaceId)).not.toBe(String(decoy));
    expect(mb.sbtLink.bookerKind).toBe("HOUSE_STAFF");
    expect(mb.notes).toMatch(/^Booked online in SBT by Plumtrips staff · linked automatically/);
  });

  it("a client workspace keeps its own customer, labelled as the client's", async () => {
    await col("customers").updateOne({ _id: CUSTOMER }, { $set: { workspaceId: CWS } });
    const sbt = await rawFlight();
    await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(String(mb.workspaceId)).toBe(String(CUSTOMER));
    expect(mb.sbtLink.bookerKind).toBe("CLIENT");
  });

  it("refuses to guess: a workspace naming another workspace's customer, or the house customer, is flagged, not linked", async () => {
    await seedHouse();
    const otherWs = oid();
    await col("customers").updateOne({ _id: CUSTOMER }, { $set: { workspaceId: otherWs } });
    const a = await rawFlight();
    expect(await svc.ensureLinkedManualBooking("SBTBooking", a, { via: "AUTO" })).toMatchObject({ status: "failed", reason: "CUSTOMER_MISMATCH" });
    expect(((await col("sbtbookings").findOne({ _id: a._id })) as any).manualLinkError).toMatch(/^CUSTOMER_MISMATCH: .*belongs to workspace/);

    const ws2 = oid();
    await col("customerworkspaces").insertOne({ _id: ws2, customerId: String(HOUSE_CUST), companyName: "Odd Co" });
    const b = await rawFlight({ pnr: "B00002", workspaceId: ws2 });
    expect(await svc.ensureLinkedManualBooking("SBTBooking", b, { via: "AUTO" })).toMatchObject({ status: "failed", reason: "CUSTOMER_MISMATCH" });

    const ws3 = oid();
    await col("customerworkspaces").insertOne({ _id: ws3, customerId: String(oid()), companyName: "Ghost Co" });
    const c = await rawFlight({ pnr: "C00003", workspaceId: ws3 });
    expect(await svc.ensureLinkedManualBooking("SBTBooking", c, { via: "AUTO" })).toMatchObject({ status: "failed", reason: "NO_CUSTOMER" });
    expect(await ManualBooking.countDocuments({})).toBe(0);
  });
});

/* ── "Booked for" (services/sbtBookedFor.ts) ─────────────────────── */

describe("Booked for — a HOUSE staffer's booking for a customer", () => {
  const ACME = oid();
  const OLD = oid();
  const seedClients = async () => {
    await col("customers").insertMany([
      { _id: ACME, name: "Acme", legalName: "Acme Industries Pvt Ltd", status: "ACTIVE" },
      { _id: OLD, name: "Old Co", status: "INACTIVE" },
    ]);
  };

  it("an ACTIVE customer → the Manual Booking goes to it, still HOUSE_STAFF, client editable; the SBT booking stays HOUSE", async () => {
    await seedHouse();
    await seedClients();
    const sbt = await rawFlight({ workspaceId: HOUSE_WS, bookedForCustomerId: ACME });
    expect(await svc.clientFor(sbt)).toEqual({ ok: true, customerId: String(ACME), bookerKind: "HOUSE_STAFF" });
    expect((await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" })).status).toBe("created");
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(String(mb.workspaceId)).toBe(String(ACME));
    expect(mb.sbtLink.bookerKind).toBe("HOUSE_STAFF");
    expect(mb.notes).toMatch(/^Booked online in SBT by Plumtrips staff/);
    // Fix 1: a HOUSE_STAFF link never locks the client.
    const { clientLockFor } = await import("./manualBookingClientLock.js");
    expect(await clientLockFor(mb, true)).toEqual({ locked: false });
    expect(String(((await col("sbtbookings").findOne({ _id: sbt._id })) as any).workspaceId)).toBe(String(HOUSE_WS));
  });

  it("a hotel booked for a customer links the same way", async () => {
    await seedHouse();
    await seedClients();
    const doc = { _id: oid(), ...hotel({ workspaceId: HOUSE_WS, bookedForCustomerId: ACME }) };
    await col("sbthotelbookings").insertOne(doc);
    expect((await svc.ensureLinkedManualBooking("SBTHotelBooking", doc, { via: "AUTO" })).status).toBe("created");
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": doc._id }).lean();
    expect(String(mb.workspaceId)).toBe(String(ACME));
    expect(mb.sbtLink.bookerKind).toBe("HOUSE_STAFF");
  });

  it("empty, inactive, missing or the House customer itself → the House customer, as before", async () => {
    await seedHouse();
    await seedClients();
    for (const bookedForCustomerId of [undefined, null, OLD, oid(), HOUSE_CUST, "not-an-id"]) {
      expect(await svc.clientFor({ workspaceId: HOUSE_WS, bookedForCustomerId }))
        .toEqual({ ok: true, customerId: String(HOUSE_CUST), bookerKind: "HOUSE_STAFF" });
    }
  });

  it("a customer's own booking ignores the field: its workspace's customer, CLIENT", async () => {
    await seedClients();
    await col("customers").updateOne({ _id: CUSTOMER }, { $set: { workspaceId: CWS } });
    const sbt = await rawFlight({ bookedForCustomerId: ACME });
    expect(await svc.clientFor(sbt)).toEqual({ ok: true, customerId: String(CUSTOMER), bookerKind: "CLIENT" });
    await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(String(mb.workspaceId)).toBe(String(CUSTOMER));
    expect(mb.sbtLink.bookerKind).toBe("CLIENT");
  });
});

/* ── cost = what we owe TBO ───────────────────────────────────────── */

/** A kept LCC Ticket reply carrying TBO's own fare (prod shape). */
const ticketWithFare = (published: number, offered: number) => ({
  Response: { FlightItinerary: { Fare: { PublishedFare: published, OfferedFare: offered }, Segments: [seg("Delhi", "DEL", "Mumbai", "BOM", "2026-12-20T06:30:00", "2026-12-20T08:45:00", "2134")] } },
});

describe("pricing basis", () => {
  it("0% margin (house override): cost = TBO's offered fare, so Diff and Base profit show the commission", async () => {
    // Prod MB-2612-0314's figures: charge 11,653 = published fare, margin 0, TBO offered 11,578.17.
    const sbt = await rawFlight({ totalFare: 11653, netAmount: 11578.17, extras: 0, marginAmount: 0, marginSource: "OVERRIDE", raw: ticketWithFare(11653, 11578.17) });
    await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(mb.sbtLink.pricingBasis).toBe("TBO_NET");
    expect(mb.pricing).toMatchObject({ actualPrice: 11578.17, quotedPrice: 11653, grandTotal: 11653 });
    expect(mb.pricing.diff).toBeCloseTo(74.83, 2);
    expect(mb.pricing.basePrice).toBeCloseTo(74.83 - (74.83 * 18) / 118, 1);
    expect(mb.pricingLocked.actualPrice).toBe(11578.17);
  });

  it("margin + commission + a recorded add-on: cost = charge − margin − commission (the add-on at cost)", () => {
    // published 10,000 (TBO offered 9,700), margin 300, seat 500 → charge 10,800.
    expect(svc.sbtLinkPricing({ totalFare: 10800, marginAmount: 300, marginSource: "DEFAULT", extras: 500, raw: ticketWithFare(10000, 9700) }))
      .toEqual({ actualPrice: 10200, quotedPrice: 10800, basis: "TBO_NET" });
  });

  it("a reply that does not cover the whole charge is not used — a margin is never invented", () => {
    // Prod MB-2612-0266's shape: a return charged 29,867 (+800 add-ons) whose kept reply holds one leg's fare.
    expect(svc.sbtLinkPricing({ totalFare: 29867, marginAmount: 0, marginSource: "OVERRIDE", extras: 800, netAmount: 15931.09, raw: ticketWithFare(15990, 15931.09) }))
      .toEqual({ actualPrice: 29867, quotedPrice: 29867, basis: "MARGIN_RECORD" });
    // An add-on inside the charge but not recorded in extras.
    expect(svc.sbtLinkPricing({ totalFare: 10790, marginAmount: 490, marginSource: "DEFAULT", extras: 0, raw: ticketWithFare(9800, 9500) }).basis).toBe("MARGIN_RECORD");
    // No fare kept (older bookings), or offered above published.
    expect(svc.sbtLinkPricing({ totalFare: 4985, marginAmount: 0, marginSource: "OFF", netAmount: 4984.24 }).basis).toBe("MARGIN_RECORD");
    expect(svc.sbtLinkPricing({ totalFare: 1000, marginAmount: 0, marginSource: "OFF", raw: ticketWithFare(1000, 1001) }).basis).toBe("MARGIN_RECORD");
  });
});

/* ── cancellation: every path closes the booking ──────────────────── */

describe("cancellation closes the linked booking", () => {
  it("a Plumbox flight cancel (doc.save CANCELLED, refund later) closes it; the sweep then fills the settled figures without a second alert", async () => {
    await setSwitch(true);
    const f: any = await SBTBooking.create(flight());
    await manualLinksSettled();
    const id = (await ManualBooking.findOne({ "sbtLink.bookingId": f._id }).lean() as any)._id;

    f.status = "CANCELLED";
    f.cancelledAt = new Date();
    await f.save();
    await manualLinksSettled();
    let mb: any = await ManualBooking.findById(id).lean();
    expect(mb).toMatchObject({ status: "CANCELLED", cancellationReason: "Cancelled in SBT" });
    expect(mb.sbtLink.refundedAmount).toBeUndefined();
    const alerts = () => mail.sent.filter((m) => /Linked booking/.test(m.subject)).length;
    expect(alerts()).toBe(1);

    // applySettlement's write touches no watched field, so no hook runs for it.
    await SBTBooking.findOneAndUpdate({ _id: f._id }, { $set: { refundedAmount: 8653, cancellationCharge: 2137, "cancellation.refundStatus": "SETTLED", "cancellation.settledAt": new Date() } });
    await manualLinksSettled();
    expect(((await ManualBooking.findById(id).lean()) as any).sbtLink.refundedAmount).toBeUndefined();
    expect((await svc.sweepManualLinks()).cancelSynced).toBe(1);
    mb = await ManualBooking.findById(id).lean();
    expect(mb.sbtLink).toMatchObject({ sbtStatus: "CANCELLED", refundedAmount: 8653, cancellationCharge: 2137 });
    expect(alerts()).toBe(1);
    expect(mb.notes.split("\n")).toHaveLength(2);
  });

  it("one leg of a round trip cancelled: only that leg's booking closes", async () => {
    await setSwitch(true);
    const out: any = await SBTBooking.create(flight({ multiCityGroupId: "rt-1", legIndex: 0 }));
    const ret: any = await SBTBooking.create(flight({ pnr: "RET001", multiCityGroupId: "rt-1", legIndex: 1 }));
    await manualLinksSettled();
    await SBTBooking.updateOne({ _id: out._id }, { $set: { status: "CANCELLED", cancelledAt: new Date() } });
    await manualLinksSettled();
    expect((await ManualBooking.findOne({ "sbtLink.bookingId": out._id }).lean() as any).status).toBe("CANCELLED");
    expect((await ManualBooking.findOne({ "sbtLink.bookingId": ret._id }).lean() as any).status).toBe("CONFIRMED");
  });

  it("an invoiced booking is never closed: note + alert say a credit note is Finance's call", async () => {
    await setSwitch(true);
    const f: any = await SBTBooking.create(flight());
    await manualLinksSettled();
    const mb0: any = await ManualBooking.findOne({ "sbtLink.bookingId": f._id }).lean();
    await col("invoices").insertOne({ _id: oid(), bookingIds: [mb0._id], status: "ISSUED" });
    await SBTBooking.updateOne({ _id: f._id }, { $set: { status: "CANCELLED", cancelledAt: new Date() } });
    await manualLinksSettled();
    const mb: any = await ManualBooking.findById(mb0._id).lean();
    expect(mb.status).toBe("CONFIRMED");
    expect(mb.sbtLink.sbtStatus).toBe("CANCELLED");
    expect(mb.notes).toMatch(/Already invoiced: status and price not changed — Finance to review \(credit note\)/);
    expect(mail.sent.some((m) => /Linked booking/.test(m.subject) && /credit note/.test(m.html))).toBe(true);
  });

  it("the sweep closes a recent cancellation whose hook was lost; older ones are left to the script", async () => {
    const now = new Date("2026-12-13T12:00:00Z");
    const recent = await rawFlight({ pnr: "REC001" });
    const old = await rawFlight({ pnr: "OLD003" });
    await svc.ensureLinkedManualBooking("SBTBooking", recent, { via: "AUTO" });
    await svc.ensureLinkedManualBooking("SBTBooking", old, { via: "AUTO" });
    // Native writes: no hook runs (a restart mid-queue).
    await col("sbtbookings").updateOne({ _id: recent._id }, { $set: { status: "CANCELLED", cancelledAt: new Date("2026-12-13T06:00:00Z") } });
    await col("sbtbookings").updateOne({ _id: old._id }, { $set: { status: "CANCELLED", cancelledAt: new Date("2026-11-28T02:56:00Z") } });

    const r = await svc.sweepManualLinks(now); // switch off: the re-check still runs
    expect(r.cancelSynced).toBe(1);
    expect((await ManualBooking.findOne({ "sbtLink.bookingId": recent._id }).lean() as any).status).toBe("CANCELLED");
    expect((await ManualBooking.findOne({ "sbtLink.bookingId": old._id }).lean() as any).status).toBe("CONFIRMED");
    expect((await svc.sweepManualLinks(now)).cancelSynced).toBe(0);
  });
});

/* ── correcting rows linked before the fix ────────────────────────── */

describe("planLinkCorrection + the correction script", () => {
  /** A row as the old code linked it: house booking on the decoy customer, cost = charge, no bookerKind. */
  async function oldHouseRow(over: Record<string, any> = {}) {
    const { decoy } = await seedHouse();
    const sbt = await rawFlight({ workspaceId: HOUSE_WS, totalFare: 11653, netAmount: 11578.17, extras: 0, marginAmount: 0, marginSource: "OVERRIDE", raw: ticketWithFare(11653, 11578.17), ...over });
    await svc.ensureLinkedManualBooking("SBTBooking", sbt, { via: "AUTO" });
    await col("manualbookings").updateOne({ "sbtLink.bookingId": sbt._id }, {
      $set: { workspaceId: decoy, "pricing.actualPrice": 11653, "pricingLocked.actualPrice": 11653, "sbtLink.pricingBasis": "MARGIN_RECORD" },
      $unset: { "sbtLink.bookerKind": "" },
    });
    return { sbt, decoy };
  }

  it("plans client, label, close and cost for an old house row whose SBT booking was cancelled", async () => {
    const { sbt, decoy } = await oldHouseRow();
    await col("sbtbookings").updateOne({ _id: sbt._id }, { $set: { status: "CANCELLED", refundedAmount: 8653, cancellationCharge: 3000 } });
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    const fresh: any = await col("sbtbookings").findOne({ _id: sbt._id });
    const plan = svc.planLinkCorrection({ mb, sbt: fresh, client: await svc.clientFor(fresh), invoiced: false });
    expect(plan).toEqual({
      client: { from: String(decoy), to: String(HOUSE_CUST) },
      bookerKind: "HOUSE_STAFF",
      close: { sbtStatus: "CANCELLED", refundedAmount: 8653, cancellationCharge: 3000 },
      pricing: { fromActual: 11653, toActual: 11578.17, basis: "TBO_NET" },
      blocked: [],
    });
    // Invoiced: only the label; the rest is listed for Finance.
    const inv = svc.planLinkCorrection({ mb, sbt: fresh, client: await svc.clientFor(fresh), invoiced: true });
    expect(inv.client).toBeUndefined();
    expect(inv.close).toBeUndefined();
    expect(inv.pricing).toBeUndefined();
    expect(inv.bookerKind).toBe("HOUSE_STAFF");
    expect(inv.blocked).toHaveLength(3);
  });

  it("the script applies a plan through the price lock and records it in the lock history", async () => {
    const { sbt } = await oldHouseRow();
    const script = await import("../scripts/fix-sbt-linked-manual-bookings.js");
    const rows = await script.planAll();
    expect(rows).toHaveLength(1);
    expect(await script.applyOne(rows[0], new Date("2026-12-14T05:00:00Z"))).toBe(true);
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(String(mb.workspaceId)).toBe(String(HOUSE_CUST));
    expect(mb.sbtLink).toMatchObject({ bookerKind: "HOUSE_STAFF", pricingBasis: "TBO_NET" });
    expect(mb.status).toBe("CONFIRMED");
    expect(mb.pricing.actualPrice).toBe(11578.17);
    expect(mb.pricing.diff).toBeCloseTo(74.83, 2);
    expect(mb.pricingLocked.actualPrice).toBe(11578.17);
    expect(mb.pricingLocked.history.at(-1)).toMatchObject({ action: "CORRECT", by: "SCRIPT fix-sbt-linked-manual-bookings" });
    expect(mb.notes).toMatch(/Corrected: client corrected .*Plumtrips house.*; cost 11653 → 11578.17 \(TBO_NET\)\./);
    // Run again: nothing left.
    const again = await script.planAll();
    expect(svc.correctionHasChanges(again[0].plan)).toBe(false);
  });

  it("never touches a booking whose client Ops changed by hand (clientMoves), at plan or apply time", async () => {
    const script = await import("../scripts/fix-sbt-linked-manual-bookings.js");
    const { sbt } = await oldHouseRow();
    const realClient = new mongoose.Types.ObjectId();
    // A plan made BEFORE the hand change (would move it to House).
    const [stale] = await script.planAll();
    expect(stale.plan.client?.to).toBe(String(HOUSE_CUST));
    // Ops set the real customer in the Manual Booking form.
    await col("manualbookings").updateOne({ "sbtLink.bookingId": sbt._id }, {
      $set: { workspaceId: realClient },
      $push: { clientMoves: { at: new Date(), by: new mongoose.Types.ObjectId(), from: HOUSE_CUST, to: realClient, toName: "Real Client Ltd" } } as any,
    });
    const [row] = await script.planAll();
    expect(row.plan).toEqual({ blocked: [svc.CLIENT_CHANGED_BY_HAND] });
    expect(svc.correctionHasChanges(row.plan)).toBe(false);
    // Applying the stale plan is refused too.
    expect(await script.applyOne(stale)).toBe(false);
    const mb: any = await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
    expect(String(mb.workspaceId)).toBe(String(realClient));
  });

  it("known actuals replace the SBT booking's estimate figures, and the sync never overwrites them", async () => {
    const script = await import("../scripts/fix-sbt-linked-manual-bookings.js");
    // MB-2612-0314: the wallet got the whole fare back; SBT still holds the ₹3,000 estimate.
    const { sbt } = await oldHouseRow();
    await col("sbtbookings").updateOne({ _id: sbt._id }, { $set: { status: "CANCELLED", cancelledAt: new Date(), refundedAmount: 8653, cancellationCharge: 3000 } });
    await col("manualbookings").updateOne({ "sbtLink.bookingId": sbt._id }, { $set: { bookingRef: "MB-2612-0314", "sbtLink.sbtStatus": "CANCELLED", "sbtLink.refundedAmount": 8653, "sbtLink.cancellationCharge": 3000 } });
    const [row] = await script.planAll("MB-2612-0314");
    expect(row.plan.close).toEqual({ sbtStatus: "CANCELLED", actuals: script.KNOWN_ACTUALS["MB-2612-0314"] });
    expect(script.describe(row)).toMatch(/status → CANCELLED \(actuals: refund 11653, charge 0; note "full credit given 12 Dec; over-credit pending wallet adjustment"\)/);
    await script.applyOne(row);
    let mb: any = await ManualBooking.findOne({ bookingRef: "MB-2612-0314" }).lean();
    expect(mb.status).toBe("CANCELLED");
    expect(mb.sbtLink).toMatchObject({ refundedAmount: 11653, cancellationCharge: 0, figuresBy: "SCRIPT fix-sbt-linked-manual-bookings" });
    expect(mb.notes).toMatch(/cancelled to match its SBT booking \(full credit given 12 Dec; over-credit pending wallet adjustment — refund ₹11,653, charge ₹0\)/);

    // The sweep / hook see SBT's 8,653 / 3,000 again: the actuals stay.
    const fresh: any = await col("sbtbookings").findOne({ _id: sbt._id });
    expect(await svc.noteSbtStatus("SBTBooking", fresh, mb)).toBe("unchanged");
    await svc.sweepManualLinks();
    mb = await ManualBooking.findOne({ bookingRef: "MB-2612-0314" }).lean();
    expect(mb.sbtLink).toMatchObject({ refundedAmount: 11653, cancellationCharge: 0 });
  });

  it("unknown actuals (card refund not confirmed): closed with the note and no amounts", async () => {
    const script = await import("../scripts/fix-sbt-linked-manual-bookings.js");
    const { sbt } = await oldHouseRow();
    await col("sbtbookings").updateOne({ _id: sbt._id }, { $set: { status: "CANCELLED", refundedAmount: 1985, cancellationCharge: 3000 } });
    await col("manualbookings").updateOne({ "sbtLink.bookingId": sbt._id }, { $set: { bookingRef: "MB-2611-0562" } });
    const [row] = await script.planAll("MB-2611-0562");
    expect(script.describe(row)).toMatch(/actuals: no amounts; note "refund pending Ops confirmation"/);
    await script.applyOne(row);
    const mb: any = await ManualBooking.findOne({ bookingRef: "MB-2611-0562" }).lean();
    expect(mb.status).toBe("CANCELLED");
    expect(mb.sbtLink.refundedAmount).toBeUndefined();
    expect(mb.sbtLink.cancellationCharge).toBeUndefined();
    expect(mb.sbtLink.figuresBy).toBe("SCRIPT fix-sbt-linked-manual-bookings");
    expect(mb.notes).toMatch(/cancelled to match its SBT booking \(refund pending Ops confirmation\)/);
  });
});
