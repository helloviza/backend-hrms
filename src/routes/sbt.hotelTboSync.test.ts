// apps/backend/src/routes/sbt.hotelTboSync.test.ts
//
// SBT hotel bookings vs TBO (services/sbtHotelTboSync.ts) — never refunded
// twice, never before TBO's refund is confirmed:
//   • cancelled on TBO, then Cancel clicked in Plumbox → no change request, no
//     credit, "Already cancelled with the hotel", ops emailed; a room cancelled
//     there → the rest is not cancelled online; TBO error → cancel as usual;
//   • the sync finds a full / one-room cancellation → recorded, nothing credited;
//   • our own cancel: TBO pending, then processed → refund record; credited once
//     when TBO states the refund or ops confirm it (service fee kept);
//     card-paid → ops email;
//   • Plumbox cancel, then a sync → never a second record or credit;
//   • TBO errors → back-off, the run stops after errors in a row;
//   • domestic / international of searched rooms is kept in Mongo.
//
// Fixtures are shaped like real production replies (CloudWatch, Nov–Dec 2026,
// status fields only): GetBookingDetailResult Status 1 "Confirmed"
// BookingStatus 2 / Status 6 "Cancelled" BookingStatus 3, Rooms[].RoomStatus 0;
// HotelChangeRequestStatusResult ChangeRequestStatus 3 with
// CancellationChargeBreakUp null, TotalServiceCharge 0 and NO refunded amount.
// A one-room cancellation has not been seen in production: its room status
// ("Cancelled") is an assumption, and anything unfamiliar is logged.
//
// Real: hotels router, services, models, in-memory Mongo. Stubbed: auth /
// workspace (headers), TBO hotel HTTP (fetch) and service calls, mail.
// Fictional data only.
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
const hotelSvc = vi.hoisted(() => ({
  generateHotelVoucher: vi.fn(),
  getBookingDetail: vi.fn(),
  getHotelChangeRequestStatus: vi.fn(),
}));
vi.mock("../services/tbo.hotel.service.js", async (orig) => ({ ...(await orig<any>()), ...hotelSvc }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn(async (_m: any) => ({})) }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: mail.sendMail }));
vi.mock("../utils/companySettings.js", async (orig) => ({
  ...(await orig<any>()),
  getCompanySettings: async () => ({ opsEmail: "ops@test", supportEmail: "support@test", accountManagerEmail: "" }),
}));
const logs = vi.hoisted(() => ({ warn: [] as Array<[string, any]> }));
vi.mock("../utils/logger.js", async (orig) => {
  const real = await orig<any>();
  const wrap = (l: any) => new Proxy(l, {
    get(t, k) {
      if (k === "warn") return (msg: string, meta?: any) => { logs.warn.push([msg, meta]); };
      return (t as any)[k];
    },
  });
  return { ...real, default: real.default, sbtLogger: wrap(real.sbtLogger) };
});

/* TBO hotel over fetch: SendChangeRequest (our cancel) and the background poll. */
const fetchCalls: string[] = [];
let sendChangeRequestStatus = 1;
function hotelFetch(url: any) {
  const u = String(url);
  fetchCalls.push(u);
  if (/SendChangeRequest/i.test(u)) {
    return new Response(JSON.stringify({ HotelChangeRequestResult: {
      B2B2BStatus: false, CancellationChargeBreakUp: null, TotalServiceCharge: 0, ResponseStatus: 1,
      Error: { ErrorCode: 0, ErrorMessage: "" }, TraceId: "tr", ChangeRequestId: 55501, ChangeRequestStatus: sendChangeRequestStatus,
    } }), { status: 200 });
  }
  // The route's own 5×5 s background poll: TBO still pending (tests follow up themselves).
  return new Response(JSON.stringify({ HotelChangeRequestStatusResult: {
    ResponseStatus: 1, Error: { ErrorCode: 0, ErrorMessage: "" }, ChangeRequestId: 55501, ChangeRequestStatus: 1,
  } }), { status: 200 });
}

