// Checkout checks for Bonton legs, all BEFORE any money moves
// (services/sbtFulfil.ts createCheckoutHandler):
//   - Bonton still on for this workspace, and never for a Demo Platform user;
//   - each Bonton leg was quoted by this user (its offer has Bonton's dId) and
//     priced from that Bonton quote;
//   - the passengers pass the rules Bonton's Book page lists (bontonShape.ts);
//   - real (non-test) checkouts: our Bonton wallet float covers what Bonton
//     will deduct. A test checkout never calls Bonton, so it is not checked.
import { sbtLogger } from "../../utils/logger.js";
import { bontonWalletBalance } from "./bontonClient.js";
import { supplierOnForRequest } from "../flightSuppliers/settings.js";
import { loadOffer } from "./bontonFlights.js";
import { bontonPaxProblem, isBontonResultIndex } from "./bontonShape.js";

type AnyObj = Record<string, any>;
export interface BontonRefusal { status: number; code: string; error: string }

const UNAVAILABLE: BontonRefusal = {
  status: 503, code: "FARE_UNAVAILABLE",
  error: "This fare can't be booked right now. Please choose another flight or try again shortly; nothing has been charged.",
};
const EXPIRED: BontonRefusal = { status: 410, code: "FARE_EXPIRED", error: "Fare expired, please search again" };

/** The legs of a checkout request that are Bonton fares, with their passengers. */
export function bontonLegsOf(kind: string, request: AnyObj): Array<{ legIndex: number; resultIndex: string; passengers: AnyObj[] }> {
  const legs: AnyObj[] = kind === "FLIGHT_MULTI"
    ? (Array.isArray(request?.legs) ? request.legs : []).map((l: AnyObj) => l?.request || {})
    : [request || {}];
  const out: Array<{ legIndex: number; resultIndex: string; passengers: AnyObj[] }> = [];
  legs.forEach((l, i) => {
    if (isBontonResultIndex(l?.ResultIndex)) {
      out.push({ legIndex: i, resultIndex: String(l.ResultIndex), passengers: Array.isArray(l.Passengers) ? l.Passengers : [] });
    }
  });
  // A one-request return whose return fare is Bonton's is split into legs
  // before this runs (splitReturnAsLegs); a leftover means an unsplit request.
  if (kind !== "FLIGHT_MULTI" && isBontonResultIndex(request?.returnResultIndex)) {
    out.push({ legIndex: 1, resultIndex: String(request.returnResultIndex), passengers: Array.isArray(request.returnPassengers) ? request.returnPassengers : [] });
  }
  return out;
}

export async function bontonCheckoutRefusal(
  req: AnyObj,
  kind: string,
  request: AnyObj,
  pricedLegs: Array<{ resultIndexes: string[]; provider?: string; bontonOfferKey?: string }>,
): Promise<BontonRefusal | null> {
  const legs = bontonLegsOf(kind, request);
  if (!legs.length) return null;
  if (req?.user?.isDemoUser === true) return UNAVAILABLE;
  if (kind === "FLIGHT_MULTI" && request?.tripType !== "RETURN") return UNAVAILABLE; // multi-city is TBO-only
  if (!(await supplierOnForRequest("BONTON", req))) return UNAVAILABLE;
  for (const leg of legs) {
    const offer = await loadOffer(req, leg.resultIndex);
    if (!offer?.dId) return EXPIRED;
    const priced = pricedLegs.find((p) => p.resultIndexes.includes(leg.resultIndex));
    if (!priced || priced.provider !== "BONTON" || priced.bontonOfferKey !== offer.key) return EXPIRED;
    const problem = bontonPaxProblem({
      passengers: leg.passengers,
      departAt: String(offer.departAt || ""),
      international: offer.isDomestic === false,
      flags: offer.quoteFlags || null,
    });
    if (problem) {
      const prefix = kind === "FLIGHT_MULTI" && leg.legIndex === 1 ? "Return flight: " : "";
      return { status: 400, code: "PASSENGER_DETAILS_INVALID", error: prefix + problem };
    }
  }
  return null;
}

/**
 * Real checkouts only: what Bonton will deduct (its quoted purchase price +
 * the add-ons at Bonton's own prices) must be covered by our float. A wallet
 * that can't be read refuses too: never take money for a fare we may not be
 * able to book. BONTON_FLOAT_BUFFER (rupees, default 0) is kept in reserve.
 */
export async function bontonFloatRefusal(req: AnyObj, kind: string, request: AnyObj, row: AnyObj): Promise<BontonRefusal | null> {
  const legs = bontonLegsOf(kind, request);
  if (!legs.length) return null;
  let need = 0;
  const returnTrip = kind === "FLIGHT_MULTI" && request?.tripType === "RETURN";
  for (const leg of legs) {
    const offer = await loadOffer(req, leg.resultIndex);
    if (!offer) return EXPIRED;
    need += Number(offer.quotedPurpr ?? offer.purpr) || 0;
    if (returnTrip) {
      const share = ((row.legAmounts || []) as AnyObj[]).find((l) => (l.resultIndexes || []).includes(leg.resultIndex));
      need += Number(share?.addOn) || 0;
    }
  }
  if (!returnTrip) need += Number(row.addOnAmount) || 0;
  const buffer = Math.max(0, Number(process.env.BONTON_FLOAT_BUFFER) || 0);
  try {
    const { balance } = await bontonWalletBalance();
    if (balance - buffer < need) {
      // The figures stay in our logs; the customer only hears "not bookable now".
      sbtLogger.error("[bonton] float too low — checkout refused before payment", { need: Math.ceil(need), balance, buffer });
      return UNAVAILABLE;
    }
    return null;
  } catch (err: any) {
    sbtLogger.error("[bonton] float not readable — checkout refused before payment", { code: err?.code, err: err?.message });
    return UNAVAILABLE;
  }
}
