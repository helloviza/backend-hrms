// apps/backend/src/routes/sbt.flightTboSync.test.ts
//
// SBT flight bookings cancelled OUTSIDE Plumbox (TBO portal / the airline) are
// never refunded twice (services/sbtFlightTboSync.ts):
//   • cancelled on TBO, then Cancel clicked in Plumbox → no change request, no
//     credit, "Already cancelled with the airline", ops emailed;
//   • the sync finds a full / partial / one-leg-of-a-round-trip cancellation →
//     recorded, nothing credited ("Refund pending airline confirmation");
//   • TBO's refund pending, then confirmed (TBO change-request status, or ops) →
//     credited once on cost basis (service fee kept); card-paid → ops email;
//   • Plumbox cancel, then a sync → never a second credit;
//   • TBO error / timeout → backs off, the run stops after errors in a row; the
//     Cancel guard lets a normal cancel go ahead.
//
// Real: flights router, services (sbtFlightTboSync, sbtFlightCancel,
//   sbtPaymentGate, sbtQuote), models, in-memory Mongo. Stubbed: auth /
//   workspace (headers), TBO flight service calls, TBO loggers, mail.
//   Fictional data only.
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
const mailer = vi.hoisted(() => ({ sendMail: vi.fn(async (_mail: any) => ({})) }));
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
const sync = await import("../services/sbtFlightTboSync.js");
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
const SERVICE_FEE = 67.42;
const inDays = (days: number) => new Date(Date.now() + days * 864e5 + 5.5 * 36e5).toISOString().slice(0, 19);
const FARE = { BaseFare: 4000, Tax: 1000 }; // equal per passenger → each half of the booking

const used = async () => ((await col("customerworkspaces").findOne({ _id: new mongoose.Types.ObjectId(HOUSE) })) as any).sbtOfficialBooking.used;
const credits = async () => col("sbtwalletledgers").countDocuments({ type: "CREDIT" });
const refunds = async (bookingDocId: unknown) => col("sbtflightrefunds").find({ bookingDocId }).sort({ unitKey: 1 }).toArray();
const booking = async (id: unknown) => (await col("sbtbookings").findOne({ _id: id as any })) as any;
const opsMails = (re: RegExp) => mailer.sendMail.mock.calls.filter((c: any[]) => re.test(String(c[0]?.subject ?? "")));

/** A ticketed booking: ledger DEBIT through the real reserve (wallet) + payment row + booking. */
async function flightBooking(extra: Record<string, unknown> = {}, mode: "OFFICIAL" | "RAZORPAY" = "OFFICIAL", paxCount = 1) {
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
    _id: payId, product: "FLIGHT", mode, status: "TICKETED", ...(mode === "RAZORPAY" ? { razorpayPaymentId: "pay_TEST123" } : {}),
    userId: String(STAFF), workspaceId: HOUSE, amount: PAID, amountPaise: PAID * 100, bookingDocIds: [String(bookingId)],
    refunds: [], refundedPaise: 0, isTest: false,
  } as any);
  await col("sbtbookings").insertOne({
    _id: bookingId, userId: STAFF, workspaceId: new mongoose.Types.ObjectId(HOUSE), pnr: "TST100", bookingId: "91000100",
    status: "CONFIRMED", ticketingStatus: "TICKETED", isLCC: true, totalFare: PAID, netAmount: NET, extras: 0,
    paymentMode: mode === "OFFICIAL" ? "official" : "personal", baseFare: 8390, taxes: 2415, currency: "INR",
    ticketIds: Array.from({ length: paxCount }, (_, i) => 9001 + i),
    airlineCode: "QP", airlineName: "Test Air", flightNumber: "1000",
    origin: { code: "BLR", city: "Bengaluru" }, destination: { code: "DEL", city: "Delhi" },
    departureTime: inDays(15), arrivalTime: inDays(15.1),
    passengers: Array.from({ length: paxCount }, (_, i) => ({ paxType: "adult", firstName: "Test", lastName: `Traveller${i + 1}`, isLead: i === 0, fare: FARE })),
    raw: {}, cancelPolicies: [],
    ...extra,
  } as any);
  return bookingId;
}

