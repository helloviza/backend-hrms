// apps/backend/src/component/flight/flightService.ts

import {
  rawFareRule,
  rawFareQuote,
  rawSeatMap,
  rawMealBaggage,
  rawBook,
  rawRetrieve,
  rawInitiateAmend,
  rawNext,
  rawAirportCombo,
  rawCreateAmendment,
  rawRetrieveAmend,
  rawAcceptAmendment,
  rawCancelAmendment,
  rawWalletBalance,
} from "./utilsFlight.js";
import { searchFlights } from "./flightSearch.js";
import { isMultiCityTrip, sanitizePaxForBonton, sanitizeContactForBonton } from "./flightSanitizers.js";
import type { BookInput } from "./flightSanitizers.js";
import type {
  BontonFareRuleRequest,
  BontonFareQuoteRequest,
  BontonFlightResult,
  BontonSeatMapRequest,
  BontonMealBaggageRequest,
  BontonNextRequest,
  BontonSearchRequest,
  SearchInput,
  BontonCreateAmendmentRequest,
  CancelAmendmentInput,
} from "./flightComponent.js";
import {
  buildBontonSearchView,
  normalizeBontonFareQuote,
} from "../../services/unifiedFlightSearch.js";
import type { BontonSearchView, UnifiedFlight } from "../../services/unifiedFlightSearch.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** utilsFlight may return Bonton's payload directly or wrapped as { data }. */
function unwrapPayload(result: any): any {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (Array.isArray(result.flt)) return result;
    if (result.data && typeof result.data === "object") return result.data;
  }
  return result;
}

function logView(tag: string, view: BontonSearchView) {
  console.log(
    `[${tag}] legs →`,
    "trip:", view.tripType,
    "domRet:", view.isDomesticReturn,
    "onward:", view.onward.length,
    "return:", view.return.length,
    "roundTrip:", view.roundTrip.length,
    "hasMore:", view.hasMore,
    "needsMoreForReturn:", view.needsMoreForReturn,
  );
}

/* ------------------------------------------------------------------ */
/* Search / paging                                                     */
/* ------------------------------------------------------------------ */

export async function handleSearchController(body: SearchInput | Partial<BontonSearchRequest>): Promise<{
  ok: boolean;
  data?: any;
  message?: string;
  bontonError?: any;
}> {
  try {
    const data = await searchFlights(body);
    const consumedCount = Array.isArray(data?.flt) ? data.flt.length : 0;
    console.log("[search] ✅ success, sId:", data.sId, "stid:", data.stid, "results:", consumedCount);

    // Pass search date hints so onward vs return legs can be classified even before
    // the stid context is stored. Supports both SearchInput (departDate/returnDate)
    // and native Bonton shape (ddt/rdt).
    const isNativeShape = typeof body?.org === "string"
      && typeof body?.dst === "string"
      && typeof body?.ddt === "string";
    const onwardDate = isNativeShape
      ? (body as any)?.ddt
      : (body as SearchInput)?.departDate;
    const returnDate = isNativeShape
      ? (body as any)?.rdt
      : (body as SearchInput)?.returnDate;

    // Raw data is kept untouched for backward compatibility; the UI should render from `view`.
    const view = buildBontonSearchView(data, {
      stid: data?.stid,
      consumedCount,
      onwardDate,
      returnDate,
    });
    logView("search", view);

    return { ok: true, data: { ...data, view } };
  } catch (e: any) {
    console.error("[search] ❌ ERROR:", e.message);
    return { ok: false, message: e.message };
  }
}

/**
 * @param consumedCount total raw `flt` items the UI has received so far across ALL pages
 *                      (including this one is not needed — pass the count before this call).
 */
export async function getNextPage(input: BontonNextRequest, consumedCount = 0) {
  if (!input.stid) throw new Error("stid is required");
  const result = await rawNext({ ...input, filters: input.filters ?? {} });
  const payload = unwrapPayload(result);
  const pageCount = Array.isArray(payload?.flt) ? payload.flt.length : 0;

  // The leg context (trip type, airport groups) was stored under this stid by the first search.
  const view = buildBontonSearchView(payload, {
    stid: input.stid,
    consumedCount: consumedCount + pageCount,
  });
  logView("next", view);

  return { ...(result as object), view };
}

export async function getWalletBalance() {
  return rawWalletBalance();
}

/* ------------------------------------------------------------------ */
/* Fare rule / fare quote                                              */
/* ------------------------------------------------------------------ */

export async function getFareRule(input: BontonFareRuleRequest) {
  if (!input.id || !input.sId || !input.tId) {
    throw new Error("id, sId and tId are required");
  }
  return rawFareRule(input);
}

export async function getFareQuote(input: BontonFareQuoteRequest) {
  if (!input.id || !input.sId || !input.owtId) {
    throw new Error("id, sId and owtId are required");
  }
  return rawFareQuote(input);
}

function segmentArray(value: unknown): any[] {
  let decoded = value;
  for (let depth = 0; depth < 3; depth += 1) {
    if (Array.isArray(decoded)) return decoded.filter(Boolean);
    if (typeof decoded !== "string") return [];
    try {
      decoded = JSON.parse(decoded);
    } catch {
      return [];
    }
  }
  return Array.isArray(decoded) ? decoded.filter(Boolean) : [];
}

