// apps/backend/src/routes/sbt.roundTrip.test.ts
//
// Round trips book BOTH flights, for every booker and every airline mix.
//
// A split domestic return (one fare each way) goes through the multi-leg
// checkout (services/sbtFulfil.ts splitReturnAsLegs): each leg booked and
// ticketed on its own route (GDS: Book → Ticket; LCC: ticket-lcc), its own
// PNR, its own SBTBooking (+ auto Manual Booking) carrying its own share,
// linked by multiCityGroupId with tripType "RETURN". Outbound fails → nothing
// booked, full refund. Return fails → outbound kept, return share refunded,
// Ops alerted. Unknown supplier outcome → NEEDS_OPS, never refunded blind.
// The direct staff routes refuse a split return (RETURN_USE_CHECKOUT).
//
// Real: flights router, services/sbtFulfil + sbtPaymentGate + houseSbt,
//   utils/testSimulator + demoSimulator, models, in-memory Mongo.
// Stubbed: requireAuth / requireWorkspace (headers), TBO flight service,
//   Razorpay network calls, mail.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { createHmac } from "crypto";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
delete process.env.TBO_ENV;

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (req: any, _res: any, next: any) => {
    const id = String(req.headers["x-test-ws"] || "");
    req.workspaceId = id;
    req.workspaceObjectId = new mongoose.Types.ObjectId(id);
    req.workspace = {
      _id: req.workspaceObjectId, status: "ACTIVE", tenantType: "CORPORATE",
      config: { features: { sbtEnabled: true, flightBookingEnabled: true, hotelBookingEnabled: true } },
    };
    next();
  },
}));
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));
vi.mock("../services/tbo.log.consolidator.js", () => ({ consolidateCertificationLogs: async () => {} }));
vi.mock("../jobs/static-data-refresh.js", () => ({
  resolveCityCodeAgainstCatalog: () => null,
  resolveCityCode: () => null,
  TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));

const tbo = vi.hoisted(() => ({
  searchFlights: vi.fn(),
  getFareQuote: vi.fn(),
  getSSR: vi.fn(),
  ticketLCC: vi.fn(),
  bookFlight: vi.fn(),
  ticketFlight: vi.fn(),
  releasePNR: vi.fn(async () => ({})),
  getBookingDetails: vi.fn(async () => null),
}));
vi.mock("../services/tbo.flight.service.js", async (orig) => ({ ...(await orig<any>()), ...tbo }));
const rzp = vi.hoisted(() => ({
  createRazorpayOrder: vi.fn(),
  fetchRazorpayPayment: vi.fn(),
  captureRazorpayPayment: vi.fn(),
  refundRazorpayPayment: vi.fn(),
}));
vi.mock("../services/sbtRazorpay.js", async (orig) => ({ ...(await orig<any>()), ...rzp }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn(async () => ({})) }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: mail.sendMail }));
vi.mock("../utils/companySettings.js", async (orig) => ({
  ...(await orig<any>()),
  getCompanySettings: async () => ({ opsEmail: "ops@test", supportEmail: "support@test", accountManagerEmail: "" }),
}));

const { default: flightsRouter } = await import("./sbt.flights.js");
const { sbtLinkPricing, mapSbtToManualBooking } = await import("../services/sbtManualLink.js");
const { resetInvoiceToCache } = await import("../services/sbtInvoiceTo.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = "69679a7628330a58d29f2254";
const CUSTOMER = oid();
const CUST_WS = oid(); // a customer company's workspace
const HOUSE_TEST = oid(); // HOUSE staff, no "SBT real bookings" → test mode
const HOUSE_REAL = oid(); // HOUSE staff WITH "SBT real bookings"
const EMP = oid(); // customer employee, self-booking
const L1 = oid(); // customer requester
const L2 = oid(); // the request's assigned booker (approver / travel desk)
const OPS = oid(); // Plumtrips Ops, Admin Queue WRITE, no real-bookings flag
const DEMO = oid();

type Who = { user: mongoose.Types.ObjectId; ws: string; roles?: string[]; demo?: boolean };
const WHO = {
  houseTest: { user: HOUSE_TEST, ws: HOUSE, roles: ["EMPLOYEE"] },
  houseReal: { user: HOUSE_REAL, ws: HOUSE, roles: ["EMPLOYEE"] },
  employee: { user: EMP, ws: String(CUST_WS), roles: ["CUSTOMER"] },
  booker: { user: L2, ws: String(CUST_WS), roles: ["CUSTOMER"] },
  ops: { user: OPS, ws: String(CUST_WS), roles: ["EMPLOYEE"] },
  // the same Ops user working the admin queue (staff-direct routes) from HOUSE
  opsDesk: { user: OPS, ws: HOUSE, roles: ["EMPLOYEE"] },
  demo: { user: DEMO, ws: String(CUST_WS), roles: ["CUSTOMER"], demo: true },
} satisfies Record<string, Who>;

const as = (r: request.Test, w: Who) =>
  r.set("x-test-user", JSON.stringify({
    _id: String(w.user), id: String(w.user), sub: String(w.user), email: `${w.user}@test`, roles: w.roles || ["CUSTOMER"],
    ...(w.demo ? { isDemoUser: true } : {}),
  })).set("x-test-ws", w.ws);

const permRow = (userId: mongoose.Types.ObjectId, modules: Record<string, unknown>) => ({
  userId: String(userId), email: `${userId}@test`, workspaceId: HOUSE, universe: "STAFF",
  level: { code: "L2", name: "L2", designation: "" }, status: "active", source: "manual",
  grantedBy: "test", grantedAt: new Date(), modules,
});
const used = async (ws: string | mongoose.Types.ObjectId) =>
  ((await col("customerworkspaces").findOne({ _id: new mongoose.Types.ObjectId(String(ws)) })) as any).sbtOfficialBooking.used;
const sign = (o: string, p: string) => createHmac("sha256", "rzp_test_secret").update(`${o}|${p}`).digest("hex");
const supplierWrites = () => tbo.ticketLCC.mock.calls.length + tbo.bookFlight.mock.calls.length + tbo.ticketFlight.mock.calls.length;

/* ── fares: OB ₹12,000 DEL→BOM, IB ₹6,000 BOM→DEL; LCC or GDS per ResultIndex ── */
let lccByRi: Record<string, boolean> = {};
const FARE: Record<string, number> = { OB: 12000, IB: 6000, SR: 15000 };
let seq = 0;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-round-trip-test"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtpayments", "sbtssrsnapshots", "sbtbookings",
    "sbtwalletledgers", "sbtmulticitytraces", "sbtrequests", "travelbookings", "userpermissions", "sbtconfigs"]) {
    await col(c).deleteMany({});
  }
  resetInvoiceToCache();
  const house = new mongoose.Types.ObjectId(HOUSE);
  await col("users").insertMany([
    { _id: HOUSE_TEST, email: "t@plumtrips.test", sbtEnabled: true, workspaceId: house, roles: ["EMPLOYEE"] },
    { _id: HOUSE_REAL, email: "r@plumtrips.test", sbtEnabled: true, workspaceId: house, roles: ["EMPLOYEE"] },
    { _id: OPS, email: "ops@plumtrips.test", sbtEnabled: true, workspaceId: house, roles: ["EMPLOYEE"] },
    { _id: EMP, email: "emp@cust.test", customerId: CUSTOMER, sbtEnabled: true, sbtRole: null, roles: ["CUSTOMER"] },
    { _id: L1, email: "tara@cust.test", name: "Tara Venkat", customerId: CUSTOMER, sbtEnabled: true, sbtRole: "L1", roles: ["CUSTOMER"] },
    { _id: L2, email: "l2@cust.test", customerId: CUSTOMER, sbtEnabled: true, sbtRole: "L2", roles: ["CUSTOMER"] },
    { _id: DEMO, email: "demo@cust.test", customerId: CUSTOMER, sbtEnabled: true, roles: ["CUSTOMER"] },
  ] as any[]);
  await col("userpermissions").insertMany([
    permRow(HOUSE_REAL, { sbtRealBookings: { access: "FULL", scope: "OWN" } }),
    permRow(OPS, { adminQueue: { access: "WRITE", scope: "ALL" } }),
  ] as any[]);
  await col("customerworkspaces").insertMany([
    { _id: house, status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
    { _id: CUST_WS, status: "ACTIVE", customerId: CUSTOMER, sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
  ] as any[]);
  for (const m of [...Object.values(tbo), ...Object.values(rzp), mail.sendMail]) (m as any).mockReset();
  lccByRi = {};
  tbo.releasePNR.mockResolvedValue({});
  tbo.getBookingDetails.mockResolvedValue(null);
  mail.sendMail.mockResolvedValue({});
  tbo.getFareQuote.mockImplementation(async (b: any) => ({
    Response: { ResponseStatus: 1, TraceId: b.TraceId, Results: {
      ResultIndex: b.ResultIndex, IsLCC: lccByRi[b.ResultIndex] !== false,
      Fare: { PublishedFare: FARE[b.ResultIndex] ?? 12000, OfferedFare: (FARE[b.ResultIndex] ?? 12000) - 500 } } },
  }));
  // Seats: OB offers 12A (DEL→BOM, ₹500); IB offers 20C (BOM→DEL, ₹300).
  tbo.getSSR.mockImplementation(async (b: any) => ({ Response: { ResponseStatus: 1, SeatDynamic: [{ SegmentSeat: [{ RowSeats: [{ Seats: [
    b.ResultIndex === "IB"
      ? { Code: "20C", Price: 300, Origin: "BOM", Destination: "DEL" }
      : { Code: "12A", Price: 500, Origin: "DEL", Destination: "BOM" },
  ] }] }] }] } }));
  tbo.ticketLCC.mockImplementation(async (p: any) => ({
    Response: { ResponseStatus: 1, TraceId: p.TraceId, Response: { BookingId: 700000 + (++seq), PNR: `LCC${seq}`,
      FlightItinerary: { Passenger: [{ Ticket: { TicketId: 900 + seq } }] } } },
  }));
  tbo.bookFlight.mockImplementation(async () => ({ Response: { ResponseStatus: 1, Response: { PNR: `GDS${++seq}`, BookingId: 550000 + seq } } }));
  tbo.ticketFlight.mockImplementation(async (p: any) => ({ Response: { ResponseStatus: 1, Response: { PNR: p.PNR, BookingId: p.BookingId,
    FlightItinerary: { Passenger: [{ Ticket: { TicketId: 800 + (++seq) } }] } } } }));
  rzp.createRazorpayOrder.mockImplementation(async (paise: number) => ({ id: `order_${++seq}`, amount: paise, currency: "INR" }));
  rzp.refundRazorpayPayment.mockImplementation(async (_p: string, amt: number) => ({ id: `rfnd_${++seq}`, amount: amt }));
});

