// Bonton in the flight booking pages: search, fare quote, fare rules and
// add-ons, all answered in the shapes the pages already read (bontonShape.ts).
// Only called when bontonEnabledFor(req) is true (bontonSwitch.ts).
import { randomUUID } from "node:crypto";
import SBTBontonOffer from "../../models/SBTBontonOffer.js";
import { sbtLogger } from "../../utils/logger.js";
import { callerScope } from "../sbtPaymentGate.js";
import {
  bontonSearch, bontonNext, newSearchStats, bontonFareQuote, bontonFareRules, bontonSsrMealBaggage,
} from "./bontonClient.js";
import { parseBontonFareRules } from "./bontonFareRules.js";
import { isBontonError } from "./bontonErrors.js";
import {
  tboResultOfFlight, usableFlight, tboQuoteResults, tboSsrOfMealBaggage,
  bontonCabin, offerKeyOf, bontonSessionTtlMs,
} from "./bontonShape.js";

type AnyObj = Record<string, any>;

export interface BontonOneWay {
  origin: string;
  destination: string;
  departDate: string;
  adults: number;
  children: number;
  infants: number;
  cabinClass?: unknown;
}

const BONTON_SEARCH_MAX = () => {
  const n = Number(process.env.BONTON_SEARCH_MAX_RESULTS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 200) : 60;
};

/**
 * One one-way Bonton search: its results as TBO-shaped flights (NET figures;
 * the route applies the same margin as TBO's) and each result's ids kept on
 * the server. Never throws: Bonton being down leaves TBO's results alone.
 * When `stop` aborts it finishes at once with the fares received so far.
 */
export async function searchBontonOneWay(req: AnyObj, p: BontonOneWay, stop?: AbortSignal): Promise<AnyObj[]> {
  const started = Date.now();
  const stats = newSearchStats();
  // One line per search, whatever its outcome: how fast Bonton answered. No
  // passenger, user or workspace in it.
  const timing = () => ({
    route: `${p.origin}-${p.destination}`, batches: stats.batches, firstBatchMs: stats.firstBatchMs,
    firstFaresMs: stats.firstFaresMs, lastBatchMs: stats.lastBatchMs, fares: stats.fares,
    complete: stats.complete, ms: Date.now() - started,
  });
  try {
    const adt = Math.max(1, Number(p.adults) || 1);
    const chd = Math.max(0, Number(p.children) || 0);
    const inf = Math.max(0, Number(p.infants) || 0);
    const data = await bontonSearch({
      org: String(p.origin || "").toUpperCase(),
      dst: String(p.destination || "").toUpperCase(),
      ddt: String(p.departDate || "").slice(0, 10),
      rdt: "",
      cbcls: bontonCabin(p.cabinClass),
      fartyp: "Regular",
      adt, chd, inf,
      mcty: [],
      tid: "",
    }, { stop, stats });
    const cap = BONTON_SEARCH_MAX();
    const first: AnyObj[] = Array.isArray(data?.flt) ? data!.flt : [];
    const flights: AnyObj[] = first.filter(usableFlight).slice(0, cap);
    // Fewer than the cap from a finished search: ask Bonton's Next for more, up to the cap.
    const pages = stats.complete
      ? await nextPages(data, first.length, cap - flights.length, new Set(flights.map((f) => String(f.id))), stop)
      : [];
    flights.push(...pages.slice(0, cap - flights.length));
    if (!flights.length) {
      sbtLogger.info("[bonton] search: no flights", timing());
      return [];
    }
    const sId = String(data?.sId || "");
    const { userId, workspaceId } = callerScope(req);
    const searchedAt = new Date();
    const rows = flights.map((flt) => ({
      key: randomUUID().replace(/-/g, ""),
      userId, workspaceId, searchedAt,
      sId: String(flt.sId || sId),
      id: String(flt.id),
      tId: String(flt.tId || ""),
      stid: String(data?.stid || ""),
      purpr: Number(flt.purpr) || 0,
      salpr: Number(flt.salpr) || 0,
      isDomestic: flt.isdom !== false,
      isRefundable: flt.isrf === true,
      isLCC: flt.islcc === true,
      origin: String(p.origin || "").toUpperCase(),
      destination: String(p.destination || "").toUpperCase(),
      departAt: String(flt.stdt || flt.fltseg?.[0]?.deptm || ""),
      adt, chd, inf,
    })).filter((r) => r.sId && r.id);
    if (!rows.length) return [];
    await SBTBontonOffer.insertMany(rows, { ordered: false });
    sbtLogger.info("[bonton] search", { ...timing(), results: rows.length });
    const byId = new Map(rows.map((r) => [r.id, r.key]));
    return flights
      .filter((flt) => byId.has(String(flt.id)))
      .map((flt) => tboResultOfFlight(flt, byId.get(String(flt.id))!, { adt, chd, inf }));
  } catch (err: any) {
    sbtLogger.warn("[bonton] search failed — TBO results only", {
      ...timing(), code: isBontonError(err) ? err.code : undefined, err: err?.message,
    });
    return [];
  }
}

const NEXT_PAGES_MAX = 5;

/**
 * More results of a search through Bonton's Next (stid + skip/take), until
 * `want` usable new flights are in, a page comes back empty or short, or
 * NEXT_PAGES_MAX pages. A failed page, or `stop`, ends the paging with what is
 * already in (never fails the search).
 */