const { default: hotelsRouter } = await import("./sbt.hotels.js");
const { reserveOfficial } = await import("../services/sbtPaymentGate.js");
const sync = await import("../services/sbtHotelTboSync.js");
const age = await import("../services/sbtSessionAge.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = "69679a7628330a58d29f2254";
const STAFF = oid();
const as = (r: request.Test) =>
  r.set("x-test-user", JSON.stringify({ _id: String(STAFF), id: String(STAFF), sub: String(STAFF), email: "desk@plumtrips.com", roles: ["SUPERADMIN"] }))
    .set("x-test-ws", HOUSE);

const PAID = 11800;
const NET = 11000; // our cost → Plumtrips service fee 800 (kept)
const SERVICE_FEE = 800;
const istDay = (days: number) => new Date(Date.now() + days * 864e5 + 5.5 * 36e5).toISOString().slice(0, 10);

const credits = async () => col("sbtwalletledgers").find({ type: "CREDIT" }).toArray();
const refunds = async (bookingDocId: unknown) => col("sbthotelrefunds").find({ bookingDocId }).sort({ unitKey: 1 }).toArray();
const hotel = async (id: unknown) => (await col("sbthotelbookings").findOne({ _id: id as any })) as any;
const mails = (re: RegExp) => mail.sendMail.mock.calls.filter((c: any[]) => re.test(String(c[0]?.subject ?? "")));
const sentChangeRequest = () => fetchCalls.some((u) => /SendChangeRequest/i.test(u));

let tboSeq = 0;
/** A vouchered booking: wallet DEBIT through the real reserve + payment row + booking. */
async function hotelBooking(extra: Record<string, unknown> = {}, mode: "OFFICIAL" | "RAZORPAY" = "OFFICIAL") {
  const payId = oid();
  const bookingId = oid();
  if (mode === "OFFICIAL") {
    const r: any = await reserveOfficial(
      { user: { _id: String(STAFF), sub: String(STAFF), roles: ["SUPERADMIN"] }, workspaceObjectId: new mongoose.Types.ObjectId(HOUSE) } as any,
      PAID, { key: `debit:${payId}`, reason: "BOOKING", paymentId: String(payId), product: "HOTEL" },
    );
    expect(r.ok).toBe(true);
  }
  const tboId = String(7770000 + (++tboSeq));
  await col("sbtpayments").insertOne({
    _id: payId, product: "HOTEL", mode, status: "TICKETED", ...(mode === "RAZORPAY" ? { razorpayPaymentId: "pay_TEST123" } : {}),
    userId: String(STAFF), workspaceId: HOUSE, amount: PAID, amountPaise: PAID * 100, bookingDocIds: [String(bookingId)],
    tboBookingId: tboId, refunds: [], refundedPaise: 0, isTest: false,
  } as any);
  await col("sbthotelbookings").insertOne({
    _id: bookingId, userId: STAFF, workspaceId: new mongoose.Types.ObjectId(HOUSE),
    bookingId: tboId, confirmationNo: `CNF${tboSeq}`, bookingRefNo: `REF${tboSeq}`, hotelCode: "H1",
    hotelName: "Hotel Saffron Court", cityName: "Jaipur", checkIn: istDay(20), checkOut: istDay(22), rooms: 1,
    guests: [{ Title: "Ms", FirstName: "Test", LastName: "Guest", PaxType: 1, LeadPassenger: true }],
    totalFare: PAID, netAmount: NET, currency: "INR", status: "CONFIRMED", paymentStatus: "paid",
    paymentMode: mode === "OFFICIAL" ? "official" : "personal", isVouchered: true,
    isRefundable: true, refundableFromTbo: true,
    cancelPolicies: [
      { FromDate: "01-01-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 },
      { FromDate: "01-01-2030 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 },
    ],
    bookedAt: new Date(), isDemo: false, isTest: false,
    ...extra,
  } as any);
  return bookingId;
}

/* GetBookingDetailResult, shaped like real replies (status fields; fictional values). */
const room = (i: number, over: Record<string, unknown> = {}) => ({
  AdultCount: 1, ChildCount: 0, RequireAllPaxDetails: false, RoomId: 900 + i, RoomStatus: 0, RoomIndex: i,
  RoomTypeCode: "DLX", RatePlanCode: "RP", AvailabilityType: "NotAvailable", ...over,
});
const detail = (over: Record<string, unknown> = {}, rooms = [room(1)]) => ({
  TBOReferenceNo: "TBO-REF", VoucherStatus: true, ResponseStatus: 1, Error: { ErrorCode: 0, ErrorMessage: "" },
  TraceId: "tr", Status: 1, HotelBookingStatus: "Confirmed", BookingStatus: 2, ConfirmationNo: "CNF", BookingId: 7770001,
  IsPriceChanged: false, IsCancellationPolicyChanged: false, NoOfRooms: rooms.length, IsDomestic: true,
  PostBookingRequestDetails: [], Rooms: rooms, ...over,
});
const CANCELLED = { Status: 6, HotelBookingStatus: "Cancelled", BookingStatus: 3, VoucherStatus: false };
/* HotelChangeRequestStatusResult — real Processed replies state no refunded amount. */
const crStatus = (status: number, over: Record<string, unknown> = {}) => ({
  B2B2BStatus: false, CancellationChargeBreakUp: null, TotalServiceCharge: 0, ResponseStatus: 1,
  Error: { ErrorCode: 0, ErrorMessage: "" }, TraceId: "tr", ChangeRequestId: 55501, ChangeRequestStatus: status, ...over,
});

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-hotel-tbo-sync"));
  for (const m of ["SBTPayment", "SBTWalletLedger", "SBTHotelRefund", "SBTSupplierSearch"]) await mongoose.model(m).syncIndexes();
  // Stubbed for the whole file: the cancel route's background poll outlives a test.
  vi.stubGlobal("fetch", async (url: any) => hotelFetch(url));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtpayments", "sbthotelbookings", "sbtwalletledgers", "sbthotelrefunds", "travelbookings", "manualbookings", "sbtsuppliersearches"]) {
    await col(c).deleteMany({});
  }
  await col("users").insertOne({ _id: STAFF, email: "desk@plumtrips.com", name: "Desk Tester", sbtEnabled: true, workspaceId: new mongoose.Types.ObjectId(HOUSE), roles: ["SUPERADMIN"] } as any);
  await col("customerworkspaces").insertOne({
    _id: new mongoose.Types.ObjectId(HOUSE), status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 },
  } as any);
  for (const m of Object.values(hotelSvc)) (m as any).mockReset();
  mail.sendMail.mockReset();
  mail.sendMail.mockResolvedValue({});
  fetchCalls.length = 0;
  logs.warn.length = 0;
  sendChangeRequestStatus = 1;
});