/* ── helpers ── */
type Air = "LCC" | "GDS";
/** Return flights (ResultIndex IB) come from their own one-way search: T2. */
const traceOf = (ri: string) => (ri === "IB" ? "T2" : "T1");
/** The TraceId's Search just ran: checkout refuses a TBO session over 12 min
 *  old, and only a Search records when one started (services/sbtSessionAge.ts). */
async function searched(...traceIds: string[]) {
  const { recordSupplierSearch } = await import("../services/sbtSessionAge.js");
  await recordSupplierSearch("FLIGHT", traceIds, new Date());
}

async function quote(w: Who, ri: string, air: Air) {
  lccByRi[ri] = air === "LCC";
  await searched(traceOf(ri));
  const fq = await as(request(app).post("/api/sbt/flights/farequote"), w).send({ TraceId: traceOf(ri), ResultIndex: ri });
  expect(fq.status).toBe(200);
  await as(request(app).post("/api/sbt/flights/ssr"), w).send({ TraceId: traceOf(ri), ResultIndex: ri });
  return fq.body.Response.Results.quoteId as string;
}
const seat = (code: string, price: number, o: string, d: string) =>
  ({ SegmentSeat: [{ RowSeats: [{ Seats: [{ Code: code, Price: price, Origin: o, Destination: d }] }] }] });
type PaxOpts = { second?: boolean; seats?: unknown[] };
const pax = (o: PaxOpts = {}) => [
  { Title: "Ms", FirstName: "Meera", LastName: "Kapadia", PaxType: 1, IsLeadPax: true, Gender: 2, ContactNo: "9876543210",
    ...(o.seats?.length ? { SeatDynamic: o.seats } : {}) },
  ...(o.second ? [{ Title: "Mr", FirstName: "Rohan", LastName: "Kapadia", PaxType: 1, IsLeadPax: false, Gender: 1, ContactNo: "" }] : []),
];
const obSave = (extra: Record<string, unknown> = {}) => ({
  origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
  departureTime: "2027-01-10T06:00:00", arrivalTime: "2027-01-10T08:00:00",
  airlineCode: "AI", airlineName: "Air India", flightNumber: "2709", baseFare: 1, taxes: 0, totalFare: 1, extras: 0,
  passengers: [{ firstName: "Meera", lastName: "Kapadia", paxType: "adult", isLead: true }],
  ...extra,
});
const ibSave = {
  origin: { code: "BOM", city: "Mumbai" }, destination: { code: "DEL", city: "Delhi" },
  departureTime: "2027-01-14T19:05:00", arrivalTime: "2027-01-14T21:40:00",
  airlineCode: "AI", airlineName: "Air India", flightNumber: "2617",
};

