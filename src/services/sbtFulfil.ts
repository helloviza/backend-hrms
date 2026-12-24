// Server-side SBT fulfilment: once a checkout is paid, the SERVER books with TBO
// and saves the booking — whether the browser, the Razorpay webhook or a retry
// gets there first. The money row (SBTPayment) is claimed with a conditional
// update, so exactly one caller fulfils it.
//
//   createCheckout     price (server), MC + coverage checks, then
//                        personal → Razorpay order (row CREATED, fulfilment stored)
//                        official → wallet reserved + ledger (row PAID) → fulfil
//   payCheckout        browser: verify payment with Razorpay → PAID → fulfil
//   markPaidFromWebhook webhook: payment.captured → PAID → fulfil in background
//   fulfilCheckout     run the certified route handlers (ticket-lcc, GDS book →
//                      ticket, hotel book, generate-voucher) with the stored
//                      request, then bookings/save; settle the row:
//                        TICKETED   (partial refunds for failed legs / dropped add-ons)
//                        REFUNDED   supplier failure or fare change → automatic refund
//                        NEEDS_OPS  unknown outcome → ops alerted, never refunded blind
//
// The route modules register their handlers here (registerFulfilHandlers), so
// this file does not import them — no import cycle.
import type { Request, Response } from "express";
import mongoose from "mongoose";
import SBTPayment from "../models/SBTPayment.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import User from "../models/User.js";
import { sbtLogger } from "../utils/logger.js";
import { sendMail } from "../utils/mailer.js";
import { DESK_EMAIL } from "./actorNames.js";
import { flightPassengersProblem, releasePNR } from "./tbo.flight.service.js";
import {
  addOnsByLeg,
  callerScope,
  isRefusal,
  isTravelDeskCaller,
  loadScopedQuote,
  priceFlight,
  priceHotelQuote,
  priceHeldHotel,
  reserveOfficial,
  refundPaymentRow,
  verifyPayment,
  type Refusal,
} from "./sbtPaymentGate.js";
import { createRazorpayOrder, razorpayConfigured, razorpayKeyId } from "./sbtRazorpay.js";
import { requestBookingRefusal, markRequestBooked, requestIdOfSave } from "./sbtRequestBooking.js";
import { isHouseTestCheckout, runInTestContext } from "./houseSbt.js";
import { resolveCheckoutBillTo } from "./sbtInvoiceTo.js";
import { resolveCheckoutBookedFor } from "./sbtBookedFor.js";
import { billingModeOfWorkspace } from "./sbtWalletMode.js";
import { hasPricedAddOns, legFlightOfSave, ownLegAddOns, type LegFlight } from "./sbtLegAddOns.js";
import SBTBooking from "../models/SBTBooking.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import { flightLegsExpired, hotelQuoteExpired, markFlightTraceSpent, FLIGHT_SESSION_EXPIRED, HOTEL_SESSION_EXPIRED } from "./sbtSessionAge.js";
import { isBontonResultIndex } from "./bonton/bontonShape.js";
import { trackBookingDispatch } from "./tboBookingDispatch.js";
import { supplierOnFor, supplierOnForRequest } from "./flightSuppliers/settings.js";
import { fulfilBontonLeg } from "./bonton/bontonFulfil.js";
import { bontonCheckoutRefusal, bontonFloatRefusal } from "./bonton/bontonCheckout.js";
import { supplierGstOf } from "./companyGst.js";
import { supplierBalance, supplierBuffer, tboBalanceGateOn } from "./supplierBalance.js";
import { maskedIdentityRefusal, removeMaskedIdentityForSave, MASKED_IDENTITY_CODE } from "./identityPiiAccess.js";

type AnyObj = Record<string, any>;
type Handler = (req: any, res: any) => unknown;

export type FulfilHandlerName =
  | "flightTicketLcc" | "flightBook" | "flightTicket" | "flightSave"
  | "hotelBook" | "hotelVoucher" | "hotelSave";

const handlers: Partial<Record<FulfilHandlerName, Handler>> = {};

/** Called once by routes/sbt.flights.ts and routes/sbt.hotels.ts at load. */
export function registerFulfilHandlers(h: Partial<Record<FulfilHandlerName, Handler>>) {
  Object.assign(handlers, h);
}

/** Run an Express handler in-process and collect its response. */
export function invokeHandler(name: FulfilHandlerName, req: AnyObj): Promise<{ status: number; body: AnyObj; maskedRemoved?: string[] }> {
  const handler = handlers[name];
  if (!handler) return Promise.reject(new Error(`fulfil handler not registered: ${name}`));
  // Handlers run here bypass their router, so its masked-identity guard too
  // (services/identityPiiAccess.ts). Before a supplier call: refused, never
  // sent. A save AFTER the supplier booked: never refused — the hidden values
  // are removed and the caller flags ops (maskedRemoved).
  let removed: string[] = [];
  if (name === "flightSave" || name === "hotelSave") {
    removed = removeMaskedIdentityForSave(req?.body);
  } else {
    const masked = maskedIdentityRefusal(req?.body);
    if (masked) return Promise.resolve({ status: 400, body: masked });
  }
  const run = new Promise<{ status: number; body: AnyObj }>((resolve, reject) => {
    let done = false;
    const finish = (status: number, body: AnyObj) => { if (!done) { done = true; resolve({ status, body: body ?? {} }); } };
    const res: AnyObj = {
      statusCode: 200,
      headersSent: false,
      locals: {},
      status(code: number) { this.statusCode = code; return this; },
      json(body: AnyObj) { this.headersSent = true; finish(this.statusCode, body); return this; },
      send(body: unknown) { this.headersSent = true; finish(this.statusCode, typeof body === "object" ? (body as AnyObj) : { body }); return this; },
      end() { this.headersSent = true; finish(this.statusCode, {}); return this; },
      set() { return this; },
      setHeader() { return this; },
      type() { return this; },
    };
    Promise.resolve()
      .then(() => handler(req, res))
      .then(() => { if (!done) finish(res.statusCode, {}); })
      .catch((err) => { if (!done) { done = true; reject(err); } });
  });
  return removed.length ? run.then((r) => ({ ...r, maskedRemoved: removed })) : run;
}

/* ───────────────────────── helpers ───────────────────────── */

const send = (res: Response, r: Refusal) => res.status(r.status).json({ error: r.error, code: r.code });

/** The booker as the route handlers expect req.user — JSON-safe copy. Keeps
 *  isDemoUser: a Demo Platform booking must reach the simulator inside each
 *  handler (maybeRouteToDemoSimulator), never TBO. */
function actorOf(req: AnyObj): AnyObj {
  return JSON.parse(JSON.stringify(req.user || {}));
}

async function fakeRequest(row: AnyObj, body: AnyObj, extra: AnyObj = {}): Promise<AnyObj> {
  const wsId = new mongoose.Types.ObjectId(String(row.workspaceId));
  const workspace = await CustomerWorkspace.findById(wsId).lean();
  return {
    user: row.actor || { _id: row.userId, id: row.userId, sub: row.userId, roles: [] },
    body,
    params: {},
    query: {},
    headers: {},
    ip: "sbt-fulfil",
    get: () => undefined,
    workspaceObjectId: wsId,
    workspaceId: String(row.workspaceId),
    workspace,
    sbtPayment: row,
    sbtFulfil: { paymentRowId: String(row._id) },
    ...extra,
  };
}

const firstId = (...vals: unknown[]) => {
  for (const v of vals) if (v != null && String(v) !== "" && String(v) !== "0") return String(v);
  return "";
};

/** PNR / BookingId / TicketId out of an LCC Ticket or GDS Ticket response —
 *  the same reads SBTPaymentMode.bookWithTBO used. */
function ticketFacts(body: AnyObj) {
  const resp = body?.Response?.Response ?? body?.Response ?? body;
  const fi = resp?.FlightItinerary ?? {};
  const bookingId = firstId(fi.BookingId, resp?.BookingId, body?.BookingId);
  return {
    pnr: String(fi.PNR || resp?.PNR || body?.PNR || ""),
    bookingId,
    ticketId: String(fi.Passenger?.[0]?.Ticket?.TicketId || resp?.TicketId || bookingId || ""),
  };
}

const escapeHtml = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Passenger / guest names on a checkout's stored request, each once:
 *  flights (FLIGHT_MULTI: every leg's), hotels (each room's guests). */
export function travellerNamesOf(fulfilment: AnyObj | null | undefined): string[] {
  const req = (fulfilment?.request || {}) as AnyObj;
  const people: AnyObj[] = [];
  if (Array.isArray(req.legs)) for (const l of req.legs) people.push(...((l?.request?.Passengers || []) as AnyObj[]));
  if (Array.isArray(req.Passengers)) people.push(...req.Passengers);
  if (Array.isArray(req.HotelRoomsDetails)) {
    for (const room of req.HotelRoomsDetails) people.push(...((room?.Guests || room?.HotelPassenger || []) as AnyObj[]));
  }
  if (Array.isArray(req.Guests)) people.push(...req.Guests);
  const seen = new Set<string>();
  const names: string[] = [];
  for (const p of people) {
    const name = [p?.Title, p?.FirstName, p?.LastName].map((x) => String(x || "").trim()).filter(Boolean).join(" ");
    if (name && !seen.has(name.toLowerCase())) { seen.add(name.toLowerCase()); names.push(name); }
  }
  return names;
}

/** The ops email footer: names first, each id in brackets for search. A
 *  failed lookup leaves the id alone; it never stops the alert. */
async function opsFooter(row: AnyObj): Promise<string> {
  let company = "";
  let userName = "";
  let userEmail = String(row.actor?.email || row.actor?.officialEmail || "");
  try {
    const [ws, user] = await Promise.all([
      mongoose.isValidObjectId(row.workspaceId) ? CustomerWorkspace.findById(row.workspaceId).select("companyName").lean() : null,
      mongoose.isValidObjectId(row.userId) ? User.findById(row.userId).select("name email").lean() : null,
    ]);
    company = String((ws as AnyObj | null)?.companyName || "");
    userName = String((user as AnyObj | null)?.name || "");
    userEmail ||= String((user as AnyObj | null)?.email || "");
  } catch (err: any) {
    sbtLogger.warn("[sbt-fulfil] ops alert names not read", { paymentRowId: String(row._id), err: err?.message });
  }
  const named = (name: string, id: unknown) => `${name ? `${escapeHtml(name)} ` : ""}[${escapeHtml(id)}]`;
  const travellers = travellerNamesOf(row.fulfilment);
  return `Checkout ${escapeHtml(row._id)} · ${escapeHtml(row.product)} · ${escapeHtml(row.mode)} · ₹${escapeHtml(row.amount)}`
    + `${row.razorpayPaymentId ? ` · payment ${escapeHtml(row.razorpayPaymentId)}` : ""}`
    + `<br/>Company: ${named(company, row.workspaceId)}`
    + `<br/>Booked by: ${userName ? escapeHtml(userName) + " " : ""}${userEmail ? `&lt;${escapeHtml(userEmail)}&gt; ` : ""}[${escapeHtml(row.userId)}]`
    + (travellers.length ? `<br/>Travellers: ${travellers.map(escapeHtml).join(", ")}` : "");
}

