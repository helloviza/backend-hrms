// Bonton flight API client (docs: https://docs-flight.bontonholidays.com).
//
// - Credentials and hosts come ONLY from the environment (BONTON_API_KEY,
//   BONTON_SECRET_KEY, BONTON_AUTH_BASE_URL, BONTON_FLIGHT_BASE_URL — in
//   production from the APP_SECRETS bundle, bootstrap/loadSecrets.ts). Read
//   at call time, never logged, never sent to a browser.
// - Token: POST /auth/v2/auth, valid 24 h (Bonton: "every 24 hours it is
//   compulsory to generate a new token"). Cached per process until 5 min
//   before its expiresAt; AUTH003 (expired) / AUTH004 / HTTP 401 → dropped,
//   re-issued and the request sent ONCE more. A request refused for its token
//   never reached the booking engine, so that one retry cannot double-book.
// - Every write (book, amendment raise / accept / cancel) first calls
//   assertSupplierWriteAllowed: inside a TEST checkout it throws, so a test
//   booking can never reach Bonton (services/houseSbt.ts).
// - Bodies: the wrapper is { success, message, errorCode, data } (the docs
//   also spell it Success / Message / ErrorCode / Data — both are read).
//   Search is gzip NDJSON, read as it arrives. Node's fetch may hand back a gzip body still
//   encoded (undici, 2026-09-22 outage), so the bytes are checked for the
//   gzip magic number and inflated here when needed.
// - Every failure is a BontonError carrying Bonton's ErrorCode; what it means
//   for money is decided in bontonErrors.ts.
import zlib from "node:zlib";
import { Readable, addAbortSignal, pipeline } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { assertSupplierWriteAllowed } from "../houseSbt.js";
import { sbtLogger } from "../../utils/logger.js";
import { BontonError } from "./bontonErrors.js";

type AnyObj = Record<string, any>;

/* ───────────────────────── paths ─────────────────────────
 * Where Bonton's docs page and its Postman collection disagree, the Postman
 * request (the one Bonton's own collection executes) is used for the read
 * calls below, with the docs path as a fallback when the host does not serve
 * the first one: HTTP 404, or AUTH008 (HTTP 403 "API endpoint not available on
 * this host"). Every endpoint, token included, is on one host: production
 * refused the docs' wallet path this way on 2026-12-15, seconds after issuing
 * a token.
 *   fare rules   docs GET /flightapi/farerule        Postman POST /flightapi/fare-rules
 *   meal/bags    docs GET /flightapi/ssr             Postman POST /flightapi/ssr-meal-baggage
 *   seat map     docs POST /flightapi/seatmap        Postman POST /flightapi/ssr-seat
 *   wallet       docs GET /flightapi/wallet/balance  Postman GET /flightapi/getWalletBalance
 * Writes have one path each. Postman spells the amendment prefix AmendmentAPI,
 * the docs amendmentapi: the docs spelling is used (not yet tried live). */
export const BONTON_PATHS = {
  token: "/auth/v2/auth",
  search: "/flightapi/search",
  next: "/flightapi/next",
  fareRules: ["/flightapi/fare-rules", "/flightapi/farerule"],
  fareQuote: "/flightapi/fare-quote",
  ssrMealBaggage: ["/flightapi/ssr-meal-baggage", "/flightapi/ssr"],
  ssrSeat: ["/flightapi/ssr-seat", "/flightapi/seatmap"],
  wallet: ["/flightapi/getWalletBalance", "/flightapi/wallet/balance"],
  book: "/flightapi/book",
  retrieve: (code: string) => `/flightapi/retrieve/${encodeURIComponent(code)}`,
  amendmentInitiate: (code: string) => `/amendmentapi/amendment-initiate/${encodeURIComponent(code)}`,
  amendmentRaise: "/amendmentapi/amendment-raise",
  amendmentRetrieve: (id: string) => `/amendmentapi/amendment-retrieval/${encodeURIComponent(id)}`,
  amendmentAccept: (id: string) => `/amendmentapi/accept/${encodeURIComponent(id)}`,
  amendmentCancel: "/amendmentapi/cancel",
} as const;