type TripOpts = { mode?: "official" | "personal"; pax?: PaxOpts; save?: Record<string, unknown>; body?: Record<string, unknown> };
/** What the booking page sends for a split round trip. */
async function roundTrip(w: Who, ob: Air, ib: Air, o: TripOpts = {}) {
  const q1 = await quote(w, "OB", ob);
  const q2 = await quote(w, "IB", ib);
  const passengers = pax(o.pax);
  return as(request(app).post("/api/sbt/flights/checkout"), w).send({
    kind: ob === "LCC" ? "FLIGHT_LCC" : "FLIGHT_GDS", mode: o.mode || "official", quoteIds: [q1, q2],
    request: {
      TraceId: "T1", ResultIndex: "OB", Passengers: passengers, isLCC: ob === "LCC",
      isReturn: true, returnResultIndex: "IB", returnTraceId: "T2", returnPassengers: passengers,
      returnIsLCC: ib === "LCC", returnAirlineCode: "AI", returnOriginCode: "BOM", returnDestinationCode: "DEL",
    },
    save: { ...obSave(o.save), returnLeg: ibSave },
    ...(o.body || {}),
  });
}
async function oneWay(w: Who, air: Air, o: TripOpts = {}) {
  const q = await quote(w, "OB", air);
  return as(request(app).post("/api/sbt/flights/checkout"), w).send({
    kind: air === "LCC" ? "FLIGHT_LCC" : "FLIGHT_GDS", mode: o.mode || "official", quoteIds: [q],
    request: { TraceId: "T1", ResultIndex: "OB", Passengers: pax(o.pax), isLCC: air === "LCC" },
    save: obSave(o.save),
    ...(o.body || {}),
  });
}
async function pay(w: Who, c: any) {
  const pid = `pay_${c.orderId}`;
  rzp.fetchRazorpayPayment.mockResolvedValueOnce({ id: pid, order_id: c.orderId, amount: c.amount, currency: "INR", status: "captured" });
  return as(request(app).post(`/api/sbt/flights/checkout/${c.checkoutId}/pay`), w).send({
    razorpay_order_id: c.orderId, razorpay_payment_id: pid, razorpay_signature: sign(c.orderId, pid),
  });
}
const bookings = async () => (await col("sbtbookings").find({}).sort({ legIndex: 1, createdAt: 1 }).toArray()) as any[];

/** Both legs saved: own PNRs, linked, outbound first, each with its own share. */
async function expectBothLegs(r: request.Response, shares: [number, number] = [12000, 6000]) {
  expect(r.body.status).toBe("TICKETED");
  const [ob, ib] = await bookings();
  expect(ob && ib).toBeTruthy();
  expect(ob.pnr).not.toBe(ib.pnr);
  expect(ob.multiCityGroupId).toBe(ib.multiCityGroupId);
  expect([ob.legIndex, ib.legIndex, ob.legCount]).toEqual([0, 1, 2]);
  expect([ob.tripType, ib.tripType]).toEqual(["RETURN", "RETURN"]);
  expect([ob.origin.code, ob.destination.code, ib.origin.code, ib.destination.code]).toEqual(["DEL", "BOM", "BOM", "DEL"]);
  expect(ib.flightNumber).toBe("2617");
  expect([ob.totalFare, ib.totalFare]).toEqual(shares);
  // Auto Manual Booking: priced from its own booking row.
  expect([sbtLinkPricing(ob).quotedPrice, sbtLinkPricing(ib).quotedPrice]).toEqual(shares);
  // The confirmation page reads the return PNR from the checkout result.
  expect(r.body.result.returnPnr).toBe(ib.pnr);
  expect(r.body.result.legs.map((l: any) => l.pnr)).toEqual([ob.pnr, ib.pnr]);
  return [ob, ib];
}

/* ═════════════════════ booker types × one-way / round trip ═════════════════════ */

describe("a. Plumtrips HOUSE staff", () => {
  it("test mode, one-way: simulated — no supplier call, nothing charged", async () => {
    const r = await oneWay(WHO.houseTest, "GDS");
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.isTest).toBe(true);
    expect(supplierWrites()).toBe(0);
    expect(await used(HOUSE)).toBe(0);
    const [b] = await bookings();
    expect(b.pnr).toMatch(/^TEST-/);
  });

  it("test mode, round trip: BOTH legs simulated, zero supplier calls, nothing charged", async () => {
    const r = await roundTrip(WHO.houseTest, "GDS", "GDS");
    const [ob, ib] = await expectBothLegs(r);
    expect(r.body.isTest).toBe(true);
    expect(ob.pnr).toMatch(/^TEST-/);
    expect(ib.pnr).toMatch(/^TEST-/);
    expect(supplierWrites()).toBe(0);
    expect(await used(HOUSE)).toBe(0);
    expect(rzp.createRazorpayOrder).not.toHaveBeenCalled();
  });

  it("real bookings, one-way: one GDS ticket, wallet charged", async () => {
    const r = await oneWay(WHO.houseReal, "GDS");
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.isTest).toBeUndefined();
    expect([tbo.bookFlight.mock.calls.length, tbo.ticketFlight.mock.calls.length]).toEqual([1, 1]);
    expect(await used(HOUSE)).toBe(12000);
  });

  it("real bookings, GDS/GDS round trip: Book → Ticket twice, two PNRs, both charged", async () => {
    const r = await roundTrip(WHO.houseReal, "GDS", "GDS");
    const [ob, ib] = await expectBothLegs(r);
    expect([tbo.bookFlight.mock.calls.length, tbo.ticketFlight.mock.calls.length]).toEqual([2, 2]);
    expect(tbo.bookFlight.mock.calls.map((c: any) => c[0].ResultIndex)).toEqual(["OB", "IB"]);
    expect([ob.pnr, ib.pnr]).toEqual([expect.stringMatching(/^GDS/), expect.stringMatching(/^GDS/)]);
    expect(await used(HOUSE)).toBe(18000);
  });
});