export async function alertOps(row: AnyObj, subject: string, lines: string[]) {
  // A TEST booking emails nobody (services/houseSbt.ts) — logged only.
  if (row?.isTest === true) {
    sbtLogger.info("[sbt-fulfil] test booking — ops alert not sent", { paymentRowId: String(row._id), subject });
    return;
  }
  try {
    await sendMail({
      template: "sbt.fulfil.ops-alert",
      to: DESK_EMAIL,
      subject: `[SBT] ${subject}`,
      kind: "NOTIFICATIONS",
      html: `<p>${lines.map((l) => String(l).replace(/[<>&]/g, "")).join("<br/>")}</p>
        <p style="color:#64748b;font-size:12px">${await opsFooter(row)}</p>`,
    });
    await SBTPayment.updateOne({ _id: row._id }, { $set: { opsAlertedAt: new Date() } });
  } catch (err: any) {
    sbtLogger.error("[sbt-fulfil] ops alert email failed", { paymentRowId: String(row._id), err: err?.message });
  }
}

/** Refund everything still refundable and close the row as REFUNDED — or
 *  NEEDS_OPS (+ alert) when the refund itself fails. */
async function refundAll(row: AnyObj, failureCode: string, reason: string, opsNote: string[]) {
  const fresh = (await SBTPayment.findById(row._id).lean()) as AnyObj;
  const left = Number(fresh.amountPaise) - Number(fresh.refundedPaise || 0);
  const r = await refundPaymentRow(fresh, left, failureCode);
  if (!r.ok) {
    await SBTPayment.updateOne({ _id: row._id }, { $set: { status: "NEEDS_OPS", failureCode, failureReason: reason } });
    await alertOps(row, `Refund FAILED — needs action (${failureCode})`, [
      `The booking was not completed (${reason}) and the automatic refund failed: ${r.error}.`,
      "Refund the customer manually and close this checkout.", ...opsNote,
    ]);
    return;
  }
  await SBTPayment.updateOne({ _id: row._id }, { $set: { status: "REFUNDED", failureCode, failureReason: reason, completedAt: new Date() } });
  await alertOps(row, `Booking not completed — refunded (${failureCode})`, [
    `Reason: ${reason}`, `Refunded automatically: ₹${(left / 100).toFixed(2)}.`, ...opsNote,
  ]);
}

/** A ticketed checkout that booked an L1's request moves it to BOOKED. The
 *  request id is the one the booking save validated and stored — never the
 *  body's. */
export async function markCheckoutRequestBooked(product: "FLIGHT" | "HOTEL", bookingDocIds: string[], workspaceId: unknown) {
  const id = bookingDocIds.find(Boolean);
  if (!id) return;
  const Model: any = product === "FLIGHT" ? SBTBooking : SBTHotelBooking;
  const doc = (await Model.findById(id).lean()) as AnyObj | null;
  if (!doc?.sbtRequestId) return;
  await markRequestBooked(doc.sbtRequestId, workspaceId,
    product === "FLIGHT" ? { bookingId: doc._id } : { hotelBookingId: doc._id }, doc);
}

/* ───────────────────────── TBO balance at checkout ───────────────────────── */

const TBO_BALANCE_LOW = {
  status: 503, code: "FARE_UNAVAILABLE",
  error: "This fare can't be booked right now. Please choose another flight or try again shortly; nothing has been charged.",
};

/**
 * Real flight checkouts: what TBO will take for the TBO legs (each leg's net
 * from its quote + the add-ons booked with TBO) must be covered by our TBO
 * balance less TBO_BALANCE_BUFFER — refused BEFORE the wallet reservation or
 * Razorpay order. A balance that can't be read lets the checkout through
 * (fail OPEN: today's behaviour); Bonton's own float check fails closed.
 * The balance is logged for ops, never shown to the customer.
 */
export async function tboBalanceRefusal(
  kind: string, request: AnyObj, row: AnyObj, tboLegs: Array<{ resultIndexes: string[]; netFare?: number }>,
): Promise<typeof TBO_BALANCE_LOW | null> {
  if (!tboLegs.length || !tboBalanceGateOn()) return null;
  let need = tboLegs.reduce((s, l) => s + (Number(l.netFare) || 0), 0);
  if (kind === "FLIGHT_MULTI" && request?.tripType === "RETURN") {
    const tboRis = new Set(tboLegs.flatMap((l) => l.resultIndexes));
    for (const share of (row.legAmounts || []) as AnyObj[]) {
      if (((share.resultIndexes || []) as string[]).some((ri) => tboRis.has(ri))) need += Number(share.addOn) || 0;
    }
  } else if (!bontonLegsIn(kind, request)) {
    need += Number(row.addOnAmount) || 0;
  }
  if (!(need > 0)) return null;
  const balance = await supplierBalance("TBO", { fresh: true });
  if (balance == null) {
    sbtLogger.warn("[sbt-fulfil] TBO balance unreadable — checkout allowed (fail open)", { userId: row.userId, need: Math.ceil(need) });
    return null;
  }
  const buffer = supplierBuffer("TBO");
  if (balance - buffer < need) {
    sbtLogger.error("[sbt-fulfil] TBO balance too low — checkout refused before payment", { need: Math.ceil(need), balance, buffer, userId: row.userId });
    return TBO_BALANCE_LOW;
  }
  return null;
}

const bontonLegsIn = (kind: string, request: AnyObj) => kind === "FLIGHT_MULTI"
  ? (Array.isArray(request?.legs) ? request.legs : []).some((l: AnyObj) => isBontonResultIndex(l?.request?.ResultIndex))
  : isBontonResultIndex(request?.ResultIndex) || isBontonResultIndex(request?.returnResultIndex);

/** What a TBO-confirmed hotel booking saves (from Book's reply, or from TBO's
 *  booking record when an unknown outcome is settled). */
interface BookedHotelData {
  bookingId: string;
  confirmationNo: string;
  bookingRefNo: string;
  isHeld: boolean;
  lastVoucherDate: unknown;
  priceChangedDuringBook: boolean;
  priceChangeAmount: number;
  clientReferenceId: string;
}

/** Booked and saved, but hidden passenger fields were removed from the record: ops check them. */
async function alertMaskedRemoved(row: AnyObj, removed: string[], opsCtx: string[]) {
  await alertOps(row, "Booked — a hidden passenger detail was removed from the saved booking", [
    "The supplier booking is made and saved. These passenger fields arrived masked (shown like ****4567) and were NOT stored:",
    ...removed.map((f) => `- ${f}`),
    "Check the passenger's passport / date of birth / PAN with the traveller and the supplier. Do NOT refund.",
    ...opsCtx,
  ]);
}

/** TBO booked the hotel: save the booking (bookings/save) and close the row
 *  TICKETED — or NEEDS_OPS when the save fails (never refunded: it is booked). */
async function saveBookedHotel(row: AnyObj, hotelData: BookedHotelData, opsCtx: string[]): Promise<void> {
  const f = row.fulfilment as AnyObj;
  await SBTPayment.updateOne({ _id: row._id }, { $set: { tboBookingId: hotelData.bookingId, clientReferenceId: hotelData.clientReferenceId } });
  const saved = await invokeHandler("hotelSave", await fakeRequest(row, {
    ...(f.save || {}),
    paymentMode: row.mode === "OFFICIAL" ? "official" : "personal",
    razorpayOrderId: row.razorpayOrderId,
    ...hotelData,
  }));
  const docId = String(saved.body?.booking?._id || "");
  if (saved.maskedRemoved?.length) await alertMaskedRemoved(row, saved.maskedRemoved, opsCtx);
  if (saved.status >= 400 || !docId) {
    await SBTPayment.updateOne({ _id: row._id }, { $set: { status: "NEEDS_OPS", failureCode: "SAVE_FAILED", failureReason: reasonOf(saved.body, saved.status), result: hotelData } });
    await alertOps(row, "Hotel BOOKED but not saved", ["The supplier confirmed the booking; our record failed to save. Do NOT refund.", `TBO BookingId ${hotelData.bookingId}, confirmation ${hotelData.confirmationNo}`, ...opsCtx]);
    return;
  }
  await SBTPayment.updateOne({ _id: row._id }, { $set: {
    status: "TICKETED", completedAt: new Date(), bookingDocIds: [docId], result: { ...hotelData, bookingDocId: docId },
  } });
  await markCheckoutRequestBooked("HOTEL", [docId], row.workspaceId);
}

/**
 * A hotel checkout left NEEDS_OPS / SUPPLIER_UNCERTAIN (Book's outcome unknown),
 * settled from TBO's own booking record (services/sbtHotelUncertain.ts):
 *   CONFIRMED → the booking is saved and the checkout TICKETED;
 *   FAILED    → TBO says nothing was booked: refunded.
 * Claimed NEEDS_OPS → CLAIMED first, so a checkout Ops already handled (or a
 * second settler) is left alone. Returns what happened to the row.
 */
export async function settleUncertainHotelCheckout(
  clientReferenceId: string,
  outcome: "CONFIRMED" | "FAILED",
  info: { hotel?: BookedHotelData; reason: string },
): Promise<"TICKETED" | "REFUNDED" | "NOT_FOUND"> {
  if (!clientReferenceId) return "NOT_FOUND";
  const row = (await SBTPayment.findOneAndUpdate(
    { clientReferenceId, status: "NEEDS_OPS", failureCode: "SUPPLIER_UNCERTAIN", "fulfilment.kind": "HOTEL_BOOK" },
    { $set: { status: "CLAIMED", claimedAt: new Date(), fulfilledVia: "retry" } },
    { new: true },
  ).lean()) as AnyObj | null;
  if (!row) return "NOT_FOUND";
  const opsCtx = ["Settled automatically from TBO's booking record.", `Client ref: ${clientReferenceId}`, `TBO: ${info.reason}`];
  if (outcome === "CONFIRMED" && info.hotel) {
    await saveBookedHotel(row, info.hotel, opsCtx);
    await alertOps(row, "Hotel booking outcome settled — CONFIRMED by TBO", [
      `TBO has this booking (BookingId ${info.hotel.bookingId}). It is saved and the checkout completed; nothing to refund.`, ...opsCtx,
    ]);
    return "TICKETED";
  }
  await refundAll(row, "SUPPLIER_FAILED", `TBO confirms no booking: ${info.reason}`.slice(0, 300), opsCtx);
  return "REFUNDED";
}

/* ───────────────────────── fulfil ───────────────────────── */