/** A GetBookingDetails reply (fictional). */
// Shaped like real production replies (CloudWatch, 2026-12-13): a ticketed
// booking reads Status 5, InvoiceStatus 3, CancellationCharges null,
// PenaltyCharges with empty-string amounts, Ticket.Status "OK", segments
// "HK"/"Confirmed". Values are fictional.
const details = (itinerary: Record<string, unknown>) => ({ Response: { ResponseStatus: 1, TraceId: "00000000-test", FlightItinerary: {
  BookingId: 91000100, PNR: "TST100", IsLCC: true, NonRefundable: false, Status: 5, InvoiceStatus: 3,
  CancellationCharges: null, PenaltyCharges: { ReissueCharge: "", CancellationCharge: "" },
  ...itinerary,
} } });
const pax = (statuses: string[], ticketExtra: Record<string, unknown> = {}) =>
  statuses.map((Status, i) => ({ FirstName: "Test", LastName: `Traveller${i + 1}`, Ticket: {
    TicketId: 9001 + i, TicketNumber: `000000000${i}`, IssueDate: "2026-12-01T10:00:00", ValidatingAirline: "000",
    Remarks: "", ServiceFeeDisplayType: 0, Status, ConjunctionNumber: "", TicketType: "N", ...ticketExtra,
  } }));
const seg = (o: string, d: string, trip: number, Status = "HK") =>
  ({ TripIndicator: trip, Status, FlightStatus: Status === "XX" ? "Cancelled" : "Confirmed", Origin: { Airport: { AirportCode: o } }, Destination: { Airport: { AirportCode: d } } });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-flight-tbo-sync-test"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
  await mongoose.model("SBTFlightRefund").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  await col("users").insertOne({ _id: STAFF, email: "desk@plumtrips.com", firstName: "Test", lastName: "Opsdesk", sbtEnabled: true, roles: ["SUPERADMIN"] } as any);
  await col("customerworkspaces").insertOne({
    _id: new mongoose.Types.ObjectId(HOUSE), status: "ACTIVE", customerId: String(HOUSE_CUSTOMER), companyName: "Plumtrips",
    sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 },
  } as any);
  for (const m of Object.values(tbo)) (m as any).mockReset();
  mailer.sendMail.mockClear();
  tbo.getBookingDetails.mockResolvedValue(details({ Passenger: pax(["OK"]), Segments: [seg("BLR", "DEL", 1)] }));
  tbo.getCancellationCharges.mockResolvedValue({ ok: false, raw: {}, error: { code: 1, message: "not supported" } });
});

const cancel = (id: unknown) => asStaff(request(app).post(`/api/sbt/flights/bookings/${id}/cancel`)).send({});
const preview = async (id: unknown) => (await asStaff(request(app).get(`/api/sbt/flights/bookings/${id}/cancel-preview`))).body;
const confirm = (refundId: unknown, body: Record<string, unknown>) =>
  asStaff(request(app).post(`/api/sbt/flights/admin/flight-refunds/${refundId}/confirm`)).send(body);
const syncAll = (now = new Date()) => sync.runTboStatusSync({ now, gapMs: 0 });

/* ───────────────────────── reading TBO ───────────────────────── */

