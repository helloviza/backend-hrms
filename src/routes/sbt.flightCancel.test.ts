// apps/backend/src/routes/sbt.flightCancel.test.ts
//
// SBT flight Cancel, end to end through the flights router:
//   • the preview shows TBO's live charge, else the stored fare-rule band
//     (corporate ₹99 + GST and fees), else no number — never a fixed ₹3,000;
//   • a real cancellation refunds what TBO refunds us (cost basis; the
//     Plumtrips service fee = our margin is kept and shown), not the whole
//     fare and not an estimate; a card-paid booking alerts ops with the exact
//     amount (no automatic gateway refund);
//   • a booking saved without fare rules reads them once from TBO
//     GetBookingDetails (read-only) and caches them;
//   • a pending TBO result credits nothing until GetChangeRequestStatus says
//     completed (the sweep), then exactly once; a rejection credits nothing;
//   • reschedule preview reads the reissue band.
//
// Real: flights router, services (sbtFlightCancel, sbtPaymentGate, sbtQuote),
//   models, in-memory Mongo. Stubbed: auth / workspace (headers), TBO flight
//   service calls, TBO loggers, mail. Fictional data only.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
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
      customerId: String(req.headers["x-test-ws-customer"] || ""),
      config: { features: { sbtEnabled: true, flightBookingEnabled: true, hotelBookingEnabled: true } },
    };
    next();
  },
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
const mailer = vi.hoisted(() => ({ sendMail: vi.fn(async () => ({})) }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), ...mailer }));
vi.mock("../utils/companySettings.js", async (orig) => ({
  ...(await orig<any>()),
  getCompanySettings: async () => ({ opsEmail: "ops@test", supportEmail: "support@test", accountManagerEmail: "" }),
}));

const tbo = vi.hoisted(() => ({
  cancelFlight: vi.fn(),
  getCancellationCharges: vi.fn(),
  getChangeRequestStatus: vi.fn(),
  getBookingDetails: vi.fn(),
}));
vi.mock("../services/tbo.flight.service.js", async (orig) => ({ ...(await orig<any>()), ...tbo }));

const { default: flightsRouter } = await import("./sbt.flights.js");
const { reserveOfficial } = await import("../services/sbtPaymentGate.js");
const { sweepPendingFlightCancellations } = await import("../services/sbtFlightCancel.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = "69679a7628330a58d29f2254";
const HOUSE_CUSTOMER = oid();
const STAFF = oid();
const asStaff = (r: request.Test) =>
  r.set("x-test-user", JSON.stringify({ _id: String(STAFF), id: String(STAFF), sub: String(STAFF), email: "desk@plumtrips.com", roles: ["SUPERADMIN"] }))
    .set("x-test-ws", HOUSE).set("x-test-ws-customer", String(HOUSE_CUSTOMER));

const PAID = 10805;
const NET = 10737.58; // our cost → Plumtrips service fee 67.42
const CORPORATE_99 = [[
  { JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "0", To: "3", Unit: "HOURS", Details: "Non Refundable" },
  { JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "3", To: "", Unit: "HOURS", Details: "INR 99.00" },
  { JourneyPoints: "BLR-DEL", Type: "Reissue", From: "3", To: "", Unit: "HOURS", Details: "INR 250" },
]];
/** IST wall-clock time `days` from now, no zone (as TBO sends departure times). */
const inDays = (days: number) => new Date(Date.now() + days * 864e5 + 5.5 * 36e5).toISOString().slice(0, 19);

const used = async () => ((await col("customerworkspaces").findOne({ _id: new mongoose.Types.ObjectId(HOUSE) })) as any).sbtOfficialBooking.used;

/** A ticketed business-wallet booking: ledger DEBIT through the real reserve + payment row + booking. */
async function walletBooking(extra: Record<string, unknown> = {}, mode: "OFFICIAL" | "RAZORPAY" = "OFFICIAL") {
  const payId = oid();
  const bookingId = oid();
  if (mode === "OFFICIAL") {
    const r: any = await reserveOfficial(
      { user: { _id: String(STAFF), sub: String(STAFF), roles: ["SUPERADMIN"] }, workspaceObjectId: new mongoose.Types.ObjectId(HOUSE) } as any,
      PAID, { key: `debit:${payId}`, reason: "BOOKING", paymentId: String(payId), product: "FLIGHT" },
    );
    expect(r.ok).toBe(true);
  }
  await col("sbtpayments").insertOne({
    _id: payId, product: "FLIGHT", mode, status: "TICKETED", ...(mode === "RAZORPAY" ? { razorpayPaymentId: "pay_TEST123" } : {}), userId: String(STAFF), workspaceId: HOUSE,
    amount: PAID, amountPaise: PAID * 100, bookingDocIds: [String(bookingId)], refunds: [], refundedPaise: 0, isTest: false,
  } as any);
  await col("sbtbookings").insertOne({
    _id: bookingId, userId: STAFF, workspaceId: new mongoose.Types.ObjectId(HOUSE), pnr: "TST099", bookingId: "91000099",
    status: "CONFIRMED", ticketingStatus: "TICKETED", isLCC: true, totalFare: PAID, netAmount: NET, extras: 0, paymentMode: mode === "OFFICIAL" ? "official" : "personal", baseFare: 8390, taxes: 2415, arrivalTime: inDays(15.1), currency: "INR", ticketIds: [9001],
    airlineCode: "QP", airlineName: "Test Air", flightNumber: "1000",
    origin: { code: "BLR", city: "Bengaluru" }, destination: { code: "DEL", city: "Delhi" }, departureTime: inDays(15),
    passengers: [{ paxType: "adult", firstName: "Test", lastName: "Traveller", isLead: true }],
    raw: { MiniFareRules: CORPORATE_99 }, cancelPolicies: [{ FareRuleDetail: "Fare rules not available" }],
    ...extra,
  } as any);
  return bookingId;
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-flight-cancel-test"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  await col("users").insertOne({ _id: STAFF, email: "desk@plumtrips.com", sbtEnabled: true, roles: ["SUPERADMIN"] } as any);
  await col("customerworkspaces").insertOne({
    _id: new mongoose.Types.ObjectId(HOUSE), status: "ACTIVE", customerId: String(HOUSE_CUSTOMER), companyName: "Plumtrips",
    sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 },
  } as any);
  for (const m of Object.values(tbo)) (m as any).mockReset();
  mailer.sendMail.mockClear();
  tbo.getBookingDetails.mockResolvedValue({ Response: { ResponseStatus: 1, FlightItinerary: {} } });
  tbo.getCancellationCharges.mockResolvedValue({ ok: false, raw: {}, error: { code: 1, message: "not supported for this airline" } });
});

