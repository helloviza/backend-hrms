// apps/backend/src/component/flight/unifiedFlightSearch.ts

export type FlightProvider = "TBO" | "BONTON" | (string & {});
export type ProviderFailureCode = "CONFIGURATION_MISSING" | "PROVIDER_UNAVAILABLE";
export type UnifiedProviderBalances = Partial<Record<FlightProvider, number | null>>;
export type UnifiedCabinName = "Economy" | "Premium Economy" | "Business" | "First";

/**
 * ONWARD     – outbound leg (left column of a domestic return)
 * RETURN     – separate return leg (right column of a domestic return)
 * ROUND_TRIP – a single item that already contains both directions (international / special return)
 */
export type FlightLeg = "ONWARD" | "RETURN" | "ROUND_TRIP";
export const FLIGHT_LEGS: readonly FlightLeg[] = ["ONWARD", "RETURN", "ROUND_TRIP"];

export interface UnifiedCabinClass {
  tbo: number;
  bonton: UnifiedCabinName;
}

const unifiedCabinClasses: Record<string, UnifiedCabinClass> = {
  "1": { tbo: 1, bonton: "Economy" },
  "all": { tbo: 1, bonton: "Economy" },
  "all classes": { tbo: 1, bonton: "Economy" },
  "2": { tbo: 2, bonton: "Economy" },
  economy: { tbo: 2, bonton: "Economy" },
  "3": { tbo: 3, bonton: "Premium Economy" },
  "premium economy": { tbo: 3, bonton: "Premium Economy" },
  premiumeconomy: { tbo: 3, bonton: "Premium Economy" },
  "4": { tbo: 4, bonton: "Business" },
  business: { tbo: 4, bonton: "Business" },
  "6": { tbo: 6, bonton: "First" },
  first: { tbo: 6, bonton: "First" },
  "first class": { tbo: 6, bonton: "First" },
};

export function resolveUnifiedCabinClass(value: unknown): UnifiedCabinClass | null {
  const key = String(value ?? "2").trim().toLowerCase();
  return unifiedCabinClasses[key] ?? null;
}

export function classifyBontonFailure(error: unknown): ProviderFailureCode {
  const message = error instanceof Error ? error.message : "";
  return /^BONTON_(AUTH_BASE_URL|FLIGHT_BASE_URL|API_KEY|SECRET_KEY) is not configured$/.test(message)
    ? "CONFIGURATION_MISSING"
    : "PROVIDER_UNAVAILABLE";
}

export interface UnifiedFlightSegment {
  origin: string;
  destination: string;
  departureTime: string;
  arrivalTime: string;
  airlineCode: string;
  airlineName: string;
  flightNumber: string;
  durationMinutes: number | null;
  baggage: string | null;
  journeyIndex: number;
}

/** Raw Bonton handles the UI must send back for fare quote (onward + return selections). */
export interface BontonProviderRef {
  id: string;
  tId: string;
  /** Bonton's explicit return-flight reference on the onward item (domestic return pairing). */
  rId?: string;
  /** Bonton's explicit return-trip reference on the onward item (domestic return pairing). */
  rwtId?: string;
  isret: boolean;
  isdomret: boolean;
  farcls: string | null;
}

export interface UnifiedFlight {
  id: string;
  provider: FlightProvider;
  /** Optional for backward compatibility; read it through flightLeg(). */
  leg?: FlightLeg;
  /** Which rule decided `leg` — use it to debug a flight landing in the wrong column. */
  legSource?: BontonLegSource;
  isDomesticReturn?: boolean;
  providerRef?: BontonProviderRef | null;
  journeyIndex?: number;
  isLCC?: boolean;
  isNDC?: boolean;
  origin: string;
  destination: string;
  departureTime: string;
  arrivalTime: string;
  airlineCode: string;
  airlineName: string;
  flightNumber: string;
  segments: UnifiedFlightSegment[];
  durationMinutes: number | null;
  stops: number | null;
  refundable: boolean | null;
  baggage: string | null;
  payableAmount: number | null;
  currency: string | null;
  fareClass?: string | null;
  fareType?: string | null;
  currencyRank: number | null;
}

export interface RankingMetadata {
  basis: string;
  criteria: RankingCriterion[];
  scope: "current-response";
  comparable: boolean;
  currencies: string[];
  providerBalances: UnifiedProviderBalances;
  legCounts: Record<FlightLeg, number>;
  globallyCheapestGuaranteed: false;
  payablePriceSemanticsVerified: true;
  provisional: boolean;
}

export const DEFAULT_RANKING_CRITERIA = ["price", "duration", "stops"] as const;
export type RankingCriterion = "price" | "duration" | "stops" | "time";

const rankingCriterionSet = new Set<string>([
  ...DEFAULT_RANKING_CRITERIA,
  "time",
]);
const isRankingCriterion = (value: string): value is RankingCriterion => rankingCriterionSet.has(value);

export function parseRankingCriteria(value: unknown): RankingCriterion[] | null {
  if (value == null) return [...DEFAULT_RANKING_CRITERIA];
  if (!Array.isArray(value) || value.length === 0) return null;

  const criteria = value.map((criterion) =>
    typeof criterion === "string" ? criterion.trim().toLowerCase() : "",
  );
  if (!criteria.every(isRankingCriterion)
    || new Set(criteria).size !== criteria.length) {
    return null;
  }
  return criteria;
}

