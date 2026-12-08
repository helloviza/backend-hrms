import { type VoucherGstMode, type VoucherGstRate } from "./voucherGst.js";
export declare const DISPLAY_PRICE_CURRENCIES: readonly ["INR", "USD", "AED", "EUR", "GBP", "SGD", "THB"];
export type DisplayPriceCurrency = (typeof DISPLAY_PRICE_CURRENCIES)[number];
/** Amounts must be below this (1,00,00,000) in any currency. */
export declare const DISPLAY_PRICE_CAP = 10000000;
export interface DisplayPrice {
    amount: number;
    currency: DisplayPriceCurrency;
    /** true → "(inclusive of all taxes)", false → "(excluding taxes)". */
    inclusiveOfTaxes: boolean;
}
export declare function isDisplayPriceCurrency(c: unknown): c is DisplayPriceCurrency;
export type DisplayPriceValidation = {
    ok: true;
    value: DisplayPrice;
} | {
    ok: false;
    errors: Record<string, string>;
};
/**
 * Check what a user sent. The amount must be a positive number (a numeric
 * string is accepted), at most 2 decimal places and below DISPLAY_PRICE_CAP;
 * the currency one of DISPLAY_PRICE_CURRENCIES; inclusiveOfTaxes a boolean.
 */
export declare function validateDisplayPrice(input: unknown): DisplayPriceValidation;
/**
 * The amount alone. INR: "₹1,23,456" (Indian grouping; paise only when there
 * are any, "₹12,500.50"). Others: code + standard grouping + 2 decimals,
 * "USD 1,250.00". With `plainCurrency` INR is written "INR 1,23,456" — for
 * the v1 pdfkit voucher, whose built-in font has no ₹ glyph.
 */
export declare function formatDisplayAmount(p: Pick<DisplayPrice, "amount" | "currency">, opts?: {
    plainCurrency?: boolean;
}): string;
/** As printed on the voucher: "₹12,500 (inclusive of all taxes)", "USD 1,250.00 (excluding taxes)". */
export declare function formatDisplayPrice(p: DisplayPrice, opts?: {
    plainCurrency?: boolean;
}): string;
/** Short form for the voucher page: "₹12,500 (incl. taxes)", "USD 1,250.00 (excl. taxes)". */
export declare function formatDisplayPriceShort(p: DisplayPrice): string;
/** What the PDF prints for a GST-priced voucher. Deliberately no actual price. */
export interface GstDisplayPrice {
    kind: "GST";
    currency: "INR";
    quotedPrice: number;
    gstMode: VoucherGstMode;
    gstRate: VoucherGstRate;
    /** MARKUP only: print the GST inside the total. Always false for FULL. */
    showGstAmount: boolean;
    /** The charge before (FULL) or including (MARKUP) GST. On a flight ticket this is the fare. */
    roomCharges: number;
    gst: number;
    total: number;
}
/** Either price the templates take: the single amount, or the GST price. */
export type VoucherPrice = DisplayPrice | GstDisplayPrice;
export declare function isGstDisplayPrice(p: VoucherPrice | null | undefined): p is GstDisplayPrice;
/** The GST price as ops entered it (what PUT takes, what is stored). */
export interface GstPriceInput {
    actualPrice: number;
    quotedPrice: number;
    gstMode: VoucherGstMode;
    gstRate: VoucherGstRate;
    showGstAmount: boolean;
}
export type GstPriceValidation = {
    ok: true;
    value: GstPriceInput;
} | {
    ok: false;
    errors: Record<string, string>;
};
/**
 * Check a GST price as a user sent it. Both amounts as validateDisplayPrice's
 * amount; gstMode MARKUP or FULL; gstRate 0, 5, 12 or 18 (a numeric string
 * is accepted); showGstAmount a boolean or absent (false), and false for FULL
 * whatever was sent; currency, if sent, INR. Anything else in the body —
 * totals included — is ignored: the figures are always worked out here.
 */
export declare function validateGstPrice(input: unknown): GstPriceValidation;
/** A GST price → what prints (the figures recomputed, the actual price dropped). */
export declare function gstDisplayPrice(p: GstPriceInput): GstDisplayPrice;
/**
 * A stored price (VoucherExtraction.displayPrice, either shape) → what the
 * templates print, or null. A GST record is recomputed from its inputs —
 * never from a stored total — and loses its actual price here. Anything
 * malformed counts as no price rather than printing something odd.
 *
 * The one exception: a record served to a READ-only caller has had its actual
 * price removed (GET /api/vouchers/:id), so there is nothing to recompute
 * from. Then — and only when actualPrice is absent — the stored printed
 * figures (computed.roomCharges / gst / total) are used as they are.
 */
export declare function voucherPriceFromStored(stored: unknown): VoucherPrice | null;
/** "₹10,000.00" — Indian grouping, always 2 decimals. plainCurrency → "INR 10,000.00" (v1 pdfkit). */
export declare function formatInr2(amount: number, opts?: {
    plainCurrency?: boolean;
}): string;
/** The heading over the GST block, in both engines and the preview. */
export declare const PRICE_BLOCK_TITLE = "Summary of Charges";
/** One printed line: label on the left, amount on the right, an optional note after it. */
export interface PriceLine {
    label: string;
    amount: string;
    suffix?: string;
    /** The line the client pays (bold, rule above it when it is not the only line). */
    strong?: boolean;
}
/**
 * What the price is for: a hotel voucher prices the room, a flight ticket
 * prices the fare (the whole booking — every passenger, every leg). Only the
 * labels differ; the figures and the stored fields are the same.
 */
export type PriceSubject = "hotel" | "flight";
/**
 * The lines a GST price prints — the single source for the v2 templates, the
 * v1 pdfkit voucher and the modal's "Prints as" preview:
 *   FULL                 Room Charges / GST @18% / Total
 *   MARKUP, GST hidden   Total Room Charges ₹10,000.00 (inclusive of all taxes)
 *   MARKUP, GST shown    Total Room Charges / Inclusive of GST @18%: ₹305.08
 * A flight (subject "flight") prints "Total Fare" in place of "Room Charges"
 * and "Total Room Charges". Hotel is the default, so hotel output is unchanged.
 * Always "GST" — the split into IGST or CGST+SGST belongs to the invoice.
 */
export declare function gstPriceLines(p: GstDisplayPrice, opts?: {
    plainCurrency?: boolean;
    subject?: PriceSubject;
}): PriceLine[];
/** One line as text: "Room Charges ₹10,000.00", "Total Room Charges ₹10,000.00 (inclusive of all taxes)". */
export declare function priceLineText(l: PriceLine): string;
/**
 * The price as one line of text for the voucher page (bar, Summary, remove
 * dialog). GST: the printed lines joined with " · ". Single amount: the
 * short form, as before ("₹12,500 (incl. taxes)").
 */
export declare function formatVoucherPriceText(p: VoucherPrice, subject?: PriceSubject): string;
