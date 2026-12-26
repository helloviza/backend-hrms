/* ── Shared Hotel Voucher Generator ─────────────────────────────────────────
   Extracted from SBTHotelConfirmed.tsx so the post-booking confirmation page
   and any future "My Hotel Bookings" page share the same Sovereign Concierge
   voucher template without duplicating code.

   Phase 2a: relocated verbatim into @plumtrips/shared so the backend
   voucher-extract flow can render the SAME template. Behavior is unchanged;
   an optional showPrintButton flag (default true) lets non-browser callers
   suppress the print FAB later.
   ────────────────────────────────────────────────────────────────────────── */
import QRCode from "qrcode";
import { chipIcon, iconArrowRight, iconCheck, iconPin, iconPrinter, iconWarning } from "./icons.js";
import { buildCancellationChips, TONE_PALETTE, parseTBODate, formatDateShort, isCancelDateValid as _isCancelDateValid, HOTEL_NON_REFUNDABLE_TEXT, HOTEL_POLICY_UNSTATED_TEXT, } from "./cancellationPolicy.js";
import { PRICE_BLOCK_TITLE, formatDisplayPrice, gstPriceLines, isGstDisplayPrice, } from "./displayPrice.js";
async function generateQRDataUrl(text) {
    try {
        return await QRCode.toDataURL(text, {
            width: 180,
            margin: 1,
            color: { dark: "#002a58", light: "#ffffff" },
            errorCorrectionLevel: "M",
        });
    }
    catch {
        return "";
    }
}
const BRAND_LOGO_URL = "https://plumtrips-assets.s3.amazonaws.com/email/plumtrips-email-logo.png";
export const parseCancelDate = parseTBODate;
export const isCancelDateValid = _isCancelDateValid;
export function formatCancelDate(dateStr) {
    const d = parseTBODate(dateStr || "");
    if (!d)
        return "N/A";
    return formatDateShort(d);
}
/**
 * The calendar day a check-in/out string names, as a UTC-midnight Date.
 *
 * A leading `YYYY-MM-DD` is read field by field rather than through
 * `new Date(s)`: a bare "2026-10-15" parses as UTC midnight while
 * "2026-10-15T00:00:00" parses as LOCAL midnight, so formatting either in the
 * wrong zone can print the day before (a browser west of UTC, or an IST string
 * formatted on a UTC server). Formatting the result with timeZone "UTC" prints
 * exactly the day written.
 */
function calendarDay(d) {
    const m = String(d || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m)
        return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    const dt = new Date(d);
    if (isNaN(dt.getTime()))
        return null;
    return new Date(Date.UTC(dt.getFullYear(), dt.getMonth(), dt.getDate()));
}
/**
 * Voucher check-in/out day: "15 Oct 2026". The year is always printed so a
 * wrong one can't hide. Exported for the redesigned voucher (hotelVoucherRedesign);
 * the SBT pages don't use them — SBTHotelConfirmed imports the
 * exported fmtDateShort below for its own page and keeps its behaviour.
 */
export function voucherDay(d) {
    if (!d)
        return "";
    const dt = calendarDay(d);
    if (!dt)
        return d;
    return dt.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}
export function voucherWeekday(d) {
    if (!d)
        return "";
    const dt = calendarDay(d);
    if (!dt)
        return "";
    return dt.toLocaleDateString("en-IN", { weekday: "long", timeZone: "UTC" });
}
export function fmtDateShort(d) {
    if (!d)
        return "";
    const dt = new Date(d);
    if (isNaN(dt.getTime()))
        return d;
    return dt.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}
export function fmtDayOfWeek(d) {
    if (!d)
        return "";
    const dt = new Date(d);
    if (isNaN(dt.getTime()))
        return "";
    return dt.toLocaleDateString("en-IN", { weekday: "long" });
}
export function extractFirstName(fullName) {
    if (!fullName || fullName.trim() === "")
        return "Valued Guest";
    const cleaned = fullName
        .replace(/^(Mr\.?|Mrs\.?|Ms\.?|Miss\.?|Dr\.?|Prof\.?)\s+/i, "")
        .trim();
    return cleaned.split(/\s+/)[0] || "Valued Guest";
}
function esc(s) {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}
export function parseHotelPolicies(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    const d = raw;
    const conditions = Array.isArray(d.RateConditions) ? d.RateConditions : [];
    let checkInTime = null;
    let checkOutTime = null;
    for (const c of conditions) {
        if (typeof c !== "string")
            continue;
        // "CheckIn Time-Begin: 3:00 PM", or both in one line: "CheckInTime: 12:00
        // CheckOutTime: 12:00" — a value ends where the next "Check…" starts.
        const ciMatch = c.match(/CheckIn\s*Time(?:[-–]Begin)?\s*:\s*(.+?)(?=\s+Check|$)/i);
        if (ciMatch && !checkInTime && ciMatch[1].trim())
            checkInTime = ciMatch[1].trim();
        const coMatch = c.match(/CheckOut\s*Time\s*:\s*(.+?)(?=\s+Check|$)/i);
        if (coMatch && !checkOutTime && coMatch[1].trim())
            checkOutTime = coMatch[1].trim();
    }
    return { checkInTime, checkOutTime, minimumAge: null };
}
function decodeAndStripHtml(raw) {
    // TBO stores HTML-entity-encoded markup (e.g. &lt;li&gt;) — decode then strip tags
    return raw
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/<li[^>]*>/gi, " • ").replace(/<\/li>/gi, "")
        .replace(/<[^>]*>/g, "")
        .replace(/\s{2,}/g, " ")
        .trim();
}
export function parseAdditionalConditions(raw) {
    if (!raw || typeof raw !== "object")
        return null;
    const d = raw;
    const hrd0 = (Array.isArray(d.HotelRoomsDetails) ? d.HotelRoomsDetails[0] : null);
    // TBO puts RateConditions at top-level; HRD[0] is a fallback for other response shapes
    const topRc = Array.isArray(d.RateConditions) ? d.RateConditions : [];
    const hrdRc = Array.isArray(hrd0?.RateConditions) ? hrd0.RateConditions : [];
    const rc = topRc.length > 0 ? topRc : hrdRc;
    const directFees = (d.OptionalFees || hrd0?.OptionalFees);
    let rcFees = null;
    for (const c of rc) {
        if (typeof c !== "string")
            continue;
        if (/^Optional Fees:/i.test(c)) {
            rcFees = decodeAndStripHtml(c.replace(/^Optional Fees:\s*/i, "").trim());
            break;
        }
    }
    const optionalFees = (directFees ? decodeAndStripHtml(directFees) : null) || rcFees || null;
    const directCards = (d.CardsAccepted || hrd0?.CardsAccepted);
    let rcCards = null;
    for (const c of rc) {
        if (typeof c !== "string")
            continue;
        if (/^Cards Accepted:/i.test(c)) {
            rcCards = c.replace(/^Cards Accepted:\s*/i, "").trim();
            break;
        }
    }
    const cardsAccepted = directCards || rcCards || null;
    if (!optionalFees && !cardsAccepted)
        return null;
    return {
        optionalFees,
        cardsAccepted,
        earlyCheckOutNote: "Early check-out will attract full cancellation charges unless otherwise specified.",
    };
}
/**
 * The Cancellation Policy section's lines — the one place they are worked
 * out. generateHotelVoucherHTML renders these, and the voucher page's Summary
 * shows the same lines (backend voucherDisplayDates), so the two can't differ.
 * Every voucher now prints the section (the return type keeps null for callers).
 */
