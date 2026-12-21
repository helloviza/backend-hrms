// apps/backend/src/services/cstepFareRules.ts
//
// CSTEP flight options — one search fare's full cancellation / change rules
// (2026-12-21). Not on the search: a fare's rules cost one more supplier call
// each (TBO FareRule; Bonton's fare-rules call, up to half a minute), so they
// are read only when asked for — the Desk opening "See fare rules" on a
// result, and every LIVE option the Desk sends — then kept (CstepFareRulesCache,
// and on the sent option itself) so the same fare is never asked twice.
//
// Read from the sealed ref (cstepFlightOptions.ts FareRef): the supplier, its
// search session and result. The answer is neutral (FlightFareRules): windows
// and charges only, never the supplier or its text. Rules are as of the
// search, confirmed at booking (FARE_RULES_WORDING).
import CstepFareRulesCache from "../models/cstep/CstepFareRulesCache.js";
import logger from "../utils/logger.js";
import { bandsFor, bandsFromFareRules, bandsFromFareRuleTexts, type Band } from "./sbtFlightCancel.js";
import { FARE_RULES_WORDING, type FareRef, type FareRuleRow, type FlightFareRules } from "./cstepFlightOptions.js";

type AnyObj = Record<string, any>;
type Kind = "Cancellation" | "Reissue";

const TIMEOUT_MS = () => Number(process.env.CSTEP_FARE_RULES_TIMEOUT_MS) || 20_000;
export const RULES_UNAVAILABLE_NOTE = "The airline's detailed rules weren't available for this fare — the Travel Desk confirms them at booking.";
const SUPPLIER_WORD = /\b(tbo|bonton)(\s*holidays?)?\b/gi;

const inr = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

/** One band → what a traveller reads. Never the supplier's own wording when
 * it names itself; a charge is never guessed. */
function row(b: Band, kind: Kind): FareRuleRow {
  const f = b.fee;
  const charge =
    f.kind === "amount"
      ? f.amount === 0 ? "No airline charge" : inr(f.amount)
      : f.kind === "percent"
        ? `${f.pct}% of the fare`
        : f.kind === "none"
          ? kind === "Cancellation" ? "Non-refundable" : "Not permitted"
          : b.text.replace(SUPPLIER_WORD, "").replace(/\s+/g, " ").trim().slice(0, 80) || "As per airline rules";
  return { window: b.fromH <= 0 && b.toH == null ? "Any time before departure" : b.window, charge };
}

