// apps/backend/src/routes/sbt.maskedAfterPayment.test.ts
//
// Never lose a paid booking because of a mask (Travel Clearance step 1,
// 2026-12-24). A masked passport / DOB / PAN ("****4567", "••••-••-••") can
// sit in a checkout stored before the identity rule went live. At each point:
//   - before payment: refused (sbt.maskedIdentityGuard.test.ts)
//   - paid, supplier not called: the mask is NOT sent; the payment row is
//     kept, refunded through the normal failed-booking path, ops alerted
//   - supplier booked / ticketed: the booking is ALWAYS saved, the hidden
//     field removed, ops told which; never a 400
//   - a supplier's own masking (XXXX…, ****) in its reply never blocks a save
// Flights and hotels, wallet and Razorpay. All data made up.
//
// Harness copied from sbt.sessionExpiry.test.ts (real routers, sbtFulfil,
// payment gate, models, in-memory Mongo; TBO / Razorpay / mail stubbed).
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

const hotelSearch = { HotelCodes: ["H1"], CheckIn: "2027-01-10", CheckOut: "2027-01-12", Rooms: [{ Adults: 1, Children: 0 }], CountryCode: "IN" };
const guests = [{ Title: "Ms", FirstName: "Lata", LastName: "Iyer", PaxType: 1, LeadPassenger: true, Phone: "9876543210", Email: "lata.iyer@example.com" }];
const bookRequest = (code = "BC1") => ({ BookingCode: code, GuestNationality: "IN", destinationCountryCode: "IN", HotelRoomsDetails: [{ Guests: guests }] });
const hotelSave = { hotelName: "Hotel One", checkIn: "2027-01-10", checkOut: "2027-01-12", totalFare: 1 };
const prebook = (code = "BC1") =>
  as(request(app).post("/api/sbt/hotels/prebook")).send({ BookingCode: code, searchPrice: 11000, countryCode: "IN" });
const hotelCheckout = (quoteId: string, code = "BC1", mode: "official" | "personal" = "official") =>
  as(request(app).post("/api/sbt/hotels/checkout")).send({ kind: "HOTEL_BOOK", mode, quoteId, request: bookRequest(code), save: hotelSave });

/* ── the masked checkout ── */

const { createHmac } = await import("node:crypto");
const { default: SBTPayment } = await import("../models/SBTPayment.js");
const { maskTailId, maskDateOfBirth, findMaskedIdentityFields } = await import("../utils/piiMask.js");
const PASSPORT = "Z1234567";
const PAN = "ABCDE1234F";
const MASKED = "MASKED_IDENTITY_NOT_ACCEPTED";

/**
 * A checkout row stored before the identity rule went live, carrying a mask:
 * written into the stored checkout at the moment fulfilment claims the paid
 * row — after the payment, before any supplier call.
 */
let inject: Record<string, unknown> | null = null;
const realFindOneAndUpdate = SBTPayment.findOneAndUpdate.bind(SBTPayment);
vi.spyOn(SBTPayment, "findOneAndUpdate").mockImplementation(((filter: any, update: any, opts: any) => {
  if (inject && filter?.status === "PAID" && update?.$set?.status === "CLAIMED") {
    update = { ...update, $set: { ...update.$set, ...inject } };
    inject = null;
  }
  return realFindOneAndUpdate(filter, update, opts);
}) as any);

beforeEach(() => {
  inject = null;
  rzp.refundRazorpayPayment.mockImplementation(async (_p: string, amt: number) => ({ id: `rfnd_${++seq}`, amount: amt }));
});

const sign = (o: string, p: string) => createHmac("sha256", "rzp_test_secret").update(`${o}|${p}`).digest("hex");
async function pay(product: "flights" | "hotels", checkout: any) {
  expect(checkout.orderId).toBeTruthy();
  const pid = `pay_${checkout.orderId}`;
  rzp.fetchRazorpayPayment.mockResolvedValueOnce({ id: pid, order_id: checkout.orderId, amount: checkout.amount, currency: "INR", status: "captured" });
  return as(request(app).post(`/api/sbt/${product}/checkout/${checkout.checkoutId}/pay`)).send({
    razorpay_order_id: checkout.orderId, razorpay_payment_id: pid, razorpay_signature: sign(checkout.orderId, pid),
  });
}

/** Flight or hotel checkout, wallet ("official") or Razorpay ("personal"), to the end. */
async function book(product: "flight" | "hotel", mode: "official" | "personal") {
  let c: request.Response;
  if (product === "flight") {
    await searchedAgo("T1", MIN);
    const q = await quote("T1", "OB");
    c = await oneWay(q.quoteId, mode);
  } else {
    await as(request(app).post("/api/sbt/hotels/search")).send(hotelSearch);
    const pb = await prebook();
    expect(pb.status).toBe(200);
    c = await hotelCheckout(pb.body.quoteId, "BC1", mode);
  }
  expect(c.status).toBe(200);
  return mode === "official" ? c.body : (await pay(product === "flight" ? "flights" : "hotels", c.body)).body;
}
const opsMail = () => JSON.stringify(mail.sendMail.mock.calls);
const supplierBooked = (product: "flight" | "hotel") =>
  product === "flight" ? tbo.ticketLCC.mock.calls.length : hotelBookCalls().length;

