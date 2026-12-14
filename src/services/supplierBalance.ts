// Our balance with each flight supplier (TBO: cash + available credit, see
// tboSpendable; Bonton: wallet float), read for the search balancer and the checkout checks.
//
//   search    supplierBalance(s) — cached 60 s per supplier (a failed read is
//             kept 15 s), one read in flight at a time, 4 s time limit.
//   checkout  supplierBalance(s, { fresh: true }) — a new read, 5 s limit.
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
const SEARCH_READ_MS = 4_000;
const CHECKOUT_READ_MS = 5_000;

const cache = new Map<FlightSupplier, { at: number; ttl: number; value: number | null }>();
const inflight = new Map<FlightSupplier, Promise<number | null>>();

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

/** Our balance with a supplier, or null when it can't be read. Never throws. */
export async function supplierBalance(s: FlightSupplier, opts: { fresh?: boolean } = {}): Promise<number | null> {
  const hit = cache.get(s);
  if (!opts.fresh && hit && Date.now() - hit.at < hit.ttl) return hit.value;
  const running = inflight.get(s);
  if (running) return running;
  const p = (async () => {
    try {
      const value = await withLimit(s === "TBO" ? readTbo() : readBonton(), opts.fresh ? CHECKOUT_READ_MS : SEARCH_READ_MS);
      if (value == null) sbtLogger.warn("[supplier-balance] balance unreadable", { supplier: s });
      cache.set(s, { at: Date.now(), ttl: value == null ? FAIL_TTL_MS : OK_TTL_MS, value });
      return value;
    } catch (err: any) {
      sbtLogger.warn("[supplier-balance] balance read failed", { supplier: s, err: err?.message });
      cache.set(s, { at: Date.now(), ttl: FAIL_TTL_MS, value: null });
      return null;
    } finally {
      inflight.delete(s);
    }
  })();
  inflight.set(s, p);
  return p;
}

/** For tests. */
export function resetSupplierBalanceCache(): void {
  cache.clear();
  inflight.clear();
}