type FareQuoteSelection =
  Pick<BontonFlightResult, "id" | "tId">
  & Partial<Pick<BontonFlightResult, "rId" | "rwtId" | "isret">>
  & Record<string, any>;

export interface BuildFareQuoteOptions {
  /** Domestic return: the separately selected return-leg item (its raw id / tId). */
  returnFlight?: (Pick<BontonFlightResult, "id" | "tId"> & Record<string, any>) | null;
  /** Search trip type ("RETURN", "ONEWAY", ...). Used to refuse a one-leg quote on a domestic return. */
  tripType?: string | null;
}

export function buildBontonFareQuoteRequest(
  flight: FareQuoteSelection,
  sId: string,
  options: BuildFareQuoteOptions = {},
): BontonFareQuoteRequest {
  if (!flight.id || !flight.tId || !sId) {
    throw new Error("Bonton fare quote requires the selected flight id, tId and search sId");
  }

  const { returnFlight, tripType } = options;
  const isReturnTrip = String(tripType ?? "").trim().toUpperCase() === "RETURN";

  /* ---- Domestic return: two separate items (onward + return) ---- */
  if (returnFlight) {
    if (!returnFlight.id || !returnFlight.tId) {
      throw new Error("Bonton domestic return fare quote requires the return flight id and tId");
    }
    if (flight.isret === true && returnFlight.isret !== true) {
      throw new Error("Selections are swapped: pass the onward flight first and the return leg as returnFlight");
    }
    if (flight.id === returnFlight.id && flight.tId === returnFlight.tId) {
      throw new Error("Onward and return selections must be different flights");
    }
    return {
      id: flight.id,
      owtId: flight.tId,
      rId: returnFlight.id,
      rwtId: returnFlight.tId,
      sId,
    };
  }

  /* ---- Single item: one-way, or combined round trip ---- */
  const returnSegments = segmentArray(flight.disseg ?? flight.diseg);
  const outboundSegments = segmentArray(flight.fltseg);
  const tripMarkers = new Set(
    outboundSegments.map((segment: any) => String(segment?.trpin ?? "").trim()).filter(Boolean),
  );

  const returnId = String(
    flight.rId
      ?? flight.rid
      ?? flight.retId
      ?? flight.returnId
      ?? returnSegments.find((segment: any) => segment?.rId)?.rId
      ?? returnSegments.find((segment: any) => segment?.id)?.id
      ?? "",
  ).trim();
  const returnTripId = String(
    flight.rwtId
      ?? flight.rtId
      ?? flight.rtid
      ?? flight.returnTId
      ?? returnSegments.find((segment: any) => segment?.rwtId)?.rwtId
      ?? returnSegments.find((segment: any) => segment?.tId)?.tId
      ?? "",
  ).trim();

  const code = (segment: any, a: string, b: string) =>
    String(segment?.[a] ?? segment?.[b] ?? "").trim().toUpperCase();
  const returnSummary = returnSegments[0];
  const outboundFirst = outboundSegments[0];
  const outboundLast = outboundSegments[outboundSegments.length - 1];
  const disegIsOppositeDirection = !!returnSummary && !!outboundFirst && !!outboundLast
    && code(returnSummary, "orgapco", "orgapc") === code(outboundLast, "desapco", "desapc")
    && code(returnSummary, "desapco", "desapc") === code(outboundFirst, "orgapco", "orgapc");
  const isCombinedRoundTrip = tripMarkers.size > 1 || (flight.isret === true && disegIsOppositeDirection);

  // Domestic return selected with only one leg → this used to silently send rId:"" and price one leg.
  if (isReturnTrip && flight.isdomret === true && !isCombinedRoundTrip) {
    throw new Error("Domestic return: select both an onward and a return flight before fare quote");
  }

  // A separate return-leg item alone cannot be quoted as onward.
  // isret is unreliable on its own: a same-direction inbound is really a one-way leg.
  // Only refuse when there is genuinely no return-segment data to work with.
  if (flight.isret === true && !isCombinedRoundTrip && (!returnId || !returnTripId) && returnSegments.length === 0) {
    throw new Error("Bonton return fare quote requires the selected onward flight as well as the return leg");
  }

  return {
    id: flight.id,
    rId: returnId,
    sId,
    owtId: flight.tId,
    rwtId: returnTripId,
  };
}

export interface FareQuoteSelectionInput {
  sId: string;
  /** Raw Bonton item for the onward (or combined) selection. */
  onward: FareQuoteSelection;
  /** Raw Bonton item for the return leg (domestic return only). */
  returnFlight?: FareQuoteSelection | null;
  tripType?: string | null;
}

/**
 * Use this from the fare-quote controller. The UI sends:
 *   { sId, tripType, onward: <raw item or providerRef>, returnFlight: <raw item or providerRef> }
 */