describe("readTboStatus — what GetBookingDetails says", () => {
  it("booking status 12 (TBO: Cancelled) → the whole booking", () => {
    expect(sync.readTboStatus(details({ Status: 12, Passenger: pax(["OK"]) })).state).toBe("FULL");
  });
  it("every ticket cancelled → the whole booking; one of two → partial", () => {
    expect(sync.readTboStatus(details({ Passenger: pax(["Cancelled", "Cancelled"]) })).state).toBe("FULL");
    const r = sync.readTboStatus(details({ Passenger: pax(["OK", "Cancelled"]) }));
    expect(r.state).toBe("PARTIAL");
    expect(sync.cancelUnits(r).map((u) => u.unitKey)).toEqual(["t:9002"]);
  });
  it("the return leg's segment XX → that leg only", () => {
    const r = sync.readTboStatus(details({ Passenger: pax(["OK"]), Segments: [seg("BLR", "DEL", 1), seg("DEL", "BLR", 2, "XX")] }));
    expect(r.state).toBe("PARTIAL");
    expect(sync.cancelUnits(r).map((u) => u.unitKey)).toEqual(["s:DEL-BLR"]);
  });
  it("issued tickets and confirmed segments → nothing", () => {
    expect(sync.readTboStatus(details({ Status: 1, Passenger: pax(["OK", "OK"]), Segments: [seg("BLR", "DEL", 1)] })).state).toBe("NONE");
  });
  it("a real ticketed reply (Status 5, ticket OK, HK) is not cancelled and not unfamiliar", () => {
    const reply = details({ Passenger: pax(["OK", "OK"]), Segments: [seg("DEL", "BLR", 1)] });
    expect(sync.readTboStatus(reply)).toMatchObject({ readable: true, state: "NONE", bookingStatus: 5 });
    expect(sync.readTboStatus(reply).supplierCharge).toBeUndefined(); // "" is no charge
    expect(sync.unfamiliarStatus(reply)).toBeNull();
  });
  it("TBO's charge comes from PenaltyCharges.CancellationCharge (a string)", () => {
    const r = sync.readTboStatus(details({ Status: 12, Passenger: pax(["Cancelled"]), PenaltyCharges: { ReissueCharge: "", CancellationCharge: "3500" } }));
    expect(r).toMatchObject({ state: "FULL", supplierCharge: 3500 });
  });
  it("a status never seen on a real reply is reported (status fields only, no names)", () => {
    const odd = sync.unfamiliarStatus(details({ Status: 12, Passenger: pax(["Cancelled"]), Segments: [seg("DEL", "BLR", 1, "XX")] }));
    expect(odd).toMatchObject({ Status: 12, tickets: ["Cancelled"], segments: ["XX/Cancelled"] });
    expect(JSON.stringify(odd)).not.toMatch(/Traveller|Test/);
  });
  it("an error reply or an empty itinerary is unreadable — never read as cancelled", () => {
    expect(sync.readTboStatus({ Response: { ResponseStatus: 2, Error: { ErrorMessage: "Booking under process" } } }))
      .toMatchObject({ readable: false, state: "NONE" });
    expect(sync.readTboStatus({ Response: { ResponseStatus: 1, FlightItinerary: {} } })).toMatchObject({ readable: false });
  });
});

/* ───────────────────────── 1. Cancel guard ───────────────────────── */

describe("Cancelled on TBO, then Cancel clicked in Plumbox", () => {
  it("no change request, nothing credited, 'Already cancelled with the airline', ops emailed", async () => {
    const id = await flightBooking();
    tbo.getBookingDetails.mockResolvedValue(details({ Status: 12, Passenger: pax(["Cancelled"]) }));
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, alreadyCancelled: true, message: "Already cancelled with the airline" });
    expect(res.body.booking).toMatchObject({ status: "CANCELLED", cancellation: { refundStatus: "AWAITING_SUPPLIER", source: "EXTERNAL" } });
    expect(tbo.cancelFlight).not.toHaveBeenCalled();
    expect(await used()).toBe(PAID); // nothing credited
    expect(await credits()).toBe(0);
    const recs = await refunds(id);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ unitKey: "ALL", source: "EXTERNAL", status: "AWAITING_SUPPLIER", detectedVia: "CANCEL_GUARD" });
    const mails = opsMails(/cancelled OUTSIDE Plumbox/);
    expect(mails).toHaveLength(1);
    expect(String(mails[0][0].html)).toMatch(/NOT credited/);

    // A second click: already cancelled, nothing more.
    expect((await cancel(id)).status).toBe(400);
    expect(await refunds(id)).toHaveLength(1);
    expect(tbo.cancelFlight).not.toHaveBeenCalled();
  });

  it("one passenger already cancelled with the airline: the rest is not cancelled online", async () => {
    const id = await flightBooking({}, "OFFICIAL", 2);
    tbo.getBookingDetails.mockResolvedValue(details({ Passenger: pax(["OK", "Cancelled"]) }));
    const res = await cancel(id);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PARTLY_CANCELLED_WITH_AIRLINE");
    expect(tbo.cancelFlight).not.toHaveBeenCalled();
    expect((await booking(id)).status).toBe("CONFIRMED");
    expect((await refunds(id)).map((r: any) => r.unitKey)).toEqual(["t:9002"]);
    expect(await preview(id)).toMatchObject({ canCancel: false });
  });

  it("TBO times out: the Cancel goes ahead as usual (TBO itself refuses a cancelled ticket)", async () => {
    const id = await flightBooking();
    tbo.getBookingDetails.mockRejectedValue(new Error("timeout of 10000ms exceeded"));
    tbo.cancelFlight.mockResolvedValue({ Response: { ResponseStatus: 1, TicketCRInfo: [{ TicketId: 9001, ChangeRequestId: 555, ChangeRequestStatus: 1 }] } });
    const res = await cancel(id);
    expect(res.status).toBe(200);
    expect(tbo.cancelFlight).toHaveBeenCalledTimes(1);
    expect((await booking(id)).cancellation).toMatchObject({ refundStatus: "PENDING" });
    expect(await refunds(id)).toHaveLength(0);
  });
});

