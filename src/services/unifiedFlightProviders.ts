import {
  buildBontonFareQuoteRequest,
  getFareQuote as getBontonFareQuote,
  bookFlight as bookBontonFlight,
  getSeatMap as getBontonSeatMap,
  getMealBaggage as getBontonMealBaggage,
} from "../bonton/component/flightService.js";
import {
  getFareQuote as getTboFareQuote,
  getPriceRBD as getTboPriceRBD,
  bookFlight as bookTboFlight,
  ticketFlight as ticketTboFlight,
  ticketLCC as ticketTboLCC,
  getSSR as getTboSSR,
} from "./tbo.flight.service.js";
import {
  normalizeBontonFareQuote,
  normalizeTboFlight,
  type UnifiedFlight,
  extractBontonReturnRefs,
} from "./unifiedFlightSearch.js";
import { flightRouteMargins } from "./sbtMargin.js";
import { sellingFlightResults } from "./sbtQuote.js";

export type UnifiedProviderName = "TBO" | "BONTON";

export interface UnifiedQuoteInput {
  resultId: string;
  providerContext: {
    provider: string;
    context: Record<string, unknown>;
  };
  /** Optional return-leg provider context for Bonton domestic return fare quotes. */
  returnProviderContext?: {
    provider: string;
    context: Record<string, unknown>;
  };
  session: Record<string, any>;
  workspaceId: unknown;
}

export interface UnifiedQuoteResult {
  flight: UnifiedFlight;
  quoteContext: Record<string, unknown>;
  priceChanged: boolean | null;
  netFare: Record<string, unknown> | null;
  netFareBreakdown: unknown[];
  resultIndexes: string[];
  traceIds: string[];
  sourceRef: string;
  sellingFare: number;
  isMultiCity: boolean;
}

export interface UnifiedFlightProviderAdapter {
  quote(input: UnifiedQuoteInput): Promise<UnifiedQuoteResult>;
  book(input: { providerContext: Record<string, any>; body: Record<string, any> }): Promise<UnifiedBookResult>;
  ssr(input: UnifiedSsrInput): Promise<UnifiedSsrResult>;
}

export interface UnifiedSsrInput {
  providerContext: {
    provider: string;
    context: Record<string, unknown>;
  };
  quoteContext: Record<string, unknown>;
  kind: "seat" | "meal-baggage" | "all";
  body: Record<string, any>;
}

export interface UnifiedSsrResult {
  kind: "seat" | "meal-baggage" | "all";
  data: {
    seat: unknown[];
    meals: unknown[];
    baggage: unknown[];
    providerData: any;
  };
}

const amount = (value: unknown): number => {
  const numericText = String(value ?? 0).replace(/,/g, "").match(/-?\d+(?:\.\d+)?/)?.[0] ?? "0";
  const parsed = Number(numericText);
  return Number.isFinite(parsed) ? parsed : 0;
};

function bontonSeatType(value: unknown): number {
  const type = String(value ?? "").trim().toLowerCase();
  if (type.includes("window")) return 1;
  if (type.includes("middle")) return 2;
  if (type.includes("aisle")) return 3;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function parseBontonSsrObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return {};
  const text = value.trim();
  if (!text) return {};
  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  const inner = text.startsWith("@{") && text.endsWith("}")
    ? text.slice(2, -1)
    : text;
  const parsed: Record<string, unknown> = {};
  for (const part of inner.split(";").map((entry) => entry.trim()).filter(Boolean)) {
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const key = part.slice(0, separator).trim();
    const val = part.slice(separator + 1).trim();
    parsed[key] = val;
  }
  return parsed;
}

function parseBontonSsrValue(value: unknown, depth = 0): unknown {
  if (typeof value !== "string" || depth >= 4) return value;
  const text = value.trim();
  if (!text) return value;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "string" ? parseBontonSsrValue(parsed, depth + 1) : parsed;
  } catch {}
  const parsed = parseBontonSsrObject(text);
  return Object.keys(parsed).length ? parsed : value;
}