const env = (k: string) => String(process.env[k] || "").trim();
const join = (base: string, path: string) => `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
const timeoutMs = (k: string, dflt: number) => {
  const n = Number(process.env[k]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

/** Read a wrapper field in either spelling (success / Success …). */
export function wrap<T = any>(body: AnyObj | null | undefined, key: "success" | "message" | "errorCode" | "data"): T {
  if (!body || typeof body !== "object") return undefined as T;
  const cap = key[0].toUpperCase() + key.slice(1);
  return (body[key] !== undefined ? body[key] : body[cap]) as T;
}

/* ───────────────────────── token ───────────────────────── */

let token: { value: string; expiresAt: number } | null = null;
let tokenInFlight: Promise<string> | null = null;
const TOKEN_SKEW_MS = 5 * 60 * 1000;
const TOKEN_LIFETIME_MS = 24 * 3600 * 1000;

export function clearBontonToken(): void {
  token = null;
}

/** For the admin screen: is a token cached, and until when (no token value). */
export function bontonTokenStatus(): { cached: boolean; expiresAt: string | null } {
  return { cached: !!token, expiresAt: token ? new Date(token.expiresAt).toISOString() : null };
}

async function issueToken(): Promise<string> {
  const base = env("BONTON_AUTH_BASE_URL");
  const apiKey = env("BONTON_API_KEY");
  const secretKey = env("BONTON_SECRET_KEY");
  if (!base || !apiKey || !secretKey) throw new BontonError("Bonton is not configured", { code: "NOT_CONFIGURED" });
  let res: Response;
  try {
    res = await fetch(join(base, BONTON_PATHS.token), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ apiKey, secretKey }),
      signal: AbortSignal.timeout(timeoutMs("BONTON_AUTH_TIMEOUT_MS", 20_000)),
    });
  } catch (err: any) {
    throw new BontonError(`Bonton token request failed: ${err?.message || err}`, { code: "NETWORK", network: true });
  }
  const body = await readJson(res);
  const ok = body?.status === true || wrap<boolean>(body, "success") === true;
  const value = String(body?.token || "");
  if (!res.ok || !ok || !value) {
    const code = String(wrap(body, "errorCode") || (res.status === 401 ? "AUTH001" : `HTTP_${res.status}`));
    // Never log the request (it holds the keys); the code and message only.
    sbtLogger.error("[bonton] token refused", { httpStatus: res.status, errorCode: code, message: wrap(body, "message") });
    throw new BontonError(String(wrap(body, "message") || "Bonton authentication failed"), { code, httpStatus: res.status });
  }
  const parsed = Date.parse(String(body?.expiresAt || ""));
  const expiresAt = Number.isFinite(parsed) ? parsed : Date.now() + TOKEN_LIFETIME_MS;
  token = { value, expiresAt: Math.min(expiresAt, Date.now() + TOKEN_LIFETIME_MS) };
  sbtLogger.info("[bonton] token issued", { expiresAt: new Date(token.expiresAt).toISOString() });
  return value;
}

async function bearer(): Promise<string> {
  if (token && Date.now() < token.expiresAt - TOKEN_SKEW_MS) return token.value;
  if (!tokenInFlight) tokenInFlight = issueToken().finally(() => { tokenInFlight = null; });
  return tokenInFlight;
}

/* ───────────────────────── bodies ───────────────────────── */

const isGzip = (b: Uint8Array) => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;

async function readBytes(res: Response): Promise<Buffer> {
  const buf = Buffer.from(await res.arrayBuffer());
  return isGzip(buf) ? zlib.gunzipSync(buf) : buf;
}

async function readJson(res: Response): Promise<AnyObj | null> {
  try {
    const text = (await readBytes(res)).toString("utf8").trim();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/* ───────────────────────── requests ───────────────────────── */

interface CallOpts {
  method: "GET" | "POST";
  path: string | readonly string[];
  body?: unknown;
  timeoutMs: number;
  /** The name logged and used in errors (never the body). */
  op: string;
  headers?: Record<string, string>;
}

const AUTH_RETRY = new Set(["AUTH003", "AUTH004"]);

/** The host does not serve this path: a plain 404, or AUTH008. Bonton's 403s
 *  can come without an ErrorCode, so AUTH008 is also known by its message. Any
 *  other 403 (IP, account, domain) is NOT a path problem: null. */
function pathRefusal(status: number, errorCode: string, message: string): "AUTH008" | "HTTP_404" | null {
  if (errorCode === "AUTH008" || (!errorCode && status === 403 && /not available on this host/i.test(message))) return "AUTH008";
  return status === 404 && !errorCode ? "HTTP_404" : null;
}

/** One Bonton call, JSON in / JSON out. Retries once on an expired token. */
async function call(opts: CallOpts): Promise<AnyObj> {
  const base = env("BONTON_FLIGHT_BASE_URL");
  if (!base) throw new BontonError("Bonton is not configured", { code: "NOT_CONFIGURED" });
  const paths = typeof opts.path === "string" ? [opts.path] : opts.path;
  for (let attempt = 0; attempt < 2; attempt++) {
    const tok = await bearer();
    let refused: BontonError | null = null;
    for (const p of paths) {
      let res: Response;
      try {
        res = await fetch(join(base, p), {
          method: opts.method,
          headers: {
            Authorization: `Bearer ${tok}`,
            Accept: "application/json",
            "Accept-Encoding": "gzip",
            ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
            ...(opts.headers || {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
          signal: AbortSignal.timeout(opts.timeoutMs),
        });
      } catch (err: any) {
        const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
        throw new BontonError(`Bonton ${opts.op}: ${timedOut ? "no answer in time" : err?.message || "network error"}`, {
          code: timedOut ? "TIMEOUT" : "NETWORK", network: true, timedOut, op: opts.op,
        });
      }
      const body = await readJson(res);
      const errorCode = String(wrap(body, "errorCode") || "");
      const message = String(wrap(body, "message") || "");
      const refusal = paths.length > 1 ? pathRefusal(res.status, errorCode, message) : null;
      if (refusal) {
        sbtLogger.warn("[bonton] path not served by this host", { op: opts.op, url: join(base, p), httpStatus: res.status, errorCode: refusal });
        // When every path is refused, AUTH008 says more than a 404.
        if (!refused || refusal === "AUTH008") {
          refused = new BontonError(message || `Bonton ${opts.op}: HTTP ${res.status}`, { code: refusal, httpStatus: res.status, op: opts.op });
        }
        continue; // the documented alternative path
      }
      if ((res.status === 401 || AUTH_RETRY.has(errorCode)) && attempt === 0) {
        sbtLogger.warn("[bonton] token rejected — issuing a new one", { op: opts.op, httpStatus: res.status, errorCode });
        clearBontonToken();
        refused = null; // an earlier path's refusal must not stop the retry
        break; // outer loop: new token, same request once more
      }
      const success = wrap<boolean>(body, "success");
      if (!res.ok || success === false || body == null) {
        throw new BontonError(String(wrap(body, "message") || `Bonton ${opts.op} failed (HTTP ${res.status})`), {
          code: errorCode || (res.status === 401 ? "AUTH004" : body == null ? "BAD_REPLY" : `HTTP_${res.status}`),
          httpStatus: res.status, op: opts.op, retryAfter: res.headers.get("retry-after") || undefined,
        });
      }
      return body;
    }
    if (refused) throw refused;
  }
  throw new BontonError(`Bonton ${opts.op}: token refused twice`, { code: "AUTH003", op: opts.op });
}

const data = <T = any>(body: AnyObj) => wrap<T>(body, "data");

/* ───────────────────────── search (gzip NDJSON stream) ───────────────────────── */

export interface BontonSearchRequest {
  org: string; dst: string; ddt: string; rdt: string;
  cbcls: "Economy" | "Premium Economy" | "Business" | "First";
  fartyp: "Regular" | "Refundable" | "Non-Refundable";
  adt: number; chd: number; inf: number;
  mcty: Array<{ org: string; dst: string; ddt: string }>;
  tid: string;
}

/** How one search went, for the log. Times are ms since the search started. */
export interface BontonSearchStats {
  /** Lines of the reply that carried data (Bonton sends its fares in batches). */
  batches: number;
  firstBatchMs: number | null;
  /** The first batch with a fare in it (the first batch is usually empty). */
  firstFaresMs: number | null;
  lastBatchMs: number | null;
  /** Different fares received. */
  fares: number;
  /** Bonton marked the search complete (iscmp), or ended its reply normally. */
  complete: boolean;
}
export const newSearchStats = (): BontonSearchStats =>
  ({ batches: 0, firstBatchMs: null, firstFaresMs: null, lastBatchMs: null, fares: 0, complete: false });

/** The search's `data` objects, batch by batch, merged: flt concatenated (each
 *  id once), the rest from the latest batch. An error line throws. */
class SearchMerge {
  data: AnyObj | null = null;
  authExpired = false;
  /** Nothing more to read: complete, no flights, or the token was refused. */
  done = false;
  private seen = new Set<string>();

  /** One NDJSON line. True when it was a batch of data. */
  add(raw: string): boolean {
    const line = raw.trim();
    if (!line || line === "null") return false; // "Empty/null lines: no results for this chunk, continue reading"
    let parsed: AnyObj;
    try { parsed = JSON.parse(line); } catch { sbtLogger.warn("[bonton] search: unreadable chunk skipped"); return false; }
    if (parsed?.type === "error") {
      throw new BontonError(String(parsed.message || "Bonton search stream error"), { code: String(parsed.errorCode || "SEARCH_STREAM_ERROR"), op: "search" });
    }
    if (wrap(parsed, "success") === false) {
      const code = String(wrap(parsed, "errorCode") || "");
      if (AUTH_RETRY.has(code)) { this.authExpired = true; this.done = true; return false; }
      if (code === "SRCH001") { this.done = true; return false; } // no flights
      throw new BontonError(String(wrap(parsed, "message") || "Bonton search failed"), { code: code || "SEARCH_FAILED", op: "search" });
    }
    const d: AnyObj | null = data(parsed) ?? (Array.isArray(parsed?.flt) ? parsed : null);
    if (!d || typeof d !== "object") return false;
    // Whether a batch repeats earlier flights is not documented: keep each id once.
    const fresh = (Array.isArray(d.flt) ? d.flt as AnyObj[] : []).filter((f) => {
      const id = String(f?.id || "");
      if (!id) return true;
      if (this.seen.has(id)) return false;
      this.seen.add(id);
      return true;
    });
    if (!this.data) this.data = { ...d, flt: fresh };
    else {
      this.data.flt.push(...fresh);
      for (const [k, v] of Object.entries(d)) if (k !== "flt" && v !== undefined && v !== null) this.data[k] = v;
    }
    if (d.iscmp === true) this.done = true; // "iscmp = true signals all results have been received"
    return true;
  }
}

/** Merge a whole reply's lines (already inflated). Exported for tests. */
export function mergeSearchLines(lines: string[]): { data: AnyObj | null; authExpired: boolean } {
  const m = new SearchMerge();
  for (const line of lines) { m.add(line); if (m.done) break; }
  return { data: m.authExpired ? null : m.data, authExpired: m.authExpired };
}

/** The reply's bytes as they arrive, inflated when still gzip (undici may hand
 *  it back encoded). NDJSON never starts with 0x1f, so one byte decides. */
async function searchBytes(res: Response, signal: AbortSignal): Promise<Readable | null> {
  if (!res.body) return null;
  const src = Readable.fromWeb(res.body as any);
  addAbortSignal(signal, src);
  const first: Buffer | null = await new Promise((resolve, reject) => {
    const tryRead = () => {
      const c = src.read();
      if (c) { off(); resolve(c); }
    };
    const onEnd = () => { off(); resolve(null); };
    const onError = (e: Error) => { off(); reject(e); };
    const off = () => { src.off("readable", tryRead); src.off("end", onEnd); src.off("error", onError); };
    src.on("readable", tryRead); src.on("end", onEnd); src.on("error", onError);
  });
  if (!first) return null;
  src.unshift(first);
  if (first[0] !== 0x1f) return src;
  // SYNC_FLUSH: a reply cut short still gives up everything it had sent.
  return pipeline(src, zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH }), () => { /* the reader sees the error */ });
}

/**
 * A search, read batch by batch. It ends when Bonton marks it complete, when
 * `stop` aborts (the caller has waited long enough) or at
 * BONTON_SEARCH_TIMEOUT_MS. Fares already received are NEVER thrown away: a
 * search cut short, by us or by a dropped connection or an error line, returns
 * them (stats.complete = false). It throws only with no fare in hand.
 */
export async function bontonSearch(
  req: BontonSearchRequest,
  opts: { stop?: AbortSignal; stats?: BontonSearchStats } = {},
): Promise<AnyObj | null> {
  const base = env("BONTON_FLIGHT_BASE_URL");
  if (!base) throw new BontonError("Bonton is not configured", { code: "NOT_CONFIGURED" });
  const stats = opts.stats ?? newSearchStats();
  const started = Date.now();
  const ctl = new AbortController();
  const abort = () => ctl.abort();
  const timer = setTimeout(abort, timeoutMs("BONTON_SEARCH_TIMEOUT_MS", 25_000));
  if (opts.stop?.aborted) abort();
  opts.stop?.addEventListener("abort", abort, { once: true });
  const noAnswer = (err: any) => {
    const timedOut = ctl.signal.aborted;
    return new BontonError(`Bonton search: ${timedOut ? "no answer in time" : err?.message || "network error"}`, { code: timedOut ? "TIMEOUT" : "NETWORK", network: true, timedOut, op: "search" });
  };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const tok = await bearer();
      let res: Response;
      try {
        res = await fetch(join(base, BONTON_PATHS.search), {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tok}`, "Content-Type": "application/json",
            Accept: "application/x-ndjson", "Accept-Encoding": "gzip",
          },
          body: JSON.stringify(req),
          signal: ctl.signal,
        });
      } catch (err: any) {
        throw noAnswer(err);
      }
      if (res.status === 401 && attempt === 0) { clearBontonToken(); continue; }
      if (!res.ok) {
        const body = await readJson(res);
        const code = String(wrap(body, "errorCode") || `HTTP_${res.status}`);
        if (AUTH_RETRY.has(code) && attempt === 0) { clearBontonToken(); continue; }
        throw new BontonError(String(wrap(body, "message") || `Bonton search failed (HTTP ${res.status})`), { code, httpStatus: res.status, op: "search" });
      }
      const merge = new SearchMerge();
      const take = (line: string) => {
        if (!merge.add(line)) return;
        const at = Date.now() - started;
        stats.batches++;
        stats.firstBatchMs ??= at;
        stats.lastBatchMs = at;
        stats.fares = merge.data?.flt.length ?? 0;
        if (stats.fares) stats.firstFaresMs ??= at;
      };
      try {
        const bytes = await searchBytes(res, ctl.signal);
        if (bytes) {
          const text = new StringDecoder("utf8");
          let rest = "";
          read: for await (const chunk of bytes) {
            const lines = (rest + text.write(chunk as Buffer)).split("\n");
            rest = lines.pop() ?? "";
            for (const line of lines) { take(line); if (merge.done) break read; }
          } // leaving the loop early closes the connection
          if (!merge.done) take(rest + text.end());
        }
        stats.complete = !merge.authExpired;
      } catch (err: any) {
        const why = isOurs(err) ? err : noAnswer(err);
        if (!stats.fares) throw why;
        sbtLogger.warn("[bonton] search cut short — fares so far kept", { code: why.code, fares: stats.fares });
      }
      if (merge.authExpired && attempt === 0) { clearBontonToken(); continue; }
      if (merge.authExpired && !stats.fares) break;
      return merge.data;
    }
    throw new BontonError("Bonton search: token refused twice", { code: "AUTH003", op: "search" });
  } finally {
    clearTimeout(timer);
    opts.stop?.removeEventListener("abort", abort);
  }
}
const isOurs = (err: unknown): err is BontonError => err instanceof BontonError;