export interface BontonPageData {
  iscmp?: boolean;
  cnt?: number;
  flt?: Array<{ id?: string }>;
}

/* ------------------------------------------------------------------ */
/* Generic helpers                                                     */
/* ------------------------------------------------------------------ */

function bontonArray(value: unknown): any[] {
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

const airportCode = (value: unknown): string => String(value ?? "").trim().toUpperCase();

const positiveNumber = (value: unknown): number | null => {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const nonNegativeNumber = (value: unknown): number | null => {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

function segmentOrigin(segment: any): string {
  return airportCode(segment?.orgapco ?? segment?.orgapc ?? segment?.orgctco);
}

function segmentDestination(segment: any): string {
  return airportCode(segment?.desapco ?? segment?.desapc ?? segment?.desctco);
}

/* ------------------------------------------------------------------ */
/* Identity / paging / dedupe                                          */
/* ------------------------------------------------------------------ */

function bontonSegmentIdentity(value: unknown): string {
  return bontonArray(value).map((segment: any) => [
    segment?.id ?? segment?.rId,
    segment?.tId ?? segment?.rwtId,
    segment?.trpin,
    segment?.orgapco ?? segment?.orgapc,
    segment?.desapco ?? segment?.desapc,
    segment?.deptm,
    segment?.arrtm,
    segment?.airco,
    segment?.fltno,
  ].map((part) => String(part ?? "").trim().toUpperCase()).join("|")).join(";");
}

export function bontonResultIdentity(result: Record<string, any>): string {
  return [
    result.id,
    result.tId,
    result.rId ?? result.rid ?? result.returnId,
    result.rwtId ?? result.rtId ?? result.returnTId,
    result.farcls,
    result.cabcls,
    result.salpr,
    result.isret === true ? "R" : "O",
    bontonSegmentIdentity(result.fltseg),
    bontonSegmentIdentity(result.disseg ?? result.diseg),
  ].map((part) => String(part ?? "").trim()).join("||");
}

/**
 * Extract Bonton's explicit return-flight references from a raw Bonton item,
 * checking the same field-name fallbacks used by buildBontonFareQuoteRequest.
 * Returns empty strings when no reference can be found.
 */
export function extractBontonReturnRefs(flight: any): { rId: string; rwtId: string } {
  const returnSegments = bontonArray(flight?.disseg ?? flight?.diseg);
  const rId = String(
    flight?.rId
      ?? flight?.rid
      ?? flight?.retId
      ?? flight?.returnId
      ?? returnSegments.find((segment: any) => segment?.rId)?.rId
      ?? returnSegments.find((segment: any) => segment?.id)?.id
      ?? "",
  ).trim();
  const rwtId = String(
    flight?.rwtId
      ?? flight?.rtId
      ?? flight?.rtid
      ?? flight?.returnTId
      ?? returnSegments.find((segment: any) => segment?.rwtId)?.rwtId
      ?? returnSegments.find((segment: any) => segment?.tId)?.tId
      ?? "",
  ).trim();
  return { rId, rwtId };
}

export function bontonHasMoreResults(data: BontonPageData, consumedCount: number): boolean {
  if (data.iscmp !== true) return true;
  const totalCount = Number(data.cnt);
  return Number.isFinite(totalCount) && totalCount > consumedCount;
}

export function dedupeBontonResults<T extends { id?: string }>(
  results: T[],
  alreadySeen: Iterable<string>,
): T[] {
  const seen = new Set(alreadySeen);
  const unique: T[] = [];
  for (const result of results) {
    const id = typeof result?.id === "string" ? result.id : "";
    const identity = id ? bontonResultIdentity(result as Record<string, any>) : "";
    if (!identity || seen.has(identity) || seen.has(id)) continue;
    seen.add(identity);
    unique.push(result);
  }
  return unique;
}

/* ------------------------------------------------------------------ */
/* Fare-option expansion (morflt)                                      */
/* morflt entries are fare variants of the SAME itinerary. Their       */
/* fltseg is a stub (no orgapco/desapco/trpin/adtbag) and their isret  */
/* is not reliable, so the parent's itinerary + direction always win.  */
/* ------------------------------------------------------------------ */

export function expandBontonFareOptions<T extends Record<string, any>>(flight: T): T[] {
  const options = [
    flight,
    ...(Array.isArray(flight.morflt) ? flight.morflt : []),
  ];
  const seen = new Set<string>();
  const expanded: T[] = [];

  for (const option of options) {
    const merged = option === flight
      ? flight
      : {
          ...flight,
          ...option,
          fltseg: flight.fltseg,
          disseg: flight.disseg,
          diseg: flight.diseg,
          org: flight.org,
          des: flight.des,
          stdt: flight.stdt,
          edtm: flight.edtm,
          totdur: flight.totdur,
          rettdur: flight.rettdur,
          stp: flight.stp,
          rstp: flight.rstp,
          isret: flight.isret,
          isdomret: flight.isdomret,
          morflt: [],
        } as T;
    const id = String(merged.id ?? "").trim();
    const tId = String(merged.tId ?? "").trim();
    if (!id || !tId) continue;
    const key = [id, tId, merged.farcls, merged.cabcls, merged.salpr]
      .map((value) => String(value ?? "").trim())
      .join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    expanded.push(merged);
  }
  return expanded;
}

/* ------------------------------------------------------------------ */
/* Leg context (built from the search response, persisted per stid)    */
/* ------------------------------------------------------------------ */

export interface BontonLegContext {
  searchOrigin?: string;
  searchDestination?: string;
  onwardDepartureAirports: string[];   // fltdata.depair  e.g. DEL, DXN, HDO
  returnDepartureAirports: string[];   // fltdata.rdepair e.g. BOM, NMI
  tripType?: string;                   // "RETURN" | "ONEWAY" | ...
  isDomestic?: boolean;
  onwardDate?: string;                 // YYYY-MM-DD
  returnDate?: string;                 // YYYY-MM-DD (Bonton `retdt`)
}

export interface BontonSearchDateHints {
  onwardDate?: unknown;
  returnDate?: unknown;
}

/**
 * Calendar date (YYYY-MM-DD) taken straight from the string — no Date parsing,
 * so local airport times like "2026-12-14T23:30:00" never shift across a timezone.
 */
export function bontonDateOnly(value: unknown): string | undefined {
  const match = String(value ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/)
    ?? String(value ?? "").trim().match(/^(\d{2})[/-](\d{2})[/-](\d{4})$/);
  if (!match) return undefined;
  const date = match[0].length === 10 && match[0][2].match(/[/-]/)
    ? `${match[3]}-${match[2]}-${match[1]}`      // DD/MM/YYYY or DD-MM-YYYY
    : `${match[1]}-${match[2]}-${match[3]}`;
  return date.startsWith("0001") ? undefined : date;
}

function bontonDepartureDate(flight: any): string | undefined {
  const first = bontonArray(flight?.fltseg)[0];
  return bontonDateOnly(first?.deptm) ?? bontonDateOnly(flight?.stdt);
}

/** Earliest departure date on the page that is not the return date. */
function inferOnwardDate(flights: unknown, returnDate?: string): string | undefined {
  const dates = (Array.isArray(flights) ? flights : [])
    .map((flight: any) => bontonDepartureDate(flight))
    .filter((date): date is string => !!date && date !== returnDate)
    .sort();
  return dates[0];
}

export function bontonLegContext(data: any, hints: BontonSearchDateHints = {}): BontonLegContext {
  const codes = (value: unknown) =>
    Array.isArray(value) ? value.map(airportCode).filter(Boolean) : [];
  const returnDate = bontonDateOnly(hints.returnDate) ?? bontonDateOnly(data?.retdt);
  const onwardDate = bontonDateOnly(hints.onwardDate)
    ?? bontonDateOnly(data?.depdt)
    ?? bontonDateOnly(data?.stdt)
    ?? inferOnwardDate(data?.flt, returnDate);
  return {
    onwardDate,
    returnDate,
    searchOrigin: airportCode(data?.org) || undefined,
    searchDestination: airportCode(data?.dst) || undefined,
    onwardDepartureAirports: codes(data?.fltdata?.depair),
    returnDepartureAirports: codes(data?.fltdata?.rdepair),
    tripType: airportCode(data?.trip) || undefined,
    isDomestic: typeof data?.isdom === "boolean" ? data.isdom : undefined,
  };
}

// In-memory store. If you run multiple backend instances, move this to Redis.
const LEG_CONTEXT_TTL_MS = 30 * 60 * 1000;
const legContextStore = new Map<string, { ctx: BontonLegContext; expiresAt: number }>();

export function rememberBontonLegContext(stid: string, ctx: BontonLegContext): void {
  const key = stid.trim();
  if (!key) return;
  const now = Date.now();
  for (const [storedKey, entry] of legContextStore) {
    if (entry.expiresAt <= now) legContextStore.delete(storedKey);
  }
  legContextStore.set(key, { ctx, expiresAt: now + LEG_CONTEXT_TTL_MS });
}

export function recallBontonLegContext(stid: string): BontonLegContext | undefined {
  const entry = legContextStore.get(stid.trim());
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    legContextStore.delete(stid.trim());
    return undefined;
  }
  return entry.ctx;
}

function mergeLegContext(fresh: BontonLegContext, stored?: BontonLegContext): BontonLegContext {
  if (!stored) return fresh;
  return {
    searchOrigin: fresh.searchOrigin ?? stored.searchOrigin,
    searchDestination: fresh.searchDestination ?? stored.searchDestination,
    onwardDepartureAirports: fresh.onwardDepartureAirports.length
      ? fresh.onwardDepartureAirports
      : stored.onwardDepartureAirports,
    returnDepartureAirports: fresh.returnDepartureAirports.length
      ? fresh.returnDepartureAirports
      : stored.returnDepartureAirports,
    tripType: fresh.tripType ?? stored.tripType,
    isDomestic: fresh.isDomestic ?? stored.isDomestic,
    // Dates from the first page win: a later page may be all-return and would mis-infer.
    onwardDate: stored.onwardDate ?? fresh.onwardDate,
    returnDate: stored.returnDate ?? fresh.returnDate,
  };
}

/** Use for both the first search page and /next pages (which may omit fltdata/trip/isdom). */
export function resolveBontonLegContext(
  data: any,
  stid?: string,
  hints: BontonSearchDateHints = {},
): BontonLegContext {
  const key = String(stid ?? data?.stid ?? "").trim();
  const stored = key ? recallBontonLegContext(key) : undefined;
  const merged = mergeLegContext(bontonLegContext(data, hints), stored);
  // Explicit hints (from the search request) always win.
  const onwardHint = bontonDateOnly(hints.onwardDate);
  const returnHint = bontonDateOnly(hints.returnDate);
  if (onwardHint) merged.onwardDate = onwardHint;
  if (returnHint) merged.returnDate = returnHint;
  if (key) rememberBontonLegContext(key, merged);
  return merged;
}

/* ------------------------------------------------------------------ */
/* Leg classification                                                  */
/* ------------------------------------------------------------------ */

export type BontonLegSource =
  | "trip-markers"
  | "paired-disseg"
  | "isret-flag"
  | "departure-date"
  | "direction"
  | "default";

/**
 * Decides which column a Bonton item belongs in, in this order:
 *   1. both directions inside one item          → ROUND_TRIP
 *   2. explicit isret / isreturn = true          → RETURN
 *   3. departure date = return date / onward date (when the two dates differ)
 *   4. real segment airports vs search airport groups
 *   5. ONWARD
 * Top-level org/des are only a fallback: Bonton can fill them with the search pair
 * even on inbound items, which is what put inbound flights in the outbound column.
 */
export function explainBontonLeg(
  flight: any,
  ctx?: BontonLegContext,
): { leg: FlightLeg; source: BontonLegSource } {
  const segments = bontonArray(flight?.fltseg);
  const markers = new Set(
    segments.map((segment: any) => String(segment?.trpin ?? "").trim()).filter(Boolean),
  );
  if (markers.size > 1) return { leg: "ROUND_TRIP", source: "trip-markers" };

  const first = segments[0];
  const last = segments[segments.length - 1];
  const org = segmentOrigin(first) || airportCode(flight?.org);
  const des = segmentDestination(last) || airportCode(flight?.des);

  const summary = bontonArray(flight?.disseg ?? flight?.diseg)[0];
  const summaryOrg = segmentOrigin(summary);
  const summaryDes = segmentDestination(summary);
  if (flight?.isret === true && summaryOrg && summaryOrg === des && summaryDes === org) {
    return { leg: "ROUND_TRIP", source: "paired-disseg" };
  }

  if (flight?.isret === true || segments.some((segment: any) => segment?.isreturn === true)) {
    return { leg: "RETURN", source: "isret-flag" };
  }

  const departureDate = bontonDepartureDate(flight);
  if (ctx && departureDate && ctx.onwardDate && ctx.returnDate && ctx.onwardDate !== ctx.returnDate) {
    if (departureDate === ctx.returnDate) return { leg: "RETURN", source: "departure-date" };
    if (departureDate === ctx.onwardDate) return { leg: "ONWARD", source: "departure-date" };
  }

  if (ctx && org) {
    const fromReturnSide = ctx.returnDepartureAirports.includes(org);
    const fromOnwardSide = ctx.onwardDepartureAirports.includes(org);
    if (fromReturnSide && !fromOnwardSide) return { leg: "RETURN", source: "direction" };
    if (fromOnwardSide && !fromReturnSide) return { leg: "ONWARD", source: "direction" };
    if (org === ctx.searchDestination && des === ctx.searchOrigin) {
      return { leg: "RETURN", source: "direction" };
    }
    if (org === ctx.searchOrigin) return { leg: "ONWARD", source: "direction" };
  }

  // Date fallback when airports could not decide (e.g. no fltdata on this page)
  if (ctx && departureDate && ctx.returnDate && ctx.onwardDate !== ctx.returnDate
      && departureDate >= ctx.returnDate) {
    return { leg: "RETURN", source: "departure-date" };
  }

  return { leg: "ONWARD", source: "default" };
}

export function classifyBontonLeg(flight: any, ctx?: BontonLegContext): FlightLeg {
  return explainBontonLeg(flight, ctx).leg;
}

/* ------------------------------------------------------------------ */
/* TBO                                                                 */
/* ------------------------------------------------------------------ */

export function normalizeTboFlight(flight: any, id: string, journeyIndex = 0): UnifiedFlight {
  const segments: UnifiedFlightSegment[] = [];
  const journeys = Array.isArray(flight?.Segments) ? flight.Segments : [];

  journeys.forEach((journey: any, segmentJourneyIndex: number) => {
    if (!Array.isArray(journey)) return;
    for (const segment of journey) {
      segments.push({
        origin: String(segment?.Origin?.Airport?.AirportCode ?? ""),
        destination: String(segment?.Destination?.Airport?.AirportCode ?? ""),
        departureTime: String(segment?.Origin?.DepTime ?? ""),
        arrivalTime: String(segment?.Destination?.ArrTime ?? ""),
        airlineCode: String(segment?.Airline?.AirlineCode ?? ""),
        airlineName: String(segment?.Airline?.AirlineName ?? ""),
        flightNumber: String(segment?.Airline?.FlightNumber ?? ""),
        durationMinutes: nonNegativeNumber(segment?.Duration),
        baggage: segment?.Baggage == null ? null : String(segment.Baggage),
        journeyIndex: segmentJourneyIndex,
      });
    }
  });

  const first = segments[0];
  const last = segments[segments.length - 1];
  const fare = flight?.Fare ?? {};
  const durationValues = segments.map((segment) => segment.durationMinutes);
  const durationMinutes = durationValues.every((value) => value != null)
    ? durationValues.reduce<number>((sum, value) => sum + (value ?? 0), 0)
    : null;
  const leg: FlightLeg = journeyIndex === 1
    ? "RETURN"
    : journeys.length > 1 ? "ROUND_TRIP" : "ONWARD";

  return {
    id,
    provider: "TBO",
    leg,
    providerRef: null,
    journeyIndex,
    isLCC: flight?.IsLCC === true,
    isNDC: flight?.IsNDC === true,
    origin: first?.origin ?? "",
    destination: last?.destination ?? "",
    departureTime: first?.departureTime ?? "",
    arrivalTime: last?.arrivalTime ?? "",
    airlineCode: first?.airlineCode ?? "",
    airlineName: first?.airlineName ?? "",
    flightNumber: first?.flightNumber ?? "",
    segments,
    durationMinutes,
    stops: journeys.length
      ? journeys.reduce((sum: number, journey: unknown) =>
        sum + (Array.isArray(journey) ? Math.max(0, journey.length - 1) : 0), 0)
      : null,
    refundable: typeof flight?.IsRefundable === "boolean" ? flight.IsRefundable : null,
    baggage: segments.map((segment) => segment.baggage).filter(Boolean).join(" / ") || null,
    payableAmount: positiveNumber(fare.PublishedFare),
    currency: typeof fare.Currency === "string" && fare.Currency.trim()
      ? fare.Currency.trim().toUpperCase()
      : null,
    fareClass: String(
      fare.FareClass
        ?? journeys[0]?.[0]?.Airline?.FareClass
        ?? journeys[0]?.[0]?.SupplierFareClass
        ?? "",
    ).trim() || null,
    fareType: String(flight?.ResultFareType ?? flight?.FareClassification?.Type ?? "").trim() || null,
    currencyRank: null,
  };
}

/* ------------------------------------------------------------------ */
/* Bonton                                                              */
/* ------------------------------------------------------------------ */

function toUnifiedSegment(segment: any, journeyIndex: number): UnifiedFlightSegment {
  return {
    origin: String(segment?.orgapco ?? segment?.orgapc ?? segment?.orgctco ?? ""),
    destination: String(segment?.desapco ?? segment?.desapc ?? segment?.desctco ?? ""),
    departureTime: String(segment?.deptm ?? ""),
    arrivalTime: String(segment?.arrtm ?? ""),
    airlineCode: String(segment?.airco ?? ""),
    airlineName: String(segment?.airna ?? ""),
    flightNumber: String(segment?.fltno ?? ""),
    durationMinutes: nonNegativeNumber(segment?.durtj),
    baggage: segment?.adtbag == null || segment.adtbag === "" ? null : String(segment.adtbag),
    journeyIndex,
  };
}

export function normalizeBontonFlight(flight: any, id: string, ctx?: BontonLegContext): UnifiedFlight {
  const { leg, source: legSource } = explainBontonLeg(flight, ctx);
  const rawSegments = bontonArray(flight?.fltseg);
  const diseg = bontonArray(flight?.disseg ?? flight?.diseg);

  const tripMarkers: string[] = Array.from(new Set<string>(rawSegments
    .map((segment: any) => String(segment?.trpin ?? "").trim())
    .filter((marker: string) => marker.length > 0)));
  const hasMultipleTripMarkers = tripMarkers.length > 1;
  const markerOrder = [...tripMarkers].sort((a, b) => {
    const numberA = Number(a);
    const numberB = Number(b);
    return Number.isFinite(numberA) && Number.isFinite(numberB)
      ? numberA - numberB
      : a.localeCompare(b);
  });
  const markerJourney = new Map(markerOrder.map((marker, index) => [
    marker,
    marker === "0"
      ? 0
      : hasMultipleTripMarkers && markerOrder[0] === "0"
        ? 1
        : Math.min(index, 1),
  ]));

  const rawFirst = rawSegments[0];
  const rawLast = rawSegments[rawSegments.length - 1];
  const returnSummary = diseg[0];
  const disegIsOppositeDirection = !!rawFirst && !!rawLast && !!returnSummary
    && segmentOrigin(returnSummary) === segmentDestination(rawLast)
    && segmentDestination(returnSummary) === segmentOrigin(rawFirst);
  const hasPairedReturn = leg === "ROUND_TRIP" && disegIsOppositeDirection;

  const segments: UnifiedFlightSegment[] = rawSegments.map((segment: any) => toUnifiedSegment(
    segment,
    segment?.isreturn === true
      ? 1
      : hasMultipleTripMarkers
        ? markerJourney.get(String(segment?.trpin ?? "").trim()) ?? 0
        : leg === "RETURN" ? 1 : 0,
  ));

  if (hasPairedReturn && !hasMultipleTripMarkers) {
    const segmentKey = (segment: any) => [
      segment?.orgapco ?? segment?.orgapc,
      segment?.desapco ?? segment?.desapc,
      segment?.airco,
      segment?.fltno,
      segment?.deptm,
    ].map((value) => String(value ?? "").trim().toUpperCase()).join("|");
    const existing = new Set(rawSegments.map(segmentKey));
    for (const segment of diseg) {
      if (!segment || existing.has(segmentKey(segment))) continue;
      existing.add(segmentKey(segment));
      segments.push(toUnifiedSegment(segment, 1));
    }
  }

  // Primary direction for summary fields: outbound for ONWARD/ROUND_TRIP, all segments for RETURN
  const outboundSegments = segments.filter((segment) => segment.journeyIndex === 0);
  const primary = outboundSegments.length ? outboundSegments : segments;
  const first = primary[0];
  const last = primary[primary.length - 1];

  const outboundDuration = nonNegativeNumber(flight?.totdur);
  const returnDuration = nonNegativeNumber(flight?.rettdur);
  const duration = leg === "ROUND_TRIP"
    ? outboundDuration != null && returnDuration != null && returnDuration > 0
      ? outboundDuration + returnDuration
      : outboundDuration
    : positiveNumber(flight?.totdur) ?? positiveNumber(flight?.rettdur);

  const outboundStops = nonNegativeNumber(flight?.stp);
  const returnStops = nonNegativeNumber(flight?.rstp);
  const stops = leg === "ROUND_TRIP"
    ? outboundStops != null && returnStops != null ? outboundStops + returnStops : outboundStops
    : leg === "RETURN"
      ? outboundStops ?? returnStops
      : outboundStops;

  const rawId = String(flight?.id ?? "").trim();
  const rawTId = String(flight?.tId ?? "").trim();

  return {
    id,
    provider: "BONTON",
    leg,
    legSource,
    isDomesticReturn: flight?.isdomret === true && leg !== "ROUND_TRIP",
    providerRef: rawId && rawTId
      ? {
          id: rawId,
          tId: rawTId,
          ...extractBontonReturnRefs(flight),
          isret: flight?.isret === true,
          isdomret: flight?.isdomret === true,
          farcls: String(flight?.farcls ?? "").trim() || null,
        }
      : null,
    journeyIndex: segments[0]?.journeyIndex ?? (leg === "RETURN" ? 1 : 0),
    isLCC: typeof flight?.islcc === "boolean" ? flight.islcc : undefined,
    // Real segment airports first; top-level org/des can be the search pair on inbound items.
    origin: String(first?.origin || flight?.org || ""),
    destination: String(last?.destination || flight?.des || ""),
    departureTime: String(first?.departureTime || flight?.stdt || ""),
    arrivalTime: String(last?.arrivalTime || flight?.edtm || ""),
    airlineCode: first?.airlineCode ?? "",
    airlineName: first?.airlineName ?? "",
    flightNumber: first?.flightNumber ?? "",
    segments,
    durationMinutes: duration != null && duration > 0 ? duration : null,
    stops,
    refundable: typeof flight?.isrf === "boolean" ? flight.isrf : null,
    baggage: segments.map((segment) => segment.baggage).filter(Boolean).join(" / ") || null,
    payableAmount: positiveNumber(flight?.salpr),
    currency: typeof flight?.cur === "string" && flight.cur.trim()
      ? flight.cur.trim().toUpperCase()
      : null,
    fareClass: String(flight?.farcls ?? "").trim() || null,
    fareType: String(flight?.fartyp ?? flight?.fareType ?? "").trim() || null,
    currencyRank: null,
  };
}

/**
 * @param selected        the onward (or combined) Bonton item the user picked
 * @param selectedReturn  the separate return Bonton item (domestic return only)
 */
export function normalizeBontonFareQuote(
  quote: any,
  id: string,
  selected?: any,
  selectedReturn?: any,
): UnifiedFlight {
  const quoteSegments = bontonArray(quote?.seg);
  const outboundQuoteSegments = quoteSegments.length ? quoteSegments : bontonArray(quote?.dsg);
  const quoteTripMarkers: string[] = Array.from(new Set<string>(outboundQuoteSegments
    .map((segment: any) => String(segment?.trpin ?? "").trim())
    .filter((marker: string) => marker.length > 0)));
  const quoteTripOrder = [...quoteTripMarkers].sort((a, b) => {
    const numberA = Number(a);
    const numberB = Number(b);
    return Number.isFinite(numberA) && Number.isFinite(numberB)
      ? numberA - numberB
      : a.localeCompare(b);
  });
  const quoteTripJourney = new Map(quoteTripOrder.map((marker, index) => [
    marker,
    marker === "0" ? 0 : quoteTripOrder[0] === "0" ? 1 : Math.min(index, 1),
  ]));
  const normalizeSegment = (segment: any, journeyIndex: number) => ({
    ...segment,
    orgapco: segment?.orgapco ?? segment?.orgapc ?? segment?.orgctco,
    desapco: segment?.desapco ?? segment?.desapc ?? segment?.desctco,
    airna: segment?.airna ?? segment?.airnm,
    durtj: segment?.durtj ?? segment?.ttldurtj,
    trpin: String(journeyIndex),
  });

  const quoteReturnSegments = bontonArray(quote?.rw?.seg).length ? bontonArray(quote?.rw?.seg)
    : bontonArray(quote?.rw?.fltseg).length ? bontonArray(quote?.rw?.fltseg)
      : bontonArray(quote?.rseg);

  const selectedReturnSegments = bontonArray(selected?.disseg ?? selected?.diseg);
  const quoteFirst = outboundQuoteSegments[0];
  const quoteLast = outboundQuoteSegments[outboundQuoteSegments.length - 1];
  const selectedReturnSummary = selectedReturnSegments[0];
  const selectedReturnIsOppositeDirection = !!quoteFirst && !!quoteLast && !!selectedReturnSummary
    && segmentOrigin(selectedReturnSummary) === segmentDestination(quoteLast)
    && segmentDestination(selectedReturnSummary) === segmentOrigin(quoteFirst);
  const pairedReturnSegments = selectedReturnIsOppositeDirection ? selectedReturnSegments : [];
  const separateReturnSegments = selectedReturn ? bontonArray(selectedReturn?.fltseg) : [];

  const fallbackReturnSegments = quoteReturnSegments.length
    ? quoteReturnSegments
    : separateReturnSegments.length
      ? separateReturnSegments
      : pairedReturnSegments;

  const quoteHasReturnSegments = quoteTripMarkers.length > 1;
  const segments = [
    ...outboundQuoteSegments.map((segment: any) => normalizeSegment(
      segment,
      quoteHasReturnSegments
        ? quoteTripJourney.get(String(segment?.trpin ?? "").trim()) ?? 0
        : 0,
    )),
    // NOTE: the previous version spread `false` here when the quote already had
    // return segments, which throws "false is not iterable".
    ...(quoteHasReturnSegments
      ? []
      : fallbackReturnSegments.map((segment: any) => normalizeSegment(segment, 1))),
  ];
  const hasReturnSegments = segments.some((segment: any) => segment.trpin === "1");

  const sellingFare = positiveNumber(quote?.slpr)
    ?? positiveNumber(quote?.prpr)
    ?? (Array.isArray(quote?.far)
      ? quote.far.reduce((sum: number, fare: any) => sum + (positiveNumber(fare?.slpr) ?? 0), 0)
      : null);

  return normalizeBontonFlight({
    id: selected?.id,
    tId: selected?.tId,
    org: quote?.ow?.org ?? selected?.org,
    des: quote?.ow?.dst ?? selected?.des,
    stdt: quote?.ow?.sttm ?? selected?.stdt,
    edtm: quote?.ow?.entm ?? selected?.edtm,
    salpr: sellingFare,
    cur: quote?.cur ?? selected?.cur,
    totdur: quote?.ow?.ttldur ?? selected?.totdur,
    rettdur: quote?.rw?.ttldur ?? selectedReturn?.totdur ?? selected?.rettdur,
    stp: quote?.ow?.stp ?? selected?.stp,
    rstp: quote?.rw?.stp ?? selectedReturn?.stp ?? selected?.rstp,
    isrf: quote?.isrf ?? selected?.isrf,
    isret: selected?.isret === true || hasReturnSegments,
    isdomret: selected?.isdomret === true,
    farcls: selected?.farcls,
    fartyp: selected?.fartyp,
    fltseg: segments,
  }, id);
}

/* ------------------------------------------------------------------ */
/* Ranking                                                             */
/* ------------------------------------------------------------------ */

function compareNullableNumber(a: number | null, b: number | null): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a - b;
}

function compareNullableString(a: string | null, b: string | null): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return a.localeCompare(b);
}

