/* ── Display price (hotel vouchers from /admin/vouchers) ──────────────────────
   A client-facing price that ops type in by hand. It is never read from the
   supplier's voucher (whose price is usually our cost) and never prefilled.

   One formatter for every place the price is printed or shown — the v2 hotel
   template, the v1 pdfkit fallback and the voucher page — so the text can't
   differ between them. Validation lives here too, so the API and the form
   accept and reject the same amounts.

   Two shapes: the single amount below (any listed currency; since the GST
   price, non-INR only for new prices — old INR ones keep printing), and the
   GST price further down (INR).
   ────────────────────────────────────────────────────────────────────────── */
import { VOUCHER_GST_RATES, computeVoucherGst, isVoucherGstMode, isVoucherGstRate, } from "./voucherGst.js";
export const DISPLAY_PRICE_CURRENCIES = ["INR", "USD", "AED", "EUR", "GBP", "SGD", "THB"];
/** Amounts must be below this (1,00,00,000) in any currency. */
export const DISPLAY_PRICE_CAP = 10_000_000;
export function isDisplayPriceCurrency(c) {
    return typeof c === "string" && DISPLAY_PRICE_CURRENCIES.includes(c);
}
/**
 * One amount as a user sent it: a positive number (a numeric string is
 * accepted), at most 2 decimal places, below DISPLAY_PRICE_CAP.
 */
function checkAmount(raw) {
    const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
    const amount = typeof raw === "number" ? raw : text === "" ? NaN : Number(text);
    if (!Number.isFinite(amount))
        return { error: "Enter the amount as a number." };
    if (amount <= 0)
        return { error: "The amount must be more than 0." };
    if (amount >= DISPLAY_PRICE_CAP)
        return { error: "The amount must be below 1,00,00,000." };
    if (!/^\d+(\.\d{1,2})?$/.test(text))
        return { error: "Use at most 2 decimal places." };
    return { amount };
}
/**
 * Check what a user sent. The amount must be a positive number (a numeric
 * string is accepted), at most 2 decimal places and below DISPLAY_PRICE_CAP;
 * the currency one of DISPLAY_PRICE_CURRENCIES; inclusiveOfTaxes a boolean.
 */
