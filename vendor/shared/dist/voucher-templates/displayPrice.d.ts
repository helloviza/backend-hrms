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