describe("b. customer employee self-booking (company wallet)", () => {
  it("one-way: real, wallet debited once", async () => {
    const r = await oneWay(WHO.employee, "LCC");
    expect(r.body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(await used(CUST_WS)).toBe(12000);
    expect(await col("sbtwalletledgers").countDocuments({ type: "DEBIT" })).toBe(1);
  });

  it("GDS/GDS round trip: both legs ticketed; one wallet debit for the whole trip", async () => {
    const r = await roundTrip(WHO.employee, "GDS", "GDS");
    await expectBothLegs(r);
    // Client portal Travel Documents list one mirror row per flight: both directions show.
    await new Promise((res) => setTimeout(res, 50));
    const mirrors = (await col("travelbookings").find({}).toArray()) as any[];
    expect(mirrors.map((m) => `${m.origin?.code ?? m.origin}-${m.destination?.code ?? m.destination}`).length).toBe(2);
    // Auto Manual Booking per direction: its own PNR (web check-in uses it), price and flight.
    const [ob, ib] = await bookings();
    const ctx = { customerId: String(CUSTOMER), user: null, via: "AUTO" as const };
    const [mbOb, mbIb] = [mapSbtToManualBooking("SBTBooking", ob, ctx), mapSbtToManualBooking("SBTBooking", ib, ctx)];
    expect([mbOb.supplierPNR, mbIb.supplierPNR]).toEqual([ob.pnr, ib.pnr]);
    expect([mbOb.pricingLocked.quotedPrice, mbIb.pricingLocked.quotedPrice]).toEqual([12000, 6000]);
    expect([mbOb.itinerary.legs[0].flightNo, mbIb.itinerary.legs[0].flightNo]).toEqual(["2709", "2617"]);
    expect([mbOb.sbtLink.legIndex, mbIb.sbtLink.legIndex]).toEqual([0, 1]);
    expect(mbOb.sbtLink.multiCityGroupId).toBe(mbIb.sbtLink.multiCityGroupId);
    expect(await used(CUST_WS)).toBe(18000);
    expect(await col("sbtwalletledgers").countDocuments({ type: "DEBIT" })).toBe(1);
  });
});

describe("c. paying personally by card (Razorpay), with Invoice-to", () => {
  beforeEach(async () => {
    await col("sbtconfigs").updateOne({ key: "global" }, { $set: { invoiceToEnabled: true } }, { upsert: true });
    resetInvoiceToCache();
  });
  const invoiceTo = { kind: "INDIVIDUAL", name: "Meera Kapadia", address: { line1: "7 Sample Lane", city: "Kolkata", pincode: "700001" }, state: "West Bengal" };

  it("one-way: order for the server price, booked after payment, billed to the chosen name", async () => {
    const c = await oneWay(WHO.employee, "LCC", { mode: "personal", body: { invoiceTo } });
    expect(c.status).toBe(200);
    expect(c.body.serverAmount).toBe(12000);
    const r = await pay(WHO.employee, c.body);
    expect(r.body.status).toBe("TICKETED");
    const [b] = await bookings();
    expect(b.billTo?.legalName || b.billTo?.name).toBe("Meera Kapadia");
  });

  it("LCC→GDS round trip: one order for both legs; two bookings (the second never overwrites the first)", async () => {
    const c = await roundTrip(WHO.employee, "LCC", "GDS", { mode: "personal", body: { invoiceTo } });
    expect(c.body.serverAmount).toBe(18000);
    expect(rzp.createRazorpayOrder).toHaveBeenCalledTimes(1);
    const r = await pay(WHO.employee, c.body);
    const [ob, ib] = await expectBothLegs(r);
    expect(ob.razorpayOrderId).toBe(c.body.orderId);
    expect(ib.razorpayOrderId).toBe(c.body.orderId);
    expect([ob.billTo?.legalName || ob.billTo?.name, ib.billTo?.legalName || ib.billTo?.name]).toEqual(["Meera Kapadia", "Meera Kapadia"]);
    expect(rzp.refundRazorpayPayment).not.toHaveBeenCalled();
  });
});

describe("d. booking an approval request (the L1's assigned booker)", () => {
  let REQ: mongoose.Types.ObjectId;
  beforeEach(async () => {
    REQ = oid();
    await col("sbtrequests").insertOne({
      _id: REQ, workspaceId: CUST_WS, customerId: CUSTOMER, requesterId: L1, assignedBookerId: L2, type: "flight",
      searchParams: { origin: "DEL", destination: "BOM", departDate: "2027-01-10" },
      status: "PENDING", bookingId: null, hotelBookingId: null, requestedAt: new Date(),
      passengerDetails: [{ firstName: "Tara", lastName: "Venkat", gender: "Female", paxType: "adult" }],
      contactDetails: { email: "tara@cust.test", phone: "9876543210" },
    } as any);
  });
  const reqState = async () => (await col("sbtrequests").findOne({ _id: REQ })) as any;

  it("one-way: booked for the requester; the request moves to BOOKED", async () => {
    const r = await oneWay(WHO.booker, "GDS", { save: { sbtRequestId: String(REQ) } });
    expect(r.body.status).toBe("TICKETED");
    const [b] = await bookings();
    expect(String(b.userId)).toBe(String(L1));
    expect((await reqState()).status).toBe("BOOKED");
  });

  it("round trip: both legs belong to the requester and the request; request BOOKED once", async () => {
    const r = await roundTrip(WHO.booker, "GDS", "LCC", { save: { sbtRequestId: String(REQ) } });
    const [ob, ib] = await expectBothLegs(r);
    expect([String(ob.userId), String(ib.userId)]).toEqual([String(L1), String(L1)]);
    expect([String(ob.sbtRequestId), String(ib.sbtRequestId)]).toEqual([String(REQ), String(REQ)]);
    expect(r.body.isTest).toBeUndefined();
    expect((await reqState()).status).toBe("BOOKED");
    expect(await used(CUST_WS)).toBe(18000);
  });
});

describe("e. Plumtrips Ops booking for a customer", () => {
  it("one-way through checkout in the customer's workspace: real, even without the real-bookings flag", async () => {
    const r = await oneWay(WHO.ops, "LCC");
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.isTest).toBeUndefined();
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(await used(CUST_WS)).toBe(12000);
  });

  it("round trip through checkout: real, both legs", async () => {
    const r = await roundTrip(WHO.ops, "GDS", "GDS");
    await expectBothLegs(r);
    expect(supplierWrites()).toBe(4);
    expect(await used(CUST_WS)).toBe(18000);
  });

  it("the direct staff routes refuse a split return before any money (/ticket-lcc and /book)", async () => {
    const q1 = await quote(WHO.opsDesk, "OB", "LCC");
    const q2 = await quote(WHO.opsDesk, "IB", "LCC");
    const body = { TraceId: "T1", ResultIndex: "OB", Passengers: pax(), quoteIds: [q1, q2], paymentMode: "official",
      isReturn: true, returnResultIndex: "IB", returnPassengers: pax() };
    for (const route of ["ticket-lcc", "book"]) {
      const r = await as(request(app).post(`/api/sbt/flights/${route}`), WHO.opsDesk).send(body);
      expect(r.status).toBe(400);
      expect(r.body.code).toBe("RETURN_USE_CHECKOUT");
    }
    expect(supplierWrites()).toBe(0);
    expect(await used(HOUSE)).toBe(0);
    expect(await col("sbtwalletledgers").countDocuments({})).toBe(0);
  });

  it("a direct one-way still books (staff route unchanged)", async () => {
    const q = await quote(WHO.opsDesk, "OB", "LCC");
    const r = await as(request(app).post("/api/sbt/flights/ticket-lcc"), WHO.opsDesk)
      .send({ TraceId: "T1", ResultIndex: "OB", Passengers: pax(), quoteIds: [q], paymentMode: "official" });
    expect(r.status).toBe(200);
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
  });
});

describe("f. Demo users — always simulated", () => {
  it("one-way: no supplier call, no wallet", async () => {
    const r = await oneWay(WHO.demo, "GDS");
    expect(r.status).toBe(200);
    expect(supplierWrites()).toBe(0);
    expect(await used(CUST_WS)).toBe(0);
  });

  it("round trip: both legs simulated, no supplier call, no wallet", async () => {
    const r = await roundTrip(WHO.demo, "GDS", "LCC");
    expect(r.body.status).toBe("TICKETED");
    expect(supplierWrites()).toBe(0);
    expect(await used(CUST_WS)).toBe(0);
    expect(r.body.result.legs).toHaveLength(2);
    expect(r.body.result.returnPnr).toBeTruthy();
    expect(r.body.result.returnPnr).not.toBe(r.body.result.pnr);
  });
});

/* ═════════════════════ airline combinations ═════════════════════ */