function stableFlightKey(flight: UnifiedFlight): string {
  return flightLeg(flight) + "#" + flight.segments
    .map((segment) => [
      segment.journeyIndex,
      segment.origin,
      segment.destination,
      segment.departureTime,
      segment.airlineCode,
      segment.flightNumber,
    ].join(":"))
    .join("|");
}

const legOrder: Record<FlightLeg, number> = { ONWARD: 0, RETURN: 1, ROUND_TRIP: 2 };

/** Leg of a flight; falls back to journeyIndex for objects built without `leg`. */
export function flightLeg(flight: Pick<UnifiedFlight, "leg" | "journeyIndex">): FlightLeg {
  if (flight.leg && flight.leg in legOrder) return flight.leg;
  return flight.journeyIndex === 1 ? "RETURN" : "ONWARD";
}

export function rankUnifiedFlights(
  flights: UnifiedFlight[],
  criteria: RankingCriterion[] = [...DEFAULT_RANKING_CRITERIA],
  providerBalances: UnifiedProviderBalances = {},
): {
  flights: UnifiedFlight[];
  ranking: RankingMetadata;
} {
  const currencies = [...new Set(flights.map((flight) => flight.currency).filter((value): value is string => !!value))]
    .sort();
  const allPricesComparable = flights.length > 0
    && currencies.length === 1
    && flights.every((flight) => flight.currency === currencies[0] && flight.payableAmount != null);

  const sorted = [...flights].sort((a, b) => {
    const legCompare = legOrder[flightLeg(a)] - legOrder[flightLeg(b)];
    if (legCompare) return legCompare;

    const aBalance = providerBalances[a.provider];
    const bBalance = providerBalances[b.provider];
    if (aBalance != null && bBalance != null && aBalance !== bBalance) {
      return bBalance - aBalance;
    }
    if (aBalance != null && bBalance == null) return -1;
    if (aBalance == null && bBalance != null) return 1;

    const currencyOrder = a.currency == null
      ? b.currency == null ? 0 : 1
      : b.currency == null ? -1 : a.currency.localeCompare(b.currency);
    if (currencyOrder) return currencyOrder;

    for (const criterion of criteria) {
      const compared = criterion === "price"
        ? compareNullableNumber(a.payableAmount, b.payableAmount)
        : criterion === "duration"
          ? compareNullableNumber(a.durationMinutes, b.durationMinutes)
          : criterion === "time"
            ? compareNullableString(a.departureTime, b.departureTime)
            : compareNullableNumber(a.stops, b.stops);
      if (compared) return compared;
    }

    return stableFlightKey(a).localeCompare(stableFlightKey(b))
      || a.provider.localeCompare(b.provider)
      || a.id.localeCompare(b.id);
  });

  // Rank per (leg, currency); computed positionally so duplicate ids can't collide.
  const nextRank = new Map<string, number>();
  const ranked = sorted.map((flight) => {
    if (!flight.currency) return { ...flight, currencyRank: null };
    const key = `${flightLeg(flight)}|${flight.currency}`;
    const rank = (nextRank.get(key) ?? 0) + 1;
    nextRank.set(key, rank);
    return { ...flight, currencyRank: rank };
  });

  const legCounts: Record<FlightLeg, number> = { ONWARD: 0, RETURN: 0, ROUND_TRIP: 0 };
  for (const flight of ranked) legCounts[flightLeg(flight)] += 1;

  return {
    flights: ranked,
    ranking: {
      basis: `leg, provider balance, currency group, ${criteria.join(", ")}, stable itinerary, provider, stable result id`,
      criteria: [...criteria],
      scope: "current-response",
      comparable: allPricesComparable,
      currencies,
      providerBalances: { ...providerBalances },
      legCounts,
      globallyCheapestGuaranteed: false,
      payablePriceSemanticsVerified: true,
      provisional: !allPricesComparable,
    },
  };
}

