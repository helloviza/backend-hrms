/* ── Hotel voucher notes, split for the redesigned voucher ──────────────────
   An extracted hotel voucher carries one list of notes (policies.important_
   notes, already stripped of repair notes, price/payment lines and stay perks
   by the adapter). The redesign prints them in three places:

     cancellation → the cancellation box on page 2, beside the honest
                    refundability lines (cancellationPolicyLines)
     checkIn      → "Check-in information" on page 1 (check-in / check-out,
                    photo ID, reception)
     terms        → numbered on page 2 ("Booking Terms & Conditions")

   Every line goes to exactly one place — cancellation first, then check-in —
   and a line repeated in the source prints once. When no terms are left, page
   2 prints HOTEL_FALLBACK_TERMS instead (neutral, true of any hotel stay).
   ────────────────────────────────────────────────────────────────────────── */
/** Printed on page 2 when the source voucher gave no terms of its own. */
export const HOTEL_FALLBACK_TERMS = [
    "A valid government-issued photo ID is required at check-in.",
    "The hotel's own policies apply to this stay.",
    "Any extra charges are payable directly at the hotel.",
    "For help with this booking, contact PlumTrips support at hello@plumtrips.com.",
];
const CANCELLATION_RE = /\bcancel|\bcancell?ation|\brefund|non[\s-]?refundable|no[\s-]?show|\bamend|\bmodif(?:y|ication)/i;
/**
 * A line ABOUT arriving: what to show (photo ID, passport), where (reception,
 * front desk), or when (check-in / check-out time). A line that only mentions
 * check-in in passing ("special requests for early check-in are not
 * guaranteed", "supplement charges payable on check-in") is a term.
 */
const CHECK_IN_RE = new RegExp([
    String.raw `photo\s*id`,
    String.raw `\bid\s*(?:proof|card)`,
    String.raw `\bidentity\b`,
    String.raw `identification`,
    String.raw `\bpassports?\b`,
    String.raw `\baadhaa?r`,
    String.raw `government[\s-]issued`,
    String.raw `\breception\b`,
    String.raw `front[\s-]?desk`,
    String.raw `check[\s-]?in\s*(?:time|from|starts?|begins?|is\s+at|after|:)`,
    String.raw `check[\s-]?out\s*(?:time|by|before|until|till|is\s+at|:)`,
    String.raw `standard\s+check[\s-]?(?:in|out)`,
].join("|"), "i");
/** Same line written twice ("Photo ID required." / "photo id required") is one line. */
function lineKey(s) {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}
export function splitHotelNotes(notes) {
    const out = { checkIn: [], terms: [], cancellation: [] };
    const seen = new Set();
    for (const raw of notes ?? []) {
        const line = typeof raw === "string" ? raw.trim() : "";
        if (!line)
            continue;
        const k = lineKey(line);
        if (!k || seen.has(k))
            continue;
        seen.add(k);
        if (CANCELLATION_RE.test(line))
            out.cancellation.push(line);
        else if (CHECK_IN_RE.test(line))
            out.checkIn.push(line);
        else
            out.terms.push(line);
    }
    return out;
}
