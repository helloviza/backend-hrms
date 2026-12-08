import { type BrandAsset } from "./brandAssets.js";
import { type HotelVoucherParams } from "./hotelVoucherGenerator.js";
import type { VoucherOffer } from "./voucherOffer.js";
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
/**
 * Greeting with the hero photo on the right: rounded, fading into the white
 * on its left edge so the greeting stays readable. The photo is a committed
 * JPEG inlined as a data URI (brandAssets.ts).
 */
export declare function heroGreeting(p: {
    headline: string;
    sub: string;
    photo: BrandAsset;
    focus: string;
    caption?: string;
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
