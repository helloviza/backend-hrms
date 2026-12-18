// Bonton in the flight booking pages: search, fare quote, fare rules and
// add-ons, all answered in the shapes the pages already read (bontonShape.ts).
// Only called when Bonton is on for the request (services/flightSuppliers/settings.ts).
import { randomUUID } from "node:crypto";
import SBTBontonOffer from "../../models/SBTBontonOffer.js";
import { sbtLogger } from "../../utils/logger.js";
import { callerScope } from "../sbtPaymentGate.js";
import {
  bontonSearch, bontonNext, newSearchStats, bontonFareQuote, bontonSsrMealBaggage,
} from "./bontonClient.js";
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

/** Minutes a fare whose price check Bonton refused stays out of new searches
 *  (BONTON_REFUSED_HIDE_MIN, default 20; 0 = never hidden). Bonton answers a
 *  repeat search from its cache in about a second with the same fares, so
 *  without this the customer meets the same refusal again (LKO-BOM, 18 Dec
 *  2026: 9 searches in 4 minutes). */
const REFUSED_HIDE_MS = () => {
  const n = Number(process.env.BONTON_REFUSED_HIDE_MIN);
  return (Number.isFinite(n) && n >= 0 ? n : 20) * 60_000;
};

const outboundSegs = (flt: AnyObj): AnyObj[] =>
  (Array.isArray(flt?.fltseg) ? flt.fltseg : []).filter((x: AnyObj) => x && x.isreturn !== true);

/** "6E 2134 / 6E 571". */
export const flightNoOf = (flt: AnyObj) =>
  outboundSegs(flt).map((x) => `${String(x.airco || "").trim()} ${String(x.fltno || "").trim()}`.trim()).join(" / ");

export const fareClassOf = (flt: AnyObj) => String(flt?.farcls || outboundSegs(flt)[0]?.farcls || "");

/** The same fare in any search: flights, departure, fare class, seats asked for. */
export function productKeyOf(flt: AnyObj, seats: number): string {
  const segs = outboundSegs(flt);
  return [flightNoOf(flt), String(segs[0]?.deptm || flt?.stdt || "").slice(0, 16), fareClassOf(flt), seats].join("|");
}

/** Products refused at price check within the hide window. Never rejects. */
async function refusedProducts(): Promise<Set<string>> {
  const ms = REFUSED_HIDE_MS();
  if (!ms) return new Set();
  try {
    const rows = (await SBTBontonOffer.find({ "quoteRefused.at": { $gte: new Date(Date.now() - ms) } }, { productKey: 1 }).lean()) as AnyObj[];
    return new Set(rows.map((r) => String(r.productKey || "")).filter(Boolean));
  } catch {
    return new Set();
  }
}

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
  const hiddenP = refusedProducts();
  let hiddenRefused = 0;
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
    const fromNext = new Set(pages.map((f) => String(f.id)));
    flights.push(...pages.slice(0, cap - flights.length));
    const hidden = await hiddenP;
    if (hidden.size) {
      const kept = flights.filter((f) => !hidden.has(productKeyOf(f, adt + chd)));
      hiddenRefused = flights.length - kept.length;
      flights.splice(0, flights.length, ...kept);
    }
    if (!flights.length) {
      sbtLogger.info("[bonton] search: no flights", { ...timing(), ...(hiddenRefused ? { hiddenRefused } : {}) });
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
      airline: String(flt.fltseg?.[0]?.airco || ""),
      purpr: Number(flt.purpr) || 0,
      salpr: Number(flt.salpr) || 0,
      isDomestic: flt.isdom !== false,
      isRefundable: flt.isrf === true,
      isLCC: flt.islcc === true,
      origin: String(p.origin || "").toUpperCase(),
      destination: String(p.destination || "").toUpperCase(),
      departAt: String(flt.stdt || flt.fltseg?.[0]?.deptm || ""),
      adt, chd, inf,
      flightNo: flightNoOf(flt),
      fareClass: fareClassOf(flt),
      searchComplete: stats.complete,
      fromNext: fromNext.has(String(flt.id)),
      productKey: productKeyOf(flt, adt + chd),
    })).filter((r) => r.sId && r.id);
    if (!rows.length) return [];
    await SBTBontonOffer.insertMany(rows, { ordered: false });
    sbtLogger.info("[bonton] search", { ...timing(), results: rows.length, ...(hiddenRefused ? { hiddenRefused } : {}) });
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

/** Add-ons (meals + bags) for a quoted Bonton result, TBO-shaped. */
export async function bontonSsrReply(offer: AnyObj): Promise<AnyObj> {
  if (!offer.dId) return tboSsrOfMealBaggage(null);
  return tboSsrOfMealBaggage(await bontonSsrMealBaggage(String(offer.dId)));
}
