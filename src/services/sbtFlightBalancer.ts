// The flight search balancer: how TBO and Bonton results meet in one list.
//
//   1. Balance gating   each supplier's fares above (our balance with it −
//                       buffer) are dropped (services/supplierBalance.ts).
//                       TBO balance unreadable → its fares stay (today's
//                       behaviour); Bonton unreadable → its fares go.
//   2. True twins       one product sold by both suppliers merges into one
//                       row: same airline + flight number + departure per
//                       segment, cabin, fare class, checked baggage per
//                       segment, fare family, meal, refundability. The
//                       cheaper final selling price wins; a tie keeps TBO.
//                       Anything else is a different product, shown side by
//                       side.
//   3. Order            selling price → departure time → supplier (TBO first),
//                       only when Bonton fares are in the list (a TBO-only
//                       list keeps TBO's order: switch off = today).
//   4. One log line per search: results per supplier, twins replaced,
//                       cheapest supplier per direction, fares dropped.
//
// Nothing here reaches the customer except the list itself: the supplier is
// never named, balances never leave the server. Plumtrips staff also get
// supplierTags (the T / B label on each result).
import { sbtLogger } from "../utils/logger.js";
import { applyMargin } from "../utils/margin.js";
import { pctForFlight, type RouteMargins } from "./sbtMargin.js";
import { isBontonResultIndex } from "./bonton/bontonShape.js";
import { bontonPgCharge } from "./bonton/bontonPg.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { isHouseSbtMember } from "./houseSbt.js";
import { searchBalance, supplierBuffer, tboBalanceGateOn, type BalanceReading, type FlightSupplier } from "./supplierBalance.js";

type AnyObj = Record<string, any>;

export const supplierOf = (f: AnyObj | null | undefined): FlightSupplier =>
  isBontonResultIndex(f?.ResultIndex) ? "BONTON" : "TBO";

const isFlight = (v: unknown): v is AnyObj =>
  !!v && typeof v === "object" && !Array.isArray(v) && "Fare" in (v as AnyObj) && ("ResultIndex" in (v as AnyObj) || "Segments" in (v as AnyObj));

/* ───────────────────────── balances ───────────────────────── */

export interface SearchBalances {
  /** null = not read / unreadable (TBO: fares kept). */
  tbo: number | null;
  /** null = unreadable (Bonton: fares dropped). Only read when Bonton is on. */
  bonton: number | null;
  /** How the Bonton balance was come by, for the log line. */
  bontonReading?: BalanceReading;
}

/** The balances a search gates on. Call it BEFORE starting the searches: it
 *  runs in parallel with them, and Bonton's wallet is asked first. Never rejects. */
export async function searchBalances(bontonOn: boolean, tboOn = true): Promise<SearchBalances> {
  const [tbo, bonton] = await Promise.all([
    tboOn && tboBalanceGateOn() ? searchBalance("TBO") : Promise.resolve(null),
    bontonOn ? searchBalance("BONTON") : Promise.resolve(null),
  ]);
  return { tbo: tbo?.value ?? null, bonton: bonton?.value ?? null, ...(bonton ? { bontonReading: bonton } : {}) };
}

/** What the supplier takes from our balance for this fare (its net). */
const netOf = (f: AnyObj) => {
  const v = Number(f?.Fare?.OfferedFare ?? f?.Fare?.PublishedFare);
  return Number.isFinite(v) ? v : 0;
};

function affordable(f: AnyObj, bal: SearchBalances): boolean {
  if (supplierOf(f) === "BONTON") return bal.bonton != null && netOf(f) <= bal.bonton - supplierBuffer("BONTON");
  return bal.tbo == null || netOf(f) <= bal.tbo - supplierBuffer("TBO");
}

/** Fares dropped per supplier; cheapestBonton = the lowest net among Bonton's. */
export type Dropped = { TBO: number; BONTON: number; cheapestBonton?: number };
export const noneDropped = (): Dropped => ({ TBO: 0, BONTON: 0 });