export function cancellationPolicyLines(p) {
    const isExtracted = p.source === "extracted";
    const cancelPolicies = Array.isArray(p.cancelPolicies) ? p.cancelPolicies : [];
    // Our own (SBT) booking: "Non-refundable" only when TBO said so; TBO's tiers
    // when it gave them ("Free cancellation until <date>" only from a free tier
    // with a dated end); otherwise no promise either way.
    if (!isExtracted) {
        if (p.refundable === false)
            return [{ text: HOTEL_NON_REFUNDABLE_TEXT, tone: "danger", kind: "chip" }];
        const sbtChips = buildCancellationChips(cancelPolicies, { checkOut: p.checkOut });
        if (sbtChips.length > 0)
            return sbtChips.map((c) => ({ text: c.label, tone: c.tone, kind: "chip" }));
        return [{ text: HOTEL_POLICY_UNSTATED_TEXT, tone: "info", kind: "info" }];
    }
    // Extracted (/admin/vouchers): the document's own tiers and deadline.
    const chips = buildCancellationChips(cancelPolicies, { checkOut: p.checkOut });
    const deadlineStated = (p.cancellationDeadline?.stated || "").trim();
    // A date-only deadline ends free cancellation at the start of that day; the
    // generic chip would print the second before ("until 20 Jun 2026 23:59").
    const chipLabel = (c) => deadlineStated && p.cancellationDeadline?.dateOnly && c.isFree && c.label.startsWith("Free cancellation until ")
        ? `Free cancellation before ${deadlineStated}`
        : c.label;
    if (chips.length > 0)
        return chips.map((c) => ({ text: chipLabel(c), tone: c.tone, kind: "chip" }));
    // Extracted vouchers always state their cancellation position; when the
    // document gave none, the honest line is "ask the supplier", never "free".
    return [
        {
            text: deadlineStated
                ? `Cancellation deadline: ${deadlineStated}. Charges may apply after this, as per supplier policy.`
                : "As per supplier policy — contact support",
            tone: "info",
            kind: "info",
        },
    ];
}
// Refund wording lives with the refund rule (cancellationPolicy.ts); re-exported
// here so existing imports keep working.
export { HOTEL_NON_REFUNDABLE_TEXT, HOTEL_POLICY_UNSTATED_TEXT };
/**
 * hideFare: a fixed-amount tier ("INR 2,500 cancellation charge from …")
 * prints as "Cancellation charge from …". Percentages are not amounts and
 * stay. Customer-facing SBT bookings already carry percentages only
 * (backend policiesWithoutAmounts); this is the template's own guarantee.
 */
