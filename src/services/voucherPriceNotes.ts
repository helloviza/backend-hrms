// apps/backend/src/services/voucherPriceNotes.ts
//
// The one test for "this note states the booking's price". Shared by both
// voucher renderers: the v2 adapter (voucherAdapter.adaptHotel) and the v1
// pdfkit fallback (pdfService.generateTravelPDF), so a supplier's price can't
// reach the traveller through either path. Kept dependency-free so pdfService
// can import it without pulling in the templates.

/**
 * A note that states what the booking cost or what was paid for it ("Complete
 * payment to avoid auto cancellation. Amount ₹ 58,530 by 25 Dec", "Booking.com
 * paid 716.67 of this booking … 10,035.57 as the total price"). The extracted
 * voucher goes to the traveller, who must never see the supplier's price, so
 * these are dropped. Needs both a price/payment word AND an amount, and loses
 * to anything about fees the guest pays at the hotel — city/tourist tax,
 * resort fee, deposit, "payable at the property" — which is the guest's to
 * know. Anything else that mentions money stays.
 */
const PRICE_WORD_RE =
  /\b(?:amount|total|grand\s+total|booking\s+(?:amount|value|price)|paid|payment|net\s+rate|price)\b/i;
const AMOUNT_RE =
  /[₹$€£]\s*\d|\b(?:inr|rs\.?|usd|eur|euro|aed|chf|gbp|sar|aud|sgd|thb|myr)\s*\d|\d\s*(?:inr|usd|eur|euros?|aed|chf|gbp|sar|aud|sgd|thb|myr)\b|\b\d{1,3}(?:,\d{2,3})+(?:\.\d+)?\b|\b\d+\.\d{2}\b/i;
const AT_HOTEL_FEE_RE =
  /\b(?:city|tourist|tourism)\s+(?:tax|fee)|\bresort\s+fee|\bdeposit|\bpayable\b|\b(?:paid|pay|collected|charged)\s+(?:directly\s+)?(?:at|to|by)\s+(?:the\s+)?(?:hotel|property)|\bat\s+(?:the\s+)?(?:hotel|property)\b|\bon\s+arrival\b|\bat\s+check[- ]?(?:in|out)\b|\bsupplements?\b/i;
export function isPriceNote(note: string): boolean {
  const s = note || "";
  return PRICE_WORD_RE.test(s) && AMOUNT_RE.test(s) && !AT_HOTEL_FEE_RE.test(s);
}