function parseBontonSsrItems(value: unknown): any[] {
  const parsed = parseBontonSsrValue(value);
  const values = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  return values.flatMap((item) => {
    const decoded = parseBontonSsrValue(item, 1);
    if (Array.isArray(decoded)) {
      return decoded.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry));
    }
    return decoded && typeof decoded === "object" ? [decoded] : [];
  });
}

function parseBontonSeatRows(value: unknown): any[][] {
  const parsed = parseBontonSsrValue(value);
  const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === "object" ? [parsed] : [];
  return rows.map((row) => {
    const decodedRow = parseBontonSsrValue(row, 1);
    const cells = Array.isArray(decodedRow)
      ? decodedRow
      : Array.isArray((decodedRow as any)?.Seats)
        ? (decodedRow as any).Seats
        : decodedRow && typeof decodedRow === "object"
          ? [decodedRow]
          : [];
    return cells.flatMap((cell) => {
      const decodedCell = parseBontonSsrValue(cell, 2);
      if (Array.isArray(decodedCell)) {
        return decodedCell.filter((entry) => entry && typeof entry === "object" && !Array.isArray(entry));
      }
      return decodedCell && typeof decodedCell === "object" ? [decodedCell] : [];
    });
  });
}

export function normalizeBontonSsr(seat: any, mealBaggage: any) {
  const seatRoot = parseBontonSsrObject(parseBontonSsrValue(seat));
  const mealRoot = parseBontonSsrObject(parseBontonSsrValue(mealBaggage));
  const seatDetails = parseBontonSsrItems(seatRoot.dtl);
  const mealDetails = parseBontonSsrItems(mealRoot.dtl);
  const seatDynamic = seatDetails.map((detail: any, segmentIndex: number) => ({
    SegmentSeat: [{
      RowSeats: parseBontonSeatRows(detail?.smseat)
        .map((row: any[]) => ({
          Seats: row
            .filter((cell) => cell
              && cell.isempty !== true
              && String(cell.isempty ?? "").toLowerCase() !== "true"
              && String(cell.code ?? "").toLowerCase() !== "noseat")
            .map((cell) => {
              const code = String(cell.code ?? `${cell.rowno ?? ""}${cell.sno ?? ""}`).trim();
              const rowNo = String(cell.rowno ?? code.replace(/[A-Za-z]/g, ""));
              const seatNo = String(cell.sno ?? code.replace(/[0-9]/g, ""));
              return {
                Code: code,
                RowNo: rowNo,
                SeatNo: seatNo,
                SeatType: bontonSeatType(cell.seattyp),
                SeatWayType: segmentIndex + 1,
                Price: amount(cell.prc),
                Currency: String(cell.cur ?? "INR"),
                AvailablityType: Number.isFinite(Number(cell.avlt)) ? Number(cell.avlt) : 0,
                CraftType: String(cell.crftyp ?? ""),
                Compartment: Number(cell.comp) || 0,
                Deck: Number(cell.deck) || 0,
                AirlineCode: String(detail.airco ?? ""),
                FlightNumber: String(detail.fltno ?? ""),
                Origin: String(detail.frapc ?? ""),
                Destination: String(detail.toapc ?? ""),
              };
            })
            .filter((cell) => cell.Code !== ""),
        })),
    }],
  }));
  const mealDetailsBySegment = mealDetails
    .map((detail: any, detailIndex: number) => ({ detail, detailIndex }))
    .filter(({ detail }: any) => {
      const type = String(detail?.typ ?? "").toLowerCase();
      return type.includes("meal") || (!type.includes("baggage") && Array.isArray(detail?.mel));
    });
  const baggageDetailsBySegment = mealDetails
    .map((detail: any, detailIndex: number) => ({ detail, detailIndex }))
    .filter(({ detail }: any) => {
      const type = String(detail?.typ ?? "").toLowerCase();
      return type.includes("baggage") || (Array.isArray(detail?.ssrl) && detail.ssrl.length > 0);
    });
  return {
    seat: seatDynamic,
    meals: mealDetailsBySegment.map(({ detail, detailIndex }: any) =>
      parseBontonSsrItems(detail?.mel).map((meal: any) => ({
        ...meal,
        Code: String(meal.code ?? meal.Code ?? ""),
        Description: String(meal.des ?? meal.Description ?? ""),
        AirlineDescription: String(meal.disnm ?? meal.AirlineDescription ?? ""),
        Price: amount(meal.amt ?? meal.Price),
        Currency: String(meal.cur ?? meal.Currency ?? "INR"),
        WayType: detailIndex + 1,
        Origin: String(detail.frapc ?? ""),
        Destination: String(detail.toapc ?? ""),
      })),
    ),
    baggage: baggageDetailsBySegment.map(({ detail, detailIndex }: any) =>
      parseBontonSsrItems(detail?.ssrl?.length ? detail.ssrl : detail?.mel).map((item: any) => ({
        ...item,
        Code: String(item.code ?? item.Code ?? item.id ?? ""),
        Description: String(item.des ?? item.disnm ?? item.Description ?? item.name ?? ""),
        Weight: String(item.weight ?? item.wgt ?? item.qty ?? item.Weight ?? ""),
        Price: amount(item.amt ?? item.prc ?? item.Price),
        Currency: String(item.cur ?? item.Currency ?? "INR"),
        WayType: detailIndex + 1,
        Origin: String(detail.frapc ?? ""),
        Destination: String(detail.toapc ?? ""),
      })),
    ),
    providerData: { seat, mealBaggage },
  };
}

