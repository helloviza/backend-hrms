// Cancelling a Bonton booking: through a Bonton amendment, never TBO.
//
//   1. Cancel (no quote yet) → amendment-initiate + amendment-raise
//      ("Cancellation Quotation") → state REQUESTED. Nothing is cancelled yet.
//   2. Bonton quotes (amendment-retrieval "Quotation Received", read by the
//      preview and by the Bonton sync) → state QUOTED, charge + refund stored.
//   3. The customer sees the quote (cancel-preview) and accepts it → POST
//      cancel { acceptQuote: true } → amendment accept → booking CANCELLED,
//      refund PENDING. Or declines → amendment cancel → nothing changes.
//   4. Bonton completes the amendment (read by the sync) → the refund is
//      settled ONCE on Bonton's own refund figure (applySettlement claims
//      PENDING → SETTLED once; wallet credit, or ops pay a card refund).
//
// Bonton's refund is what it pays us back; the customer gets it less the
// Plumtrips service fee, exactly like a TBO cancellation (sbtFlightCancel.ts).
import SBTBooking from "../../models/SBTBooking.js";
import { sbtLogger } from "../../utils/logger.js";
import {
  applySettlement, flagCancellation, serviceFeeOf, plumtripsCancellationFee, settlementFigures,
  hoursBeforeDeparture, SERVICE_FEE_LABEL, type TicketSettlement,
} from "../sbtFlightCancel.js";
import {
  bontonAmendmentInitiate, bontonAmendmentRaise, bontonAmendmentRetrieve, bontonAmendmentAccept,
  bontonAmendmentCancel, bontonRetrieve,
} from "./bontonClient.js";
import { amendmentStateOf, bookingStateOf, isBontonError } from "./bontonErrors.js";
import { supplierOnFor } from "../flightSuppliers/settings.js";

type AnyObj = Record<string, any>;

const DESK = "Please contact the Plumtrips travel desk to cancel this booking.";
const round2 = (n: number) => Math.round(n * 100) / 100;
const amendOf = (doc: AnyObj): AnyObj => doc?.bonton?.amendment || {};
/** Bonton may be called for this booking: on for the booking's workspace. */
const bontonUsable = (doc: AnyObj) => supplierOnFor("BONTON", doc.workspaceId);

/** Bonton's quote figures from an amendment-retrieval reply. */
export function quoteFigures(r: AnyObj): { charge: number; refund: number } | null {
  const c = r?.chg;
  if (!c || typeof c !== "object") return null;
  const refund = Number(c.rfd);
  if (!Number.isFinite(refund)) return null;
  const charge = round2((Number(c.cnchg) || 0) + (Number(c.svchg) || 0) + (Number(c.chg) || 0));
  return { charge, refund: round2(refund) };
}

/** What the customer would get back on Bonton's refund figure. */
export function customerRefundOf(doc: AnyObj, supplierRefund: number) {
  const paid = Number(doc.totalFare) || 0;
  const serviceFee = serviceFeeOf(doc);
  const fee = plumtripsCancellationFee(doc);
  const f = settlementFigures({ paid, serviceFee, supplierRefunded: supplierRefund, fee });
  return { farePaid: paid, serviceFee, plumtripsFee: fee, refundAmount: f.refund, cancellationCharge: f.airlineCharge };
}

/** Read the amendment once and store what it says (state, quote). Returns the fresh booking. */
export async function refreshAmendment(doc: AnyObj): Promise<AnyObj> {
  const a = amendOf(doc);
  if (!a.code || !(await bontonUsable(doc))) return doc;
  let r: AnyObj;
  try {
    r = await bontonAmendmentRetrieve(String(a.code));
  } catch (err: any) {
    sbtLogger.warn("[bonton] amendment read failed", { bookingId: String(doc._id), code: err?.code, err: err?.message });
    return doc;
  }
  const state = amendmentStateOf(r);
  const fig = quoteFigures(r);
  const set: AnyObj = { "bonton.amendment.lastStatus": String(r?.amsts || ""), "bonton.amendment.checkCount": (Number(a.checkCount) || 0) + 1 };
  if (a.state === "REQUESTED" && state === "QUOTED" && fig) {
    Object.assign(set, { "bonton.amendment.state": "QUOTED", "bonton.amendment.quotedAt": new Date(), "bonton.amendment.charge": fig.charge, "bonton.amendment.refund": fig.refund });
  } else if (a.state === "REQUESTED" && (state === "REJECTED" || state === "WITHDRAWN")) {
    Object.assign(set, { "bonton.amendment.state": "REJECTED", "bonton.amendment.note": String(r?.rjrsn || r?.amsts || "rejected") });
  }
  await SBTBooking.updateOne({ _id: doc._id }, { $set: set });
  // After acceptance: settle on Bonton's confirmed figure (once).
  if (a.state === "ACCEPTED") await settleIfCompleted(doc, r, state);
  return (await SBTBooking.findById(doc._id).lean()) as AnyObj;
}