/* ─────────────────────────── reading TBO ─────────────────────────── */

describe("reading TBO's GetBookingDetail", () => {
  it("real live and cancelled shapes; unfamiliar values are flagged, never names", () => {
    expect(sync.readHotelTboStatus(detail())).toMatchObject({ readable: true, state: "NONE", bookingStatus: 1 });
    expect(sync.readHotelTboStatus({ GetBookingDetailResult: detail(CANCELLED) })).toMatchObject({ readable: true, state: "FULL", bookingStatus: 6 });
    expect(sync.readHotelTboStatus(detail({ ResponseStatus: 2, Error: { ErrorCode: 2, ErrorMessage: "Booking not found" } })))
      .toMatchObject({ readable: false, error: "Booking not found" });
    expect(sync.unfamiliarHotelStatus(detail())).toBeNull();
    expect(sync.unfamiliarHotelStatus(detail(CANCELLED))).toBeNull();
    expect(sync.unfamiliarHotelStatus(detail({ VoucherStatus: false }))).toBeNull();
    const odd = sync.unfamiliarHotelStatus(detail({ Status: 3, HotelBookingStatus: "VerifyPrice" }, [room(1, { RoomStatus: 4 })]));
    expect(odd).toMatchObject({ Status: 3, HotelBookingStatus: "VerifyPrice", roomStatus: [4] });
    expect(JSON.stringify(odd)).not.toMatch(/Guest|Name|Email/);
    // A numeric room status we have not seen is logged, not read as cancelled.
    expect(sync.readHotelTboStatus(detail({}, [room(1, { RoomStatus: 4 })])).state).toBe("NONE");
  });

  it("schedule: 4 h inside 30 days, daily beyond, once after check-in; back-off 30 min → 1 day", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    expect(sync.nextHotelSync(100, now).nextCheckAt!.getTime() - now.getTime()).toBe(4 * 36e5);
    expect(sync.nextHotelSync(31 * 24, now).nextCheckAt!.getTime() - now.getTime()).toBe(24 * 36e5);
    expect(sync.nextHotelSync(1, now).nextCheckAt!.getTime() - now.getTime()).toBe(3 * 36e5); // check-in + 2 h
    expect(sync.nextHotelSync(-1, now)).toEqual({ done: true });
    expect(sync.backoffMs(1)).toBe(30 * 60_000);
    expect(sync.backoffMs(2)).toBe(60 * 60_000);
    expect(sync.backoffMs(20)).toBe(24 * 36e5);
  });
});

/* ─────────────────────── Cancel in Plumbox: the TBO check ─────────────────────── */