type LegOutcome =
  | { outcome: "SUCCESS"; facts: AnyObj; raw: AnyObj; ssrStripped?: string; partial?: AnyObj; pending?: boolean; bonton?: AnyObj }
  | { outcome: "FAILED"; code: string; reason: string; heldPnr?: { pnr: string; bookingId: string; traceId: string } }
  | { outcome: "UNCERTAIN"; reason: string };

function classifyHttp(status: number, body: AnyObj): "FARE_CHANGED" | "UNCERTAIN" | null {
  if (status === 409 && body?.code === "FARE_CHANGED") return "FARE_CHANGED";
  if (status === 504 || body?.status === "timeout_unconfirmed" || body?.status === "BOOKING_UNCERTAIN"
    || body?.status === "BOOKING_PENDING") return "UNCERTAIN";
  return null;
}

/** Why a handler failed. After ticket-lcc's seat / meal retries, the FIRST TBO
 *  error leads (body.firstTboError): a retry on the same TraceId mostly gets
 *  only "Your session (TraceId) is expired", which hides the real reason. */
const reasonOf = (body: AnyObj, status: number) => {
  const last = String(body?.error || body?.message || body?.Response?.Error?.ErrorMessage
    || body?.Response?.Response?.Error?.ErrorMessage || `HTTP ${status}`);
  const first = String(body?.firstTboError || "").trim();
  return (first && first !== last ? `${first} (retried without seat / meal: ${last})` : last).slice(0, 300);
};

/** After a failed / unknown Ticket or Book: the next checkout on this leg's
 *  TraceId is refused before money moves (services/sbtSessionAge.ts). Only
 *  when a booking call was actually sent (services/tboBookingDispatch.ts): a
 *  failure before dispatch (validation such as missing GST, or a crash) cannot
 *  have booked, so the TraceId stays usable for a corrected retry. */
const spendTrace = async (request: AnyObj, dispatched: boolean) => {
  if (dispatched) await markFlightTraceSpent([request?.TraceId, request?.returnTraceId]);
};

/** One flight leg: Bonton fare → Bonton (services/bonton/bontonFulfil.ts);
 *  LCC → ticket-lcc; GDS → Book then Ticket. */
async function fulfilFlightLeg(row: AnyObj, request: AnyObj, isLCC: boolean, legIndex = 0): Promise<LegOutcome> {
  // Paid, nothing sent yet: a hidden passport / DOB / PAN is never sent to
  // TBO or Bonton. The leg fails with its own code and takes the normal
  // failed-booking path (refund, ops alert, row kept on record).
  const masked = maskedIdentityRefusal(request);
  if (masked) return { outcome: "FAILED", code: MASKED_IDENTITY_CODE, reason: `Hidden passenger detail (${masked.fields.join(", ")}) — not sent to the supplier` };
  const viaBonton = isBontonResultIndex(request?.ResultIndex);
  // Switched off between the checkout and now: never sent, so the payment goes
  // back. A Bonton leg already sent once goes on to fulfilBontonLeg, which
  // never resends it and never lets it be refunded blind.
  const sentBefore = viaBonton && ((row.bontonLegs || []) as AnyObj[]).some((l) => l.resultIndex === String(request.ResultIndex));
  if (row.isTest !== true && row.isDemo !== true && !sentBefore && !(await supplierOnFor(viaBonton ? "BONTON" : "TBO", row.workspaceId))) {
    return { outcome: "FAILED", code: "SUPPLIER_FAILED", reason: "The flight supplier was switched off for this workspace before booking" };
  }
  if (viaBonton) return fulfilBontonLeg(row, request, legIndex);
  if (isLCC) {
    const { value: r, dispatched } = await trackBookingDispatch(async () => invokeHandler("flightTicketLcc", await fakeRequest(row, request)));
    const k = classifyHttp(r.status, r.body);
    if (k === "FARE_CHANGED") return { outcome: "FAILED", code: "FARE_CHANGED", reason: "Fare changed at ticketing" };
    if (k === "UNCERTAIN") { await spendTrace(request, dispatched); return { outcome: "UNCERTAIN", reason: reasonOf(r.body, r.status) }; }
    const facts = ticketFacts(r.body);
    if (r.status < 400 && facts.bookingId) {
      return {
        outcome: "SUCCESS", facts, raw: r.body, ssrStripped: r.body?.ssrStripped || "",
        partial: {
          returnPnr: String(r.body?.returnPnr || ""),
          returnBookingId: r.body?.returnBookingId ? String(r.body.returnBookingId) : "",
          returnFailed: !!(r.body?.isReturn && !r.body?.returnBookingId),
          returnFareChanged: r.body?.returnFareChanged === true,
          returnSsrStripped: r.body?.returnSsrStripped || "",
        },
      };
    }
    await spendTrace(request, dispatched);
    return { outcome: "FAILED", code: "SUPPLIER_FAILED", reason: reasonOf(r.body, r.status) };
  }

  // GDS: Book (PNR held, nothing charged), then Ticket.
  const gdsBody = { ...request };
  const { value: b, dispatched: bookSent } = await trackBookingDispatch(async () => invokeHandler("flightBook", await fakeRequest(row, gdsBody)));
  const bk = classifyHttp(b.status, b.body);
  if (bk === "UNCERTAIN") { await spendTrace(request, bookSent); return { outcome: "UNCERTAIN", reason: reasonOf(b.body, b.status) }; }
  const pnr = String(b.body?.PNR || b.body?.Response?.Response?.PNR || "");
  const bookingId = firstId(b.body?.BookingId, b.body?.Response?.Response?.BookingId);
  if (b.status >= 400 || !bookingId) {
    await spendTrace(request, bookSent);
    return { outcome: "FAILED", code: "SUPPLIER_FAILED", reason: reasonOf(b.body, b.status) };
  }
  const held = { pnr, bookingId, traceId: String(request.TraceId || "") };
  if (b.body?.isPriceChanged === true) return { outcome: "FAILED", code: "FARE_CHANGED", reason: "Fare changed at booking", heldPnr: held };

  const { value: t, dispatched: ticketSent } = await trackBookingDispatch(async () => invokeHandler("flightTicket", await fakeRequest(row, {
    TraceId: request.TraceId, PNR: pnr, BookingId: bookingId, caseLabel: b.body?.caseLabel || "",
  })));
  const tk = classifyHttp(t.status, t.body);
  if (tk === "FARE_CHANGED") return { outcome: "FAILED", code: "FARE_CHANGED", reason: "Fare changed at ticketing", heldPnr: held };
  if (tk === "UNCERTAIN") { await spendTrace(request, bookSent || ticketSent); return { outcome: "UNCERTAIN", reason: reasonOf(t.body, t.status) }; }
  if (t.status < 400 && (t.body?.Response?.ResponseStatus === 1 || t.body?.recoveredFromTimeout === true)) {
    const facts = ticketFacts(t.body);
    return { outcome: "SUCCESS", facts: { ...facts, pnr: facts.pnr || pnr, bookingId: facts.bookingId || bookingId }, raw: t.body };
  }
  await spendTrace(request, bookSent || ticketSent); // Book used the TraceId; the held PNR is released.
  return { outcome: "FAILED", code: "SUPPLIER_FAILED", reason: reasonOf(t.body, t.status), heldPnr: held };
}

async function releaseHeldPnr(held?: { pnr: string; bookingId: string; traceId: string }) {
  if (!held?.bookingId) return;
  try {
    await releasePNR({ BookingId: Number(held.bookingId), PNR: held.pnr });
  } catch (err: any) {
    sbtLogger.warn("[sbt-fulfil] release of held GDS PNR failed", { pnr: held.pnr, err: err?.message });
  }
}

/** Amount (rupees) a failed leg returns: its share of the fare. */
function legAmountFor(row: AnyObj, resultIndex: string): number {
  const legs = (row.legAmounts || []) as Array<{ resultIndexes?: string[]; resultIndex?: string; amount: number }>;
  const hit = legs.find((l) => (l.resultIndexes || [l.resultIndex]).includes(resultIndex));
  return Number(hit?.amount) || 0;
}

/** Fare share (rupees) of every quote that covers one of these ResultIndexes,
 *  each quote counted once. undefined when the row recorded no shares. */
function fareShareFor(row: AnyObj, resultIndexes: string[]): number | undefined {
  const legs = (row.legAmounts || []) as Array<{ resultIndexes?: string[]; resultIndex?: string; amount: number }>;
  let sum = 0;
  let hit = false;
  for (const l of legs) {
    const ris = l.resultIndexes || [l.resultIndex];
    if (resultIndexes.some((ri) => ri && ris.includes(ri))) { sum += Number(l.amount) || 0; hit = true; }
  }
  return hit ? sum : undefined;
}

/** A leg's entry in the row's shares (fare amount; a round trip's also its add-ons). */
function legEntryFor(row: AnyObj, resultIndex: string): AnyObj | undefined {
  const legs = (row.legAmounts || []) as AnyObj[];
  return legs.find((l) => (l.resultIndexes || [l.resultIndex]).includes(resultIndex));
}

/** For the Ops alert: the lead passenger and a flight's number / route. */
function leadPassengerName(request: AnyObj, save: AnyObj): string {
  const fromSave = (save?.passengers || []).find((p: AnyObj) => p?.isLead) || save?.passengers?.[0];
  if (fromSave) return `${fromSave.firstName || ""} ${fromSave.lastName || ""}`.trim() || "passenger";
  const pax = (request?.Passengers || []).find((p: AnyObj) => p?.IsLeadPax) || request?.Passengers?.[0];
  return `${pax?.FirstName || ""} ${pax?.LastName || ""}`.trim() || "passenger";
}
function flightLabel(save: AnyObj, request: AnyObj): string {
  const no = [save?.airlineCode, save?.flightNumber].filter(Boolean).join("");
  const route = [save?.origin?.code, save?.destination?.code].filter(Boolean).join("→");
  const when = save?.departureTime ? String(save.departureTime).slice(0, 16).replace("T", " ") : "";
  return [no, route, when].filter(Boolean).join(" ") || `ResultIndex ${request?.ResultIndex || "?"}`;
}

/** Add-ons TBO made us drop, in rupees ("seat" = seats, "all" = every add-on). */
function droppedAddOns(row: AnyObj, stripped: string[]): number {
  return droppedFrom(row.addOnBreakdown, stripped);
}
function droppedFrom(breakdown: AnyObj | undefined, stripped: string[]): number {
  const b = breakdown || { seat: 0, meal: 0, baggage: 0 };
  if (stripped.includes("all")) return Number(b.seat || 0) + Number(b.meal || 0) + Number(b.baggage || 0);
  if (stripped.includes("seat")) return Number(b.seat || 0);
  return 0;
}