async function nextPages(data: AnyObj | null, received: number, want: number, seen: Set<string>, stop?: AbortSignal): Promise<AnyObj[]> {
  const stid = String(data?.stid || "");
  const out: AnyObj[] = [];
  if (!stid || want <= 0 || received <= 0) return out;
  const isdom = (Array.isArray(data?.flt) ? data!.flt : []).every((f: AnyObj) => f?.isdom !== false);
  const stopped = new Promise<null>((resolve) => {
    if (stop?.aborted) resolve(null);
    stop?.addEventListener("abort", () => resolve(null), { once: true });
  });
  let skip = received;
  for (let page = 0; page < NEXT_PAGES_MAX && out.length < want && !stop?.aborted; page++) {
    const take = want - out.length;
    let reply: AnyObj | null;
    try {
      reply = await Promise.race([bontonNext({ stid, skip, take, isdom, isret: false }), stopped]);
    } catch (err: any) {
      sbtLogger.warn("[bonton] search next page failed — results so far kept", { code: isBontonError(err) ? err.code : undefined, err: err?.message });
      break;
    }
    if (!reply) break; // out of time
    const more: AnyObj[] = Array.isArray(reply?.flt) ? reply.flt : Array.isArray(reply) ? reply : [];
    if (!more.length) break;
    skip += more.length;
    for (const f of more) {
      const id = String(f?.id || "");
      if (!usableFlight(f) || seen.has(id)) continue;
      seen.add(id);
      out.push(f);
    }
    if (more.length < take) break;
  }
  return out;
}

/** The caller's own offer for a Bonton ResultIndex (null when unknown / not theirs). */
export async function loadOffer(req: AnyObj, resultIndex: unknown): Promise<AnyObj | null> {
  const key = offerKeyOf(resultIndex);
  if (!key) return null;
  const { userId, workspaceId } = callerScope(req);
  const offer = (await SBTBontonOffer.findOne({ key }).lean()) as AnyObj | null;
  if (!offer || offer.userId !== userId || offer.workspaceId !== workspaceId) return null;
  return offer;
}

export async function loadOfferByKey(key: string): Promise<AnyObj | null> {
  return key ? ((await SBTBontonOffer.findOne({ key }).lean()) as AnyObj | null) : null;
}

/** Fare quote for a Bonton result: TBO-shaped Results (NET figures) + session facts. */
export async function quoteBontonOffer(offer: AnyObj, resultIndex: string) {
  const d = await bontonFareQuote({ id: offer.id, rId: "", sId: offer.sId, owtId: offer.tId || "", rwtId: "" });
  const ttlMs = bontonSessionTtlMs(d.sstm);
  const flags = {
    isp: d.isp === true, ispcd: d.ispcd === true, isg: d.isg === true,
    isgm: d.isgm === true, isadr: d.isadr === true, isd: d.isd !== false,
  };
  await SBTBontonOffer.updateOne(
    { key: offer.key },
    { $set: { dId: String(d.dId), quotedAt: new Date(), sessionTtlMs: ttlMs, quoteFlags: flags, quotedPurpr: Number(d.prpr) || 0, quotedSalpr: Number(d.slpr) || 0 } },
  );
  return { results: tboQuoteResults(d, resultIndex), dId: String(d.dId), ttlMs, flags, raw: d };
}

// One ask at a time per fare (pop-up and review page may both want it).
const rulesInFlight = new Map<string, Promise<{ html: string; rules: unknown[] }>>();

async function readFareRules(offer: AnyObj): Promise<{ html: string; rules: unknown[] }> {
  if (offer.fareRules?.rules?.length) return offer.fareRules;
  let p = rulesInFlight.get(offer.key);
  if (!p) {
    p = (async () => {
      const raw = await bontonFareRules({ id: offer.id, sId: offer.sId, tId: offer.tId || "" });
      const html = raw.replace(/bonton\s*(holidays?)?/gi, "the airline"); // customers never see the supplier
      const rules = parseBontonFareRules(html, `${offer.origin}-${offer.destination}`);
      if (rules.length) await SBTBontonOffer.updateOne({ key: offer.key }, { $set: { fareRules: { html, rules } } }).catch(() => {});
      else sbtLogger.warn("[bonton] fare rules not understood", { text: html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").slice(0, 300) });
      return { html, rules };
    })().finally(() => rulesInFlight.delete(offer.key));
    rulesInFlight.set(offer.key, p);
  }
  return p;
}

/** Fare rules as TBO's FareRule reply: the HTML in FareRuleDetail, and the
 *  charges read from it as flat rules (empty = not understood). */
export async function bontonFareRulesReply(offer: AnyObj): Promise<AnyObj> {
  const { html, rules } = await readFareRules(offer);
  return {
    Response: {
      ResponseStatus: 1,
      Error: { ErrorCode: 0, ErrorMessage: "" },
      FareRules: [{ Origin: offer.origin, Destination: offer.destination, Airline: "", FareBasisCode: "", FareRuleDetail: html, FareRestriction: "" }],
      MiniFareRules: rules.length ? [rules] : [],
    },
  };
}

/** Add-ons (meals + bags) for a quoted Bonton result, TBO-shaped. */
export async function bontonSsrReply(offer: AnyObj): Promise<AnyObj> {
  if (!offer.dId) return tboSsrOfMealBaggage(null);
  return tboSsrOfMealBaggage(await bontonSsrMealBaggage(String(offer.dId)));
}