describe("Cancel in Plumbox after a cancellation at TBO", () => {
  it("already cancelled at TBO → no change request, no credit, marked CANCELLED (EXTERNAL), ops emailed with the invoice hint", async () => {
    const id = await hotelBooking();
    await col("manualbookings").insertOne({ _id: oid(), bookingRef: "MB-2701-0001", status: "INVOICED", notes: "", sbtLink: { bookingId: id } } as any);
    hotelSvc.getBookingDetail.mockResolvedValue(detail(CANCELLED));

    const r = await as(request(app).post(`/api/sbt/hotels/bookings/${id}/cancel`)).send({});
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, alreadyCancelled: true, message: "Already cancelled with the hotel" });
    expect(r.body.booking.cancellation).toMatchObject({ source: "EXTERNAL", refundStatus: "AWAITING_SUPPLIER" });
    expect(r.body.booking).not.toHaveProperty("tboSync");
    expect(sentChangeRequest()).toBe(false);
    expect(await credits()).toHaveLength(0);

    const b = await hotel(id);
    expect(b.status).toBe("CANCELLED");
    expect(b.cancellation).toMatchObject({ source: "EXTERNAL", refundStatus: "AWAITING_SUPPLIER" });
    expect(await refunds(id)).toMatchObject([{ unitKey: "ALL", kind: "BOOKING", source: "EXTERNAL", status: "AWAITING_SUPPLIER", detectedVia: "CANCEL_GUARD" }]);
    const m = mails(/Hotel cancelled OUTSIDE Plumbox/);
    expect(m).toHaveLength(1);
    expect(String(m[0][0].html ?? m[0][0].text)).toMatch(/MB-2701-0001 is INVOICED — a credit note may be needed/);

    // A second click: already CANCELLED — nothing new.
    const again = await as(request(app).post(`/api/sbt/hotels/bookings/${id}/cancel`)).send({});
    expect(again.status).toBe(409);
    expect(await refunds(id)).toHaveLength(1);
    expect(mails(/OUTSIDE Plumbox/)).toHaveLength(1);
  });

  it("a room cancelled at TBO → the rest is not cancelled online (409)", async () => {
    const id = await hotelBooking({ rooms: 2 });
    hotelSvc.getBookingDetail.mockResolvedValue(detail({}, [room(1), room(2, { RoomStatus: "Cancelled" })]));
    const r = await as(request(app).post(`/api/sbt/hotels/bookings/${id}/cancel`)).send({});
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("PARTLY_CANCELLED_WITH_HOTEL");
    expect(sentChangeRequest()).toBe(false);
    expect((await hotel(id)).status).toBe("CONFIRMED");
    expect(await refunds(id)).toMatchObject([{ unitKey: "r:2", kind: "ROOM", status: "AWAITING_SUPPLIER" }]);
  });

  it("TBO error on the check → the cancel goes ahead as usual (CANCEL_PENDING), nothing credited", async () => {
    const id = await hotelBooking();
    hotelSvc.getBookingDetail.mockRejectedValue(new Error("GetBookingDetail failed all lookup modes. Errors: timeout"));
    const r = await as(request(app).post(`/api/sbt/hotels/bookings/${id}/cancel`)).send({});
    expect(r.status).toBe(202);
    expect(sentChangeRequest()).toBe(true);
    expect((await hotel(id)).status).toBe("CANCEL_PENDING");
    expect(await credits()).toHaveLength(0);
    expect(logs.warn.some(([msg]) => /TBO status check failed — cancelling as usual/.test(msg))).toBe(true);
  });
});

describe("the Cancel preview and holds", () => {
  it("the preview shows the refund net of the Plumtrips service fee (kept)", async () => {
    const id = await hotelBooking();
    const r = await as(request(app).get(`/api/sbt/hotels/bookings/${id}/cancel-preview`));
    expect(r.body).toMatchObject({ status: "free", serviceFee: SERVICE_FEE, refundAmount: PAID - SERVICE_FEE, totalFare: PAID });
  });

  it("an unpaid hold is released without the TBO check (no refund record)", async () => {
    const id = await hotelBooking({ status: "HELD", isHeld: true, isVouchered: false });
    hotelSvc.getBookingDetail.mockResolvedValue(detail(CANCELLED));
    const doc = await hotel(id);
    expect(await sync.tboHotelCancelGuard(doc)).toMatchObject({ proceed: true, checked: false });
    expect(hotelSvc.getBookingDetail).not.toHaveBeenCalled();
    expect(await refunds(id)).toHaveLength(0);
  });
});

/* ─────────────────────────── the sync ─────────────────────────── */