export async function getFareQuoteForSelection(input: FareQuoteSelectionInput): Promise<{
  request: BontonFareQuoteRequest;
  quote: any;
  normalized: UnifiedFlight | null;
}> {
  if (!input?.sId) throw new Error("sId is required");
  if (!input?.onward) throw new Error("onward selection is required");

  const request = buildBontonFareQuoteRequest(input.onward, input.sId, {
    returnFlight: input.returnFlight ?? null,
    tripType: input.tripType ?? null,
  });
  const quote = await rawFareQuote(request);
  const payload = unwrapPayload(quote);

  let normalized: UnifiedFlight | null = null;
  try {
    normalized = normalizeBontonFareQuote(
      payload,
      `${request.id}::${request.rId || "OW"}`,
      input.onward,
      input.returnFlight ?? undefined,
    );
  } catch (e: any) {
    console.error("[fare-quote] normalize failed:", e?.message);
  }

  return { request, quote, normalized };
}

/* ------------------------------------------------------------------ */
/* SSR                                                                 */
/* ------------------------------------------------------------------ */

export async function getSeatMap(input: BontonSeatMapRequest) {
  if (!input.dId) throw new Error("dId is required");
  if (!input.pax?.length) throw new Error("pax is required");
  return rawSeatMap(input);
}

export async function getMealBaggage(input: BontonMealBaggageRequest) {
  if (!input.dId) throw new Error("dId is required");
  return rawMealBaggage(input);
}

/* ------------------------------------------------------------------ */
/* Book — validates/forwards the EXACT Bonton-named shape               */
/* (dId, pax[], gstad, gstcno, gstcn, gstno, gste, isg, email, cno, cc) */
/* ------------------------------------------------------------------ */

export async function bookFlight(input: BookInput) {
  if (!input.dId) throw new Error("dId is required (from fare-quote response)");
  if (!input.pax?.length) throw new Error("pax is required");
  if (!input.email) throw new Error("email is required");
  if (!input.cno) throw new Error("cno is required");

  const pax = input.pax.map((p, i) => sanitizePaxForBonton(p, i));
  const contact = sanitizeContactForBonton({ email: input.email, cno: input.cno, cc: input.cc });
  const hasGST = !!input.gstno?.trim();

  return rawBook({
    dId: input.dId,
    pax,
    gstno: hasGST ? input.gstno! : "",
    gstcn: hasGST ? input.gstcn || "" : "",
    gstad: hasGST ? input.gstad || "" : "",
    gste: hasGST ? input.gste || contact.email : "",
    gstcno: hasGST ? contact.cno : "",
    isg: hasGST,
    email: contact.email,
    cno: contact.cno,
    cc: contact.cc,
  });
}

/* ------------------------------------------------------------------ */
/* Retrieve / amendments                                               */
/* ------------------------------------------------------------------ */

export async function getBookingDetails(bookingCode: string) {
  if (!bookingCode) throw new Error("bookingCode is required");
  return rawRetrieve(bookingCode);
}

export async function getInitiateAmendment(bookingCode: string) {
  if (!bookingCode) throw new Error("bookingCode is required");
  return rawInitiateAmend(bookingCode);
}

export async function getAmendmentDetails(referenceCode: string) {
  if (!referenceCode) throw new Error("referenceCode is required");
  return rawRetrieveAmend(referenceCode);
}

export async function createAmendment(input: BontonCreateAmendmentRequest) {
  if (!input.bid) throw new Error("bid is required (booking id from initiate-amend)");
  if (!input.amtyp) throw new Error("amtyp is required");
  if (!input.trseg?.length) throw new Error("trseg is required");

  const trseg = input.trseg.map((t, i) => {
    if (!t.pax?.id) throw new Error(`trseg[${i}].pax.id is required`);
    return {
      seg: t.seg ?? "",
      oddt: t.oddt ?? "",
      nwdt: t.nwdt ?? "",
      pax: {
        id: t.pax.id,
        onm: t.pax.onm ?? "",
        ttl: t.pax.ttl ?? "",
        fnm: t.pax.fnm ?? "",
        lnm: t.pax.lnm ?? "",
        doc: t.pax.doc ?? {},
        iswhl: !!t.pax.iswhl,
        isml: !!t.pax.isml,
        exbg: t.pax.exbg ?? "",
      },
    };
  });

  return rawCreateAmendment({
    bid: input.bid,
    amtyp: input.amtyp,
    agrmk: input.agrmk ?? "",
    ismen: !!input.ismen,
    trseg,
  });
}

export async function acceptAmendment(referenceCode: string) {
  const code = referenceCode?.trim();
  if (!code) throw new Error("referenceCode is required (amendment reference from create-amend)");

  return rawAcceptAmendment(code);
}

export async function cancelAmendment(input: CancelAmendmentInput) {
  const referenceCode = input.referenceCode?.trim();
  if (!referenceCode) throw new Error("referenceCode is required (amendment reference from create-amend)");

  return rawCancelAmendment({
    id: referenceCode,                                  // referenceCode -> Bonton's `id`
    rjrsn: input.rjrsn?.trim() || "Cancelled by customer",
  });
}

export { isMultiCityTrip };

export async function getAirportCombo(searchFor: string) {
  if (!searchFor) throw new Error("searchFor is required");
  return rawAirportCombo(searchFor);
}