/** One list without the fares our balance can't cover. The same array when nothing is dropped. */
export function gateList(list: AnyObj[], bal: SearchBalances, dropped: Dropped = noneDropped()): AnyObj[] {
  if (!Array.isArray(list) || !list.length) return list;
  if (bal.tbo == null && !list.some((f) => supplierOf(f) === "BONTON")) return list;
  const kept = list.filter((f) => {
    if (!isFlight(f) || affordable(f, bal)) return true;
    const s = supplierOf(f);
    dropped[s]++;
    if (s === "BONTON") dropped.cheapestBonton = Math.min(dropped.cheapestBonton ?? Infinity, netOf(f));
    return false;
  });
  return kept.length === list.length ? list : kept;
}

/** gateList on every list of flights inside a search Results node (flat,
 *  [[ob],[ib]], multi-city legs). Returns the gated node. */
export function gateResults(results: unknown, bal: SearchBalances, dropped: Dropped = noneDropped()): unknown {
  if (!Array.isArray(results)) return results;
  if (results.some(isFlight)) return gateList(results as AnyObj[], bal, dropped);
  return results.map((r) => gateResults(r, bal, dropped));
}

/* ───────────────────────── prices ───────────────────────── */

/** The price the customer pays for a raw (net) result: margined published
 *  fare + (Bonton) the payment-gateway charge — what fare quote charges. */
export function sellingPriceOf(margins: number | RouteMargins) {
  return (f: AnyObj): number => {
    const published = Number(f?.Fare?.PublishedFare);
    if (!(published > 0)) return Infinity;
    const selling = applyMargin(published, pctForFlight(f, margins));
    return supplierOf(f) === "BONTON" ? selling + bontonPgCharge(published) : selling;
  };
}

/** The PG charge per Bonton result (raw lists, before selling). Empty when none is set. */
export function bontonPgByResultIndex(lists: AnyObj[][]): Map<string, number> {
  const out = new Map<string, number>();
  for (const list of lists) {
    for (const f of list || []) {
      if (supplierOf(f) !== "BONTON") continue;
      const pg = bontonPgCharge(Number(f?.Fare?.PublishedFare) || 0);
      if (pg > 0) out.set(String(f.ResultIndex), pg);
    }
  }
  return out;
}

/** Adds each Bonton result's PG charge to its SELLING fare, in place (the
 *  same fields fare quote adds it to). A no-op when the map is empty. */
export function addPgToSelling<T>(node: T, pg: Map<string, number>): T {
  if (!pg.size) return node;
  const walk = (v: unknown) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== "object") return;
    const o = v as AnyObj;
    const add = isFlight(o) ? pg.get(String(o.ResultIndex)) : undefined;
    if (add && o.Fare && typeof o.Fare === "object") {
      o.Fare.PublishedFare = (Number(o.Fare.PublishedFare) || 0) + add;
      o.Fare.OfferedFare = (Number(o.Fare.OfferedFare) || 0) + add;
      o.Fare.BaseFare = Math.round(((Number(o.Fare.BaseFare) || 0) + add) * 100) / 100;
      return;
    }
    Object.values(o).forEach(walk);
  };
  walk(node);
  return node;
}

/* ───────────────────────── true twins ───────────────────────── */

const norm = (v: unknown) => String(v ?? "").trim().toUpperCase().replace(/\s+/g, "");
const flightNo = (v: unknown) => norm(v).replace(/^0+(?=\d)/, "");
/** "15 Kg" / "15KG" / "15 Kilograms" → "15KG"; "1 PC" / "1 Piece" → "1PC"; else "". */
export function bagOf(v: unknown): string {
  const m = /(\d+(?:\.\d+)?)\s*([a-z]*)/i.exec(String(v ?? ""));
  if (!m) return "";
  return `${Number(m[1])}${/^p/i.test(m[2]) ? "PC" : "KG"}`;
}

/**
 * The product a fare sells. Two fares with the same key are true twins (the
 * same seat on the same flights under the same conditions); an empty key is
 * never anyone's twin.
 */
export function twinKey(f: AnyObj | null | undefined): string {
  const segs: AnyObj[] = (Array.isArray(f?.Segments) ? f!.Segments : []).flat().filter(Boolean);
  if (!segs.length) return "";
  const parts = segs.map((sg) => [
    norm(sg?.Airline?.AirlineCode),
    flightNo(sg?.Airline?.FlightNumber),
    String(sg?.Origin?.DepTime || "").slice(0, 16),
    String(sg?.CabinClass ?? ""),
    norm(sg?.Airline?.FareClass),
    bagOf(sg?.Baggage),
  ].join("/"));
  const family = norm(f?.FareClassification?.Type || f?.ResultFareType);
  const meal = f?.IsFreeMealAvailable === true ? "MEAL" : "-";
  const refund = f?.IsRefundable === true ? "R" : "N";
  return `${parts.join("|")}#${family}#${meal}#${refund}`;
}

