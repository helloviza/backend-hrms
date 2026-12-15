// Our balance with each flight supplier (TBO: cash + available credit, see
// tboSpendable; Bonton: wallet float), read for the search balancer and the checkout checks.
//
//   search    searchBalance(s) — cached 60 s per supplier (a failed read is
//             kept 15 s), one read in flight at a time. Time limit: TBO 4 s,
//             Bonton 8 s (its wallet can be slow while it is searching). A slow
//             or failed Bonton read uses the last good balance, up to 5 min old.
//   checkout  supplierBalance(s, { fresh: true }) — a new read of its own, 5 s
//             limit; never a cached or last good balance, nor a search's read.
//
// A read that fails returns null. What null means is the caller's rule:
// TBO fails OPEN (fares shown, checkout allowed — today's behaviour), Bonton
// fails CLOSED (its fares dropped, its checkout refused).
//
// Balances are internal: they go to our logs at most, never to a customer.
import { getAgencyBalance } from "./tbo.auth.service.js";
import { bontonWalletBalance } from "./bonton/bontonClient.js";
import { sbtLogger } from "../utils/logger.js";

export type FlightSupplier = "TBO" | "BONTON";

const OK_TTL_MS = 60_000;
const FAIL_TTL_MS = 15_000;
const CHECKOUT_READ_MS = 5_000;
/** How old a balance a search may fall back on. */
export const LAST_GOOD_MS = 5 * 60_000;

/** Bonton's search-time limit: BONTON_BALANCE_SEARCH_MS, default 8 s. */
const searchReadMs = (s: FlightSupplier): number => {
  if (s === "TBO") return 4_000;
  const v = Number(process.env.BONTON_BALANCE_SEARCH_MS);
  return v > 0 ? v : 8_000;
};

/** A balance for a search, and how we came by it. */
export interface BalanceReading {
  value: number | null;
  /** read: just now · cached: a read under 60 s old · last_good: the newest
   *  good read, used because this one was slow or failed · none: no balance. */
  source: "read" | "cached" | "last_good" | "none";
  /** Age of the balance used; null when there is none. */
  ageMs: number | null;
}

const good = new Map<FlightSupplier, { at: number; value: number }>();
const failedAt = new Map<FlightSupplier, number>();
const inflight = new Map<FlightSupplier, Promise<BalanceReading>>();

/** Keep a good read (also one that arrives after its time limit). */
function keep(s: FlightSupplier, value: number | null, at: number): void {
  if (value == null || (good.get(s)?.at ?? 0) > at) return;
  good.set(s, { at, value });
  failedAt.delete(s);
}

/** The amount kept in reserve with a supplier (rupees, default 0). */
export function supplierBuffer(s: FlightSupplier): number {
  const raw = s === "BONTON" ? process.env.BONTON_FLOAT_BUFFER : process.env.TBO_BALANCE_BUFFER;
  return Math.max(0, Number(raw) || 0);
}

/** TBO balance checks (search gating + checkout). OFF unless
 *  SBT_TBO_BALANCE_GATE=true — with it off, TBO search and checkout are
 *  exactly today's. Never in TBO mock mode, and only when TBO credentials are
 *  configured (without them there is no balance to read). */
export function tboBalanceGateOn(): boolean {
  if (String(process.env.SBT_TBO_BALANCE_GATE || "").trim().toLowerCase() !== "true") return false;
  if (process.env.TBO_ENV === "mock") return false;
  return !!(process.env.TBO_UserName?.trim() && process.env.TBO_Password?.trim());
}

const finite = (v: unknown): number | null => {
  if (v == null || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * What we can still spend with TBO, from its GetAgencyBalance reply:
 *   spendable = CashBalance + CreditBalance
 * CashBalance goes NEGATIVE once bookings run on credit (the portal shows e.g.
 * Cash −5.8 L with a 33.9 L credit line); CreditBalance is the credit still
 * available. Cash alone would hide every fare on a credit account.
 *
 * null — "can't work it out", so TBO fares stay shown and checkout goes
 * through — when the reply is not a success (Status ≠ 1 or an ErrorCode),
 * either figure is missing / not a number, or TBO lets us book past the
 * credit limit (IsOverrideCreditLimit: no upper bound to check against).
 * Reply shape as logged in prod (2026-12-10): { AgencyType: 2, CashBalance,
 * CreditBalance, IsOverrideCreditLimit, Error: { ErrorCode: 0 }, Status: 1 }.
 */
export function tboSpendable(r: unknown): number | null {
  if (!r || typeof r !== "object") return null;
  const b = r as Record<string, any>;
  if (b.Status != null && Number(b.Status) !== 1) return null;
  if (finite(b.Error?.ErrorCode) ?? 0) return null;
  if (b.IsOverrideCreditLimit === true) return null;
  const cash = finite(b.CashBalance);
  const credit = finite(b.CreditBalance);
  if (cash == null || credit == null) return null;
  return cash + credit;
}

async function readTbo(): Promise<number | null> {
  return tboSpendable(await getAgencyBalance());
}

async function readBonton(): Promise<number | null> {
  const { balance } = await bontonWalletBalance();
  return Number.isFinite(balance) ? balance : null;
}

function withLimit<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

/** One read of the supplier, within `ms`. null when it can't be read. Never throws. */
async function readNow(s: FlightSupplier, ms: number): Promise<number | null> {
  const startedAt = Date.now();
  const raw = s === "TBO" ? readTbo() : readBonton();
  raw.then((v) => keep(s, v, startedAt), () => {});
  try {
    const value = await withLimit(raw, ms);
    if (value == null) sbtLogger.warn("[supplier-balance] balance unreadable", { supplier: s });
    return value;
  } catch (err: any) {
    sbtLogger.warn("[supplier-balance] balance read failed", { supplier: s, err: err?.message });
    return null;
  }
}

/** What a search uses when a read gave nothing: Bonton's last good balance if recent. */
function fallback(s: FlightSupplier): BalanceReading {
  const g = s === "BONTON" ? good.get(s) : undefined;
  const ageMs = g ? Date.now() - g.at : Infinity;
  return g && ageMs <= LAST_GOOD_MS ? { value: g.value, source: "last_good", ageMs } : { value: null, source: "none", ageMs: null };
}

/** The balance a search gates on. Never for checkout. Never throws. */
export async function searchBalance(s: FlightSupplier): Promise<BalanceReading> {
  const failed = failedAt.get(s);
  if (failed != null && Date.now() - failed < FAIL_TTL_MS) return fallback(s);
  const g = good.get(s);
  if (failed == null && g && Date.now() - g.at < OK_TTL_MS) return { value: g.value, source: "cached", ageMs: Date.now() - g.at };
  const running = inflight.get(s);
  if (running) return running;
  const startedAt = Date.now();
  const p = readNow(s, searchReadMs(s)).then((value): BalanceReading => {
    if (value != null) return { value, source: "read", ageMs: Date.now() - startedAt };
    failedAt.set(s, Date.now());
    return fallback(s);
  }).finally(() => inflight.delete(s));
  inflight.set(s, p);
  return p;
}

/** Our balance with a supplier read now, for money decisions; null when it can't be read. Never throws. */
export async function supplierBalance(s: FlightSupplier, _opts: { fresh: true }): Promise<number | null> {
  return readNow(s, CHECKOUT_READ_MS);
}

/** For tests. */
export function resetSupplierBalanceCache(): void {
  good.clear();
  failedAt.clear();
  inflight.clear();
}