export interface FulfilResult {
  checkoutId: string;
  status: string;
  failureCode?: string;
  message?: string;
  result?: AnyObj;
  refundedAmount?: number;
  pendingDecision?: AnyObj;
  /** A TEST booking (services/houseSbt.ts) — from the server's payment row. */
  isTest?: boolean;
}

export async function checkoutView(rowId: unknown): Promise<FulfilResult> {
  const row = (await SBTPayment.findById(rowId).lean()) as AnyObj | null;
  if (!row) return { checkoutId: String(rowId), status: "NOT_FOUND" };
  const messages: Record<string, string> = {
    FARE_CHANGED: "The fare changed before your ticket could be issued. You have been refunded — please search again.",
    SUPPLIER_FAILED: "The airline or hotel could not confirm this booking. You have been refunded.",
    [MASKED_IDENTITY_CODE]: "A passport number, date of birth or PAN on this booking was hidden, so it was not sent to the airline or hotel. You have been refunded — please book again with the full details.",
    BOOKING_TERMS_CHANGED: "The cancellation policy changed. Please review it to continue.",
  };
  return {
    checkoutId: String(row._id),
    status: row.status,
    failureCode: row.failureCode,
    message: row.status === "NEEDS_OPS"
      ? "We could not confirm your booking automatically. Our Travel Desk has been alerted and will contact you."
      : row.status === "SUPPLIER_PENDING"
      ? "Your booking has been placed and the airline is confirming it. Your PNR will appear in My Bookings shortly; nothing more is charged."
      : row.failureCode ? messages[row.failureCode] || row.failureReason : undefined,
    result: row.result,
    refundedAmount: Number(row.refundedPaise || 0) / 100,
    pendingDecision: row.status === "PAID" ? row.pendingDecision : undefined,
    ...(row.isTest === true ? { isTest: true } : {}),
  };
}

/**
 * Book and save a PAID checkout. Safe to call from anywhere, any number of
 * times: only the caller that moves the row PAID → CLAIMED does the work; the
 * rest get the current state.
 */
export async function fulfilCheckout(
  rowId: unknown,
  via: "browser" | "webhook" | "retry",
  opts: { acceptCancellationPolicyChange?: boolean } = {},
): Promise<FulfilResult> {
  const row = (await SBTPayment.findOneAndUpdate(
    { _id: rowId, status: "PAID", fulfilment: { $exists: true } },
    { $set: { status: "CLAIMED", claimedAt: new Date(), fulfilledVia: via }, $unset: { pendingDecision: 1 } },
    { new: true },
  ).lean()) as AnyObj | null;
  if (!row) return checkoutView(rowId);
  // A TEST booking (services/houseSbt.ts) is fulfilled inside the test context:
  // the handlers simulate the supplier and any TBO write that slips through refuses.
  if (row.isTest === true) return runInTestContext(String(row._id), () => fulfilClaimedRow(row, via, opts));
  return fulfilClaimedRow(row, via, opts);
}

async function fulfilClaimedRow(
  row: AnyObj,
  via: "browser" | "webhook" | "retry",
  opts: { acceptCancellationPolicyChange?: boolean },
): Promise<FulfilResult> {
  const f = row.fulfilment as AnyObj;
  const opsCtx = [`Kind: ${f.kind}`, `Fulfilled via: ${via}`];
  try {
    /* ── hotels ── */
    if (f.kind === "HOTEL_BOOK" || f.kind === "HOTEL_VOUCHER") {
      const masked = maskedIdentityRefusal(f.request);
      if (masked) {
        await refundAll(row, MASKED_IDENTITY_CODE, `Hidden passenger detail (${masked.fields.join(", ")}) — not sent to the hotel supplier`, opsCtx);
        return checkoutView(row._id);
      }
      let r: { status: number; body: AnyObj };
      if (f.kind === "HOTEL_BOOK") {
        r = await invokeHandler("hotelBook", await fakeRequest(row, {
          ...f.request,
          bookingMode: "voucher",
          customerChargedAmount: row.amount,
          ...(opts.acceptCancellationPolicyChange ? { isCancellationPolicyChangedAccepted: true } : {}),
        }));
      } else {
        r = await invokeHandler("hotelVoucher", await fakeRequest(row, { ...(f.request || {}) }, { params: { id: row.heldBookingId } }));
      }

      if (r.status === 409 && r.body?.code === "BOOKING_TERMS_CHANGED") {
        // The customer decides: back to PAID with the new policy; accept → fulfil again,
        // walk away → the sweep refunds after 20 minutes.
        await SBTPayment.updateOne({ _id: row._id }, { $set: {
          status: "PAID", failureCode: "BOOKING_TERMS_CHANGED",
          pendingDecision: { code: "BOOKING_TERMS_CHANGED", updatedCancellationPolicy: r.body?.updatedCancellationPolicy ?? [] },
        } });
        return checkoutView(row._id);
      }
      const k = classifyHttp(r.status, r.body);
      if (k === "UNCERTAIN") {
        // Never refunded on a guess: the booking's TBO check (services/sbtHotelUncertain.ts)
        // settles it by this client reference — confirmed, or refunded on TBO's own word.
        const clientRef = String(r.body?.clientReferenceId || f.request?.ClientReferenceId || "");
        await SBTPayment.updateOne({ _id: row._id }, { $set: {
          status: "NEEDS_OPS", failureCode: "SUPPLIER_UNCERTAIN", failureReason: reasonOf(r.body, r.status),
          ...(clientRef ? { clientReferenceId: clientRef } : {}),
        } });
        await alertOps(row, "Hotel booking outcome unknown after payment", [
          "Do NOT refund yet. The app is checking TBO and will confirm the booking or refund it on TBO's answer; if TBO cannot say, it stays with you.",
          ...opsCtx, `Client ref: ${clientRef}`,
        ]);
        return checkoutView(row._id);
      }
      if (!(r.status < 400 && r.body?.ok === true)) {
        const code = r.body?.code === "FARE_CHANGED" ? "FARE_CHANGED" : "SUPPLIER_FAILED";
        await refundAll(row, code, reasonOf(r.body, r.status), opsCtx);
        return checkoutView(row._id);
      }

      if (f.kind === "HOTEL_VOUCHER") {
        await SBTPayment.updateOne({ _id: row._id }, { $set: {
          status: "TICKETED", completedAt: new Date(), bookingDocIds: [String(row.heldBookingId)],
          result: { bookingDocId: String(row.heldBookingId), voucherStatus: r.body?.voucherStatus || "GENERATED" },
        } });
        return checkoutView(row._id);
      }

      await saveBookedHotel(row, {
        bookingId: String(r.body?.bookingId || r.body?.BookingId || ""),
        confirmationNo: r.body?.ConfirmationNo || "",
        bookingRefNo: r.body?.BookingRefNo || "",
        isHeld: r.body?.isHeld ?? false,
        lastVoucherDate: r.body?.lastVoucherDate ?? null,
        priceChangedDuringBook: r.body?.priceChangedDuringBook ?? false,
        priceChangeAmount: r.body?.priceChangeAmount ?? 0,
        clientReferenceId: r.body?.clientReferenceId || f.request?.ClientReferenceId || "",
      }, opsCtx);
      return checkoutView(row._id);
    }

    /* ── flights ── */
    const legs: Array<{ request: AnyObj; isLCC: boolean; save: AnyObj }> =
      f.kind === "FLIGHT_MULTI"
        ? (f.request.legs || []).map((l: AnyObj, i: number) => ({
            request: l.request, isLCC: l.isLCC !== false,
            save: { ...(f.save?.common || {}), ...((f.save?.legs || [])[i] || {}) },
          }))
        : [{ request: f.request, isLCC: f.kind === "FLIGHT_LCC", save: f.save || {} }];

    // A round trip (splitReturnAsLegs): each direction has its own fare share
    // and add-ons — what its booking records and what it refunds if it fails.
    const returnTrip = isReturnTrip(f.kind, f.request);
    const booked: AnyObj[] = [];
    const stripped: string[] = [];
    const legStripped: string[][] = legs.map(() => []);
    let failure: { code: string; reason: string; legIndex: number } | null = null;
    let uncertain: string | null = null;
    let partialRefund = 0; // rupees
    const partialNotes: string[] = [];

    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      const out = await fulfilFlightLeg(row, leg.request, leg.isLCC, i);
      if (out.outcome === "UNCERTAIN") { uncertain = out.reason; break; }
      if (out.outcome === "FAILED") {
        await releaseHeldPnr(out.heldPnr);
        failure = { code: out.code, reason: out.reason, legIndex: i };
        break;
      }
      if (out.ssrStripped) { stripped.push(out.ssrStripped); legStripped[i].push(out.ssrStripped); }
      if (out.partial?.returnSsrStripped) { stripped.push(out.partial.returnSsrStripped); legStripped[i].push(out.partial.returnSsrStripped); }
      if (out.partial?.returnFailed || out.partial?.returnFareChanged) {
        const ibAmount = legAmountFor(row, String(leg.request.returnResultIndex || ""));
        partialRefund += ibAmount;
        partialNotes.push(`Return leg NOT ticketed (${out.partial?.returnFareChanged ? "fare changed" : "supplier failure"}) — refunded ₹${ibAmount}.`);
      }
      booked.push({ i, leg, facts: out.facts, raw: out.raw, partial: out.partial, pending: out.pending === true, bonton: out.bonton });
    }

    // Ops alerts name the supplier to check (internal only).
    const bontonTrip = legs.some((l) => isBontonResultIndex(l.request?.ResultIndex));
    const checkSupplier = bontonTrip
      ? "Check the booking with Bonton (Ops > Bonton, or Bonton's portal) before refunding."
      : "Check TBO (Booking Details by TraceId) before refunding.";
    if (booked.length === 0) {
      if (uncertain) {
        await SBTPayment.updateOne({ _id: row._id }, { $set: { status: "NEEDS_OPS", failureCode: "SUPPLIER_UNCERTAIN", failureReason: uncertain } });
        await alertOps(row, "Flight ticketing outcome unknown after payment", [checkSupplier, uncertain, ...opsCtx, `TraceId: ${legs[0]?.request?.TraceId || ""}`]);
        return checkoutView(row._id);
      }
      await refundAll(row, failure?.code || "SUPPLIER_FAILED", failure?.reason || "Ticketing failed", opsCtx);
      return checkoutView(row._id);
    }

    // Add-ons TBO made us drop are refunded below; known now so the booking
    // records only the add-ons actually charged.
    const legDropped = legs.map((l, i) => (returnTrip
      ? droppedFrom(legEntryFor(row, String(l.request.ResultIndex || ""))?.addOnBreakdown, legStripped[i]) : 0));
    const addOnRefund = returnTrip
      ? booked.reduce((s, b) => s + legDropped[b.i], 0)
      : droppedAddOns(row, stripped);

    // Some or all legs ticketed: save one booking per ticketed leg.
    const bookingDocIds: string[] = [];
    const legResults: AnyObj[] = [];
    const groupId = legs.length > 1 ? String(row._id) : undefined;
    for (const b of booked) {
      // A booking records its own share of the charge, never the checkout
      // total: multi-city → its leg's share (as before); one-way / return →
      // the fares it ticketed (a return whose second leg failed keeps only
      // the outbound) + the add-ons charged and kept.
      let legAmount: number | undefined;
      let ownExtras: number | undefined;
      let coveredResultIndexes: string[] | undefined;
      if (returnTrip) {
        const entry = legEntryFor(row, String(b.leg.request.ResultIndex || ""));
        ownExtras = Math.max(0, (Number(entry?.addOn) || 0) - legDropped[b.i]);
        if (entry) legAmount = (Number(entry.amount) || 0) + ownExtras;
      } else if (groupId) {
        legAmount = legAmountFor(row, String(b.leg.request.ResultIndex || ""));
      } else {
        coveredResultIndexes = [String(b.leg.request.ResultIndex || "")];
        // Same test as the partial refund above: a return refunded is not covered.
        const returnTicketed = !!b.partial?.returnBookingId && !b.partial?.returnFailed && !b.partial?.returnFareChanged;
        if (returnTicketed && b.leg.request.returnResultIndex) {
          coveredResultIndexes.push(String(b.leg.request.returnResultIndex));
        }
        ownExtras = Math.max(0, Number(row.addOnAmount || 0) - addOnRefund);
        const fares = fareShareFor(row, coveredResultIndexes);
        if (fares !== undefined) legAmount = fares + ownExtras;
      }
      const saved = await invokeHandler("flightSave", await fakeRequest(row, {
        ...b.leg.save,
        ...(ownExtras !== undefined ? { extras: ownExtras } : {}),
        paymentMode: row.mode === "OFFICIAL" ? "official" : "personal",
        razorpayOrderId: row.razorpayOrderId,
        pnr: b.facts.pnr,
        bookingId: b.facts.bookingId,
        ticketId: b.facts.ticketId,
        // A Bonton booking still being confirmed is saved as pending (bontonSync.ts finishes it).
        ticketingStatus: b.pending ? "PENDING" : "TICKETED",
        ...(b.pending ? { status: "PENDING" } : {}),
        ...(b.bonton ? { isLCC: b.raw?.FlightItinerary?.IsLCC === true } : {}),
        traceId: b.leg.request.TraceId,
        resultIndex: b.leg.request.ResultIndex,
        returnPnr: b.partial?.returnPnr || "",
        returnBookingId: b.partial?.returnBookingId || "",
        raw: b.raw,
      }, { sbtFulfil: {
        paymentRowId: String(row._id), legAmount, multiCityGroupId: groupId, legIndex: b.i, legCount: legs.length,
        coveredResultIndexes, ...(returnTrip ? { tripType: "RETURN" } : {}),
        // Supplier facts set in-process only (never from a request body).
        ...(b.bonton ? { provider: "BONTON", bonton: b.bonton, supplierGst: supplierGstOf(b.leg.request.Passengers) } : {}),
      } }));
      const docId = String(saved.body?.booking?._id || "");
      if (saved.maskedRemoved?.length) await alertMaskedRemoved(row, saved.maskedRemoved, opsCtx);
      if (docId) bookingDocIds.push(docId);
      legResults.push({ legIndex: b.i, pnr: b.facts.pnr, bookingId: b.facts.bookingId, ticketId: b.facts.ticketId,
        returnPnr: b.partial?.returnPnr || "", returnBookingId: b.partial?.returnBookingId || "", bookingDocId: docId,
        saveFailed: !docId, ...(b.pending ? { pending: true } : {}) });
    }

    // Legs after a failure were never ticketed → their share is refunded.
    if (failure || uncertain) {
      for (let j = (failure?.legIndex ?? booked.length); j < legs.length; j++) {
        if (uncertain && j === booked.length) continue; // outcome unknown — never refund blind
        const ri = String(legs[j].request.ResultIndex || "");
        const amt = legAmountFor(row, ri) + (returnTrip ? Number(legEntryFor(row, ri)?.addOn) || 0 : 0);
        partialRefund += amt;
        partialNotes.push(returnTrip && j === 1
          ? `Return flight NOT booked (${failure?.code || "stopped"}: ${failure?.reason || ""}) — refunded ₹${amt} automatically.`
          : `Leg ${j + 1} NOT ticketed (${failure?.code || "stopped"}) — refunded ₹${amt}.`);
      }
    }
    if (addOnRefund > 0) partialNotes.push(`TBO rejected selected add-ons (${stripped.join(", ")}) — refunded ₹${addOnRefund}.`);
    const toRefund = Math.round((partialRefund + addOnRefund) * 100);
    let refundFailed = false;
    if (toRefund > 0) {
      const r = await refundPaymentRow(row, toRefund, "PARTIAL_NOT_DELIVERED");
      refundFailed = !r.ok;
    }

    const saveFailed = legResults.some((l) => l.saveFailed);
    const needsOps = saveFailed || refundFailed || !!uncertain;
    // A Bonton leg still being confirmed: no refund, no charge change; the
    // Bonton sync moves the row on (TICKETED, or a refund of that leg).
    const supplierPending = legResults.some((l) => l.pending);
    const first = legResults[0];
    await SBTPayment.updateOne({ _id: row._id }, { $set: {
      status: needsOps ? "NEEDS_OPS" : supplierPending ? "SUPPLIER_PENDING" : "TICKETED",
      completedAt: new Date(),
      tboBookingId: first?.bookingId,
      bookingDocIds,
      ...(failure ? { failureCode: `PARTIAL_${failure.code}`, failureReason: failure.reason } : {}),
      result: {
        ...first, legs: legResults, partialRefundAmount: toRefund / 100,
        // The confirmation page reads a round trip's return PNR here.
        ...(returnTrip ? { tripType: "RETURN", returnPnr: legResults[1]?.pnr || "", returnBookingId: legResults[1]?.bookingId || "" } : {}),
      },
    } });
    if (!needsOps && !supplierPending) await markCheckoutRequestBooked("FLIGHT", bookingDocIds, row.workspaceId);
    if (needsOps || partialNotes.length) {
      const returnMissing = returnTrip && booked.length === 1;
      await alertOps(row, returnMissing
        ? `Return not booked for ${first?.pnr || "(no PNR)"}, ${leadPassengerName(legs[0].request, legs[0].save)}, ${flightLabel(legs[1].save, legs[1].request)}`
          + (needsOps ? " — needs action" : "")
        : needsOps ? "Booking needs action" : "Booking completed with a partial refund", [
        ...partialNotes,
        ...(saveFailed ? ["A ticketed leg failed to save in our records — do NOT refund it."] : []),
        ...(refundFailed ? ["The partial refund FAILED — refund manually."] : []),
        ...(uncertain ? [`A leg's outcome is unknown (${uncertain}) — check ${bontonTrip ? "Bonton" : "TBO"}.`] : []),
        `PNRs: ${legResults.map((l) => l.pnr).filter(Boolean).join(", ")}`,
        ...opsCtx,
      ]);
    }
    return checkoutView(row._id);
  } catch (err: any) {
    sbtLogger.error("[sbt-fulfil] fulfilment crashed — needs ops", { paymentRowId: String(row._id), err: err?.message, stack: err?.stack });
    await SBTPayment.updateOne({ _id: row._id }, { $set: { status: "NEEDS_OPS", failureCode: "FULFIL_ERROR", failureReason: String(err?.message || err).slice(0, 300) } });
    await alertOps(row, "Fulfilment error after payment — needs action", [`Error: ${err?.message}`, "The booking may or may not exist at TBO — check before refunding.", ...opsCtx]);
    return checkoutView(row._id);
  }
}