/* ───────────────────────── 2. Sync ───────────────────────── */

describe("Sync finds a cancellation made outside Plumbox", () => {
  it("full: booking cancelled (source EXTERNAL), refund pending, nothing credited, no change/cancel call", async () => {
    const id = await flightBooking();
    tbo.getBookingDetails.mockResolvedValue(details({ Passenger: pax(["Cancelled"]), PenaltyCharges: { ReissueCharge: "", CancellationCharge: "3500" } }));
    expect(await syncAll()).toMatchObject({ FULL: 1 });
    const b = await booking(id);
    expect(b).toMatchObject({ status: "CANCELLED", cancellation: { source: "EXTERNAL", refundStatus: "AWAITING_SUPPLIER", supplierCharge: 3500 } });
    expect(b.tboSync.done).toBe(true);
    expect(await used()).toBe(PAID);
    expect(tbo.cancelFlight).not.toHaveBeenCalled();
    expect(tbo.getChangeRequestStatus).not.toHaveBeenCalled();
    expect(opsMails(/cancelled OUTSIDE Plumbox/)).toHaveLength(1);
  });

  it("partial: one of two passengers — booking stands, Manual Booking noted (invoiced → credit note), once only", async () => {
    const id = await flightBooking({}, "OFFICIAL", 2);
    await col("manualbookings").insertOne({ _id: oid(), bookingRef: "MB-TEST-0001", status: "INVOICED", notes: "", sbtLink: { bookingId: id } } as any);
    tbo.getBookingDetails.mockResolvedValue(details({ Passenger: pax(["OK", "Cancelled"]) }));
    expect(await syncAll()).toMatchObject({ PARTIAL: 1 });
    const b = await booking(id);
    expect(b.status).toBe("CONFIRMED");
    expect(b.externalCancellation).toMatchObject({ state: "PARTIAL", units: [{ unitKey: "t:9002", kind: "PASSENGER", refundStatus: "AWAITING_SUPPLIER" }] });
    const mb = (await col("manualbookings").findOne({ bookingRef: "MB-TEST-0001" })) as any;
    expect(mb.notes).toMatch(/Partly cancelled with the airline outside Plumbox: Passenger 2/);
    const mails = opsMails(/partly cancelled OUTSIDE Plumbox/);
    expect(mails).toHaveLength(1);
    expect(String(mails[0][0].html)).toMatch(/INVOICED — a credit note may be needed/);
    expect(await used()).toBe(PAID);

    // The next due run sees the same: no new record, no second email.
    await col("sbtbookings").updateOne({ _id: id }, { $set: { "tboSync.nextCheckAt": new Date(Date.now() - 1000) } });
    await syncAll();
    expect(await refunds(id)).toHaveLength(1);
    expect(opsMails(/partly cancelled OUTSIDE Plumbox/)).toHaveLength(1);
  });

  it("one leg of a round trip (two legs, two TBO bookings): only that leg is cancelled", async () => {
    const out = await flightBooking({ bookingId: "91000201", tripType: "RETURN", legIndex: 0, multiCityGroupId: "RT-TEST" });
    const ret = await flightBooking({ bookingId: "91000202", tripType: "RETURN", legIndex: 1, multiCityGroupId: "RT-TEST", departureTime: inDays(18) });
    tbo.getBookingDetails.mockImplementation(async ({ bookingId }: any) =>
      bookingId === "91000202" ? details({ Status: 12, Passenger: pax(["Cancelled"]) }) : details({ Passenger: pax(["OK"]) }));
    await syncAll();
    expect((await booking(out)).status).toBe("CONFIRMED");
    expect((await booking(ret))).toMatchObject({ status: "CANCELLED", cancellation: { source: "EXTERNAL" } });
    expect(await refunds(out)).toHaveLength(0);
  });

  it("one leg of a round trip (one GDS booking): the return segment XX → that leg only", async () => {
    const id = await flightBooking();
    tbo.getBookingDetails.mockResolvedValue(details({ Passenger: pax(["OK"]), Segments: [seg("BLR", "DEL", 1), seg("DEL", "BLR", 2, "XX")] }));
    await syncAll();
    const b = await booking(id);
    expect(b.status).toBe("CONFIRMED");
    expect(b.externalCancellation.units).toEqual([expect.objectContaining({ unitKey: "s:DEL-BLR", kind: "SEGMENT" })]);
  });

  it("schedule: 4 h inside 30 days, daily beyond, one look just after departure, then done", () => {
    const now = new Date("2026-12-13T00:00:00Z");
    expect(sync.nextSync(40 * 24, now)).toEqual({ nextCheckAt: new Date(now.getTime() + 24 * 36e5), done: false });
    expect(sync.nextSync(10 * 24, now)).toEqual({ nextCheckAt: new Date(now.getTime() + 4 * 36e5), done: false });
    expect(sync.nextSync(1, now)).toEqual({ nextCheckAt: new Date(now.getTime() + 3 * 36e5), done: false }); // departure + 2 h
    expect(sync.nextSync(-2, now)).toEqual({ done: true });
  });

  it("a flight that departed days ago, or a test booking, is not synced", async () => {
    await flightBooking({ departureTime: inDays(-5) });
    await flightBooking({ isTest: true });
    expect(await syncAll()).toEqual({});
    expect(tbo.getBookingDetails).not.toHaveBeenCalled();
  });
});

