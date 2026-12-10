// apps/backend/src/utils/testSimulator.ts
//
// TEST-mode booking simulator for HOUSE staff (services/houseSbt.ts). The
// "test" variant of the Demo Platform simulator (utils/demoSimulator.ts):
//
//   - the supplier's book / ticket / cancel / reissue / release / voucher
//     calls are simulated: never TBO;
//   - references start TEST- ;
//   - NO wallet, card or ledger movement at all (the demo variant moves the
//     demo wallet; a test booking charges nothing);
//   - search, fare quote and hotel PreBook stay REAL (read-only), so staff
//     test against live fares;
//   - book / ticket write nothing themselves: the normal bookings/save path
//     stores the booking, marked isTest from the server's payment row.
//
// Which calls are simulated — decided on the server only:
//   book / ticket / ticket-lcc: the checkout's payment row is a test one
//     (req.sbtPayment, set in-process by services/sbtFulfil.ts — never the body).
//   release / cancel / manual reissue / reissue / voucher: the TARGET booking
//     was made in test mode (testSimulated). A real booking is always
//     cancelled / reissued for real, whoever presses the button.
// Hotel book is simulated inside its route, at the TBO call (routes/sbt.hotels.ts),
// so every check before it still runs.

import type { Response } from "express";
import { randomBytes } from "crypto";
import mongoose from "mongoose";
import SBTBooking from "../models/SBTBooking.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import { sbtLogger } from "./logger.js";
import { TEST_PNR_PREFIX } from "../services/houseSbt.js";
import type { DemoBookingKind } from "./demoSimulator.js";

type AnyObj = Record<string, any>;

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function rand6(): string {
  const bytes = randomBytes(6);
  let out = "";
  for (let i = 0; i < 6; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** TEST-FLT-XXXXXX / TEST-HTL-XXXXXX, unique in its collection. */
export async function testReference(kind: "FLT" | "HTL"): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const ref = `${TEST_PNR_PREFIX}${kind}-${rand6()}`;
    const clash = kind === "FLT"
      ? await SBTBooking.exists({ pnr: ref })
      : await SBTHotelBooking.exists({ confirmationNo: ref });
    if (!clash) return ref;
  }
  throw new Error("Could not generate a unique test reference");
}

/** A numeric supplier-style id in a range real TBO ids don't reach. */
const testBookingId = () => 9_000_000_000 + Math.floor(Math.random() * 899_999_999);
const testTicketId = () => 900_000_000 + Math.floor(Math.random() * 99_999_999);

const userIdOf = (req: AnyObj) => String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? "");
const oid = (v: string) => (mongoose.Types.ObjectId.isValid(v) ? new mongoose.Types.ObjectId(v) : v);
const isTestRow = (req: AnyObj) => req.sbtPayment?.isTest === true;

/** Sum the per-passenger TBO Fare into an itinerary Fare (best effort). */
function fareOfPassengers(passengers: AnyObj[]): AnyObj {
  let base = 0, tax = 0, published = 0, offered = 0;
  for (const p of passengers) {
    const f = p?.Fare || {};
    base += Number(f.BaseFare) || 0;
    tax += Number(f.Tax) || 0;
    published += Number(f.PublishedFare) || (Number(f.BaseFare) || 0) + (Number(f.Tax) || 0);
    offered += Number(f.OfferedFare) || Number(f.PublishedFare) || 0;
  }
  return { Currency: "INR", BaseFare: base, Tax: tax, PublishedFare: published, OfferedFare: offered };
}

function passengersWithTickets(passengers: AnyObj[]): AnyObj[] {
  return passengers.map((p) => ({ ...p, Ticket: { TicketId: testTicketId(), TicketNumber: `TEST${rand6()}`, Status: "OK" } }));
}

/* ───────────────────────── decide ───────────────────────── */

