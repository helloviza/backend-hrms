// Booking a paid Bonton flight leg (called by services/sbtFulfil.ts for a leg
// whose ResultIndex is a Bonton one).
//
//   - Book is asynchronous: POST /flightapi/book answers with a booking code,
//     then retrieve is read until the booking is confirmed (or the wait ends).
//   - Book is sent AT MOST ONCE per leg: the payment row records the attempt
//     (bontonLegs) with a conditional update BEFORE the call. A retry of the
//     same checkout never books again; BOOK001 ("identical booking already
//     being processed") is never answered with a second book.
//   - Outcomes (money):
//       CONFIRMED  → saved as ticketed
//       PENDING    → saved as pending (no refund, no charge change); the
//                    Bonton sync (bontonSync.ts) confirms or refunds later
//       FAILED     → Bonton refused before booking (bontonErrors.ts): refund
//       UNCERTAIN  → never refunded blind: NEEDS_OPS
//   - A TEST checkout never reaches Bonton: the outcome is simulated here
//     (TEST- references) and bontonBook refuses inside the test context anyway.
import SBTPayment from "../../models/SBTPayment.js";
import SBTSsrSnapshot from "../../models/SBTSsrSnapshot.js";
import { sbtLogger } from "../../utils/logger.js";
import { testReference } from "../../utils/testSimulator.js";
import { priceItemsOf } from "../sbtPaymentGate.js";
import { bontonBook, bontonRetrieve } from "./bontonClient.js";
import { classifyBookError, failureCodeOf, bookingStateOf, isBontonError } from "./bontonErrors.js";
import { loadOfferByKey } from "./bontonFlights.js";
import { bontonPax, bontonContact, offerKeyOf, bontonFigures, tboSegment, type ChosenAddOn } from "./bontonShape.js";
import { BONTON } from "./bontonSwitch.js";

type AnyObj = Record<string, any>;

export type BontonLegOutcome =
  | { outcome: "SUCCESS"; facts: { pnr: string; bookingId: string; ticketId: string }; raw: AnyObj; pending: boolean; bonton: AnyObj }
  | { outcome: "FAILED"; code: string; reason: string }
  | { outcome: "UNCERTAIN"; reason: string };

const envMs = (k: string, dflt: number) => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The add-ons this passenger chose that Bonton offered for this fare (codes
 *  from the SSR list kept at /ssr — the same list checkout priced from). */
function chosenAddOns(pax: AnyObj, offered: Set<string>): ChosenAddOn[] {
  const out: ChosenAddOn[] = [];
  const seen = new Set<string>();
  for (const it of priceItemsOf(pax)) {
    const k = `${it.kind}|${it.code}`;
    if (!it.code || seen.has(k) || !offered.has(k)) continue;
    seen.add(k);
    out.push({ kind: it.kind, code: it.code });
  }
  return out;
}

/** A TBO-shaped itinerary for our booking record, built from Bonton's
 *  retrieve (or, while pending, the quoted offer). Fare = what Bonton charges
 *  us (OfferedFare, the net) and the published figure. */
export function bookingRaw(offer: AnyObj, retrieved: AnyObj | null, code: string): AnyObj {
  const fig = bontonFigures(offer.quotedPurpr ?? offer.purpr, offer.quotedSalpr ?? offer.salpr, 0);
  const segs: AnyObj[] = Array.isArray(retrieved?.segs) ? retrieved!.segs : [];
  const trv: AnyObj[] = Array.isArray(retrieved?.trv) ? retrieved!.trv : [];
  const refundable = String(retrieved?.fartyp || "").toLowerCase();
  const isRefundable = refundable ? refundable === "refundable" : offer.isRefundable === true;
  return {
    provider: BONTON,
    FlightItinerary: {
      PNR: String(retrieved?.pnr || retrieved?.gdsPnr || ""),
      // Bonton's booking reference number; the encrypted code (`code`) stays
      // server-side in SBTBooking.bonton.bookingCode, never in this payload.
      BookingId: String(retrieved?.brn || "") || (code.startsWith("TEST-") ? code : ""),
      IsLCC: offer.isLCC === true,
      IsRefundable: isRefundable,
      NonRefundable: !isRefundable,
      Origin: offer.origin,
      Destination: offer.destination,
      Fare: { Currency: "INR", PublishedFare: fig.published, OfferedFare: fig.net, BaseFare: fig.base, Tax: 0 },
      Segments: segs.map((sg) => tboSegment({
        ...sg, orgapc: sg.orgapc, desapc: sg.dstapc, desapn: sg.dstapn, desctn: sg.dstcty, orgctn: sg.orgcty,
        orgtrm: sg.orgtrm, destrm: sg.dsttrm, airco: sg.aircd, airnm: sg.airnm, deptm: sg.dptm, arrtm: sg.artm, ttldurtj: sg.trvtm,
      }, 1)),
      Passenger: trv.map((t) => ({ Title: t.pfx, FirstName: t.fnm, LastName: t.lnm, Ticket: { TicketNumber: String(t.tno || "") } })),
    },
    // Bonton's own figures, kept server-side for reconciliation.
    bontonPrice: retrieved?.prcd ?? null,
    bontonBookingRef: String(retrieved?.brn || ""),
  };
}