export function withoutAmounts(lines, hideFare) {
    if (!hideFare || !lines)
        return lines;
    return lines.map((l) => ({ ...l, text: l.text.replace(/^(?:[A-Z]{3}|₹|Rs\.?)\s?[\d,]+(?:\.\d+)?\s+cancellation charge/i, "Cancellation charge") }));
}
export async function generateHotelVoucherHTML(params) {
    // Defensive guard — protects against direct-URL bypass where a user could load
    // the voucher page before the booking has been reconciled with the hotel.
    // The UI hides the trigger buttons during this window, but URL-level access
    // would still reach this function. Throw rather than silently render.
    if (params.reconciled !== true) {
        throw new Error("Cannot generate voucher: booking has not been reconciled with hotel. " +
            "Please wait for confirmation to complete.");
    }
    const { hotelName, hotelAddress, checkIn, checkOut, roomName, bookingId, confirmationNo, bookingRefNo, invoiceNumber, tboReferenceNo, roomDescription, rateConditions, amenities, guestFirstName, leadGuestName, allGuestNames, inclusions, cancelPolicies, displayVoucherStatus, totalFare, logoBodyBase64, offers, hotelPolicies, additionalConditions, supportEmail = "hello@plumtrips.com", showPrintButton = true, isDemo = false, source = "sbt", hotelPhone, stayFacts, specialRequests, cancellationDeadline, hideFare = false, } = params;
    // hideFare: no price block, whatever the caller passed.
    const displayPrice = hideFare ? null : params.displayPrice;
    const isExtracted = source === "extracted";
    // Times come only from data: the extracted voucher's own stay times, or the
    // TBO rate conditions SBT parses (parseHotelPolicies). No data → date only.
    const checkInTime = (hotelPolicies?.checkInTime || "").trim();
    const checkOutTime = (hotelPolicies?.checkOutTime || "").trim();
    const demoWatermarkHtml = isDemo
        ? `<div style="position:fixed;top:50%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:120px;font-weight:bold;color:rgba(208,101,73,0.15);z-index:9999;pointer-events:none;white-space:nowrap;">SAMPLE — NOT A REAL RESERVATION</div>`
        : "";
    const demoFooterDisclaimerHtml = isDemo
        ? `<div style="text-align:center;margin:24px 40px;padding:12px 16px;background:#FFF4E5;border:1px solid #D06549;color:#7A3A1E;font-size:11px;font-style:italic;">This document is a sample generated for demonstration purposes only. No booking has been made and no service has been confirmed with any airline, hotel, or supplier.</div>`
        : "";
    /**
     * The full travelling party.
     *
     * The summary card's third cell is labelled "Primary Guest" and shows exactly
     * that — which is accurate but, on a two-guest booking, reads as though the
     * second person is not on the reservation. So when there IS more than one
     * guest, a full-width row below the card names all of them.
     *
     * It goes below the 3-column grid rather than inside that third cell because
     * the cell is a third of the card: two Indian full names wrap it into an
     * unreadable stack, and the hotel desk reads these names off the page at
     * check-in. Full width also scales to a family of five without reflowing the
     * card. When there is one guest — or the source only ever named the lead —
     * nothing is added and the voucher is byte-identical to before.
     */
    const guestList = (() => {
        // Match the same person written two ways. Extraction routinely gives the
        // lead an honorific and omits it in the list — "Mrs. Elena Solomonova" vs
        // "Elena Solomonova" is one guest, and 8 of 55 live hotel records look
        // exactly like that. Comparing the raw strings would count her twice and
        // announce "Guests (2)" on a solo booking, which is a worse lie than the
        // co-guest omission this fixes. So the key drops the honorific and every
        // non-alphanumeric before comparing.
        const key = (s) => s
            .toLowerCase()
            .replace(/^(mr|mrs|ms|miss|mstr|master|dr|prof)\.?\s+/, "")
            .replace(/[^a-z0-9]+/g, "");
        const seen = new Set();
        const out = [];
        // Lead first, so when the two spellings collide the titled one is kept.
        for (const raw of [leadGuestName, ...(allGuestNames ?? [])]) {
            const name = (raw ?? "").trim();
            if (!name)
                continue;
            const k = key(name);
            if (!k || seen.has(k))
                continue;
            seen.add(k);
            out.push(name);
        }
        return out;
    })();
    // "1 night · 1 adult · 1 room" — only the parts the source stated.
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const stayParts = [];
    if (stayFacts?.nights)
        stayParts.push(plural(stayFacts.nights, "night", "nights"));
    if (stayFacts?.adults)
        stayParts.push(plural(stayFacts.adults, "adult", "adults"));
    else if (stayFacts?.guests)
        stayParts.push(plural(stayFacts.guests, "guest", "guests"));
    if (stayFacts?.children)
        stayParts.push(plural(stayFacts.children, "child", "children"));
    if (stayFacts?.rooms)
        stayParts.push(plural(stayFacts.rooms, "room", "rooms"));
    const fullRow = (label, value) => `<div style="grid-column:1/-1;margin-top:2px;padding-top:12px;border-top:1px solid #e2e4e7;">
          <div style="font-size:9px;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:4px;">${label}</div>
          <div style="font-weight:700;color:#002a58;font-size:12px;line-height:1.5;">${value}</div>
        </div>`;
    // The GST price: label left, amount right; the line the client pays is bold,
    // with a rule above it when other lines come before it (FULL's Total). The
    // block never splits across pages: a split total is worse than a 3rd page.
    const chargesBlock = (lines) => `<div style="grid-column:1/-1;margin-top:2px;padding-top:12px;border-top:1px solid #e2e4e7;break-inside:avoid;page-break-inside:avoid;" data-block="charges">
          <div style="font-size:9px;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:4px;">${esc(PRICE_BLOCK_TITLE)}</div>
          <table style="width:100%;border-collapse:collapse;font-size:12px;line-height:1.3;color:#002a58;">${lines
        .map((l, i) => {
        const rule = l.strong && i > 0 ? "border-top:1px solid #d5d8dc;padding-top:2px;" : "";
        const weight = l.strong ? "800" : "600";
        return `<tr><td style="padding:0 12px 0 0;font-weight:${weight};${rule}">${esc(l.label)}</td><td style="padding:0;text-align:right;white-space:nowrap;font-weight:${weight};font-variant-numeric:tabular-nums;${rule}">${esc(l.amount)}${l.suffix ? ` <span style="font-weight:600;color:#6B7280;">${esc(l.suffix)}</span>` : ""}</td></tr>`;
    })
        .join("")}</table>
        </div>`;
    const stayRowHtml = stayParts.length > 0 ? fullRow("Stay", stayParts.map((x) => esc(x)).join(" &middot; ")) : "";
    const displayPriceHtml = !displayPrice
        ? ""
        : isGstDisplayPrice(displayPrice)
            ? chargesBlock(gstPriceLines(displayPrice))
            : fullRow("Total Amount", esc(formatDisplayPrice(displayPrice)));
    const specialRequestsHtml = (specialRequests || "").trim() ? fullRow("Special requests", esc((specialRequests || "").trim())) : "";
    const phoneHtml = (hotelPhone || "").trim()
        ? `<div style="font-size:12px;color:#6B7280;line-height:1.5;margin:-18px 0 24px 0;">Tel: ${esc((hotelPhone || "").trim())}</div>`
        : "";
    /**
     * Reference boxes in the dark sidebar.
     *
     * SBT: unchanged — the TBO hotel reference, then our own booking ID for
     * support. Extracted: the IDs are a third party's, so each is shown under
     * its own honest label (the summary card already shows the booking ID),
     * identical values are shown once, empties are hidden, and support is asked
     * to quote the booking ID rather than calling it a Plumtrips ID.
     */
    const refBox = (label, value, gold) => gold
        ? `<div style="background:#C5A059;padding:12px;border-radius:10px;">
        <div style="font-size:9px;font-weight:700;color:rgba(0,0,0,0.6);margin-bottom:3px;text-transform:uppercase;letter-spacing:1px;">${label}</div>
        <div style="font-size:16px;font-weight:900;letter-spacing:2px;color:#1a1a1a;word-break:break-all;">${esc(value)}</div>
      </div>`
        : `<div style="background:#004080;padding:12px;border-radius:10px;">
        <div style="font-size:9px;opacity:0.6;margin-bottom:3px;text-transform:uppercase;">${label}</div>
        <div style="font-size:12px;font-weight:900;letter-spacing:0.3px;word-break:break-all;">${esc(value)}</div>
      </div>`;
    const extractedRefsHtml = (() => {
        const seen = new Set([String(bookingId || "").trim()].filter(Boolean));
        const out = [];
        const add = (label, value, gold) => {
            const v = String(value ?? "").trim();
            if (!v || seen.has(v))
                return;
            seen.add(v);
            out.push(refBox(label, v, gold));
        };
        add("Hotel confirmation no. — show at check-in", confirmationNo, true);
        add("Supplier voucher no.", bookingRefNo, false);
        const id = String(bookingId || "").trim();
        out.push(`<div style="font-size:9px;opacity:0.7;text-align:center;padding:6px 0 2px;">Need help? hello@plumtrips.com${id ? ` — quote booking ID ${esc(id)}` : ""}</div>`);
        return out.join("\n      ");
    })();
    const additionalGuestsHtml = guestList.length > 1
        ? `<div style="grid-column:1/-1;margin-top:2px;padding-top:12px;border-top:1px solid #e2e4e7;">
          <div style="font-size:9px;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:4px;">Guests (${guestList.length})</div>
          <div style="font-weight:700;color:#002a58;font-size:12px;line-height:1.5;">${guestList.map((g) => esc(g)).join(" &nbsp;&bull;&nbsp; ")}</div>
        </div>`
        : "";
    const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent((hotelName || "") + " " + (hotelAddress || ""))}`;
    const qrDataUrl = await generateQRDataUrl(mapsUrl);
    const cancelLines = withoutAmounts(cancellationPolicyLines({ cancelPolicies, checkOut, cancellationDeadline, source, refundable: params.refundable }), hideFare);
    const cancelLineHtml = (l) => {
        const palette = TONE_PALETTE[l.tone];
        const icon = l.kind === "chip" ? `${chipIcon(l.tone)} ` : "";
        return `<div style="background:${palette.background};color:${palette.color};border:1px solid ${palette.border};padding:6px 12px;border-radius:20px;font-size:11px;font-weight:600;line-height:1.4;display:inline-block;">${icon}${esc(l.text)}</div>`;
    };
    const cancelSectionHtml = cancelLines
        ? `<div style="margin-bottom:20px;">
  <h2 style="font-family:'Manrope',system-ui,sans-serif;font-size:11px;letter-spacing:1.5px;color:#0A1628;margin:0 0 16px 0;text-transform:uppercase;">Cancellation Policy</h2>
  <div style="font-family:'Manrope',system-ui,sans-serif;font-size:10px;color:#1a1a1a;line-height:1.6;display:flex;flex-direction:column;gap:6px;">
    ${cancelLines.map(cancelLineHtml).join("")}
  </div>
