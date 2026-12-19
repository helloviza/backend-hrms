// apps/backend/src/routes/sbt.hotelQcFixes.test.ts
//
// Hotel booking QC fixes (docs/audits/hotel-booking-qc-2026-12-19.md).
//
//   F1  a Book attempt with no usable answer (the price-change re-Book timing
//       out, a crash after the call) is UNCERTAIN: no refund, Ops alerted, the
//       booking flagged for its TBO check. Only TBO's own record settles it —
//       confirmed (the checkout completes) or failed (refunded).
//   2a  the hourly stale-PENDING sweep asks TBO first; it never writes a booking
//       off blind — only TBO's "failed / no booking" closes it.
//   2b  bookings/save never takes the booking's status from the browser.
//   2c  search and PreBook send the one session clock (absolute expiry).
//   2g  an area / hotel booking saves its hotel's own city; a domestic hotel
//       the master lacks (stored HotelDetails only) never gets the
//       international margin.
//   + IST dates (F23), "Taj MG Road" ranking, city-name tidy.
//
// Real: hotels router, services/sbtFulfil + sbtPaymentGate + sbtHotelUncertain,
//   jobs/orphan-pending-cleanup + deferred-status-check, models, in-memory Mongo.
// Stubbed: auth / workspace (headers), TBO over fetch, GetBookingDetail, mail.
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
vi.mock("../jobs/static-data-refresh.js", async (orig) => {
  const real = await orig<any>();
  return {
    normalizeSearch: real.normalizeSearch,
    resolveCityCodeAgainstCatalog: () => null,
    resolveCityCode: () => null,
    // The hotel master lacks these hotels (as the 8 Goa hotels in QC).
    TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }), limit: () => ({ lean: async () => [] }) }) },
    TBOCity: { find: () => ({ select: () => ({ lean: async () => [] }), lean: async () => [] }), findOne: () => ({ select: () => ({ lean: async () => null }) }) },
    TBOCountry: { find: () => ({ lean: async () => [] }) },
  };
});
const hotelSvc = vi.hoisted(() => ({ generateHotelVoucher: vi.fn(), getBookingDetail: vi.fn(async (): Promise<any> => null) }));
vi.mock("../services/tbo.hotel.service.js", async (orig) => ({ ...(await orig<any>()), ...hotelSvc }));
const rzp = vi.hoisted(() => ({
  createRazorpayOrder: vi.fn(), fetchRazorpayPayment: vi.fn(), captureRazorpayPayment: vi.fn(), refundRazorpayPayment: vi.fn(),
}));
vi.mock("../services/sbtRazorpay.js", async (orig) => ({ ...(await orig<any>()), ...rzp }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn(async () => ({})) }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: mail.sendMail }));
vi.mock("../utils/companySettings.js", async (orig) => ({
  ...(await orig<any>()),
  getCompanySettings: async () => ({ opsEmail: "ops@test", supportEmail: "support@test", accountManagerEmail: "" }),
}));

/* A real-shaped TBO BookingCode: its third part is the Book's TraceId. */
const TRACE = "42aba0ed-fba0-11f1-afbb-0e468eb22b1e";
const CODE = `H1!TB!1!TB!${TRACE}!TB!N!TB!AFF!`;
const HOTEL_ROOM = {
  Name: ["Deluxe"], BookingCode: CODE, TotalFare: 10000, TotalTax: 1200, NetAmount: 10000,
  DayRates: [[{ BasePrice: 4400 }, { BasePrice: 4400 }]], MealType: "Room_Only", IsRefundable: true,
};
const hotelBody = (code = CODE) => ({ Status: { Code: 200 }, HotelResult: [{ HotelCode: "H1", Currency: "INR", Rooms: [{ ...HOTEL_ROOM, BookingCode: code }] }] });