/** Next page of a search (not wrapped: the reply is the data object itself). */
export async function bontonNext(req: { stid: string; skip: number; take: number; isdom: boolean; isret: boolean; filters?: AnyObj }): Promise<AnyObj> {
  const body = await call({ method: "POST", path: BONTON_PATHS.next, body: { filters: {}, ...req }, op: "next", timeoutMs: timeoutMs("BONTON_SEARCH_TIMEOUT_MS", 25_000) });
  return data(body) ?? body;
}

/* ───────────────────────── read calls ───────────────────────── */

const READ_MS = () => timeoutMs("BONTON_READ_TIMEOUT_MS", 30_000);

export async function bontonFareRules(req: { id: string; sId: string; tId: string }): Promise<string> {
  return String(data(await call({ method: "POST", path: BONTON_PATHS.fareRules, body: req, op: "fare-rules", timeoutMs: READ_MS() })) ?? "");
}

/** "Response from provider is null": the airline's system gave Bonton nothing
 *  for this fare. Not a fare that is gone (seen 18 Dec 2026, 6E only, 15 s to
 *  4 min after the search, the same fare's rules read fine seconds before). */
const PROVIDER_NULL = /\bresponse (?:from provider )?is null\b/i;

/**
 * The code for a fare-quote refusal. Bonton's Error Codes page has QUOTE001
 * "the requested fare is no longer available": sold out, flight / class not
 * available. "Provider is null" is SUP001 (supplier error), so the customer is
 * told to choose another flight, not to search again for the same one.
 */
