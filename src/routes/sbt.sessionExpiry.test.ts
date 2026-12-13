// apps/backend/src/routes/sbt.sessionExpiry.test.ts
//
// Booking fix A (2026-12-14): never take money for a booking whose TBO session
// has expired or is about to.
//
// Flights: each TraceId's Search time is stored (models/SBTSupplierSearch.ts)
//   and copied onto its quote at FareQuote. Checkout refuses 410 FARE_EXPIRED
//   when any leg is over 12 min from its Search: before the wallet reservation,
//   before the Razorpay order, before TBO.
// Hotels: a BookingCode's search time lives in Mongo, not in an in-memory Map,
//   so a restart or another App Runner instance still knows it. Checkout checks
//   the quote's copy (40 min) before money; /prebook and /book read Mongo too.
//
// Real: flights + hotels routers, services/sbtFulfil + sbtPaymentGate +
//   sbtSessionAge, the real searchFlights (fetch stubbed), models, in-memory Mongo.
// Stubbed: auth / workspace (headers), TBO flight calls after Search, hotel TBO
//   over fetch, Razorpay network calls, mail.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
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
vi.mock("../services/tbo.auth.service.js", async (orig) => ({ ...(await orig<any>()), getTBOToken: async () => "tok" }));
vi.mock("../services/tbo.hotel.shared.js", async (orig) => ({ ...(await orig<any>()), hotelAuthHeader: () => "Basic test" }));
vi.mock("../services/tbo.session.helper.js", () => ({
  withTBOSessionRetry: async (fn: (t: string) => Promise<unknown>) => fn("tok"),
}));
vi.mock("../jobs/static-data-refresh.js", () => ({
  resolveCityCodeAgainstCatalog: () => null,
  resolveCityCode: () => null,
  TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));
vi.mock("../jobs/deferred-status-check.js", async (orig) => ({ ...(await orig<any>()), runDeferredStatusCheck: async () => {} }));

const tbo = vi.hoisted(() => ({
  getFareQuote: vi.fn(),
  getSSR: vi.fn(),
  ticketLCC: vi.fn(),
  bookFlight: vi.fn(),
  ticketFlight: vi.fn(),
  releasePNR: vi.fn(async () => ({})),
  getBookingDetails: vi.fn(async () => null),
}));
// searchFlights stays REAL: it is what records the Search time.
vi.mock("../services/tbo.flight.service.js", async (orig) => ({ ...(await orig<any>()), ...tbo }));
const hotelSvc = vi.hoisted(() => ({ generateHotelVoucher: vi.fn(), getBookingDetail: vi.fn(async () => null) }));
vi.mock("../services/tbo.hotel.service.js", async (orig) => ({ ...(await orig<any>()), ...hotelSvc }));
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

/* TBO over fetch: flight Search (real searchFlights) and every hotel call. */
const HOTEL_ROOM = {
  Name: ["Deluxe"], BookingCode: "BC1", TotalFare: 10000, TotalTax: 1200, NetAmount: 10000,
  DayRates: [[{ BasePrice: 4400 }, { BasePrice: 4400 }]], MealType: "Room_Only", IsRefundable: true,
};
const hotelBody = (code = "BC1") => ({ Status: { Code: 200 }, HotelResult: [{ HotelCode: "H1", Currency: "INR", Rooms: [{ ...HOTEL_ROOM, BookingCode: code }] }] });
let calls: string[] = [];
let seq = 0;
let searchTraceId = "T-SEARCH";
function stubFetch() {
  vi.stubGlobal("fetch", async (url: any, init?: any) => {
    const u = String(url);
    calls.push(u);
    // Flight Search (has JourneyType); the hotel search URL ends in /Search too.
    if (/\/Search$/.test(u) && /JourneyType/.test(String(init?.body || ""))) {
      return new Response(JSON.stringify({ Response: { ResponseStatus: 1, TraceId: searchTraceId, Results: [[]] } }), { status: 200 });
    }
    if (/\/book\/?$/i.test(u)) {
      return new Response(JSON.stringify({ BookResult: {
        ResponseStatus: 1, BookingId: 5550000 + (++seq), ConfirmationNo: `CNF${seq}`, BookingRefNo: `REF${seq}`,
        HotelBookingStatus: "Confirmed", Status: 1, IsVoucherBooking: true, VoucherStatus: true,
      } }), { status: 200 });
    }
    const code = JSON.parse(String(init?.body || "{}"))?.BookingCode || "BC1";
    if (/PreBook/i.test(u)) return new Response(JSON.stringify({ ResponseStatus: 1, ...hotelBody(code), ValidationInfo: {} }), { status: 200 });
    return new Response(JSON.stringify(hotelBody()), { status: 200 });
  });
}
const hotelBookCalls = () => calls.filter((u) => /\/book\/?$/i.test(u));

const { default: flightsRouter } = await import("./sbt.flights.js");
const { default: hotelsRouter } = await import("./sbt.hotels.js");
const flightSvc = await import("../services/tbo.flight.service.js");
const session = await import("../services/sbtSessionAge.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const BOOKER = oid();
const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

const as = (r: request.Test, userId = BOOKER, ws: string = String(WS)) =>
  r.set("x-test-user", JSON.stringify({ _id: String(userId), id: String(userId), sub: String(userId), email: "u@test", roles: ["CUSTOMER"] }))
    .set("x-test-ws", ws);
const spend = async () => ((await col("customerworkspaces").findOne({ _id: WS })) as any).sbtOfficialBooking.used;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-session-expiry-test"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
  await mongoose.model("SBTSupplierSearch").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtpayments", "sbtssrsnapshots", "sbtbookings",
    "sbthotelbookings", "sbtwalletledgers", "sbtmulticitytraces", "sbtsuppliersearches", "travelbookings", "userpermissions"]) {
    await col(c).deleteMany({});
  }
  await col("users").insertOne({ _id: BOOKER, email: "booker@test", sbtEnabled: true, sbtRole: null } as any);
  await col("customerworkspaces").insertOne({
    _id: WS, status: "ACTIVE", customerId: oid(),
    sbtOfficialBooking: { enabled: true, creditLimit: 100000, used: 0 },
  } as any);
  for (const m of [...Object.values(tbo), ...Object.values(rzp), ...Object.values(hotelSvc), mail.sendMail]) (m as any).mockReset();
  tbo.releasePNR.mockResolvedValue({});
  tbo.getBookingDetails.mockResolvedValue(null);
  hotelSvc.getBookingDetail.mockResolvedValue(null);
  mail.sendMail.mockResolvedValue({});
  tbo.getFareQuote.mockImplementation(async (body: any) => ({
    Response: { ResponseStatus: 1, TraceId: body.TraceId,
      Results: { ResultIndex: body.ResultIndex, IsLCC: true, Fare: { PublishedFare: 6000, OfferedFare: 5800 } } },
  }));
  tbo.getSSR.mockResolvedValue({ Response: { ResponseStatus: 1 } });
  tbo.ticketLCC.mockImplementation(async (p: any) => ({
    Response: { ResponseStatus: 1, TraceId: p.TraceId, Response: { BookingId: 700000 + (++seq), PNR: `PNR${seq}`,
      FlightItinerary: { Passenger: [{ Ticket: { TicketId: 900 + seq } }] } } },
  }));
  rzp.createRazorpayOrder.mockImplementation(async (paise: number) => ({ id: `order_${++seq}`, amount: paise, currency: "INR" }));
  calls = [];
  stubFetch();
});
afterEach(() => vi.unstubAllGlobals());