const depOf = (f: AnyObj) => {
  const segs: AnyObj[] = (Array.isArray(f?.Segments) ? f.Segments : []).flat();
  const t = Date.parse(String(segs[0]?.Origin?.DepTime || ""));
  return Number.isFinite(t) ? t : Infinity;
};

/** Selling price → departure time → supplier (TBO first); stable otherwise. */
export function sortBalanced(list: AnyObj[], priceOf: (f: AnyObj) => number): AnyObj[] {
  const cmp = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
  return list
    .map((f, i) => ({ f, i, p: priceOf(f), d: depOf(f), s: supplierOf(f) === "TBO" ? 0 : 1 }))
    .sort((a, b) => cmp(a.p, b.p) || cmp(a.d, b.d) || a.s - b.s || a.i - b.i)
    .map((x) => x.f);
}

export interface Balanced { list: AnyObj[]; replaced: number; tboKept: number }

/**
 * TBO's list + Bonton's list → one list. Every TBO fare is indexed by its twin
 * key; a Bonton fare whose twin(s) TBO also sells replaces them only when it
 * is strictly cheaper than the cheapest of them (a tie keeps TBO). Bonton's
 * own twins collapse to its cheapest. Everything else is added as it is.
 * With no Bonton fare, TBO's list comes back untouched (same array, same order).
 */
export function balanceFlightLists(tbo: AnyObj[], bonton: AnyObj[], priceOf: (f: AnyObj) => number): Balanced {
  const tboList = Array.isArray(tbo) ? tbo : [];
  if (!bonton.length) return { list: tbo, replaced: 0, tboKept: 0 };

  const tboAt = new Map<string, number[]>();
  tboList.forEach((f, i) => {
    const k = twinKey(f);
    if (!k) return;
    const at = tboAt.get(k);
    if (at) at.push(i); else tboAt.set(k, [i]);
  });

  const extra: AnyObj[] = [];
  const bestBonton = new Map<string, AnyObj>();
  for (const b of bonton) {
    const k = twinKey(b);
    if (!k) { extra.push(b); continue; }
    const cur = bestBonton.get(k);
    if (!cur || priceOf(b) < priceOf(cur)) bestBonton.set(k, b);
  }

  const placed = new Map<number, AnyObj>();
  const removed = new Set<number>();
  let replaced = 0;
  let tboKept = 0;
  for (const [k, b] of bestBonton) {
    const twins = tboAt.get(k);
    if (!twins) { extra.push(b); continue; }
    const cheapestTbo = Math.min(...twins.map((i) => priceOf(tboList[i])));
    if (priceOf(b) < cheapestTbo) {
      placed.set(twins[0], b);
      for (const i of twins.slice(1)) removed.add(i);
      replaced += twins.length;
    } else {
      tboKept++;
    }
  }

  const list: AnyObj[] = [];
  tboList.forEach((f, i) => { if (!removed.has(i)) list.push(placed.get(i) ?? f); });
  list.push(...extra);
  return { list: sortBalanced(list, priceOf), replaced, tboKept };
}

/* ───────────────────────── Bonton time budget ───────────────────────── */

/** How long Bonton may still take once TBO has answered (BONTON_SEARCH_GRACE_MS, default 8 s). */
export function bontonGraceMs(): number {
  const v = Number(process.env.BONTON_SEARCH_GRACE_MS);
  return Number.isFinite(v) && v >= 0 ? v : 8_000;
}

/** Once told to stop, how long Bonton's search may take to hand over the fares it has. */
const STOP_HANDOVER_MS = 1_500;

/**
 * The promise's value if it settles within `ms`. Out of time: with `stop`,
 * it is aborted and the search's fares so far are taken (a moment to hand them
 * over); else the fallback. Never rejects.
 */