const preview = async (id: unknown) => (await asStaff(request(app).get(`/api/sbt/flights/bookings/${id}/cancel-preview`))).body;
const cancel = (id: unknown) => asStaff(request(app).post(`/api/sbt/flights/bookings/${id}/cancel`)).send({});
const crReply = (ticket: Record<string, unknown>) => ({ Response: { ResponseStatus: 1, TicketCRInfo: [{ TicketId: 9001, Status: 1, ...ticket }] } });

describe("Cancel preview", () => {
  it("corporate fare ₹99: the fare-rule band ₹99 + GST (₹116.82), the refund from it — not ₹3,000", async () => {
    const id = await walletBooking();
    const p = await preview(id);
    expect(p).toMatchObject({
      canCancel: true, chargeSource: "FARE_RULES", farePaid: PAID, airlineFee: 99, airlineFeeGst: 17.82, cancellationCharge: 116.82,
      serviceFee: 67.42, serviceFeeLabel: "Plumtrips service fee (non-refundable)", refundAmount: 10620.76, gstExtra: true,
    });
    expect(p.policyText).not.toMatch(/approx/i);
    expect(tbo.getCancellationCharges).toHaveBeenCalledWith(expect.objectContaining({ BookingId: 91000099 }));
  });

  it("TBO's live charge wins when TBO answers", async () => {
    tbo.getCancellationCharges.mockResolvedValue({ ok: true, cancellationCharge: 450, currency: "INR", raw: {} });
    const p = await preview(await walletBooking());
    expect(p).toMatchObject({ chargeSource: "SUPPLIER", cancellationCharge: 450, serviceFee: 67.42, refundAmount: 10287.58 });
  });

  it("no fare-rule data → no number", async () => {
    const p = await preview(await walletBooking({ raw: {} }));
    expect(p).toMatchObject({ chargeSource: "NONE", cancellationCharge: null, refundAmount: null });
    expect(p.policyText).toBe("Cancellation charges as per airline fare rules; exact refund confirmed after cancellation.");
  });

  it("a non-refundable fare", async () => {
    const p = await preview(await walletBooking({ isRefundable: false, raw: {} }));
    expect(p).toMatchObject({ chargeSource: "NON_REFUNDABLE", isRefundable: false, cancellationCharge: null });
  });
});