/** What each TBO Book call answers, in order; the last one repeats. */
type BookStep = Record<string, unknown> | "timeout" | "network";
let bookSteps: BookStep[] = [];
let bookCalls = 0;
function stubFetch() {
  vi.stubGlobal("fetch", async (url: any, init?: any) => {
    const u = String(url);
    if (/\/book\/?$/i.test(u)) {
      const step = bookSteps[Math.min(bookCalls, bookSteps.length - 1)];
      bookCalls++;
      if (step === "timeout") throw new DOMException("The operation was aborted.", "AbortError");
      if (step === "network") throw new TypeError("fetch failed");
      return new Response(JSON.stringify({ BookResult: step }), { status: 200 });
    }
    const code = JSON.parse(String(init?.body || "{}"))?.BookingCode || CODE;
    if (/PreBook/i.test(u)) return new Response(JSON.stringify({ ResponseStatus: 1, ...hotelBody(code), ValidationInfo: {} }), { status: 200 });
    return new Response(JSON.stringify(hotelBody()), { status: 200 });
  });
}
const CONFIRMED_BOOK = {
  ResponseStatus: 1, BookingId: 5550001, ConfirmationNo: "CNF1", BookingRefNo: "REF1",
  HotelBookingStatus: "Confirmed", Status: 1, IsVoucherBooking: true, VoucherStatus: true,
};

const { default: hotelsRouter } = await import("./sbt.hotels.js");
const session = await import("../services/sbtSessionAge.js");
const uncertain = await import("../services/sbtHotelUncertain.js");
const { runOrphanPendingCleanup } = await import("../jobs/orphan-pending-cleanup.js");
const { runDeferredStatusCheck } = await import("../jobs/deferred-status-check.js");
const { parseTBODate, formatTBODate } = await import("../lib/tbo-date.js");
const { tidyCityName } = await import("../services/tbo.hotel.shared.js");
const { catalogMatchTier, withAreasAfterCities } = await import("./sbt.hotels.js");
const { hotelCountries, hotelHomes } = await import("../services/sbtMargin.js");
const { searchHotels } = await import("../services/tbo.hotel.search.service.js");
const SBTPayment = (await import("../models/SBTPayment.js")).default;
const app = express();
app.use(express.json());
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const BOOKER = oid();
const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);

const as = (r: request.Test, userId = BOOKER) =>
  r.set("x-test-user", JSON.stringify({ _id: String(userId), id: String(userId), sub: String(userId), email: "u@test", roles: ["CUSTOMER"] }))
    .set("x-test-ws", String(WS));
const spend = async () => ((await col("customerworkspaces").findOne({ _id: WS })) as any).sbtOfficialBooking.used;

const guests = [{ Title: "Ms", FirstName: "Lata", LastName: "Iyer", PaxType: 1, LeadPassenger: true, Phone: "9876543210", Email: "lata.iyer@example.com" }];
const bookRequest = (code = CODE) => ({ BookingCode: code, GuestNationality: "IN", destinationCountryCode: "IN", HotelRoomsDetails: [{ Guests: guests }] });
const hotelSave = { hotelName: "Hotel One", hotelCode: "H1", checkIn: "2027-01-10", checkOut: "2027-01-12", totalFare: 1 };
const prebook = (code = CODE) =>
  as(request(app).post("/api/sbt/hotels/prebook")).send({ BookingCode: code, searchPrice: 11000, countryCode: "IN" });
const checkout = (quoteId: string, code = CODE) =>
  as(request(app).post("/api/sbt/hotels/checkout")).send({ kind: "HOTEL_BOOK", mode: "official", quoteId, request: bookRequest(code), save: hotelSave });

/** A fresh search for CODE, PreBook, then pay with the company wallet. */
async function payAndBook() {
  await session.recordSupplierSearch("HOTEL", [CODE], ago(2 * MIN));
  const pb = await prebook();
  expect(pb.status).toBe(200);
  return checkout(pb.body.quoteId);
}
const bookingDoc = async () => (await col("sbthotelbookings").findOne({})) as any;
const paymentRow = async () => (await col("sbtpayments").findOne({})) as any;
const opsMails = () => mail.sendMail.mock.calls.map((c: any[]) => String(c[0]?.subject || ""));

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-hotel-qc-fixes-test"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
  await mongoose.model("SBTSupplierSearch").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtpayments", "sbthotelbookings", "sbtwalletledgers",
    "sbtsuppliersearches", "travelbookings", "userpermissions", "tbohoteldetails", "sbthotelrefunds"]) {
    await col(c).deleteMany({});
  }
  await col("users").insertOne({ _id: BOOKER, email: "booker@test", sbtEnabled: true, sbtRole: null } as any);
  await col("customerworkspaces").insertOne({
    _id: WS, status: "ACTIVE", customerId: oid(),
    sbtOfficialBooking: { enabled: true, creditLimit: 100000, used: 0 },
  } as any);
  for (const m of [...Object.values(rzp), ...Object.values(hotelSvc), mail.sendMail]) (m as any).mockReset();
  hotelSvc.getBookingDetail.mockResolvedValue(null);
  mail.sendMail.mockResolvedValue({});
  bookSteps = [CONFIRMED_BOOK];
  bookCalls = 0;
  stubFetch();
});
afterEach(() => vi.unstubAllGlobals());

