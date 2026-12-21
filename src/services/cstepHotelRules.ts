// apps/backend/src/services/cstepHotelRules.ts
//
// CSTEP travel-options loop — one hotel rate's cancellation policy
// (2026-12-21), the hotel twin of cstepFareRules.ts. Not on the search
// result: the search's own tiers are only TBO's first word; the confirmed
// policy is TBO's PreBook for the rate (one more call, non-binding — it holds
// nothing and books nothing). So it is read only when asked for — the Desk
// opening "See cancellation policy" on a rate, and every LIVE rate the Desk
// sends — then kept (CstepFareRulesCache, and on the sent option itself).
//
// Read from the sealed ref (cstepHotelOptions.ts HotelRef): the BookingCode,
// and the search's tiers as the fallback when PreBook can't be read (the rate
// session is 40 min). The answer is neutral (HotelStayRules): windows and
// shares of the stay, never the supplier, never our net.
import CstepFareRulesCache from "../models/cstep/CstepFareRulesCache.js";
import logger from "../utils/logger.js";
import { hotelRulesFromTiers, unavailableHotelRules, type HotelRef, type HotelStayRules } from "./cstepHotelOptions.js";

type AnyObj = Record<string, any>;

const TIMEOUT_MS = () => Number(process.env.CSTEP_HOTEL_RULES_TIMEOUT_MS) || 20_000;

export interface HotelRuleDeps {
  /** TBO PreBook for one BookingCode → its raw reply. */
  tboPrebook: (bookingCode: string) => Promise<AnyObj | null>;
}

const liveDeps: HotelRuleDeps = {
  tboPrebook: async (bookingCode) => {
    const { TBO_URLS } = await import("../config/tboUrls.js");
    const { hotelAuthHeader } = await import("./tbo.hotel.shared.js");
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), TIMEOUT_MS());
    try {
      const r = await fetch(TBO_URLS.PREBOOK, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: hotelAuthHeader() },
        body: JSON.stringify({ BookingCode: bookingCode, PaymentMode: "Limit" }),
        signal: ac.signal,
      });
      return (await r.json().catch(() => null)) as AnyObj | null;
    } finally {
      clearTimeout(t);
    }
  },
};

let fetches = 0;
/** Supplier reads made (not answered from the cache) — for tests. */
export const hotelRuleFetchCount = () => fetches;

/** One rate's policy straight from the supplier (no cache). Never throws. */
export async function fetchHotelRules(ref: HotelRef, ctx: { refundable?: boolean }, deps: HotelRuleDeps = liveDeps): Promise<HotelStayRules> {
  fetches++;
  const base = { refundable: ctx.refundable, net: ref.net, checkIn: ref.checkIn };
  const fromSearch = () => (ref.tiers?.length ? hotelRulesFromTiers(ref.tiers, base) : unavailableHotelRules());
  try {
    if (process.env.TBO_ENV === "mock") {
      // Mock only: a slow supplier, for tests and local QC.
      const lag = Number(process.env.CSTEP_MOCK_HOTEL_RULES_DELAY_MS) || 0;
      if (lag) await new Promise((r) => setTimeout(r, lag));
      return fromSearch();
    }
    if (!ref.bookingCode) return fromSearch();
    const reply = await deps.tboPrebook(ref.bookingCode);
    const code = reply?.Status?.Code;
    const room = reply?.HotelResult?.[0]?.Rooms?.[0] ?? reply?.PreBookResult?.HotelResult?.[0]?.Rooms?.[0];
    if ((code !== undefined && Number(code) !== 200) || !room) {
      logger.warn("[CSTEP hotel rules] PreBook did not confirm the policy", { code: code ?? null });
      return fromSearch();
    }
    const tiers = Array.isArray(room.CancelPolicies) ? room.CancelPolicies : [];
    const net = Number(room.NetAmount ?? room.TotalFare);
    const refundable = typeof room.IsRefundable === "boolean" ? room.IsRefundable : ctx.refundable;
    const rules = hotelRulesFromTiers(tiers, { refundable, net: Number.isFinite(net) && net > 0 ? net : ref.net, checkIn: ref.checkIn });
    return rules.status === "OK" ? rules : fromSearch();
  } catch (err: any) {
    logger.warn("[CSTEP hotel rules] not read", { error: err?.message });
    return fromSearch();
  }
}

const inFlight = new Map<string, Promise<HotelStayRules>>();

/**
 * One rate's policy, read once: the cache, else the call already under way,
 * else a new one. Only policies that were read are kept.
 */
export async function cachedHotelRules(key: string, ref: HotelRef, ctx: { refundable?: boolean }, deps: HotelRuleDeps = liveDeps): Promise<HotelStayRules> {
  const hit = (await CstepFareRulesCache.findOne({ key }).lean().catch(() => null)) as AnyObj | null;
  if (hit?.rules) return hit.rules as HotelStayRules;
  const running = inFlight.get(key);
  if (running) return running;
  const p = (async () => {
    const rules = await fetchHotelRules(ref, ctx, deps);
    if (rules.status === "OK") {
      await CstepFareRulesCache.updateOne({ key }, { $setOnInsert: { key, rules, createdAt: new Date() } }, { upsert: true }).catch(() => {});
    }
    return rules;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}
