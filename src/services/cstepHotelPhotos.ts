// apps/backend/src/services/cstepHotelPhotos.ts
//
// CSTEP travel-options loop — hotel photos for the hotel options (Desk search
// results, sent options, the requestor's pick screen).
//
// WHERE THE PHOTOS COME FROM. The hotel search response carries none. They are
// TBO HotelDetails `Images` (a list of URLs, often dozens):
//   1. the stored catalogue (TBOHotelDetail, filled by the Stage 2 details sync
//      and by on-demand opens) — a Mongo read, instant, no supplier call;
//   2. else one live HotelDetails call (fetchHotelContent — per-code cached in
//      memory, never throws), asked only when a photo is actually requested.
// The resolved list is cached here per hotel, like the cancellation rules.
//
// THE SUPPLIER STAYS HIDDEN. The client never sees a supplier URL or the
// supplier's hotel code. It gets an opaque token (the hotel code sealed with
// AES-256-GCM under a key derived from JWT_SECRET) and asks OUR route for
// photo n of that token. The route fetches the bytes server-side and returns
// them with our own headers only. The token is deterministic per hotel, so the
// browser caches each photo across searches and cases.
import crypto from "crypto";
import { env } from "../config/env.js";

/** Photos offered per hotel — a gallery, not the supplier's whole set. */
export const CSTEP_HOTEL_PHOTOS_MAX = 12;
const LIST_TTL_MS = 6 * 60 * 60 * 1000;
const MISS_TTL_MS = 15 * 60 * 1000;
const LIST_CACHE_MAX = 2000;
const FETCH_TIMEOUT_MS = () => Number(process.env.CSTEP_HOTEL_PHOTO_TIMEOUT_MS) || 8000;
const LIVE_LIST_TIMEOUT_MS = () => Number(process.env.CSTEP_HOTEL_PHOTO_LIST_TIMEOUT_MS) || 12_000;
/** A hotel photo is a few hundred KB; anything bigger is not one. */
const MAX_BYTES = 5 * 1024 * 1024;
/** Raster only: an SVG served from our origin could carry script. */
const IMAGE_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif", "image/avif"]);

const key = () => crypto.createHash("sha256").update(`cstep-hotel-photo:${env.JWT_SECRET}`).digest();
const ivKey = () => `cstep-hotel-photo-iv:${env.JWT_SECRET}`;

/** The hotel's photo token, or undefined (a typed hotel has no code, so no photos). */
export function photoTokenFor(hotelCode: unknown): string | undefined {
  const code = String(hotelCode ?? "").trim();
  if (!code || code.length > 64) return undefined;
  // Deterministic: the IV is derived from the code, so one hotel = one token
  // (equal tokens reveal only "same hotel", which the client may know anyway).
  const iv = crypto.createHmac("sha256", ivKey()).update(code).digest().subarray(0, 12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(JSON.stringify({ k: "P", hc: code }), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64url");
}

/** The hotel code inside a token, or null (forged / altered / not ours). */
export function hotelCodeOfToken(token: unknown): string | null {
  try {
    const s = String(token ?? "");
    if (!s || s.length > 200 || !/^[A-Za-z0-9_-]+$/.test(s)) return null;
    const buf = Buffer.from(s, "base64url");
    if (buf.length < 29) return null;
    const d = crypto.createDecipheriv("aes-256-gcm", key(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    const j = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8"));
    return j?.k === "P" && typeof j.hc === "string" && j.hc ? j.hc : null;
  } catch {
    return null;
  }
}

/** Absolute http(s) URLs only, de-duplicated, capped. */
export function usablePhotoUrls(list: unknown): string[] {
  const out: string[] = [];
  for (const v of Array.isArray(list) ? list : []) {
    const raw = typeof v === "string" ? v : (v as any)?.Url ?? (v as any)?.url;
    if (typeof raw !== "string") continue;
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== "https:" && u.protocol !== "http:") continue;
      if (u.username || u.password) continue;
      const href = u.toString();
      if (!out.includes(href)) out.push(href);
    } catch {
      /* not a URL */
    }
    if (out.length >= CSTEP_HOTEL_PHOTOS_MAX) break;
  }
  return out;
}

const listCache = new Map<string, { urls: string[]; ts: number }>();
const inflight = new Map<string, Promise<string[]>>();

function remember(code: string, urls: string[]) {
  if (listCache.size >= LIST_CACHE_MAX) {
    const oldest = listCache.keys().next().value;
    if (oldest !== undefined) listCache.delete(oldest);
  }
  listCache.set(code, { urls, ts: Date.now() });
}

async function resolveList(code: string): Promise<string[]> {
  // 1. The stored catalogue — no supplier call.
  try {
    const { TBOHotelDetail } = await import("../models/TBOHotelDetail.js");
    const row: any = await (TBOHotelDetail as any).findOne({ hotelCode: code }).select("images").lean();
    const stored = usablePhotoUrls(row?.images);
    if (stored.length) return stored;
  } catch {
    /* catalogue unreachable — try the live call */
  }
  // 2. One live HotelDetails read (per-code cached there, never throws).
  try {
    const { fetchHotelContent } = await import("./tbo.hotel.details.service.js");
    const live = await Promise.race([
      fetchHotelContent([code]),
      new Promise<Map<string, any>>((resolve) => setTimeout(() => resolve(new Map()), LIVE_LIST_TIMEOUT_MS())),
    ]);
    return usablePhotoUrls(live.get(code)?.Images);
  } catch {
    return [];
  }
}

/** The hotel's photo URLs (server-side only — never sent to a client). */
export async function hotelPhotoUrls(hotelCode: string): Promise<string[]> {
  const hit = listCache.get(hotelCode);
  if (hit && Date.now() - hit.ts < (hit.urls.length ? LIST_TTL_MS : MISS_TTL_MS)) return hit.urls;
  const running = inflight.get(hotelCode);
  if (running) return running;
  const p = resolveList(hotelCode)
    .then((urls) => {
      remember(hotelCode, urls);
      return urls;
    })
    .finally(() => inflight.delete(hotelCode));
  inflight.set(hotelCode, p);
  return p;
}

export interface HotelPhotoBytes {
  body: Buffer;
  contentType: string;
}

// ── Upstream refusals ────────────────────────────────────────────────────────
// The supplier's image host sits behind a CDN that can refuse a server (a
// 401/403/429, or an HTML page in place of the image). A refusal is per host,
// not per photo, so the host is skipped for a while: no point asking twelve
// times per hotel, and the gallery count stops offering photos that can't load.
// Every failure is logged (throttled) — a silent 404 hid this once already.
const REFUSAL_MS = () => Number(process.env.CSTEP_HOTEL_PHOTO_REFUSAL_MS) || 10 * 60 * 1000;
const LOG_EVERY_MS = 10 * 60 * 1000;
const refusedHosts = new Map<string, number>();
const lastLogged = new Map<string, number>();

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "?";
  }
}