/**
 * An accepted cancellation: settled once Bonton completes it — the amendment
 * reads as completed, or the booking itself reads as cancelled. The refund is
 * Bonton's refund figure as read now; never an estimate.
 */
async function settleIfCompleted(doc: AnyObj, r: AnyObj, state: ReturnType<typeof amendmentStateOf>) {
  let done = state === "COMPLETED";
  if (!done && state !== "REJECTED") {
    try {
      done = bookingStateOf(await bontonRetrieve(String(doc.bonton?.bookingCode || ""))) === "CANCELLED";
    } catch { /* read again next time */ }
  }
  if (state === "REJECTED") {
    await SBTBooking.updateOne({ _id: doc._id }, { $set: { "bonton.amendment.state": "NEEDS_OPS", "bonton.amendment.note": "Bonton rejected the accepted cancellation" } });
    await flagCancellation(doc, "NEEDS_OPS", "Bonton rejected the cancellation after it was accepted — check with Bonton");
    return;
  }
  if (!done) return;
  const fig = quoteFigures(r);
  if (!fig) {
    await SBTBooking.updateOne({ _id: doc._id }, { $set: { "bonton.amendment.state": "NEEDS_OPS", "bonton.amendment.note": "completed without a refund figure" } });
    await flagCancellation(doc, "NEEDS_OPS", "Bonton completed the cancellation without a refund figure — check with Bonton before refunding");
    return;
  }
  const ticket: TicketSettlement = { changeRequestStatus: 4, cancellationCharge: fig.charge, refundedAmount: fig.refund };
  const out = await applySettlement(doc._id, [ticket], "BONTON_SYNC");
  await SBTBooking.updateOne({ _id: doc._id }, { $set: { "bonton.amendment.state": "COMPLETED", "bonton.amendment.completedAt": new Date() } });
  sbtLogger.info("[bonton] cancellation settled on Bonton's refund", { bookingId: String(doc._id), refund: fig.refund, settled: out.settled, refundDue: out.refundDue });
}

/* ───────────────────────── preview ───────────────────────── */

export async function bontonCancelPreview(booking: AnyObj): Promise<AnyObj> {
  const base = {
    totalFare: Number(booking.totalFare) || 0, currency: booking.currency || "INR",
    ticketingStatus: booking.ticketingStatus, pnr: booking.pnr, airlineName: booking.airlineName,
    serviceFeeLabel: SERVICE_FEE_LABEL,
  };
  if (booking.testSimulated === true) {
    return { canCancel: true, ...base, chargeSource: "NONE", estimated: true, refundAmount: null, cancellationCharge: null,
      policyText: "Test booking — cancelling is simulated; nothing is sent to the airline." };
  }
  const hoursLeft = hoursBeforeDeparture(booking.departureTime, booking.origin, new Date());
  if (hoursLeft != null && hoursLeft <= 0) return { canCancel: false, reason: "Flight has already departed" };
  if (booking.ticketingStatus === "PENDING") {
    return { canCancel: false, reason: "This booking is still being confirmed by the airline. You can cancel it once it is confirmed, or contact the travel desk." };
  }
  if (!(await bontonUsable(booking))) return { canCancel: false, reason: DESK };

  let doc = booking;
  const a0 = amendOf(doc);
  if (a0.state === "REQUESTED") doc = await refreshAmendment(doc);
  const a = amendOf(doc);
  switch (a.state) {
    case "QUOTED": {
      const fig = customerRefundOf(doc, Number(a.refund) || 0);
      return {
        canCancel: true, ...base, cancelStep: "ACCEPT_QUOTE", chargeSource: "SUPPLIER", estimated: false,
        ...fig, supplierQuoteAt: a.quotedAt,
        policyText: "The airline has quoted this cancellation. Accept it to cancel; your refund is the amount shown.",
      };
    }
    case "REQUESTED":
      return { canCancel: false, ...base, cancelStep: "QUOTE_PENDING",
        reason: "We have asked the airline for the cancellation charge. This usually takes a few minutes — check back shortly. Nothing has been cancelled yet." };
    case "ACCEPTED":
    case "COMPLETED":
      return { canCancel: false, reason: "This booking is already being cancelled." };
    case "NEEDS_OPS":
      return { canCancel: false, reason: DESK };
    default:
      return { canCancel: true, ...base, cancelStep: "REQUEST_QUOTE", chargeSource: "NONE", estimated: true, refundAmount: null, cancellationCharge: null,
        policyText: "We'll ask the airline for the exact cancellation charge first. Nothing is cancelled until you accept it." };
  }
}