export function fareQuoteRefusalCode(text: string, given = ""): string {
  if (PROVIDER_NULL.test(text)) return "SUP001";
  if (given) return given;
  return /\b(?:price|fare) (?:has )?chang/i.test(text) ? "QUOTE002" : "QUOTE001";
}

export async function bontonFareQuote(req: { id: string; rId: string; sId: string; owtId: string; rwtId: string }): Promise<AnyObj> {
  let body: AnyObj;
  try {
    body = await call({ method: "POST", path: BONTON_PATHS.fareQuote, body: req, op: "fare-quote", timeoutMs: READ_MS() });
  } catch (err) {
    if (err instanceof BontonError && !err.network && fareQuoteRefusalCode(err.message, err.code) !== err.code) {
      throw new BontonError(err.message, { code: fareQuoteRefusalCode(err.message, err.code), httpStatus: err.httpStatus, op: "fare-quote", supplierCode: err.code });
    }
    throw err;
  }
  const d = data(body);
  if (!d || typeof d !== "object") throw new BontonError("Bonton fare-quote: empty reply", { code: "BAD_REPLY", op: "fare-quote" });
  // success true with data.err: Bonton sent no code, the text says what happened.
  if (d.err) throw new BontonError(String(d.err).trim(), { code: fareQuoteRefusalCode(String(d.err)), op: "fare-quote", supplierCode: "" });
  if (!d.dId) throw new BontonError("Bonton fare-quote: no dId", { code: "BAD_REPLY", op: "fare-quote" });
  return d;
}