function isRefused(host: string): boolean {
  const until = refusedHosts.get(host);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  refusedHosts.delete(host);
  return false;
}

/** Server log only (never sent to a client): which host, and why. */
function logFailure(host: string, reason: string) {
  const k = `${host} ${reason}`;
  const now = Date.now();
  if (now - (lastLogged.get(k) ?? 0) < LOG_EVERY_MS) return;
  lastLogged.set(k, now);
  if (lastLogged.size > 500) lastLogged.delete(lastLogged.keys().next().value as string);
  console.warn(`[cstep-photo] upstream photo failed host=${host} ${reason}`);
}

function refuse(host: string, reason: string) {
  refusedHosts.set(host, Date.now() + REFUSAL_MS());
  logFailure(host, `${reason} — host skipped for ${Math.round(REFUSAL_MS() / 60000)} min`);
}

/** How many of the hotel's photos can be served now (hosts refusing us don't count). */
export async function servablePhotoCount(hotelCode: string): Promise<number> {
  const urls = await hotelPhotoUrls(hotelCode);
  return Math.min(urls.filter((u) => !isRefused(hostOf(u))).length, CSTEP_HOTEL_PHOTOS_MAX);
}

/** Photo n of a hotel, fetched server-side; null when there is none or it isn't an image. */
export async function fetchHotelPhoto(hotelCode: string, n: number): Promise<HotelPhotoBytes | null> {
  if (!Number.isInteger(n) || n < 0 || n >= CSTEP_HOTEL_PHOTOS_MAX) return null;
  const urls = await hotelPhotoUrls(hotelCode);
  const url = urls[n];
  if (!url) return null;
  const host = hostOf(url);
  if (isRefused(host)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS());
  try {
    // No cookies, no auth, no referrer: the upstream learns nothing about the viewer.
    const r = await fetch(url, { signal: controller.signal, redirect: "follow", headers: { Accept: "image/*" }, referrerPolicy: "no-referrer" } as any);
    const type = String(r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (r.status === 401 || r.status === 403 || r.status === 429) {
      refuse(host, `status=${r.status} type=${type || "-"}`);
      return null;
    }
    if (!r.ok) {
      logFailure(host, `status=${r.status}`);
      return null;
    }
    if (!IMAGE_TYPES.has(type)) {
      // An HTML page where a photo should be is a CDN challenge, not a bad photo.
      if (type === "text/html") refuse(host, `status=${r.status} type=text/html`);
      else logFailure(host, `type=${type || "-"} not an allowed image`);
      return null;
    }
    const declared = Number(r.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_BYTES) {
      logFailure(host, `too large (${declared} bytes)`);
      return null;
    }
    const body = Buffer.from(await r.arrayBuffer());
    if (!body.length || body.length > MAX_BYTES) {
      logFailure(host, `bad size (${body.length} bytes)`);
      return null;
    }
    return { body, contentType: type === "image/jpg" ? "image/jpeg" : type };
  } catch (e: any) {
    logFailure(host, controller.signal.aborted ? `timeout after ${FETCH_TIMEOUT_MS()} ms` : `error=${e?.cause?.code || e?.name || "fetch failed"}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Test seam. */
export function _resetCstepHotelPhotoCache() {
  listCache.clear();
  inflight.clear();
  refusedHosts.clear();
  lastLogged.clear();
}