</div>
<div style="height:1px;background:#e5e2db;margin-bottom:24px;"></div>`
        : "";
    void totalFare;
    const inclusionsHtml = inclusions.length > 0
        ? inclusions.map((inc) => `<li style="display:flex;align-items:flex-start;gap:8px;padding:4px 0;font-size:12px;color:#374151;"><span style="color:#065f46;flex-shrink:0;">${iconCheck(12)}</span><span>${esc(inc)}</span></li>`).join("")
        : `<li style="font-size:12px;color:#6B7280;padding:4px 0;">Standard room — see hotel for amenities</li>`;
    const enabledOffers = (offers ?? []).filter((o) => o.enabled);
    const hotelOffersHtml = enabledOffers.length > 0
        ? enabledOffers.map((o) => `<div style="margin-top:20px;padding:14px 0;border-top:1px solid #e5e2db;border-bottom:1px solid #e5e2db;font-family:'Manrope',system-ui,sans-serif;display:flex;align-items:center;justify-content:space-between;gap:16px;">
      <div style="flex:1;min-width:0;">
        <div style="font-size:9px;font-weight:700;color:#fe6a34;text-transform:uppercase;letter-spacing:2px;margin-bottom:4px;">PARTNER EXCLUSIVE</div>
        <div style="font-size:12px;font-weight:600;color:#0A1628;line-height:1.3;margin-bottom:2px;">${esc(o.title)}</div>
        ${o.description ? `<div style="font-size:10px;color:#4a4a4a;line-height:1.4;">${esc(o.description)}</div>` : ''}
      </div>
      ${o.ctaUrl ? `<a href="${esc(o.ctaUrl)}" target="_blank" rel="noopener" style="flex-shrink:0;font-size:10px;font-weight:700;color:#0A1628;text-decoration:none;padding:6px 12px;border:1.5px solid #B89968;border-radius:4px;letter-spacing:1px;text-transform:uppercase;white-space:nowrap;">${esc(o.ctaText || 'Learn More')} ${iconArrowRight(10)}</a>` : ''}
    </div>`).join('')
        : '';
    const additionalConditionsHtml = additionalConditions ? (() => {
        const feeLine = additionalConditions.optionalFees
            ? `<div style="margin-bottom:8px;"><strong>Optional Fees:</strong> ${esc(additionalConditions.optionalFees)}</div>`
            : "";
        const cardLine = additionalConditions.cardsAccepted
            ? `<div style="margin-bottom:8px;"><strong>Cards Accepted at Hotel:</strong> ${esc(additionalConditions.cardsAccepted)}</div>`
            : "";
        const noteLine = additionalConditions.earlyCheckOutNote
            ? `<div style="margin-bottom:0;"><strong>Note:</strong> ${esc(additionalConditions.earlyCheckOutNote)}</div>`
            : "";
        return `<div style="margin-bottom:20px;padding:10px 14px;background:#FBF9F4;border-left:3px solid #B89968;border-radius:4px;">
  <h2 style="font-family:'Manrope',system-ui,sans-serif;font-size:11px;letter-spacing:1.5px;color:#0A1628;margin:0 0 12px 0;text-transform:uppercase;">
    ${iconWarning(12)} Additional Fees &#8212; Payable Directly at Hotel
  </h2>
  <p style="font-family:'Manrope',system-ui,sans-serif;font-size:10.5px;color:#4a4a4a;line-height:1.6;margin:0 0 10px 0;font-style:italic;">
    The following are NOT included in your Plumtrips booking and will be settled directly with the property:
  </p>
  <div style="font-family:'Manrope',system-ui,sans-serif;font-size:10.5px;color:#1a1a1a;line-height:1.7;">
    ${feeLine}${cardLine}${noteLine}
  </div>