function rows(bands: Band[], kind: Kind): FareRuleRow[] {
  // Longest notice first, as airlines print them; one line per window (a
  // connection repeats them per journey).
  const seen = new Set<string>();
  return [...bands]
    .sort((a, b) => (b.toH ?? Infinity) - (a.toH ?? Infinity) || b.fromH - a.fromH)
    .map((b) => row(b, kind))
    .filter((r) => {
      const k = `${r.window}|${r.charge}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

export function rulesFromBands(cancel: Band[], change: Band[], now = new Date()): FlightFareRules {
  const cancellation = rows(cancel, "Cancellation");
  const chg = rows(change, "Reissue");
  if (!cancellation.length && !chg.length) return unavailable(now);
  return {
    status: "OK",
    asOf: now.toISOString(),
    cancellation,
    change: chg,
    note: "Airline charges per passenger; a change also pays any fare difference.",
    wording: FARE_RULES_WORDING,
  };
}

export const unavailable = (now = new Date()): FlightFareRules => ({
  status: "UNAVAILABLE",
  asOf: now.toISOString(),
  cancellation: [],
  change: [],
  note: RULES_UNAVAILABLE_NOTE,
  wording: FARE_RULES_WORDING,
});

/* ── the supplier calls ──────────────────────────────────────────────── */

export interface FareRuleDeps {
  /** TBO FareRule (TraceId + ResultIndex) → its raw reply. */
  tboFareRule: (traceId: string, resultIndex: string) => Promise<AnyObj>;
  /** Bonton's rules for a result index → TBO-shaped reply (Response.MiniFareRules). */
  bontonFareRules: (resultIndex: string) => Promise<AnyObj | null>;
}

const liveDeps: FareRuleDeps = {
  tboFareRule: async (traceId, resultIndex) => {
    const { getFareRule } = await import("./tbo.flight.service.js");
    return getFareRule({ TraceId: traceId, ResultIndex: resultIndex });
  },
  bontonFareRules: async (resultIndex) => {
    const { loadOfferByKey } = await import("./bonton/bontonFlights.js");
    const { offerKeyOf } = await import("./bonton/bontonShape.js");
    const { bontonFareRulesReply } = await import("./bonton/bontonRules.js");
    const offer = await loadOfferByKey(offerKeyOf(resultIndex));
    return offer ? bontonFareRulesReply(offer) : null;
  },
};

/** The bundled mock (TBO_ENV=mock): rules that follow the fare's refundability. */
function mockMini(refundable?: boolean): AnyObj[] {
  const r = (Type: string, From: string, To: string, Details: string) => ({ JourneyPoints: "", Type, From, To, Unit: "Days", Details });
  return refundable
    ? [r("Cancellation", "3", "", "INR 1,500"), r("Cancellation", "0", "3", "INR 3,000"), r("Reissue", "3", "", "INR 1,250"), r("Reissue", "0", "3", "INR 2,250")]
    : [r("Cancellation", "0", "", "Non Refundable"), r("Reissue", "3", "", "INR 2,999"), r("Reissue", "0", "3", "INR 3,499")];
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p.finally(() => clearTimeout(t)), new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error("timeout")), ms); })]);
}

/** p, or null if it hasn't settled within ms (p carries on). */
export function withinMs<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let t: NodeJS.Timeout;
  return Promise.race([p.finally(() => clearTimeout(t)), new Promise<null>((r) => { t = setTimeout(() => r(null), ms); })]);
}

let fetches = 0;
/** Supplier calls made (not answered from the cache) — for tests. */
export const fareRuleFetchCount = () => fetches;

/** One fare's rules straight from its supplier (no cache). Never throws. */
export async function fetchFareRules(ref: FareRef, ctx: { refundable?: boolean }, deps: FareRuleDeps = liveDeps): Promise<FlightFareRules> {
  fetches++;
  const both = (src: (k: Kind) => Band[]) => rulesFromBands(src("Cancellation"), src("Reissue"));
  const fromMini = () => (ref.mini?.length ? both((k) => bandsFor([ref.mini], k)) : unavailable());
  try {
    if (ref.supplier === "TBO" && process.env.TBO_ENV === "mock") {
      // Mock only: a slow supplier, for tests and local QC.
      const lag = Number(process.env.CSTEP_MOCK_FARE_RULES_DELAY_MS) || 0;
      if (lag) await new Promise((r) => setTimeout(r, lag));
      return both((k) => bandsFor([mockMini(ctx.refundable)], k));
    }
    if (ref.supplier === "TBO") {
      if (!ref.traceId || !ref.resultIndex) return fromMini();
      const reply = await withTimeout(deps.tboFareRule(ref.traceId, ref.resultIndex), TIMEOUT_MS());
      const fr = reply?.Response?.FareRules ?? reply?.FareRules;
      const structured = both((k) => bandsFromFareRules(fr, k));
      if (structured.status === "OK") return structured;
      const texts = both((k) => bandsFromFareRuleTexts(fr, k));
      if (texts.status === "OK") return texts;
      if (reply?.Response?.Error?.ErrorCode) {
        logger.warn("[CSTEP fare rules] TBO FareRule refused", { errCode: reply.Response.Error.ErrorCode });
      }
      return fromMini(); // the search's own short rules, when it sent any
    }
    if (!ref.resultIndex) return unavailable();
    const reply = await withTimeout(deps.bontonFareRules(ref.resultIndex), TIMEOUT_MS());
    const mini = reply?.Response?.MiniFareRules;
    return mini ? both((k) => bandsFor(mini, k)) : unavailable();
  } catch (err: any) {
    logger.warn("[CSTEP fare rules] not read", { supplier: ref.supplier, error: err?.message });
    return fromMini();
  }
}

/* ── kept per fare ───────────────────────────────────────────────────── */

const inFlight = new Map<string, Promise<FlightFareRules>>();

/**
 * One fare's rules, read once: the cache, else the call already under way,
 * else a new one. Only rules that were read are kept (an unavailable answer
 * may be asked again).
 */
export async function cachedFareRules(key: string, ref: FareRef, ctx: { refundable?: boolean }, deps: FareRuleDeps = liveDeps): Promise<FlightFareRules> {
  const hit = (await CstepFareRulesCache.findOne({ key }).lean().catch(() => null)) as AnyObj | null;
  if (hit?.rules) return hit.rules as FlightFareRules;
  const running = inFlight.get(key);
  if (running) return running;
  const p = (async () => {
    const rules = await fetchFareRules(ref, ctx, deps);
    if (rules.status === "OK") {
      await CstepFareRulesCache.updateOne({ key }, { $setOnInsert: { key, rules, createdAt: new Date() } }, { upsert: true }).catch(() => {});
    }
    return rules;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}