export async function bontonSsrMealBaggage(dId: string): Promise<AnyObj> {
  return data(await call({ method: "POST", path: BONTON_PATHS.ssrMealBaggage, body: { dId }, op: "ssr-meal-baggage", timeoutMs: READ_MS() })) ?? {};
}

export async function bontonSsrSeat(dId: string, pax: Array<{ pid: number; title: string; fn: string; ln: string }>): Promise<AnyObj> {
  return data(await call({ method: "POST", path: BONTON_PATHS.ssrSeat, body: { dId, pax }, op: "ssr-seat", timeoutMs: READ_MS() })) ?? {};
}

/** Our float with Bonton. Admin screens and the checkout float check only. */
export async function bontonWalletBalance(): Promise<{ balance: number; currency: string }> {
  const d = data(await call({ method: "GET", path: BONTON_PATHS.wallet, op: "wallet", timeoutMs: timeoutMs("BONTON_WALLET_TIMEOUT_MS", 10_000) }));
  const balance = Number(d?.balance);
  if (!Number.isFinite(balance)) throw new BontonError("Bonton wallet: unreadable balance", { code: "BAD_REPLY", op: "wallet" });
  return { balance, currency: String(d?.short_code || "INR") };
}

/** Booking details by booking code. Returns the first booking of `data[]`. */
export async function bontonRetrieve(code: string): Promise<AnyObj | null> {
  const d = data(await call({ method: "GET", path: BONTON_PATHS.retrieve(code), op: "retrieve", timeoutMs: READ_MS() }));
  if (Array.isArray(d)) return (d[0] as AnyObj) ?? null;
  return d && typeof d === "object" ? d : null;
}

