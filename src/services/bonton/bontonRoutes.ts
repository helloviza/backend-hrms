// The flight routes' Bonton branches (routes/sbt.flights.ts calls these when
// a ResultIndex is a Bonton one, or to add Bonton results to a search).
// Customers see the selling price only, never the supplier's name, its
// purchase price or its ids.
import { randomUUID } from "node:crypto";
import SBTQuote from "../../models/SBTQuote.js";
import SBTBontonOffer from "../../models/SBTBontonOffer.js";
import { sbtLogger } from "../../utils/logger.js";
import { applyMargin } from "../../utils/margin.js";
import { callerScope, rememberSsr } from "../sbtPaymentGate.js";
import { resolveMargin, marginRecord, isInternationalFlight } from "../sbtMargin.js";
import { sellingFlightResults } from "../sbtQuote.js";
import { browserSessionAgeMs } from "../sbtSessionAge.js";
import { supplierOnForRequest } from "../flightSuppliers/settings.js";
import { refusalBeforeMoney, isBontonError } from "./bontonErrors.js";
import {
  loadOffer, quoteBontonOffer, bontonSsrReply, searchBontonOneWay, type BontonOneWay,
} from "./bontonFlights.js";
import { tboSsrOfMealBaggage } from "./bontonShape.js";
import { bontonFareRulesReply } from "./bontonRules.js";
import { bontonPgCharge } from "./bontonPg.js";
import { balanceFlightLists } from "../sbtFlightBalancer.js";

export { bontonPgCharge };

type AnyObj = Record<string, any>;

const FARE_GONE = { error: "This fare is no longer available. Please search again; nothing has been charged.", code: "FARE_EXPIRED" };

/* ───────────────────────── search ───────────────────────── */

/** Start a Bonton one-way search when Bonton is on for this request; [] otherwise.
 *  Never rejects. */
export async function bontonOneWayIfOn(req: AnyObj, p: BontonOneWay): Promise<AnyObj[]> {
  if (!(await supplierOnForRequest("BONTON", req))) return [];
  return searchBontonOneWay(req, p);
}

/** A trace id for a list Bonton answered alone (TBO returned none): a round
 *  trip's two directions must never share one (returnSharesTraceId). */
export const bontonTraceId = () => `X2T-${randomUUID()}`;

/** Add Bonton results (NET-shaped, TBO form) to a TBO one-way response, in
 *  place, through the balancer (true twins only, cheaper wins, tie → TBO).
 *  No Bonton result: the response is untouched. */
export function mergeIntoOneWay(result: AnyObj, bonton: AnyObj[], priceOf: (f: AnyObj) => number): { replaced: number; tboKept: number } {
  if (!bonton.length) return { replaced: 0, tboKept: 0 };
  const resp = (result.Response = result.Response || {});
  const results = resp.Results;
  const tbo: AnyObj[] = Array.isArray(results) && Array.isArray(results[0]) ? results[0]
    : Array.isArray(results) ? results : [];
  const b = balanceFlightLists(tbo, bonton, priceOf);
  if (Array.isArray(results) && Array.isArray(results[0])) results[0] = b.list;
  else resp.Results = [b.list];
  if (!resp.TraceId) resp.TraceId = bontonTraceId();
  resp.ResponseStatus = 1;
  delete resp.Error;
  return { replaced: b.replaced, tboKept: b.tboKept };
}

/* ───────────────────────── fare quote ───────────────────────── */

