// apps/backend/src/routes/sbt.houseTestMode.test.ts
//
// HOUSE staff TEST mode (services/houseSbt.ts, utils/testSimulator.ts).
//
// Rule 1: test mode applies ONLY to a HOUSE self-booking through /checkout by a
//   user without the "sbtRealBookings" Access Console permission (a HOUSE
//   UserPermission row's modules.sbtRealBookings). A checkout for a CUSTOMER workspace, a request
//   booking, or the staff-direct routes are always real — same user.
// Rule 2: a SuperAdmin follows the same rule (test for their own HOUSE booking).
// Rule 3: cancel / reissue are simulated only when the BOOKING is a test one; a
//   real booking is cancelled / reissued for real whoever presses the button.
// Rule 4: isTest comes from the server's booking context, never the body.
// Safety net: TBO writes refuse inside a test fulfilment; never outside it.
//
// Real: flights + hotels routers, services/sbtFulfil + sbtPaymentGate +
//   houseSbt, utils/testSimulator, models, in-memory Mongo.
// Stubbed: requireAuth / requireWorkspace (headers), TBO flight service, TBO
//   hotel HTTP (fetch, recorded), Razorpay network calls, mail.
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
  cancelFlight: vi.fn(),
  ticketReissue: vi.fn(),
  getCancellationCharges: vi.fn(async () => ({ ok: false })),
}));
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

/* hotel TBO over fetch — every supplier call is recorded */
const HOTEL_ROOM = {
  Name: ["Deluxe"], BookingCode: "BC1", TotalFare: 10000, TotalTax: 1200, NetAmount: 10000,
  DayRates: [[{ BasePrice: 4400 }, { BasePrice: 4400 }]], MealType: "Room_Only", IsRefundable: true,
};
const hotelSearchBody = () => ({ Status: { Code: 200 }, HotelResult: [{ HotelCode: "H1", Currency: "INR", Rooms: [{ ...HOTEL_ROOM }] }] });
let hotelCalls: string[] = [];
let seq = 0;
function stubHotelFetch() {
  vi.stubGlobal("fetch", async (url: any, init?: any) => {
    const u = String(url);
    hotelCalls.push(u);
    if (/\/book\/?$/i.test(u)) {
      const body = JSON.parse(String(init?.body || "{}"));
      const hold = body.IsVoucherBooking === false;
      return new Response(JSON.stringify({ BookResult: {
        ResponseStatus: 1, BookingId: 5550000 + (++seq), ConfirmationNo: `CNF${seq}`, BookingRefNo: `REF${seq}`,
        HotelBookingStatus: "Confirmed", Status: 1, IsVoucherBooking: !hold, VoucherStatus: !hold,
      } }), { status: 200 });
    }
    if (/SendChangeRequest/i.test(u)) return new Response(JSON.stringify({ HotelChangeRequestResult: { ResponseStatus: 1, ChangeRequestId: 1 } }), { status: 200 });
    if (/PreBook/i.test(u)) return new Response(JSON.stringify({ ResponseStatus: 1, ...hotelSearchBody(), ValidationInfo: {} }), { status: 200 });
    return new Response(JSON.stringify(hotelSearchBody()), { status: 200 });
  });
}
const supplierHotelWrites = () => hotelCalls.filter((u) => /\/book\/?$|SendChangeRequest|GenerateVoucher/i.test(u));