describe("the TBO status sync", () => {
  it("finds a full cancellation → CANCELLED, one record, nothing credited, not looked at again", async () => {
    const id = await hotelBooking();
    const t = await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail(CANCELLED) });
    expect(t).toEqual({ FULL: 1 });
    const b = await hotel(id);
    expect(b).toMatchObject({ status: "CANCELLED", cancellation: { source: "EXTERNAL", refundStatus: "AWAITING_SUPPLIER" }, tboSync: { done: true, lastState: "FULL" } });
    expect(await refunds(id)).toMatchObject([{ unitKey: "ALL", detectedVia: "SYNC", status: "AWAITING_SUPPLIER" }]);
    expect(await credits()).toHaveLength(0);
    expect(mails(/Hotel cancelled OUTSIDE Plumbox/)).toHaveLength(1);
    expect(await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail(CANCELLED) })).toEqual({});
  });

  it("finds a one-room cancellation → that room recorded, booking stays CONFIRMED, Manual Booking noted; ops confirm pays that room's share once", async () => {
    const id = await hotelBooking({ rooms: 2 });
    const mbId = oid();
    await col("manualbookings").insertOne({ _id: mbId, bookingRef: "MB-2701-0002", status: "CONFIRMED", notes: "", sbtLink: { bookingId: id } } as any);
    const t = await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail({}, [room(1), room(2, { RoomStatus: "Cancelled" })]) });
    expect(t).toEqual({ PARTIAL: 1 });
    const b = await hotel(id);
    expect(b.status).toBe("CONFIRMED");
    expect(b.externalCancellation).toMatchObject({ state: "PARTIAL", units: [{ unitKey: "r:2", label: "Room 2", refundStatus: "AWAITING_SUPPLIER" }] });
    expect(b.tboSync.done).toBe(false);
    expect(String(((await col("manualbookings").findOne({ _id: mbId })) as any).notes)).toMatch(/Partly cancelled with the hotel outside Plumbox: Room 2/);
    expect(mails(/Hotel partly cancelled OUTSIDE Plumbox/)).toHaveLength(1);
    expect(await credits()).toHaveLength(0);

    // Seen again by the next sync → nothing new.
    await col("sbthotelbookings").updateOne({ _id: id }, { $set: { "tboSync.nextCheckAt": new Date(0) } });
    await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail({}, [room(1), room(2, { RoomStatus: "Cancelled" })]) });
    expect(await refunds(id)).toHaveLength(1);
    expect(mails(/partly cancelled OUTSIDE Plumbox/)).toHaveLength(1);

    // Ops: TBO refunded us ₹6,000 for room 2 → capped at half of paid − service fee.
    const [rec] = await refunds(id);
    const pv = await as(request(app).post(`/api/sbt/hotels/admin/hotel-refunds/${rec._id}/preview`)).send({ supplierRefunded: 6000 });
    expect(pv.body).toMatchObject({ serviceFee: SERVICE_FEE, unitCap: (PAID - SERVICE_FEE) / 2, refundDue: 5500, payoutMode: "WALLET" });
    const c = await as(request(app).post(`/api/sbt/hotels/admin/hotel-refunds/${rec._id}/confirm`)).send({ supplierRefunded: 6000, note: "TBO credit note CN-1" });
    expect(c.body).toMatchObject({ ok: true, status: "CREDITED", refundDue: 5500, credited: 5500 });
    expect(c.body.refund).toMatchObject({ type: "HOTEL", confirmedByName: "Desk Tester", opsNote: "TBO credit note CN-1" });
    const again = await as(request(app).post(`/api/sbt/hotels/admin/hotel-refunds/${rec._id}/confirm`)).send({ supplierRefunded: 6000 });
    expect(again.status).toBe(409);
    expect(await credits()).toHaveLength(1);
    expect((await hotel(id)).externalCancellation.units[0]).toMatchObject({ refundStatus: "CREDITED", refundDue: 5500 });
  });

  it("TBO errors → backs off (30 min), and a run stops after three in a row", async () => {
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(await hotelBooking());
    const now = new Date();
    const t = await sync.runHotelTboStatusSync({ now, gapMs: 0, details: async () => { throw new Error("socket hang up"); } });
    expect(t).toEqual({ ERROR: 3, STOPPED: 1 });
    const failed = (await col("sbthotelbookings").find({ "tboSync.errorCount": 1 }).toArray()) as any[];
    expect(failed).toHaveLength(3);
    expect(failed[0].tboSync.nextCheckAt.getTime() - now.getTime()).toBe(30 * 60_000);
    expect(failed[0].tboSync.lastState).toBe("UNREADABLE");
    expect(await refunds(ids[0])).toHaveLength(0);
    expect(await credits()).toHaveLength(0);
  });

  it("an unfamiliar status is logged (status fields only) and nothing is changed", async () => {
    const id = await hotelBooking();
    await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail({ Status: 3, HotelBookingStatus: "VerifyPrice" }) });
    const hit = logs.warn.find(([msg]) => msg === "[TboHotelSync] unfamiliar TBO status");
    expect(hit?.[1]).toMatchObject({ Status: 3, HotelBookingStatus: "VerifyPrice" });
    expect((await hotel(id)).status).toBe("CONFIRMED");
    expect(await refunds(id)).toHaveLength(0);
  });
});

/* ─────────────────── our own cancel: pending, then confirmed ─────────────────── */

async function cancelInPlumbox(id: unknown) {
  const r = await as(request(app).post(`/api/sbt/hotels/bookings/${id}/cancel`)).send({});
  expect(r.status).toBe(202);
  // As if the route's 25 s poll had given up a while ago.
  await col("sbthotelbookings").updateOne({ _id: id as any }, { $set: { updatedAt: new Date(Date.now() - 5 * 60_000) } });
}