export function validateDisplayPrice(input) {
    const errors = {};
    const src = (input && typeof input === "object" ? input : {});
    const amountCheck = checkAmount(src.amount);
    const amount = "error" in amountCheck ? NaN : amountCheck.amount;
    if ("error" in amountCheck)
        errors.amount = amountCheck.error;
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
export function isGstDisplayPrice(p) {
    return !!p && p.kind === "GST";
}
/**
 * Check a GST price as a user sent it. Both amounts as validateDisplayPrice's
 * amount; gstMode MARKUP or FULL; gstRate 0, 5, 12 or 18 (a numeric string
 * is accepted); showGstAmount a boolean or absent (false), and false for FULL
 * whatever was sent; currency, if sent, INR. Anything else in the body —
 * totals included — is ignored: the figures are always worked out here.
 */
export function validateGstPrice(input) {
    const errors = {};
    const src = (input && typeof input === "object" ? input : {});
    const actual = checkAmount(src.actualPrice);
    if ("error" in actual)
        errors.actualPrice = actual.error;
    const quoted = checkAmount(src.quotedPrice);
    if ("error" in quoted)
        errors.quotedPrice = quoted.error;
    if (!isVoucherGstMode(src.gstMode))
        errors.gstMode = "GST mode must be MARKUP or FULL.";
    const rawRate = src.gstRate;
    const rate = typeof rawRate === "number" ? rawRate : typeof rawRate === "string" && rawRate.trim() !== "" ? Number(rawRate) : NaN;
    if (!isVoucherGstRate(rate))
        errors.gstRate = `GST rate must be one of ${VOUCHER_GST_RATES.join(", ")} (%).`;
    if (src.showGstAmount !== undefined && typeof src.showGstAmount !== "boolean")
        errors.showGstAmount = "Say whether to show the GST amount.";
    if (src.currency !== undefined && src.currency !== "INR")
        errors.currency = "GST pricing is in INR. Use the single amount for another currency.";
    if (Object.keys(errors).length > 0)
        return { ok: false, errors };
    const gstMode = src.gstMode;
    return {
        ok: true,
        value: {
            actualPrice: actual.amount,
            quotedPrice: quoted.amount,
            gstMode,
            gstRate: rate,
            showGstAmount: gstMode === "MARKUP" && src.showGstAmount === true,
        },
    };
}
/** A GST price → what prints (the figures recomputed, the actual price dropped). */
export function gstDisplayPrice(p) {
    const c = computeVoucherGst({ actual: p.actualPrice, quoted: p.quotedPrice, mode: p.gstMode, rate: p.gstRate });
    return {
        kind: "GST",
        currency: "INR",
        quotedPrice: p.quotedPrice,
        gstMode: p.gstMode,
        gstRate: p.gstRate,
        showGstAmount: p.gstMode === "MARKUP" && p.showGstAmount === true,
        roomCharges: c.roomCharges,
        gst: c.gst,
        total: c.total,
    };
}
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
export function voucherPriceFromStored(stored) {
    if (!stored || typeof stored !== "object")
        return null;
    const p = stored;
    if (p.kind === "GST") {
        if (p.actualPrice === undefined || p.actualPrice === null)
            return gstDisplayPriceFromPrinted(p);
        const actualPrice = Number(p.actualPrice);
        const quotedPrice = Number(p.quotedPrice);
        const gstRate = Number(p.gstRate);
        if (!(actualPrice > 0) || !(quotedPrice > 0) || !Number.isFinite(actualPrice) || !Number.isFinite(quotedPrice))
            return null;
        if (!isVoucherGstMode(p.gstMode) || !isVoucherGstRate(gstRate))
            return null;
        return gstDisplayPrice({ actualPrice, quotedPrice, gstMode: p.gstMode, gstRate, showGstAmount: p.showGstAmount === true });
    }
    const amount = Number(p.amount);
    if (!Number.isFinite(amount) || amount <= 0 || !isDisplayPriceCurrency(p.currency))
        return null;
    return { amount, currency: p.currency, inclusiveOfTaxes: p.inclusiveOfTaxes !== false };
}
/** A GST record without its actual price: print its stored figures, or null if they're unusable. */
function gstDisplayPriceFromPrinted(p) {
    const c = (p.computed && typeof p.computed === "object" ? p.computed : {});
    const quotedPrice = Number(p.quotedPrice);
    const gstRate = Number(p.gstRate);
    const roomCharges = Number(c.roomCharges);
    const gst = Number(c.gst);
    const total = Number(c.total);
    if (!(quotedPrice > 0) || !(roomCharges > 0) || !(total > 0) || !(gst >= 0))
        return null;
    if (![quotedPrice, roomCharges, gst, total].every(Number.isFinite))
        return null;
    if (!isVoucherGstMode(p.gstMode) || !isVoucherGstRate(gstRate))
        return null;
    return {
        kind: "GST",
        currency: "INR",
        quotedPrice,
        gstMode: p.gstMode,
        gstRate,
        showGstAmount: p.gstMode === "MARKUP" && p.showGstAmount === true,
        roomCharges,
        gst,
        total,
    };
}
/** "₹10,000.00" — Indian grouping, always 2 decimals. plainCurrency → "INR 10,000.00" (v1 pdfkit). */
export function formatInr2(amount, opts = {}) {
    const cents = Math.round(amount * 100);
    const sign = cents < 0 ? "-" : "";
    const abs = Math.abs(cents);
    const number = `${groupDigits(String(Math.floor(abs / 100)), true)}.${String(abs % 100).padStart(2, "0")}`;
    return `${sign}${opts.plainCurrency ? "INR " : "₹"}${number}`;
}
/** The heading over the GST block, in both engines and the preview. */
export const PRICE_BLOCK_TITLE = "Summary of Charges";
/** The charge label for a subject, in each place it prints. */
function chargeLabels(subject) {
    return subject === "flight"
        ? { charges: "Total Fare", total: "Total Fare" }
        : { charges: "Room Charges", total: "Total Room Charges" };
}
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
export function gstPriceLines(p, opts = {}) {
    const fmt = (n) => formatInr2(n, opts);
    const label = chargeLabels(opts.subject ?? "hotel");
    if (p.gstMode === "FULL") {
        return [
            { label: label.charges, amount: fmt(p.roomCharges) },
            { label: `GST @${p.gstRate}%`, amount: fmt(p.gst) },
            { label: "Total", amount: fmt(p.total), strong: true },
        ];
    }
    if (!p.showGstAmount) {
        return [{ label: label.total, amount: fmt(p.total), suffix: "(inclusive of all taxes)", strong: true }];
    }
    return [
        { label: label.total, amount: fmt(p.total), strong: true },
        { label: `Inclusive of GST @${p.gstRate}%:`, amount: fmt(p.gst) },
    ];
}
/** One line as text: "Room Charges ₹10,000.00", "Total Room Charges ₹10,000.00 (inclusive of all taxes)". */
export function priceLineText(l) {
    return `${l.label} ${l.amount}${l.suffix ? ` ${l.suffix}` : ""}`;
}
/**
 * The price as one line of text for the voucher page (bar, Summary, remove
 * dialog). GST: the printed lines joined with " · ". Single amount: the
 * short form, as before ("₹12,500 (incl. taxes)").
 */
export function formatVoucherPriceText(p, subject = "hotel") {
    if (isGstDisplayPrice(p))
        return gstPriceLines(p, { subject }).map(priceLineText).join(" · ");
    return formatDisplayPriceShort(p);
}