async function ownTestFlight(req: AnyObj, id: unknown) {
  if (!mongoose.Types.ObjectId.isValid(String(id ?? ""))) return null;
  return SBTBooking.findOne({ _id: String(id), userId: oid(userIdOf(req)) as any, testSimulated: true });
}
async function ownTestHotel(req: AnyObj, q: AnyObj) {
  return SBTHotelBooking.findOne({ ...q, userId: oid(userIdOf(req)) as any, testSimulated: true });
}

/* ───────────────────────── flights ───────────────────────── */

function flightBook(req: AnyObj, res: Response) {
  const pnr = `${TEST_PNR_PREFIX}FLT-${rand6()}`;
  const bookingId = testBookingId();
  const passengers: AnyObj[] = Array.isArray(req.body?.Passengers) ? req.body.Passengers : [];
  sbtLogger.info("[TEST] flight-book simulated — TBO Book NOT called", { pnr, bookingId, paymentRowId: String(req.sbtPayment?._id) });
  res.json({
    Response: {
      ResponseStatus: 1, Error: { ErrorCode: 0, ErrorMessage: "" }, TraceId: req.body?.TraceId || "",
      Response: { PNR: pnr, BookingId: bookingId, IsPriceChanged: false, SSRDenied: false,
        FlightItinerary: { PNR: pnr, BookingId: bookingId, IsLCC: false, Passenger: passengers, Fare: fareOfPassengers(passengers) } },
    },
    PNR: pnr, BookingId: bookingId, isPriceChanged: false, isTest: true,
  });
}

function flightTicket(req: AnyObj, res: Response) {
  const pnr = String(req.body?.PNR || "");
  const bookingId = Number(req.body?.BookingId) || testBookingId();
  const passengers = passengersWithTickets(Array.isArray(req.body?.Passengers) ? req.body.Passengers : [{}]);
  sbtLogger.info("[TEST] flight-ticket simulated — TBO Ticket NOT called", { pnr, bookingId, paymentRowId: String(req.sbtPayment?._id) });
  res.json({
    Response: {
      ResponseStatus: 1, Error: { ErrorCode: 0, ErrorMessage: "" }, TraceId: req.body?.TraceId || "",
      Response: { PNR: pnr, BookingId: bookingId, TicketStatus: 1,
        FlightItinerary: { PNR: pnr, BookingId: bookingId, Passenger: passengers } },
    },
    isTest: true,
  });
}

async function flightTicketLcc(req: AnyObj, res: Response) {
  const pnr = await testReference("FLT");
  const bookingId = testBookingId();
  const passengers = passengersWithTickets(Array.isArray(req.body?.Passengers) ? req.body.Passengers : []);
  const isReturn = req.body?.isReturn === true && req.body?.isSpecialReturn !== true && !!req.body?.returnResultIndex;
  const ret = isReturn ? { returnPnr: await testReference("FLT"), returnBookingId: testBookingId() } : {};
  sbtLogger.info("[TEST] flight-ticket-lcc simulated — TBO TicketLCC NOT called", {
    pnr, bookingId, ...ret, paymentRowId: String(req.sbtPayment?._id),
  });
  res.json({
    Response: {
      ResponseStatus: 1, Error: { ErrorCode: 0, ErrorMessage: "" }, TraceId: req.body?.TraceId || "",
      Response: { PNR: pnr, BookingId: bookingId, IsPriceChanged: false, TicketStatus: 1,
        FlightItinerary: { PNR: pnr, BookingId: bookingId, IsLCC: true, Passenger: passengers, Fare: fareOfPassengers(passengers) } },
    },
    ...(isReturn ? { isReturn: true, ...ret } : {}),
    isTest: true,
  });
}

