/* ── Redesigned flight e-ticket (docs/design/voucher-flight-mockup.webp) ────
   The one flight e-ticket design: /admin/vouchers renders (routes/vouchers.ts)
   and every SBT e-ticket — one-way, round trip, multi-city — built by the
   server from the saved bookings (services/sbtTicket.ts). Refund status comes
   from TicketBooking.refundable (the booked fare), never from isLCC.

   Input: the same bookings adaptFlight builds for generateTicketHTML (the
   first leg + the legs after it), the client price, and the active offer.
   Same page model as the hotel redesign (flowDocument): ONE continuous flow
   on A4 portrait, no forced page breaks; Chromium decides the page count; a
   page the content flows onto gets the slim "E-TICKET (continued)" header.

   Rules kept from the vouchers so far:
     - a box prints only when its data exists; nothing is invented and
       nothing prints "—" (the adapter's "—" placeholders, 00:00 clocks for
       unstated times and the Economy default for an unstated cabin are all
       treated as "not stated" — see TicketBooking.*Stated)
     - the price block is the existing GST / single-amount logic
       (chargesCard → gstPriceLines, subject "flight": "Total Fare"), printed
       once for the whole booking, never the actual (cost) price
     - the demo watermark and disclaimer
   New:
     - web check-in QR only for a mapped airline (WEB_CHECKIN below); no
       search-engine fallback
     - no barcode (the old one was decorative, not a scannable boarding pass)
     - duration as the adapter worked it out (airport time zones), else none
   ────────────────────────────────────────────────────────────────────────── */
import QRCode from "qrcode";
import { mentionsSupplier } from "./supplierLines.js";
import { LABEL_FLIGHT_CONTINUED, PHOTO_FLIGHT, PLUMTRIPS_LOGO_WHITE } from "./brandAssets.js";
import { voucherDay, voucherWeekday } from "./hotelVoucherGenerator.js";
import { NAVY, ORANGE, brandImg, chargesCard, confirmedPill, demoDisclaimer, esc, flowDocument, headerBand, headerTitle, heroGreeting, icon, offerStrip, } from "./hotelVoucherRedesign.js";
import { CABIN_MAP, NON_REFUNDABLE_TEXT, REFUNDABLE_TEXT, tripRefundStatus } from "./ticketGenerator.js";
const INK = "#0B2545";
const MUTED = "#5B6B7F";
const LINE = "#E3E8EF";
const CARD_BG = "#F7F9FC";
const ORANGE_TINT = "#FBEDE8";
const NO_SPLIT = "break-inside:avoid;page-break-inside:avoid;";
/* ── editable copy ── */
/** The mock-up's six general points, printed under "Important Travel Information". */
export const IMPORTANT_TRAVEL_INFORMATION = [
    "Please arrive at the airport at least 2 hours before departure (domestic) or 3 hours (international).",
    "Web check-in opens 48 hours before departure and closes 60 minutes before departure.",
    "Valid government-issued photo ID is mandatory for all passengers.",
    "Cancellation and change fees apply as per fare rules. Contact support for assistance.",
    "Check-in baggage allowance as selected during booking. Excess baggage charged separately.",
    "PlumTrips acts as a booking agent. Flight operations are the responsibility of the airline.",
];
/** The three "Travel essentials" tiles on page 1. */
export const TRAVEL_ESSENTIALS = [
    { icon: "clock", text: "Arrive 2 hours early (domestic) / 3 hours early (international)" },
    { icon: "idcard", text: "Government-issued photo ID required" },
    { icon: "laptop", text: "Web check-in closes 60 minutes before departure" },
];
/**
 * Airlines whose web check-in page the QR opens, matched by the IATA code in
 * the flight number ("6E 2135") or by name. Anything else prints the PNR box
 * without a QR — never a search-engine link.
 *   - Go First is gone (ceased operations).
 *   - Air India + Vistara (merged into Air India): airindia.com. The path was
 *     NOT verified from the build machine (the site didn't answer) — check it.
 *   - Air India Express is a separate airline: deliberately not matched.
 */