/* ── F1 ── */

describe("F1 — a Book with no usable answer is UNCERTAIN: never refunded on a guess", () => {
  it("unchanged: TBO confirms at once → booked, checkout TICKETED", async () => {
    const r = await payAndBook();
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    expect((await bookingDoc()).status).toBe("CONFIRMED");
  });

  it("price drops at Book, the re-sent Book times out → NEEDS_OPS uncertain, no refund, Ops alerted, TBO check scheduled", async () => {
    bookSteps = [{ ResponseStatus: 1, IsPriceChanged: true, NetAmount: 9000, BookingId: 0 }, "timeout"];
    const r = await payAndBook();
    expect(bookCalls).toBe(2);
    expect(r.body.status).toBe("NEEDS_OPS");

    const row = await paymentRow();
    expect(row.status).toBe("NEEDS_OPS");
    expect(row.failureCode).toBe("SUPPLIER_UNCERTAIN");
    expect(row.clientReferenceId).toBeTruthy();
    expect(row.refundedAt).toBeFalsy();
    expect(await spend()).toBeGreaterThan(0); // the wallet reservation stands
    expect(await col("sbtwalletledgers").countDocuments({ type: { $in: ["REFUND", "CREDIT"] } })).toBe(0);

    const doc = await bookingDoc();
    expect(doc.status).toBe("PENDING");
    expect(doc.bookOutcome).toBe("UNCERTAIN");
    expect(doc.bookTraceId).toBe(TRACE);
    expect(doc.clientReferenceId).toBe(row.clientReferenceId);
    expect(doc.statusCheckDone).toBe(false);
    expect(new Date(doc.pendingStatusCheckAt).getTime()).toBeGreaterThan(Date.now());
    expect(opsMails().some((s) => /outcome unknown/i.test(s))).toBe(true);
  });

  it("the first Book times out with no BookingId → uncertain, no refund", async () => {
    bookSteps = ["timeout"];
    const r = await payAndBook();
    expect(r.body.status).toBe("NEEDS_OPS");
    expect((await paymentRow()).failureCode).toBe("SUPPLIER_UNCERTAIN");
    expect(await spend()).toBeGreaterThan(0);
    expect((await bookingDoc()).bookOutcome).toBe("UNCERTAIN");
  });

  it("TBO's own answer still refunds: the price rises at Book → FARE_CHANGED, refunded", async () => {
    bookSteps = [{ ResponseStatus: 1, IsPriceChanged: true, NetAmount: 12000, BookingId: 0 }];
    const r = await payAndBook();
    expect(r.body.status).not.toBe("NEEDS_OPS");
    expect((await paymentRow()).status).toBe("REFUNDED");
    expect(await spend()).toBe(0);
  });

  it("TBO's own answer: the re-sent Book reports another price change → refunded, not uncertain", async () => {
    bookSteps = [{ ResponseStatus: 1, IsPriceChanged: true, NetAmount: 9000, BookingId: 0 },
      { ResponseStatus: 1, IsPriceChanged: true, NetAmount: 8800, BookingId: 0 }];
    await payAndBook();
    expect((await paymentRow()).status).toBe("REFUNDED");
    expect((await bookingDoc()).status).toBe("FAILED");
  });

  describe("settling from TBO's record (the deferred check)", () => {
    async function uncertainCheckout() {
      bookSteps = [{ ResponseStatus: 1, IsPriceChanged: true, NetAmount: 9000, BookingId: 0 }, "timeout"];
      await payAndBook();
      const doc = await bookingDoc();
      // The first check is due 2 min after Book: make it due now.
      await col("sbthotelbookings").updateOne({ _id: doc._id }, { $set: { pendingStatusCheckAt: ago(1000) } });
      mail.sendMail.mockClear();
      return doc;
    }

    it("TBO has the booking → CONFIRMED, checkout TICKETED, nothing refunded, Ops told", async () => {
      const doc = await uncertainCheckout();
      hotelSvc.getBookingDetail.mockResolvedValue({
        ResponseStatus: 1, BookingId: 7770001, ConfirmationNo: "CNF-T", HotelBookingStatus: "Vouchered",
        VoucherStatus: true, Status: 1, ClientReferenceId: doc.clientReferenceId, LastCancellationDate: "09-01-2027 23:59:59",
      });
      await runDeferredStatusCheck(String(doc._id));
      expect(hotelSvc.getBookingDetail).toHaveBeenCalledWith([{ mode: "traceId", traceId: TRACE }], expect.anything());
      const after = await bookingDoc();
      expect(after.status).toBe("CONFIRMED");
      expect(after.bookOutcome).toBe("CONFIRMED_BY_TBO");
      expect(after.bookingId).toBe("7770001");
      // F23: TBO's deadline is IST — 23:59 IST = 18:29 UTC.
      expect(new Date(after.lastCancellationDate).toISOString()).toBe("2027-01-09T18:29:59.000Z");
      const row = await paymentRow();
      expect(row.status).toBe("TICKETED");
      expect(row.bookingDocIds?.length).toBe(1);
      expect(await spend()).toBeGreaterThan(0);
      expect(opsMails().some((s) => /CONFIRMED by TBO/i.test(s))).toBe(true);
    });

    it("TBO says BookFailed → FAILED and only then refunded", async () => {
      const doc = await uncertainCheckout();
      hotelSvc.getBookingDetail.mockResolvedValue({ ResponseStatus: 1, BookingId: 0, HotelBookingStatus: "BookFailed", Status: 0 });
      await runDeferredStatusCheck(String(doc._id));
      expect((await bookingDoc()).status).toBe("FAILED");
      expect((await bookingDoc()).bookOutcome).toBe("FAILED_BY_TBO");
      expect((await paymentRow()).status).toBe("REFUNDED");
      expect(await spend()).toBe(0);
    });

    it("TBO cannot say (no reply) → unchanged: PENDING, NEEDS_OPS, no refund; re-checked later", async () => {
      const doc = await uncertainCheckout();
      hotelSvc.getBookingDetail.mockRejectedValue(new Error("GetBookingDetail failed all lookup modes. Errors: mode=traceId: fetch failed"));
      await runDeferredStatusCheck(String(doc._id));
      const after = await bookingDoc();
      expect(after.status).toBe("PENDING");
      expect(after.bookOutcome).toBe("UNCERTAIN");
      expect(after.statusCheckDone).toBe(false);
      expect(new Date(after.pendingStatusCheckAt).getTime()).toBeGreaterThan(Date.now());
      expect((await paymentRow()).status).toBe("NEEDS_OPS");
      expect(await spend()).toBeGreaterThan(0);
    });

    it("a 'no booking' reply right after the timeout is not trusted yet; 30 min on it closes the booking (refunded)", async () => {
      const doc = await uncertainCheckout();
      hotelSvc.getBookingDetail.mockRejectedValue(new Error("GetBookingDetail failed all lookup modes. Errors: No booking found for this TraceId"));
      const early = await uncertain.settleUncertainHotelBooking(String(doc._id), { via: "test" });
      expect(early.outcome).toBe("UNKNOWN");
      expect((await paymentRow()).status).toBe("NEEDS_OPS");
      await col("sbthotelbookings").updateOne({ _id: doc._id }, { $set: { uncertainSince: ago(31 * MIN) } });
      const later = await uncertain.settleUncertainHotelBooking(String(doc._id), { via: "test" });
      expect(later.outcome).toBe("FAILED");
      expect((await paymentRow()).status).toBe("REFUNDED");
    });

    it("a TBO record carrying another client reference is not ours → unknown, nothing moves", async () => {
      const doc = await uncertainCheckout();
      hotelSvc.getBookingDetail.mockResolvedValue({ ResponseStatus: 1, BookingId: 1, HotelBookingStatus: "Confirmed", Status: 1, ClientReferenceId: "someone-else" });
      const r = await uncertain.settleUncertainHotelBooking(String(doc._id), { via: "test" });
      expect(r.outcome).toBe("UNKNOWN");
      expect((await paymentRow()).status).toBe("NEEDS_OPS");
    });
  });
});

