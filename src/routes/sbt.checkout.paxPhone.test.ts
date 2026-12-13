// apps/backend/src/routes/sbt.checkout.paxPhone.test.ts
//
// Passenger phone numbers + passenger checks at checkout (incident 2026-12-10:
// checkout 6b1a60ed… — a 2-adult LCC booking debited, failed "Valid 10-digit
// phone number is required for passenger contact", refunded).
//
//   - TBO wants ContactNo on every passenger; the form asks only the lead. A
//     non-lead passenger without a number travels on the lead's
//     (services/tbo.flight.service.ts paxContactNos) — LCC Ticket and GDS Book.
//   - Only a missing / invalid LEAD number fails — and it fails when the
//     checkout is CREATED: no wallet debit, no Razorpay order, a clear message.
//     Same for a HOUSE TEST booking, whose simulated supplier never checks.
//
// Real: flights router, services/sbtFulfil + sbtPaymentGate + houseSbt, the TBO
//   flight service's ticketLCC / bookFlight (passenger sanitizing), models,
//   in-memory Mongo.
// Stubbed: requireAuth / requireWorkspace (headers), the TBO token, the TBO
//   HTTP call itself (fetch — every request body recorded), FareQuote / SSR /
//   GDS Ticket, Razorpay network calls, mail.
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
vi.mock("../jobs/static-data-refresh.js", () => ({
  resolveCityCodeAgainstCatalog: () => null,
  resolveCityCode: () => null,
  TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));
vi.mock("../services/tbo.auth.service.js", () => ({
  getTBOToken: async () => "TEST-TOKEN",
  getTokenAcquiredAt: () => new Date(),
  clearTBOToken: () => {},
}));

// ticketLCC and bookFlight stay REAL — the passenger sanitizing is under test.
const tbo = vi.hoisted(() => ({
  getFareQuote: vi.fn(),
  getSSR: vi.fn(),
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
const { paxContactNos, LEAD_PHONE_REQUIRED } = await import("../services/tbo.flight.service.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const BOOKER = oid();
const HOUSE = "69679a7628330a58d29f2254";
const STAFF = oid(); // HOUSE employee, no "SBT real bookings" → TEST bookings

const as = (r: request.Test, userId: mongoose.Types.ObjectId, ws: string = String(WS), roles = ["CUSTOMER"]) =>
  r.set("x-test-user", JSON.stringify({ _id: String(userId), id: String(userId), sub: String(userId), email: "u@test", roles }))
    .set("x-test-ws", ws);

/* ── TBO over fetch: every Book / Ticket body recorded ── */
let seq = 0;
let supplier: Array<{ path: string; body: any }> = [];
const supplierBodies = (path: string) => supplier.filter((c) => c.path === path).map((c) => c.body);
function stubTboFetch() {
  vi.stubGlobal("fetch", async (url: any, init?: any) => {
    const path = new URL(String(url)).pathname.replace(/^.*\//, "/");
    const body = JSON.parse(String(init?.body || "{}"));
    supplier.push({ path, body });
    const n = ++seq;
    if (path === "/Ticket") {
      return new Response(JSON.stringify({ Response: { ResponseStatus: 1, TraceId: body.TraceId, Response: {
        BookingId: 700000 + n, PNR: `PNR${n}`, FlightItinerary: { BookingId: 700000 + n, PNR: `PNR${n}`, Passenger: [{ Ticket: { TicketId: 900 + n } }] },
      } } }), { status: 200 });
    }
    if (path === "/Book") {
      return new Response(JSON.stringify({ Response: { ResponseStatus: 1, TraceId: body.TraceId, Response: {
        BookingId: 500000 + n, PNR: `GDS${n}`, IsPriceChanged: false, FlightItinerary: { BookingId: 500000 + n, PNR: `GDS${n}` },
      } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ Response: { ResponseStatus: 2, Error: { ErrorCode: 99, ErrorMessage: `unexpected ${path}` } } }), { status: 200 });
  });
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-checkout-paxphone-test"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtpayments", "sbtssrsnapshots", "sbtbookings",
    "sbtwalletledgers", "sbtmulticitytraces", "travelbookings", "userpermissions"]) {
    await col(c).deleteMany({});
  }
  await col("users").insertMany([
    { _id: BOOKER, email: "booker@test", sbtEnabled: true, sbtRole: null },
    { _id: STAFF, email: "staff@plumtrips.test", sbtEnabled: true, workspaceId: new mongoose.Types.ObjectId(HOUSE), roles: ["EMPLOYEE"] },
  ] as any[]);
  await col("customerworkspaces").insertMany([
    { _id: WS, status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 100000, used: 0 } },
    { _id: new mongoose.Types.ObjectId(HOUSE), status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 100000, used: 0 } },
  ] as any[]);
  for (const m of [...Object.values(tbo), ...Object.values(rzp), mail.sendMail]) (m as any).mockReset();
  supplier = [];
  tbo.releasePNR.mockResolvedValue({});
  tbo.getBookingDetails.mockResolvedValue(null);
  mail.sendMail.mockResolvedValue({});
  tbo.getFareQuote.mockImplementation(async (b: any) => ({
    Response: { ResponseStatus: 1, TraceId: b.TraceId, Results: { ResultIndex: b.ResultIndex, IsLCC: true, Fare: { PublishedFare: 12000, OfferedFare: 11500 } } },
  }));
  tbo.getSSR.mockImplementation(async () => ({ Response: { ResponseStatus: 1 } }));
  tbo.ticketFlight.mockImplementation(async (p: any) => ({
    Response: { ResponseStatus: 1, Response: { PNR: p.PNR, BookingId: p.BookingId, FlightItinerary: { PNR: p.PNR, BookingId: p.BookingId, Passenger: [{ Ticket: { TicketId: 4242 } }] } } },
  }));
  rzp.createRazorpayOrder.mockImplementation(async (paise: number) => ({ id: `order_${++seq}`, amount: paise, currency: "INR" }));
  stubTboFetch();
});
afterEach(() => vi.unstubAllGlobals());

/** The TraceId's Search just ran: checkout refuses a TBO session over 12 min
 *  old, and only a Search records when one started (services/sbtSessionAge.ts). */
async function searched(...traceIds: string[]) {
  const { recordSupplierSearch } = await import("../services/sbtSessionAge.js");
  await recordSupplierSearch("FLIGHT", traceIds, new Date());
}

async function quote(userId = BOOKER, ws?: string, roles?: string[]) {
  await searched("T1");
  const fq = await as(request(app).post("/api/sbt/flights/farequote"), userId, ws, roles).send({ TraceId: "T1", ResultIndex: "RI-1" });
  await as(request(app).post("/api/sbt/flights/ssr"), userId, ws, roles).send({ TraceId: "T1", ResultIndex: "RI-1" });
  return fq.body.Response.Results.quoteId as string;
}

const LEAD_PHONE = "+91 90000 00001"; // → 9000000001
const adult = (first: string, last: string, extra: Record<string, any> = {}) => ({
  Title: "Mr", FirstName: first, LastName: last, PaxType: 1, Gender: 1, DateOfBirth: "",
  IsLeadPax: false, ContactNo: "", Email: "", ...extra,
});
const lead = (extra: Record<string, any> = {}) => adult("Asha", "Rao", { IsLeadPax: true, ContactNo: LEAD_PHONE, Email: "asha@test", ...extra });
const saveInfo = (n: number) => ({
  origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
  departureTime: "2026-12-20T06:00:00", arrivalTime: "2026-12-20T08:00:00",
  airlineCode: "6E", airlineName: "IndiGo", flightNumber: "101", baseFare: 1, taxes: 0, totalFare: 1,
  passengers: Array.from({ length: n }, (_, i) => ({ firstName: `P${i}`, lastName: "X", paxType: "adult", isLead: i === 0 })),
});
const checkout = (kind: "FLIGHT_LCC" | "FLIGHT_GDS", mode: "official" | "personal", Passengers: any[], q: string,
  userId = BOOKER, ws?: string, roles?: string[]) =>
  as(request(app).post("/api/sbt/flights/checkout"), userId, ws, roles).send({
    kind, mode, quoteIds: [q],
    request: { TraceId: "T1", ResultIndex: "RI-1", Passengers },
    save: saveInfo(Passengers.length),
  });

const ledgerRows = () => col("sbtwalletledgers").find({}).toArray();
const paymentRows = () => col("sbtpayments").find({}).toArray();

describe("a passenger without a phone travels on the lead's number", () => {
  it("LCC: 2 adults, empty non-lead phone → ticketed; both carry the lead's 10 digits", async () => {
    const r = await checkout("FLIGHT_LCC", "official", [lead(), adult("Ravi", "Kumar")], await quote());
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    const [ticket] = supplierBodies("/Ticket");
    expect(ticket.Passengers.map((p: any) => p.ContactNo)).toEqual(["9000000001", "9000000001"]);
    expect(ticket.Passengers.map((p: any) => p.IsLeadPax)).toEqual([true, false]);
  });

  it("GDS Book: 2 adults, empty non-lead phone → booked and ticketed; Book carries the lead's number", async () => {
    const r = await checkout("FLIGHT_GDS", "official", [lead(), adult("Ravi", "Kumar")], await quote());
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    const [book] = supplierBodies("/Book");
    expect(book.Passengers.map((p: any) => p.ContactNo)).toEqual(["9000000001", "9000000001"]);
    expect(tbo.ticketFlight).toHaveBeenCalledTimes(1);
  });

  it("3 passengers, mixed: own number kept, empty / short one gets the lead's", async () => {
    const pax = [
      lead(),
      adult("Ravi", "Kumar", { ContactNo: "+91-90000 00002" }),
      adult("Meera", "Iyer", { ContactNo: "" }),
    ];
    const r = await checkout("FLIGHT_LCC", "official", pax, await quote());
    expect(r.body.status).toBe("TICKETED");
    const [ticket] = supplierBodies("/Ticket");
    expect(ticket.Passengers.map((p: any) => p.ContactNo)).toEqual(["9000000001", "9000000002", "9000000001"]);
  });

  it("single passenger: unchanged — the lead's own number, ticketed", async () => {
    const r = await checkout("FLIGHT_LCC", "official", [lead()], await quote());
    expect(r.body.status).toBe("TICKETED");
    const [ticket] = supplierBodies("/Ticket");
    expect(ticket.Passengers).toHaveLength(1);
    expect(ticket.Passengers[0].ContactNo).toBe("9000000001");
    expect(ticket.Passengers[0].IsLeadPax).toBe(true);
  });
});

describe("a bad form is refused when the checkout is created — nothing charged", () => {
  it("empty LEAD phone, business wallet → 400 with a clear message; no row, no debit, no TBO call", async () => {
    const r = await checkout("FLIGHT_LCC", "official", [lead({ ContactNo: "" }), adult("Ravi", "Kumar", { ContactNo: "9000000002" })], await quote());
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("PASSENGER_DETAILS_INVALID");
    expect(r.body.error).toBe(LEAD_PHONE_REQUIRED);
    expect(await paymentRows()).toHaveLength(0);
    expect(await ledgerRows()).toHaveLength(0);
    const ws: any = await col("customerworkspaces").findOne({ _id: WS });
    expect(ws.sbtOfficialBooking.used).toBe(0);
    expect(supplier).toHaveLength(0);
  });

  it("empty LEAD phone, card → 400; no Razorpay order", async () => {
    const r = await checkout("FLIGHT_LCC", "personal", [lead({ ContactNo: "" })], await quote());
    expect(r.status).toBe(400);
    expect(r.body.error).toBe(LEAD_PHONE_REQUIRED);
    expect(rzp.createRazorpayOrder).not.toHaveBeenCalled();
    expect(await paymentRows()).toHaveLength(0);
  });

  it("a lead number short of 10 digits is refused the same way (GDS)", async () => {
    const r = await checkout("FLIGHT_GDS", "official", [lead({ ContactNo: "98100 0889" })], await quote());
    expect(r.status).toBe(400);
    expect(r.body.error).toBe(LEAD_PHONE_REQUIRED);
    expect(await ledgerRows()).toHaveLength(0);
  });

  it("other passenger problems are caught too: gender, child DOB, names, the return flight's list", async () => {
    const q = await quote();
    const gender = await checkout("FLIGHT_LCC", "official", [lead(), adult("Ravi", "Kumar", { Gender: 0 })], q);
    expect(gender.status).toBe(400);
    expect(gender.body.error).toBe("Gender is required for passenger: Ravi Kumar");
    const child = await checkout("FLIGHT_LCC", "official", [lead(), adult("Tia", "Rao", { PaxType: 2 })], q);
    expect(child.body.error).toBe("Date of birth is required for Child passengers");
    const name = await checkout("FLIGHT_LCC", "official", [lead(), adult(" ", "Kumar")], q);
    expect(name.body.error).toBe("Passenger 2: First name is required");
    const ret = await as(request(app).post("/api/sbt/flights/checkout"), BOOKER).send({
      kind: "FLIGHT_LCC", mode: "official", quoteIds: [q],
      request: { TraceId: "T1", ResultIndex: "RI-1", Passengers: [lead()], isReturn: true, returnResultIndex: "RI-2", returnTraceId: "T2",
        returnPassengers: [lead({ ContactNo: "" })] },
      save: saveInfo(1),
    });
    expect(ret.status).toBe(400);
    expect(ret.body.error).toBe(`Return flight: ${LEAD_PHONE_REQUIRED}`);
    expect(await ledgerRows()).toHaveLength(0);
    expect(await paymentRows()).toHaveLength(0);
  });

  it("fare rules as on the old path: LCC checks ticket-time PAN; GDS and the return list do not", async () => {
    const q = await quote();
    const panAtTicket = { IsPanRequiredAtTicket: true };
    const lcc = await as(request(app).post("/api/sbt/flights/checkout"), BOOKER).send({
      kind: "FLIGHT_LCC", mode: "official", quoteIds: [q],
      request: { TraceId: "T1", ResultIndex: "RI-1", Passengers: [lead()], fareQuoteResults: panAtTicket }, save: saveInfo(1),
    });
    expect(lcc.status).toBe(400);
    expect(lcc.body.error).toBe("PAN required at ticketing for passenger: Asha Rao");
    expect(await ledgerRows()).toHaveLength(0);

    const gds = await as(request(app).post("/api/sbt/flights/checkout"), BOOKER).send({
      kind: "FLIGHT_GDS", mode: "official", quoteIds: [q],
      request: { TraceId: "T1", ResultIndex: "RI-1", Passengers: [lead()], fareQuoteResults: panAtTicket }, save: saveInfo(1),
    });
    expect(gds.status).toBe(200); // the GDS Ticket call never carried these rules
    expect(gds.body.status).toBe("TICKETED");

    const ret = await as(request(app).post("/api/sbt/flights/checkout"), BOOKER).send({
      kind: "FLIGHT_LCC", mode: "official", quoteIds: [q],
      request: { TraceId: "T1", ResultIndex: "RI-1", Passengers: [lead({ PAN: "ABCDE1234F" })],
        fareQuoteResults: { IsPanRequiredAtBook: true }, isReturn: true, returnResultIndex: "RI-2", returnTraceId: "T2", returnPassengers: [lead()] },
      save: saveInfo(1),
    });
    expect(ret.body.code).not.toBe("PASSENGER_DETAILS_INVALID"); // return list: no fare rules
  });

  it("LCC airline rules use the body's airlineCode only", async () => {
    const q = await quote();
    const twin = [lead({ FirstName: "Rao", LastName: "Rao" })];
    const viaFare = await checkout("FLIGHT_LCC", "official", twin.map((p) => ({ ...p, Fare: { AirlineCode: "SG" } })), q);
    expect(viaFare.body.code).not.toBe("PASSENGER_DETAILS_INVALID");
    const viaBody = await as(request(app).post("/api/sbt/flights/checkout"), BOOKER).send({
      kind: "FLIGHT_LCC", mode: "official", quoteIds: [q],
      request: { TraceId: "T1", ResultIndex: "RI-1", Passengers: twin, airlineCode: "SG" }, save: saveInfo(1),
    });
    expect(viaBody.status).toBe(400);
    expect(viaBody.body.error).toBe("SpiceJet requires First Name and Last Name to be different for passenger: Rao Rao");
  });

  it("HOUSE TEST booking with an empty lead phone → the same rejection, no test row", async () => {
    const q = await quote(STAFF, HOUSE, ["EMPLOYEE"]);
    const bad = await checkout("FLIGHT_LCC", "official", [lead({ ContactNo: "" }), adult("Ravi", "Kumar")], q, STAFF, HOUSE, ["EMPLOYEE"]);
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("PASSENGER_DETAILS_INVALID");
    expect(bad.body.error).toBe(LEAD_PHONE_REQUIRED);
    expect(await paymentRows()).toHaveLength(0);

    // The same booking with the lead's phone goes through as a TEST booking.
    const ok = await checkout("FLIGHT_LCC", "official", [lead(), adult("Ravi", "Kumar")], q, STAFF, HOUSE, ["EMPLOYEE"]);
    expect(ok.status).toBe(200);
    expect(ok.body.isTest).toBe(true);
    expect(ok.body.status).toBe("TICKETED");
    expect(supplier).toHaveLength(0); // simulated — TBO never called
    expect(await ledgerRows()).toHaveLength(0);
  });
});

describe("paxContactNos — the one rule (TBO pax, and the reissue route's stored pax)", () => {
  const tboView = {
    phone: (p: any) => p.ContactNo, isLead: (p: any) => p.IsLeadPax === true, isAdult: (p: any) => (Number(p.PaxType) || 1) === 1,
  };

  it("no IsLeadPax → the first adult is the lead (as ticketLCC normalises it)", () => {
    const list = [
      { PaxType: 2, ContactNo: "" },
      { PaxType: 1, ContactNo: "9000000001" },
      { PaxType: 1, ContactNo: "" },
    ];
    expect(paxContactNos(list, tboView)).toEqual(["9000000001", "9000000001", "9000000001"]);
  });

  it("reissue view: lead's number from the stored contactPhone; none at all → refused, unless leadOptional", () => {
    const stored = [{ isLead: true, paxType: "adult" }, { isLead: false, paxType: "adult" }, { isLead: false, paxType: "adult", contactNo: "9000000002" }];
    const view = { phone: (p: any) => p.contactNo || p.phone, isLead: (p: any) => p.isLead === true, isAdult: () => true };
    expect(paxContactNos(stored, view, { leadFallback: "+91 90000 00001" })).toEqual(["9000000001", "9000000001", "9000000002"]);
    expect(() => paxContactNos(stored, view, { leadFallback: "" })).toThrow(LEAD_PHONE_REQUIRED);
    expect(paxContactNos(stored, view, { leadOptional: true })).toEqual(["", "", "9000000002"]);
  });
});
