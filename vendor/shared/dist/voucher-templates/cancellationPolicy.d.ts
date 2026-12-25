export interface CancelPolicy {
    FromDate?: string;
    ChargeType?: "Fixed" | "Percentage" | "Percent" | number | string;
    CancellationCharge?: number | string;
    Index?: string | number;
    Currency?: string;
    ToDate?: string;
}
export type CancellationTone = "success" | "warning" | "danger" | "info";
export interface CancellationChip {
    label: string;
    tone: CancellationTone;
    icon: "check" | "warning" | "cross";
    isFree: boolean;
    chargePercentage?: number;
}
/** Stitch design-system tone palette already in use elsewhere in the app. */
export declare const TONE_PALETTE: Record<CancellationTone, {
    background: string;
    color: string;
    border: string;
    iconChar: string;
}>;
/** Parse TBO date "DD-MM-YYYY HH:mm:ss" (or ISO fallback) into Date. */
export declare function parseTBODate(input: string | null | undefined): Date | null;
/**
 * A TBO date as an instant. TBO states cancellation times in IST
 * ("DD-MM-YYYY HH:mm:ss"), so the same deadline is the same instant in the
 * browser and on the (UTC) server. Use for comparing with now — parseTBODate
 * stays the wall-clock reading used for display.
 */
export declare function tboDateIST(input: string | null | undefined): Date | null;
/** Format Date as "13 May 2026" (en-IN). */
export declare function formatDateShort(date: Date): string;
/**
 * Format a deadline as "11 Jul 2026, 23:59 IST" (24-hour). The Date is TBO's
 * wall-clock reading (parseTBODate) and TBO states these times in IST, so no
 * zone conversion happens here — the same text in any browser time zone.
 * The comma + "IST" make the time unmistakable: a bare "11:59" was read as a
 * 12-hour clock (2026-12-25).
 */
export declare function formatDateTime(date: Date): string;
/**
 * Drop policies whose FromDate falls after the checkout date.
 * Such tiers can never apply and only clutter the display.
 */
export declare function isCancelDateValid(fromDate: string | null | undefined, checkOut: string): boolean;
/**
 * Filter to policies that can still apply: FromDate ≤ checkOut.
 * Sorted by FromDate ascending. Preserves all valid tiers (no
 * "historical tier" pruning — users see the full multi-tier policy).
 */
export declare function getEffectiveCancelPolicies(policies: CancelPolicy[] | undefined | null, checkOut?: string): CancelPolicy[];
/**
 * The tiers that still matter at `now`: the one in force (latest FromDate
 * at or before now, IST) and every later one. A tier whose successor has
 * already begun is over — a free window that ended is never shown as free.
 * Sorted by FromDate; undated tiers dropped (as getEffectiveCancelPolicies).
 */
export declare function currentCancelPolicies(policies: CancelPolicy[] | undefined | null, opts?: {
    checkOut?: string;
    now?: Date;
}): CancelPolicy[];
/**
 * Convert N CancelPolicy tiers into N CancellationChip lines using
 * deadline-style labels for the free tier and any partial tier with
 * a successor.
 *
 * Per-tier label rules:
 *   Free tier (charge=0) WITH successor       → "Free cancellation until {next.FromDate − 1s, formatted as DD MMM YYYY HH:mm}"
 *   Free tier (charge=0) WITHOUT successor    → "Free cancellation any time"
 *   Partial % tier WITH successor             → "{N}% cancellation charge from {start DD MMM YYYY} to {end DD MMM YYYY}"
 *   Partial % tier WITHOUT successor          → "{N}% cancellation charge from {start DD MMM YYYY}"
 *   100% tier                                 → "100% cancellation charge from {start DD MMM YYYY}"
 *   Fixed-currency tier (charge>0)            → "{Currency} {N} cancellation charge from {start} [to {end}]"
 *
 * Special cases:
 *   1-tier non-refundable (single 100% Percentage tier) → "Non-refundable · 100% charge from booking date"
 *   1-tier free (lone free tier, no successor)          → "Free cancellation any time"
 *   1-tier partial (rare)                               → "{N}% cancellation charge from booking date"
 *
 * Returns [] if input is empty/invalid.
 */