/* ── 2a ── */

describe("2a — stale PENDING (no BookingId): TBO is asked before any write-off", () => {
  const stale = (extra: Record<string, unknown> = {}) => col("sbthotelbookings").insertOne({
    clientReferenceId: `ref-${Math.random()}`, status: "PENDING", userId: BOOKER, workspaceId: WS,
    bookingId: "", createdAt: ago(2 * 60 * MIN), updatedAt: ago(2 * 60 * MIN), ...extra,
  } as any);

  it("TBO unreachable → stays PENDING (never ORPHAN_CLEANED), Ops alerted once", async () => {
    await stale({ bookTraceId: TRACE });
    hotelSvc.getBookingDetail.mockRejectedValue(new Error("GetBookingDetail failed all lookup modes. Errors: mode=traceId: timeout"));
    await runOrphanPendingCleanup();
    await runOrphanPendingCleanup();
    const doc = await bookingDoc();
    expect(doc.status).toBe("PENDING");
    expect(doc.bookOutcome).toBe("UNCERTAIN");
    expect(opsMails().filter((s) => /still unknown/i.test(s))).toHaveLength(1);
  });

  it("no BookingId and no TraceId: nothing to ask TBO → stays PENDING for Ops", async () => {
    await stale();
    await runOrphanPendingCleanup();
    expect((await bookingDoc()).status).toBe("PENDING");
    expect(hotelSvc.getBookingDetail).not.toHaveBeenCalled();
  });

  it("TBO confirms nothing exists → closed FAILED (the only write-off)", async () => {
    await stale({ bookTraceId: TRACE });
    hotelSvc.getBookingDetail.mockRejectedValue(new Error("GetBookingDetail failed all lookup modes. Errors: Booking not found"));
    await runOrphanPendingCleanup();
    const doc = await bookingDoc();
    expect(doc.status).toBe("FAILED");
    expect(doc.bookOutcome).toBe("FAILED_BY_TBO");
  });

  it("TBO has it → CONFIRMED, not written off", async () => {
    await stale({ bookTraceId: TRACE });
    hotelSvc.getBookingDetail.mockResolvedValue({ ResponseStatus: 1, BookingId: 8880001, HotelBookingStatus: "Vouchered", VoucherStatus: true, Status: 1 });
    await runOrphanPendingCleanup();
    const doc = await bookingDoc();
    expect(doc.status).toBe("CONFIRMED");
    expect(doc.bookingId).toBe("8880001");
  });
});