async function flightRelease(req: AnyObj, res: Response) {
  const pnr = String(req.body?.PNR || "");
  const bookingId = String(req.body?.BookingId || "");
  const doc = await SBTBooking.findOne({
    $or: [{ pnr }, { bookingId }], userId: oid(userIdOf(req)) as any, testSimulated: true,
  });
  if (doc && doc.ticketingStatus !== "TICKETED") {
    doc.status = "CANCELLED";
    doc.cancelledAt = new Date();
    await doc.save();
  }
  sbtLogger.info("[TEST] flight-release simulated — TBO ReleasePNR NOT called", { pnr, bookingId });
  res.json({ Response: { ResponseStatus: 1, Error: { ErrorCode: 0, ErrorMessage: "" }, PNRReleased: true }, isTest: true });
}

async function flightCancel(req: AnyObj, res: Response) {
  const doc = await ownTestFlight(req, req.params?.id);
  if (!doc) { res.status(404).json({ error: "Booking not found" }); return; }
  if (doc.status === "CANCELLED") { res.status(400).json({ error: "Already cancelled" }); return; }
  doc.status = "CANCELLED";
  doc.cancelledAt = new Date();
  (doc as AnyObj).cancellationCharge = 0;
  (doc as AnyObj).refundedAmount = 0;
  await doc.save();
  sbtLogger.info("[TEST] flight-cancel simulated — TBO SendChangeRequest NOT called, nothing refunded", { bookingId: String(doc._id), pnr: doc.pnr });
  res.json({ ok: true, status: "CANCELLED", cancellationCharge: 0, refundedAmount: 0, refundAmount: 0, pnr: doc.pnr, isTest: true,
    message: "Test booking cancelled. Nothing was charged, so nothing is refunded." });
}

async function flightManualReissue(req: AnyObj, res: Response) {
  const doc = await ownTestFlight(req, req.params?.id);
  if (!doc) { res.status(404).json({ error: "Booking not found" }); return; }
  const { newDate, remarks } = req.body || {};
  (doc as AnyObj).changeRequests = [
    ...((doc as AnyObj).changeRequests || []),
    { requestType: "reissue", requestedNewDate: newDate, remarks: String(remarks || "").slice(0, 500),
      status: "submitted", raisedAt: new Date(), raisedBy: oid(userIdOf(req)) },
  ];
  await doc.save();
  sbtLogger.info("[TEST] manual-reissue recorded — no TBO cancel, no email", { bookingId: String(doc._id), newDate });
  res.json({ ok: true, status: "submitted", changeRequestId: `TEST-CR-${rand6()}`, isTest: true,
    message: "Test booking: reschedule request recorded. Nobody is emailed." });
}

async function flightReissue(req: AnyObj, res: Response) {
  const doc = await ownTestFlight(req, req.params?.id);
  if (!doc) { res.status(404).json({ error: "Booking not found" }); return; }
  if (doc.status !== "CONFIRMED") { res.status(400).json({ error: "Only confirmed bookings can be reissued" }); return; }
  if (!req.body?.ResultIndex || !req.body?.TraceId) { res.status(400).json({ error: "ResultIndex and TraceId are required" }); return; }
  const info = (req.body?.newFlightInfo && typeof req.body.newFlightInfo === "object") ? req.body.newFlightInfo : {};
  const newPnr = await testReference("FLT");
  const newBookingId = String(testBookingId());
  const originalPNR = doc.pnr;
  doc.status = "REISSUED" as any;
  (doc as AnyObj).isReissued = true;
  await doc.save();
  const o = doc.toObject() as AnyObj;
  const newBooking = await SBTBooking.create({
    userId: o.userId, workspaceId: o.workspaceId, customerId: o.customerId, traceId: String(req.body.TraceId),
    pnr: newPnr, bookingId: newBookingId, ticketId: newBookingId, isReturn: false, status: "CONFIRMED",
    origin: o.origin, destination: o.destination,
    departureTime: info.departure || o.departureTime, arrivalTime: o.arrivalTime,
    airlineCode: info.airline || o.airlineCode, airlineName: o.airlineName,
    flightNumber: info.flightNo ? `${info.airline || o.airlineCode}-${info.flightNo}` : o.flightNumber,
    cabin: o.cabin, passengers: o.passengers, contactEmail: o.contactEmail, contactPhone: o.contactPhone,
    baseFare: o.baseFare, taxes: o.taxes, extras: 0, totalFare: o.totalFare, currency: o.currency,
    isLCC: true, ticketingStatus: "TICKETED", paymentMode: o.paymentMode || "official",
    reissuedFromBookingId: doc._id, isReissued: false, originalPNR, bookedAt: new Date(),
    isTest: true, testSimulated: true,
  });
  sbtLogger.info("[TEST] flight-reissue simulated — TBO TicketReissue NOT called, no fare difference charged", {
    originalBookingId: String(doc._id), originalPNR, newPnr,
  });
  res.json({ ok: true, newBooking: { _id: newBooking._id, pnr: newPnr, status: "CONFIRMED", isTest: true },
    originalBookingId: doc._id, newPnr, isTest: true });
}