function normalizeTboSsr(raw: any) {
  const response = raw?.Response?.Response ?? raw?.Response ?? raw ?? {};
  return {
    seat: Array.isArray(response.SeatDynamic) ? response.SeatDynamic : [],
    meals: Array.isArray(response.MealDynamic) ? response.MealDynamic : [],
    baggage: Array.isArray(response.Baggage)
      ? response.Baggage
      : Array.isArray(response.SSR_Baggage)
        ? response.SSR_Baggage
        : [],
    providerData: raw,
  };
}

export interface UnifiedBookResult {
  ok: boolean;
  data: any;
  code?: string;
  message?: string;
  operation: "book" | "ticket" | "ticket-lcc" | "ticket-and-book";
}

export class UnsupportedUnifiedProviderError extends Error {
  constructor(provider: string) {
    super(`Unsupported flight provider: ${provider}`);
    this.name = "UnsupportedUnifiedProviderError";
  }
}

export function resolveTboUnifiedOperation(input: {
  operation?: unknown;
  isLCC?: unknown;
}): "book" | "ticket" | "ticket-lcc" | "ticket-and-book" {
  const requested = String(input.operation || "").trim().toLowerCase();
  if (requested === "ticket") return "ticket";
  if (requested === "ticket-lcc") return "ticket-lcc";
  if (requested === "ticket-and-book") return "ticket-and-book";
  return input.isLCC === true ? "ticket-lcc" : "book";
}

function normalizeBontonPax(input: Record<string, any>): Record<string, any> {
  if (input.pxt) return input;
  const paxType = Number(input.PaxType ?? input.paxType ?? 1);
  const dob = String(input.DateOfBirth ?? input.dob ?? input.DOB ?? "");
  return {
    ttl: String(input.Title ?? input.title ?? input.ttl ?? "Mr"),
    fn: String(input.FirstName ?? input.fn ?? input.firstName ?? ""),
    ln: String(input.LastName ?? input.ln ?? input.lastName ?? ""),
    pxt: paxType === 3 ? "Infant" : paxType === 2 ? "Child" : "Adult",
    dob,
    pno: input.PassportNo ?? input.pno ?? "",
    panc: input.PAN ?? input.panc ?? "",
    pexp: input.PassportExp ?? input.PassportExpiry ?? input.pexp ?? "",
    pcn: input.PassportIssueCountry ?? input.pcn ?? "",
    nat: input.Nationality ?? input.nat ?? "IN",
  };
}