export async function bontonFareQuoteHandler(req: AnyObj, res: AnyObj) {
  if (!(await supplierOnForRequest("BONTON", req))) return res.status(410).json(FARE_GONE);
  const ri = String(req.body?.ResultIndex || "");
  const offer = await loadOffer(req, ri);
  if (!offer) return res.status(410).json(FARE_GONE);

  let q: Awaited<ReturnType<typeof quoteBontonOffer>>;
  const started = Date.now();
  try {
    q = await quoteBontonOffer(offer, ri);
  } catch (err: any) {
    const r = refusalBeforeMoney(err);
    const code = isBontonError(err) ? err.code : undefined;
    sbtLogger.warn("[bonton] fare-quote refused", {
      code, supplierCode: isBontonError(err) ? err.supplierCode : undefined, err: err?.message,
      // Which fare, and how it was found: enough to tell our request from the
      // supplier's answer. No ids, passenger, user or workspace.
      airline: offer.airline, flight: offer.flightNo, fareClass: offer.fareClass,
      lcc: offer.isLCC, refundable: offer.isRefundable, route: `${offer.origin}-${offer.destination}`,
      seats: (Number(offer.adt) || 0) + (Number(offer.chd) || 0),
      sinceSearchSec: offer.searchedAt ? Math.round((started - new Date(offer.searchedAt).getTime()) / 1000) : null,
      searchComplete: offer.searchComplete, fromNext: offer.fromNext, quotedBefore: !!offer.quotedAt,
      ms: Date.now() - started,
    });
    // A fare gone, or the airline's system giving nothing for it: later
    // searches leave it out for a while (bontonFlights.ts REFUSED_HIDE_MS).
    if (code === "QUOTE001" || code === "QUOTE003" || code === "SUP001") {
      await SBTBontonOffer.updateOne({ key: offer.key }, { $set: { quoteRefused: { at: new Date(), code } } }).catch(() => {});
    }
    return res.status(r.status).json({ error: r.error, code: r.code });
  }

  const fare = q.results.Fare;
  const published = Number(fare.PublishedFare) || 0;
  const net = Number(fare.OfferedFare) || 0;
  // Domestic / international: the same rule search prices with (sbtMargin.ts
  // isInternationalFlight on the flight's own segments).
  const margin = await resolveMargin(req.workspaceObjectId, "flight", isInternationalFlight(q.results));
  const pg = bontonPgCharge(published);
  const selling = applyMargin(published, margin.pct) + pg;
  const quoteId = randomUUID();
  const traceId = String(req.body?.TraceId || "");
  try {
    const scope = callerScope(req);
    await SBTQuote.create({
      quoteId,
      product: "FLIGHT",
      serverDisplayFare: selling,
      serverNetFare: net,
      sourceRef: `${traceId}:${ri}`,
      workspaceId: scope.workspaceId,
      userId: scope.userId,
      traceIds: traceId ? [traceId] : [],
      resultIndexes: [ri],
      sellingFare: selling,
      ...marginRecord(margin, selling - pg - published),
      isMultiCity: false,
      supplierReissueCharges: 0,
      netFare: fare,
      netFareBreakdown: q.results.FareBreakdown,
      gstAllowed: q.flags.isg,
      isGstMandatory: q.flags.isgm,
      // Routes the leg as one that carries its own seats / meals / bags (Bonton's
      // Book takes them); a Bonton leg is booked by ResultIndex, not by this flag.
      isLCC: true,
      searchedAt: offer.searchedAt,
      provider: "BONTON",
      bontonDId: q.dId,
      bontonOfferKey: offer.key,
      sessionTtlMs: q.ttlMs,
    });
  } catch (err: any) {
    sbtLogger.error("[bonton] quote not stored — fare refused", { err: err?.message });
    return res.status(503).json({ error: "Could not confirm this fare. Please try again.", code: "QUOTE_UNAVAILABLE" });
  }

  const customer = sellingFlightResults({ Response: { ResponseStatus: 1, TraceId: traceId, Results: q.results } }, margin.pct);
  const cf = customer.Response.Results.Fare;
  if (pg > 0) {
    cf.PublishedFare += pg; cf.OfferedFare += pg; cf.BaseFare = Math.round((Number(cf.BaseFare) + pg) * 100) / 100;
  }
  customer.Response.Results.quoteId = quoteId;
  return res.json({
    ...customer,
    isPriceChanged: q.results.IsPriceChanged === true,
    isTimeChanged: false,
    flightDetailChangeInfo: null,
    isseatmandatory: false,
    ismealmandatory: false,
    corporateBookingAllowed: false,
    quoteId,
    // The page counts a fixed 12 minutes; shifted so it ends when Bonton's session does.
    sessionAgeMs: browserSessionAgeMs(offer.searchedAt ? new Date(offer.searchedAt) : null, q.ttlMs),
  });
}

/* ───────────────────────── fare rules / add-ons ───────────────────────── */

export async function bontonFareRuleHandler(req: AnyObj, res: AnyObj) {
  if (!(await supplierOnForRequest("BONTON", req))) return res.status(410).json(FARE_GONE);
  const offer = await loadOffer(req, req.body?.ResultIndex);
  if (!offer) return res.status(410).json(FARE_GONE);
  try {
    return res.json(await bontonFareRulesReply(offer, req.body?.retry === true));
  } catch (err: any) {
    sbtLogger.warn("[bonton] fare rules unavailable", { code: err?.code, err: err?.message });
    return res.json({ Response: { ResponseStatus: 1, RulesUnavailable: true, MiniFareRules: [], FareRules: [{ Origin: offer.origin, Destination: offer.destination, FareRuleDetail: "Fare rules are not available right now. Please ask the travel desk before booking." }] } });
  }
}

export async function bontonSsrHandler(req: AnyObj, res: AnyObj) {
  const empty = tboSsrOfMealBaggage(null);
  if (!(await supplierOnForRequest("BONTON", req))) return res.json(empty);
  const ri = String(req.body?.ResultIndex || "");
  const offer = await loadOffer(req, ri);
  if (!offer) return res.json(empty);
  let reply: AnyObj = empty;
  try {
    reply = await bontonSsrReply(offer);
  } catch (err: any) {
    sbtLogger.warn("[bonton] add-ons unavailable — none offered", { code: err?.code, err: err?.message });
  }
  // Priced on the server at checkout from this list, never from the browser.
  await rememberSsr(req, req.body?.TraceId, ri, reply);
  return res.json(reply);
}