/* ───────────────────────── checkout endpoints ───────────────────────── */

const FULFIL_KINDS = ["FLIGHT_LCC", "FLIGHT_GDS", "FLIGHT_MULTI", "HOTEL_BOOK", "HOTEL_VOUCHER"];

/** The ResultIndexes a flight checkout will ticket: what fulfilFlightLeg
 *  actually books — one per leg. A split round trip is two legs by now
 *  (splitReturnAsLegs); a special return is one fare covering both directions. */
function ticketedResultIndexes(kind: string, request: AnyObj): string[] {
  if (kind === "FLIGHT_MULTI") return (request.legs || []).map((l: AnyObj) => String(l?.request?.ResultIndex || ""));
  return [String(request.ResultIndex || "")];
}

/* ───────────────────────── round trips ───────────────────────── */

/** A domestic round trip on two fares (one ResultIndex each way) — as opposed
 *  to a special / international return, one fare covering both directions. */
export function isSplitReturn(kind: string, request: AnyObj): boolean {
  return (kind === "FLIGHT_LCC" || kind === "FLIGHT_GDS")
    && request?.isReturn === true && request?.isSpecialReturn !== true && !!request?.returnResultIndex;
}

/** Return-leg fields of the one-request shape (never sent on the outbound). */
const RETURN_KEYS = [
  "isReturn", "returnResultIndex", "returnTraceId", "returnPassengers", "isReturnGDS", "returnIsLCC", "returnIsNDC",
  "returnOriginCode", "returnDestinationCode", "returnAirlineCode", "returnFlightNumber", "returnDepartureDate",
  "ReturnSegments", "ReturnFreeBaggage", "returnFareQuoteResults", "returnIsPassportFullDetailRequired",
];
/** Trip-wide flags both legs carry. */
const SHARED_KEYS = [
  "IsPriceChangedAccepted", "isInternational", "isCalendarFare", "isPriceRBD", "corporateBookingAllowed", "GSTCompanyInfo",
];
const TBO_SSR_KEYS = ["Baggage", "MealDynamic", "SeatDynamic", "Seat", "Meal"];
const withoutSsr = (list: unknown) => (Array.isArray(list) ? list : []).map((p: AnyObj) => {
  const out = { ...p };
  for (const k of TBO_SSR_KEYS) delete out[k];
  return out;
});

/**
 * A split round trip as two legs: the multi-leg checkout books, tickets,
 * saves and refunds each direction on its own (GDS: Book → Ticket; LCC:
 * ticket-lcc), whatever the airline mix. The return leg's LCC / GDS type is
 * the one its fare quote recorded, else the browser's (returnIsLCC; older
 * pages: isReturnGDS). A GDS leg never carries add-ons — the GDS Book sends
 * none; add-ons priced for a GDS leg are refused at checkout.
 */