export async function withinGrace<T>(p: Promise<T>, ms: number, fallback: T, stop?: AbortController): Promise<{ value: T; timedOut: boolean }> {
  let timer: NodeJS.Timeout | undefined;
  let outOfTime = false;
  const late = new Promise<{ value: T; timedOut: boolean }>((resolve) => {
    const giveUp = () => resolve({ value: fallback, timedOut: true });
    timer = setTimeout(() => {
      outOfTime = true;
      if (!stop) return giveUp();
      timer = setTimeout(giveUp, STOP_HANDOVER_MS);
      stop.abort(); // p now settles with what it has
    }, ms);
  });
  try {
    return await Promise.race([p.then((value) => ({ value, timedOut: outOfTime }), () => ({ value: fallback, timedOut: outOfTime })), late]);
  } finally {
    clearTimeout(timer);
  }
}

/* ───────────────────────── staff label ───────────────────────── */

/** Which results are Bonton's ("B"); every other result is TBO's ("T"). */
export interface SupplierTags { B: string[] }

/** May this caller see which supplier sells a fare? Plumtrips staff only: a
 *  Super Admin, or a HOUSE member in the HOUSE workspace (stored user, read
 *  fresh). Never a customer login or a demo session. */
export async function seesSupplier(req: AnyObj): Promise<boolean> {
  if (req?.user?.isDemoUser === true || req?.user?._demoImpersonation) return false;
  return isSuperAdmin(req as any) || isHouseSbtMember(req);
}

/**
 * A search reply, with `supplierTags` added for staff only; anyone else gets
 * the very same object back. The tags sit beside the results, never on a
 * flight: a chosen flight is sent on to bookings and requests a customer reads.
 */
export async function withSupplierTags<T extends AnyObj>(req: AnyObj, body: T): Promise<T & { supplierTags?: SupplierTags }> {
  if (!(await seesSupplier(req))) return body;
  const B: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) { v.forEach(walk); return; }
    if (!v || typeof v !== "object") return;
    if (isFlight(v)) { if (supplierOf(v) === "BONTON") B.push(String(v.ResultIndex)); return; }
    Object.values(v as AnyObj).forEach(walk);
  };
  walk(body);
  return { ...body, supplierTags: { B } };
}

/* ───────────────────────── the log line ───────────────────────── */

export interface SearchMix {
  journey: string;
  route: string;
  /** The final lists, one per direction / leg. */
  lists: AnyObj[][];
  replaced?: number;
  tboKept?: number;
  dropped?: Dropped;
  /** The balances the search gated on. */
  balances?: SearchBalances;
  bontonOn: boolean;
  bontonTimedOut?: boolean;
}

/** One line per search: results per supplier, twins replaced, cheapest supplier
 *  per list, and why Bonton fares were dropped (bontonBalance). */
export function logSearchMix(mix: SearchMix, priceOf: (f: AnyObj) => number): void {
  const results = { TBO: 0, BONTON: 0 };
  const cheapest: Array<FlightSupplier | null> = [];
  for (const list of mix.lists) {
    let best: AnyObj | null = null;
    let bestPrice = Infinity;
    for (const f of list || []) {
      if (!isFlight(f)) continue;
      results[supplierOf(f)]++;
      const p = priceOf(f);
      if (p < bestPrice) { bestPrice = p; best = f; }
    }
    cheapest.push(best ? supplierOf(best) : null);
  }
  const { cheapestBonton, ...dropped } = mix.dropped || noneDropped();
  const reading = mix.balances?.bontonReading;
  sbtLogger.info("[sbt-search] suppliers", {
    journey: mix.journey,
    route: mix.route,
    bontonOn: mix.bontonOn,
    results,
    duplicatesReplaced: mix.replaced || 0,
    duplicatesKeptTbo: mix.tboKept || 0,
    cheapestSupplier: cheapest.length === 1 ? cheapest[0] : cheapest,
    droppedForBalance: dropped,
    ...(reading ? { bontonBalance: {
      source: reading.source,
      ageMs: reading.ageMs,
      ...(dropped.BONTON ? {
        droppedBecause: reading.value == null ? "unreadable" : "low_balance",
        cheapestDroppedNet: cheapestBonton,
      } : {}),
    } } : {}),
    ...(mix.bontonTimedOut ? { bontonTimedOut: true } : {}),
  });
}
