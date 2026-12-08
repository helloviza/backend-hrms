// apps/backend/src/services/voucherOffers.ts
//
// The offer strip on the redesigned /admin/vouchers PDFs: the first enabled
// offer of the voucher's type in /admin/sbt/offers (SBTConfig key "offers",
// a `hotel[]` and a `flight[]` list — no dates, no priority, list order is
// the ranking; one global list, no tenant scoping). Read at render time, so a
// PDF keeps the offer that was live when it was made. A read failure prints
// no strip rather than failing the render.
//
// The offer's imageUrl is fetched HERE and handed to the template as a
// data: URI — the HTML never carries a remote URL. https only, 3 s, 500 KB,
// an image/* response; any failure → no image (the strip shows its gift icon).
import SBTConfig from "../models/SBTConfig.js";
import { pickVoucherOffer, type VoucherOffer } from "@plumtrips/shared/voucher-templates/voucherOffer";
import logger from "../utils/logger.js";

export const OFFER_IMAGE_TIMEOUT_MS = 3_000;
export const OFFER_IMAGE_MAX_BYTES = 500 * 1024;

/** The image at `url` as a data:image/… URI, or null (never throws). */
export async function fetchOfferImage(url: string): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const why = (reason: string, extra: Record<string, unknown> = {}) => {
    logger.warn("[voucher-render] offer image not used; printing the gift icon", { host: u.host, reason, ...extra });
    return null;
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), OFFER_IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(u, { signal: ctrl.signal, redirect: "follow" });
    if (!res.ok) return why("status", { status: res.status });
    if (new URL(res.url || u.href).protocol !== "https:") return why("redirected off https");
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!/^image\/[a-z0-9.+-]+$/.test(type)) return why("not an image", { type });
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > OFFER_IMAGE_MAX_BYTES) return why("too big", { bytes: declared });
    if (!res.body) return why("empty body");
    // Count while reading: a missing or false content-length can't get past the cap.
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > OFFER_IMAGE_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return why("too big", { bytes: total });
      }
      chunks.push(value);
    }
    if (total === 0) return why("empty body");
    return `data:${type};base64,${Buffer.concat(chunks).toString("base64")}`;
  } catch (err: any) {
    return why(ctrl.signal.aborted ? "timeout" : "fetch failed", { error: err?.message });
  } finally {
    clearTimeout(timer);
  }
}

export async function activeVoucherOffer(type: "hotel" | "flight"): Promise<VoucherOffer | null> {
  let picked: ReturnType<typeof pickVoucherOffer>;
  try {
    const doc = await SBTConfig.findOne({ key: "offers" }).lean();
    const value = (doc?.value ?? {}) as Record<string, unknown>;
    picked = pickVoucherOffer(value[type]);
  } catch (err: any) {
    logger.warn("[voucher-render] offers unreadable; printing no offer strip", { type, error: err?.message });
    return null;
  }
  if (!picked) return null;
  const image = picked.imageUrl ? await fetchOfferImage(picked.imageUrl) : null;
  return { title: picked.title, description: picked.description, image };
}