/* ── 2b ── */

describe("2b — bookings/save: the server decides the status, never the browser", () => {
  const save = (body: Record<string, unknown>) => as(request(app).post("/api/sbt/hotels/bookings/save")).send(body);
  const paidRow = (clientReferenceId: string, extra: Record<string, unknown> = {}) => SBTPayment.create({
    product: "HOTEL", mode: "OFFICIAL", status: "CLAIMED", userId: String(BOOKER), workspaceId: String(WS),
    amount: 11000, amountPaise: 1100000, clientReferenceId, ...extra,
  } as any);
  const forged = { status: "CONFIRMED", isVouchered: true, isHeld: false, voucherStatus: "GENERATED", failureReason: "" };

  it("a forged CONFIRMED on a booking TBO failed is ignored: it stays FAILED", async () => {
    await col("sbthotelbookings").insertOne({
      clientReferenceId: "REF-F", status: "FAILED", failureReason: "TBO BookFailed", isVouchered: false,
      userId: BOOKER, workspaceId: WS, bookingId: "0",
    } as any);
    await paidRow("REF-F");
    const r = await save({ ...hotelSave, ...forged, clientReferenceId: "REF-F", bookingId: "0" });
    expect(r.status).toBe(200);
    const doc = (await col("sbthotelbookings").findOne({ clientReferenceId: "REF-F" })) as any;
    expect(doc.status).toBe("FAILED");
    expect(doc.isVouchered).toBe(false);
    expect(doc.failureReason).toBe("TBO BookFailed");
    expect(await col("sbthotelbookings").countDocuments({})).toBe(1);
  });

  it("a forged CONFIRMED on an uncertain booking is ignored: it stays PENDING / UNCERTAIN", async () => {
    await col("sbthotelbookings").insertOne({
      clientReferenceId: "REF-U", status: "PENDING", bookOutcome: "UNCERTAIN", userId: BOOKER, workspaceId: WS, bookingId: "",
    } as any);
    await paidRow("REF-U");
    await save({ ...hotelSave, ...forged, clientReferenceId: "REF-U", bookingId: "123" });
    const doc = (await col("sbthotelbookings").findOne({ clientReferenceId: "REF-U" })) as any;
    expect(doc.status).toBe("PENDING");
    expect(doc.bookOutcome).toBe("UNCERTAIN");
  });

  it("no server record + a TBO BookingId: PENDING with a TBO check, whatever the body says", async () => {
    await paidRow("REF-N", { tboBookingId: "4440001" });
    await save({ ...hotelSave, ...forged, clientReferenceId: "REF-N", bookingId: "4440001" });
    const doc = (await col("sbthotelbookings").findOne({ bookingId: "4440001" })) as any;
    expect(doc.status).toBe("PENDING");
    expect(doc.isVouchered).toBe(false);
    expect(doc.statusCheckDone).toBe(false);
    expect(doc.pendingStatusCheckAt).toBeTruthy();
  });

  it("no server record and no TBO BookingId: FAILED, even if the body says CONFIRMED", async () => {
    await paidRow("REF-Z");
    await save({ ...hotelSave, ...forged, clientReferenceId: "REF-Z", bookingId: "" });
    const doc = (await col("sbthotelbookings").findOne({ clientReferenceId: "REF-Z" })) as any;
    expect(doc.status).toBe("FAILED");
  });

  it("unchanged: a normal checkout save keeps /book's CONFIRMED", async () => {
    const r = await payAndBook();
    expect(r.body.status).toBe("TICKETED");
    const doc = await bookingDoc();
    expect(doc.status).toBe("CONFIRMED");
    expect(doc.hotelName).toBe("Hotel One");
  });
});