/* ───────────────────────── 3. Refund once TBO confirms ───────────────────────── */

describe("Refund for an outside cancellation", () => {
  it("TBO's change request pending → nothing; completed → credited once (cost basis, service fee kept)", async () => {
    const id = await flightBooking();
    tbo.getBookingDetails.mockResolvedValue(details({ Status: 12, Passenger: pax(["Cancelled"], { ChangeRequestId: 777 }) }));
    await syncAll();
    const [rec] = await refunds(id);
    expect(rec.changeRequestIds).toEqual([777]);

    tbo.getChangeRequestStatus.mockResolvedValue({ Response: { ResponseStatus: 1, ChangeRequestStatus: 2 } });
    expect(await sync.followExternalRefunds()).toMatchObject({ PENDING: 1 });
    expect(await used()).toBe(PAID);
    expect((await booking(id)).cancellation.refundStatus).toBe("AWAITING_SUPPLIER");

    tbo.getChangeRequestStatus.mockResolvedValue({ Response: { ResponseStatus: 1, ChangeRequestStatus: 4, RefundedAmount: 9000, CancellationCharge: 1737.58 } });
    expect(await sync.followExternalRefunds()).toMatchObject({ CREDITED: 1 });
    expect(await used()).toBe(PAID - 9000);
    expect((await booking(id)).cancellation).toMatchObject({
      refundStatus: "SETTLED", source: "EXTERNAL", refundDue: 9000, serviceFee: SERVICE_FEE, payoutMode: "WALLET", farePaid: PAID,
    });
    // Again (and the regular sweep): nothing more.
    expect(await sync.followExternalRefunds()).toEqual({});
    await sweepPendingFlightCancellations();
    expect(await credits()).toBe(1);
    expect(await used()).toBe(PAID - 9000);
  });

  it("ops confirm TBO's refund: credited once; a second confirm is refused", async () => {
    const id = await flightBooking();
    tbo.getBookingDetails.mockResolvedValue(details({ Status: 12, Passenger: pax(["Cancelled"]) }));
    await syncAll();
    const [rec] = await refunds(id);
    const r1 = await confirm(rec._id, { supplierRefunded: 20000, creditNoteNo: "CN-TEST-1" }); // more than paid − fee: capped
    expect(r1.status).toBe(200);
    expect(r1.body).toMatchObject({ ok: true, status: "CREDITED", refundDue: PAID - SERVICE_FEE });
    expect((await confirm(rec._id, { supplierRefunded: 20000 })).status).toBe(409);
    expect(await credits()).toBe(1);
    expect(await used()).toBeCloseTo(SERVICE_FEE, 2); // the service fee stays used
    expect((await refunds(id))[0]).toMatchObject({ status: "CREDITED", confirmedBy: "OPS", creditNoteNo: "CN-TEST-1" });
  });

  it("one passenger of two: refund capped at that passenger's share; the other stays flyable", async () => {
    const id = await flightBooking({}, "OFFICIAL", 2);
    tbo.getBookingDetails.mockResolvedValue(details({ Passenger: pax(["OK", "Cancelled"]) }));
    await syncAll();
    const [rec] = await refunds(id);
    const r = await confirm(rec._id, { supplierRefunded: 9000 });
    const half = Math.round(((PAID - SERVICE_FEE) / 2) * 100) / 100;
    expect(r.body).toMatchObject({ status: "CREDITED", refundDue: half });
    expect((await booking(id)).externalCancellation.units[0]).toMatchObject({ refundStatus: "CREDITED", refundDue: half });
    expect((await booking(id)).status).toBe("CONFIRMED");
  });

  it("card-paid: no wallet credit, ops get the exact amount to pay by hand", async () => {
    const id = await flightBooking({}, "RAZORPAY");
    tbo.getBookingDetails.mockResolvedValue(details({ Status: 12, Passenger: pax(["Cancelled"]) }));
    await syncAll();
    const [rec] = await refunds(id);
    const r = await confirm(rec._id, { supplierRefunded: 5000 });
    expect(r.body).toMatchObject({ status: "MANUAL_DUE", refundDue: 5000, credited: 0 });
    expect(await credits()).toBe(0);
    const mails = opsMails(/refund ₹5000 to pay by hand/);
    expect(mails).toHaveLength(1);
    expect(String(mails[0][0].html)).toMatch(/No automatic gateway refund/);
  });
});