const CASES = [
  ["flight", "official"], ["flight", "personal"], ["hotel", "official"], ["hotel", "personal"],
] as const;

describe("paid, supplier not called yet: the mask is never sent — refunded, kept on record, ops flagged", () => {
  it.each(CASES)("%s / %s", async (product, mode) => {
    inject = product === "flight"
      ? { "fulfilment.request.Passengers.0.PassportNo": maskTailId(PASSPORT), "fulfilment.request.Passengers.0.DateOfBirth": maskDateOfBirth("1990-04-12") }
      : { "fulfilment.request.HotelRoomsDetails.0.Guests.0.PAN": maskTailId(PAN) };
    const out = await book(product, mode);
    expect(inject).toBeNull(); // the stored checkout did carry the mask
    expect(supplierBooked(product)).toBe(0);
    expect(out.status).toBe("REFUNDED");
    expect(out.failureCode).toBe(MASKED);
    expect(out.message).toMatch(/hidden, so it was not sent/);
    // The payment and checkout stay on record.
    const rows = await col("sbtpayments").find({}).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "REFUNDED", failureCode: MASKED });
    if (mode === "official") {
      expect(await spend()).toBe(0);
      const ledger = await col("sbtwalletledgers").find({}).sort({ createdAt: 1 }).toArray();
      expect(ledger.map((l: any) => l.type)).toEqual(["DEBIT", "CREDIT"]);
    } else {
      expect(rzp.refundRazorpayPayment).toHaveBeenCalledTimes(1);
      expect(rzp.refundRazorpayPayment.mock.calls[0][1]).toBe(rows[0].amountPaise);
    }
    expect(opsMail()).toMatch(/Hidden passenger detail/);
    expect(opsMail()).not.toContain(PASSPORT);
    expect(await col(product === "flight" ? "sbtbookings" : "sbthotelbookings").countDocuments({ status: { $in: ["CONFIRMED", "TICKETED"] } })).toBe(0);
  });
});

describe("supplier booked / ticketed: the booking is ALWAYS saved, the hidden field removed, ops flagged", () => {
  it.each(CASES)("%s / %s", async (product, mode) => {
    inject = product === "flight"
      ? { "fulfilment.save.passengers.0.passportNo": maskTailId(PASSPORT), "fulfilment.save.passengers.0.dob": maskDateOfBirth("1990-04-12") }
      : { "fulfilment.save.guests": [{ firstName: "Lata", lastName: "Iyer", pan: maskTailId(PAN) }], "fulfilment.save.heldLeadPAN": maskTailId(PAN) };
    const out = await book(product, mode);
    expect(supplierBooked(product)).toBe(1);
    expect(out.status).toBe("TICKETED");
    const docs = await col(product === "flight" ? "sbtbookings" : "sbthotelbookings").find({}).toArray();
    expect(docs).toHaveLength(1);
    expect(findMaskedIdentityFields(docs[0])).toEqual([]); // no mask stored
    expect(opsMail()).toMatch(/hidden passenger detail was removed/);
    expect(opsMail()).not.toContain(PASSPORT);
    if (mode === "official") expect(await spend()).toBeGreaterThan(0);
    else expect(rzp.refundRazorpayPayment).not.toHaveBeenCalled();
  });

  it("a direct save of an already-made booking is never refused for a mask", async () => {
    const r = await as(request(app).post("/api/sbt/flights/bookings/save")).send({
      ...saveInfo({ passengers: [{ firstName: "Asha", lastName: "Rao", paxType: "adult", isLead: true, passportNo: maskTailId(PASSPORT) }] }),
      pnr: "PNRX", bookingId: "123", paymentMode: "official",
    });
    expect(r.body?.code).not.toBe(MASKED);
  });
});

describe("only OUR mask formats count — a supplier's own masking never blocks", () => {
  it("XXXX… is not ours; **** inside a stored supplier reply is skipped", () => {
    expect(findMaskedIdentityFields({ PassportNo: "XXXXXX4567", PAN: "XXXXX1234X", DateOfBirth: "XX-XX-XXXX" })).toEqual([]);
    expect(findMaskedIdentityFields({ raw: { Response: { Passenger: [{ PassportNo: "****4567", PAN: "****" }] } } })).toEqual([]);
    expect(findMaskedIdentityFields({ passengers: [{ passportNo: "****4567" }] })).toEqual(["passengers[0].passportNo"]);
  });

  it.each([["official"], ["personal"]] as const)("flight / %s: the ticket reply carries the airline's own masks → saved", async (mode) => {
    tbo.ticketLCC.mockImplementationOnce(async (p: any) => ({
      Response: { ResponseStatus: 1, TraceId: p.TraceId, Response: { BookingId: 7123456, PNR: "PNRSUP",
        FlightItinerary: { Passenger: [{ PassportNo: "XXXXXX4567", DateOfBirth: "****", PAN: "**********", Ticket: { TicketId: 42 } }] } } },
    }));
    const out = await book("flight", mode);
    expect(out.status).toBe("TICKETED");
    expect(await col("sbtbookings").countDocuments({})).toBe(1);
    expect(opsMail()).not.toMatch(/hidden passenger detail/i);
  });
});
