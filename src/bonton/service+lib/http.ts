import axios from "axios";
import { bontonAuthenticate} from "./bonton.auth.js";

export const BONTON_SHARED_BASE =
  process.env.BONTON_AUTH_BASE_URL?.trim();

export const FLIGHT_BASE =
  process.env.BONTON_FLIGHT_BASE_URL?.trim();

/** One place to control HTTP timeouts (90s default) */
const TIMEOUT = Number(process.env.BONTON_HTTP_TIMEOUT_MS || 90_000);

export const bontonhttpShared = axios.create({
  baseURL: BONTON_SHARED_BASE,
  headers: { "Content-Type": "application/json", Accept: "application/json" },
  timeout: TIMEOUT,
})

export const httpFlight = axios.create({
  baseURL: FLIGHT_BASE,
  headers: { "Content-Type": "application/json", Accept: "application/json" },
  timeout: TIMEOUT,
});

// BUGFIX: this was the actual cause of the 401 on /flightapi/next (and,
// silently, every other Bonton flight endpoint routed through
// `httpFlight` — fare-rules, fare-quote, ssr-seat, ssr-meal-baggage,
// book, retrieve). None of those raw* callers in utilsFlight.ts ever
// attached an Authorization header themselves; they were relying on an
// interceptor that a comment in that file claimed existed on
// `httpFlight` but that was never actually implemented here. Only
// `httpFlightStream()` and `rawAirportCombo()` manually fetched a token
// and set the header by hand, which is why /flightapi/search kept
// working while everything else quietly had no auth at all.
//
// This interceptor makes `httpFlight` authenticate itself the way the
// comment always claimed it did: every request through this instance
// now calls `bontonAuthenticate()` (which is already cache-aware — see
// bonton.auth.ts's `isFresh()` check — so this is a cheap in-memory read
// on the common case, not a fresh network auth call per request) and
// attaches a current bearer token before the request goes out.
httpFlight.interceptors.request.use(async (config) => {
  if (!FLIGHT_BASE) {
    throw new Error("BONTON_FLIGHT_BASE_URL is not configured");
  }
  const token = await bontonAuthenticate();
  config.headers.Authorization = `Bearer ${token}`;
  return config;
});

/** Helpers that other files already import */
export function withTimeout(ms: number) {
  return { timeout: ms };
}

export function axiosMessage(err: any) {
  const status = err?.response?.status;
  const data = err?.response?.data;
  const msg =
    data?.Response?.Error?.ErrorMessage ||
    data?.Error?.ErrorMessage ||
    data?.message ||
    err?.message ||
    "Request failed";
  return status ? `HTTP ${status} ${msg}` : msg;
}

// NOTE: the manual `bontonAuthenticate()` call + `Authorization` header
// here are now redundant with the `httpFlight` request interceptor
// added above (both end up setting the same header, and the second one
// to run — the interceptor — wins, harmlessly, since it's the same
// token). Left as-is rather than removed: it costs nothing (the token
// call is cached) and keeps this function correct on its own even if
// someone ever changes `httpFlightStream` to use a different axios
// instance in the future.
export async function httpFlightStream(url: string, body: any) {
  if (!FLIGHT_BASE) {
    throw new Error("BONTON_FLIGHT_BASE_URL is not configured");
  }
  const bontonToken = await bontonAuthenticate();

  return httpFlight.request({
    url,
    method: "POST",
    data: body,
    responseType: "stream",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/x-ndjson",
      "Accept-Encoding": "gzip",
      Authorization: `Bearer ${bontonToken}`,
    },
    decompress: false,
  });
}