/* ───────────────────────── hotels ───────────────────────── */

async function markHotelVouchered(doc: AnyObj) {
  doc.isVouchered = true;
  doc.voucherStatus = "GENERATED";
  doc.voucherGeneratedAt = new Date();
  if (doc.isHeld || doc.status === "HELD") {
    doc.isHeld = false;
    doc.status = "CONFIRMED";
    doc.paymentStatus = "paid";
  }
  await doc.save();
}

async function hotelVoucher(req: AnyObj, res: Response, doc: AnyObj) {
  const wasVouchered = doc.isVouchered === true;
  if (!wasVouchered) await markHotelVouchered(doc);
  sbtLogger.info("[TEST] hotel voucher simulated — TBO GenerateVoucher NOT called", { mongoId: String(doc._id), confirmationNo: doc.confirmationNo });
  res.json({
    ok: true, voucherStatus: "GENERATED",
    voucherData: { Test: true, ConfirmationNo: doc.confirmationNo, BookingRefNo: doc.bookingRefNo },
    ...(wasVouchered ? { deduplicated: true } : {}),
    isTest: true,
  });
}

async function hotelCancel(req: AnyObj, res: Response, doc: AnyObj) {
  if (doc.status === "CANCELLED" || doc.status === "CANCEL_PENDING") {
    res.status(409).json({ ok: false, error: "Booking is already cancelled.", message: "Booking is already cancelled." });
    return;
  }
  doc.status = "CANCELLED";
  doc.cancelledAt = new Date();
  doc.cancellationCharge = 0;
  doc.refundedAmount = 0;
  doc.changeRequestId = `TEST-CR-${rand6()}`;
  await doc.save();
  sbtLogger.info("[TEST] hotel-cancel simulated — TBO SendChangeRequest NOT called, nothing refunded", { mongoId: String(doc._id) });
  res.json({ ok: true, status: "CANCELLED", cancellationCharge: 0, refundedAmount: 0, changeRequestId: doc.changeRequestId, isTest: true,
    message: "Test booking cancelled. Nothing was charged, so nothing is refunded." });
}

/* ───────────────────────── dispatcher ───────────────────────── */

/**
 * Handle `kind` as a TEST booking when the server-side context says so.
 * Returns false — the real handler runs — for everything else.
 */
