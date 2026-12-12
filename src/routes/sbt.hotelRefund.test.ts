// apps/backend/src/routes/sbt.hotelRefund.test.ts
//
// SBT hotel refund status is three-state and comes from TBO only
// (services/sbtHotelRefund.ts):
//   - /book stamps it from the PreBook room on the server quote (IsRefundable,
//     else the cancellation tiers) and marks it refundableFromTbo;
//   - bookings/save never replaces it with the browser's flag;
//   - unknown is saved as null, never as refundable;
//   - older bookings (no marker) are worked out from their stored TBO data
//     when read — their stored flag was the browser's guess.
//
// Real: hotels router, checkout → /book → bookings/save, models, in-memory Mongo.
// Stubbed (as in sbt.houseTestMode.test.ts): auth / workspace headers, TBO hotel
// HTTP (fetch), TBO flight service, Razorpay, mail. Names are fictional.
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


/* hotel TBO over fetch — the PreBook room is set per test */
const BASE_ROOM = {
  Name: ["Deluxe"], BookingCode: "BC1", TotalFare: 10000, TotalTax: 1200, NetAmount: 10000,
  DayRates: [[{ BasePrice: 4400 }, { BasePrice: 4400 }]], MealType: "Room_Only",
};
let room: Record<string, unknown> = { ...BASE_ROOM };
const hotelBody = () => ({ Status: { Code: 200 }, HotelResult: [{ HotelCode: "H1", Currency: "INR", Rooms: [{ ...room }] }] });
let seq = 0;
function stubHotelFetch() {
  vi.stubGlobal("fetch", async (url: any) => {
    const u = String(url);
    if (/\/book\/?$/i.test(u)) {
      return new Response(JSON.stringify({ BookResult: {
        ResponseStatus: 1, BookingId: 6660000 + (++seq), ConfirmationNo: `CNF${seq}`, BookingRefNo: `REF${seq}`,
        HotelBookingStatus: "Confirmed", Status: 1, IsVoucherBooking: true, VoucherStatus: true,
      } }), { status: 200 });
    }
    if (/PreBook/i.test(u)) return new Response(JSON.stringify({ ResponseStatus: 1, ...hotelBody(), ValidationInfo: {} }), { status: 200 });
    return new Response(JSON.stringify(hotelBody()), { status: 200 });
  });
}

const { default: hotelsRouter } = await import("./sbt.hotels.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = "69679a7628330a58d29f2254";
const CUST_WS = oid();
const BOOKER = oid();

const as = (r: request.Test, userId: mongoose.Types.ObjectId = BOOKER, ws: string = String(CUST_WS)) =>
  r.set("x-test-user", JSON.stringify({ _id: String(userId), id: String(userId), sub: String(userId), email: `${userId}@test`, roles: ["EMPLOYEE"] }))
    .set("x-test-ws", ws);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-hotel-refund"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtpayments", "sbthotelbookings", "sbtwalletledgers", "travelbookings", "userpermissions"]) {
    await col(c).deleteMany({});
  }
  await col("users").insertOne({ _id: BOOKER, email: "booker@example.test", sbtEnabled: true, workspaceId: CUST_WS, roles: ["EMPLOYEE"] } as any);
  await col("customerworkspaces").insertMany([
    { _id: new mongoose.Types.ObjectId(HOUSE), status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
    { _id: CUST_WS, status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
  ] as any[]);
  for (const m of [...Object.values(tbo), ...Object.values(rzp), ...Object.values(hotelSvc), mail.sendMail]) (m as any).mockReset();
  hotelSvc.getBookingDetail.mockResolvedValue(null);
  mail.sendMail.mockResolvedValue({});
  room = { ...BASE_ROOM };
  stubHotelFetch();
});
afterEach(() => vi.unstubAllGlobals());

const guests = [{ Title: "Ms", FirstName: "Nandini", LastName: "Rao", PaxType: 1, LeadPassenger: true, Phone: "9876543210", Email: "nandini.rao@example.com" }];
const bookRequest = { BookingCode: "BC1", GuestNationality: "IN", destinationCountryCode: "IN", HotelRoomsDetails: [{ Guests: guests }] };

/** Search → PreBook → checkout (/book + bookings/save). The browser claims "refundable" every time. */
async function bookRoom() {
  await as(request(app).post("/api/sbt/hotels/search")).send({ HotelCodes: ["H1"], CheckIn: "2027-03-10", CheckOut: "2027-03-12", Rooms: [{ Adults: 1, Children: 0 }], CountryCode: "IN" });
  const pb = await as(request(app).post("/api/sbt/hotels/prebook")).send({ BookingCode: "BC1", searchPrice: 11000, countryCode: "IN" });
  expect(pb.status).toBe(200);
  const r = await as(request(app).post("/api/sbt/hotels/checkout")).send({
    kind: "HOTEL_BOOK", mode: "official", quoteId: pb.body.quoteId,
    request: { ...bookRequest, isRefundable: true },
    save: { hotelName: "Hotel Saffron Court", checkIn: "2027-03-10", checkOut: "2027-03-12", totalFare: 1, isRefundable: true },
  });
  expect(r.body.status).toBe("TICKETED");
  return (await col("sbthotelbookings").findOne({})) as any;
}

