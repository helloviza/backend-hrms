// A Bonton fare's cancellation / reissue rules: read once, kept on the offer
// for the life of its session, and fetched ahead of the pop-up. Bonton takes
// from under a second to half a minute per fare, depending on the airline.
import SBTBontonOffer from "../../models/SBTBontonOffer.js";
import { sbtLogger } from "../../utils/logger.js";
import { callerScope } from "../sbtPaymentGate.js";
import { bontonFareRules } from "./bontonClient.js";
import { parseBontonFareRules, type FlatRule } from "./bontonFareRules.js";
import { offerKeyOf } from "./bontonShape.js";

type AnyObj = Record<string, any>;
type Rules = { html: string; rules: FlatRule[] };
type Outcome = "read" | "no_charges" | "failed";

const posInt = (k: string, dflt: number) => {
  const n = Math.floor(Number(process.env[k]));
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
/** Prefetch calls to Bonton at one time, over all searches. */
const CONCURRENCY = () => posInt("BONTON_RULES_CONCURRENCY", 4);
/** Failures in a row that end a search's prefetch. */
const FAILURES_MAX = 3;

/* ───────────────────────── one fare ───────────────────────── */

// One ask at a time per fare (prefetch, pop-up and review page may all want it).
const inFlight = new Map<string, Promise<Rules>>();

const kept = (offer: AnyObj, retry: boolean): Rules | null =>
  offer.fareRules?.html && (offer.fareRules.rules?.length || !retry) ? offer.fareRules : null;

/** The fare's rules: kept ones, else Bonton's. `retry` asks again when the
 *  kept reply named no charge. Throws when Bonton gives none. */
async function readFareRules(offer: AnyObj, retry = false): Promise<Rules> {
  const have = kept(offer, retry);
  if (have) return have;
  let p = inFlight.get(offer.key);
  if (!p) {
    p = (async () => {
      const raw = await bontonFareRules({ id: offer.id, sId: offer.sId, tId: offer.tId || "" });
      const html = raw.replace(/bonton\s*(holidays?)?/gi, "the airline"); // customers never see the supplier
      const rules = parseBontonFareRules(html, `${offer.origin}-${offer.destination}`);
      if (html.trim()) await SBTBontonOffer.updateOne({ key: offer.key }, { $set: { fareRules: { html, rules } } }).catch(() => {});
      if (!rules.length) {
        sbtLogger.warn("[bonton] fare rules not understood", { airline: offer.airline, text: html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").slice(0, 300) });
      }
      return { html, rules };
    })().finally(() => inFlight.delete(offer.key));
    inFlight.set(offer.key, p);
  }
  return p;
}

/* ───────────────────────── asked by the page ───────────────────────── */

// Per search: fares the pages asked for, and how many were ready by then.
const asked = new Map<string, Map<string, boolean>>();
const searchKey = (offer: AnyObj) => `${offer.userId}|${new Date(offer.searchedAt).toISOString()}`;

function logAsked(offer: AnyObj, ready: boolean, waitMs: number, outcome: Outcome) {
  const k = searchKey(offer);
  if (!asked.has(k)) {
    if (asked.size >= 500) asked.delete(asked.keys().next().value!);
    asked.set(k, new Map());
  }
  const fares = asked.get(k)!;
  if (!fares.has(offer.key)) fares.set(offer.key, ready); // the first ask counts
  sbtLogger.info("[bonton] fare rules asked by a page", {
    search: new Date(offer.searchedAt).toISOString(), route: `${offer.origin}-${offer.destination}`, airline: offer.airline,
    ready, waitMs, outcome,
    searchAsked: fares.size, searchReady: [...fares.values()].filter(Boolean).length,
  });
}

/** Fare rules as TBO's FareRule reply: the HTML in FareRuleDetail, and the
 *  charges read from it as flat rules (empty = not understood). */
export async function bontonFareRulesReply(offer: AnyObj, retry = false): Promise<AnyObj> {
  const started = Date.now();
  const ready = !!kept(offer, retry);
  let got: Rules;
  try {
    got = await readFareRules(offer, retry);
  } catch (err) {
    logAsked(offer, ready, Date.now() - started, "failed");
    throw err;
  }
  logAsked(offer, ready, Date.now() - started, got.rules.length ? "read" : "no_charges");
  return {
    Response: {
      ResponseStatus: 1,
      Error: { ErrorCode: 0, ErrorMessage: "" },
      FareRules: [{ Origin: offer.origin, Destination: offer.destination, Airline: "", FareBasisCode: "", FareRuleDetail: got.html, FareRestriction: "" }],
      MiniFareRules: got.rules.length ? [got.rules] : [],
    },
  };
}

/* ───────────────────────── prefetch ───────────────────────── */

let running = 0;
const waiting: Array<() => void> = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= CONCURRENCY()) await new Promise<void>((go) => waiting.push(go)); // the finisher hands its place on
  else running++;
  try { return await work(); } finally {
    const next = waiting.shift();
    if (next) next(); else running--;
  }
}

// A user's newer search ends the prefetch of the one before.
const latest = new Map<string, symbol>();

/**
 * Read the rules of a search's Bonton fares in the background, cheapest first.
 * Call without waiting; never throws. Off with SBT_BONTON_RULES_PREFETCH=false.
 */
export async function prefetchBontonRules(req: AnyObj, lists: AnyObj[][]): Promise<void> {
  const user = callerScope(req).userId;
  const me = Symbol();
  latest.set(user, me);
  try {
    if (process.env.SBT_BONTON_RULES_PREFETCH === "false") return;
    const keys = lists.flat()
      .map((f) => ({ key: offerKeyOf(f?.ResultIndex), price: Number(f?.Fare?.PublishedFare) || 0 }))
      .filter((f) => f.key)
      .sort((a, b) => a.price - b.price)
      .map((f) => f.key as string);
    if (!keys.length) return;

    const started = Date.now();
    const calls: Array<{ airline: string; ms: number; outcome: Outcome }> = [];
    let failuresInARow = 0;
    let search = "", route = "", skipped = 0;
    await Promise.all(keys.map((key) => slot(async () => {
      if (latest.get(user) !== me || failuresInARow >= FAILURES_MAX) { skipped++; return; }
      let offer: AnyObj | null = null;
      const t = Date.now();
      let outcome: Outcome;
      try {
        offer = await SBTBontonOffer.findOne({ key }).lean(); // fresh: a page may have read it already
        if (!offer) return;
        search = new Date(offer.searchedAt).toISOString();
        route ||= `${offer.origin}-${offer.destination}`;
        if (kept(offer, false)) return;
        outcome = (await readFareRules(offer)).rules.length ? "read" : "no_charges";
        failuresInARow = 0;
      } catch {
        outcome = "failed";
        failuresInARow++;
      }
      calls.push({ airline: offer?.airline || "?", ms: Date.now() - t, outcome });
    })));

    const sum = (l: typeof calls) => ({
      calls: l.length,
      avgMs: l.length ? Math.round(l.reduce((n, c) => n + c.ms, 0) / l.length) : 0,
      maxMs: Math.max(0, ...l.map((c) => c.ms)),
      read: l.filter((c) => c.outcome === "read").length,
      noCharges: l.filter((c) => c.outcome === "no_charges").length,
      failed: l.filter((c) => c.outcome === "failed").length,
    });
    sbtLogger.info("[bonton] fare rules prefetched", {
      search, route, fares: keys.length, ...sum(calls), skipped,
      stopped: !skipped ? undefined : failuresInARow >= FAILURES_MAX ? "failures" : "newer_search",
      totalMs: Date.now() - started,
      byAirline: Object.fromEntries([...new Set(calls.map((c) => c.airline))].sort().map((a) => [a, sum(calls.filter((c) => c.airline === a))])),
    });
  } catch (err: any) {
    sbtLogger.warn("[bonton] fare rules prefetch ended early", { err: err?.message });
  } finally {
    if (latest.get(user) === me) latest.delete(user);
  }
}