/* ── flights ── */

/** A Search for this TraceId ran `ageMs` ago (as the real searchFlights records it). */
const searchedAgo = (traceId: string, ageMs: number) => session.recordSupplierSearch("FLIGHT", [traceId], ago(ageMs));

async function quote(traceId: string, ri: string) {
  const fq = await as(request(app).post("/api/sbt/flights/farequote")).send({ TraceId: traceId, ResultIndex: ri });
  expect(fq.status).toBe(200);
  return { quoteId: fq.body.Response.Results.quoteId as string, sessionAgeMs: fq.body.sessionAgeMs };
}
const pax = () => [{ FirstName: "Asha", LastName: "Rao", PaxType: 1, IsLeadPax: true, Gender: 2, ContactNo: "9876543210" }];
const saveInfo = (extra: Record<string, unknown> = {}) => ({
  origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
  departureTime: "2027-01-10T06:00:00", arrivalTime: "2027-01-10T08:00:00",
  airlineCode: "6E", airlineName: "IndiGo", flightNumber: "101", baseFare: 1, taxes: 0, totalFare: 1,
  passengers: [{ firstName: "Asha", lastName: "Rao", paxType: "adult", isLead: true }],
  ...extra,
});
const oneWay = (q: string, mode: "official" | "personal") =>
  as(request(app).post("/api/sbt/flights/checkout")).send({
    kind: "FLIGHT_LCC", mode, quoteIds: [q],
    request: { TraceId: "T1", ResultIndex: "OB", Passengers: pax(), isLCC: true },
    save: saveInfo(),
  });