describe("our own cancel follows TBO to a refund", () => {
  it("pending → processed without a stated refund → CANCELLED, record awaiting ops; ops confirm credits once (service fee kept)", async () => {
    const id = await hotelBooking();
    hotelSvc.getBookingDetail.mockResolvedValue(detail());
    await cancelInPlumbox(id);

    expect(await sync.followHotelCancellations({ statusFn: async () => crStatus(1) })).toEqual({ PENDING: 1 });
    expect((await hotel(id)).status).toBe("CANCEL_PENDING");
    expect(await refunds(id)).toHaveLength(0);

    await col("sbthotelbookings").updateOne({ _id: id }, { $set: { updatedAt: new Date(Date.now() - 5 * 60_000) } });
    expect(await sync.followHotelCancellations({ statusFn: async () => crStatus(3) })).toMatchObject({ CANCELLED: 1 });
    const b = await hotel(id);
    expect(b).toMatchObject({ status: "CANCELLED", cancellation: { source: "PLUMBOX", refundStatus: "AWAITING_SUPPLIER", changeRequestId: "55501" } });
    const [rec] = await refunds(id);
    expect(rec).toMatchObject({ unitKey: "ALL", source: "PLUMBOX", status: "AWAITING_SUPPLIER", changeRequestId: "55501" });
    expect(await credits()).toHaveLength(0);
    expect(mails(/Hotel cancelled in Plumbox — confirm TBO's refund/)).toHaveLength(1);

    // Still nothing stated by TBO on the next follow-up → left for ops.
    expect(await sync.followHotelCancellations({ statusFn: async () => crStatus(3) })).toEqual({ AWAITING_OPS: 1 });

    // TBO refunded us the full net (free tier): the customer gets paid − service fee.
    const c = await as(request(app).post(`/api/sbt/hotels/admin/hotel-refunds/${rec._id}/confirm`)).send({ supplierRefunded: 12000 });
    expect(c.body).toMatchObject({ ok: true, status: "CREDITED", refundDue: PAID - SERVICE_FEE, credited: PAID - SERVICE_FEE });
    const cr = await credits();
    expect(cr).toHaveLength(1);
    expect(cr[0]).toMatchObject({ amount: PAID - SERVICE_FEE, product: "HOTEL" });
    expect((await hotel(id)).cancellation).toMatchObject({ refundStatus: "SETTLED", refundDue: PAID - SERVICE_FEE, serviceFee: SERVICE_FEE });
    const list = await as(request(app).get("/api/sbt/hotels/bookings"));
    const seen = list.body.bookings.find((x: any) => String(x._id) === String(id));
    expect(seen.cancellation).toMatchObject({ source: "PLUMBOX", refundStatus: "SETTLED", refundDue: PAID - SERVICE_FEE });
    expect(seen.cancellation).not.toHaveProperty("supplierRefunded");
  });

  it("processed WITH a stated refund → credited at once from TBO's figure", async () => {
    const id = await hotelBooking();
    hotelSvc.getBookingDetail.mockResolvedValue(detail());
    await cancelInPlumbox(id);
    await sync.followHotelCancellations({ statusFn: async () => crStatus(3, { RefundedAmount: 5000, CancellationCharge: 6000 }) });
    expect(await refunds(id)).toMatchObject([{ status: "CREDITED", supplierRefunded: 5000, refundDue: 5000, confirmedBy: "TBO_STATUS", supplierCharge: 6000 }]);
    expect((await credits()).map((c) => c.amount)).toEqual([5000]);
    expect((await hotel(id)).cancellation.refundStatus).toBe("SETTLED");
  });

  it("rejected by TBO → back to CONFIRMED, ops told, nothing credited", async () => {
    const id = await hotelBooking();
    hotelSvc.getBookingDetail.mockResolvedValue(detail());
    await cancelInPlumbox(id);
    expect(await sync.followHotelCancellations({ statusFn: async () => crStatus(4) })).toEqual({ REJECTED: 1 });
    expect((await hotel(id)).status).toBe("CONFIRMED");
    expect(mails(/REJECTED by TBO/)).toHaveLength(1);
    expect(await credits()).toHaveLength(0);
  });

  it("card-paid → ops email with the amount to pay by hand, no wallet credit", async () => {
    const id = await hotelBooking({}, "RAZORPAY");
    hotelSvc.getBookingDetail.mockResolvedValue(detail());
    await cancelInPlumbox(id);
    await sync.followHotelCancellations({ statusFn: async () => crStatus(3) });
    const [rec] = await refunds(id);
    const c = await as(request(app).post(`/api/sbt/hotels/admin/hotel-refunds/${rec._id}/confirm`)).send({ supplierRefunded: 12000 });
    expect(c.body).toMatchObject({ status: "MANUAL_DUE", refundDue: PAID - SERVICE_FEE, credited: 0 });
    expect(mails(/refund ₹11000 to pay by hand/)).toHaveLength(1);
    expect(await credits()).toHaveLength(0);
  });

  it("Plumbox cancel, then the sync and the Cancel check → never a second record or credit", async () => {
    const id = await hotelBooking();
    hotelSvc.getBookingDetail.mockResolvedValue(detail());
    await cancelInPlumbox(id);
    // TBO already shows it cancelled while ours is pending: neither path records it as outside.
    const doc = await hotel(id);
    expect(await sync.applyHotelTboRead(doc, sync.readHotelTboStatus(detail(CANCELLED)), "SYNC")).toMatchObject({ applied: false, skipped: "PLUMBOX_CANCELLATION" });
    await sync.followHotelCancellations({ statusFn: async () => crStatus(3) });
    const [rec] = await refunds(id);
    await as(request(app).post(`/api/sbt/hotels/admin/hotel-refunds/${rec._id}/confirm`)).send({ supplierRefunded: 12000 });

    // A sync after: the booking is not picked; called directly it is skipped.
    await col("sbthotelbookings").updateOne({ _id: id }, { $unset: { tboSync: 1 } });
    expect(await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail(CANCELLED) })).toEqual({});
    expect(await sync.syncHotelBooking(await hotel(id), { details: async () => detail(CANCELLED) })).toBe("SKIPPED");
    // The background poll's late "processed" changes nothing either.
    expect((await sync.recordPlumboxHotelCancel(id, crStatus(3, { RefundedAmount: 12000 }))).recorded).toBe(false);
    expect(await refunds(id)).toHaveLength(1);
    expect(await credits()).toHaveLength(1);
    expect(mails(/OUTSIDE Plumbox/)).toHaveLength(0);
  });
});