const { default: flightsRouter } = await import("./sbt.flights.js");
const { default: hotelsRouter } = await import("./sbt.hotels.js");
const houseSbt = await import("../services/houseSbt.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = "69679a7628330a58d29f2254";
const CUST_WS = oid(); // a customer company's workspace
const OPS = oid(); // HOUSE ops / Travel Desk user, NO sbtRealBookings
const REAL = oid(); // HOUSE staff WITH sbtRealBookings
const SA = oid(); // a SuperAdmin, HOUSE, no sbtRealBookings
const OTHER = oid(); // another HOUSE employee

const as = (r: request.Test, userId: mongoose.Types.ObjectId, ws: string = HOUSE, roles: string[] = ["EMPLOYEE"]) =>
  r.set("x-test-user", JSON.stringify({ _id: String(userId), id: String(userId), sub: String(userId), email: `${userId}@test`, roles }))
    .set("x-test-ws", ws);

const permRow = (userId: mongoose.Types.ObjectId, real: boolean, workspaceId: string = HOUSE) => ({
  userId: String(userId), email: `${userId}@test`, workspaceId, universe: "STAFF",
  level: { code: "L2", name: "L2", designation: "" }, status: "active", source: "manual",
  grantedBy: "test", grantedAt: new Date(),
  modules: { sbtRealBookings: real ? { access: "FULL", scope: "OWN" } : { access: "NONE", scope: "NONE" } },
});

const used = async (ws: string | mongoose.Types.ObjectId) =>
  ((await col("customerworkspaces").findOne({ _id: new mongoose.Types.ObjectId(String(ws)) })) as any).sbtOfficialBooking.used;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-house-test-mode"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtpayments", "sbtssrsnapshots", "sbtbookings",
    "sbthotelbookings", "sbtwalletledgers", "sbtmulticitytraces", "sbtrequests", "travelbookings", "userpermissions"]) {
    await col(c).deleteMany({});
  }
  await col("users").insertMany([
    { _id: OPS, email: "ops@plumtrips.test", sbtEnabled: true, workspaceId: new mongoose.Types.ObjectId(HOUSE), roles: ["EMPLOYEE"] },
    { _id: REAL, email: "real@plumtrips.test", sbtEnabled: true, workspaceId: new mongoose.Types.ObjectId(HOUSE), roles: ["EMPLOYEE"] },
    { _id: SA, email: "sa@plumtrips.test", sbtEnabled: true, workspaceId: new mongoose.Types.ObjectId(HOUSE), roles: ["SUPERADMIN"] },
    { _id: OTHER, email: "other@plumtrips.test", sbtEnabled: true, workspaceId: new mongoose.Types.ObjectId(HOUSE), roles: ["EMPLOYEE"] },
  ] as any[]);
  // REAL holds the HOUSE "SBT real bookings" permission (routes/permissions.ts).
  await col("userpermissions").insertOne(permRow(REAL, true) as any);
  await col("customerworkspaces").insertMany([
    { _id: new mongoose.Types.ObjectId(HOUSE), status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
    { _id: CUST_WS, status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
  ] as any[]);
  for (const m of [...Object.values(tbo), ...Object.values(rzp), ...Object.values(hotelSvc), mail.sendMail]) (m as any).mockReset();
  hotelCalls = [];
  tbo.releasePNR.mockResolvedValue({});
  tbo.getBookingDetails.mockResolvedValue(null);
  tbo.getCancellationCharges.mockResolvedValue({ ok: false });
  hotelSvc.getBookingDetail.mockResolvedValue(null);
  mail.sendMail.mockResolvedValue({});
  tbo.getFareQuote.mockImplementation(async (b: any) => ({
    Response: { ResponseStatus: 1, TraceId: b.TraceId, Results: { ResultIndex: b.ResultIndex, IsLCC: true, Fare: { PublishedFare: 12000, OfferedFare: 11500 } } },
  }));
  tbo.getSSR.mockImplementation(async () => ({ Response: { ResponseStatus: 1 } }));
  tbo.ticketLCC.mockImplementation(async (p: any) => ({
    Response: { ResponseStatus: 1, TraceId: p.TraceId, Response: { BookingId: 700000 + (++seq), PNR: `PNR${seq}`,
      FlightItinerary: { Passenger: [{ Ticket: { TicketId: 900 + seq } }] } } },
  }));
  tbo.cancelFlight.mockResolvedValue({ Response: { ResponseStatus: 1, TicketCRInfo: [{ ChangeRequestId: 1, ChangeRequestStatus: 1 }] } });
  rzp.createRazorpayOrder.mockImplementation(async (paise: number) => ({ id: `order_${++seq}`, amount: paise, currency: "INR" }));
  stubHotelFetch();
});
afterEach(() => vi.unstubAllGlobals());