describe("every airline mix books both directions on its own route", () => {
  const cases: Array<[Air, Air, { lcc: number; book: number; ticket: number }]> = [
    ["LCC", "LCC", { lcc: 2, book: 0, ticket: 0 }],
    ["LCC", "GDS", { lcc: 1, book: 1, ticket: 1 }],
    ["GDS", "LCC", { lcc: 1, book: 1, ticket: 1 }],
    ["GDS", "GDS", { lcc: 0, book: 2, ticket: 2 }],
  ];
  for (const [ob, ib, calls] of cases) {
    it(`${ob} → ${ib}: two tickets, own PNRs, own amounts`, async () => {
      const r = await roundTrip(WHO.employee, ob, ib);
      const [b0, b1] = await expectBothLegs(r);
      expect({ lcc: tbo.ticketLCC.mock.calls.length, book: tbo.bookFlight.mock.calls.length, ticket: tbo.ticketFlight.mock.calls.length }).toEqual(calls);
      expect(b0.pnr).toMatch(ob === "LCC" ? /^LCC/ : /^GDS/);
      expect(b1.pnr).toMatch(ib === "LCC" ? /^LCC/ : /^GDS/);
      expect([b0.isLCC, b1.isLCC]).toEqual([ob === "LCC", ib === "LCC"]);
      // each leg's supplier call carries its own ResultIndex
      const lccRis = tbo.ticketLCC.mock.calls.map((c: any) => c[0].ResultIndex);
      const gdsRis = tbo.bookFlight.mock.calls.map((c: any) => c[0].ResultIndex);
      expect([...lccRis, ...gdsRis].sort()).toEqual(["IB", "OB"]);
      // …and its OWN TraceId: the return never rides on the outbound's search.
      const traceByRi = Object.fromEntries([...tbo.ticketLCC.mock.calls, ...tbo.bookFlight.mock.calls]
        .map((c: any) => [c[0].ResultIndex, c[0].TraceId]));
      expect(traceByRi).toEqual({ OB: "T1", IB: "T2" });
      expect([b0.traceId, b1.traceId]).toEqual(["T1", "T2"]);
      expect(await used(CUST_WS)).toBe(18000);
    });
  }

  it("the return leg's LCC / GDS type comes from its fare quote, not the browser", async () => {
    const q1 = await quote(WHO.employee, "OB", "GDS");
    const q2 = await quote(WHO.employee, "IB", "LCC");
    const r = await as(request(app).post("/api/sbt/flights/checkout"), WHO.employee).send({
      kind: "FLIGHT_GDS", mode: "official", quoteIds: [q1, q2],
      request: { TraceId: "T1", ResultIndex: "OB", Passengers: pax(), isReturn: true, returnResultIndex: "IB",
        returnTraceId: "T2", returnPassengers: pax(), returnIsLCC: false },
      save: { ...obSave(), returnLeg: ibSave },
    });
    await expectBothLegs(r);
    expect(tbo.ticketLCC.mock.calls.map((c: any) => c[0].ResultIndex)).toEqual(["IB"]);
  });

  it("an older page (no returnLeg, no returnIsLCC): still both legs, return route reversed", async () => {
    const q1 = await quote(WHO.employee, "OB", "LCC");
    const q2 = await quote(WHO.employee, "IB", "LCC");
    const r = await as(request(app).post("/api/sbt/flights/checkout"), WHO.employee).send({
      kind: "FLIGHT_LCC", mode: "official", quoteIds: [q1, q2],
      request: { TraceId: "T1", ResultIndex: "OB", Passengers: pax(), isReturn: true, returnResultIndex: "IB",
        returnTraceId: "T2", returnPassengers: pax() },
      save: obSave(),
    });
    expect(r.body.status).toBe("TICKETED");
    const [ob, ib] = await bookings();
    expect([ob.totalFare, ib.totalFare]).toEqual([12000, 6000]);
    expect([ib.origin.code, ib.destination.code]).toEqual(["BOM", "DEL"]);
  });
});

/* ═════════════════════ add-ons per leg ═════════════════════ */

describe("each direction carries its own add-ons", () => {
  it("LCC/LCC with a seat each way: each booking records its own seat in extras and amount", async () => {
    const seats = [seat("12A", 500, "DEL", "BOM"), seat("20C", 300, "BOM", "DEL")];
    const r = await roundTrip(WHO.employee, "LCC", "LCC", { pax: { seats } });
    const [ob, ib] = await expectBothLegs(r, [12500, 6300]);
    expect([ob.extras, ib.extras]).toEqual([500, 300]);
    expect(await used(CUST_WS)).toBe(18800);
  });

  it("a seat priced on a GDS return leg is refused before money (the GDS Book never carries it)", async () => {
    const seats = [seat("20C", 300, "BOM", "DEL")];
    const r = await roundTrip(WHO.employee, "LCC", "GDS", { pax: { seats } });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("ADDONS_NOT_BOOKABLE");
    expect(supplierWrites()).toBe(0);
    expect(await used(CUST_WS)).toBe(0);
  });
});

/* ═════════════════════ failures ═════════════════════ */

describe("failures: never a half-paid trip", () => {
  it("return fails (GDS Book rejected): outbound kept, return share refunded, Ops alerted", async () => {
    tbo.bookFlight
      .mockImplementationOnce(async () => ({ Response: { ResponseStatus: 1, Response: { PNR: "OBPNR", BookingId: 551 } } }))
      .mockImplementationOnce(async () => ({ Response: { ResponseStatus: 2, Error: { ErrorMessage: "No seats" } } }));
    const r = await roundTrip(WHO.employee, "GDS", "GDS");
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.result.partialRefundAmount).toBe(6000);
    const all = await bookings();
    expect(all).toHaveLength(1);
    expect(all[0].pnr).toBe("OBPNR");
    expect(all[0].totalFare).toBe(12000);
    expect(await used(CUST_WS)).toBe(12000);
    const subjects = mail.sendMail.mock.calls.map((c: any) => String(c[0]?.subject || ""));
    expect(subjects).toContainEqual(expect.stringContaining("Return not booked for OBPNR, Meera Kapadia, AI2617 BOM→DEL"));
  });

  it("return fails on a card payment: the return share goes back to the card", async () => {
    tbo.ticketLCC
      .mockImplementationOnce(async () => ({ Response: { ResponseStatus: 1, Response: { PNR: "OBPNR", BookingId: 1 } } }))
      .mockResolvedValueOnce({ Response: { ResponseStatus: 2, Error: { ErrorMessage: "IB failed" } } });
    const c = await roundTrip(WHO.employee, "LCC", "LCC", { mode: "personal" });
    const r = await pay(WHO.employee, c.body);
    expect(r.body.status).toBe("TICKETED");
    expect(rzp.refundRazorpayPayment).toHaveBeenCalledWith(`pay_${c.body.orderId}`, 600000, expect.any(Object));
    expect(await bookings()).toHaveLength(1);
  });

  it("outbound fails: nothing booked, the return is never attempted, full refund", async () => {
    tbo.bookFlight.mockImplementationOnce(async () => ({ Response: { ResponseStatus: 2, Error: { ErrorMessage: "Fare gone" } } }));
    const r = await roundTrip(WHO.employee, "GDS", "LCC");
    expect(r.body.status).toBe("REFUNDED");
    expect(tbo.ticketLCC).not.toHaveBeenCalled();
    expect(await bookings()).toHaveLength(0);
    expect(await used(CUST_WS)).toBe(0);
  });

  it("return outcome unknown (supplier timeout): NEEDS_OPS, the return is never refunded blind", async () => {
    tbo.ticketLCC.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const r = await roundTrip(WHO.employee, "GDS", "LCC");
    expect(r.body.status).toBe("NEEDS_OPS");
    expect(await bookings()).toHaveLength(1);
    expect(await used(CUST_WS)).toBe(18000);
    expect(mail.sendMail).toHaveBeenCalled();
  });
});

