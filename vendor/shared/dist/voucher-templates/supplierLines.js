/* ── Supplier / booking-platform lines never reach a PlumTrips voucher ─────
   Vouchers are re-issued from the supplier's own confirmation, whose notes
   often name the platform the booking was made on or send the guest to that
   platform's app/site ("You can download the MakemyTrip Advance Receipt…",
   "Your hotel is a myBiz assured hotel"). Such a line would tell the client
   where we booked, so the redesigned vouchers (hotel + flight) drop it.
   One list, case-insensitive, shared by both variants. A neutral line stays
   ("GST invoice can be collected from the property").
   ────────────────────────────────────────────────────────────────────────── */
/** Booking platforms, suppliers and "go to their site" phrasing. Edit here only. */
export const SUPPLIER_LINE_PATTERNS = [
    /make\s*my\s*trip/i,
    /\bmmt\b/i,
    /\bmy\s*biz\b/i,
    /\bmy\s*trips\b/i,
    /\bgo\s*ibibo\b/i,
    /\bclear\s*trip\b/i,
    /\byatra(?:\.com)?\b/i,
    /\bease\s*my\s*trip\b/i,
    /\bagoda\b/i,
    /\bbooking\.com\b/i,
    /\bexpedia\b/i,
    /\bhotels\.com\b/i,
    /\btbo\b/i,
    /\btravel\s*boutique\s*online\b/i,
    /\brate\s*hawk\b/i,
    /\bhotel\s*beds\b/i,
    /\bclick\s+here\b/i,
    /\bdownload\b[^.]*\breceipt\b/i,
];
/** True when the line names a booking platform/supplier or points to its app/site. */
export function mentionsSupplier(line) {
    const s = String(line ?? "");
    return SUPPLIER_LINE_PATTERNS.some((re) => re.test(s));
}
/** The list without supplier lines (order kept). */
export function withoutSupplierLines(lines) {
    return (lines ?? []).filter((l) => !mentionsSupplier(l));
}