/* ── 2c ── */

describe("2c — one session clock: the server's absolute expiry", () => {
  it("PreBook sends searchedAt + 40 min and the server's now", async () => {
    await session.recordSupplierSearch("HOTEL", [CODE], ago(10 * MIN));
    const pb = await prebook();
    expect(pb.status).toBe(200);
    const q = (await col("sbtquotes").findOne({ quoteId: pb.body.quoteId })) as any;
    expect(Date.parse(pb.body.sessionExpiresAt)).toBe(new Date(q.searchedAt).getTime() + 40 * MIN);
    const left = Date.parse(pb.body.sessionExpiresAt) - Date.parse(pb.body.serverNow);
    expect(left).toBeGreaterThan(29 * MIN);
    expect(left).toBeLessThanOrEqual(30 * MIN);
  });

  it("search sends the same clock, started when its BookingCodes were recorded", async () => {
    const r = await as(request(app).post("/api/sbt/hotels/search"))
      .send({ HotelCodes: ["H1"], CheckIn: "2027-01-10", CheckOut: "2027-01-12", Rooms: [{ Adults: 1, Children: 0 }], CountryCode: "IN" });
    expect(r.status).toBe(200);
    const searchedAt = await session.searchedAtOf("HOTEL", CODE);
    expect(Date.parse(r.body.sessionExpiresAt)).toBe(searchedAt!.getTime() + 40 * MIN);
    expect(Number.isFinite(Date.parse(r.body.serverNow))).toBe(true);
  });
});

/* ── 2g ── */

