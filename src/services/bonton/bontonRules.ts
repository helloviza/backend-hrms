// A Bonton fare's cancellation / reissue rules: read once, kept on the offer
// for the life of its session, and fetched ahead of the pop-up. Bonton takes
// from under a second to half a minute per fare, depending on the airline.
import SBTBontonOffer from "../../models/SBTBontonOffer.js";
import { sbtLogger } from "../../utils/logger.js";
import { callerScope } from "../sbtPaymentGate.js";
import { bontonFareRules } from "./bontonClient.js";
import { parseBontonFareRules, noRuleKind, type FlatRule } from "./bontonFareRules.js";
import { BontonError } from "./bontonErrors.js";
import { offerKeyOf } from "./bontonShape.js";

type AnyObj = Record<string, any>;
type Rules = { html: string; rules: FlatRule[] };
type Outcome = "read" | "no_charges" | "failed";

const posInt = (k: string, dflt: number) => {
  const n = Math.floor(Number(process.env[k]));
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
/** Fare-rules calls to Bonton at one time, over all searches and pages. */
const CONCURRENCY = () => posInt("BONTON_RULES_CONCURRENCY", 4);
/** Failures in a row that end a search's prefetch. */
const FAILURES_MAX = 3;

/* ───────────────────────── the queue ───────────────────────── */

// A page's fares go before every background one, and the background never takes
// the last place, so an opened pop-up normally starts at once.
const pageQueue: Array<() => void> = [];
const backgroundQueue: Array<() => void> = [];
let running = 0;
let runningBackground = 0;

function startNext() {
  const max = CONCURRENCY();
  while (running < max) {
    const page = pageQueue.shift();
    const go = page ?? (runningBackground < Math.max(1, max - 1) ? backgroundQueue.shift() : undefined);
    if (!go) return;
    running++;
    if (!page) runningBackground++;
    go();
  }
}

async function inTurn<T>(by: "page" | "background", work: () => Promise<T>): Promise<T> {
  await new Promise<void>((go) => { (by === "page" ? pageQueue : backgroundQueue).push(go); startNext(); });
  try { return await work(); } finally {
    running--;
    if (by === "background") runningBackground--;
    startNext();
  }
}

/* ───────────────────────── one fare ───────────────────────── */

// Fares being asked for, or waiting at the front for a page: never asked twice.
const inFlight = new Map<string, Promise<Rules>>();

const kept = (offer: AnyObj, retry: boolean): Rules | null =>
  offer.fareRules?.html && (offer.fareRules.rules?.length || !retry) ? offer.fareRules : null;

function once(key: string, work: () => Promise<Rules>): Promise<Rules> {
  const p = work().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

/** Ask Bonton and keep the reply. Throws when Bonton gives none. */
async function askBonton(offer: AnyObj): Promise<Rules> {
  const raw = await bontonFareRules({ id: offer.id, sId: offer.sId, tId: offer.tId || "" });
  const html = raw.replace(/bonton\s*(holidays?)?/gi, "the airline"); // customers never see the supplier
  const rules = parseBontonFareRules(html, `${offer.origin}-${offer.destination}`);
  const kind = rules.length ? null : noRuleKind(html);
  const text = () => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  // "Response is null. Flight not found" is a failed call, not the fare's rules:
  // never kept (the page offers Retry).
  if (kind === "error_reply") {
    sbtLogger.warn("[bonton] fare rules not understood", { airline: offer.airline, kind, text: text().slice(0, 300) });
    throw new BontonError("Bonton fare-rules: no rules in the reply", { code: "BAD_REPLY", op: "fare-rules" });
  }
  await SBTBontonOffer.updateOne({ key: offer.key }, { $set: { fareRules: { html, rules } } }).catch(() => {});
  // no_figures: the reply names no charge (nothing to read); unread: a layout
  // not read yet, with enough of its text to add it.
  if (kind) sbtLogger.warn("[bonton] fare rules not understood", { airline: offer.airline, kind, text: text().slice(0, kind === "unread" ? 2000 : 300) });
  return { html, rules };
}

/** For a page: the kept rules, else the call already under way, else a new one
 *  at the front of the queue. `retry` asks again when no charge was named. */
async function rulesForPage(offer: AnyObj, retry: boolean): Promise<Rules> {
  const have = kept(offer, retry);
  if (have) return have;
  return inFlight.get(offer.key) ?? once(offer.key, () => inTurn("page", async () => {
    // The background may have finished this fare since the page's offer was read.
    const now = retry ? null : await SBTBontonOffer.findOne({ key: offer.key }).lean();
    return (now && kept(now, false)) || askBonton(offer);
  }));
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
    got = await rulesForPage(offer, retry);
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
    const failures: Record<string, number> = {}; // why, by Bonton's code
    let search = "", route = "", skipped = 0, byPage = 0;
    await Promise.all(keys.map((key) => inTurn("background", async () => {
      if (latest.get(user) !== me || failuresInARow >= FAILURES_MAX) { skipped++; return; }
      if (inFlight.has(key)) { byPage++; return; } // a page got there first
      let offer: AnyObj | null = null;
      const t = Date.now();
      let outcome: Outcome;
      try {
        offer = await SBTBontonOffer.findOne({ key }).lean(); // fresh: a page may have read it already
        if (!offer) return;
        search = new Date(offer.searchedAt).toISOString();
        route ||= `${offer.origin}-${offer.destination}`;
        if (kept(offer, false) || inFlight.has(key)) { byPage++; return; }
        const found = offer;
        outcome = (await once(key, () => askBonton(found))).rules.length ? "read" : "no_charges";
        failuresInARow = 0;
      } catch (err: any) {
        const code = String(err?.code || "ERROR");
        failures[code] = (failures[code] || 0) + 1;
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
      search, route, fares: keys.length, ...sum(calls), byPage, skipped, failures: Object.keys(failures).length ? failures : undefined,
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