export const WEB_CHECKIN = [
    { airline: "IndiGo", codes: ["6E"], name: /\bindigo\b/i, url: "https://www.goindigo.in/web-check-in.html?pnr=" },
    { airline: "SpiceJet", codes: ["SG"], name: /\bspice\s?jet\b/i, url: "https://www.spicejet.com/check-in?pnr=" },
    { airline: "Air India", codes: ["AI", "UK"], name: /\bair\s?india\b(?!\s*express)|\bvistara\b/i, url: "https://www.airindia.com/in/en/manage/web-checkin.html?pnr=" },
    { airline: "AirAsia", codes: ["I5"], name: /\bair\s?asia\b/i, url: "https://www.airasia.com/check-in/en/gb?pnr=" },
    { airline: "Akasa Air", codes: ["QP"], name: /\bakasa\b/i, url: "https://www.akasaair.com/check-in?pnr=" },
];
/** The web check-in URL for this leg, or null (unmapped airline / no PNR). */
export function webCheckInUrl(airlineName, flightNumber, pnr) {
    const p = stated(pnr);
    if (!p)
        return null;
    const code = (flightNumber ?? "").trim().toUpperCase().match(/^([A-Z0-9]{2})(?=[\s-]*\d)/)?.[1] ?? "";
    const name = airlineName ?? "";
    // A name that says Air India Express is never Air India, whatever the code.
    if (/\bair\s?india\s*express\b/i.test(name))
        return null;
    const hit = WEB_CHECKIN.find((a) => (code && a.codes.includes(code)) || a.name.test(name));
    return hit ? `${hit.url}${encodeURIComponent(p)}` : null;
}
/* ── helpers ── */
/** A free-text value (baggage, seat, meal) as printed; null when unstated or naming a supplier. */
function freeText(v) {
    const s = stated(v);
    return s && !mentionsSupplier(s) ? s : null;
}
/** The value as printed, or null when the source stated nothing ("", "—"). */
function stated(v) {
    const s = String(v ?? "").trim();
    return s && !/^[—–-]+$/.test(s) ? s : null;
}
function firstNameOf(p) {
    const n = stated(p?.firstName)?.replace(/^(mr|mrs|ms|miss|mstr|master|dr|prof)\.?\s+/i, "").split(/\s+/)[0];
    return n || null;
}
function fullName(p) {
    return [p.title, p.firstName, p.lastName].map((x) => stated(x)).filter(Boolean).join(" ");
}
function paxTypeLabel(p) {
    if (p.paxTypeStated === false)
        return null;
    const t = String(p.paxType ?? "").toLowerCase();
    return t === "child" || t === "2" ? "Child" : t === "infant" || t === "3" ? "Infant" : t === "adult" || t === "1" ? "Adult" : null;
}
function clock(iso) {
    const m = iso.match(/T(\d{2}):(\d{2})/);
    return m ? `${m[1]}:${m[2]}` : null;
}
function dayLine(iso) {
    const d = voucherDay(iso);
    if (!d || d === iso)
        return null;
    const wd = voucherWeekday(iso);
    return wd ? `${wd}, ${d}` : d;
}
function cabinLabel(b) {
    if (b.cabinStated === false)
        return null;
    return CABIN_MAP[b.cabin] ?? null;
}
/** One figure for the whole leg, or "Varies — see manifest" when passengers differ. */
function legAllowance(values, legLevel) {
    const distinct = [...new Set(values.map(freeText).filter((v) => !!v))];
    if (distinct.length > 1)
        return "Varies — see manifest";
    return distinct[0] ?? freeText(legLevel);
}
async function qrDataUrl(text) {
    try {
        return await QRCode.toDataURL(text, { width: 220, margin: 1, color: { dark: NAVY, light: "#ffffff" }, errorCorrectionLevel: "M" });
    }
    catch {
        return "";
    }
}
/* ── blocks ── */
function endpoint(code, city, time, day, align) {
    const c = stated(code);
    const name = stated(city);
    if (!c && !name && !time && !day)
        return "";
    return `<div style="text-align:${align};min-width:0;">
      ${name ? `<div style="font-size:15px;font-weight:800;color:${INK};line-height:1.2;">${esc(name)}</div>` : ""}
      ${c ? `<div style="font-size:12px;font-weight:700;color:${MUTED};">${name ? `(${esc(c)})` : `<span style="font-size:15px;font-weight:800;color:${INK};">${esc(c)}</span>`}</div>` : ""}
      ${time ? `<div style="font-size:24px;font-weight:800;color:${NAVY};line-height:1.15;margin-top:4px;">${esc(time)}</div>` : ""}
      ${day ? `<div style="font-size:12px;color:${MUTED};margin-top:1px;">${esc(day)}</div>` : ""}
    </div>`;
}
/** The leg: airline, flight no. • cabin, from → to with times, dates, duration. */
function flightCard(b, chip) {
    const airline = stated(b.airlineName);
    const flightNo = stated(b.flightNumber);
    const cabin = cabinLabel(b);
    const meta = [flightNo, cabin].filter(Boolean).map((x) => esc(x)).join(" &bull; ");
    const depTime = b.departureTimeStated === false ? null : clock(b.departureTime || "");
    const arrTime = b.arrivalTimeStated === false ? null : clock(b.arrivalTime || "");
    const from = endpoint(b.origin?.code, b.origin?.city, depTime, dayLine(b.departureTime || ""), "left");
    const to = endpoint(b.destination?.code, b.destination?.city, arrTime, dayLine(b.arrivalTime || ""), "right");
    const duration = stated(b.duration);
    const middle = `<div style="flex:1;min-width:90px;display:flex;flex-direction:column;align-items:center;gap:5px;padding:14px 12px 0 12px;">
      <div style="display:flex;align-items:center;width:100%;gap:6px;">
        <div style="flex:1;border-top:1.5px dashed #C9D3DF;"></div>${icon("plane", 20, NAVY, 1.6)}<div style="flex:1;border-top:1.5px dashed #C9D3DF;"></div>
      </div>
      ${duration ? `<div style="display:flex;align-items:center;gap:4px;background:${CARD_BG};border:1px solid ${LINE};border-radius:999px;padding:2px 9px;font-size:11px;font-weight:700;color:${INK};white-space:nowrap;" data-block="duration">${icon("clock", 12, MUTED)}${esc(duration)}</div>` : ""}
    </div>`;
    const head = airline || meta || chip
        ? `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px;">
        ${icon("plane", 18, ORANGE)}
        ${airline ? `<div style="font-size:15px;font-weight:800;color:${INK};">${esc(airline)}</div>` : ""}
        ${meta ? `<div style="font-size:13px;font-weight:700;color:${MUTED};">${meta}</div>` : ""}
        ${chip ? `<div style="margin-left:auto;background:${ORANGE_TINT};color:${ORANGE};border-radius:999px;padding:2px 10px;font-size:11px;font-weight:800;letter-spacing:0.8px;text-transform:uppercase;">${esc(chip)}</div>` : ""}
      </div>`
        : "";
    if (!head && !from && !to)
        return "";
    return `<div class="card" style="flex:1;min-width:0;padding:12px 16px;display:flex;flex-direction:column;justify-content:center;" data-block="flight">
      ${head}
      <div style="display:flex;align-items:flex-start;">${from || "<div></div>"}${middle}${to || "<div></div>"}</div>
    </div>`;
}
async function pnrBox(b) {
    const pnr = stated(b.pnr);
    if (!pnr)
        return "";
    const url = webCheckInUrl(b.airlineName, b.flightNumber, pnr);
    const qr = url ? await qrDataUrl(url) : "";
    if (!qr) {
        // No QR (unmapped airline): a compact PNR box that does not stretch to the
        // flight card's height, and a neutral pointer — never a search link.
        return `<div style="width:150px;flex-shrink:0;display:flex;flex-direction:column;justify-content:center;gap:7px;${NO_SPLIT}" data-block="pnr">
      <div style="background:${NAVY};border-radius:12px;padding:10px 12px;color:#fff;text-align:center;">
        <div style="font-size:11px;font-weight:800;letter-spacing:1px;color:rgba(255,255,255,0.75);">PNR</div>
        <div style="font-size:22px;font-weight:800;letter-spacing:1px;line-height:1.15;word-break:break-all;">${esc(pnr)}</div>
      </div>
      <div style="font-size:11px;line-height:1.35;color:${MUTED};text-align:center;" data-block="checkin-hint">Check in online on the airline’s website or app.</div>
    </div>`;
    }
    return `<div style="width:150px;flex-shrink:0;background:${NAVY};border-radius:12px;padding:12px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;color:#fff;${NO_SPLIT}" data-block="pnr">
      <div style="font-size:11px;font-weight:800;letter-spacing:1px;color:rgba(255,255,255,0.75);">PNR</div>
      <div style="font-size:22px;font-weight:800;letter-spacing:1px;line-height:1.1;word-break:break-all;text-align:center;">${esc(pnr)}</div>
      ${qr ? `<div style="background:#fff;border-radius:8px;padding:6px 6px 4px 6px;display:flex;flex-direction:column;align-items:center;" data-block="web-checkin">
        <img src="${qr}" width="92" height="92" style="width:92px;height:92px;display:block;" alt="Web check-in QR"/>
        <div style="font-size:11px;font-weight:800;letter-spacing:0.6px;color:${INK};margin-top:2px;">WEB CHECK-IN</div>
      </div>` : ""}
    </div>`;
}
function factsCard(b) {
    const pax = b.passengers ?? [];
    const lead = pax.find((p) => p.isLead) ?? pax[0];
    const leadName = lead ? fullName(lead) : "";
    const others = Math.max(0, pax.length - 1);
    const facts = [];
    // A booking ID that only repeats the PNR (shown in its own box) is left out.
    const bookingId = stated(b.bookingId);
    if (bookingId && bookingId.toUpperCase() !== (stated(b.pnr) ?? "").toUpperCase())
        facts.push({ icon: "ticket", label: "Booking ID", value: bookingId });
    if (leadName)
        facts.push({ icon: "user", label: others ? "Passengers" : "Passenger", value: others ? `${leadName} +${others} more` : leadName });
    // One passenger: their ticket. Several: each is listed in the manifest.
    const ticket = pax.length === 1 ? stated(pax[0].ticketNumber) : null;
    if (ticket)
        facts.push({ icon: "tag", label: "Ticket #", value: ticket });
    if (!facts.length)
        return "";
    return `<div class="card" style="display:flex;padding:9px 4px;" data-block="facts">${facts
        .map((f, i) => `<div style="flex:1;min-width:0;display:flex;gap:8px;align-items:flex-start;padding:0 12px;${i ? `border-left:1px solid ${LINE};` : ""}">${icon(f.icon, 18)}<div style="min-width:0;"><div class="label">${esc(f.label)}</div><div class="value" style="margin-top:2px;word-break:break-word;">${esc(f.value)}</div></div></div>`)
        .join("")}</div>`;
}
function baggageTiles(b) {
    const pax = b.passengers ?? [];
    const checkIn = legAllowance(pax.map((p) => p.checkInBaggage), b.checkInBaggage);
    const cabin = legAllowance(pax.map((p) => p.cabinBaggage), b.cabinBaggage);
    const tile = (ic, label, value, block) => `<div class="card" style="padding:10px 14px;display:flex;gap:11px;align-items:center;" data-block="${block}">
      <div style="width:34px;height:34px;border-radius:9px;background:${ORANGE_TINT};display:flex;align-items:center;justify-content:center;flex-shrink:0;">${icon(ic, 20)}</div>
      <div style="min-width:0;"><div class="label">${esc(label)}</div><div class="value" style="font-size:14px;margin-top:1px;">${esc(value)}</div></div>
    </div>`;
    const tiles = [
        checkIn ? tile("suitcase", "Check-in baggage", checkIn, "baggage-checkin") : "",
        cabin ? tile("trolley", "Cabin baggage", cabin, "baggage-cabin") : "",
    ].filter(Boolean);
    return tiles.length ? `<div class="row">${tiles.join("")}</div>` : "";
}
function essentialsCard() {
    return `<div class="card" style="padding:9px 16px;background:${CARD_BG};" data-block="essentials">
      <div class="label" style="color:${INK};margin-bottom:6px;">Travel essentials</div>
      <div style="display:flex;gap:10px;">${TRAVEL_ESSENTIALS.map((e, i) => `<div style="flex:1;display:flex;gap:8px;align-items:flex-start;${i ? `border-left:1px solid ${LINE};padding-left:10px;` : ""}">${icon(e.icon, 20)}<div style="font-size:12px;line-height:1.35;color:${INK};">${esc(e.text)}</div></div>`).join("")}</div>
    </div>`;
}
/** Passengers on one leg; a column prints only when some passenger has a value. Rows may flow; a row never splits. */
function manifest(b, title) {
    const pax = b.passengers ?? [];
    if (!pax.length)
        return "";
    const cols = [
        { head: "Passenger name", get: (p) => fullName(p) || null, align: "left" },
        { head: "Type", get: paxTypeLabel, align: "left" },
        { head: "Ticket no.", get: (p) => stated(p.ticketNumber) },
        { head: "Seat", get: (p) => freeText(p.seat) },
        { head: "Check-in", get: (p) => freeText(p.checkInBaggage) ?? freeText(b.checkInBaggage) },
        { head: "Cabin", get: (p) => freeText(p.cabinBaggage) ?? freeText(b.cabinBaggage) },
        { head: "Meal", get: (p) => freeText(p.meal) },
    ];
    const shown = cols.filter((c) => pax.some((p) => c.get(p)));
    if (!shown.length)
        return "";
    const th = (c) => `<th style="text-align:${c.align ?? "center"};padding:7px 10px;font-size:11px;font-weight:800;letter-spacing:0.6px;text-transform:uppercase;color:${MUTED};border-bottom:1px solid ${LINE};background:${CARD_BG};">${esc(c.head)}</th>`;
    const rows = pax
        .map((p) => `<tr style="${NO_SPLIT}">${shown
        .map((c, i) => `<td style="text-align:${c.align ?? "center"};padding:7px 10px;font-size:12px;line-height:1.35;border-bottom:1px solid ${LINE};color:${INK};${i === 0 ? "font-weight:800;" : ""}">${esc(c.get(p) ?? "")}</td>`)
        .join("")}</tr>`)
        .join("");
    return `<div data-block="manifest">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;break-after:avoid;page-break-after:avoid;">${icon("users", 20)}<div style="font-size:15px;font-weight:800;color:${INK};">${esc(title)}</div></div>
      <table style="width:100%;border-collapse:collapse;border:1px solid ${LINE};">
        <thead><tr>${shown.map(th).join("")}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}
function route(b) {
    return [stated(b.origin?.code), stated(b.destination?.code)].filter(Boolean).join(" – "); // "→" is in no embedded font
}
/* ── the ticket ── */
/** Flight hero height: shorter than the hotel's so one leg + one passenger fits on one A4 page. */
export const FLIGHT_HERO_H = 140;
export async function generateTicketRedesignHTML(first, later, opts = {}) {
    const now = opts.now ?? new Date();
    const legs = [first, ...(Array.isArray(later) ? later : later ? [later] : [])].filter((l) => !!l);
    const multi = legs.length > 1;
    const isDemo = legs.some((l) => !!l.isDemo);
    const pax = first.passengers ?? [];
    const lead = pax.find((p) => p.isLead) ?? pax[0];
    const name = (firstNameOf(lead) ?? "Traveller").toUpperCase();
    // "Your voyage from <first origin> to <destination>": the far end of a round
    // trip is the first leg's destination, not home again.
    const last = legs[legs.length - 1];
    const roundTrip = multi && !!stated(last.destination?.code) && stated(last.destination?.code) === stated(first.origin?.code);
    const to = roundTrip ? first.destination : last.destination;
    const fromName = stated(first.origin?.city) ?? stated(first.origin?.code);
    const toName = stated(to?.city) ?? stated(to?.code);
    const greeting = heroGreeting({
        headline: `<h1 style="font-size:22px;font-weight:800;color:${INK};line-height:1.2;">The World is Waiting, ${esc(name)}. <span style="color:${ORANGE};font-style:italic;white-space:nowrap;">Let’s Fly.</span></h1>`,
        sub: fromName && toName ? `<div style="font-size:12px;color:${MUTED};margin-top:5px;">Your voyage from ${esc(fromName)} to ${esc(toName)} is confirmed for departure.</div>` : "",
        photo: PHOTO_FLIGHT,
        // The plane spans x 8–60 %, y 41–72 % of the 1200×800 photo: a cover crop
        // would leave it under the fade. Placed at 600 px wide (plane ≈ 310×123 px)
        // with its nose near the right edge of the 476 px photo area; the fade
        // ends (28 %) before the wingtip, and the image's own left edge is masked.
        // 140px (hotel 168): a one-leg, one-passenger ticket fits on one page.
        // The plane (x 8–60 %, y 41–72 % of the photo) stays whole above the bottom fade.
        height: FLIGHT_HERO_H,
        fit: { mode: "place", width: 540, left: 115, top: -142, edgeFade: 7, fadeEnd: 28 },
    });
    const legChip = (i) => (multi ? `Leg ${i + 1} of ${legs.length}` : null);
    const card1 = flightCard(first, legChip(0));
    const pnr = await pnrBox(first);
    const flightRow = card1 || pnr ? `<div class="row" style="align-items:stretch;">${card1}${pnr}</div>` : "";
    const manifestTitle = (b) => `Passenger Manifest & Baggage Allowance${multi && route(b) ? ` · ${route(b)}` : ""}`;
    const laterLegs = await Promise.all(legs.slice(1).map(async (leg, i) => {
        const label = stated(leg.legLabel) ?? "Onward";
        const card = flightCard(leg, `Leg ${i + 2} of ${legs.length} · ${label}`);
        // A leg booked under its own PNR (a split round trip, multi-city) shows it
        // beside its own flight, exactly like the first leg.
        const ownPnr = stated(leg.pnr) && stated(leg.pnr) !== stated(first.pnr) ? await pnrBox(leg) : "";
        const row = card && ownPnr
            ? `<div class="row" style="align-items:stretch;${NO_SPLIT}">${card}${ownPnr}</div>`
            : card ? `<div style="${NO_SPLIT}">${card}</div>` : ownPnr;
        return `<div data-block="leg">
      ${row}
      ${manifest(leg, manifestTitle(leg))}
    </div>`;
    }));
    // Refund status from the booked fare (TicketBooking.refundable), never from
    // isLCC: unknown → no claim either way.
    const refund = tripRefundStatus(legs);
    const refundPill = refund === "refundable"
        ? `<div style="margin-left:auto;background:#DCFCE7;color:#166534;border-radius:999px;padding:2px 10px;font-size:11px;font-weight:800;letter-spacing:0.6px;text-transform:uppercase;" data-block="refundable">Refundable</div>`
        : refund === "non-refundable"
            ? `<div style="margin-left:auto;background:#FEE2E2;color:#B91C1C;border-radius:999px;padding:2px 10px;font-size:11px;font-weight:800;letter-spacing:0.6px;text-transform:uppercase;" data-block="non-refundable">Non-refundable</div>`
            : "";
    const refundText = (v) => (v ? REFUNDABLE_TEXT : NON_REFUNDABLE_TEXT);
    const refundLines = refund === "refundable" || refund === "non-refundable"
        ? [refundText(refund === "refundable")]
        : refund === "mixed"
            ? legs.filter((l) => typeof l.refundable === "boolean").map((l) => `${route(l) || stated(l.pnr) || "Flight"}: ${refundText(l.refundable === true)}`)
            : [];
    const important = `<div class="card" style="padding:10px 16px;background:#EEF4FA;border-color:#D5E3F1;" data-block="travel-info">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:5px;">${icon("info", 20, NAVY)}<div style="font-size:15px;font-weight:800;color:${INK};">Important Travel Information</div>
        ${refundPill}
      </div>
      <ul class="plain">${refundLines.map((t) => `<li data-block="refund-status"><span class="dot"></span><span style="font-weight:700;">${esc(t)}</span></li>`).join("")}${IMPORTANT_TRAVEL_INFORMATION.map((t) => `<li><span class="dot"></span><span>${esc(t)}</span></li>`).join("")}</ul>
    </div>`;
    const generated = `<div style="display:flex;align-items:center;justify-content:center;gap:7px;font-size:12px;color:${MUTED};${NO_SPLIT}" data-block="generated">${icon("calendar", 15, MUTED)}<span>Generated via PlumTrips &nbsp;&bull;&nbsp; ${esc(now.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" }))}</span></div>`;
    const status = (first.status || "CONFIRMED").trim() || "CONFIRMED";
    const firstHeader = headerBand(`${brandImg(PLUMTRIPS_LOGO_WHITE, 30, "Plumtrips")}${headerTitle("E-ticket")}`, confirmedPill(status));
    const body = [
        greeting,
        flightRow,
        factsCard(first),
        baggageTiles(first),
        essentialsCard(),
        chargesCard(opts.displayPrice ?? null, "flight"),
        offerStrip(opts.offer),
        manifest(first, manifestTitle(first)),
        ...laterLegs,
        important,
        generated,
        demoDisclaimer(isDemo),
    ].filter(Boolean).join("\n");
    return flowDocument({
        title: `E-Ticket${stated(first.pnr) ? ` ${stated(first.pnr)}` : ""} | PlumTrips`,
        firstHeader,
        runningLabel: LABEL_FLIGHT_CONTINUED,
        runningText: "E-TICKET (continued)",
        body,
        now,
        isDemo,
    });
}
