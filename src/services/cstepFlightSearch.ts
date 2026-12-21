// apps/backend/src/services/cstepFlightSearch.ts
//
// CSTEP flight-options loop — the Desk's one-way search for one direction
// (see cstepFlightOptions.ts). Its own module because it loads the TBO /
// Bonton / SBT pricing modules (and with them the SBT models): routes/cstep.ts
// imports it lazily, only when a search runs.
import { searchFlights } from "./tbo.flight.service.js";
import { searchBontonOneWay } from "./bonton/bontonFlights.js";
import { supplierOnFor } from "./flightSuppliers/settings.js";
import { flightRouteMargins } from "./sbtMargin.js";
import { sellingFlightResults } from "./sbtQuote.js";
import { addPgToSelling, bontonPgByResultIndex } from "./sbtFlightBalancer.js";
import logger from "../utils/logger.js";
import { compactMiniRules, optionFromTboResult, signOption, type FlightDirection, type FlightOptionInput, type SignedFlightOption } from "./cstepFlightOptions.js";

/**
 * Mock only (TBO_ENV=mock): the bundled mock has one fare per flight; a real
 * search often returns one flight at several fares (fare families). Add a
 * second, dearer fare for the first mock flight so a dev / QC run shows it.
 */
function withMockFareFamily(list: AnyObj[]): AnyObj[] {
  if (!list.length) return list;
  // A real fare family differs in its terms, not only its price: the saver
  // fare is non-refundable with less baggage, the flexi one refundable.
  const f: AnyObj = { ...list[0], IsRefundable: false, FareClassification: { Type: "Saver" } };
  const up = (n: unknown) => (Number(n) > 0 ? Number(n) + 1200 : n);
  const bags = (segs: any) => (Array.isArray(segs) ? segs.map((leg: any) => (Array.isArray(leg) ? leg.map((s: AnyObj) => ({ ...s, Baggage: "20 Kg" })) : { ...leg, Baggage: "20 Kg" })) : segs);
  const flexi = {
    ...f,
    ResultIndex: `${f.ResultIndex}-FLEXI`,
    IsRefundable: true,
    FareClassification: { Type: "Flexi" },
    Segments: bags(f.Segments),
    Fare: { ...f.Fare, BaseFare: up(f.Fare?.BaseFare), PublishedFare: up(f.Fare?.PublishedFare), OfferedFare: up(f.Fare?.OfferedFare), TotalFare: up(f.Fare?.TotalFare) },
  };
  return [f, ...list.slice(1), flexi];
}

type AnyObj = Record<string, any>;

const SEARCH_TIMEOUT_MS = () => Number(process.env.CSTEP_FLIGHT_SEARCH_TIMEOUT_MS) || 30_000;
/** How many results per supplier the Desk gets to pick from. */
const RESULTS_CAP = 60;

/* ── search ──────────────────────────────────────────────────────────── */

export interface CstepFlightSearchInput {
  direction: FlightDirection;
  origin: string; // IATA
  destination: string; // IATA
  date: string; // YYYY-MM-DD
  cabinClass?: number; // TBO code, 2 = economy
}

type SupplierStatus = "OK" | "OFF" | "ERROR" | "TIMEOUT";
type SupplierRun = { list: AnyObj[]; status: SupplierStatus; message?: string; traceId?: string };

export interface CstepFlightSearchResult {
  results: SignedFlightOption[];
  /** Per supplier: how many results, or why none (message: the reason, e.g. the supplier's own error text). */
  suppliers: Array<{ source: "TBO" | "BONTON"; status: SupplierStatus; count: number; message?: string }>;
  /** A supplier that is on did not answer (ERROR / TIMEOUT): the results are not the full market. */
  partial: boolean;
}

class Timeout extends Error {}
function withTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => {
        onTimeout?.();
        reject(new Timeout());
      }, ms);
    }),
  ]);
}

// By departure; one flight's several fares together, cheapest first.
const byDeparture = (a: FlightOptionInput, b: FlightOptionInput) =>
  `${a.date || ""}${a.depTime || ""}`.localeCompare(`${b.date || ""}${b.depTime || ""}`) ||
  String(a.flightNo).localeCompare(String(b.flightNo)) ||
  (a.fare ?? Infinity) - (b.fare ?? Infinity);

/**
 * One direction's search. `req` is the Desk's own request (Bonton scopes its
 * stored offers to the caller, as in SBT). Never throws for a supplier
 * failure — that supplier simply reports ERROR / TIMEOUT.
 */