export function splitFlightsByLeg(flights: UnifiedFlight[]): {
  onward: UnifiedFlight[];
  return: UnifiedFlight[];
  roundTrip: UnifiedFlight[];
} {
  return {
    onward: flights.filter((flight) => flightLeg(flight) === "ONWARD"),
    return: flights.filter((flight) => flightLeg(flight) === "RETURN"),
    roundTrip: flights.filter((flight) => flightLeg(flight) === "ROUND_TRIP"),
  };
}

/* ------------------------------------------------------------------ */
/* One-call view for a Bonton search / next page                       */
/* ------------------------------------------------------------------ */

export interface BontonSearchViewOptions {
  stid?: string;
  /** Total raw results consumed so far across pages (for hasMore). Defaults to this page's count. */
  consumedCount?: number;
  criteria?: RankingCriterion[];
  providerBalances?: UnifiedProviderBalances;
  /** Dates from the search REQUEST — most reliable source; pass them whenever you have them. */
  onwardDate?: unknown;
  returnDate?: unknown;
  idFor?: (option: Record<string, any>, index: number) => string;
}

export interface BontonSearchView {
  stid: string | null;
  tripType: string | null;
  isDomesticReturn: boolean;
  onwardDate: string | null;
  returnDate: string | null;
  onward: UnifiedFlight[];
  return: UnifiedFlight[];
  roundTrip: UnifiedFlight[];
  flights: UnifiedFlight[];
  ranking: RankingMetadata;
  hasMore: boolean;
  /** Domestic return, no return legs received yet, and more pages exist → call /next. */
  needsMoreForReturn: boolean;
}