/** Read retrieve until confirmed / failed or the wait ends. Errors while
 *  reading leave the booking pending (never a refund on a read failure). */
async function waitForBooking(code: string): Promise<{ state: ReturnType<typeof bookingStateOf>; booking: AnyObj | null }> {
  const total = envMs("BONTON_BOOK_WAIT_MS", 90_000);
  const every = Math.max(250, envMs("BONTON_BOOK_POLL_MS", 5_000));
  const until = Date.now() + total;
  let last: AnyObj | null = null;
  for (let i = 0; ; i++) {
    try {
      last = await bontonRetrieve(code);
      const state = bookingStateOf(last);
      if (state === "CONFIRMED" || state === "FAILED" || state === "CANCELLED") return { state, booking: last };
      if (state === "UNKNOWN") sbtLogger.warn("[bonton] retrieve: unfamiliar booking status", { status: last?.status });
    } catch (err: any) {
      sbtLogger.warn("[bonton] retrieve failed while waiting — still pending", { code: err?.code, err: err?.message });
    }
    if (Date.now() + every > until) return { state: "PENDING", booking: last };
    await sleep(every);
  }
}

export async function fulfilBontonLeg(row: AnyObj, request: AnyObj, legIndex: number): Promise<BontonLegOutcome> {
  const ri = String(request?.ResultIndex || "");
  const offer = await loadOfferByKey(offerKeyOf(ri));
  if (!offer || String(offer.userId) !== String(row.userId) || String(offer.workspaceId) !== String(row.workspaceId) || !offer.dId) {
    return { outcome: "FAILED", code: "FARE_CHANGED", reason: "The fare quote is no longer available" };
  }
  const passengers: AnyObj[] = Array.isArray(request.Passengers) ? request.Passengers : [];

  // TEST checkout: simulated, zero Bonton calls.
  if (row.isTest === true) {
    const pnr = await testReference("FLT");
    const code = `TEST-BTN-${pnr.slice(-6)}`;
    sbtLogger.info("[bonton] TEST booking simulated — Bonton not called", { paymentRowId: String(row._id), pnr });
    const raw = bookingRaw(offer, { pnr, status: "Confirmed", fartyp: offer.isRefundable ? "Refundable" : "Non-Refundable" }, code);
    return { outcome: "SUCCESS", facts: { pnr, bookingId: code, ticketId: "" }, raw, pending: false,
      bonton: { bookingCode: code, dId: offer.dId, status: "Confirmed (test)" } };
  }
  if (row.isDemo === true || row.actor?.isDemoUser === true) {
    return { outcome: "FAILED", code: "SUPPLIER_FAILED", reason: "Demo bookings are never sent to a supplier" };
  }

  // At most one book per leg: claim the attempt before the call.
  const claim = await SBTPayment.updateOne(
    { _id: row._id, "bontonLegs.resultIndex": { $ne: ri } },
    { $push: { bontonLegs: { legIndex, resultIndex: ri, dId: offer.dId, attemptedAt: new Date() } } },
  );
  if (claim.modifiedCount !== 1) {
    sbtLogger.error("[bonton] book already attempted for this leg — not sent again", { paymentRowId: String(row._id), legIndex });
    return { outcome: "UNCERTAIN", reason: "This flight was already sent to the supplier once; it is never booked twice. Check the supplier booking before any refund." };
  }

  const snaps = (await SBTSsrSnapshot.find({ userId: String(row.userId), workspaceId: String(row.workspaceId), resultIndex: ri }).lean()) as AnyObj[];
  const offered = new Set<string>();
  for (const sn of snaps) for (const it of (sn.items || []) as AnyObj[]) offered.add(`${it.kind}|${it.code}`);
  const contact = bontonContact(passengers);

  let reply: { status: boolean; code: string; reason: string; ispf: boolean };
  try {
    reply = await bontonBook({
      dId: String(offer.dId),
      pax: passengers.map((p) => bontonPax(p, Number(p?.PaxType) === 3 ? [] : chosenAddOns(p, offered))),
      gstad: contact.gstad, gstcno: contact.gstcno, gstcn: contact.gstcn, gstno: contact.gstno, gste: contact.gste, isg: contact.isg,
      email: contact.email, cno: contact.cno, cc: contact.cc,
    });
  } catch (err: any) {
    const c = classifyBookError(err);
    await noteLeg(row._id, ri, { outcome: c.cls, error: c.code });
    sbtLogger.warn("[bonton] book refused", { paymentRowId: String(row._id), legIndex, code: c.code, cls: c.cls, err: err?.message });
    if (c.cls === "FAILED") return { outcome: "FAILED", code: failureCodeOf(c.code), reason: c.reason };
    if (c.cls === "PENDING") {
      return { outcome: "UNCERTAIN", reason: `The supplier says an identical booking is already being processed (BOOK001). Not booked again — check the supplier before any refund.` };
    }
    return { outcome: "UNCERTAIN", reason: `${c.reason}${isBontonError(err) && err.timedOut ? " (no answer in time)" : ""}` };
  }

  if (!reply.code) {
    await noteLeg(row._id, ri, { outcome: reply.status ? "UNCERTAIN" : "FAILED" });
    if (!reply.status || reply.ispf) {
      return { outcome: "FAILED", code: "SUPPLIER_FAILED", reason: reply.reason || "The supplier could not book this flight" };
    }
    return { outcome: "UNCERTAIN", reason: "The supplier accepted the booking without a booking code" };
  }
  await noteLeg(row._id, ri, { bookingCode: reply.code });

  const { state, booking } = await waitForBooking(reply.code);
  const bontonFacts = { bookingCode: reply.code, dId: offer.dId, status: String(booking?.status || ""), statusReadAt: new Date() };
  if (state === "FAILED") {
    await noteLeg(row._id, ri, { outcome: "FAILED", status: bontonFacts.status });
    return { outcome: "FAILED", code: "SUPPLIER_FAILED", reason: String(booking?.stxt || reply.reason || "The airline could not confirm this booking") };
  }
  if (state === "CANCELLED") {
    await noteLeg(row._id, ri, { outcome: "UNCERTAIN", status: bontonFacts.status });
    return { outcome: "UNCERTAIN", reason: "The supplier shows this new booking as cancelled — check it before any refund." };
  }
  const raw = bookingRaw(offer, booking, reply.code);
  // The booking id shown on the booking / e-ticket: Bonton's booking reference
  // number (brn) when known — the encrypted code stays in bonton.bookingCode
  // (every later Bonton call uses that).
  const shownRef = String(booking?.brn || reply.code);
  if (state === "CONFIRMED") {
    await noteLeg(row._id, ri, { outcome: "CONFIRMED", status: bontonFacts.status });
    const ticketId = String(booking?.trv?.[0]?.tno || "");
    return { outcome: "SUCCESS", facts: { pnr: String(booking?.pnr || booking?.gdsPnr), bookingId: shownRef, ticketId }, raw, pending: false, bonton: bontonFacts };
  }
  // Still pending after the wait: saved as pending; the sync finishes it.
  await noteLeg(row._id, ri, { outcome: "PENDING", status: bontonFacts.status });
  sbtLogger.info("[bonton] booking pending after the wait — the sync will finish it", { paymentRowId: String(row._id), legIndex });
  return {
    outcome: "SUCCESS", facts: { pnr: "PENDING", bookingId: shownRef, ticketId: "" }, raw, pending: true,
    bonton: { ...bontonFacts, pendingSince: new Date() },
  };
}

async function noteLeg(rowId: unknown, ri: string, set: AnyObj) {
  const $set: AnyObj = {};
  for (const [k, v] of Object.entries(set)) if (v !== undefined) $set[`bontonLegs.$.${k}`] = v;
  try {
    await SBTPayment.updateOne({ _id: rowId, "bontonLegs.resultIndex": ri }, { $set });
  } catch (err: any) {
    sbtLogger.warn("[bonton] leg note not saved", { err: err?.message });
  }
}
