import { type BrandAsset } from "./brandAssets.js";
import { type HotelVoucherParams } from "./hotelVoucherGenerator.js";
import { type VoucherOffer } from "./voucherOffer.js";
export interface HotelVoucherRedesignOptions {
    /** The active hotel offer (pickVoucherOffer); null/absent → no offer strip. */
    offer?: VoucherOffer | null;
    /** For the copyright year; defaults to now. */
    now?: Date;
}
export declare const NAVY = "#00477F";
export declare const ORANGE = "#D06549";
export declare const COMPANY_NAME = "Peachmint Trips and Planners Pvt. Ltd.";
export declare const SUPPORT_EMAIL = "hello@plumtrips.com";
export declare const SERVICES_LINE = "Visas | Flights | Hotels | Transfers | Group Booking";
export declare function esc(s: string | number | null | undefined): string;
export declare function brandImg(a: BrandAsset, heightPx: number, alt: string): string;
declare const ICON_PATHS: Record<string, string>;
export declare function icon(name: keyof typeof ICON_PATHS, size?: number, color?: string, stroke?: number): string;
/**
 * Every printed character comes from the fonts embedded here (voucherFonts.ts:
 * Manrope latin + latin-ext, which holds ₹), under a family name the renderers
 * never inject — so the Lambda's near-empty system fonts are never used.
 */
export declare function pageCss(): string;
export declare function headerBand(left: string, right: string): string;
export declare function headerTitle(text: string): string;
export declare function confirmedPill(status: string): string;
/**
 * The slim header on every page the content flows onto. Its label ("HOTEL
 * VOUCHER (continued)") is an IMAGE (brandAssets.ts, drawn in Manrope): the
 * header is position:fixed, so Chromium also paints it on page 1, hidden
 * under page 1's own header — as text it would sit in page 1's text layer.
 */
export declare function runningHeader(label: BrandAsset, labelText: string): string;
/** Banner height and how much of its width the photo covers (mock-ups: ~55–60%). */
export declare const HERO_H = 168;
export declare const HERO_PHOTO_W = 60;
/**
 * How the photo sits in its area (the right HERO_PHOTO_W% of the banner):
 *   - "cover": object-fit cover at `position` (the hotel room: bed on the right);
 *   - "place": the image at a fixed size/offset in px, for a subject the cover
 *     crop would put under the fade (the plane): `edgeFade` softens the
 *     image's own left edge so no seam shows.
 * `fadeEnd` is where the left white→transparent gradient reaches 0, as % of
 * the photo area: the subject must sit to the right of it, never washed out.
 */
export type HeroPhotoFit = {
    mode: "cover";
    position: string;
    fadeEnd: number;
} | {
    mode: "place";
    width: number;
    left: number;
    top: number;
    edgeFade: number;
    fadeEnd: number;
};
/**
 * The hero, as in the mock-ups: a full-width banner directly under the navy
 * header — no border, no rounded corners, no frame. The photo covers the
 * right of the banner and fades into the white on its left (so the greeting
 * sits on a clean light area) and at its bottom (into the page). The greeting
 * stays inside the left half: it never runs onto the visible photo. The photo
 * is a committed JPEG inlined as a data URI (brandAssets.ts).
 */
export declare function heroGreeting(p: {
    headline: string;
    sub: string;
    photo: BrandAsset;
    fit: HeroPhotoFit;
    caption?: string;
    height?: number;
}): string;
export declare function offerStrip(offer: VoucherOffer | null | undefined): string;
/** The footer, fixed to the bottom of every page. */
export declare function footer(now: Date): string;
export declare function demoWatermark(isDemo: boolean): string;
export declare function demoDisclaimer(isDemo: boolean): string;
/**
 * The whole document: page-1 header, one flowing body, the running header
 * and footer. Chromium decides how many A4 pages it takes.
 */
/**
 * Start loading every embedded face while the page parses. Chromium loads a
 * unicode-range face (the latin-ext one, which holds ₹) only once layout
 * reaches such a character — which can be after the renderer's font gate
 * (document.fonts.ready), so the PDF printed ₹ in a fallback font: Arial
 * locally, a box on the Lambda. Loads begun here are pending when the gate
 * runs, so it waits for them. No network: the faces are data: URIs.
 */
export declare function fontPreload(): string;
export declare function flowDocument(p: {
    title: string;
    firstHeader: string;
    runningLabel: BrandAsset;
    runningText: string;
    body: string;
    now: Date;
    isDemo: boolean;
}): string;
export declare function chargesCard(displayPrice: HotelVoucherParams["displayPrice"], subject: "hotel" | "flight"): string;
/** Lead first, each person once ("Mrs. Elena Solomonova" = "Elena Solomonova"). */
export declare function travellingParty(lead: string | null | undefined, all: readonly (string | null | undefined)[] | null | undefined): string[];
/**
 * A cancellation line from the booking that only says what the policy box
 * already says: the same words, a bare "non-refundable" next to a
 * non-refundable policy, or "free cancellation until <date>" next to a policy
 * naming that date. Such lines are left out of "As stated on your booking";
 * the box is hidden when nothing else is left.
 */
export declare function repeatsCancellationPolicy(line: string, policy: readonly string[]): boolean;
export declare function generateHotelVoucherRedesignHTML(params: HotelVoucherParams, opts?: HotelVoucherRedesignOptions): Promise<string>;
export {};
