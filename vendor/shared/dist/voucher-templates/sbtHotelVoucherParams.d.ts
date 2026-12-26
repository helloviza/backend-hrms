import { type HotelVoucherParams } from "./hotelVoucherGenerator.js";
import type { OfferItem } from "./ticketGenerator.js";
type AnyObj = Record<string, any>;
/** Same window as the SBT pages' Download gate. */
export declare const HOTEL_VOUCHER_RECONCILE_GRACE_MS: number;
export declare class HotelVoucherNotReconciled extends Error {
    code: "NOT_RECONCILED";
    constructor();
}
/** Has the booking been reconciled with TBO (or is it old enough to pre-date the check)? */
export declare function isHotelVoucherReconciled(b: AnyObj, now?: Date): boolean;
/** The Google Maps search link the voucher's QR code points at. */
export declare function hotelMapsUrl(b: AnyObj): string;
export type SbtHotelVoucherContext = {
    /** Data URI of the body logo; "" prints the text wordmark. */
    logoBodyBase64?: string;
    /** The hotel offers list (SBTConfig "offers".hotel); only enabled ones print. */
    offers?: OfferItem[];
    supportEmail?: string;
    /** Precomputed QR data URI; absent → made here from the maps link. */
    qrUrl?: string;
    /** Print no price (booking emails). */
    hideFare?: boolean;
    /** Suppress the browser-only Print button (server PDFs). */
    showPrintButton?: boolean;
    now?: Date;
};
/**
 * The voucher params for one SBT hotel booking (customer view). Throws
 * HotelVoucherNotReconciled when the voucher may not be shown yet.
 */
export declare function sbtHotelVoucherParamsOf(b: AnyObj, ctx?: SbtHotelVoucherContext): Promise<HotelVoucherParams>;
export {};