/* ──────────────── Ops screen list ──────────────── */

describe("Admin → Booking Refunds (hotel rows)", () => {
  it("lists pending and done hotel refund records with the booking", async () => {
    const id = await hotelBooking();
    await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail(CANCELLED) });
    const pending = await as(request(app).get("/api/sbt/hotels/admin/hotel-refunds?view=pending"));
    expect(pending.body.refunds).toMatchObject([{ type: "HOTEL", unitKey: "ALL", status: "AWAITING_SUPPLIER", booking: { _id: String(id), route: "Hotel Saffron Court, Jaipur", paidBy: "WALLET" } }]);
    const done = await as(request(app).get("/api/sbt/hotels/admin/hotel-refunds?view=done"));
    expect(done.body.refunds).toEqual([]);
  });
});

/* ──────────────── expected refund pre-fill + follow-up stop + daily digest ──────────────── */

describe("Booking Refunds: the expected TBO refund is pre-filled", () => {
  it("a pending hotel row carries TBO's tier figure at the cancel time, on our net; a settled row does not", async () => {
    const id = await hotelBooking();
    await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail(CANCELLED) });
    const pending = await as(request(app).get("/api/sbt/hotels/admin/hotel-refunds?view=pending"));
    // Free tier → TBO should refund our whole net (11,000), not what the customer paid (11,800).
    expect(pending.body.refunds[0]).toMatchObject({ expectedSupplierRefund: NET, expectedBasis: expect.stringMatching(/TBO tier at cancel time/) });
    // Only a pre-fill: nothing is credited until ops confirm.
    expect(await credits()).toHaveLength(0);
    await as(request(app).post(`/api/sbt/hotels/admin/hotel-refunds/${pending.body.refunds[0]._id}/confirm`)).send({ supplierRefunded: NET });
    const done = await as(request(app).get("/api/sbt/hotels/admin/hotel-refunds?view=done"));
    expect(done.body.refunds[0]).toMatchObject({ status: "CREDITED", expectedSupplierRefund: null });
    expect(String(id)).toBe(done.body.refunds[0].booking._id);
  });
});

describe("our cancel unknown at TBO (ErrorCode 2 \"Invalid Request Id\")", () => {
  it("is asked three times, then no more; the booking stays CANCEL_PENDING, nothing recorded or credited", async () => {
    const id = await hotelBooking();
    hotelSvc.getBookingDetail.mockResolvedValue(detail());
    await cancelInPlumbox(id);
    // Real reply (CloudWatch 2026-12-14, status fields).
    const invalid = async () => crStatus(0, { ResponseStatus: 2, Error: { ErrorCode: 2, ErrorMessage: "Invalid Request Id" } });
    const age = () => col("sbthotelbookings").updateOne({ _id: id }, { $set: { updatedAt: new Date(Date.now() - 31 * 60_000) } });
    let asked = 0;
    const statusFn = async () => { asked++; return invalid(); };
    await age(); expect(await sync.followHotelCancellations({ statusFn })).toEqual({ TBO_ERROR: 1 });
    await age(); expect(await sync.followHotelCancellations({ statusFn })).toEqual({ TBO_ERROR: 1 });
    await age(); expect(await sync.followHotelCancellations({ statusFn })).toEqual({ STOPPED: 1 });
    await age(); expect(await sync.followHotelCancellations({ statusFn })).toEqual({});
    expect(asked).toBe(3);
    const b = await hotel(id);
    expect(b.status).toBe("CANCEL_PENDING");
    expect(b.cancelFollow).toMatchObject({ errors: 3, lastError: "2 Invalid Request Id", stoppedAt: expect.any(Date) });
    expect(logs.warn.some(([m]) => /follow-up stopped/.test(m))).toBe(true);
    expect(await refunds(id)).toHaveLength(0);
    expect(await credits()).toHaveLength(0);
  });

  it("a TBO error, then processed → recorded as usual", async () => {
    const id = await hotelBooking();
    hotelSvc.getBookingDetail.mockResolvedValue(detail());
    await cancelInPlumbox(id);
    const age = () => col("sbthotelbookings").updateOne({ _id: id }, { $set: { updatedAt: new Date(Date.now() - 31 * 60_000) } });
    await age();
    expect(await sync.followHotelCancellations({ statusFn: async () => crStatus(0, { ResponseStatus: 2, Error: { ErrorCode: 2, ErrorMessage: "Invalid Request Id" } }) })).toEqual({ TBO_ERROR: 1 });
    await age();
    expect(await sync.followHotelCancellations({ statusFn: async () => crStatus(3) })).toMatchObject({ CANCELLED: 1 });
    expect(await refunds(id)).toHaveLength(1);
  });
});