const roundTrip = (q1: string, q2: string) =>
  as(request(app).post("/api/sbt/flights/checkout")).send({
    kind: "FLIGHT_LCC", mode: "official", quoteIds: [q1, q2],
    request: {
      TraceId: "T1", ResultIndex: "OB", Passengers: pax(), isLCC: true,
      isReturn: true, returnResultIndex: "IB", returnTraceId: "T2", returnPassengers: pax(),
      returnIsLCC: true, returnAirlineCode: "6E", returnOriginCode: "BOM", returnDestinationCode: "DEL",
    },
    save: {
      ...saveInfo(),
      returnLeg: { origin: { code: "BOM", city: "Mumbai" }, destination: { code: "DEL", city: "Delhi" },
        departureTime: "2027-01-14T19:05:00", arrivalTime: "2027-01-14T21:10:00", airlineCode: "6E", airlineName: "IndiGo", flightNumber: "202" },
    },
  });

/** Refused before money: no payment row, no wallet spend or ledger, no Razorpay order, no TBO booking. */
async function expectNothingCharged() {
  expect(await col("sbtpayments").countDocuments({})).toBe(0);
  expect(await col("sbtwalletledgers").countDocuments({})).toBe(0);
  expect(await spend()).toBe(0);
  expect(rzp.createRazorpayOrder).not.toHaveBeenCalled();
  expect(tbo.ticketLCC).not.toHaveBeenCalled();
  expect(tbo.bookFlight).not.toHaveBeenCalled();
}
const EXPIRED_TEXT = "Fares have expired. Please search again; nothing has been charged.";

describe("flights — the Search time travels with the quote", () => {
  it("the real searchFlights records the reply's TraceId; FareQuote copies the time onto the quote", async () => {
    searchTraceId = "T-REAL";
    const t0 = Date.now();
    await flightSvc.searchFlights({ origin: "DEL", destination: "BOM", departDate: "2027-01-10" });
    const at = await session.searchedAtOf("FLIGHT", "T-REAL");
    expect(at).not.toBeNull();
    expect(at!.getTime()).toBeGreaterThanOrEqual(t0 - 5);
    expect(at!.getTime()).toBeLessThanOrEqual(Date.now());

    const q = await quote("T-REAL", "OB");
    const stored: any = await col("sbtquotes").findOne({ quoteId: q.quoteId });
    expect(new Date(stored.searchedAt).getTime()).toBe(at!.getTime());
    expect(q.sessionAgeMs).toBeGreaterThanOrEqual(0);
    expect(q.sessionAgeMs).toBeLessThan(5000);
  });

  it("FareQuote reports the session age from the Search, not from itself", async () => {
    await searchedAgo("T1", 5 * MIN);
    const q = await quote("T1", "OB");
    expect(q.sessionAgeMs).toBeGreaterThanOrEqual(5 * MIN);
    expect(q.sessionAgeMs).toBeLessThan(5 * MIN + 5000);
  });
});