export function splitReturnAsLegs(kind: string, request: AnyObj, save: AnyObj, quotedReturnIsLCC?: boolean) {
  // A Bonton fare carries its own seats / meals / bags (Bonton's Book takes
  // them) and is booked by its ResultIndex — routed like an LCC leg here.
  const obIsLCC = kind === "FLIGHT_LCC" || isBontonResultIndex(request.ResultIndex);
  const ibIsLCC = isBontonResultIndex(request.returnResultIndex) ? true
    : typeof quotedReturnIsLCC === "boolean" ? quotedReturnIsLCC
    : typeof request.returnIsLCC === "boolean" ? request.returnIsLCC
    : obIsLCC && request.isReturnGDS !== true;

  // Booking details: the outbound's are the save itself; the return's ride in
  // save.returnLeg (older pages sent none — the route is then the reverse).
  const { returnLeg, ...common } = (save || {}) as AnyObj;
  const ibSave: AnyObj = returnLeg && typeof returnLeg === "object"
    ? returnLeg
    : { origin: common.destination, destination: common.origin };

  // Each leg's own flight, and only its own add-ons: pages before 2026-12-12
  // sent both directions' seats / meals / bags on both legs, and TBO refuses
  // another flight's entry (sbtLegAddOns.ts).
  const legFlights: LegFlight[] = [
    legFlightOfSave(common, { airlineCode: request.airlineCode, origin: request.originCode, destination: request.destinationCode }),
    legFlightOfSave(ibSave, {
      airlineCode: request.returnAirlineCode, flightNumber: request.returnFlightNumber,
      origin: request.returnOriginCode, destination: request.returnDestinationCode,
    }),
  ];
  const obOwn = ownLegAddOns(request.Passengers, legFlights, 0);
  const ibPassengers = Array.isArray(request.returnPassengers) && request.returnPassengers.length
    ? request.returnPassengers : request.Passengers;
  const ibOwn = ownLegAddOns(ibPassengers, legFlights, 1);
  // Paid add-ons for a GDS direction can't be booked (the GDS Book carries none).
  const gdsLegAddOns = (!obIsLCC && hasPricedAddOns(obOwn)) || (!ibIsLCC && hasPricedAddOns(ibOwn));

  const ob: AnyObj = { ...request, isLCC: obIsLCC, legFlight: legFlights[0] };
  for (const k of RETURN_KEYS) delete ob[k];
  ob.Passengers = obIsLCC ? obOwn : withoutSsr(obOwn);

  const ib: AnyObj = {};
  for (const k of SHARED_KEYS) if (request[k] !== undefined) ib[k] = request[k];
  Object.assign(ib, {
    TraceId: request.returnTraceId || request.TraceId,
    ResultIndex: String(request.returnResultIndex),
    Passengers: ibIsLCC ? ibOwn : withoutSsr(ibOwn),
    isLCC: ibIsLCC,
    legFlight: legFlights[1],
    ...(request.returnIsNDC === true ? { isNDC: true } : {}),
    ...(request.returnAirlineCode ? { airlineCode: request.returnAirlineCode } : {}),
    ...(request.returnOriginCode ? { originCode: request.returnOriginCode } : {}),
    ...(request.returnDestinationCode ? { destinationCode: request.returnDestinationCode } : {}),
    ...(request.returnFlightNumber ? { flightNumber: request.returnFlightNumber } : {}),
    ...(request.returnDepartureDate ? { departureDate: request.returnDepartureDate } : {}),
    ...(request.ReturnSegments ? { Segments: request.ReturnSegments } : {}),
    ...(request.ReturnFreeBaggage ? { FreeBaggage: request.ReturnFreeBaggage } : {}),
    ...(request.returnFareQuoteResults ? { fareQuoteResults: request.returnFareQuoteResults } : {}),
    ...(!ibIsLCC ? { isPassportFullDetailRequired: request.returnIsPassportFullDetailRequired === true } : {}),
  });

  return {
    kind: "FLIGHT_MULTI" as const,
    request: { tripType: "RETURN", legs: [{ request: ob, isLCC: obIsLCC }, { request: ib, isLCC: ibIsLCC }] },
    save: { common, legs: [{ isLCC: obIsLCC }, { ...ibSave, isLCC: ibIsLCC }] },
    gdsLegAddOns,
  };
}

/**
 * Multi-city: each leg keeps only its own flight's add-ons and learns its own
 * flight (legFlight, for ticketLCC's "NoMeal" placeholder). Pages before
 * 2026-12-12 sent the first flight's seat on every leg. Legs are identified by
 * their booking details (save.legs[i]); unknown routes leave the legs as sent.
 */
export function scopeMultiCityAddOns(request: AnyObj, save: AnyObj): AnyObj {
  const legs: AnyObj[] = Array.isArray(request?.legs) ? request.legs : [];
  const saves: AnyObj[] = Array.isArray(save?.legs) ? save.legs : [];
  if (!legs.length) return request;
  const legFlights = legs.map((_l, i) => legFlightOfSave(saves[i]));
  return {
    ...request,
    legs: legs.map((l, i) => ({
      ...l,
      request: {
        ...(l?.request || {}),
        Passengers: ownLegAddOns(l?.request?.Passengers, legFlights, i),
        ...(legFlights[i].origin ? { legFlight: legFlights[i] } : {}),
      },
    })),
  };
}

export const isReturnTrip = (kind: string, request: AnyObj) =>
  kind === "FLIGHT_MULTI" && request?.tripType === "RETURN" && Array.isArray(request?.legs) && request.legs.length === 2;

/** Seats / meals / bags on a GDS leg would be priced and charged, but the GDS
 *  Book never carries them (services/tbo.flight.service.ts bookFlight), so
 *  they would never be booked. The booking page strips them; a request that
 *  still carries them is refused. */
/** A split round trip whose return is booked on the outbound's TraceId
 *  (pages before the two-search round trip). */
export const returnSharesTraceId = (request: AnyObj) =>
  !request?.returnTraceId || String(request.returnTraceId) === String(request.TraceId ?? "");
export const RETURN_SAME_TRACE_MESSAGE =
  "This round trip needs a fresh search. Please refresh the page and search again — nothing has been charged.";

export const GDS_ADDONS_MESSAGE =
  "Seats, meals and extra baggage can't be added to this flight online yet. Remove them to continue, or contact the travel desk.";
const SSR_KEYS = ["SeatDynamic", "MealDynamic", "Baggage", "Meal", "Seat"];
const carriesAddOns = (list: unknown) => Array.isArray(list) && list.some((p: AnyObj) =>
  SSR_KEYS.some((k) => (Array.isArray(p?.[k]) ? p[k].length > 0 : !!p?.[k] && typeof p[k] === "object")));
function addOnsOnGdsLeg(kind: string, request: AnyObj): boolean {
  if (kind === "FLIGHT_GDS") {
    // A Bonton fare's Book carries add-ons whatever the airline type.
    return (!isBontonResultIndex(request.ResultIndex) && carriesAddOns(request.Passengers))
      || (!isBontonResultIndex(request.returnResultIndex) && carriesAddOns(request.returnPassengers));
  }
  if (kind === "FLIGHT_MULTI") {
    return (Array.isArray(request.legs) ? request.legs : []).some((l: AnyObj) =>
      l?.isLCC === false && !isBontonResultIndex(l?.request?.ResultIndex) && carriesAddOns(l?.request?.Passengers));
  }
  return false;
}

/** Every priced fare must be booked. A quote none of whose ResultIndexes the
 *  checkout tickets would be charged and never booked (PNR 986KPR, 11 Dec
 *  2026: a GDS outbound + return charged both legs and booked the outbound). */
export const PRICED_LEG_NOT_BOOKED_MESSAGE =
  "Every flight you pay for must be booked in the same checkout. Please search again, or contact the travel desk.";
function pricedLegNotBooked(pricedLegs: Array<{ resultIndexes: string[] }>, ticketed: string[]): boolean {
  return pricedLegs.some((l) => !l.resultIndexes.some((ri) => ticketed.includes(ri)));
}

/** The first passenger problem in a flight checkout's Book / Ticket request(s),
 *  checked as the handlers and TBO sanitizers would check them on the way to
 *  TBO — every leg, and the return leg's own list, BEFORE payment (a bad later
 *  leg used to ticket the first leg and refund the rest). null when all is well.
 *  Mirrors the old path: LCC → /ticket-lcc (Book + ticket-time fare rules,
 *  airline code from the body only — the handler's fallback reads the quote's
 *  Fare); GDS → /book (Book-time fare rules; airline code from the body, else
 *  the passenger Fare the browser sent). The return list gets no fare rules. */
function flightCheckoutPassengerProblem(kind: string, request: AnyObj): string | null {
  const legs: Array<{ req: AnyObj; isLCC: boolean }> = kind === "FLIGHT_MULTI"
    ? (Array.isArray(request.legs) ? request.legs : []).map((l: AnyObj) => ({ req: l?.request || {}, isLCC: l?.isLCC !== false }))
    : [{ req: request, isLCC: kind === "FLIGHT_LCC" }];
  if (!legs.length) return "Passenger details are required";
  const roundTrip = isReturnTrip(kind, request);
  for (const [li, { req: leg, isLCC }] of legs.entries()) {
    const airlineCode = isLCC
      ? String(leg.airlineCode || "")
      : String(leg.airlineCode || leg.Passengers?.[0]?.Fare?.AirlineCode || "");
    const problem = flightPassengersProblem(leg.Passengers, {
      fareResults: leg.fareQuoteResults || leg.fareResults,
      ticketRules: isLCC,
      airlineCode,
      destinationCode: leg.destinationCode || "",
    });
    if (problem) return roundTrip && li === 1 ? `Return flight: ${problem}` : problem;
    const splitReturn = kind !== "FLIGHT_MULTI" && leg.isReturn && !leg.isSpecialReturn && leg.returnResultIndex;
    if (splitReturn && Array.isArray(leg.returnPassengers) && leg.returnPassengers.length) {
      const ib = flightPassengersProblem(leg.returnPassengers, {
        airlineCode, destinationCode: leg.returnDestinationCode || leg.destinationCode || "",
      });
      if (ib) return `Return flight: ${ib}`;
    }
  }
  return null;
}

/** Per-quote share of the fare — what a failed leg refunds. Shares are whole
 *  rupees and add up to exactly `base`. */
function legShares(legs: Array<{ resultIndexes: string[]; sellingFare: number }>, base: number) {
  const total = legs.reduce((s, l) => s + l.sellingFare, 0);
  let given = 0;
  return legs.map((l, i) => {
    const amount = i === legs.length - 1 ? base - given : Math.round(base * (total > 0 ? l.sellingFare / total : 1 / legs.length));
    given += amount;
    return { resultIndexes: l.resultIndexes, amount };
  });
}

/**
 * POST …/checkout — price on the server and start a checkout.
 *   body: { mode: "personal"|"official", kind, quoteIds | quoteId | heldBookingId,
 *           request (Book/Ticket body; multi-city: { legs: [{ request, isLCC }] }),
 *           save (booking details) }
 *   personal → { checkoutId, orderId, amount (paise), keyId }
 *   official → the fulfilment result
 */
