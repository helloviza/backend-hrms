export interface VoucherOffer {
    title: string;
    description: string;
    /** The offer's image as a data:image/… URI, already fetched; anything else is ignored. */
    image?: string | null;
}
/** What /admin/sbt/offers holds for the chosen offer; imageUrl is fetched by the backend, never printed. */
export interface PickedVoucherOffer {
    title: string;
    description: string;
    imageUrl: string | null;
}
/** A data:image/… URI the strip may print; anything else (a URL, a script) → null. */
export declare function offerImageDataUri(image: string | null | undefined): string | null;
/**
 * The first enabled offer in `list` that has something to print, or null.
 * Since P2 it also skips an item that is switched off (`active: false`),
 * outside its startsAt / endsAt window at `now`, or not shown on the PDF
 * (`surfaces` without "pdf"). An item with none of those fields is picked
 * exactly as before.
 */
export declare function pickVoucherOffer(list: unknown, now?: Date): PickedVoucherOffer | null;
export declare const OFFER_SURFACES: readonly ["pdf", "email"];
export type OfferSurface = (typeof OFFER_SURFACES)[number];
export declare const EMAIL_PROMO_TYPES: readonly ["flight_ticket", "hotel_voucher"];
export type EmailPromoType = (typeof EMAIL_PROMO_TYPES)[number];
export declare const OFFER_TEXT_LIMITS: {
    readonly headline: 60;
    readonly body: 120;
    readonly ctaLabel: 24;
};
export declare const DEFAULT_EMAIL_CTA = "Know more";
/** Where an item shows: its `surfaces`, or ["pdf"] when it has none (every pre-P2 item). */
export declare function offerSurfaces(o: unknown): OfferSurface[];
/** A Date from an ISO string / Date, or null when empty or unparsable. */
export declare function offerDate(v: unknown): Date | null;
/** Switched on: `active` is not false and (legacy) `enabled` is not false. */
export declare function offerSwitchedOn(o: unknown): boolean;
export type OfferStatus = "live" | "scheduled" | "expired" | "off";
/** Off (switched off) / Scheduled (starts later) / Expired (ended) / Live. Start inclusive, end exclusive. */
export declare function offerStatus(o: unknown, now: Date): OfferStatus;
/** One email offer card, ready for the template (text trimmed to the limits; link https or ""). */
export interface EmailPromo {
    id: string;
    slot: 1 | 2;
    headline: string;
    body: string;
    ctaLabel: string;
    linkUrl: string;
    imageUrl: string;
}
/** An item's email card, or null when it has no headline. */
export declare function emailPromoOf(o: unknown): Omit<EmailPromo, "slot"> | null;
/**
 * The email's offers: [slot 1, slot 2], each the newest-updated item that is
 * live now, shows on email, is for `emailType`, sits in that slot and has a
 * headline — or null. `config` is the SBTConfig "offers" value.
 */
export declare function pickEmailPromos(config: unknown, emailType: EmailPromoType, now: Date): [EmailPromo | null, EmailPromo | null];
/** The email type for a booking kind ("flight" / "hotel"), or null (other bookings carry no offers). */
export declare function emailPromoTypeOf(kind: string): EmailPromoType | null;