const providerAdapters: Partial<Record<UnifiedProviderName, UnifiedFlightProviderAdapter>> = {
  BONTON: {
    async quote(input) {
      const selectedFlight = input.providerContext.context?.flight as any;
      const sId = String(input.providerContext.context?.sId ?? "");
      const tripType = String(input.providerContext.context?.tripType ?? "");
      if (!selectedFlight?.id || !selectedFlight?.tId || !sId) {
        throw new Error("Bonton fare-quote context is incomplete.");
      }

      let returnFlight: { id: string; tId: string; isret?: boolean; isdomret?: boolean } | null = null;
      let effectiveFlight = selectedFlight;
      let effectiveSelectedReturn: any = undefined;

      if (input.returnProviderContext) {
        const returnFlightRaw = input.returnProviderContext.context?.flight as any;
        if (returnFlightRaw?.id && returnFlightRaw?.tId) {
          returnFlight = {
            id: returnFlightRaw.id,
            tId: returnFlightRaw.tId,
            isret: returnFlightRaw.isret === true,
            isdomret: returnFlightRaw.isdomret === true,
          };
        }
      }

      // Bonton domestic return: auto-pair opposite legs from the session's stored
      // provider contexts when no explicit return context was supplied (e.g. the UI
      // only sent resultId without returnResultId).
      // tripType comes from the Bonton API response and may not always be exactly
      // "RETURN", so also trust isReturn (derived from the search request's returnDate).
      // If the selected flight itself is a return leg (isret === true), always attempt
      // auto-pairing regardless of trip type, since a return leg cannot be quoted alone.
      const isReturnTrip =
        String(tripType).toUpperCase() === "RETURN" ||
        input.providerContext.context?.isReturn === true;
      const selectedIsRet = String(selectedFlight?.isret) === "true";

      if (!returnFlight && (isReturnTrip || selectedIsRet)) {
        const allContexts = (input.session?.providerContexts ?? []) as any[];
        const selectedIsRet = String(selectedFlight?.isret) === "true";

        const bontonContexts = allContexts.filter((entry: any) => entry.provider === "BONTON");
        const { rId: selectedRId, rwtId: selectedRwtId } = extractBontonReturnRefs(selectedFlight);
        console.log("[bonton/quote] auto-pairing", {
          tripType,
          isReturn: input.providerContext.context?.isReturn,
          selectedFlightId: selectedFlight?.id,
          selectedIsRet,
          selectedRId,
          selectedRwtId,
          bontonContextCount: bontonContexts.length,
        });

        const getFlightDir = (f: any) => {
          const firstSeg = Array.isArray(f?.fltseg) ? f.fltseg[0] : null;
          return {
            org: String(firstSeg?.orgapco ?? firstSeg?.orgapc ?? f?.org ?? "").toUpperCase().trim(),
            des: String(firstSeg?.desapco ?? firstSeg?.desapc ?? f?.des ?? "").toUpperCase().trim(),
          };
        };

        const selectedDir = getFlightDir(selectedFlight);

        // Bonton explicitly links an onward item to its return via rId/rwtId.
        // Match that first so auto-pairing returns the flight actually paired
        // with the selected onward rather than any opposite-direction leg.
        // extractBontonReturnRefs checks the same field-name fallbacks used by
        // buildBontonFareQuoteRequest (rid, retId, returnId, disseg segments, ...).
        let pairingContext: any = null;

        if (selectedRId || selectedRwtId) {
          pairingContext = bontonContexts.find((entry: any) => {
            const f = entry.context?.flight;
            if (!f?.id || !f?.tId) return false;
            if (String(f.id) === String(selectedFlight.id) && String(f.tId) === String(selectedFlight.tId)) return false;
            if (selectedRId && String(f.id) === selectedRId) return true;
            if (selectedRwtId && String(f.tId) === selectedRwtId) return true;
            return false;
          });
          console.log("[bonton/quote] auto-pairing (rId/rwtId match)", { pairingFound: !!pairingContext });
        }

        // Fallback: opposite isret flag or opposite direction when Bonton does
        // not set rId/rwtId or isret consistently across onward/return legs.
        if (!pairingContext) {
          pairingContext = bontonContexts.find((entry: any) => {
            const f = entry.context?.flight;
            if (!f?.id || !f?.tId) return false;
            if (String(f.id) === String(selectedFlight.id) && String(f.tId) === String(selectedFlight.tId)) return false;

            if (String(f.isret) === "true" !== selectedIsRet) return true;

            const candDir = getFlightDir(f);
            if (selectedDir.org && selectedDir.des && candDir.org && candDir.des) {
              return selectedDir.org === candDir.des && selectedDir.des === candDir.org;
            }

            return false;
          });
        }

        console.log("[bonton/quote] auto-pairing result", {
          pairingFound: !!pairingContext,
          pairingFlightId: pairingContext?.context?.flight?.id,
          pairingIsret: pairingContext?.context?.flight?.isret,
        });

        if (pairingContext?.context?.flight?.id && pairingContext.context.flight.tId) {
          if (selectedIsRet) {
            // Selected flight is a return leg; the paired flight is the onward leg.
            effectiveSelectedReturn = selectedFlight;
            effectiveFlight = pairingContext.context.flight;
            returnFlight = {
              id: selectedFlight.id,
              tId: selectedFlight.tId,
              isret: true,
              isdomret: String(selectedFlight.isdomret) === "true",
            };
          } else {
            // Selected flight is onward; the paired flight is the return leg.
            returnFlight = {
              id: pairingContext.context.flight.id,
              tId: pairingContext.context.flight.tId,
              isret: true,
              isdomret: String(pairingContext.context.flight.isdomret) === "true",
            };
          }
        }
      }

      const rawQuote: any = await getBontonFareQuote(
        buildBontonFareQuoteRequest(effectiveFlight, sId, {
          returnFlight,
          tripType,
        }),
      );
      const flight = normalizeBontonFareQuote(rawQuote, input.resultId, effectiveFlight, effectiveSelectedReturn);
      if (rawQuote?.err || !rawQuote?.dId || flight.payableAmount == null || !flight.currency) {
        throw new Error("Bonton did not return a complete fare quote.");
      }
      const searchedPrice = selectedFlight.salpr == null || selectedFlight.salpr === ""
        ? Number.NaN
        : Number(selectedFlight.salpr);

      return {
        flight,
        quoteContext: {
          detailId: String(rawQuote.dId),
          payableAmount: flight.payableAmount,
          currency: flight.currency,
        },
        priceChanged: Number.isFinite(searchedPrice)
          ? Math.round(searchedPrice) !== Math.round(flight.payableAmount)
          : null,
        netFare: rawQuote,
        netFareBreakdown: Array.isArray(rawQuote?.far) ? rawQuote.far : [],
        resultIndexes: [String(rawQuote.dId)],
        traceIds: [sId].filter(Boolean),
        sourceRef: String(rawQuote.dId),
        sellingFare: flight.payableAmount,
        isMultiCity: false,
      };
    },

    async book(input) {
      const data = await bookBontonFlight({
        dId: String(input.body.dId ?? input.body.detailId ?? ""),
        pax: (Array.isArray(input.body.pax) ? input.body.pax : input.body.Passengers ?? [])
          .map(normalizeBontonPax),
        gstad: input.body.gstad,
        gstcno: input.body.gstcno,
        gstcn: input.body.gstcn,
        gstno: input.body.gstno,
        gste: input.body.gste,
        isg: input.body.isg,
        email: String(input.body.email ?? ""),
        cno: String(input.body.cno ?? ""),
        cc: input.body.cc,
      });
      return {
        ok: !!data.status,
        data,
        code: data.code,
        message: data.reason,
        operation: "book",
      };
    },
    async ssr(input) {
      const detailId = String(input.quoteContext.detailId || input.body.dId || "");
      if (!detailId) throw new Error("Bonton fare detail id is missing.");
      if (input.kind === "meal-baggage") {
        const mealBaggage = await getBontonMealBaggage({ dId: detailId });
        return {
          kind: "meal-baggage",
          data: normalizeBontonSsr(null, mealBaggage),
        };
      }

      const pax = Array.isArray(input.body.pax)
        ? input.body.pax
        : Array.isArray(input.body.Passengers)
          ? input.body.Passengers.map((passenger: any, index: number) => ({
              pid: index + 1,
              title: passenger?.Title || passenger?.ttl || "Mr",
              fn: passenger?.FirstName || passenger?.fn || "",
              ln: passenger?.LastName || passenger?.ln || "",
            }))
          : [];
      if (input.kind === "seat") {
        if (!pax.length) throw new Error("Seat map passengers are required.");
        const seat = await getBontonSeatMap({ dId: detailId, pax });
        return {
          kind: "seat",
          data: normalizeBontonSsr(seat, null),
        };
      }
      const [seat, mealBaggage] = await Promise.all([
        pax.length ? getBontonSeatMap({ dId: detailId, pax }) : Promise.resolve(null),
        getBontonMealBaggage({ dId: detailId }),
      ]);
      return { kind: "all", data: normalizeBontonSsr(seat, mealBaggage) };
    },
  },

  TBO: {
    async quote(input) {
      const ctx = (input.providerContext.context ?? {}) as {
        traceId?: unknown;
        resultIndex?: unknown;
        airSearchResult?: unknown;
        source?: unknown;
        isRefundable?: unknown;
        airlineRemark?: unknown;
        isLCC?: unknown;
        adults?: unknown;
        children?: unknown;
        infants?: unknown;
      };
      const traceId = String(ctx.traceId ?? "");
      const resultIndex = String(ctx.resultIndex ?? "");
      const airSearchResult = Array.isArray(ctx.airSearchResult) ? ctx.airSearchResult : [];
      const source = Number(ctx.source ?? 0);
      const isRefundable = ctx.isRefundable === true;
      const airlineRemark = String(ctx.airlineRemark ?? "");
      const isLCC = ctx.isLCC === true;
      const adultCount = Number(ctx.adults ?? 1);
      const childCount = Number(ctx.children ?? 0);
      const infantCount = Number(ctx.infants ?? 0);

      if (!traceId || !resultIndex || airSearchResult.length === 0) {
        throw new Error("TBO fare-quote context is incomplete.");
      }

      const pricedRBD: any = await getTboPriceRBD({
        TraceId: traceId,
        AdultCount: adultCount,
        ChildCount: childCount,
        InfantCount: infantCount,
        AirSearchResult: [{
          ResultIndex: resultIndex,
          Source: source,
          IsLCC: isLCC,
          IsRefundable: isRefundable,
          AirlineRemark: airlineRemark,
          Segments: airSearchResult,
        }],
      });

      const pricedResults = pricedRBD?.Response?.Results;
      const pricedCandidates = Array.isArray(pricedResults)
        ? pricedResults.flat(Infinity).filter(Boolean)
        : pricedResults ? [pricedResults] : [];
      const pricedFlight = pricedCandidates.find((c: any) => String(c?.ResultIndex ?? "") === resultIndex)
        ?? pricedCandidates[0];
      const pricedResultIndex = String(pricedFlight?.ResultIndex ?? resultIndex);

      const rawQuote: any = await getTboFareQuote({ TraceId: traceId, ResultIndex: pricedResultIndex });
      const providerResults = rawQuote?.Response?.Results;
      const candidates = Array.isArray(providerResults)
        ? providerResults.flat(Infinity).filter(Boolean)
        : providerResults ? [providerResults] : [];
      const netFlight = candidates.find((candidate: any) => String(candidate?.ResultIndex ?? "") === pricedResultIndex)
        ?? candidates[0];
      if (!netFlight?.Fare) {
        throw new Error("TBO did not return a complete fare quote.");
      }

      const margins = await flightRouteMargins(input.workspaceId);
      const customerFlight: any = sellingFlightResults(netFlight, margins);
      const flight = normalizeTboFlight(customerFlight, input.resultId);
      if (flight.payableAmount == null || !flight.currency) {
        throw new Error("TBO did not return a complete customer fare.");
      }

      return {
        flight,
        quoteContext: {
          traceId,
          resultIndex: pricedResultIndex,
          netFare: netFlight.Fare,
          netFareBreakdown: Array.isArray(netFlight.FareBreakdown) ? netFlight.FareBreakdown : [],
          payableAmount: flight.payableAmount,
          currency: flight.currency,
          isPassportFullDetailRequired: netFlight.IsPassportFullDetailRequiredAtBook === true,
          isPassportRequiredAtBook: netFlight.IsPassportRequiredAtBook === true,
          isPassportRequiredAtTicket: netFlight.IsPassportRequiredAtTicket === true,
          isPanRequiredAtBook: netFlight.IsPanRequiredAtBook === true,
          isPanRequiredAtTicket: netFlight.IsPanRequiredAtTicket === true,
          isSeatMandatory: netFlight.isseatmandatory === true,
          isMealMandatory: netFlight.ismealmandatory === true,
          corporateBookingAllowed: providerResults?.CorporateBookingAllowed === true,
        },
        priceChanged: typeof netFlight.IsPriceChanged === "boolean" ? netFlight.IsPriceChanged : null,
        netFare: netFlight.Fare,
        netFareBreakdown: Array.isArray(netFlight.FareBreakdown) ? netFlight.FareBreakdown : [],
        resultIndexes: [String(netFlight.ResultIndex || pricedResultIndex)].filter(Boolean),
        traceIds: [traceId, String(rawQuote?.Response?.TraceId || "")].filter(Boolean),
        sourceRef: `${traceId}:${netFlight.ResultIndex || pricedResultIndex}`,
        sellingFare: flight.payableAmount,
        isMultiCity: false,
      };
    },

    async book(input) {
      const operation = resolveTboUnifiedOperation({
        operation: input.body.operation,
        isLCC: input.body.isLCC,
      });
      if (operation === "ticket") {
        const data: any = await ticketTboFlight({
          TraceId: String(input.body.TraceId ?? ""),
          PNR: String(input.body.PNR ?? ""),
          BookingId: Number(input.body.BookingId ?? 0),
          acceptPriceChange: false,
        });
        const status = data?.Response?.ResponseStatus ?? data?.Status;
        return {
          ok: status === undefined || status === 1,
          data,
          operation,
        };
      }
      if (operation === "ticket-lcc") {
        const data: any = await ticketTboLCC({
          TraceId: String(input.body.TraceId ?? ""),
          ResultIndex: String(input.body.ResultIndex ?? ""),
          Passengers: input.body.Passengers,
          acceptPriceChange: false,
          isNDC: input.body.isNDC,
          isInternational: input.body.isInternational,
          airlineCode: input.body.airlineCode,
          destinationCode: input.body.destinationCode,
          Segments: input.body.Segments,
          FreeBaggage: input.body.FreeBaggage,
          IsGSTMandatory: input.body.IsGSTMandatory,
          GSTCompanyInfo: input.body.GSTCompanyInfo,
          isCorporate: input.body.isCorporate,
          corporatePAN: input.body.corporatePAN,
        });
        const status = data?.Response?.ResponseStatus ?? data?.Status;
        return {
          ok: status === undefined || status === 1,
          data,
          operation,
        };
      }
      if (operation === "ticket-and-book") {
        const isLCC = input.body.IsLCC === true;

        if (isLCC) {
          // LCC NDC: use ticketLCC (single call does both ticket and book)
          const ticketData: any = await ticketTboLCC({
            TraceId: String(input.body.TraceId ?? ""),
            ResultIndex: String(input.body.ResultIndex ?? ""),
            Passengers: input.body.Passengers,
            IsPriceChangeAccepted: true,
            acceptPriceChange: false,
            isNDC: true,
            isInternational: input.body.isInternational,
            airlineCode: input.body.airlineCode,
            destinationCode: input.body.destinationCode,
            Segments: input.body.Segments,
            FreeBaggage: input.body.FreeBaggage,
            IsGSTMandatory: input.body.IsGSTMandatory,
            GSTCompanyInfo: input.body.GSTCompanyInfo,
            isCorporate: input.body.isCorporate,
            corporatePAN: input.body.corporatePAN,
          });
          const ticketStatus = ticketData?.Response?.ResponseStatus ?? ticketData?.Status;
          return {
            ok: ticketStatus === undefined || ticketStatus === 1,
            data: ticketData,
            operation,
          };
        }

        // GDS NDC: bookFlight (with ResultIndex) → ticketFlight (with PNR/BookingId)
        const bookData: any = await bookTboFlight({
          TraceId: String(input.body.TraceId ?? ""),
          ResultIndex: String(input.body.ResultIndex ?? ""),
          Passengers: input.body.Passengers,
          isNDC: true,
          isPassportFullDetailRequired: input.body.isPassportFullDetailRequired,
          airlineCode: input.body.airlineCode,
          destinationCode: input.body.destinationCode,
          IsGSTMandatory: input.body.IsGSTMandatory,
          GSTCompanyInfo: input.body.GSTCompanyInfo,
          isCorporate: input.body.isCorporate,
          corporatePAN: input.body.corporatePAN,
        });
        const bookStatus = bookData?.Response?.ResponseStatus ?? bookData?.Status;
        if (bookStatus !== undefined && bookStatus !== 1) {
          return {
            ok: false,
            data: bookData,
            operation,
          };
        }

        // Extract PNR/BookingId from book response
        const inner = bookData?.Response?.Response;
        const pnr = String(inner?.PNR ?? "");
        const bookingId = Number(inner?.BookingId ?? 0);
        if (!pnr || !bookingId) {
          return {
            ok: false,
            data: { ...bookData, error: "Book succeeded but PNR/BookingId missing for ticketing" },
            operation,
          };
        }

        // Then ticket the booking
        const ticketData: any = await ticketTboFlight({
          TraceId: String(input.body.TraceId ?? ""),
          PNR: pnr,
          BookingId: bookingId,
          acceptPriceChange: false,
        });
        const ticketStatus = ticketData?.Response?.ResponseStatus ?? ticketData?.Status;
        return {
          ok: ticketStatus === undefined || ticketStatus === 1,
          data: { book: bookData, ticket: ticketData },
          operation,
        };
      }
      const data: any = await bookTboFlight({
        TraceId: String(input.body.TraceId ?? ""),
        ResultIndex: String(input.body.ResultIndex ?? ""),
        Passengers: input.body.Passengers,
        isNDC: input.body.IsNDC === true || input.body.isNDC === true,
        isPassportFullDetailRequired: input.body.isPassportFullDetailRequired,
        airlineCode: input.body.airlineCode,
        destinationCode: input.body.destinationCode,
        IsGSTMandatory: input.body.IsGSTMandatory,
        GSTCompanyInfo: input.body.GSTCompanyInfo,
        isCorporate: input.body.isCorporate,
        corporatePAN: input.body.corporatePAN,
      });
      const status = data?.Response?.ResponseStatus ?? data?.Status;
      return {
        ok: status === undefined || status === 1,
        data,
        operation,
      };
    },
    async ssr(input) {
      const traceId = String(input.quoteContext.traceId || input.body.TraceId || "");
      const resultIndex = String(input.quoteContext.resultIndex || input.body.ResultIndex || "");
      if (!traceId || !resultIndex) throw new Error("TBO fare quote context is incomplete.");
      const data = await getTboSSR({ TraceId: traceId, ResultIndex: resultIndex });
      return {
        kind: input.kind === "seat" ? "seat" : input.kind,
        data: normalizeTboSsr(data),
      };
    },
  },
};

export function getUnifiedFlightProviderAdapter(provider: string): UnifiedFlightProviderAdapter {
  const adapter = providerAdapters[String(provider).trim().toUpperCase() as UnifiedProviderName];
  if (!adapter) throw new UnsupportedUnifiedProviderError(provider);
  return adapter;
}

export function hasUnifiedFlightProvider(provider: string): boolean {
  return !!providerAdapters[String(provider).trim().toUpperCase() as UnifiedProviderName];
}