/* ───────────────────────── POST cancel ───────────────────────── */

export async function bontonCancelHandler(req: AnyObj, res: AnyObj, doc: AnyObj, customerView: (d: AnyObj) => AnyObj) {
  const id = doc._id;
  const fresh = async () => customerView((await SBTBooking.findById(id).lean()) as AnyObj);
  if (doc.ticketingStatus === "PENDING") {
    return res.status(409).json({ error: "This booking is still being confirmed by the airline. Please try again once it is confirmed.", code: "BOOKING_PENDING" });
  }
  if (!(await bontonUsable(doc))) return res.status(409).json({ error: DESK, code: "TRAVEL_DESK" });
  const a = amendOf(doc);
  const b = req.body || {};

  // Decline a quote: withdraw the amendment; nothing changes.
  if (b.declineQuote === true) {
    if (a.state !== "QUOTED" && a.state !== "REQUESTED") return res.status(409).json({ error: "There is no cancellation quote to decline.", code: "NO_QUOTE" });
    try {
      await bontonAmendmentCancel(String(a.code), "Declined by traveller");
    } catch (err: any) {
      sbtLogger.warn("[bonton] amendment cancel failed", { bookingId: String(id), code: err?.code, err: err?.message });
      return res.status(502).json({ error: "We couldn't withdraw the cancellation request. Please contact the travel desk.", code: "SUPPLIER_ERROR" });
    }
    await SBTBooking.updateOne({ _id: id }, { $set: { "bonton.amendment.state": "DECLINED" } });
    return res.json({ ok: true, declined: true, booking: await fresh() });
  }

  // Accept the quote: the booking is cancelled; the refund waits for Bonton.
  if (b.acceptQuote === true) {
    if (a.state !== "QUOTED") return res.status(409).json({ error: "Please review the latest cancellation quote first.", code: "NO_QUOTE" });
    // The quote must still stand, with the same refund, before accepting.
    let r: AnyObj;
    try { r = await bontonAmendmentRetrieve(String(a.code)); } catch {
      return res.status(502).json({ error: "We couldn't confirm the cancellation quote. Please try again.", code: "SUPPLIER_ERROR" });
    }
    const fig = quoteFigures(r);
    if (amendmentStateOf(r) !== "QUOTED" || !fig || fig.refund !== round2(Number(a.refund))) {
      if (fig) await SBTBooking.updateOne({ _id: id }, { $set: { "bonton.amendment.charge": fig.charge, "bonton.amendment.refund": fig.refund } });
      return res.status(409).json({ error: "The airline's quote has changed. Please review it again.", code: "QUOTE_CHANGED" });
    }
    // Claim the acceptance once (a double click never accepts twice).
    const claimed = await SBTBooking.findOneAndUpdate(
      { _id: id, "bonton.amendment.state": "QUOTED", status: { $ne: "CANCELLED" } },
      { $set: { "bonton.amendment.state": "ACCEPTED", "bonton.amendment.acceptedAt": new Date() } },
      { new: true },
    ).lean();
    if (!claimed) return res.status(409).json({ error: "This cancellation is already being processed.", code: "ALREADY_ACCEPTED" });
    let accepted = false;
    try {
      accepted = await bontonAmendmentAccept(String(a.code));
    } catch (err: any) {
      // Unknown whether Bonton took it: keep ACCEPTED, ops check; never refunded blind.
      sbtLogger.error("[bonton] amendment accept failed — needs ops", { bookingId: String(id), code: err?.code, err: err?.message });
      await SBTBooking.updateOne({ _id: id }, { $set: { "bonton.amendment.state": "NEEDS_OPS", "bonton.amendment.note": `accept failed: ${isBontonError(err) ? err.code : "error"}` } });
      await flagCancellation(doc, "NEEDS_OPS", "Accepting Bonton's cancellation quote failed — check the amendment with Bonton");
      return res.status(502).json({ error: "We couldn't confirm the cancellation with the airline. Our travel desk has been told and will follow up.", code: "SUPPLIER_ERROR" });
    }
    if (!accepted) {
      await SBTBooking.updateOne({ _id: id }, { $set: { "bonton.amendment.state": "QUOTED" } });
      return res.status(409).json({ error: "The airline did not accept the cancellation. Please try again or contact the travel desk.", code: "NOT_ACCEPTED" });
    }
    await SBTBooking.updateOne({ _id: id }, { $set: {
      status: "CANCELLED", cancelledAt: new Date(),
      cancellation: { refundStatus: "PENDING", requestedAt: new Date(), quotedCharge: round2(Number(a.charge) || 0), tickets: [], checkCount: 0 },
    }, $unset: { cancellationCharge: 1, refundedAmount: 1 } });
    // Bonton may complete it at once: settle now if it has.
    await refreshAmendment((await SBTBooking.findById(id).lean()) as AnyObj);
    return res.json({ ok: true, booking: await fresh() });
  }

  // No quote yet: ask Bonton for one (nothing is cancelled).
  if (a.state === "REQUESTED") return res.status(409).json({ error: "We are waiting for the airline's quote. Please check back shortly.", code: "QUOTE_PENDING" });
  if (a.state === "QUOTED") return res.status(409).json({ error: "Please review the airline's quote and accept or decline it.", code: "QUOTE_READY" });
  if (a.state === "ACCEPTED" || a.state === "COMPLETED" || a.state === "NEEDS_OPS") {
    return res.status(409).json({ error: "This booking is already being cancelled.", code: "IN_PROGRESS" });
  }
  const code = String(doc.bonton?.bookingCode || "");
  if (!code) return res.status(409).json({ error: DESK, code: "TRAVEL_DESK" });
  let init: AnyObj;
  try {
    init = await bontonAmendmentInitiate(code);
  } catch (err: any) {
    sbtLogger.warn("[bonton] amendment initiate refused", { bookingId: String(id), code: err?.code, err: err?.message });
    return res.status(409).json({ error: `This booking can't be cancelled online. ${DESK}`, code: "TRAVEL_DESK" });
  }
  const types: string[] = Array.isArray(init.amtyps) ? init.amtyps.map(String) : [];
  const segs: AnyObj[] = Array.isArray(init.segs) ? init.segs : [];
  const trv: AnyObj[] = Array.isArray(init.trv) ? init.trv : [];
  // Split-PNR bookings (associated bookings) and bookings without the
  // quotation type go to the travel desk.
  if (!types.includes("Cancellation Quotation") || !segs.length || !trv.length || (Array.isArray(init.abks) && init.abks.length > 0)) {
    return res.status(409).json({ error: `This booking can't be cancelled online. ${DESK}`, code: "TRAVEL_DESK" });
  }
  let raised: { status: boolean; msg: string; code: string };
  try {
    raised = await bontonAmendmentRaise({
      bid: String(init.id || code),
      amtyp: "Cancellation Quotation",
      agrmk: String(b.remarks || "Cancellation requested by the traveller").slice(0, 200),
      ismen: false,
      trseg: segs.flatMap((sg) => trv.map((t) => ({
        seg: String(sg.id), oddt: "", nwdt: "",
        pax: { id: String(t.id), onm: [t.pfx, t.fnm, t.lnm].filter(Boolean).join(" "), ttl: "", fnm: "", lnm: "", doc: {}, iswhl: false, isml: false, exbg: "" },
      }))),
    });
  } catch (err: any) {
    sbtLogger.warn("[bonton] amendment raise refused", { bookingId: String(id), code: err?.code, err: err?.message });
    return res.status(409).json({ error: `The airline did not take the cancellation request. ${DESK}`, code: "TRAVEL_DESK" });
  }
  if (!raised.status || !raised.code) {
    return res.status(409).json({ error: `The airline did not take the cancellation request. ${DESK}`, code: "TRAVEL_DESK" });
  }
  await SBTBooking.updateOne({ _id: id }, { $set: { "bonton.amendment": {
    state: "REQUESTED", code: raised.code, bookingRef: String(init.id || ""), requestedAt: new Date(), checkCount: 0,
  } } });
  const after = await refreshAmendment((await SBTBooking.findById(id).lean()) as AnyObj);
  return res.json({ ok: true, quoteRequested: true, preview: await bontonCancelPreview(after), booking: customerView(after) });
}