export function createCheckoutHandler(product: "FLIGHT" | "HOTEL") {
  return async (req: Request, res: Response) => {
    try {
      const scope = callerScope(req);
      const b = (req.body || {}) as AnyObj;
      let kind = String(b.kind || "");
      const mode = b.mode === "official" ? "official" : "personal";
      if (!FULFIL_KINDS.includes(kind) || kind.startsWith("FLIGHT") !== (product === "FLIGHT")) {
        return res.status(400).json({ error: "Unknown booking kind", code: "BAD_KIND" });
      }
      let request: AnyObj = (b.request && typeof b.request === "object") ? b.request : {};
      let save: AnyObj = (b.save && typeof b.save === "object") ? b.save : {};
      // A split round trip is booked as two legs, each on its own route and PNR
      // (splitReturnAsLegs) — for every booker and every airline mix.
      if (product === "FLIGHT" && isSplitReturn(kind, request)) {
        // Each direction must come from its own search: TBO ends a TraceId once
        // a booking is made on it, so a return sharing the outbound's TraceId
        // is lost after payment (incident 2026-12-12). Pages since then search
        // each direction separately; an older page is refused here, before money.
        if (returnSharesTraceId(request)) {
          sbtLogger.warn("[sbt-fulfil] checkout refused: round trip on one TraceId", {
            userId: scope.userId, workspaceId: scope.workspaceId,
          });
          return res.status(409).json({ error: RETURN_SAME_TRACE_MESSAGE, code: "RETURN_SEARCH_OUTDATED" });
        }
        let quotedReturnIsLCC: boolean | undefined;
        for (const id of Array.isArray(b.quoteIds) ? b.quoteIds : []) {
          const q = await loadScopedQuote(scope, id, "FLIGHT");
          if (q && ((q.resultIndexes || []) as unknown[]).map(String).includes(String(request.returnResultIndex))) {
            if (typeof q.isLCC === "boolean") quotedReturnIsLCC = q.isLCC;
            break;
          }
        }
        const legs = splitReturnAsLegs(kind, request, save, quotedReturnIsLCC);
        if (legs.gdsLegAddOns) {
          return res.status(400).json({ error: GDS_ADDONS_MESSAGE, code: "ADDONS_NOT_BOOKABLE" });
        }
        kind = legs.kind;
        request = legs.request;
        save = legs.save;
      } else if (kind === "FLIGHT_MULTI" && request.tripType === "RETURN" && !isReturnTrip(kind, request)) {
        return res.status(400).json({ error: "A round trip has exactly two flights", code: "BAD_RETURN" });
      } else if (product === "FLIGHT" && kind === "FLIGHT_MULTI" && request.tripType !== "RETURN") {
        request = scopeMultiCityAddOns(request, save);
      }
      // Passenger details: checked here, before any wallet debit or Razorpay
      // order — and for TEST bookings too, whose simulated supplier never would.
      if (product === "FLIGHT") {
        const problem = flightCheckoutPassengerProblem(kind, request);
        if (problem) return res.status(400).json({ error: problem, code: "PASSENGER_DETAILS_INVALID" });
        if (addOnsOnGdsLeg(kind, request)) {
          return res.status(400).json({ error: GDS_ADDONS_MESSAGE, code: "ADDONS_NOT_BOOKABLE" });
        }
      }
      // Booking an L1's request: only its assigned booker / a Workspace Leader,
      // only while PENDING — refused here, before any money moves.
      const notBookable = await requestBookingRefusal(req, save, product === "FLIGHT" ? "flight" : "hotel");
      if (notBookable) return res.status(notBookable.status).json({ error: notBookable.error, code: notBookable.code });
      // "Booked for" (services/sbtBookedFor.ts): the customer a HOUSE staffer
      // books for — HOUSE staff in the HOUSE workspace only, an ACTIVE non-House
      // customer; refused (never dropped) before any money moves.
      const bookedFor = await resolveCheckoutBookedFor(b.bookedForCustomerId, {
        isTravelDesk: isTravelDeskCaller(req as AnyObj), workspaceId: scope.workspaceId,
      });
      if ("error" in bookedFor) return res.status(bookedFor.status).json({ error: bookedFor.error, code: bookedFor.code });
      // Invoice to (spec §3.7): validated before any money moves; refused
      // choices never reach the payment. Skipped when "Booked for" is set: the
      // company choices offered to a HOUSE staffer are HOUSE's own GST
      // registrations, not the customer's — invoicing follows the booking's client.
      const invoiceTo: Awaited<ReturnType<typeof resolveCheckoutBillTo>> = bookedFor.customerId
        ? { ok: true }
        : await resolveCheckoutBillTo(req as AnyObj, mode, b.invoiceTo);
      if ("error" in invoiceTo) return res.status(invoiceTo.status).json({ error: invoiceTo.error, code: invoiceTo.code });
      let row: AnyObj;
      let heldIsTest = false;
      let tboLegsPriced: Array<{ resultIndexes: string[]; netFare?: number }> = [];

      if (product === "FLIGHT") {
        const lists = kind === "FLIGHT_MULTI"
          ? (request.legs || []).map((l: AnyObj) => l?.request?.Passengers)
          : [request.Passengers, request.returnPassengers];
        const p = await priceFlight(scope, b.quoteIds, lists);
        if (isRefusal(p)) return send(res, p);
        const ris = ticketedResultIndexes(kind, request);
        if (!ris.length || ris.some((ri) => !ri || !p.resultIndexes.includes(ri))) {
          return res.status(410).json({ error: "Fare expired, please search again", code: "FARE_EXPIRED" });
        }
        // TBO session: every leg's TraceId must be under 12 min from its Search
        // (a round trip has two). Refused here, before any wallet reservation
        // or Razorpay order (services/sbtSessionAge.ts).
        if (await flightLegsExpired(p.legs)) {
          sbtLogger.warn("[sbt-fulfil] checkout refused: TBO flight session expired", {
            kind, legs: p.legs.length, userId: scope.userId, workspaceId: scope.workspaceId,
          });
          return send(res, FLIGHT_SESSION_EXPIRED);
        }
        // Bonton legs: still on, quoted by this user, passengers valid for
        // Bonton's Book (services/bonton/bontonCheckout.ts) — before money.
        const bontonRefused = await bontonCheckoutRefusal(req as AnyObj, kind, request, p.legs);
        if (bontonRefused) return res.status(bontonRefused.status).json({ error: bontonRefused.error, code: bontonRefused.code });
        // TBO legs: TBO still on for this workspace — before money too.
        if (p.legs.some((l) => l.provider !== "BONTON") && !(await supplierOnForRequest("TBO", req as AnyObj))) {
          return res.status(503).json({ error: "This fare can't be booked right now. Please search again; nothing has been charged.", code: "FARE_UNAVAILABLE" });
        }
        if (kind === "FLIGHT_MULTI" && (request.legs || []).length !== (b.quoteIds || []).length) {
          return res.status(400).json({ error: "Every leg needs its own fare quote", code: "LEG_NOT_QUOTED" });
        }
        // Every leg paid for must be booked: refused before any wallet
        // reservation or Razorpay order, whatever the browser sent.
        if (pricedLegNotBooked(p.legs, ris)) {
          sbtLogger.warn("[sbt-fulfil] checkout refused: a priced fare would not be booked", {
            kind, quoteCount: p.legs.length, ticketedCount: ris.length,
            isReturn: !!request.isReturn, userId: scope.userId, workspaceId: scope.workspaceId,
          });
          return res.status(400).json({ error: PRICED_LEG_NOT_BOOKED_MESSAGE, code: "PRICED_LEG_NOT_BOOKED" });
        }
        let legAmounts: AnyObj[] = legShares(p.legs, p.base);
        if (isReturnTrip(kind, request)) {
          // Each direction carries its own add-ons (its booking's extras, its
          // refund if it fails). A GDS leg can carry none.
          const legRis = (request.legs as AnyObj[]).map((l) => [String(l?.request?.ResultIndex || "")]);
          const split = await addOnsByLeg(scope, legRis, lists, p.addOnBreakdown);
          if ((request.legs as AnyObj[]).some((l, i) => l?.isLCC === false && !isBontonResultIndex(l?.request?.ResultIndex) && split[i].amount > 0)) {
            return res.status(400).json({ error: GDS_ADDONS_MESSAGE, code: "ADDONS_NOT_BOOKABLE" });
          }
          legAmounts = legAmounts.map((share) => {
            const li = legRis.findIndex((ris) => ris.some((ri) => share.resultIndexes.includes(ri)));
            const a = li >= 0 ? split[li] : { seat: 0, meal: 0, baggage: 0, amount: 0 };
            return { ...share, addOn: a.amount, addOnBreakdown: { seat: a.seat, meal: a.meal, baggage: a.baggage } };
          });
        }
        row = {
          product, ...scope, quoteIds: p.quoteIds, resultIndexes: p.resultIndexes,
          amount: p.amount, baseAmount: p.base, addOnAmount: p.addOn, addOnBreakdown: p.addOnBreakdown,
          legAmounts, margin: p.margin,
        };
        tboLegsPriced = p.legs.filter((l) => l.provider !== "BONTON");
      } else if (kind === "HOTEL_VOUCHER") {
        const p = await priceHeldHotel(scope, b.heldBookingId);
        if (isRefusal(p)) return send(res, p);
        heldIsTest = p.booking?.isTest === true;
        row = { product, ...scope, heldBookingId: String(b.heldBookingId), amount: p.amount, baseAmount: p.amount };
      } else {
        const p = await priceHotelQuote(scope, b.quoteId);
        if (isRefusal(p)) return send(res, p);
        if (String(request.BookingCode || "") !== p.bookingCode) {
          return res.status(410).json({ error: "Fare expired, please search again", code: "FARE_EXPIRED" });
        }
        // TBO session: 40 min from the search that returned this BookingCode
        // (read from Mongo, so restarts and other instances agree). Before money;
        // /book keeps its own check as a backstop.
        if (await hotelQuoteExpired({ searchedAt: p.searchedAt, bookingCode: p.bookingCode })) {
          sbtLogger.warn("[sbt-fulfil] checkout refused: TBO hotel session expired", {
            userId: scope.userId, workspaceId: scope.workspaceId,
          });
          return send(res, HOTEL_SESSION_EXPIRED);
        }
        row = {
          product, ...scope, quoteIds: [p.quoteId], bookingCode: p.bookingCode, amount: p.amount, baseAmount: p.amount,
          clientReferenceId: typeof request.ClientReferenceId === "string" ? request.ClientReferenceId : undefined,
          margin: p.margin,
        };
      }

      row.fulfilment = { kind, request, save };
      row.actor = actorOf(req);
      // TEST booking (services/houseSbt.ts) — decided here, on the server, from
      // the booking context only. Paying for a held room follows that booking.
      const isTest = kind === "HOTEL_VOUCHER"
        ? heldIsTest === true
        : await isHouseTestCheckout(req as AnyObj, { requestId: requestIdOfSave(save) });
      // Snapshots (spec §3.6 / §3.7): never re-read later.
      if (invoiceTo.billTo) row.billTo = invoiceTo.billTo;
      // Not on a TEST checkout (never linked) or a demo one (demo realm only).
      if (bookedFor.customerId && !isTest && (req as AnyObj).user?.isDemoUser !== true) {
        row.bookedForCustomerId = bookedFor.customerId;
      }
      if (mode === "official" && !isTest) row.walletMode = await billingModeOfWorkspace(scope.workspaceId);
      row.amountPaise = Math.round(row.amount * 100);

      // Real Bonton bookings: our Bonton float must cover them — checked
      // before the wallet reservation or Razorpay order (test checkouts never
      // call Bonton; demo users never reach a Bonton fare).
      if (product === "FLIGHT" && !isTest && (req as AnyObj).user?.isDemoUser !== true) {
        const floatRefused = await bontonFloatRefusal(req as AnyObj, kind, request, row);
        if (floatRefused) return res.status(floatRefused.status).json({ error: floatRefused.error, code: floatRefused.code });
        const tboRefused = await tboBalanceRefusal(kind, request, row, tboLegsPriced);
        if (tboRefused) return res.status(tboRefused.status).json({ error: tboRefused.error, code: tboRefused.code });
      }

      if (isTest) {
        // No wallet reservation, no Razorpay order: nothing is charged. The
        // handlers simulate the supplier (utils/demoSimulator.ts "test").
        const _id = new mongoose.Types.ObjectId();
        await SBTPayment.create({ ...row, _id, mode: "OFFICIAL", status: "PAID", paidAt: new Date(), isTest: true });
        sbtLogger.info("[sbt-fulfil] TEST checkout — no money moves", { paymentRowId: String(_id), product, kind, amount: row.amount });
        return res.json(await fulfilCheckout(_id, "browser"));
      }

      if (mode === "official" && (req as AnyObj).user?.isDemoUser === true) {
        // Demo Platform: the simulator inside each handler deducts the demo wallet.
        const _id = new mongoose.Types.ObjectId();
        await SBTPayment.create({ ...row, _id, mode: "OFFICIAL", status: "PAID", paidAt: new Date(), isDemo: true });
        return res.json(await fulfilCheckout(_id, "browser"));
      }
      if (mode === "official") {
        const _id = new mongoose.Types.ObjectId();
        const reserved = await reserveOfficial(req, row.amount, {
          key: `debit:${_id}`, reason: "BOOKING", paymentId: String(_id), product,
        });
        if (isRefusal(reserved)) return send(res, reserved);
        await SBTPayment.create({ ...row, _id, mode: "OFFICIAL", status: "PAID", paidAt: new Date(), monthKey: reserved.monthKey });
        return res.json(await fulfilCheckout(_id, "browser"));
      }

      if (!razorpayConfigured()) return res.status(503).json({ error: "Payment gateway not configured" });
      const order = await createRazorpayOrder(row.amountPaise, `sbt_${product === "FLIGHT" ? "flt" : "htl"}_${Date.now()}`);
      if (!order?.id || Number(order.amount) !== row.amountPaise) {
        return res.status(502).json({ error: "Razorpay order creation failed" });
      }
      const doc = await SBTPayment.create({ ...row, mode: "RAZORPAY", status: "CREATED", razorpayOrderId: order.id });
      return res.json({
        ok: true, checkoutId: String(doc._id), orderId: order.id, amount: order.amount,
        currency: order.currency || "INR", keyId: razorpayKeyId(), serverAmount: row.amount,
      });
    } catch (err: any) {
      sbtLogger.error("[sbt-fulfil] checkout create failed", { product, err: err?.message });
      return res.status(500).json({ error: "Could not start checkout" });
    }
  };
}

