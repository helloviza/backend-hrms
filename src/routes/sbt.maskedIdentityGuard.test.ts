// A masked passport / DOB / PAN ("****4567", "••••-••-••") never reaches a
// supplier, a payment or the database (Travel Clearance step 1, 2026-12-24).
// The scenario that matters: a tab opened before the identity rule, or a form
// re-posting what it was shown, autofills a mask into a booking. It must be
// stopped with a clear message, before any payment order and before any
// supplier call. All values are made up.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
delete process.env.TBO_ENV;

const supplier = vi.hoisted(() => ({
  bookFlight: vi.fn(async () => {
    throw new Error("supplier must not be called");
  }),
  ticketFlight: vi.fn(async () => {
    throw new Error("supplier must not be called");
  }),
  ticketLCC: vi.fn(async () => {
    throw new Error("supplier must not be called");
  }),
  createRazorpayOrder: vi.fn(async () => {
    throw new Error("payment must not be started");
  }),
}));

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
      customerId: String(req.headers["x-test-ws-customer"] || ""),
      config: { features: { sbtEnabled: true, flightBookingEnabled: true, hotelBookingEnabled: true } },
    };
    next();
  },
}));
vi.mock("../services/tbo.flight.service.js", async (orig) => ({
  ...(await orig<any>()),
  bookFlight: supplier.bookFlight,
  ticketFlight: supplier.ticketFlight,
  ticketLCC: supplier.ticketLCC,
}));
vi.mock("../services/sbtRazorpay.js", async (orig) => ({
  ...(await orig<any>()),
  razorpayConfigured: () => true,
  razorpayKeyId: () => "rzp_test_dummy",
  createRazorpayOrder: supplier.createRazorpayOrder,
}));
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));
vi.mock("../services/tbo.log.consolidator.js", () => ({ consolidateCertificationLogs: async () => {} }));
vi.mock("../services/tbo.session.helper.js", () => ({
  withTBOSessionRetry: async (fn: (t: string) => Promise<unknown>) => fn("tok"),
}));
vi.mock("../jobs/static-data-refresh.js", () => ({
  resolveCityCodeAgainstCatalog: () => null,
  resolveCityCode: () => null,
  TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));
vi.mock("../jobs/deferred-status-check.js", () => ({ runDeferredStatusCheck: async () => {} }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: async () => ({}) }));

const { default: flightsRouter } = await import("./sbt.flights.js");
const { default: hotelsRouter } = await import("./sbt.hotels.js");
const { default: requestsRouter } = await import("./sbt.requests.js");
const { invokeHandler } = await import("../services/sbtFulfil.js");
const { findMaskedIdentityFields, withholdIdentityDeep, withholdExtractedFields, maskTailId, maskDateOfBirth } = await import(
  "../utils/piiMask.js"
);
const { MASKED_IDENTITY_CODE } = await import("../services/identityPiiAccess.js");

const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);
app.use("/api/sbt/hotels", hotelsRouter);
app.use("/api/sbt/requests", requestsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const CUSTOMER = oid().toHexString();
const USER = oid();
const PASSPORT = "Z1234567";
const DOB = "1990-04-12";
const PAN = "ABCDE1234F";

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-masked-identity-guard-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await Promise.all(["sbtpayments", "sbtbookings", "sbthotelbookings", "sbtrequests"].map((n) => col(n).deleteMany({})));
  for (const f of Object.values(supplier)) f.mockClear();
});

const as = (r: request.Test) =>
  r
    .set("x-test-user", JSON.stringify({ _id: String(USER), id: String(USER), sub: String(USER), email: "booker@example.test", roles: ["EMPLOYEE"] }))
    .set("x-test-ws", String(WS))
    .set("x-test-ws-customer", CUSTOMER);

/** What an old open tab autofilled: the masks the new backend now hands out. */
const oldTabPassenger = (over: Record<string, unknown> = {}) => ({
  Title: "Mr", FirstName: "Test", LastName: "Traveller", PaxType: 1, IsLeadPax: true, Gender: 1,
  DateOfBirth: maskDateOfBirth(DOB), PassportNo: maskTailId(PASSPORT), PassportExpiry: "2031-01-01",
  Email: "t@example.test", ContactNo: "9000000000", Nationality: "IN",
  ...over,
});

describe("masked-value detection", () => {
  it("finds masks under every identity key, at any depth, and returns paths only", () => {
    const body = {
      Passengers: [
        { PassportNo: maskTailId(PASSPORT), DateOfBirth: maskDateOfBirth(DOB), GuardianDetails: { PAN: maskTailId(PAN) } },
        { passport_number: "A7654321", dob: DOB },
      ],
      traveller: { pan: { number: maskTailId(PAN) }, aadhaarNumber: "****9012" },
      corporatePAN: maskTailId(PAN),
    };
    const paths = findMaskedIdentityFields(body);
    expect(paths.sort()).toEqual(
      [
        "Passengers[0].PassportNo",
        "Passengers[0].DateOfBirth",
        "Passengers[0].GuardianDetails.PAN",
        "traveller.pan.number",
        "traveller.aadhaarNumber",
        "corporatePAN",
      ].sort(),
    );
    expect(JSON.stringify(paths)).not.toContain(PASSPORT.slice(-4) + "\"");
  });

  it("ignores real values and masks under non-identity keys (a name, a note)", () => {
    expect(findMaskedIdentityFields({ PassportNo: PASSPORT, DateOfBirth: DOB, PAN, remarks: "**urgent**" })).toEqual([]);
  });
});

