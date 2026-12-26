import type { OfferItem } from "./ticketGenerator.js";
import { parseTBODate, isCancelDateValid as _isCancelDateValid, HOTEL_NON_REFUNDABLE_TEXT, HOTEL_POLICY_UNSTATED_TEXT, type CancellationTone } from "./cancellationPolicy.js";
import { type VoucherPrice } from "./displayPrice.js";
export declare const parseCancelDate: typeof parseTBODate;
export declare const isCancelDateValid: typeof _isCancelDateValid;
export declare function formatCancelDate(dateStr: string | null | undefined): string;
/**
 * Voucher check-in/out day: "15 Oct 2026". The year is always printed so a
 * wrong one can't hide. Exported for the redesigned voucher (hotelVoucherRedesign);
 * the SBT pages don't use them — SBTHotelConfirmed imports the
 * exported fmtDateShort below for its own page and keeps its behaviour.
 */
export declare function voucherDay(d: string): string;
export declare function voucherWeekday(d: string): string;
export declare function fmtDateShort(d: string): string;
export declare function fmtDayOfWeek(d: string): string;
export declare function extractFirstName(fullName: string): string;
export declare function parseHotelPolicies(raw: unknown): {
    checkInTime: string | null;
    checkOutTime: string | null;
    minimumAge: string | null;
} | null;
export declare function parseAdditionalConditions(raw: unknown): {
    optionalFees: string | null;
    cardsAccepted: string | null;
    earlyCheckOutNote: string;
} | null;
export interface HotelVoucherParams {
    hotelName: string;
    hotelAddress: string;
    supportEmail?: string;
    checkIn: string;
    checkOut: string;
    roomName: string;
    bookingId: string;
    confirmationNo: string;
    bookingRefNo: string;
    invoiceNumber?: string;
    tboReferenceNo?: string | null;
    roomDescription?: string | null;
    rateConditions?: string[];
    amenities?: string[];
    guestFirstName: string;
    leadGuestName: string;
    /**
     * Everyone staying on the booking, lead included, in whatever order the
     * source document listed them. Optional: when absent or when it names only
     * the lead, the voucher renders exactly as it did before.
     */
    allGuestNames?: string[];
    inclusions: string[];
    cancelPolicies: any[];
    displayVoucherStatus: string;
    totalFare?: number;
    qrUrl: string;
    logoBodyBase64?: string;
    offers?: OfferItem[];
    hotelPolicies?: {
        checkInTime?: string | null;
        checkOutTime?: string | null;
        minimumAge?: string | null;
    } | null;
    additionalConditions?: {
        optionalFees?: string | null;
        cardsAccepted?: string | null;
        earlyCheckOutNote?: string | null;
    } | null;
    reconciled: boolean;
    showPrintButton?: boolean;
    isDemo?: boolean;
    /**
     * Where the booking data came from. "sbt" (default): our own TBO booking —
     * rendered exactly as before. "extracted": read off a third party's voucher
     * in /admin/vouchers — the template then claims nothing the document didn't
     * state (cancellation wording, fixed policy lines, ID labels, section names).
     */
    source?: "sbt" | "extracted";
    /**
     * SBT bookings: refundability of the booked rate, three-state — true / false
     * from TBO's room data, null (or absent) when TBO did not state it. Only
     * false prints "Non-refundable"; unknown never reads as refundable.
     */
    refundable?: boolean | null;
    /** Hotel phone as printed on the source voucher; rendered under the address. */
    hotelPhone?: string | null;
    /** Stay facts as stated on the source; each part prints only when present. */
    stayFacts?: {
        nights?: number | null;
        adults?: number | null;
        children?: number | null;
        /** Head count when the source gives only a total. */
        guests?: number | null;
        rooms?: number | null;
    } | null;
    specialRequests?: string | null;
    /**
     * Extracted only: the cancellation deadline as the source states it.
     * With no cancellation tiers it prints as a neutral line (a deadline alone
     * doesn't make cancelling before it free); with a free tier and a date-only
     * deadline it names the free chip's end so the date printed is the date
     * stated ("before 21 Jun 2026", not "until 20 Jun 2026 23:59").
     */
    cancellationDeadline?: {
        stated: string;
        dateOnly: boolean;
    } | null;
    /**
     * A client-facing price ops typed in on /admin/vouchers — never the source
     * voucher's own price (usually our cost), and unrelated to totalFare, which
     * the template deliberately does not print. A single amount → a "Total
     * Amount" row in the summary card; a GST price → a "Summary of Charges"
     * block in the same place (it carries no actual price, so none can print);
     * absent → nothing, and the voucher is byte-identical.
     */
    displayPrice?: VoucherPrice | null;
    /**
     * Print no price at all (booking ticket/voucher emails, plan
     * docs/audits/booking-emails-plan.md): drops the displayPrice block and
     * rewords any fixed-amount cancellation tier without its amount. Default
     * false — every existing screen renders exactly as before.
     */
    hideFare?: boolean;
}
/**
 * One line of the voucher's "Cancellation Policy" section, exactly as the PDF
 * prints it. "chip" lines carry the tone's icon; "info" lines are a plain
 * statement with no icon (the supplier-policy / stated-deadline line).
 */
export interface CancellationLine {
    text: string;
    tone: CancellationTone;
    kind: "chip" | "info";
}
/**
 * The Cancellation Policy section's lines — the one place they are worked
 * out. generateHotelVoucherHTML renders these, and the voucher page's Summary
 * shows the same lines (backend voucherDisplayDates), so the two can't differ.
 * Every voucher now prints the section (the return type keeps null for callers).
 */
export declare function cancellationPolicyLines(p: Pick<HotelVoucherParams, "cancelPolicies" | "checkOut" | "cancellationDeadline" | "source" | "refundable">): CancellationLine[] | null;
export { HOTEL_NON_REFUNDABLE_TEXT, HOTEL_POLICY_UNSTATED_TEXT };
/**
 * hideFare: a fixed-amount tier ("INR 2,500 cancellation charge from …")
 * prints as "Cancellation charge from …". Percentages are not amounts and
 * stay. Customer-facing SBT bookings already carry percentages only
 * (backend policiesWithoutAmounts); this is the template's own guarantee.
 */
export declare function withoutAmounts<T extends {
    text: string;
}>(lines: T[] | null, hideFare: boolean): T[] | null;
export declare function generateHotelVoucherHTML(params: HotelVoucherParams): Promise<string>;