async function ownRow(req: Request, product: "FLIGHT" | "HOTEL") {
  const id = String((req.params as AnyObj)?.id || "");
  if (!/^[a-f0-9]{24}$/i.test(id)) return null;
  return (await SBTPayment.findOne({ _id: id, product, ...callerScope(req) }).lean()) as AnyObj | null;
}

/** POST …/checkout/:id/pay — Razorpay handler data → verify → book. */
export function payCheckoutHandler(product: "FLIGHT" | "HOTEL") {
  return async (req: Request, res: Response) => {
    try {
      const row = await ownRow(req, product);
      if (!row || row.mode !== "RAZORPAY") return res.status(404).json({ error: "Checkout not found" });
      const b = (req.body || {}) as AnyObj;
      if (String(b.razorpay_order_id || "") !== row.razorpayOrderId) {
        return res.status(400).json({ error: "Payment does not belong to this order", code: "ORDER_MISMATCH" });
      }
      const v = await verifyPayment(callerScope(req), product, b.razorpay_order_id, b.razorpay_payment_id, b.razorpay_signature);
      if (isRefusal(v)) return send(res, v);
      return res.json(await fulfilCheckout(row._id, "browser"));
    } catch (err: any) {
      sbtLogger.error("[sbt-fulfil] pay failed", { err: err?.message });
      return res.status(500).json({ error: "Payment could not be completed" });
    }
  };
}

/** POST …/checkout/:id/fulfil — retry a PAID checkout (e.g. after accepting a
 *  changed cancellation policy: { acceptCancellationPolicyChange: true }). */
export function retryCheckoutHandler(product: "FLIGHT" | "HOTEL") {
  return async (req: Request, res: Response) => {
    const row = await ownRow(req, product);
    if (!row) return res.status(404).json({ error: "Checkout not found" });
    return res.json(await fulfilCheckout(row._id, "retry", {
      acceptCancellationPolicyChange: (req.body as AnyObj)?.acceptCancellationPolicyChange === true,
    }));
  };
}

/** GET …/checkout/:id — status (the browser polls it after a webhook-completed payment). */
export function getCheckoutHandler(product: "FLIGHT" | "HOTEL") {
  return async (req: Request, res: Response) => {
    const row = await ownRow(req, product);
    if (!row) return res.status(404).json({ error: "Checkout not found" });
    return res.json(await checkoutView(row._id));
  };
}

/* ───────────────────────── webhook ───────────────────────── */

/**
 * payment.captured for a checkout order. Returns false when the order is not a
 * checkout (legacy handling continues). Marks PAID only when Razorpay's amount
 * and currency match the server order; then books in the background so the
 * webhook answers Razorpay at once (the sweep is the backstop).
 */
export async function markPaidFromWebhook(paymentEntity: AnyObj): Promise<boolean> {
  const orderId = String(paymentEntity?.order_id || "");
  if (!orderId) return false;
  const row = (await SBTPayment.findOne({ razorpayOrderId: orderId }).lean()) as AnyObj | null;
  if (!row) return false;
  if (row.status !== "CREATED") return true; // already paid / fulfilled — replay is a no-op
  const paise = Number(paymentEntity?.amount);
  if (paise !== Number(row.amountPaise) || String(paymentEntity?.currency || "INR") !== "INR") {
    sbtLogger.error("[sbt-fulfil] webhook amount differs from server order — NOT marked paid", {
      paymentRowId: String(row._id), paise, expected: row.amountPaise,
    });
    await SBTPayment.updateOne({ _id: row._id }, { $set: { status: "NEEDS_OPS", failureCode: "AMOUNT_MISMATCH", lastPaymentFailure: `captured ${paise} vs order ${row.amountPaise}` } });
    await alertOps(row, "Captured amount differs from the order — needs action", [`Razorpay captured ${paise} paise; the order was ${row.amountPaise}.`, "Nothing was booked. Refund the payment."]);
    return true;
  }
  try {
    const updated = await SBTPayment.findOneAndUpdate(
      { _id: row._id, status: "CREATED" },
      { $set: { status: "PAID", razorpayPaymentId: String(paymentEntity.id), paidAt: new Date() } },
      { new: true },
    );
    if (!updated) return true;
  } catch (err: any) {
    if (err?.code === 11000) return true; // this payment already backs another row
    throw err;
  }
  if (row.fulfilment) {
    setImmediate(() => {
      fulfilCheckout(row._id, "webhook").catch((err) =>
        sbtLogger.error("[sbt-fulfil] webhook fulfilment failed", { paymentRowId: String(row._id), err: err?.message }));
    });
  }
  return true;
}

/* ───────────────────────── sweep ───────────────────────── */

export const SWEEP_AFTER_MS = 20 * 60 * 1000;

/**
 * Backstop, every few minutes:
 *  - PAID checkouts nobody fulfilled within 20 min (browser closed, webhook
 *    lost, policy change never answered) → refund automatically + alert ops.
 *  - CLAIMED checkouts stuck for 20 min (process died mid-booking) → NEEDS_OPS
 *    + alert; never refunded blind, the ticket may exist.
 */
export async function sweepCheckouts(now = new Date()): Promise<{ refunded: number; flagged: number }> {
  const cutoff = new Date(now.getTime() - SWEEP_AFTER_MS);
  let refunded = 0;
  let flagged = 0;
  const stalePaid = (await SBTPayment.find({
    status: "PAID", fulfilment: { $exists: true }, paidAt: { $lt: cutoff }, isTest: { $ne: true },
  }).limit(50).lean()) as AnyObj[];
  for (const row of stalePaid) {
    // Claim it so a late browser/webhook fulfil cannot race the refund.
    const claimed = await SBTPayment.findOneAndUpdate(
      { _id: row._id, status: "PAID" }, { $set: { status: "CLAIMED", claimedAt: now, fulfilledVia: "retry" } }, { new: true },
    ).lean();
    if (!claimed) continue;
    await refundAll(claimed as AnyObj, row.failureCode === "BOOKING_TERMS_CHANGED" ? "TERMS_NOT_ACCEPTED" : "NOT_FULFILLED",
      "Paid but not booked within 20 minutes", ["Swept by the 20-minute backstop."]);
    refunded++;
  }
  const stuck = (await SBTPayment.find({
    status: "CLAIMED", fulfilment: { $exists: true }, claimedAt: { $lt: cutoff },
  }).limit(50).lean()) as AnyObj[];
  for (const row of stuck) {
    const r = await SBTPayment.updateOne({ _id: row._id, status: "CLAIMED" }, { $set: { status: "NEEDS_OPS", failureCode: "STUCK", failureReason: "Booking in progress for over 20 minutes" } });
    if (r.modifiedCount !== 1) continue;
    await alertOps(row, "Booking stuck after payment — needs action", ["Fulfilment started but never finished (process restart?). Check TBO for a ticket before refunding."]);
    flagged++;
  }
  return { refunded, flagged };
}