/* ── flight helpers ── */
/** The TraceId's Search just ran: checkout refuses a TBO session over 12 min
 *  old, and only a Search records when one started (services/sbtSessionAge.ts). */
async function searched(...traceIds: string[]) {
  const { recordSupplierSearch } = await import("../services/sbtSessionAge.js");
  await recordSupplierSearch("FLIGHT", traceIds, new Date());
}

async function quote(userId: mongoose.Types.ObjectId, ws: string = HOUSE, roles?: string[]) {
  await searched("T1");
  const fq = await as(request(app).post("/api/sbt/flights/farequote"), userId, ws, roles).send({ TraceId: "T1", ResultIndex: "RI-1" });
  expect(fq.status).toBe(200);
  await as(request(app).post("/api/sbt/flights/ssr"), userId, ws, roles).send({ TraceId: "T1", ResultIndex: "RI-1" });
  return fq.body.Response.Results.quoteId as string;
}
const saveInfo = {
  origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
  departureTime: "2027-01-10T06:00:00", arrivalTime: "2027-01-10T08:00:00",
  airlineCode: "6E", airlineName: "IndiGo", flightNumber: "101", baseFare: 1, taxes: 0, totalFare: 1,
  passengers: [{ firstName: "A", lastName: "B", paxType: "adult", isLead: true }],
};
const pax = [{ FirstName: "A", LastName: "B", PaxType: 1, IsLeadPax: true, Gender: 1, ContactNo: "9876543210" }];
const lccCheckout = (userId: mongoose.Types.ObjectId, q: string, mode: "official" | "personal", ws: string = HOUSE, extra: { save?: any; body?: any; roles?: string[] } = {}) =>
  as(request(app).post("/api/sbt/flights/checkout"), userId, ws, extra.roles).send({
    kind: "FLIGHT_LCC", mode, quoteIds: [q],
    request: { TraceId: "T1", ResultIndex: "RI-1", Passengers: pax },
    save: { ...saveInfo, ...(extra.save || {}) },
    ...(extra.body || {}),
  });

/* ═════════════════════════ Rule 1 ═════════════════════════ */