export async function maybeRouteToTestSimulator(req: AnyObj, res: Response, kind: DemoBookingKind): Promise<boolean> {
  try {
    switch (kind) {
      case "flight-book":
        if (!isTestRow(req)) return false;
        flightBook(req, res); return true;
      case "flight-ticket":
        if (!isTestRow(req)) return false;
        flightTicket(req, res); return true;
      case "flight-ticket-lcc":
        if (!isTestRow(req)) return false;
        await flightTicketLcc(req, res); return true;
      case "flight-release": {
        const pnr = String(req.body?.PNR || "");
        const bookingId = String(req.body?.BookingId || "");
        const own = await SBTBooking.exists({ $or: [{ pnr }, { bookingId }], userId: oid(userIdOf(req)) as any, testSimulated: true });
        if (!own && !isTestRow(req)) return false;
        await flightRelease(req, res); return true;
      }
      case "flight-cancel":
        if (!(await ownTestFlight(req, req.params?.id))) return false;
        await flightCancel(req, res); return true;
      case "flight-manual-reissue":
        if (!(await ownTestFlight(req, req.params?.id))) return false;
        await flightManualReissue(req, res); return true;
      case "flight-reissue":
        if (!(await ownTestFlight(req, req.params?.id))) return false;
        await flightReissue(req, res); return true;
      case "hotel-voucher": {
        const doc = await ownTestHotel(req, { bookingId: String(req.params?.bookingId || "") });
        if (!doc) return false;
        await hotelVoucher(req, res, doc); return true;
      }
      case "hotel-generate-voucher": {
        if (!mongoose.Types.ObjectId.isValid(String(req.params?.id ?? ""))) return false;
        const doc = await ownTestHotel(req, { _id: String(req.params.id) });
        if (!doc) return false;
        await hotelVoucher(req, res, doc); return true;
      }
      case "hotel-cancel": {
        if (!mongoose.Types.ObjectId.isValid(String(req.params?.id ?? ""))) return false;
        const doc = await ownTestHotel(req, { _id: String(req.params.id) });
        if (!doc) return false;
        await hotelCancel(req, res, doc); return true;
      }
      // Real (read-only) or handled in the route: reissue search runs a
      // normal search for a test booking; hotel book simulates at its TBO call.
      case "flight-reissue-search":
      case "hotel-prebook":
      case "hotel-book":
      case "sbt-request-book":
        return false;
      default: {
        const _x: never = kind;
        void _x;
        return false;
      }
    }
  } catch (e: any) {
    sbtLogger.error("[TEST] simulator threw", { kind, error: e?.message });
    if (!res.headersSent) res.status(500).json({ error: "test_simulator_failed", message: e?.message, isTest: true });
    return true;
  }
}

/** Response + skeleton update for a simulated hotel Book (called from the
 *  /hotels/book route at the point it would call TBO). */
export async function simulateTestHotelBook(
  req: AnyObj,
  res: Response,
  ctx: { clientRef: string; bookingMode: string; paymentId?: string },
): Promise<void> {
  const isHeld = ctx.bookingMode === "hold";
  const confirmationNo = await testReference("HTL");
  const bookingId = String(testBookingId());
  const lastVoucherDate = isHeld ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : null;
  await SBTHotelBooking.updateOne(
    { clientReferenceId: ctx.clientRef },
    { $set: {
      isTest: true, testSimulated: true,
      bookingId, confirmationNo, bookingRefNo: confirmationNo,
      status: isHeld ? "HELD" : "CONFIRMED", isHeld,
      ...(lastVoucherDate ? { lastVoucherDate: new Date(lastVoucherDate) } : {}),
      // No supplier booking to check later (jobs/deferred-status-check.ts).
      statusCheckDone: true, bookingDetailFetched: true, bookingDetailFetchedAt: new Date(),
    } },
  );
  sbtLogger.info("[TEST] hotel-book simulated — TBO Book NOT called", {
    clientRef: ctx.clientRef, bookingId, confirmationNo, isHeld, paymentRowId: String(req.sbtPayment?._id ?? ""),
  });
  res.json({
    ok: true, bookingId, BookingId: bookingId, ConfirmationNo: confirmationNo, BookingRefNo: confirmationNo,
    invoiceNumber: "", HotelBookingStatus: isHeld ? "Confirmed" : "Vouchered", PaymentId: ctx.paymentId || "",
    isHeld, lastVoucherDate, priceChangedDuringBook: false, clientReferenceId: ctx.clientRef, isTest: true,
  });
}