describe("deep masking of stored supplier replies", () => {
  it("masks PAN, GuardianDetails, pan.number and visa numbers, keeps ObjectIds and dates intact", () => {
    const id = oid();
    const at = new Date("2026-12-01T00:00:00Z");
    const out: any = withholdIdentityDeep({
      _id: id,
      createdAt: at,
      raw: { Response: { FlightItinerary: { Passenger: [{ PassportNo: PASSPORT, DateOfBirth: DOB, PAN, GuardianDetails: { PAN, PassportNo: PASSPORT } }] } } },
      paxDetails: [{ pan: PAN }],
      heldLeadPAN: PAN,
      traveller: { pan: { number: PAN, docId: "d1" } },
      visaNumber: "V99887766",
      isPANRequired: true,
    });
    const s = JSON.stringify(out);
    for (const v of [PASSPORT, DOB, PAN, "V99887766"]) expect(s).not.toContain(v);
    expect(out._id).toBe(id);
    expect(out.createdAt).toBe(at);
    expect(out.traveller.pan.docId).toBe("d1");
    expect(out.isPANRequired).toBe(true);
  });

  it("masks the passport reads in visa extractedFields, keeps check results", () => {
    const out = withholdExtractedFields([
      { key: "documentNumber", value: PASSPORT },
      { key: "dateOfBirth", value: "900412" },
      { key: "mismatch_documentNumber_mrz", value: PASSPORT },
      { key: "check_documentNumber", value: "passed" },
      { key: "surname", value: "TRAVELLER" },
    ]);
    expect(JSON.stringify(out)).not.toContain(PASSPORT);
    expect(out.find((f) => f.key === "dateOfBirth")?.value).not.toBe("900412");
    expect(out.find((f) => f.key === "check_documentNumber")?.value).toBe("passed");
    expect(out.find((f) => f.key === "surname")?.value).toBe("TRAVELLER");
  });
});

describe("old tab, new backend: a mask is stopped before money or a supplier", () => {
  it("flight checkout with a masked passport and DOB: 400, no payment row, no Razorpay order, no TBO call", async () => {
    const res = await as(request(app).post("/api/sbt/flights/checkout")).send({
      kind: "flight",
      paymentMode: "GATEWAY",
      request: { ResultIndex: "OB1", TraceId: "trace-1", Passengers: [oldTabPassenger()] },
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(MASKED_IDENTITY_CODE);
    expect(res.body.error).toMatch(/Nothing has been charged/);
    expect(res.body.fields).toEqual(expect.arrayContaining(["request.Passengers[0].PassportNo", "request.Passengers[0].DateOfBirth"]));
    expect(JSON.stringify(res.body)).not.toContain(PASSPORT);
    expect(await col("sbtpayments").countDocuments()).toBe(0);
    expect(supplier.createRazorpayOrder).not.toHaveBeenCalled();
    expect(supplier.bookFlight).not.toHaveBeenCalled();
  });

  it.each([
    ["/api/sbt/flights/book", { Passengers: [oldTabPassenger()] }],
    ["/api/sbt/flights/ticket", { Passengers: [oldTabPassenger()] }],
    ["/api/sbt/flights/ticket-lcc", { Passengers: [oldTabPassenger()] }],
    // /bookings/save is NOT here: an already-made booking is always saved,
    // the hidden value removed (sbt.maskedAfterPayment.test.ts).
    ["/api/sbt/flights/checkout/abc/pay", { Passengers: [oldTabPassenger()] }],
    ["/api/sbt/hotels/book", { HotelRoomsDetails: [{ HotelPassenger: [{ FirstName: "Test", PAN: maskTailId(PAN) }] }] }],
    ["/api/sbt/hotels/checkout", { request: { CorporatePAN: maskTailId(PAN) } }],
    ["/api/sbt/hotels/bookings/abc/generate-voucher", { passengers: [{ paxId: "1", PAN: maskTailId(PAN) }] }],
    ["/api/sbt/requests", { type: "flight", passengerDetails: [{ dob: maskDateOfBirth(DOB) }] }],
  ])("%s refuses a masked value before anything else runs", async (path, body) => {
    const res = await as(request(app).post(path)).send(body);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe(MASKED_IDENTITY_CODE);
    expect(supplier.createRazorpayOrder).not.toHaveBeenCalled();
    expect(supplier.bookFlight).not.toHaveBeenCalled();
    expect(supplier.ticketFlight).not.toHaveBeenCalled();
    expect(supplier.ticketLCC).not.toHaveBeenCalled();
    expect(await col("sbtpayments").countDocuments()).toBe(0);
  });

  it("a stored checkout carrying a mask is refused at fulfilment, before the supplier handler runs", async () => {
    const out = await invokeHandler("flightTicketLcc", { body: { Passengers: [oldTabPassenger()] }, user: { id: String(USER) } });
    expect(out.status).toBe(400);
    expect(out.body.code).toBe(MASKED_IDENTITY_CODE);
    expect(supplier.ticketLCC).not.toHaveBeenCalled();
  });

  it("real values pass the guard (it only refuses masks)", async () => {
    const res = await as(request(app).post("/api/sbt/flights/book")).send({
      Passengers: [oldTabPassenger({ PassportNo: PASSPORT, DateOfBirth: DOB })],
    });
    expect(res.body.code).not.toBe(MASKED_IDENTITY_CODE);
  });
});