export async function bontonAmendmentInitiate(code: string): Promise<AnyObj> {
  const d = data(await call({ method: "GET", path: BONTON_PATHS.amendmentInitiate(code), op: "amendment-initiate", timeoutMs: READ_MS() }));
  if (!d || d.isscc === false) throw new BontonError(String(d?.err || "Amendment not available"), { code: "AMND001", op: "amendment-initiate" });
  return (d.data ?? d) as AnyObj;
}

export async function bontonAmendmentRetrieve(id: string): Promise<AnyObj> {
  return data(await call({ method: "GET", path: BONTON_PATHS.amendmentRetrieve(id), op: "amendment-retrieval", timeoutMs: READ_MS() })) ?? {};
}

/* ───────────────────────── writes (never in a test booking) ───────────────────────── */

export interface BontonBookPax {
  ttl: string; fn: string; ln: string; pxt: "Adult" | "Child" | "Infant"; dob: string;
  pno: string; panc: string; pexp: string; pcn: string; nat: string;
  ffair: string; ffno: string; fdocid: string;
  ssr: Array<{ type: string; triptype: string; code: string }>;
}
export interface BontonBookRequest {
  dId: string; pax: BontonBookPax[];
  gstad: string; gstcno: string; gstcn: string; gstno: string; gste: string; isg: boolean;
  email: string; cno: string; cc: string;
}