/* ───────────────────────── 4. Plumbox cancel, then sync ───────────────────────── */

describe("Plumbox cancel, then a sync: never a second credit", () => {
  it("our own cancellation settles once; the sync leaves the booking alone", async () => {
    const id = await flightBooking();
    tbo.cancelFlight.mockResolvedValue({ Response: { ResponseStatus: 1, TicketCRInfo: [{ TicketId: 9001, ChangeRequestId: 900, ChangeRequestStatus: 4, RefundedAmount: 9500, CancellationCharge: 1237.58 }] } });
    expect((await cancel(id)).status).toBe(200);
    expect(await credits()).toBe(1);
    expect(await used()).toBe(PAID - 9500);
    expect((await refunds(id))).toEqual([expect.objectContaining({ unitKey: "ALL", source: "PLUMBOX", status: "CREDITED" })]);

    // TBO now shows the booking cancelled — the sync neither picks it up nor credits.
    tbo.getBookingDetails.mockResolvedValue(details({ Status: 12, Passenger: pax(["Cancelled"]) }));
    expect(await syncAll()).toEqual({});
    expect(await sync.syncFlightBooking(await booking(id))).toBe("SKIPPED");
    expect(await sync.applyTboRead(await booking(id), sync.readTboStatus(details({ Status: 12, Passenger: pax(["Cancelled"]) })), "SYNC"))
      .toMatchObject({ applied: false, skipped: "PLUMBOX_CANCELLATION" });
    expect(await credits()).toBe(1);
    expect(await refunds(id)).toHaveLength(1);
  });

  it("an outside cancellation already refunded, then our settlement arrives: not credited again, ops told", async () => {
    const id = await flightBooking();
    tbo.getBookingDetails.mockResolvedValue(details({ Status: 12, Passenger: pax(["Cancelled"]) }));
    await syncAll();
    const [rec] = await refunds(id);
    await confirm(rec._id, { supplierRefunded: 9000 });
    expect(await credits()).toBe(1);
    // A Plumbox settlement for the same booking somehow reaches the pay-out step.
    await col("sbtbookings").updateOne({ _id: id }, { $set: { "cancellation.refundStatus": "PENDING", "cancellation.source": "PLUMBOX" } });
    const { applySettlement } = await import("../services/sbtFlightCancel.js");
    const r = await applySettlement(id, [{ changeRequestId: 1, ticketId: 9001, changeRequestStatus: 4, refundedAmount: 9000 }]);
    expect(r).toMatchObject({ settled: true, credited: 0 });
    expect(await credits()).toBe(1);
    expect((await booking(id)).cancellation.refundStatus).toBe("NEEDS_OPS");
    expect(opsMails(/NOT credited again/)).toHaveLength(1);
  });
});