export async function searchCstepFlights(req: AnyObj, caseId: string, input: CstepFlightSearchInput): Promise<CstepFlightSearchResult> {
  const workspaceId = req.workspaceObjectId;
  const cabinClass = Number(input.cabinClass) || 2;
  const base = { origin: input.origin, destination: input.destination, departDate: input.date };

  const finish = (raw: Array<{ source: "TBO" | "BONTON"; list: AnyObj[]; traceId?: string }>, suppliers: CstepFlightSearchResult["suppliers"]) => {
    const results: SignedFlightOption[] = [];
    for (const { source, list, traceId } of raw) {
      for (const r of list.slice(0, RESULTS_CAP)) {
        const o = optionFromTboResult(r, input.direction);
        // Sealed with the result: what its fare rules are read from, on demand.
        const from = { traceId, resultIndex: r?.ResultIndex ? String(r.ResultIndex) : undefined, mini: compactMiniRules(r?.MiniFareRules) };
        if (o) results.push(signOption(o, caseId, source, from));
      }
    }
    results.sort(byDeparture);
    return { results, suppliers, partial: suppliers.some((s) => s.status === "ERROR" || s.status === "TIMEOUT") };
  };

  // Every fare the Desk sees is the workspace's SELLING fare — the same
  // percent SBT prices with (services/sbtMargin.ts: override, else default;
  // OFF → 0; −10%..+50%), per result by its route (domestic/international).
  // That fare is what gets signed, sent, acknowledged and pre-filled.
  const margins = await flightRouteMargins(workspaceId);

  // Same switch as the SBT route: TBO_ENV=mock answers from the bundled mock search.
  if (process.env.TBO_ENV === "mock") {
    const { mockFlightSearch } = await import("../data/mock-flights.js");
    // The bundled mock is one fixed route and day; stamp it with the searched
    // ones so a dev / QC run reads like a real search. Mock only. Priced
    // exactly as a live TBO answer is.
    const net = withMockFareFamily(flatResults((mockFlightSearch as AnyObj)?.Response?.Results).map((r) => mockOnRoute(r, input)));
    const list = flatResults(sellingFlightResults(net, margins));
    return finish([{ source: "TBO", list, traceId: String((mockFlightSearch as AnyObj)?.Response?.TraceId || "") || undefined }], [{ source: "TBO", status: "OK", count: list.length }, { source: "BONTON", status: "OFF", count: 0 }]);
  }

  const [tboOn, bontonOn] = await Promise.all([supplierOnFor("TBO", workspaceId), supplierOnFor("BONTON", workspaceId)]);
  const ms = SEARCH_TIMEOUT_MS();

  const tbo = async (): Promise<SupplierRun> => {
    if (!tboOn) return { list: [], status: "OFF" };
    try {
      const res: AnyObj = await withTimeout(searchFlights({ ...base, adults: 1, cabinClass, JourneyType: 1 }), ms);
      const resp = res?.Response;
      const status = resp?.ResponseStatus ?? resp?.Status;
      const raw = flatResults(resp?.Results);
      const message = String(resp?.Error?.ErrorMessage ?? "").trim();
      if (!resp || (status !== undefined && status !== 1)) {
        // As the SBT search: results that came with a non-success status are
        // still shown; "no result" is an honest empty answer, not a failure.
        if (raw.length) {
          logger.warn("[CSTEP flight options] TBO returned results with a non-success status", { status, errCode: resp?.Error?.ErrorCode });
        } else if (/no\s*result/i.test(message)) {
          return { list: [], status: "OK" };
        } else {
          logger.warn("[CSTEP flight options] TBO search failed", { status, errCode: resp?.Error?.ErrorCode, errMsg: message, route: `${base.origin}-${base.destination}`, date: base.departDate });
          return { list: [], status: "ERROR", message: message || "The supplier did not answer the search" };
        }
      }
      return { list: flatResults(sellingFlightResults(raw, margins)), status: "OK", traceId: resp?.TraceId ? String(resp.TraceId) : undefined };
    } catch (err: any) {
      const timedOut = err instanceof Timeout;
      if (!timedOut) logger.warn("[CSTEP flight options] TBO search failed", { error: err?.message });
      return { list: [], status: timedOut ? "TIMEOUT" : "ERROR", message: timedOut ? "No answer in time" : "The supplier could not be reached" };
    }
  };

  const bonton = async (): Promise<SupplierRun> => {
    if (!bontonOn) return { list: [], status: "OFF" };
    const stop = new AbortController();
    try {
      const net = await withTimeout(
        searchBontonOneWay(req, { ...base, adults: 1, children: 0, infants: 0, cabinClass }, stop.signal),
        ms,
        () => stop.abort(),
      );
      // Bonton answers in TBO's shape at NET: the same margin as TBO's, plus
      // its payment-gateway charge on the selling fare — exactly as the SBT
      // search prices a Bonton result (bontonPgByResultIndex / addPgToSelling).
      const flat = flatResults(net);
      const pg = bontonPgByResultIndex([flat]);
      return { list: flatResults(addPgToSelling(sellingFlightResults(flat, margins), pg)), status: "OK" };
    } catch (err: any) {
      const timedOut = err instanceof Timeout;
      if (!timedOut) logger.warn("[CSTEP flight options] Bonton search failed", { error: err?.message });
      return { list: [], status: timedOut ? "TIMEOUT" : "ERROR", message: timedOut ? "No answer in time" : "The supplier could not be reached" };
    }
  };

  const [t, b] = await Promise.all([tbo(), bonton()]);
  return finish(
    [
      { source: "TBO", list: t.list, traceId: t.traceId },
      { source: "BONTON", list: b.list },
    ],
    [
      { source: "TBO", status: t.status, count: Math.min(t.list.length, RESULTS_CAP), ...(t.message ? { message: t.message } : {}) },
      { source: "BONTON", status: b.status, count: Math.min(b.list.length, RESULTS_CAP), ...(b.message ? { message: b.message } : {}) },
    ],
  );
}

function mockOnRoute(r: AnyObj, input: CstepFlightSearchInput): AnyObj {
  const restamp = (iso: unknown) => String(iso || "").replace(/^\d{4}-\d{2}-\d{2}/, input.date);
  const seg = (s: AnyObj) => ({
    ...s,
    Origin: { ...s.Origin, DepTime: restamp(s.Origin?.DepTime), Airport: { ...s.Origin?.Airport, AirportCode: input.origin, CityName: input.origin } },
    Destination: { ...s.Destination, ArrTime: restamp(s.Destination?.ArrTime), Airport: { ...s.Destination?.Airport, AirportCode: input.destination, CityName: input.destination } },
  });
  return { ...r, Segments: (r.Segments || []).map((leg: any) => (Array.isArray(leg) ? leg.map(seg) : seg(leg))) };
}

function flatResults(x: unknown): AnyObj[] {
  return Array.isArray(x) ? (x as any[]).flatMap((i) => (Array.isArray(i) ? i : [i])).filter((i) => i && typeof i === "object") : [];
}