/** POST /flightapi/book. NEVER retried here (a timeout is an unknown outcome). */
export async function bontonBook(req: BontonBookRequest): Promise<{ status: boolean; code: string; reason: string; ispf: boolean }> {
  assertSupplierWriteAllowed("bonton-book");
  const d = data(await call({ method: "POST", path: BONTON_PATHS.book, body: req, op: "book",
    // Asynchronous booking, as Bonton's own collection sends it: the reply is
    // the booking code; the outcome is read with retrieve (bontonFulfil.ts).
    headers: { "X-Async-Booking": "true" }, timeoutMs: timeoutMs("BONTON_BOOK_TIMEOUT_MS", 120_000) })) ?? {};
  return { status: d.status === true, code: String(d.code || ""), reason: String(d.reason || ""), ispf: d.ispf === true };
}

export async function bontonAmendmentRaise(req: {
  bid: string; amtyp: string; agrmk: string; ismen: boolean;
  trseg: Array<{ seg: string; oddt: string; nwdt: string; pax: AnyObj }>;
}): Promise<{ status: boolean; msg: string; code: string }> {
  assertSupplierWriteAllowed("bonton-amendment-raise");
  const d = data(await call({ method: "POST", path: BONTON_PATHS.amendmentRaise, body: req, op: "amendment-raise", timeoutMs: READ_MS() })) ?? {};
  return { status: d.status === true, msg: String(d.msg || ""), code: String(d.code || "") };
}

export async function bontonAmendmentAccept(id: string): Promise<boolean> {
  assertSupplierWriteAllowed("bonton-amendment-accept");
  const d = data(await call({ method: "POST", path: BONTON_PATHS.amendmentAccept(id), body: {}, op: "amendment-accept", timeoutMs: READ_MS() }));
  return d?.status === true;
}

export async function bontonAmendmentCancel(id: string, rjrsn: string): Promise<boolean> {
  assertSupplierWriteAllowed("bonton-amendment-cancel");
  const d = data(await call({ method: "POST", path: BONTON_PATHS.amendmentCancel, body: { id, rjrsn }, op: "amendment-cancel", timeoutMs: READ_MS() }));
  return d?.status === true;
}
