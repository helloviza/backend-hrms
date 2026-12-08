/* ── The offer strip on the redesigned vouchers ─────────────────────────────
   Offers come from /admin/sbt/offers (SBTConfig key "offers": a `hotel[]` and
   a `flight[]` list; no dates, no priority — list order is the ranking). The
   voucher shows the FIRST enabled offer for its type, title + description
   only: no remote image (a render never fetches a URL) and no link (a PDF).
   No enabled offer → no strip. Offer text is never hard-coded here.
   ────────────────────────────────────────────────────────────────────────── */
/** The first enabled offer in `list` that has something to print, or null. */
export function pickVoucherOffer(list) {
    if (!Array.isArray(list))
        return null;
    for (const o of list) {
        if (!o || typeof o !== "object" || o.enabled !== true)
            continue;
        const title = String(o.title ?? "").trim();
        const description = String(o.description ?? "").trim();
        if (title || description)
            return { title, description };
    }
    return null;
}