</div>`;
    })() : "";
    /**
     * Extracted vouchers: the source's own notes, under an honest heading, at
     * the top of the T&C page. On page 1 they sat below the cards and, on 61 of
     * 100 shipped PDFs, ran past the page and spilled onto a page of their own
     * before the forced T&C break; here they share the page that has room.
     */
    const importantInfoHtml = isExtracted && rateConditions && rateConditions.length > 0
        ? `<div style="margin-bottom:20px;">
  <h2 style="font-family:'Manrope',system-ui,sans-serif;font-size:11px;letter-spacing:1.5px;color:#0A1628;margin:0 0 12px 0;text-transform:uppercase;">Important information</h2>
  <ul style="list-style:none;padding:0;margin:0;font-family:'Manrope',system-ui,sans-serif;font-size:10.5px;color:#1a1a1a;line-height:1.5;">${rateConditions.map((c) => `<li style="display:flex;align-items:flex-start;gap:8px;padding:3px 0;"><span style="color:#92400e;flex-shrink:0;">&#8226;</span><span>${esc(c)}</span></li>`).join("")}</ul>
</div>
<div style="height:1px;background:#e5e2db;margin-bottom:24px;"></div>`
        : "";
    const hotelPoliciesHtml = hotelPolicies ? (() => {
        const ciLine = hotelPolicies.checkInTime
            ? `<div style="margin-bottom:6px;"><span style="color:#6b6b6b;">Check-in:</span> <strong>${esc(hotelPolicies.checkInTime)} onwards</strong></div>`
            : "";
        const coLine = hotelPolicies.checkOutTime
            ? `<div style="margin-bottom:6px;"><span style="color:#6b6b6b;">Check-out:</span> <strong>by ${esc(hotelPolicies.checkOutTime)}</strong></div>`
            : "";
        return `<div style="margin-bottom:20px;">
  <h2 style="font-family:'Manrope',system-ui,sans-serif;font-size:11px;letter-spacing:1.5px;color:#0A1628;margin:0 0 16px 0;text-transform:uppercase;">Hotel Policies</h2>
  <div style="font-family:'Manrope',system-ui,sans-serif;font-size:10px;color:#1a1a1a;line-height:1.6;">
    ${ciLine}${coLine}${isExtracted ? "" : `<div style="margin-bottom:6px;"><span style="color:#6b6b6b;">Minimum age:</span> <strong>18 years</strong> — government-issued ID required</div>`}
    <div style="margin-bottom:6px;"><span style="color:#6b6b6b;">At check-in:</span> Present this voucher at reception</div>
  </div>