const FREE_UNTIL_8_MAR = [
  { FromDate: "01-03-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 },
  { FromDate: "09-03-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 },
];

describe("new bookings — /book stamps TBO's word; the browser's flag never wins", () => {
  it("TBO did not state refundability and gave no tiers → saved as null (unknown), not refundable", async () => {
    const b = await bookRoom();
    expect(b.isRefundable).toBeNull();
    expect(b.refundableFromTbo).toBe(true);
    const list = await as(request(app).get("/api/sbt/hotels/bookings"));
    expect(list.body.bookings[0].isRefundable).toBeNull();
    expect(list.body.bookings[0]).not.toHaveProperty("refundableFromTbo");
    const vs = await as(request(app).get(`/api/sbt/hotels/bookings/${b._id}/voucher-summary`));
    expect(vs.body.booking.isRefundable).toBeNull();
  });

  it("TBO IsRefundable false → saved false", async () => {
    room = { ...BASE_ROOM, IsRefundable: false };
    const b = await bookRoom();
    expect(b.isRefundable).toBe(false);
  });

  it("TBO IsRefundable true → saved true", async () => {
    room = { ...BASE_ROOM, IsRefundable: true, CancelPolicies: FREE_UNTIL_8_MAR };
    const b = await bookRoom();
    expect(b.isRefundable).toBe(true);
  });

  it("no IsRefundable, but TBO's tiers give a free window → saved true", async () => {
    room = { ...BASE_ROOM, CancelPolicies: FREE_UNTIL_8_MAR };
    const b = await bookRoom();
    expect(b.isRefundable).toBe(true);
  });
});

describe("older bookings — derived from their stored TBO data, no data change", () => {
  const old = (extra: Record<string, unknown>) => col("sbthotelbookings").insertOne({
    userId: BOOKER, workspaceId: CUST_WS, bookingId: String(7770000 + (++seq)), confirmationNo: `OLD${seq}`,
    hotelName: "Hotel Lotus Bay", checkIn: "2027-04-01", checkOut: "2027-04-03", totalFare: 9000,
    status: "CONFIRMED", isRefundable: true, cancelPolicies: [], ...extra,
  } as any);

  it("stored 'true' with no TBO data behind it → unknown (null)", async () => {
    const { insertedId } = await old({});
    const vs = await as(request(app).get(`/api/sbt/hotels/bookings/${insertedId}/voucher-summary`));
    expect(vs.body.booking.isRefundable).toBeNull();
    const after: any = await col("sbthotelbookings").findOne({ _id: insertedId });
    expect(after.isRefundable).toBe(true); // nothing written
  });

  it("stored TBO tiers all 100% → non-refundable", async () => {
    const { insertedId } = await old({ cancelPolicies: [{ FromDate: "01-03-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 }] });
    const vs = await as(request(app).get(`/api/sbt/hotels/bookings/${insertedId}/voucher-summary`));
    expect(vs.body.booking.isRefundable).toBe(false);
  });

  it("GetBookingDetail room says IsRefundable true → refundable", async () => {
    const { insertedId } = await old({ isRefundable: false, bookingDetailRaw: { HotelRoomsDetails: [{ IsRefundable: true }] } });
    const list = await as(request(app).get("/api/sbt/hotels/bookings"));
    const row = list.body.bookings.find((x: any) => String(x._id) === String(insertedId));
    expect(row.isRefundable).toBe(true);
  });
});

describe("GET /bookings/:id/cancel-preview — same refund-status rule as the voucher", () => {
  const seed = (extra: Record<string, unknown>) => col("sbthotelbookings").insertOne({
    userId: BOOKER, workspaceId: CUST_WS, bookingId: String(8880000 + (++seq)), confirmationNo: `PRV${seq}`,
    hotelName: "Hotel Lotus Bay", checkIn: "2030-04-01", checkOut: "2030-04-03", totalFare: 9000,
    status: "CONFIRMED", isRefundable: true, cancelPolicies: [], ...extra,
  } as any);

  it("no tiers → 'Cancellation as per hotel policy; exact refund confirmed after cancellation', no figures", async () => {
    const { insertedId } = await seed({});
    const r = await as(request(app).get(`/api/sbt/hotels/bookings/${insertedId}/cancel-preview`));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: "unknown", isFreeCancel: false, cancellationCharge: null, refundAmount: null });
    expect(r.body.policyApplied).toBe("Cancellation as per hotel policy; exact refund confirmed after cancellation");
  });

  it("a free tier covering now → free, full refund", async () => {
    const { insertedId } = await seed({ cancelPolicies: [
      { FromDate: "01-01-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 },
      { FromDate: "25-03-2030 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 },
    ] });
    const r = await as(request(app).get(`/api/sbt/hotels/bookings/${insertedId}/cancel-preview`));
    expect(r.body).toMatchObject({ status: "free", isFreeCancel: true, refundAmount: 9000 });
    expect(r.body.policyApplied).toMatch(/^Free cancellation until 24 Mar 2030/);
  });

  it("a charged tier covering now → the actual charge", async () => {
    const { insertedId } = await seed({ cancelPolicies: [{ FromDate: "01-01-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 50 }] });
    const r = await as(request(app).get(`/api/sbt/hotels/bookings/${insertedId}/cancel-preview`));
    expect(r.body).toMatchObject({ status: "charge", chargePercent: 50, cancellationCharge: 4500, refundAmount: 4500 });
  });

  it("TBO said non-refundable (new booking) → no refund", async () => {
    const { insertedId } = await seed({ refundableFromTbo: true, isRefundable: false });
    const r = await as(request(app).get(`/api/sbt/hotels/bookings/${insertedId}/cancel-preview`));
    expect(r.body).toMatchObject({ status: "non-refundable", refundAmount: 0 });
  });

  it("another user's booking → 404", async () => {
    const { insertedId } = await seed({ userId: oid() });
    const r = await as(request(app).get(`/api/sbt/hotels/bookings/${insertedId}/cancel-preview`));
    expect(r.status).toBe(404);
  });
});