describe("Cancel — the refund is what TBO settles", () => {
  it("TBO completes at once: the wallet gets TBO's refund (cost basis), the service fee is kept and shown", async () => {
    const id = await walletBooking();
    expect(await used()).toBe(PAID);
    tbo.cancelFlight.mockResolvedValue(crReply({
      ChangeRequestId: 701, ChangeRequestStatus: 4, CancellationCharge: 99, RefundedAmount: 10620.58, ServiceTaxOnRAF: 18, CreditNoteNo: "CN/TEST/1",
    }));
    const r = await cancel(id);
    expect(r.status).toBe(200);
    const b: any = await col("sbtbookings").findOne({ _id: id });
    expect(b).toMatchObject({ status: "CANCELLED", cancellationCharge: 184.42, refundedAmount: 10620.58, changeRequestId: "701" });
    expect(b.cancellation).toMatchObject({
      refundStatus: "SETTLED", supplierRefunded: 10620.58, refundDue: 10620.58, serviceFee: 67.42, airlineCharge: 117, farePaid: PAID,
      credited: 10620.58, payoutMode: "WALLET",
    });
    expect(await used()).toBeCloseTo(184.42, 2);
    // Shown openly: fare paid − airline charge − service fee = refund. Never TBO's per-ticket replies.
    expect(r.body.booking.cancellation).toEqual(expect.objectContaining({
      refundStatus: "SETTLED", farePaid: PAID, airlineCharge: 117, serviceFee: 67.42, refundDue: 10620.58,
    }));
    expect(r.body.booking.cancellation.tickets).toBeUndefined();
    expect(mailer.sendMail).not.toHaveBeenCalled();
  });

  it("TBO pending: nothing credited until GetChangeRequestStatus completes, then once", async () => {
    const id = await walletBooking();
    tbo.cancelFlight.mockResolvedValue(crReply({ ChangeRequestId: 702, ChangeRequestStatus: 1 }));
    expect((await cancel(id)).status).toBe(200);
    let b: any = await col("sbtbookings").findOne({ _id: id });
    expect(b.status).toBe("CANCELLED");
    expect(b.cancellation.refundStatus).toBe("PENDING");
    expect(b.cancellationCharge).toBeUndefined();
    expect(b.refundedAmount).toBeUndefined();
    expect(await used()).toBe(PAID); // no estimate credited

    tbo.getChangeRequestStatus.mockResolvedValue({ ResponseStatus: 1, ChangeRequestId: 702, ChangeRequestStatus: 7 });
    expect(await sweepPendingFlightCancellations()).toEqual({ PENDING: 1 });
    expect(await used()).toBe(PAID);

    tbo.getChangeRequestStatus.mockResolvedValue({ ResponseStatus: 1, ChangeRequestId: 702, ChangeRequestStatus: 4, CancellationCharge: 99, RefundedAmount: 10600, ServiceTaxOnRAF: 18 });
    expect(await sweepPendingFlightCancellations()).toEqual({ SETTLED: 1 });
    b = await col("sbtbookings").findOne({ _id: id });
    expect(b.cancellation).toMatchObject({ refundStatus: "SETTLED", refundDue: 10600, credited: 10600 });
    expect(await used()).toBe(PAID - 10600);

    // Nothing left to sweep; the wallet is credited once.
    expect(await sweepPendingFlightCancellations()).toEqual({});
    expect(await col("sbtwalletledgers").countDocuments({ type: "CREDIT" })).toBe(1);
  });

  it("TBO rejects: nothing credited, flagged for ops", async () => {
    const id = await walletBooking();
    tbo.cancelFlight.mockResolvedValue(crReply({ ChangeRequestId: 703, ChangeRequestStatus: 5 }));
    expect((await cancel(id)).status).toBe(200);
    const b: any = await col("sbtbookings").findOne({ _id: id });
    expect(b.cancellation.refundStatus).toBe("REJECTED");
    expect(await used()).toBe(PAID);
    expect(mailer.sendMail).toHaveBeenCalledWith(expect.objectContaining({ subject: expect.stringMatching(/REJECTED/) }));
  });

  it("card-paid (Razorpay): no automatic refund — ops get the exact amount", async () => {
    const id = await walletBooking({}, "RAZORPAY");
    tbo.cancelFlight.mockResolvedValue(crReply({ ChangeRequestId: 705, ChangeRequestStatus: 4, CancellationCharge: 99, RefundedAmount: 10620.58, ServiceTaxOnRAF: 18 }));
    expect((await cancel(id)).status).toBe(200);
    const b: any = await col("sbtbookings").findOne({ _id: id });
    expect(b.cancellation).toMatchObject({ refundStatus: "SETTLED", refundDue: 10620.58, credited: 0, payoutMode: "MANUAL" });
    expect(await col("sbtwalletledgers").countDocuments()).toBe(0);
    const p: any = await col("sbtpayments").findOne({ mode: "RAZORPAY" });
    expect(p.refundedPaise).toBe(0); // nothing sent to the gateway
    expect(mailer.sendMail).toHaveBeenCalledTimes(1);
    const mail = (mailer.sendMail.mock.calls[0] as any[])[0];
    expect(mail.subject).toContain("refund ₹10620.58 to pay by hand");
    expect(mail.html).toContain("TST099");
    expect(mail.html).toContain("Plumtrips service fee (non-refundable) ₹67.42");
  });

  it("a GDS fare: GetCancellationCharges is only a quote, never the settled refund", async () => {
    const id = await walletBooking({ isLCC: false });
    tbo.getCancellationCharges.mockResolvedValue({ ok: true, cancellationCharge: 1200, currency: "INR", raw: {} });
    tbo.cancelFlight.mockResolvedValue(crReply({ ChangeRequestId: 704, ChangeRequestStatus: 1 }));
    expect((await cancel(id)).status).toBe(200);
    const b: any = await col("sbtbookings").findOne({ _id: id });
    expect(b.cancellation).toMatchObject({ refundStatus: "PENDING", quotedCharge: 1200 });
    expect(b.cancellationCharge).toBeUndefined();
    expect(await used()).toBe(PAID);
  });

  it("not ticketed: no airline charge is recorded (it used to record the fixed estimate)", async () => {
    const id = await walletBooking({ ticketingStatus: "PENDING" });
    expect((await cancel(id)).status).toBe(200);
    const b: any = await col("sbtbookings").findOne({ _id: id });
    expect(b).toMatchObject({ cancellationCharge: 0, refundedAmount: PAID });
    expect(tbo.cancelFlight).not.toHaveBeenCalled();
  });
});