describe("rule 1 — test mode is a HOUSE self-booking through /checkout only", () => {
  it("ops user WITHOUT sbtRealBookings, self-booking for HOUSE → simulated: no TBO, no wallet, no card", async () => {
    const q = await quote(OPS);
    const r = await lccCheckout(OPS, q, "official");
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.isTest).toBe(true);
    // No supplier call at all.
    expect(tbo.ticketLCC).not.toHaveBeenCalled();
    expect(tbo.bookFlight).not.toHaveBeenCalled();
    expect(tbo.ticketFlight).not.toHaveBeenCalled();
    // No money moved: HOUSE wallet untouched, no ledger rows, no Razorpay order.
    expect(await used(HOUSE)).toBe(0);
    expect(await col("sbtwalletledgers").countDocuments({})).toBe(0);
    expect(rzp.createRazorpayOrder).not.toHaveBeenCalled();
    const pay: any = await col("sbtpayments").findOne({});
    expect(pay.isTest).toBe(true);
    expect(pay.walletMode).toBeUndefined();
    // Stored as a test booking with a TEST- reference.
    const b: any = await col("sbtbookings").findOne({});
    expect(b.isTest).toBe(true);
    expect(b.testSimulated).toBe(true);
    expect(b.pnr).toMatch(/^TEST-FLT-/);
    expect(b.manualBookingId).toBeUndefined();
  });

  it("the SAME ops user booking for a CUSTOMER workspace → real TBO ticket and real wallet debit", async () => {
    const q = await quote(OPS, String(CUST_WS));
    const r = await lccCheckout(OPS, q, "official", String(CUST_WS));
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.isTest).toBeUndefined();
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(await used(CUST_WS)).toBe(12000);
    expect(await col("sbtwalletledgers").countDocuments({ type: "DEBIT" })).toBe(1);
    const b: any = await col("sbtbookings").findOne({});
    expect(b.isTest).not.toBe(true);
    expect(b.testSimulated).not.toBe(true);
    expect(b.pnr).toMatch(/^PNR/);
  });

  it("personal (card) mode on HOUSE: still simulated — no Razorpay order, nothing charged", async () => {
    const q = await quote(OPS);
    const r = await lccCheckout(OPS, q, "personal");
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.orderId).toBeUndefined();
    expect(rzp.createRazorpayOrder).not.toHaveBeenCalled();
    expect(tbo.ticketLCC).not.toHaveBeenCalled();
  });

  it("a HOUSE user WITH sbtRealBookings → real", async () => {
    const q = await quote(REAL);
    const r = await lccCheckout(REAL, q, "official");
    expect(r.body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(await used(HOUSE)).toBe(12000);
  });

  it("the real-bookings permission switches the SAME user's HOUSE self-booking test → real → test", async () => {
    let q = await quote(OPS);
    expect((await lccCheckout(OPS, q, "official")).body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).not.toHaveBeenCalled();
    expect(await used(HOUSE)).toBe(0);

    await col("userpermissions").insertOne(permRow(OPS, true) as any); // switched ON
    q = await quote(OPS);
    expect((await lccCheckout(OPS, q, "official")).body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(await used(HOUSE)).toBe(12000);

    await col("userpermissions").updateOne({ userId: String(OPS) }, { $set: { "modules.sbtRealBookings": { access: "NONE", scope: "NONE" } } }); // OFF
    q = await quote(OPS);
    expect((await lccCheckout(OPS, q, "official")).body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1); // no new supplier call
    expect(await used(HOUSE)).toBe(12000);
    const rows = (await col("sbtbookings").find({ userId: OPS }).sort({ createdAt: 1 }).toArray()) as any[];
    expect(rows.map((b) => b.testSimulated === true)).toEqual([true, false, true]);
  });

  it("the permission only switches HOUSE self-bookings: OFF, a CUSTOMER booking is still real", async () => {
    const q = await quote(OPS, String(CUST_WS));
    const r = await lccCheckout(OPS, q, "official", String(CUST_WS));
    expect(r.body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(await used(CUST_WS)).toBe(12000);
  });

  it("a booking for an approval request is never a test booking, whoever books it", async () => {
    const reqId = oid();
    const req = { user: { _id: String(OPS) }, workspaceObjectId: new mongoose.Types.ObjectId(HOUSE) };
    expect(await houseSbt.isHouseTestCheckout(req, {})).toBe(true);
    expect(await houseSbt.isHouseTestCheckout(req, { requestId: String(reqId) })).toBe(false);
    // and a customer workspace is never test either
    expect(await houseSbt.isHouseTestCheckout({ ...req, workspaceObjectId: CUST_WS }, {})).toBe(false);
  });

  it("the staff-direct route (admin queue) is always real for the same no-flag user", async () => {
    await col("userpermissions").insertOne({
      userId: String(OPS), email: "ops@plumtrips.test", workspaceId: HOUSE, universe: "STAFF", status: "active", source: "manual",
      level: { code: "L1", name: "Employee", designation: "" }, modules: { adminQueue: { access: "WRITE", scope: "ALL" } },
    } as any);
    const q = await quote(OPS);
    const r = await as(request(app).post("/api/sbt/flights/ticket-lcc"), OPS).send({
      TraceId: "T1", ResultIndex: "RI-1", Passengers: pax, quoteIds: [q], paymentMode: "official",
    });
    expect(r.status).toBe(200);
    expect(r.body.isTest).toBeUndefined();
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(await used(HOUSE)).toBe(12000);
  });
});

/* ═════════════════════════ Rule 2 ═════════════════════════ */

describe("rule 2 — SuperAdmins: test by default for their own HOUSE booking only", () => {
  it("SuperAdmin self-booking for HOUSE → simulated", async () => {
    const q = await quote(SA, HOUSE, ["SUPERADMIN"]);
    const r = await lccCheckout(SA, q, "official", HOUSE, { roles: ["SUPERADMIN"] });
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.isTest).toBe(true);
    expect(tbo.ticketLCC).not.toHaveBeenCalled();
    expect(await used(HOUSE)).toBe(0);
  });

  it("SuperAdmin booking for a customer → real", async () => {
    const q = await quote(SA, String(CUST_WS), ["SUPERADMIN"]);
    const r = await lccCheckout(SA, q, "official", String(CUST_WS), { roles: ["SUPERADMIN"] });
    expect(r.body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
  });
});

/* ═════════════════════════ Rule 3 ═════════════════════════ */

describe("rule 3 — cancel / reissue follow the BOOKING, not the user", () => {
  const flightDoc = (over: Record<string, unknown>) => ({
    userId: OPS, workspaceId: new mongoose.Types.ObjectId(HOUSE), bookingId: "777", status: "CONFIRMED", ticketingStatus: "TICKETED",
    isLCC: true, origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
    departureTime: "2027-01-10T06:00:00", arrivalTime: "2027-01-10T08:00:00", airlineCode: "6E", airlineName: "IndiGo",
    flightNumber: "1", passengers: [{ firstName: "A", lastName: "B", paxType: "adult", isLead: true }],
    baseFare: 9000, taxes: 1000, extras: 0, totalFare: 10000, paymentMode: "official", ticketId: "901",
    ...over,
  });

  it("a TEST booking cancels as a simulation — no TBO, no wallet credit", async () => {
    const id = oid();
    await col("sbtbookings").insertOne(flightDoc({ _id: id, pnr: "TEST-FLT-AAAAAA", isTest: true, testSimulated: true }) as any);
    const r = await as(request(app).post(`/api/sbt/flights/bookings/${id}/cancel`), OPS).send({});
    expect(r.status).toBe(200);
    expect(r.body.isTest).toBe(true);
    expect(tbo.cancelFlight).not.toHaveBeenCalled();
    expect(((await col("sbtbookings").findOne({ _id: id })) as any).status).toBe("CANCELLED");
    expect(await col("sbtwalletledgers").countDocuments({})).toBe(0);
  });

  it("a REAL booking of the same no-flag user cancels for real (TBO called)", async () => {
    const id = oid();
    await col("sbtbookings").insertOne(flightDoc({ _id: id, pnr: "REAL01" }) as any);
    await as(request(app).post(`/api/sbt/flights/bookings/${id}/cancel`), OPS).send({});
    expect(tbo.cancelFlight).toHaveBeenCalledTimes(1);
  });

  it("an older isTest row WITHOUT testSimulated (a real ticket marked for reporting) still cancels for real", async () => {
    const id = oid();
    await col("sbtbookings").insertOne(flightDoc({ _id: id, pnr: "REAL02", isTest: true }) as any);
    await as(request(app).post(`/api/sbt/flights/bookings/${id}/cancel`), OPS).send({});
    expect(tbo.cancelFlight).toHaveBeenCalledTimes(1);
  });

  it("a TEST booking reissues as a simulation; a real booking reissues for real", async () => {
    const t = oid();
    await col("sbtbookings").insertOne(flightDoc({ _id: t, pnr: "TEST-FLT-BBBBBB", isTest: true, testSimulated: true }) as any);
    const rt = await as(request(app).post(`/api/sbt/flights/bookings/${t}/reissue`), OPS).send({ ResultIndex: "RI-1", TraceId: "T1" });
    expect(rt.status).toBe(200);
    expect(rt.body.isTest).toBe(true);
    expect(rt.body.newPnr).toMatch(/^TEST-FLT-/);
    expect(tbo.ticketReissue).not.toHaveBeenCalled();

    // Real booking, same no-flag user, as a Travel Desk agent (wallet difference).
    await col("userpermissions").insertOne({
      userId: String(OPS), email: "ops@plumtrips.test", workspaceId: HOUSE, universe: "STAFF", status: "active", source: "manual",
      level: { code: "L1", name: "Employee", designation: "" }, modules: { adminQueue: { access: "WRITE", scope: "ALL" } },
    } as any);
    const real = oid();
    await col("sbtbookings").insertOne(flightDoc({ _id: real, pnr: "REAL03" }) as any);
    await quote(OPS);
    tbo.ticketReissue.mockResolvedValueOnce({ Response: { ResponseStatus: 2, Error: { ErrorMessage: "no" } } });
    await as(request(app).post(`/api/sbt/flights/bookings/${real}/reissue`), OPS).send({ ResultIndex: "RI-1", TraceId: "T1", paymentMode: "WALLET" });
    expect(tbo.ticketReissue).toHaveBeenCalledTimes(1);
  });

  it("a TEST hotel booking cancels as a simulation — no SendChangeRequest", async () => {
    const id = oid();
    await col("sbthotelbookings").insertOne({
      _id: id, userId: OPS, workspaceId: new mongoose.Types.ObjectId(HOUSE), clientReferenceId: "c-test", bookingId: "9000000001",
      confirmationNo: "TEST-HTL-AAAAAA", status: "CONFIRMED", hotelName: "H", checkIn: "2027-01-10", checkOut: "2027-01-12",
      totalFare: 11000, isTest: true, testSimulated: true,
    } as any);
    const r = await as(request(app).post(`/api/sbt/hotels/bookings/${id}/cancel`), OPS).send({});
    expect(r.status).toBe(200);
    expect(r.body.isTest).toBe(true);
    expect(supplierHotelWrites()).toEqual([]);
  });
});

/* ═════════════════════════ Rule 4 ═════════════════════════ */

describe("rule 4 — isTest is decided on the server, never by the body", () => {
  it("a browser asking for test on a CUSTOMER checkout gets a real booking", async () => {
    const q = await quote(OPS, String(CUST_WS));
    const r = await lccCheckout(OPS, q, "official", String(CUST_WS), { body: { isTest: true, testMode: true }, save: { isTest: true, testSimulated: true } });
    expect(r.body.status).toBe("TICKETED");
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    const b: any = await col("sbtbookings").findOne({});
    expect(b.isTest).not.toBe(true);
    expect(b.testSimulated).not.toBe(true);
  });

  it("a browser asking for REAL on a HOUSE self-booking still gets a test booking", async () => {
    const q = await quote(OPS);
    const r = await lccCheckout(OPS, q, "official", HOUSE, { body: { isTest: false, sbtRealBookings: true }, save: { isTest: false } });
    expect(r.body.isTest).toBe(true);
    expect(tbo.ticketLCC).not.toHaveBeenCalled();
  });

  it("bookings/save without a test payment row never marks a booking test", async () => {
    const r = await as(request(app).post("/api/sbt/flights/bookings/save"), OPS).send({ ...saveInfo, pnr: "X1", bookingId: "1", isTest: true, testSimulated: true });
    // Whatever the save route decides about the request, it never stores a test booking from the body.
    expect(await col("sbtbookings").countDocuments({ $or: [{ isTest: true }, { testSimulated: true }] })).toBe(0);
    void r;
  });
});

/* ═════════════════════════ safety net ═════════════════════════ */

describe("safety net — TBO writes refuse inside a test fulfilment only", () => {
  it("assertSupplierWriteAllowed throws inside the test context and nowhere else", async () => {
    expect(() => houseSbt.assertSupplierWriteAllowed("bookFlight")).not.toThrow();
    await expect(houseSbt.runInTestContext("row1", async () => houseSbt.assertSupplierWriteAllowed("ticketLCC")))
      .rejects.toThrow(/blocked/);
    // The context does not leak out.
    expect(houseSbt.inTestContext()).toBe(false);
  });

  it("the real TBO service functions refuse inside a test context", async () => {
    const real = await vi.importActual<any>("../services/tbo.flight.service.js");
    await expect(houseSbt.runInTestContext("row2", () => real.ticketLCC({ TraceId: "T", ResultIndex: "R", Passengers: [] })))
      .rejects.toThrow(/blocked/);
    await expect(houseSbt.runInTestContext("row3", () => real.cancelFlight({ BookingId: 1, TicketId: [] })))
      .rejects.toThrow(/blocked/);
  });
});

/* ═════════════════════════ hotels ═════════════════════════ */

describe("hotels — HOUSE self-booking", () => {
  const searchBody = { HotelCodes: ["H1"], CheckIn: "2027-01-10", CheckOut: "2027-01-12", Rooms: [{ Adults: 1, Children: 0 }], CountryCode: "IN" };
  const guests = [{ Title: "Ms", FirstName: "Lata", LastName: "Iyer", PaxType: 1, LeadPassenger: true, Phone: "9876543210", Email: "lata.iyer@example.com" }];
  const bookRequest = { BookingCode: "BC1", GuestNationality: "IN", destinationCountryCode: "IN", HotelRoomsDetails: [{ Guests: guests }] };
  const hotelSave = { hotelName: "Hotel One", checkIn: "2027-01-10", checkOut: "2027-01-12", totalFare: 1 };
  async function prebook(userId: mongoose.Types.ObjectId, ws: string = HOUSE) {
    await as(request(app).post("/api/sbt/hotels/search"), userId, ws).send(searchBody);
    const pb = await as(request(app).post("/api/sbt/hotels/prebook"), userId, ws).send({ BookingCode: "BC1", searchPrice: 11000, countryCode: "IN" });
    expect(pb.status).toBe(200);
    return pb.body.quoteId as string;
  }

  it("checkout HOTEL_BOOK → PreBook is REAL, Book is simulated, no wallet", async () => {
    const q = await prebook(OPS);
    expect(hotelCalls.some((u) => /PreBook/i.test(u))).toBe(true); // real, read-only
    const r = await as(request(app).post("/api/sbt/hotels/checkout"), OPS).send({
      kind: "HOTEL_BOOK", mode: "official", quoteId: q, request: bookRequest, save: hotelSave,
    });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.isTest).toBe(true);
    expect(supplierHotelWrites()).toEqual([]);
    expect(hotelSvc.generateHotelVoucher).not.toHaveBeenCalled();
    expect(await used(HOUSE)).toBe(0);
    const b: any = await col("sbthotelbookings").findOne({});
    expect(b.isTest).toBe(true);
    expect(b.testSimulated).toBe(true);
    expect(b.confirmationNo).toMatch(/^TEST-HTL-/);
    expect(b.status).toBe("CONFIRMED");
    expect(b.statusCheckDone).toBe(true);
  });

  it("same user, CUSTOMER workspace → real Book", async () => {
    const q = await prebook(OPS, String(CUST_WS));
    const r = await as(request(app).post("/api/sbt/hotels/checkout"), OPS, String(CUST_WS)).send({
      kind: "HOTEL_BOOK", mode: "official", quoteId: q, request: bookRequest, save: hotelSave,
    });
    expect(r.body.status).toBe("TICKETED");
    expect(supplierHotelWrites().length).toBe(1);
    const b: any = await col("sbthotelbookings").findOne({});
    expect(b.testSimulated).not.toBe(true);
  });

  it("a HOUSE hold is simulated; paying it via checkout is simulated; the direct voucher route refuses it", async () => {
    await prebook(OPS);
    const book = await as(request(app).post("/api/sbt/hotels/book"), OPS).send({ ...bookRequest, bookingMode: "hold" });
    expect(book.body.ok).toBe(true);
    expect(book.body.isTest).toBe(true);
    expect(supplierHotelWrites()).toEqual([]);
    const s = await as(request(app).post("/api/sbt/hotels/bookings/save"), OPS).send({
      ...hotelSave, isHeld: true, clientReferenceId: book.body.clientReferenceId, bookingId: book.body.bookingId,
    });
    expect(s.status).toBe(200);
    const held: any = await col("sbthotelbookings").findOne({});
    expect(held.testSimulated).toBe(true);
    expect(held.status).toBe("HELD");

    const direct = await as(request(app).post(`/api/sbt/hotels/bookings/${held._id}/generate-voucher`), OPS, HOUSE, ["SUPERADMIN"])
      .send({ walletPayment: true });
    expect(direct.status).toBe(409);
    expect(direct.body.code).toBe("TEST_BOOKING_USE_CHECKOUT");

    const v = await as(request(app).post("/api/sbt/hotels/checkout"), OPS).send({
      kind: "HOTEL_VOUCHER", mode: "official", heldBookingId: String(held._id), request: {}, save: {},
    });
    expect(v.body.status).toBe("TICKETED");
    expect(v.body.isTest).toBe(true);
    expect(hotelSvc.generateHotelVoucher).not.toHaveBeenCalled();
    expect(await used(HOUSE)).toBe(0);
    expect(((await col("sbthotelbookings").findOne({ _id: held._id })) as any).status).toBe("CONFIRMED");
  });
});

