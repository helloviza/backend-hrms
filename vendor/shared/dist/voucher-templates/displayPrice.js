/* ── Display price (hotel vouchers from /admin/vouchers) ──────────────────────
   A client-facing price that ops type in by hand. It is never read from the
   supplier's voucher (whose price is usually our cost) and never prefilled.

   One formatter for every place the price is printed or shown — the v2 hotel
   template, the v1 pdfkit fallback and the voucher page — so the text can't
   differ between them. Validation lives here too, so the API and the form
   accept and reject the same amounts.
   ────────────────────────────────────────────────────────────────────────── */
export const DISPLAY_PRICE_CURRENCIES = ["INR", "USD", "AED", "EUR", "GBP", "SGD", "THB"];
/** Amounts must be below this (1,00,00,000) in any currency. */
export const DISPLAY_PRICE_CAP = 10_000_000;
export function isDisplayPriceCurrency(c) {
    return typeof c === "string" && DISPLAY_PRICE_CURRENCIES.includes(c);
}
/**
 * Check what a user sent. The amount must be a positive number (a numeric
 * string is accepted), at most 2 decimal places and below DISPLAY_PRICE_CAP;
 * the currency one of DISPLAY_PRICE_CURRENCIES; inclusiveOfTaxes a boolean.
 */
export function validateDisplayPrice(input) {
    const errors = {};
    const src = (input && typeof input === "object" ? input : {});
    const rawAmount = src.amount;
    const amountText = typeof rawAmount === "number" ? String(rawAmount) : typeof rawAmount === "string" ? rawAmount.trim() : "";
    const amount = typeof rawAmount === "number" ? rawAmount : amountText === "" ? NaN : Number(amountText);
    if (!Number.isFinite(amount))
        errors.amount = "Enter the amount as a number.";
    else if (amount <= 0)
        errors.amount = "The amount must be more than 0.";
    else if (amount >= DISPLAY_PRICE_CAP)
        errors.amount = "The amount must be below 1,00,00,000.";
    else if (!/^\d+(\.\d{1,2})?$/.test(typeof rawAmount === "number" ? String(rawAmount) : amountText))
        errors.amount = "Use at most 2 decimal places.";
    if (!isDisplayPriceCurrency(src.currency))
        errors.currency = `Currency must be one of ${DISPLAY_PRICE_CURRENCIES.join(", ")}.`;
    if (typeof src.inclusiveOfTaxes !== "boolean")
        errors.inclusiveOfTaxes = "Say whether the price includes taxes.";
    if (Object.keys(errors).length > 0)
        return { ok: false, errors };
    return {
        ok: true,
        value: { amount, currency: src.currency, inclusiveOfTaxes: src.inclusiveOfTaxes },
    };
}
/** Thousands separators: Indian (1,23,45,678) or standard (12,345,678). */
function groupDigits(int, indian) {
    if (!indian || int.length <= 3)
        return int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const last3 = int.slice(-3);
    const rest = int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ",");
    return `${rest},${last3}`;
}
/**
 * The amount alone. INR: "₹1,23,456" (Indian grouping; paise only when there
 * are any, "₹12,500.50"). Others: code + standard grouping + 2 decimals,
 * "USD 1,250.00". With `plainCurrency` INR is written "INR 1,23,456" — for
 * the v1 pdfkit voucher, whose built-in font has no ₹ glyph.
 */
export function formatDisplayAmount(p, opts = {}) {
    const isInr = p.currency === "INR";
    const cents = Math.round(p.amount * 100);
    const int = String(Math.floor(cents / 100));
    const frac = String(cents % 100).padStart(2, "0");
    const showFrac = !isInr || frac !== "00";
    const number = `${groupDigits(int, isInr)}${showFrac ? `.${frac}` : ""}`;
    if (isInr && !opts.plainCurrency)
        return `₹${number}`;
    return `${p.currency} ${number}`;
}
/** As printed on the voucher: "₹12,500 (inclusive of all taxes)", "USD 1,250.00 (excluding taxes)". */
export function formatDisplayPrice(p, opts = {}) {
    return `${formatDisplayAmount(p, opts)} (${p.inclusiveOfTaxes ? "inclusive of all taxes" : "excluding taxes"})`;
}
/** Short form for the voucher page: "₹12,500 (incl. taxes)", "USD 1,250.00 (excl. taxes)". */
export function formatDisplayPriceShort(p) {
    return `${formatDisplayAmount(p)} (${p.inclusiveOfTaxes ? "incl. taxes" : "excl. taxes"})`;
}
