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
/**
 * The first enabled offer in `list` that has something to print, or null.
 * Since P2 it also skips an item that is switched off (`active: false`),
 * outside its startsAt / endsAt window at `now`, or not shown on the PDF
 * (`surfaces` without "pdf"). An item with none of those fields is picked
 * exactly as before.
 */
export function pickVoucherOffer(list, now = new Date()) {
    if (!Array.isArray(list))
        return null;
    for (const o of list) {
        if (!o || typeof o !== "object" || o.enabled !== true)
            continue;
        if (offerStatus(o, now) !== "live" || !offerSurfaces(o).includes("pdf"))
            continue;
        const title = String(o.title ?? "").trim();
        const description = String(o.description ?? "").trim();
        const imageUrl = String(o.imageUrl ?? "").trim() || null;
        if (title || description)
            return { title, description, imageUrl };
    }
    return null;
}
/* ── Email offers (booking emails P2, docs/audits/booking-emails-plan.md §7.1-D)
   The same /admin/sbt/offers items carry optional email fields. An item with
   none of them is what it always was: PDF only, always on (while enabled).
     surfaces   "pdf" | "email" — absent / empty = ["pdf"]
     emailTypes which emails show it ("flight_ticket" | "hotel_voucher")
     slot       1 | 2 — at most one offer per slot per email
     startsAt / endsAt  ISO instants; empty = open-ended
     active     default true; false hides it everywhere (PDF and email)
   Both lists (flight[] and hotel[]) are searched for email offers: the list an
   item sits in is its PDF placement, emailTypes is its email placement.
   ────────────────────────────────────────────────────────────────────────── */
export const OFFER_SURFACES = ["pdf", "email"];
export const EMAIL_PROMO_TYPES = ["flight_ticket", "hotel_voucher"];
export const OFFER_TEXT_LIMITS = { headline: 60, body: 120, ctaLabel: 24 };
export const DEFAULT_EMAIL_CTA = "Know more";
const s = (v) => (v == null ? "" : String(v).trim());
/** Where an item shows: its `surfaces`, or ["pdf"] when it has none (every pre-P2 item). */
export function offerSurfaces(o) {
    const list = Array.isArray(o?.surfaces) ? o.surfaces : [];
    const out = OFFER_SURFACES.filter((x) => list.includes(x));
    return out.length ? out : ["pdf"];
}
/** A Date from an ISO string / Date, or null when empty or unparsable. */
export function offerDate(v) {
    if (v == null || v === "")
        return null;
    const d = v instanceof Date ? v : new Date(String(v));
    return Number.isNaN(d.getTime()) ? null : d;
}
/** Switched on: `active` is not false and (legacy) `enabled` is not false. */
export function offerSwitchedOn(o) {
    const r = (o ?? {});
    return r.active !== false && r.enabled !== false;
}
/** Off (switched off) / Scheduled (starts later) / Expired (ended) / Live. Start inclusive, end exclusive. */
export function offerStatus(o, now) {
    if (!offerSwitchedOn(o))
        return "off";
    const r = (o ?? {});
    const start = offerDate(r.startsAt);
    const end = offerDate(r.endsAt);
    if (start && now.getTime() < start.getTime())
        return "scheduled";
    if (end && now.getTime() >= end.getTime())
        return "expired";
    return "live";
}
const httpsUrl = (v) => {
    const t = s(v);
    try {
        return new URL(t).protocol === "https:" ? t : "";
    }
    catch {
        return "";
    }
};
/** An item's email card, or null when it has no headline. */
export function emailPromoOf(o) {
    const r = (o ?? {});
    const headline = s(r.headline).slice(0, OFFER_TEXT_LIMITS.headline);
    if (!headline)
        return null;
    return {
        id: s(r.id),
        headline,
        body: s(r.body).slice(0, OFFER_TEXT_LIMITS.body),
        ctaLabel: (s(r.ctaLabel) || DEFAULT_EMAIL_CTA).slice(0, OFFER_TEXT_LIMITS.ctaLabel),
        linkUrl: httpsUrl(r.linkUrl),
        imageUrl: httpsUrl(r.imageUrl),
    };
}
const updatedMs = (o) => offerDate(o?.updatedAt)?.getTime() ?? 0;
/**
 * The email's offers: [slot 1, slot 2], each the newest-updated item that is
 * live now, shows on email, is for `emailType`, sits in that slot and has a
 * headline — or null. `config` is the SBTConfig "offers" value.
 */
export function pickEmailPromos(config, emailType, now) {
    const c = (config ?? {});
    const items = [...(Array.isArray(c.flight) ? c.flight : []), ...(Array.isArray(c.hotel) ? c.hotel : [])].filter((o) => !!o && typeof o === "object");
    const pick = (slot) => {
        const candidates = items
            .filter((o) => Number(o.slot) === slot)
            .filter((o) => offerSurfaces(o).includes("email"))
            .filter((o) => Array.isArray(o.emailTypes) && o.emailTypes.includes(emailType))
            .filter((o) => offerStatus(o, now) === "live")
            .map((o) => ({ o, card: emailPromoOf(o) }))
            .filter((x) => x.card)
            .sort((a, b) => updatedMs(b.o) - updatedMs(a.o));
        const top = candidates[0];
        return top ? { ...top.card, slot } : null;
    };
    return [pick(1), pick(2)];
}
/** The email type for a booking kind ("flight" / "hotel"), or null (other bookings carry no offers). */
export function emailPromoTypeOf(kind) {
    return kind === "flight" ? "flight_ticket" : kind === "hotel" ? "hotel_voucher" : null;
}