/* ═════════════════════ passengers ═════════════════════ */

describe("passengers", () => {
  it("2 passengers, the non-lead with no phone: both legs book (non-lead travels on the lead's number)", async () => {
    const r = await roundTrip(WHO.employee, "GDS", "LCC", { pax: { second: true } });
    await expectBothLegs(r);
    expect(tbo.bookFlight.mock.calls[0][0].Passengers).toHaveLength(2);
    expect(tbo.ticketLCC.mock.calls[0][0].Passengers).toHaveLength(2);
  });

  it("a bad return passenger list is refused before any money", async () => {
    const q1 = await quote(WHO.employee, "OB", "GDS");
    const q2 = await quote(WHO.employee, "IB", "GDS");
    const bad = pax().map((p) => ({ ...p, ContactNo: "12" }));
    const r = await as(request(app).post("/api/sbt/flights/checkout"), WHO.employee).send({
      kind: "FLIGHT_GDS", mode: "official", quoteIds: [q1, q2],
      request: { TraceId: "T1", ResultIndex: "OB", Passengers: pax(), isReturn: true, returnResultIndex: "IB",
        returnTraceId: "T2", returnPassengers: bad, returnIsLCC: false },
      save: { ...obSave(), returnLeg: ibSave },
    });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("PASSENGER_DETAILS_INVALID");
    expect(supplierWrites()).toBe(0);
    expect(await used(CUST_WS)).toBe(0);
  });
});

/* ═════════════════════ unchanged paths ═════════════════════ */

