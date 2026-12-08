/* ── The offer strip on the redesigned vouchers ─────────────────────────────
   Offers come from /admin/sbt/offers (SBTConfig key "offers": a `hotel[]` and
   a `flight[]` list; no dates, no priority — list order is the ranking). The
   voucher shows the FIRST enabled offer for its type: title, description and
   — when the offer has an imageUrl — a thumbnail. The template never sees a
   URL: the backend fetches the image (voucherOffers.ts: https, 3 s, 500 KB,
   image/*) and passes it as a data: URI; on any failure the gift icon shows.
   No link (a PDF). No enabled offer → no strip. Offer text is never
   hard-coded here.
   ────────────────────────────────────────────────────────────────────────── */
/** A data:image/… URI the strip may print; anything else (a URL, a script) → null. */
export function offerImageDataUri(image) {
    const s = String(image ?? "");
    return /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i.test(s) ? s : null;
}
/** The first enabled offer in `list` that has something to print, or null. */
export function pickVoucherOffer(list) {
    if (!Array.isArray(list))
        return null;
    for (const o of list) {
        if (!o || typeof o !== "object" || o.enabled !== true)
            continue;
        const title = String(o.title ?? "").trim();
        const description = String(o.description ?? "").trim();
        const imageUrl = String(o.imageUrl ?? "").trim() || null;
        if (title || description)
            return { title, description, imageUrl };
    }
    return null;
}