/* ───────────────────────── 5. TBO errors ───────────────────────── */

describe("TBO error / timeout during the sync", () => {
  it("a failing booking backs off (30 min, then 1 h) and nothing changes", async () => {
    const id = await flightBooking();
    tbo.getBookingDetails.mockRejectedValue(new Error("ETIMEDOUT"));
    const t0 = new Date();
    expect(await syncAll(t0)).toMatchObject({ ERROR: 1 });
    let b = await booking(id);
    expect(b.status).toBe("CONFIRMED");
    expect(b.tboSync).toMatchObject({ errorCount: 1, lastState: "UNREADABLE" });
    expect(new Date(b.tboSync.nextCheckAt).getTime()).toBe(t0.getTime() + 30 * 60_000);

    const t1 = new Date(t0.getTime() + 31 * 60_000);
    tbo.getBookingDetails.mockResolvedValue({ Response: { ResponseStatus: 2, Error: { ErrorMessage: "Your request could not be processed as booking under process." } } });
    await syncAll(t1);
    b = await booking(id);
    expect(b.tboSync.errorCount).toBe(2);
    expect(new Date(b.tboSync.nextCheckAt).getTime()).toBe(t1.getTime() + 60 * 60_000);
    expect(await refunds(id)).toHaveLength(0);
  });

  it("three errors in a row stop the run (the rest wait for the next run)", async () => {
    for (let i = 0; i < 5; i++) await flightBooking({ bookingId: `9100030${i}` });
    tbo.getBookingDetails.mockRejectedValue(new Error("502 Bad Gateway"));
    expect(await syncAll()).toMatchObject({ ERROR: 3, STOPPED: 1 });
    expect(tbo.getBookingDetails).toHaveBeenCalledTimes(3);
  });
});

/* ───────────────────────── Ops screen API ───────────────────────── */