describe("special return, one-way and multi-city keep their path", () => {
  it("LCC special return: ONE ticket for the combined fare (both directions on one PNR)", async () => {
    const q = await quote(WHO.employee, "SR", "LCC");
    const r = await as(request(app).post("/api/sbt/flights/checkout"), WHO.employee).send({
      kind: "FLIGHT_LCC", mode: "official", quoteIds: [q],
      request: { TraceId: "T1", ResultIndex: "SR", Passengers: pax(), isReturn: true, isSpecialReturn: true },
      save: obSave(),
    });
    expect(r.body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(tbo.ticketLCC.mock.calls[0][0].ResultIndex).toBe("SR");
    const all = await bookings();
    expect(all).toHaveLength(1);
    expect(all[0].tripType).toBeUndefined();
    expect(all[0].totalFare).toBe(15000);
  });

  it("GDS special return: ONE Book + Ticket for the combined fare", async () => {
    const q = await quote(WHO.employee, "SR", "GDS");
    const r = await as(request(app).post("/api/sbt/flights/checkout"), WHO.employee).send({
      kind: "FLIGHT_GDS", mode: "official", quoteIds: [q],
      request: { TraceId: "T1", ResultIndex: "SR", Passengers: pax(), isReturn: true, isSpecialReturn: true },
      save: obSave(),
    });
    expect(r.body.status).toBe("TICKETED");
    expect([tbo.bookFlight.mock.calls.length, tbo.ticketFlight.mock.calls.length]).toEqual([1, 1]);
    expect(tbo.bookFlight.mock.calls[0][0].ResultIndex).toBe("SR");
    expect(await bookings()).toHaveLength(1);
  });

  it("one-way GDS: one Book + Ticket, no group", async () => {
    const r = await oneWay(WHO.employee, "GDS");
    expect(r.body.status).toBe("TICKETED");
    const all = await bookings();
    expect(all).toHaveLength(1);
    expect(all[0].multiCityGroupId).toBeUndefined();
    expect(all[0].totalFare).toBe(12000);
  });

  it("multi-city: legs keep their shape; no round-trip type", async () => {
    const q1 = await quote(WHO.employee, "OB", "LCC");
    const q2 = await quote(WHO.employee, "IB", "LCC");
    const r = await as(request(app).post("/api/sbt/flights/checkout"), WHO.employee).send({
      kind: "FLIGHT_MULTI", mode: "official", quoteIds: [q1, q2],
      request: { legs: [
        { isLCC: true, request: { TraceId: "T1", ResultIndex: "OB", Passengers: pax() } },
        { isLCC: true, request: { TraceId: "T1", ResultIndex: "IB", Passengers: pax() } },
      ] },
      save: { common: { passengers: obSave().passengers }, legs: [obSave(), { ...obSave(), ...ibSave }] },
    });
    expect(r.body.status).toBe("TICKETED");
    const all = await bookings();
    expect(all).toHaveLength(2);
    expect(all.map((b) => b.tripType)).toEqual([undefined, undefined]);
    expect(r.body.result.returnPnr || "").toBe("");
    expect(r.body.result.tripType).toBeUndefined();
  });
});

/* ═════════════════════ each leg sends TBO only its own add-ons ═════════════════════
 * Incident 2026-12-12 (checkout 6b1d2b7b…c727): both legs were sent both
 * directions' meals; the return's ticket carried the outbound's "NoMeal" →
 * TBO "Invalid Meal Data" → the retry found the TraceId expired. Pages before
 * the fix still send that shape, so the server sorts the add-ons per leg. */

describe("each leg sends TBO only its own add-ons", () => {
  // DEL→BOM is AI 2709 (outbound), BOM→DEL is AI 2617 (return) — obSave / ibSave.
  const nm = (fn: string, o: string, d: string, code = "NoMeal", price = 0) =>
    ({ Code: code, Description: 2, AirlineCode: "AI", FlightNumber: fn, WayType: 2, Quantity: 1, Price: price, Currency: "INR", Origin: o, Destination: d });
  const OB_NOMEAL = nm("2709", "DEL", "BOM");
  const IB_NOMEAL = nm("2617", "BOM", "DEL");
  // Fictional passenger.
  const traveller = (extra: Record<string, unknown> = {}) => [{
    Title: "Mr", FirstName: "Kabir", LastName: "Sandbox", PaxType: 1, IsLeadPax: true, Gender: 1, ContactNo: "9000000001", ...extra,
  }];
  /** A split round trip with its own passenger list per direction. */
  async function trip(w: Who, ob: Air, ib: Air, obPax: unknown[], ibPax: unknown[]) {
    const q1 = await quote(w, "OB", ob);
    const q2 = await quote(w, "IB", ib);
    return as(request(app).post("/api/sbt/flights/checkout"), w).send({
      kind: ob === "LCC" ? "FLIGHT_LCC" : "FLIGHT_GDS", mode: "official", quoteIds: [q1, q2],
      request: {
        TraceId: "T1", ResultIndex: "OB", Passengers: obPax, isLCC: ob === "LCC",
        isReturn: true, returnResultIndex: "IB", returnTraceId: "T2", returnPassengers: ibPax,
        returnIsLCC: ib === "LCC", returnAirlineCode: "AI", returnOriginCode: "BOM", returnDestinationCode: "DEL",
      },
      save: { ...obSave({ passengers: [{ firstName: "Kabir", lastName: "Sandbox", paxType: "adult", isLead: true }] }), returnLeg: ibSave },
    });
  }
  const ticketCall = (ri: string) => tbo.ticketLCC.mock.calls.map((c: any) => c[0]).find((p: any) => p.ResultIndex === ri);
  const meals = (p: any) => (p?.Passengers?.[0]?.MealDynamic || []).map((m: any) => `${m.FlightNumber}:${m.Code}`);

  it("no-meal LCC/LCC, the incident's shape (both meals on both legs): each Ticket carries only its own NoMeal", async () => {
    const both = traveller({ MealDynamic: [OB_NOMEAL, IB_NOMEAL] });
    const r = await trip(WHO.employee, "LCC", "LCC", both, both);
    await expectBothLegs(r);
    const ob = ticketCall("OB");
    const ib = ticketCall("IB");
    expect(meals(ob)).toEqual(["2709:NoMeal"]);
    expect(meals(ib)).toEqual(["2617:NoMeal"]);
    // Each leg tells ticketLCC its own flight (its NoMeal placeholder is built from it).
    expect(ob.legFlight).toMatchObject({ flightNumber: "2709", origin: "DEL", destination: "BOM" });
    expect(ib.legFlight).toMatchObject({ flightNumber: "2617", origin: "BOM", destination: "DEL" });
    // …and the real placeholder rule, given exactly what leg 2 was sent, picks leg 2's flight.
    const { noMealRefFor, ownFlightOf } = await vi.importActual<any>("../services/tbo.flight.service.js");
    expect(noMealRefFor(ib.Passengers[0].MealDynamic, ownFlightOf(ib)).FlightNumber).toBe("2617");
    expect(await used(CUST_WS)).toBe(18000);
  });

  it("no-meal LCC/LCC, the fixed page's shape (own list per leg): unchanged — own NoMeal each", async () => {
    const r = await trip(WHO.employee, "LCC", "LCC",
      traveller({ MealDynamic: [OB_NOMEAL] }), traveller({ MealDynamic: [IB_NOMEAL] }));
    await expectBothLegs(r);
    expect(meals(ticketCall("OB"))).toEqual(["2709:NoMeal"]);
    expect(meals(ticketCall("IB"))).toEqual(["2617:NoMeal"]);
  });

  it("a paid meal on both legs: each Ticket carries its own meal; charged once each; each booking records its own", async () => {
    // TBO offers VGML ₹300 on DEL→BOM and ₹250 on BOM→DEL.
    tbo.getSSR.mockImplementation(async (b: any) => ({ Response: { ResponseStatus: 1, MealDynamic: [[
      b.ResultIndex === "IB" ? nm("2617", "BOM", "DEL", "VGML", 250) : nm("2709", "DEL", "BOM", "VGML", 300),
    ]] } }));
    const both = traveller({ MealDynamic: [nm("2709", "DEL", "BOM", "VGML", 300), nm("2617", "BOM", "DEL", "VGML", 250)] });
    const r = await trip(WHO.employee, "LCC", "LCC", both, both);
    const [obB, ibB] = await expectBothLegs(r, [12300, 6250]);
    expect(meals(ticketCall("OB"))).toEqual(["2709:VGML"]);
    expect(meals(ticketCall("IB"))).toEqual(["2617:VGML"]);
    expect([obB.extras, ibB.extras]).toEqual([300, 250]);
    expect(await used(CUST_WS)).toBe(18550);
  });

  it("LCC/GDS: the LCC outbound carries only its own NoMeal; the GDS return Book carries no add-ons", async () => {
    const both = traveller({ MealDynamic: [OB_NOMEAL, IB_NOMEAL] });
    const r = await trip(WHO.employee, "LCC", "GDS", both, both);
    await expectBothLegs(r);
    expect(meals(ticketCall("OB"))).toEqual(["2709:NoMeal"]);
    const book = tbo.bookFlight.mock.calls.map((c: any) => c[0]).find((p: any) => p.ResultIndex === "IB");
    expect(book.Passengers[0].MealDynamic).toBeUndefined();
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
  });

  it("GDS/LCC: the GDS outbound Book carries no add-ons; the LCC return carries only its own NoMeal", async () => {
    const both = traveller({ MealDynamic: [OB_NOMEAL, IB_NOMEAL] });
    const r = await trip(WHO.employee, "GDS", "LCC", both, both);
    await expectBothLegs(r);
    const book = tbo.bookFlight.mock.calls.map((c: any) => c[0]).find((p: any) => p.ResultIndex === "OB");
    expect(book.Passengers[0].MealDynamic).toBeUndefined();
    expect(meals(ticketCall("IB"))).toEqual(["2617:NoMeal"]);
    expect(ticketCall("IB").legFlight).toMatchObject({ flightNumber: "2617", origin: "BOM", destination: "DEL" });
  });

  it("a paid seat for the GDS return, sent on the LCC outbound's list, is still refused before money", async () => {
    const both = traveller({ SeatDynamic: [seat("20C", 300, "BOM", "DEL")] });
    const r = await trip(WHO.employee, "LCC", "GDS", both, both);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("ADDONS_NOT_BOOKABLE");
    expect(supplierWrites()).toBe(0);
    expect(await used(CUST_WS)).toBe(0);
  });

  it("multi-city: the first flight's seat (sent on every leg by older pages) goes only to the first leg; charged once", async () => {
    const q1 = await quote(WHO.employee, "OB", "LCC");
    const q2 = await quote(WHO.employee, "IB", "LCC");
    const withSeat = traveller({ SeatDynamic: [seat("12A", 500, "DEL", "BOM")], MealDynamic: [OB_NOMEAL] });
    const r = await as(request(app).post("/api/sbt/flights/checkout"), WHO.employee).send({
      kind: "FLIGHT_MULTI", mode: "official", quoteIds: [q1, q2],
      request: { legs: [
        { isLCC: true, request: { TraceId: "T1", ResultIndex: "OB", Passengers: withSeat } },
        { isLCC: true, request: { TraceId: "T1", ResultIndex: "IB", Passengers: withSeat } },
      ] },
      save: { common: { passengers: obSave().passengers }, legs: [obSave(), { ...obSave(), ...ibSave }] },
    });
    expect(r.body.status).toBe("TICKETED");
    const l1 = ticketCall("OB");
    const l2 = ticketCall("IB");
    expect(l1.Passengers[0].SeatDynamic[0].SegmentSeat[0].RowSeats[0].Seats[0].Code).toBe("12A");
    expect(meals(l1)).toEqual(["2709:NoMeal"]);
    expect(l2.Passengers[0].SeatDynamic).toBeUndefined();
    expect(l2.Passengers[0].MealDynamic).toBeUndefined();
    expect(l2.legFlight).toMatchObject({ flightNumber: "2617", origin: "BOM", destination: "DEL" });
    expect(await used(CUST_WS)).toBe(18500);
  });
});

/* ═════════════════════ round trip = two one-way searches ═════════════════════ */
/*
 * TBO ends a TraceId once a booking is made on it, so a return booked on the
 * outbound's TraceId was lost after payment (incident 2026-12-12). Each
 * direction of a domestic round trip now comes from its own one-way search,
 * with its own TraceId, and checkout refuses a split return on one TraceId.
 */
describe("round trip = two one-way searches, two TraceIds", () => {
  const flight = (o: string, d: string) => ({
    ResultIndex: `${o}${d}`, IsLCC: true, Source: 6,
    Fare: { Currency: "INR", BaseFare: 4000, Tax: 1000, PublishedFare: 5000, OfferedFare: 4800 },
    Segments: [[{ Airline: { AirlineCode: "AI", FlightNumber: "101" },
      Origin: { Airport: { AirportCode: o, CountryCode: "" } }, Destination: { Airport: { AirportCode: d, CountryCode: "" } } }]],
  });
  let split = true; // what TBO answers to a JourneyType 2 search
  beforeEach(() => {
    split = true;
    tbo.searchFlights.mockReset();
    tbo.searchFlights.mockImplementation(async (p: any) => ({
      Response: {
        ResponseStatus: 1, TraceId: `TR-${p.origin}${p.destination}-JT${p.JourneyType}`,
        Results: p.JourneyType === 2
          ? (split ? [[flight(p.origin, p.destination)], [flight(p.destination, p.origin)]] : [[flight(p.origin, p.destination)]])
          : [[flight(p.origin, p.destination)]],
      },
    }));
  });
  const search = (body: Record<string, unknown>) => as(request(app).post("/api/sbt/flights/search"), WHO.employee).send({
    adults: 1, children: 0, infants: 0, cabinClass: 2, departDate: "2027-01-10", returnDate: "2027-01-14", ...body,
  });
  const calls = () => tbo.searchFlights.mock.calls.map((c: any) => `${c[0].origin}-${c[0].destination} ${c[0].departDate} JT${c[0].JourneyType}`);

  it("domestic round trip: two one-way searches in parallel, each direction its own TraceId", async () => {
    const r = await search({ origin: "DEL", destination: "BOM", JourneyType: 2, splitReturn: true, originCountry: "IN", destCountry: "IN" });
    expect(r.status).toBe(200);
    expect(calls().sort()).toEqual(["BOM-DEL 2027-01-14 JT1", "DEL-BOM 2027-01-10 JT1"]);
    const res = r.body.Response;
    expect(res.Results.map((l: any[]) => l.map((f) => f.ResultIndex))).toEqual([["DELBOM"], ["BOMDEL"]]);
    expect(res.TraceId).toBe("TR-DELBOM-JT1");
    expect(res.ReturnTraceId).toBe("TR-BOMDEL-JT1");
    expect(res.TraceId).not.toBe(res.ReturnTraceId);
    // Selling price only: no net fare reaches the browser.
    for (const f of res.Results.flat()) {
      expect(f.Fare.OfferedFare).toBe(f.Fare.PublishedFare);
      expect(f.Fare._netOfferedFare).toBeUndefined();
    }
  });

  it("a page from before the update (no splitReturn) is told to reload at search time, before any TBO call", async () => {
    const r = await search({ origin: "DEL", destination: "BOM", JourneyType: 2, originCountry: "IN", destCountry: "IN" });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("APP_UPDATED");
    expect(r.body.error).toMatch(/Plumbox has been updated\. Please reload/);
    expect(calls()).toEqual([]);
  });

  it("an older page's international return still searches (one combined fare, one TraceId)", async () => {
    split = false;
    const r = await search({ origin: "DEL", destination: "DXB", JourneyType: 2, originCountry: "IN", destCountry: "AE" });
    expect(r.status).toBe(200);
    expect(calls()).toEqual(["DEL-DXB 2027-01-10 JT2"]);
  });

  it("Special Return (JourneyType 5) is unchanged: one search, one ticket", async () => {
    const r = await search({ origin: "DEL", destination: "BOM", JourneyType: 5, originCountry: "IN", destCountry: "IN" });
    expect(r.status).toBe(200);
    expect(calls()).toEqual(["DEL-BOM 2027-01-10 JT5"]);
  });

  it("international return (one combined fare) keeps JourneyType 2: one ticket, one TraceId", async () => {
    split = false;
    const r = await search({ origin: "DEL", destination: "DXB", JourneyType: 2, splitReturn: true, originCountry: "IN", destCountry: "AE" });
    expect(r.status).toBe(200);
    expect(calls()).toEqual(["DEL-DXB 2027-01-10 JT2"]);
    expect(r.body.Response.Results).toHaveLength(1);
    expect(r.body.Response.ReturnTraceId).toBeUndefined();
  });

  it("international return answered as two lists: the return list comes from its own one-way search", async () => {
    const r = await search({ origin: "DEL", destination: "DXB", JourneyType: 2, splitReturn: true, originCountry: "IN", destCountry: "AE" });
    expect(r.status).toBe(200);
    expect(calls()).toEqual(["DEL-DXB 2027-01-10 JT2", "DXB-DEL 2027-01-14 JT1"]);
    expect(r.body.Response.TraceId).toBe("TR-DELDXB-JT2");
    expect(r.body.Response.ReturnTraceId).toBe("TR-DXBDEL-JT1");
  });

  it("one-way search unchanged: one JourneyType 1 search", async () => {
    const r = await search({ origin: "DEL", destination: "BOM", JourneyType: 1, returnDate: undefined });
    expect(r.status).toBe(200);
    expect(calls()).toEqual(["DEL-BOM 2027-01-10 JT1"]);
  });

  it("multi-city search unchanged: one one-way search per leg", async () => {
    const r = await as(request(app).post("/api/sbt/flights/search-multi-city"), WHO.employee).send({ legs: [
      { Origin: "DEL", Destination: "BOM", departDate: "2027-01-10", adults: 1 },
      { Origin: "BOM", Destination: "BLR", departDate: "2027-01-12", adults: 1 },
    ] });
    expect(r.status).toBe(200);
    expect(calls().sort()).toEqual(["BOM-BLR 2027-01-12 JT1", "DEL-BOM 2027-01-10 JT1"]);
    expect(r.body.legs.map((l: any) => l.traceId)).toEqual(["TR-DELBOM-JT1", "TR-BOMBLR-JT1"]);
  });

  for (const [label, returnTraceId] of [["the outbound's TraceId", "T1"], ["no return TraceId", undefined]] as const) {
    it(`checkout refuses a split return on ${label}, before any money`, async () => {
      const q1 = await quote(WHO.employee, "OB", "LCC");
      const q2 = await quote(WHO.employee, "IB", "LCC");
      const r = await as(request(app).post("/api/sbt/flights/checkout"), WHO.employee).send({
        kind: "FLIGHT_LCC", mode: "official", quoteIds: [q1, q2],
        request: { TraceId: "T1", ResultIndex: "OB", Passengers: pax(), isLCC: true, isReturn: true, returnResultIndex: "IB",
          ...(returnTraceId ? { returnTraceId } : {}), returnPassengers: pax(), returnIsLCC: true },
        save: { ...obSave(), returnLeg: ibSave },
      });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe("RETURN_SEARCH_OUTDATED");
      expect(supplierWrites()).toBe(0);
      expect(await used(CUST_WS)).toBe(0);
      expect(await bookings()).toHaveLength(0);
    });
  }
});