/* ═════════════════════════ visibility ═════════════════════════ */

describe("visibility — the owner sees their own test bookings; nobody else does", () => {
  it("Your Flights lists the owner's test booking flagged testSimulated; another user's list does not", async () => {
    const q = await quote(OPS);
    await lccCheckout(OPS, q, "official");
    const mine = await as(request(app).get("/api/sbt/flights/bookings"), OPS);
    expect(mine.body.bookings).toHaveLength(1);
    expect(mine.body.bookings[0].testSimulated).toBe(true);
    const theirs = await as(request(app).get("/api/sbt/flights/bookings"), OTHER);
    expect(theirs.body.bookings).toHaveLength(0);
    // a reporting-only isTest row (no testSimulated) stays hidden from its owner too
    await col("sbtbookings").insertOne({ userId: OPS, workspaceId: new mongoose.Types.ObjectId(HOUSE), pnr: "OLD", isTest: true, status: "CONFIRMED" } as any);
    const again = await as(request(app).get("/api/sbt/flights/bookings"), OPS);
    expect(again.body.bookings).toHaveLength(1);
  });

  it("session hint: a HOUSE member is in test mode unless they hold real bookings; others get no HOUSE fields", async () => {
    const doc = async (id: mongoose.Types.ObjectId) => col("users").findOne({ _id: id });
    expect(await houseSbt.houseSbtSessionFields(await doc(OPS), HOUSE)).toEqual({ sbtEnabled: true, houseSbt: true, sbtTestMode: true });
    expect(await houseSbt.houseSbtSessionFields(await doc(REAL), HOUSE)).toEqual({ sbtEnabled: true, houseSbt: true, sbtTestMode: false });
    expect(await houseSbt.houseSbtSessionFields(await doc(OPS), CUST_WS)).toBeNull();
    expect(await houseSbt.houseSbtSessionFields({ ...(await doc(OPS)), isDemoUser: true }, HOUSE)).toBeNull();
  });
});