describe("Ops flight-refunds screen API", () => {
  const preview = (refundId: unknown, body: Record<string, unknown>) =>
    asStaff(request(app).post(`/api/sbt/flights/admin/flight-refunds/${refundId}/preview`)).send(body);
  const list = (view: string) => asStaff(request(app).get(`/api/sbt/flights/admin/flight-refunds?view=${view}`));

  async function pendingPassenger(mode: "OFFICIAL" | "RAZORPAY" = "OFFICIAL") {
    const id = await flightBooking({}, mode, 2);
    tbo.getBookingDetails.mockResolvedValue(details({ Passenger: pax(["OK", "Cancelled"]), PenaltyCharges: { ReissueCharge: "", CancellationCharge: "1200" } }));
    await syncAll();
    const [rec] = await refunds(id);
    return { id, rec };
  }

  it("lists pending refunds with booking, PNR, passenger/leg, wallet or card, detected date, TBO charge", async () => {
    await pendingPassenger();
    const res = await list("pending");
    expect(res.status).toBe(200);
    expect(res.body.refunds).toHaveLength(1);
    expect(res.body.refunds[0]).toMatchObject({
      kind: "PASSENGER", label: expect.stringMatching(/^Passenger 2/), status: "AWAITING_SUPPLIER", detectedVia: "SYNC",
      booking: { pnr: "TST100", tboBookingId: "91000100", paidBy: "WALLET", route: "BLR-DEL" },
    });
    expect(res.body.refunds[0].detectedAt).toBeTruthy();
    expect((await list("done")).body.refunds).toHaveLength(0);
  });

  it("the preview shows exactly what the confirmation then credits, and credits nothing itself", async () => {
    const { rec } = await pendingPassenger();
    const p = await preview(rec._id, { supplierRefunded: 9000 });
    const half = Math.round(((PAID - SERVICE_FEE) / 2) * 100) / 100;
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ awaiting: true, refundDue: half, cap: half, paid: PAID, serviceFee: SERVICE_FEE, payoutMode: "WALLET" });
    expect(await credits()).toBe(0);
    const c = await confirm(rec._id, { supplierRefunded: 9000, note: "TBO refund seen in the agency statement" });
    expect(c.body).toMatchObject({ status: "CREDITED", refundDue: p.body.refundDue });
  });

  it("card-paid: the preview says the refund is paid by hand", async () => {
    const { rec } = await pendingPassenger("RAZORPAY");
    expect((await preview(rec._id, { supplierRefunded: 1000 })).body).toMatchObject({ refundDue: 1000, payoutMode: "MANUAL" });
  });

  it("records who confirmed, when, and the note; the settled list shows it", async () => {
    const { rec } = await pendingPassenger();
    const before = Date.now();
    await confirm(rec._id, { supplierRefunded: 500, note: "checked with TBO" });
    const saved = (await refunds(rec.bookingDocId))[0];
    expect(saved).toMatchObject({ confirmedBy: "OPS", confirmedByUserId: String(STAFF), confirmedByName: "Test Opsdesk", opsNote: "checked with TBO" });
    expect(new Date(saved.confirmedAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
    const done = (await list("done")).body.refunds;
    expect(done[0]).toMatchObject({ confirmedByName: "Test Opsdesk", opsNote: "checked with TBO", refundDue: 500, status: "CREDITED" });
    expect((await list("pending")).body.refunds).toHaveLength(0);
  });

  it("pre-fills the expected TBO refund only where the stored fare rule gives a figure (cost basis, passenger share)", async () => {
    // No fare rule on the booking → no figure (the field stays empty).
    await pendingPassenger();
    expect((await list("pending")).body.refunds[0]).toMatchObject({ expectedSupplierRefund: null, expectedBasis: expect.stringMatching(/no figure/) });
    await col("sbtflightrefunds").deleteMany({}); await col("sbtbookings").deleteMany({});
    // ₹99 a passenger from 3 h before departure: two passengers → 2 × (99 + 18% GST) off our net, passenger 2 is half.
    const rules = [[{ JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "3", To: "", Unit: "HOURS", Details: "INR 99.00" }]];
    const id = await flightBooking({ raw: { MiniFareRules: rules } }, "OFFICIAL", 2);
    tbo.getBookingDetails.mockResolvedValue(details({ Passenger: pax(["OK", "Cancelled"]), PenaltyCharges: { ReissueCharge: "", CancellationCharge: "1200" } }));
    await syncAll();
    const [row] = (await list("pending")).body.refunds;
    expect(String(row.booking._id)).toBe(String(id));
    expect(row.expectedSupplierRefund).toBe(Math.round(((NET - 2 * 116.82) / 2) * 100) / 100);
    expect(row.expectedBasis).toMatch(/Fare rule at cancel time.*passenger share 50%/);
    expect(await credits()).toBe(0);
  });

  it("a bad amount is refused; a settled refund previews as not awaiting and cannot be confirmed again", async () => {
    const { rec } = await pendingPassenger();
    expect((await preview(rec._id, { supplierRefunded: -5 })).status).toBe(400);
    expect((await confirm(rec._id, { supplierRefunded: "" })).status).toBe(400);
    await confirm(rec._id, { supplierRefunded: 500 });
    expect((await preview(rec._id, { supplierRefunded: 500 })).body.awaiting).toBe(false);
    expect((await confirm(rec._id, { supplierRefunded: 500 })).status).toBe(409);
    expect(await credits()).toBe(1);
  });

  it("not Plumtrips staff (a customer company's admin) → 403 on list, preview and confirm", async () => {
    const { rec } = await pendingPassenger();
    const customerWs = String(oid());
    const asClientAdmin = (r: request.Test) =>
      r.set("x-test-user", JSON.stringify({ _id: String(oid()), email: "admin@client.test", roles: ["ADMIN"], workspaceId: customerWs }))
        .set("x-test-ws", customerWs).set("x-test-ws-customer", String(oid()));
    expect((await asClientAdmin(request(app).get("/api/sbt/flights/admin/flight-refunds"))).status).toBe(403);
    expect((await asClientAdmin(request(app).post(`/api/sbt/flights/admin/flight-refunds/${rec._id}/preview`)).send({ supplierRefunded: 1 })).status).toBe(403);
    expect((await asClientAdmin(request(app).post(`/api/sbt/flights/admin/flight-refunds/${rec._id}/confirm`)).send({ supplierRefunded: 1 })).status).toBe(403);
    expect(await credits()).toBe(0);
  });
});