describe("daily Ops email: refunds pending over 24 h (10:00 IST)", () => {
  const digest = () => import("../jobs/sbt-refund-digest.js");
  beforeEach(async () => {
    for (const c of ["sbtrefunddigestruns", "sbtflightrefunds", "sbtbookings"]) await col(c).deleteMany({});
  });

  it("lists only those over 24 h — booking, type, customer, wallet/card, expected amount, age — once a day", async () => {
    const { runSbtRefundDigest } = await digest();
    const old = await hotelBooking();
    const fresh = await hotelBooking();
    await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail(CANCELLED) });
    await col("sbthotelrefunds").updateOne({ bookingDocId: old }, { $set: { detectedAt: new Date(Date.now() - 30 * 36e5) } });
    expect(await refunds(fresh)).toHaveLength(1); // found just now → not listed
    // A card-paid flight, pending 3 days, with no fare-rule figure.
    const fb = oid();
    await col("sbtbookings").insertOne({ _id: fb, userId: STAFF, workspaceId: new mongoose.Types.ObjectId(HOUSE), pnr: "TSTPNR", bookingId: "91000077",
      origin: { code: "BLR" }, destination: { code: "DEL" }, totalFare: 5000, netAmount: 4900, paymentMode: "personal", passengers: [], isTest: false } as any);
    await col("sbtflightrefunds").insertOne({ bookingDocId: fb, unitKey: "ALL", kind: "BOOKING", status: "NEEDS_OPS", detectedAt: new Date(Date.now() - 75 * 36e5) } as any);
    // A test booking is never listed.
    const tb = oid();
    await col("sbtbookings").insertOne({ _id: tb, pnr: "TESTX", isTest: true } as any);
    await col("sbtflightrefunds").insertOne({ bookingDocId: tb, unitKey: "ALL", kind: "BOOKING", status: "AWAITING_SUPPLIER", detectedAt: new Date(Date.now() - 50 * 36e5) } as any);
    mail.sendMail.mockClear();

    expect(await runSbtRefundDigest()).toEqual({ sent: true, rows: 2 });
    const sent = mails(/refunds? pending over 24 h/);
    expect(sent).toHaveLength(1);
    expect(sent[0][0].subject).toBe("[SBT] 2 refunds pending over 24 h");
    const html = String(sent[0][0].html);
    expect(html).toMatch(/PNR TSTPNR · BLR-DEL/);
    expect(html).toMatch(/Hotel Saffron Court · conf\. CNF/);
    expect(html).toMatch(/Desk Tester/);
    expect(html).toMatch(/>Wallet</);
    expect(html).toMatch(/>Card</);
    expect(html).toMatch(/₹11,000/); // the hotel's expected refund
    expect(html).toMatch(/>3 d 3 h</);
    expect(html).toMatch(/>30 h</);
    expect(html).toMatch(/Needs Ops/);
    expect(html).not.toMatch(/TESTX/);
    // Oldest first.
    expect(html.indexOf("TSTPNR")).toBeLessThan(html.indexOf("Saffron"));

    // Once a day, however many instances run the cron.
    expect(await runSbtRefundDigest()).toMatchObject({ sent: false, skipped: "already run today" });
    expect(mails(/pending over 24 h/)).toHaveLength(1);
  });

  it("nothing pending over 24 h → no email", async () => {
    const { runSbtRefundDigest } = await digest();
    await hotelBooking();
    await sync.runHotelTboStatusSync({ gapMs: 0, details: async () => detail(CANCELLED) });
    mail.sendMail.mockClear();
    expect(await runSbtRefundDigest()).toEqual({ sent: false, rows: 0 });
    expect(mail.sendMail).not.toHaveBeenCalled();
  });
});

/* ──────────────── domestic / international in Mongo ──────────────── */

describe("domestic / international of searched rooms", () => {
  it("is stored with the search (Mongo, not memory) and read back by key", async () => {
    await age.recordHotelSearch(new Date(), [
      { hotelCode: "H1", international: false }, { bookingCode: "BC-DOM", international: false },
      { hotelCode: "H9", international: true }, { bookingCode: "BC-INTL", international: true },
      { bookingCode: "BC-UNKNOWN", international: null },
    ]);
    expect(await age.internationalOf("HOTEL", "BC-DOM")).toBe(false);
    expect(await age.internationalOf("HOTEL", "BC-INTL")).toBe(true);
    expect(await age.internationalOf("HOTEL", "BC-UNKNOWN")).toBeNull();
    expect(await age.internationalOf("HOTEL_CODE", "H9")).toBe(true);
    expect(await age.internationalOf("HOTEL_CODE", "H404")).toBeNull();
    // Every searched code keeps its session time, classified or not.
    for (const k of ["BC-DOM", "BC-INTL", "BC-UNKNOWN"]) expect(await age.hotelBookingCodeOpen(k)).toBe(true);
    // The newest search wins.
    await age.recordHotelSearch(new Date(Date.now() + 1000), [{ bookingCode: "BC-DOM", international: true }]);
    expect(await age.internationalOf("HOTEL", "BC-DOM")).toBe(true);
  });
});