export declare function buildCancellationChips(policies: CancelPolicy[] | undefined | null, opts?: {
    checkOut?: string;
    currencyFallback?: string;
    now?: Date;
}): CancellationChip[];
/**
 * Refundability as TBO's cancellation tiers state it — three states:
 *   true  — some tier costs less than the full price (free, or a % below 100);
 *   false — every tier charges 100% (TBO's way of saying non-refundable);
 *   null  — no tier we can read, or only fixed-amount charges (whether a fixed
 *           amount is the full price is not stated) — never guessed.
 */
export declare function cancelPoliciesRefundable(policies: CancelPolicy[] | undefined | null): boolean | null;
/** TBO's tiers as CancelPolicy[]: GetBookingDetail names the charge "Charge". */
export declare function tboCancelPolicies(list: unknown): CancelPolicy[];
/**
 * One TBO room (search Rooms[] / PreBook Rooms[] / GetBookingDetail
 * HotelRoomsDetails[]): its own IsRefundable first, then its tiers.
 * true / false only when TBO's data says so; null = not stated.
 */
export declare function tboRoomRefundable(room: Record<string, any> | null | undefined): boolean | null;
/**
 * True when the tier in force now (IST) charges 100% and so does every later
 * one — e.g. "free until 18 Dec, 100% from 19 Dec" seen on 20 Dec. False when
 * no tier is in force yet (the time before the first tier is not a charge).
 */
export declare function freeCancellationOver(policies: CancelPolicy[] | undefined | null, opts?: {
    checkOut?: string;
    now?: Date;
}): boolean;
/**
 * One room's refund status for DISPLAY (list badge, filters, tags): TBO's
 * status (tboRoomRefundable), except that a free window already over reads
 * non-refundable. Holds, /book and stored refund status keep TBO's own flag.
 */
export declare function roomRefundableNow(room: Record<string, any> | null | undefined, opts?: {
    checkOut?: string;
    now?: Date;
}): boolean | null;
/** Hotel voucher refund wording (SBT): TBO said the rate is non-refundable. */
export declare const HOTEL_NON_REFUNDABLE_TEXT = "Non-refundable";
/** Hotel voucher refund wording (SBT): TBO stated neither tiers nor refundability. */
export declare const HOTEL_POLICY_UNSTATED_TEXT = "Cancellation as per hotel policy";
/** Pre-booking room tag: TBO said the rate is non-refundable. */
export declare const HOTEL_RATE_NON_REFUNDABLE_TEXT = "Non-refundable rate";
/** Pre-booking room tag: TBO said refundable, without a dated free window ahead. */
export declare const HOTEL_RATE_REFUNDABLE_TEXT = "Refundable";
export interface HotelRefundTag {
    status: "free-until" | "refundable" | "non-refundable" | "unknown";
    label: string;
    tone: CancellationTone;
}
/**
 * The pre-booking room tag (room cards, Review). Three states, from TBO only:
 *   false → "Non-refundable rate";
 *   true  → "Free cancellation until <date>" when a free tier ends at a dated
 *           next tier still ahead of `now` (same date wording as the chips),
 *           else "Refundable";
 *   null / not stated → "Cancellation as per hotel policy" — never either promise.
 */
export declare function hotelRefundTag(refundable: boolean | null | undefined, policies?: CancelPolicy[] | null, opts?: {
    checkOut?: string;
    now?: Date;
}): HotelRefundTag;
/**
 * Compact one-liner for tight spaces (room cards, summary boxes).
 * Returns the first (most permissive) chip plus an isRefundable flag
 * based on whether any free tier exists.
 */
export declare function buildCancellationSummary(policies: CancelPolicy[] | undefined | null, opts?: {
    checkOut?: string;
    currencyFallback?: string;
}): {
    label: string;
    isRefundable: boolean;
    tone: CancellationTone;
};