</div>
<div style="height:1px;background:#e5e2db;margin-bottom:24px;"></div>`;
    })() : "";
    const printButtonHtml = showPrintButton
        ? `<div class="no-print" style="position:fixed;bottom:24px;right:24px;z-index:999;">
  <button onclick="window.print()" style="background:#002a58;color:#ffffff;border:none;border-radius:10px;padding:12px 24px;font-size:13px;font-weight:700;font-family:Manrope,sans-serif;cursor:pointer;box-shadow:0 4px 20px rgba(0,42,88,0.3);">${iconPrinter(14)} Print / Save PDF</button>
</div>`
        : "";
    const __html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Hotel Voucher — ${esc(hotelName)} | PlumTrips</title>
<style>
  @import url('https://fonts.googleapis.com/css2?family=Manrope:wght@400;600;700;800&family=Playfair+Display:ital,wght@0,700;1,700&display=swap');
  *{margin:0;padding:0;box-sizing:border-box;}
  body{font-family:'Manrope',sans-serif;background:#f8f9fa;color:#1A1A1A;-webkit-print-color-adjust:exact;print-color-adjust:exact;}
  @media print{body{background:white;}.no-print{display:none!important;}}
</style>
</head>
<body>
${demoWatermarkHtml}

<div style="height:3px;background:linear-gradient(to right,#C5A059,#002a58,#C5A059);"></div>

${printButtonHtml}

<div style="background:#002a58;padding:20px 40px;display:flex;justify-content:space-between;align-items:center;">
  <div style="display:flex;align-items:center;">
    <img src="${BRAND_LOGO_URL}" style="height:32px;object-fit:contain;" alt="Plumtrips"/>
  </div>
  <div style="text-align:right;">
    <div style="font-size:9px;color:rgba(255,255,255,0.6);text-transform:uppercase;letter-spacing:3px;">Hotel Voucher</div>
    <div style="font-size:11px;color:#C5A059;font-weight:700;text-transform:uppercase;letter-spacing:2px;margin-top:2px;">${esc(displayVoucherStatus)}</div>
  </div>
</div>

<div style="max-width:860px;margin:0 auto;padding:20px 40px 24px;">

  <div style="margin-bottom:24px;">
    <div style="font-size:10px;font-weight:700;color:#002a58;text-transform:uppercase;letter-spacing:3px;border:1px solid rgba(0,42,88,0.2);display:inline-block;padding:3px 10px;border-radius:20px;background:rgba(0,42,88,0.05);margin-bottom:12px;">Booking Confirmed</div>
    <h1 style="font-size:30px;font-weight:900;color:#002a58;letter-spacing:-1px;line-height:1.15;margin-bottom:6px;font-family:Manrope,sans-serif;">Your Sanctuary Awaits, ${esc(guestFirstName)}.</h1>
    <h2 style="font-size:20px;color:#ab3500;margin-bottom:8px;font-family:'Playfair Display',serif;font-style:italic;font-weight:700;">Enjoy Your Stay.</h2>
    <p style="font-size:14px;color:#6B7280;">Your reservation at ${esc(hotelName)} is confirmed.</p>
  </div>

  <div style="display:flex;gap:0;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 20px 40px rgba(0,42,88,0.06);margin-bottom:20px;break-inside:avoid;page-break-inside:avoid;">
    <div style="flex:3;padding:32px;border-right:1px dashed rgba(195,198,210,0.5);">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:24px;">
        <div>
          <div style="display:flex;align-items:baseline;gap:3px;">
            ${logoBodyBase64 ? `<img src="${logoBodyBase64}" style="height:28px;object-fit:contain;" alt="Plumtrips"/>` : `<span style="font-size:18px;font-weight:900;color:#002a58;letter-spacing:-1px;">Plum</span><span style="font-size:18px;font-weight:900;color:#fe6a34;letter-spacing:-1px;">trips</span>`}
          </div>
          <div style="font-size:11px;color:#6B7280;margin-top:2px;">Hotel Voucher</div>
        </div>
        <div style="text-align:right;">
          <div style="font-size:9px;color:#6B7280;text-transform:uppercase;letter-spacing:2px;margin-bottom:4px;">Status</div>
          <span style="background:#004c02;color:#5fc150;font-size:9px;font-weight:700;padding:4px 10px;border-radius:20px;text-transform:uppercase;letter-spacing:2px;">${esc(displayVoucherStatus.toUpperCase())}</span>
        </div>
      </div>
      <div style="position:relative;">
        <div style="font-size:52px;font-weight:700;color:#002a58;margin-bottom:10px;font-family:'Playfair Display',serif;font-style:italic;line-height:1.2;position:relative;">${esc(hotelName)}</div>
      </div>
      ${hotelAddress ? `<div style="display:flex;align-items:flex-start;gap:4px;margin-bottom:24px;"><span style="color:#6B7280;">${iconPin(12)}</span><div style="font-size:12px;color:#6B7280;line-height:1.5;">${esc(hotelAddress)}</div></div>` : ""}${phoneHtml}
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-bottom:20px;">
        <div>
          <div style="font-size:9px;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:2px;margin-bottom:6px;">Check-in</div>
          <div style="font-size:26px;font-weight:900;color:#002a58;line-height:1;">${esc(voucherDay(checkIn))}</div>
          <div style="font-size:12px;color:#6B7280;margin-top:3px;">${esc(voucherWeekday(checkIn))}${checkIn && checkInTime ? `, ${esc(checkInTime)}` : ""}</div>
        </div>
        <div>
          <div style="font-size:9px;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:2px;margin-bottom:6px;">Check-out</div>
          <div style="font-size:26px;font-weight:900;color:#002a58;line-height:1;">${esc(voucherDay(checkOut))}</div>
          <div style="font-size:12px;color:#6B7280;margin-top:3px;">${esc(voucherWeekday(checkOut))}${checkOut && checkOutTime ? `, ${esc(checkOutTime)}` : ""}</div>
        </div>
      </div>
      <div style="background:#f3f4f5;border-radius:10px;padding:14px;display:grid;grid-template-columns:repeat(3,1fr);gap:10px;">
        <div>
          <div style="font-size:9px;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:3px;">Booking ID</div>
          <div style="font-weight:700;color:#002a58;font-size:12px;word-break:break-all;">${esc(bookingId || "—")}</div>
        </div>
        <div>
          <div style="font-size:9px;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:3px;">Room Type</div>
          <div style="font-weight:700;color:#002a58;font-size:12px;">${esc(roomName)}</div>
        </div>
        <div>
          <div style="font-size:9px;font-weight:700;color:#6B7280;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:3px;">Primary Guest</div>
          <div style="font-weight:700;color:#002a58;font-size:12px;">${esc(leadGuestName)}</div>
        </div>
        ${additionalGuestsHtml}${stayRowHtml}${displayPriceHtml}${specialRequestsHtml}
      </div>
    </div>
    <div style="flex:1;background:#002a58;padding:28px;color:#ffffff;display:flex;flex-direction:column;gap:10px;min-width:170px;box-shadow:inset 0 0 30px rgba(0,64,128,0.5),0 20px 40px rgba(0,42,88,0.3);">
      <div style="font-size:9px;font-weight:700;color:rgba(255,255,255,0.6);text-transform:uppercase;letter-spacing:3px;margin-bottom:2px;">Reservation Reference</div>
      ${isExtracted ? extractedRefsHtml : `${tboReferenceNo ? `<div style="background:#C5A059;padding:12px;border-radius:10px;">
        <div style="font-size:9px;font-weight:700;color:rgba(0,0,0,0.6);margin-bottom:3px;text-transform:uppercase;letter-spacing:1px;">HOTEL REFERENCE — SHOW AT CHECK-IN</div>
        <div style="font-size:16px;font-weight:900;letter-spacing:2px;color:#1a1a1a;">${esc(tboReferenceNo)}</div>
      </div>` : ""}
      <div style="background:#004080;padding:12px;border-radius:10px;">
        <div style="font-size:9px;opacity:0.6;margin-bottom:3px;">PLUMTRIPS BOOKING ID — FOR SUPPORT INQUIRIES</div>
        <div style="font-size:14px;font-weight:900;letter-spacing:1px;">${esc(bookingId || "—")}</div>
      </div>
      <div style="font-size:9px;opacity:0.7;text-align:center;padding:6px 0 2px;">Need help? Email hello@plumtrips.com</div>`}
      <div style="background:#ffffff;padding:10px;border-radius:10px;text-align:center;margin-top:4px;">
        ${qrDataUrl ? `<img src="${qrDataUrl}" style="width:108px;height:108px;border-radius:4px;display:block;margin:0 auto;" alt="Hotel Directions QR"/>` : `<div style="width:108px;height:108px;background:#f0f0f0;border-radius:4px;display:flex;align-items:center;justify-content:center;font-size:10px;color:#002a58;text-align:center;margin:0 auto;">Directions</div>`}
        <div style="font-size:9px;font-weight:700;color:#002a58;text-transform:uppercase;letter-spacing:2px;margin-top:6px;">SCAN FOR DIRECTIONS</div>
      </div>
      <div style="border-top:1px solid rgba(255,255,255,0.15);padding-top:10px;margin-top:2px;text-align:center;">
        <div style="font-size:11px;opacity:0.4;font-family:'Playfair Display',serif;font-style:italic;">Plumtrips Digital Voucher</div>
      </div>
    </div>
  </div>

  <div style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px;">
    <div style="background:#ffffff;border-radius:12px;padding:20px;break-inside:avoid;page-break-inside:avoid;box-shadow:0 4px 20px rgba(0,42,88,0.04);">
      <div style="font-size:10px;font-weight:800;color:#002a58;text-transform:uppercase;letter-spacing:2px;margin-bottom:12px;">What&apos;s Included</div>
      <ul style="list-style:none;padding:0;margin:0;">${inclusionsHtml}</ul>
    </div>
    <div style="background:#ffffff;border-radius:12px;padding:20px;break-inside:avoid;page-break-inside:avoid;box-shadow:0 4px 20px rgba(0,42,88,0.04);">
      <div style="font-size:10px;font-weight:800;color:#002a58;text-transform:uppercase;letter-spacing:2px;margin-bottom:12px;">Check-in Information</div>
      <ul style="list-style:none;padding:0;margin:0;">
        ${checkInTime ? `<li style="display:flex;gap:8px;padding:4px 0;font-size:12px;color:#374151;"><span>&#8226;</span><span>Check-in from ${esc(checkInTime)} onwards</span></li>` : ""}
        ${checkOutTime ? `<li style="display:flex;gap:8px;padding:4px 0;font-size:12px;color:#374151;"><span>&#8226;</span><span>Check-out by ${esc(checkOutTime)}</span></li>` : ""}
        <li style="display:flex;gap:8px;padding:4px 0;font-size:12px;color:#374151;"><span>&#8226;</span><span>Carry a government photo ID</span></li>
        <li style="display:flex;gap:8px;padding:4px 0;font-size:12px;color:#374151;"><span>&#8226;</span><span>Present this voucher at reception</span></li>
      </ul>
    </div>
  </div>

  ${hotelOffersHtml}

  ${roomDescription ? `<div style="background:#ffffff;border-radius:12px;padding:20px;break-inside:avoid;page-break-inside:avoid;margin-bottom:16px;box-shadow:0 4px 20px rgba(0,42,88,0.04);">
    <div style="font-size:10px;font-weight:800;color:#002a58;text-transform:uppercase;letter-spacing:2px;margin-bottom:10px;">Room Description</div>
    <p style="font-size:12px;color:#374151;line-height:1.6;margin:0;">${esc(roomDescription)}</p>
  </div>` : ""}

  ${!isExtracted && rateConditions && rateConditions.length > 0 ? `<div style="background:#ffffff;border-radius:12px;padding:20px;break-inside:avoid;page-break-inside:avoid;margin-bottom:16px;box-shadow:0 4px 20px rgba(0,42,88,0.04);">
    <div style="font-size:10px;font-weight:800;color:#002a58;text-transform:uppercase;letter-spacing:2px;margin-bottom:10px;">Rate Conditions</div>
    <ul style="list-style:none;padding:0;margin:0;">${rateConditions.map((c) => `<li style="display:flex;align-items:flex-start;gap:8px;padding:4px 0;font-size:12px;color:#374151;"><span style="color:#92400e;flex-shrink:0;">&#8226;</span><span>${esc(c)}</span></li>`).join("")}</ul>
  </div>` : ""}

  ${amenities && amenities.length > 0 ? `<div style="background:#ffffff;border-radius:12px;padding:20px;break-inside:avoid;page-break-inside:avoid;margin-bottom:16px;box-shadow:0 4px 20px rgba(0,42,88,0.04);">
    <div style="font-size:10px;font-weight:800;color:#002a58;text-transform:uppercase;letter-spacing:2px;margin-bottom:10px;">Amenities</div>
    <p style="font-size:12px;color:#374151;margin:0;">${amenities.map((a) => esc(a)).join(" &bull; ")}</p>
  </div>` : ""}

</div>

<div style="break-before:page;page-break-before:always;max-width:860px;margin:0 auto;padding:28px 40px 48px;">

  <div style="text-align:right;font-size:9px;letter-spacing:1.5px;color:#6b6b6b;margin-bottom:24px;">
    ${esc(hotelName.toUpperCase())} &bull; TERMS &amp; CONDITIONS
  </div>

  <h1 style="font-family:'Playfair Display',Georgia,serif;font-weight:700;font-size:32px;color:#0A1628;margin:0 0 8px 0;">
    Important Booking Terms &amp; Conditions
  </h1>

  <p style="font-family:'Manrope',system-ui,sans-serif;font-size:11px;color:#6b6b6b;font-style:italic;margin:0 0 28px 0;">
    Please read carefully. By proceeding with this booking, you accept these terms.
  </p>

  <div style="height:2px;background:linear-gradient(to right,#B89968,transparent);margin-bottom:24px;"></div>

  ${importantInfoHtml}

  ${cancelSectionHtml}

  ${hotelPoliciesHtml}

  ${additionalConditionsHtml}

  <ol style="font-family:'Manrope',system-ui,sans-serif;font-size:10.5px;color:#1a1a1a;line-height:1.45;padding-left:20px;margin:0;">
    <li style="margin-bottom:6px;">You must present a photo ID at the time of check-in. Hotel may ask for credit card or cash deposit for extra services at the time of check-in.</li>
    <li style="margin-bottom:6px;">All extra charges should be collected directly from clients prior to departure such as parking, phone calls, room service, city tax, etc.</li>
    <li style="margin-bottom:6px;">We don&apos;t accept any responsibility for additional expenses due to changes or delays in air, road, rail, sea or indeed of any other causes; all such expenses will have to be borne by passengers.</li>
    <li style="margin-bottom:6px;">In case of wrong residency &amp; nationality selected by user at the time of booking; the supplement charges may be applicable and need to be paid to the hotel by guest on check-in / check-out.</li>
    <li style="margin-bottom:6px;">Any special request for bed type, early check-in, late check-out, smoking rooms, etc., are not guaranteed as subject to availability at the time of check-in.</li>
    <li style="margin-bottom:6px;">Early check-out will attract full cancellation charges unless otherwise specified.</li>
    <li style="margin-bottom:6px;">In case of a late check-in by the guest, it is essential to inform Plumtrips support in advance to avoid the booking being marked as a no-show.</li>
    <li style="margin-bottom:6px;">Cancellation charges are governed by the cancellation policy specified in this voucher and will be processed as per the property&apos;s terms.</li>
    <li style="margin-bottom:6px;">Plumtrips acts as an authorised distributor and is not the owner or operator of the hotel property. Any disputes regarding the property&apos;s services should be raised with both the property and Plumtrips support concurrently.</li>
    <li style="margin-bottom:6px;">For any assistance, please contact Plumtrips support at hello@plumtrips.com or via your account dashboard.</li>
  </ol>

  <p style="font-family:'Playfair Display',Georgia,serif;font-weight:700;font-size:14px;color:#0A1628;font-style:italic;text-align:center;margin:20px 0 0 0;">
    Thank you for booking with Plumtrips. We wish you a pleasant stay.
  </p>
  ${demoFooterDisclaimerHtml}
  <div style="font-family:'Manrope',system-ui,sans-serif;font-size:8px;color:#9ca3af;text-align:center;margin-top:16px;padding-top:12px;border-top:1px solid #e5e2db;">
    &copy; ${new Date().getFullYear()} Peachmint Trips and Planners Pvt. Ltd.
  </div>

</div>

</body>
</html>`;
    return __html;
}