describe("flights — checkout refuses an expired TBO session before any money", () => {
  it("fresh (11 min): wallet checkout books", async () => {
    await searchedAgo("T1", 11 * MIN);
    const { quoteId } = await quote("T1", "OB");
    const r = await oneWay(quoteId, "official");
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(await spend()).toBe(6000);
  });

  it("expired (13 min): wallet checkout → 410 FARE_EXPIRED, nothing charged", async () => {
    await searchedAgo("T1", 13 * MIN);
    const { quoteId } = await quote("T1", "OB");
    const r = await oneWay(quoteId, "official");
    expect(r.status).toBe(410);
    expect(r.body).toEqual({ code: "FARE_EXPIRED", error: EXPIRED_TEXT });
    await expectNothingCharged();
  });

  it("expired: card checkout → 410, no Razorpay order is created", async () => {
    await searchedAgo("T1", 13 * MIN);
    const { quoteId } = await quote("T1", "OB");
    const r = await oneWay(quoteId, "personal");
    expect(r.status).toBe(410);
    expect(r.body.code).toBe("FARE_EXPIRED");
    await expectNothingCharged();
  });

  it("fresh at quote time, expired by checkout: the Search time decides, not the quote's", async () => {
    await searchedAgo("T1", 10 * MIN);
    const { quoteId } = await quote("T1", "OB");
    // The traveller lingers: 3 more minutes pass before paying.
    await col("sbtquotes").updateOne({ quoteId }, { $set: { searchedAt: ago(13 * MIN) } });
    const r = await oneWay(quoteId, "official");
    expect(r.status).toBe(410);
    await expectNothingCharged();
  });

  it("no Search time known for the TraceId (e.g. searched before this release) → refused, nothing charged", async () => {
    const { quoteId } = await quote("T-UNKNOWN", "OB");
    expect((await col("sbtquotes").findOne({ quoteId }) as any).searchedAt).toBeUndefined();
    const r = await oneWay(quoteId, "official");
    expect(r.status).toBe(410);
    await expectNothingCharged();
  });

  it("round trip, two TraceIds: both fresh → both legs booked", async () => {
    await searchedAgo("T1", 4 * MIN);
    await searchedAgo("T2", 4 * MIN);
    const ob = await quote("T1", "OB");
    const ib = await quote("T2", "IB");
    const r = await roundTrip(ob.quoteId, ib.quoteId);
    expect(r.status).toBe(200);
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(2);
  });

  it("round trip: the return's TraceId expired, the outbound's fresh → 410, nothing charged", async () => {
    await searchedAgo("T1", 4 * MIN);
    await searchedAgo("T2", 13 * MIN);
    const ob = await quote("T1", "OB");
    const ib = await quote("T2", "IB");
    const r = await roundTrip(ob.quoteId, ib.quoteId);
    expect(r.status).toBe(410);
    expect(r.body.error).toBe(EXPIRED_TEXT);
    await expectNothingCharged();
  });

  it("round trip: the outbound's TraceId expired, the return's fresh → 410, nothing charged", async () => {
    await searchedAgo("T1", 13 * MIN);
    await searchedAgo("T2", 1 * MIN);
    const ob = await quote("T1", "OB");
    const ib = await quote("T2", "IB");
    const r = await roundTrip(ob.quoteId, ib.quoteId);
    expect(r.status).toBe(410);
    await expectNothingCharged();
  });
});

/* ── hotels ── */

const hotelSearch = { HotelCodes: ["H1"], CheckIn: "2027-01-10", CheckOut: "2027-01-12", Rooms: [{ Adults: 1, Children: 0 }], CountryCode: "IN" };
const guests = [{ Title: "Ms", FirstName: "Lata", LastName: "Iyer", PaxType: 1, LeadPassenger: true, Phone: "9876543210", Email: "lata.iyer@example.com" }];
const bookRequest = (code = "BC1") => ({ BookingCode: code, GuestNationality: "IN", destinationCountryCode: "IN", HotelRoomsDetails: [{ Guests: guests }] });
const hotelSave = { hotelName: "Hotel One", checkIn: "2027-01-10", checkOut: "2027-01-12", totalFare: 1 };
const prebook = (code = "BC1") =>
  as(request(app).post("/api/sbt/hotels/prebook")).send({ BookingCode: code, searchPrice: 11000, countryCode: "IN" });
const hotelCheckout = (quoteId: string, code = "BC1", mode: "official" | "personal" = "official") =>
  as(request(app).post("/api/sbt/hotels/checkout")).send({ kind: "HOTEL_BOOK", mode, quoteId, request: bookRequest(code), save: hotelSave });
const HOTEL_EXPIRED_TEXT = "Your search session has expired. Please search again; nothing has been charged.";