export function bontonOptionId(option: Record<string, any>): string {
  return [option.id, option.farcls, option.salpr]
    .map((value) => String(value ?? "").trim())
    .join("::");
}

export function buildBontonSearchView(data: any, options: BontonSearchViewOptions = {}): BontonSearchView {
  const stid = String(options.stid ?? data?.stid ?? "").trim() || null;
  const ctx = resolveBontonLegContext(data, stid ?? undefined, {
    onwardDate: options.onwardDate,
    returnDate: options.returnDate,
  });
  const rawFlights: any[] = Array.isArray(data?.flt) ? data.flt : [];
  const idFor = options.idFor ?? ((option: Record<string, any>) => bontonOptionId(option));

  const seenIds = new Set<string>();
  const normalized: UnifiedFlight[] = [];
  for (const flight of rawFlights) {
    for (const option of expandBontonFareOptions(flight)) {
      const id = idFor(option, normalized.length);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      normalized.push(normalizeBontonFlight(option, id, ctx));
    }
  }

  const { flights, ranking } = rankUnifiedFlights(
    normalized,
    options.criteria ?? [...DEFAULT_RANKING_CRITERIA],
    options.providerBalances ?? {},
  );
  const legs = splitFlightsByLeg(flights);
  const tripType = ctx.tripType ?? null;
  const isDomesticReturn = tripType === "RETURN" && ctx.isDomestic === true;
  const hasMore = bontonHasMoreResults(data ?? {}, options.consumedCount ?? rawFlights.length);

  return {
    stid,
    tripType,
    isDomesticReturn,
    onwardDate: ctx.onwardDate ?? null,
    returnDate: ctx.returnDate ?? null,
    onward: legs.onward,
    return: legs.return,
    roundTrip: legs.roundTrip,
    flights,
    ranking,
    hasMore,
    needsMoreForReturn: isDomesticReturn && legs.return.length === 0 && hasMore,
  };
}