describe("2g — an area / hotel booking's city, and domestic margin for hotels the master lacks", () => {
  beforeEach(async () => {
    await col("tbohoteldetails").insertOne({ hotelCode: "H1", cityCode: "100589", cityName: "Bardez", countryCode: "IN" } as any);
  });

  it("the hotel master lacks the hotel: its stored HotelDetails row says IN → domestic", async () => {
    expect((await hotelCountries(["H1"])).get("H1")).toBe("IN");
    expect((await hotelHomes(["H1"])).get("H1")).toEqual({ cityCode: "100589", countryCode: "IN" });
    // Found nowhere: the area row's country is the last fallback.
    expect((await hotelCountries(["H9"], undefined, "IN")).get("H9")).toBe("IN");
    expect((await hotelCountries(["H9"])).get("H9")).toBe("");
  });

  it("an area search prices a domestic hotel as domestic and carries the hotel's city code", async () => {
    await col("tbohoteldetails").deleteMany({});
    const r = await searchHotels({
      HotelCodes: ["H1"], CheckIn: "2027-01-10", CheckOut: "2027-01-12", Rooms: [{ Adults: 1, Children: 0 }],
      CountryCode: "IN", GuestNationality: "IN", workspaceId: WS as any,
      HotelMeta: [{ HotelCode: "H1", HotelName: "Hotel One", Latitude: "15.5", Longitude: "73.8", HotelRating: "3", Address: "", CityName: "Bardez ", CountryName: "India", CountryCode: "IN", CityCode: "100589" }],
    } as any);
    expect((r as any).ok).toBe(true);
    const h = (r as any).hotels[0];
    expect(h._isInternational).toBe(false);
    expect(h.CityCode).toBe("100589");
    expect(h.CityName).toBe("Bardez");
  });

  it("save with no CityCode (area booking) takes the hotel's own city", async () => {
    const r = await payAndBook();
    expect(r.body.status).toBe("TICKETED");
    expect((await bookingDoc()).cityCode).toBe("100589");
  });
});

/* ── Low ── */

describe("low — IST dates, ranking, tidy names, TraceId", () => {
  it("F23: TBO's zoneless dates are IST", () => {
    expect(parseTBODate("09-01-2027 23:59:59")!.toISOString()).toBe("2027-01-09T18:29:59.000Z");
    expect(parseTBODate("09-01-2027")!.toISOString()).toBe("2027-01-08T18:30:00.000Z");
    expect(parseTBODate("2027-01-09T23:59:59")!.toISOString()).toBe("2027-01-09T18:29:59.000Z");
    expect(parseTBODate("2027-01-09T18:29:59Z")!.toISOString()).toBe("2027-01-09T18:29:59.000Z");
    expect(parseTBODate("nope")).toBeNull();
    expect(formatTBODate(new Date("2027-01-09T18:29:59Z"))).toBe("09-01-2027 23:59:59");
  });

  it("'Taj MG Road': a close hotel-name match leads the hotel and weak city rows; areas stay before hotels", () => {
    expect(catalogMatchTier("Taj MG Road Bengaluru", "Taj MG Road")).toBe(1);
    expect(catalogMatchTier("Taj MG Road", "taj mg road")).toBe(0);
    expect(catalogMatchTier("Road Town", "Taj MG Road")).toBe(3);
    expect(catalogMatchTier("Bengaluru", "bengal")).toBe(1);
    const rows = [
      { type: "hotel", HotelName: "Taj MG Road Bengaluru", Match: 1 },
      { type: "city", CityName: "Road Town", Match: 3 },
      { type: "hotel", HotelName: "Other", Match: 3 },
    ];
    const out = withAreasAfterCities(rows as any[], [{ type: "area", AreaName: "MG Road" }] as any[]);
    expect(out.map((r: any) => r.type)).toEqual(["area", "hotel", "city", "hotel"]);
    // A city matching the text stays first, areas right after it.
    const withCity = withAreasAfterCities([{ type: "city", Match: 1 }, ...rows] as any[], [{ type: "area" }] as any[]);
    expect(withCity.map((r: any) => r.type)).toEqual(["city", "area", "hotel", "city", "hotel"]);
    // Unchanged: rows without Match (live fallback / typo match) — areas after the cities.
    const old = withAreasAfterCities([{ type: "city" }, { type: "city" }, { type: "hotel" }] as any[], [{ type: "area" }] as any[]);
    expect(old.map((r: any) => r.type)).toEqual(["city", "city", "area", "hotel"]);
  });

  it("TBO city names lose stray spaces", () => {
    expect(tidyCityName(" Bengaluru  ")).toBe("Bengaluru");
    expect(tidyCityName("Goa  , India")).toBe("Goa, India");
    expect(tidyCityName(null)).toBe("");
  });

  it("the Book TraceId is the BookingCode's third part", () => {
    expect(uncertain.tboTraceIdOf(CODE)).toBe(TRACE);
    expect(uncertain.tboTraceIdOf("H1!TB!1")).toBe("");
    expect(uncertain.tboTraceIdOf("")).toBe("");
  });
});