describe("hotels — BookingCode times live in Mongo, checked at checkout before money", () => {
  it("search → PreBook → checkout, all fresh: booked, and the quote carries the search time", async () => {
    expect((await as(request(app).post("/api/sbt/hotels/search")).send(hotelSearch)).status).toBe(200);
    expect(await session.searchedAtOf("HOTEL", "BC1")).not.toBeNull();
    const pb = await prebook();
    expect(pb.status).toBe(200);
    expect((await col("sbtquotes").findOne({ quoteId: pb.body.quoteId }) as any).searchedAt).toBeTruthy();
    const r = await hotelCheckout(pb.body.quoteId);
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    expect(hotelBookCalls()).toHaveLength(1);
    expect(await spend()).toBeGreaterThan(0);
  });

  it("expired by checkout (41 min since the search): 410, no wallet, no Razorpay order, no TBO Book", async () => {
    await as(request(app).post("/api/sbt/hotels/search")).send(hotelSearch);
    const pb = await prebook();
    expect(pb.status).toBe(200);
    // 41 minutes pass between the search and paying.
    await col("sbtquotes").updateOne({ quoteId: pb.body.quoteId }, { $set: { searchedAt: ago(41 * MIN) } });
    await col("sbtsuppliersearches").updateMany({}, { $set: { searchedAt: ago(41 * MIN) } });
    for (const mode of ["official", "personal"] as const) {
      const r = await hotelCheckout(pb.body.quoteId, "BC1", mode);
      expect(r.status).toBe(410);
      expect(r.body).toEqual({ code: "FARE_EXPIRED", error: HOTEL_EXPIRED_TEXT });
    }
    expect(await col("sbtpayments").countDocuments({})).toBe(0);
    expect(await spend()).toBe(0);
    expect(rzp.createRazorpayOrder).not.toHaveBeenCalled();
    expect(hotelBookCalls()).toEqual([]);
  });

  it("a quote without its own copy falls back to the BookingCode's Mongo time (fresh → OK, expired → 410)", async () => {
    await as(request(app).post("/api/sbt/hotels/search")).send(hotelSearch);
    const pb = await prebook();
    await col("sbtquotes").updateOne({ quoteId: pb.body.quoteId }, { $unset: { searchedAt: "" } });
    await col("sbtsuppliersearches").updateMany({}, { $set: { searchedAt: ago(45 * MIN) } });
    expect((await hotelCheckout(pb.body.quoteId)).status).toBe(410);
    await col("sbtsuppliersearches").updateMany({}, { $set: { searchedAt: ago(5 * MIN) } });
    expect((await hotelCheckout(pb.body.quoteId)).status).toBe(200);
  });

  it("restart / another instance: a search recorded elsewhere is honoured here; nothing is kept only in memory", async () => {
    // Another instance (or this one before a restart) ran the search: only
    // Mongo holds it. The old in-memory Map would have refused PreBook (410).
    await session.recordSupplierSearch("HOTEL", ["BC-OTHER"], ago(2 * MIN));
    const pb = await prebook("BC-OTHER");
    expect(pb.status).toBe(200);
    const r = await hotelCheckout(pb.body.quoteId, "BC-OTHER");
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");

    // And the reverse: a search THIS instance ran, then lost from Mongo, is not
    // remembered in memory: PreBook asks for a new search.
    await as(request(app).post("/api/sbt/hotels/search")).send(hotelSearch);
    await col("sbtsuppliersearches").deleteMany({ keys: "BC1" });
    const again = await prebook("BC1");
    expect(again.status).toBe(410);
    expect(again.body.code).toBe("SESSION_EXPIRED_RESEARCH_REQUIRED");
  });

  it("PreBook itself still refuses a BookingCode over 40 min old", async () => {
    await session.recordSupplierSearch("HOTEL", ["BC-OLD"], ago(41 * MIN));
    const pb = await prebook("BC-OLD");
    expect(pb.status).toBe(410);
    expect(pb.body.code).toBe("SESSION_EXPIRED_RESEARCH_REQUIRED");
  });

  it("a booked BookingCode is spent: its session is cleared", async () => {
    await as(request(app).post("/api/sbt/hotels/search")).send(hotelSearch);
    const pb = await prebook();
    expect((await hotelCheckout(pb.body.quoteId)).status).toBe(200);
    expect(await session.searchedAtOf("HOTEL", "BC1")).toBeNull();
  });
});

describe("sessionExpired", () => {
  it("unknown or unparseable start is expired; the TTL boundary is inclusive", () => {
    const now = Date.now();
    expect(session.sessionExpired(null, session.FLIGHT_SESSION_TTL_MS, now)).toBe(true);
    expect(session.sessionExpired("not a date", session.FLIGHT_SESSION_TTL_MS, now)).toBe(true);
    expect(session.sessionExpired(new Date(now - 12 * MIN), session.FLIGHT_SESSION_TTL_MS, now)).toBe(false);
    expect(session.sessionExpired(new Date(now - 12 * MIN - 1), session.FLIGHT_SESSION_TTL_MS, now)).toBe(true);
    expect(session.sessionExpired(new Date(now - 40 * MIN), session.HOTEL_SESSION_TTL_MS, now)).toBe(false);
    expect(session.sessionExpired(new Date(now - 40 * MIN - 1), session.HOTEL_SESSION_TTL_MS, now)).toBe(true);
  });
});