describe("Bookings saved without fare rules", () => {
  it("reads them once from TBO GetBookingDetails (read-only) and caches them on the booking", async () => {
    const id = await walletBooking({ raw: {}, cancelPolicies: [] });
    tbo.getBookingDetails.mockResolvedValue({ Response: { ResponseStatus: 1, FlightItinerary: { MiniFareRules: CORPORATE_99 } } });
    expect(await preview(id)).toMatchObject({ chargeSource: "FARE_RULES", airlineFee: 99, cancellationCharge: 116.82 });
    expect(tbo.getBookingDetails).toHaveBeenCalledTimes(1);
    expect(tbo.getBookingDetails).toHaveBeenCalledWith(expect.objectContaining({ bookingId: "91000099" }));
    const b: any = await col("sbtbookings").findOne({ _id: id });
    expect(b.cancelRules.fetchedAt).toBeInstanceOf(Date);
    expect(b.cancelRules.miniFareRules).toEqual(CORPORATE_99);
    expect(await preview(id)).toMatchObject({ chargeSource: "FARE_RULES", cancellationCharge: 116.82 });
    expect(tbo.getBookingDetails).toHaveBeenCalledTimes(1); // cached
    expect(tbo.cancelFlight).not.toHaveBeenCalled(); // a preview never cancels
  });

  it("TBO has none either → no number, and that is cached too", async () => {
    const id = await walletBooking({ raw: {}, cancelPolicies: [] });
    expect(await preview(id)).toMatchObject({ chargeSource: "NONE", cancellationCharge: null });
    await preview(id);
    expect(tbo.getBookingDetails).toHaveBeenCalledTimes(1);
  });
});

describe("Reschedule preview", () => {
  it("reads the reissue band (it used to sum fields TBO never sends → ₹0)", async () => {
    const r = await asStaff(request(app).get(`/api/sbt/flights/bookings/${await walletBooking()}/reissue-preview`));
    expect(r.body).toMatchObject({ reissueCharges: 250, reissueAllowed: true });
    expect(r.body.reissueChargesNote).toMatch(/GST and fees/);
  });
});
