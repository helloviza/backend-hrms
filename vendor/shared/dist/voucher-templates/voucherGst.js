/* ── Voucher GST pricing: the one calculation ────────────────────────────────
   A hotel voucher's GST-aware price (from /admin/vouchers): ops enter the
   actual inventory price (our cost), the client quoted price, a GST mode and
   a rate. This is the only place the figures are worked out — the API, both
   PDF engines and the modal's preview all call it.

   It reproduces the Manual Bookings save hook EXACTLY
   (apps/backend/src/models/ManualBooking.ts, the ON_MARKUP / ON_FULL branch),
   down to the operation order and the toFixed(2) rounding, so a voucher and a
   booking with the same inputs show the same paise. The parity test
   (apps/backend/src/services/voucherGst.parity.test.ts) saves real bookings
   and compares. Do not "fix" the rounding to round-half-up here: toFixed(2)
   on a binary float rounds 222.255 to 222.25, and so does the booking.

   MARKUP  (ManualBooking ON_MARKUP): the client pays the quoted price; GST is
           inside the markup: gst = (quoted − actual) × rate ÷ (100 + rate),
           0 when quoted ≤ actual. serviceFee = (quoted − actual) − gst.
   FULL    (ManualBooking ON_FULL): gst = quoted × rate ÷ 100, added on top;
           total = quoted + gst.
   ────────────────────────────────────────────────────────────────────────── */
export const VOUCHER_GST_MODES = ["MARKUP", "FULL"];
export const VOUCHER_GST_RATES = [0, 5, 12, 18];
export function isVoucherGstMode(m) {
    return typeof m === "string" && VOUCHER_GST_MODES.includes(m);
}
export function isVoucherGstRate(r) {
    return typeof r === "number" && VOUCHER_GST_RATES.includes(r);
}
/** parseFloat(x.toFixed(2)) — the save hook's rounding, verbatim. */
function r2(n) {
    return parseFloat(n.toFixed(2));
}
export function computeVoucherGst(input) {
    const actualPrice = input.actual;
    const quotedPrice = input.quoted;
    const gstPercent = input.rate;
    // Same expressions, same order as ManualBooking.ts (pre-save hook).
    const diff = quotedPrice - actualPrice;
    if (input.mode === "MARKUP") {
        const gstAmount = diff > 0 ? parseFloat((diff * gstPercent / (100 + gstPercent)).toFixed(2)) : 0;
        const basePrice = parseFloat((diff - gstAmount).toFixed(2));
        const grandTotal = parseFloat(quotedPrice.toFixed(2));
        return { roomCharges: grandTotal, serviceFee: basePrice, gst: gstAmount, total: grandTotal, margin: basePrice };
    }
    const gstAmount = parseFloat((quotedPrice * gstPercent / 100).toFixed(2));
    const grandTotal = parseFloat((quotedPrice + gstAmount).toFixed(2));
    const basePrice = parseFloat(diff.toFixed(2));
    return { roomCharges: r2(quotedPrice), gst: gstAmount, total: grandTotal, margin: basePrice };
}
