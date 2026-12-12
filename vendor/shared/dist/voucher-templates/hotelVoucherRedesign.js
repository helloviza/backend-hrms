/* ── Redesigned hotel voucher (docs/design/voucher-hotel-mockup.webp) ───────
   Used ONLY by /admin/vouchers renders (routes/vouchers.ts). The SBT pages
   keep generateHotelVoucherHTML, byte for byte.

   Same params as generateHotelVoucherHTML (adaptHotel builds them), plus the
   active offer. The rules it keeps from the old voucher:
     - every box prints only when its data exists; nothing is invented and
       nothing prints "—"
     - cancellation wording comes from cancellationPolicyLines (the honest
       three-state rules); null refundability never reads as refundable
     - the price block is the existing GST / single-amount logic, never the
       actual (cost) price, and never splits across pages
     - the demo watermark and disclaimer
   New:
     - ONE continuous flow on A4 portrait; Chromium decides the page count.
       A page the content flows onto gets a slim running header ("HOTEL
       VOUCHER (continued)"); every page gets the same footer. Cards never
       split; only the terms list may flow, row by row.
     - every image and font is inline: brand PNGs and hero photos
       (brandAssets.ts), inline SVG icons, the QR as a data URI; no @import, no URL
   ────────────────────────────────────────────────────────────────────────── */
import { mentionsSupplier, withoutSupplierLines } from "./supplierLines.js";
import { VOUCHER_FONT_CSS, VOUCHER_FONT_FAMILY, VOUCHER_FONT_WEIGHTS } from "./voucherFonts.js";
import QRCode from "qrcode";
import { HELLOVIZA_X_PLUMTRIPS, LABEL_HOTEL_CONTINUED, PHOTO_HOTEL_ROOM, PLUMTRIPS_LOGO, PLUMTRIPS_LOGO_WHITE } from "./brandAssets.js";
import { cancellationPolicyLines, voucherDay, voucherWeekday } from "./hotelVoucherGenerator.js";
import { HOTEL_FALLBACK_TERMS, splitHotelNotes } from "./hotelNotes.js";
import { PRICE_BLOCK_TITLE, formatDisplayPrice, gstPriceLines, isGstDisplayPrice } from "./displayPrice.js";
import { offerImageDataUri } from "./voucherOffer.js";
/* ── brand ── */
export const NAVY = "#00477F";
export const ORANGE = "#D06549";
const INK = "#0B2545";
const MUTED = "#5B6B7F";
const LINE = "#E3E8EF";
const CARD_BG = "#F7F9FC";
const ORANGE_TINT = "#FBEDE8";
export const COMPANY_NAME = "Peachmint Trips and Planners Pvt. Ltd.";
export const SUPPORT_EMAIL = "hello@plumtrips.com";
export const SERVICES_LINE = "Visas | Flights | Hotels | Transfers | Group Booking";
const NO_SPLIT = "break-inside:avoid;page-break-inside:avoid;";
export function esc(s) {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}
export function brandImg(a, heightPx, alt) {
    const w = Math.round(heightPx * a.aspect);
    return `<img src="${a.src}" width="${w}" height="${heightPx}" style="display:block;width:${w}px;height:${heightPx}px;" alt="${esc(alt)}"/>`;
}
/* ── icons: 24×24 line icons, inline ── */
const ICON_PATHS = {
    bed: '<path d="M3 18V7"/><path d="M3 14h18v4"/><path d="M21 14v-2a3 3 0 0 0-3-3h-7v5"/><circle cx="7" cy="11" r="1.6"/>',
    calendar: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/><path d="M8 14h2M14 14h2M8 17h2"/>',
    ticket: '<path d="M4 7h16v3a2 2 0 0 0 0 4v3H4v-3a2 2 0 0 0 0-4z"/><path d="M14 7v10" stroke-dasharray="2 2"/>',
    door: '<path d="M6 21V4h12v17"/><path d="M4 21h16"/><circle cx="14.5" cy="12.5" r="0.9"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/>',
    users: '<circle cx="9" cy="8" r="3.4"/><path d="M2.8 19.5a6.2 6.2 0 0 1 12.4 0"/><path d="M15.5 4.9a3.4 3.4 0 0 1 0 6.3M17.6 13.6a6.2 6.2 0 0 1 3.6 5.9"/>',
    check: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16.2 9.5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><circle cx="12" cy="7.6" r="0.6" fill="currentColor"/>',
    doc: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 15h6M9 18h4"/>',
    headset: '<path d="M4 14v-2a8 8 0 0 1 16 0v2"/><rect x="3" y="13" width="4" height="6" rx="1.5"/><rect x="17" y="13" width="4" height="6" rx="1.5"/><path d="M19 19a3 3 0 0 1-3 2.5h-2.5"/>',
    gift: '<rect x="3.5" y="9" width="17" height="4" rx="1"/><path d="M5 13v8h14v-8M12 9v12"/><path d="M12 9c-2 0-4.5-.6-4.5-2.6S10.5 4.5 12 9c1.5-4.5 4.5-4.6 4.5-2.6S14 9 12 9z"/>',
    calendarX: '<rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/><path d="M9.5 12.5l5 5M14.5 12.5l-5 5"/>',
    pin: '<path d="M12 21s-6.5-6.1-6.5-11a6.5 6.5 0 0 1 13 0c0 4.9-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/>',
    phone: '<path d="M5 4h3.5l1.6 4-2.2 1.4a11 11 0 0 0 6.7 6.7l1.4-2.2 4 1.6V19a1.5 1.5 0 0 1-1.6 1.5A16.5 16.5 0 0 1 3.5 5.6 1.5 1.5 0 0 1 5 4z"/>',
    tick: '<path d="M5 12.5l4.2 4.2L19 7"/>',
    // flight
    // Lucide "plane" (ISC), turned to point right.
    plane: '<path transform="rotate(45 12 12)" d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    suitcase: '<rect x="4" y="7" width="16" height="13" rx="2"/><path d="M9 7V5a1.5 1.5 0 0 1 1.5-1.5h3A1.5 1.5 0 0 1 15 5v2M9 11v5M15 11v5"/>',
    trolley: '<rect x="6.5" y="7" width="11" height="11" rx="2"/><path d="M10 7V3.5h4V7M9 18v2M15 18v2M10 11h4"/>',
    idcard: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="11" r="2"/><path d="M5.5 16a3 3 0 0 1 6 0M14 10h4M14 13.5h4"/>',
    laptop: '<rect x="5" y="5" width="14" height="10" rx="1.5"/><path d="M3 19h18l-2-4H5z"/>',
    tag: '<path d="M3.5 12.5 11.5 4.5h8v8l-8 8z"/><circle cx="15.5" cy="8.5" r="1.4"/>',
};
export function icon(name, size = 20, color = ORANGE, stroke = 1.8) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round" style="color:${color};display:block;flex-shrink:0;">${ICON_PATHS[name]}</svg>`;
}
/* ── shared pieces (the flight redesign reuses them) ──────────────────────

   Page model — ONE continuous flow, no forced page breaks:
     - @page A4 portrait, margin 0. The running header and the footer are
       position:fixed, which Chromium paints on EVERY printed page.
     - The content sits in a one-cell table whose <thead>/<tfoot> are empty
       spacers of the running header's / footer's height. Chromium repeats a
       table's thead/tfoot on every page, so no content ever runs under them.
     - Page 1's full header sits on top of the running header (z-index), so
       only the pages the content flows onto show "(continued)".
   ────────────────────────────────────────────────────────────────────────── */
const RUN_H = 40; // running header height (px)
const HEAD_SP = RUN_H + 14; // thead spacer: header + gap
const HEADER_H = 62; // page-1 header band
const FOOT_H = 76; // footer height (px)
const FOOT_SP = FOOT_H + 10; // tfoot spacer: footer + gap
/**
 * Every printed character comes from the fonts embedded here (voucherFonts.ts:
 * Manrope latin + latin-ext, which holds ₹), under a family name the renderers
 * never inject — so the Lambda's near-empty system fonts are never used.
 */
export function pageCss() {
    return `${VOUCHER_FONT_CSS}
  @page{size:A4;margin:0}
  *{box-sizing:border-box;margin:0;padding:0}
  html,body{background:#ffffff}
  body{font-family:'${VOUCHER_FONT_FAMILY}',sans-serif;color:${INK};font-size:12px;-webkit-print-color-adjust:exact;print-color-adjust:exact;}
  .run-head{position:fixed;top:0;left:0;right:0;height:${RUN_H}px;z-index:1;}
  .run-foot{position:fixed;bottom:0;left:0;right:0;height:${FOOT_H}px;z-index:1;background:#fff;}
  table.flow{width:100%;border-collapse:collapse;border-spacing:0;}
  table.flow > thead > tr > td, table.flow > tfoot > tr > td, table.flow > tbody > tr > td{padding:0;vertical-align:top;}
  .sp-head{height:${HEAD_SP}px;} .sp-foot{height:${FOOT_SP}px;}
  .first-head{position:relative;z-index:2;margin-top:-${HEAD_SP}px;}
  .body{padding:12px 30px 0 30px;}
  .body > * + *{margin-top:9px;}
  .card{background:#fff;border:1px solid ${LINE};border-radius:12px;${NO_SPLIT}}
  .label{font-size:11px;font-weight:800;letter-spacing:0.8px;text-transform:uppercase;color:${MUTED};line-height:1.3;}
  .value{font-size:13px;font-weight:800;color:${INK};line-height:1.3;}
  .row{display:flex;gap:10px;${NO_SPLIT}}
  .row > *{flex:1;min-width:0;}
  ul.plain{list-style:none;}
  ul.plain li{display:flex;gap:7px;align-items:flex-start;font-size:12px;line-height:1.4;color:${INK};padding:1px 0;}
  ul.plain li .dot{width:5px;height:5px;border-radius:50%;background:${ORANGE};margin-top:6px;flex-shrink:0;}
  `;
}
export function headerBand(left, right) {
    return `<div style="background:${NAVY};height:${HEADER_H}px;padding:0 30px;display:flex;align-items:center;justify-content:space-between;gap:16px;">
    <div style="display:flex;align-items:center;gap:16px;min-width:0;">${left}</div>
    <div style="display:flex;align-items:center;gap:10px;min-width:0;">${right}</div>
  </div>`;
}
export function headerTitle(text) {
    return `<div style="width:1px;height:24px;background:rgba(255,255,255,0.35);"></div><div style="color:#fff;font-size:12px;font-weight:800;letter-spacing:1px;text-transform:uppercase;white-space:nowrap;">${esc(text)}</div>`;
}
export function confirmedPill(status) {
    return `<div style="background:${ORANGE};color:#fff;border-radius:999px;padding:6px 14px 6px 10px;display:flex;align-items:center;gap:6px;font-size:11px;font-weight:800;letter-spacing:1px;text-transform:uppercase;">
      <span style="width:16px;height:16px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;">${icon("tick", 11, ORANGE, 3)}</span>${esc(status)}</div>`;
}
/**
 * The slim header on every page the content flows onto. Its label ("HOTEL
 * VOUCHER (continued)") is an IMAGE (brandAssets.ts, drawn in Manrope): the
 * header is position:fixed, so Chromium also paints it on page 1, hidden
 * under page 1's own header — as text it would sit in page 1's text layer.
 */
export function runningHeader(label, labelText) {
    return `<div class="run-head" data-block="running-header" style="background:${NAVY};padding:0 30px;display:flex;align-items:center;gap:12px;">
    ${brandImg(PLUMTRIPS_LOGO_WHITE, 20, "")}
    <div style="width:1px;height:16px;background:rgba(255,255,255,0.35);"></div>
    ${brandImg(label, 14, "")}<!-- ${esc(labelText)} -->
  </div>`;
}
/** Banner height and how much of its width the photo covers (mock-ups: ~55–60%). */
export const HERO_H = 168;
export const HERO_PHOTO_W = 60; // % of the banner
/**
 * The hero, as in the mock-ups: a full-width banner directly under the navy
 * header — no border, no rounded corners, no frame. The photo covers the
 * right of the banner and fades into the white on its left (so the greeting
 * sits on a clean light area) and at its bottom (into the page). The greeting
 * stays inside the left half: it never runs onto the visible photo. The photo
 * is a committed JPEG inlined as a data URI (brandAssets.ts).
 */
export function heroGreeting(p) {
    const img = p.fit.mode === "cover"
        ? `<img src="${p.photo.src}" alt="" style="position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover;object-position:${p.fit.position};"/>`
        : `<img src="${p.photo.src}" alt="" style="position:absolute;left:${p.fit.left}px;top:${p.fit.top}px;display:block;width:${p.fit.width}px;height:${Math.round(p.fit.width / p.photo.aspect)}px;max-width:none;-webkit-mask-image:linear-gradient(to right,transparent 0%,#000 ${p.fit.edgeFade}%);mask-image:linear-gradient(to right,transparent 0%,#000 ${p.fit.edgeFade}%);"/>`;
    const fadeEnd = p.fit.fadeEnd;
    return `<div style="position:relative;height:${p.height ?? HERO_H}px;margin:-12px -30px 0 -30px;overflow:hidden;background:#ffffff;${NO_SPLIT}" data-block="greeting">
      <div style="position:absolute;right:0;top:0;bottom:0;width:${HERO_PHOTO_W}%;overflow:hidden;">
        ${img}
        <div style="position:absolute;inset:0;background:linear-gradient(to right,#ffffff 0%,rgba(255,255,255,0.85) ${Math.round(fadeEnd * 0.45)}%,rgba(255,255,255,0) ${fadeEnd}%);"></div>
        <div style="position:absolute;left:0;right:0;bottom:0;height:40px;background:linear-gradient(to bottom,rgba(255,255,255,0) 0%,#ffffff 100%);"></div>
        ${p.caption ? `<div style="position:absolute;right:12px;bottom:6px;font-size:10px;line-height:1.3;color:rgba(11,37,69,0.55);" data-block="photo-caption">${esc(p.caption)}</div>` : ""}
      </div>
      <!-- The text stays in the banner's left half, over the white / near-white
           start of the photo's fade: it never runs onto the visible photo; a
           very long name wraps instead. -->
      <div style="position:relative;height:100%;width:50%;padding:0 0 0 30px;display:flex;flex-direction:column;justify-content:center;overflow-wrap:anywhere;">
        ${p.headline}
        ${p.sub}
      </div>
    </div>`;
}
export function offerStrip(offer) {
    if (!offer)
        return "";
    return `<div style="${NO_SPLIT}background:${ORANGE_TINT};border:1px solid #F2D3C8;border-radius:12px;padding:9px 14px;display:flex;align-items:center;gap:12px;" data-block="offer">
      ${(() => {
        const img = offerImageDataUri(offer.image);
        return img
            ? `<img src="${img}" alt="" style="width:56px;height:56px;border-radius:10px;object-fit:cover;display:block;flex-shrink:0;" data-block="offer-image"/>`
            : `<div style="width:32px;height:32px;border-radius:50%;background:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0;">${icon("gift", 18)}</div>`;
    })()}
      <div style="min-width:0;">
        ${offer.title ? `<div style="font-size:13px;font-weight:800;color:${INK};line-height:1.3;">${esc(offer.title)}</div>` : ""}
        ${offer.description ? `<div style="font-size:12px;color:${MUTED};line-height:1.4;margin-top:1px;">${esc(offer.description)}</div>` : ""}
      </div>
    </div>`;
}
/** The footer, fixed to the bottom of every page. */
export function footer(now) {
    return `<div class="run-foot" data-block="footer">
    <div style="height:${FOOT_H - 24}px;padding:0 30px;display:flex;align-items:center;justify-content:space-between;gap:16px;border-top:1px solid ${LINE};">
      <div style="display:flex;align-items:center;gap:7px;font-size:11px;color:${INK};white-space:nowrap;">${icon("headset", 15, INK)}<span><b>Need help?</b> ${esc(SUPPORT_EMAIL)}</span></div>
      <div style="display:flex;flex-direction:column;align-items:center;gap:2px;">
        ${brandImg(HELLOVIZA_X_PLUMTRIPS, 14, "helloviza.ai x Plumtrips")}
        <div style="font-size:11px;font-weight:700;letter-spacing:0.4px;color:${MUTED};white-space:nowrap;">${esc(SERVICES_LINE)}</div>
      </div>
      ${brandImg(PLUMTRIPS_LOGO, 22, "Plumtrips")}
    </div>
    <div style="position:relative;background:${NAVY};height:24px;display:flex;align-items:center;justify-content:flex-end;padding:0 30px;overflow:hidden;">
      <svg xmlns="http://www.w3.org/2000/svg" width="794" height="24" viewBox="0 0 794 24" preserveAspectRatio="none" style="position:absolute;left:0;top:0;width:100%;height:24px;"><path d="M0 8C160 -1 300 19 470 10S700 -2 794 5V0H0z" fill="#ffffff"/><path d="M0 8C160 -1 300 19 470 10S700 -2 794 5" stroke="${ORANGE}" stroke-width="2.5" fill="none"/></svg>
      <div style="position:relative;color:rgba(255,255,255,0.9);font-size:11px;letter-spacing:0.4px;padding-top:5px;">&copy; ${now.getFullYear()} ${esc(COMPANY_NAME)}</div>
    </div>
  </div>`;
}
export function demoWatermark(isDemo) {
    return isDemo
        ? `<div style="position:fixed;top:50%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font-size:42px;font-weight:bold;word-spacing:14px;color:rgba(208,101,73,0.15);z-index:9999;pointer-events:none;white-space:nowrap;" data-block="demo-watermark">SAMPLE — NOT A REAL RESERVATION</div>`
        : "";
}
export function demoDisclaimer(isDemo) {
    return isDemo
        ? `<div style="${NO_SPLIT}padding:8px 14px;background:#FFF4E5;border:1px solid ${ORANGE};color:#7A3A1E;font-size:11px;font-style:italic;border-radius:10px;text-align:center;">This document is a sample generated for demonstration purposes only. No booking has been made and no service has been confirmed with any airline, hotel, or supplier.</div>`
        : "";
}
/**
 * The whole document: page-1 header, one flowing body, the running header
 * and footer. Chromium decides how many A4 pages it takes.
 */
/**
 * Start loading every embedded face while the page parses. Chromium loads a
 * unicode-range face (the latin-ext one, which holds ₹) only once layout
 * reaches such a character — which can be after the renderer's font gate
 * (document.fonts.ready), so the PDF printed ₹ in a fallback font: Arial
 * locally, a box on the Lambda. Loads begun here are pending when the gate
 * runs, so it waits for them. No network: the faces are data: URIs.
 */
export function fontPreload() {
    const weights = VOUCHER_FONT_WEIGHTS.join(",");
    return `<script>(function(){var f=document.fonts;if(!f||!f.load)return;[${weights}].forEach(function(w){f.load(w+" 12px '${VOUCHER_FONT_FAMILY}'","A\u20B9");});})();</script>`;
}
export function flowDocument(p) {
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><title>${esc(p.title)}</title>
<style>${pageCss()}</style>${fontPreload()}</head>
<body>${demoWatermark(p.isDemo)}
${runningHeader(p.runningLabel, p.runningText)}
${footer(p.now)}
<table class="flow" role="presentation">
<thead><tr><td><div class="sp-head"></div></td></tr></thead>
<tfoot><tr><td><div class="sp-foot"></div></td></tr></tfoot>
<tbody><tr><td>
  <div class="first-head" data-block="header">${p.firstHeader}</div>
  <div class="body">${p.body}</div>
</td></tr></tbody>
</table>
</body></html>`;
}
export function chargesCard(displayPrice, subject) {
    if (!displayPrice)
        return "";
    if (isGstDisplayPrice(displayPrice)) {
        const lines = gstPriceLines(displayPrice, { subject });
        return `<div class="card" style="padding:10px 16px;" data-block="charges">
      <div class="label" style="margin-bottom:5px;">${esc(PRICE_BLOCK_TITLE)}</div>
      <table style="width:100%;border-collapse:collapse;font-size:12px;line-height:1.35;color:${INK};">${lines
            .map((l, i) => {
            const rule = l.strong && i > 0 ? `border-top:1px solid ${LINE};padding-top:3px;` : "padding-top:1px;";
            const weight = l.strong ? "800" : "600";
            return `<tr><td style="padding-right:12px;font-weight:${weight};${rule}">${esc(l.label)}</td><td style="text-align:right;white-space:nowrap;font-weight:${weight};font-variant-numeric:tabular-nums;${rule}">${esc(l.amount)}${l.suffix ? ` <span style="font-weight:600;color:${MUTED};font-size:11px;">${esc(l.suffix)}</span>` : ""}</td></tr>`;
        })
            .join("")}</table>
    </div>`;
    }
    return `<div class="card" style="padding:10px 16px;" data-block="charges">
      <div class="label" style="margin-bottom:4px;">Total Amount</div>
      <div class="value" style="font-size:14px;">${esc(formatDisplayPrice(displayPrice))}</div>
    </div>`;
}
async function qrDataUrl(text) {
    try {
        return await QRCode.toDataURL(text, { width: 220, margin: 1, color: { dark: NAVY, light: "#ffffff" }, errorCorrectionLevel: "M" });
    }
    catch {
        return "";
    }
}
/** Lead first, each person once ("Mrs. Elena Solomonova" = "Elena Solomonova"). */
export function travellingParty(lead, all) {
    const key = (s) => s.toLowerCase().replace(/^(mr|mrs|ms|miss|mstr|master|dr|prof)\.?\s+/, "").replace(/[^a-z0-9]+/g, "");
    const seen = new Set();
    const out = [];
    for (const raw of [lead, ...(all ?? [])]) {
        const name = (raw ?? "").trim();
        const k = key(name);
        if (!name || !k || seen.has(k))
            continue;
        seen.add(k);
        out.push(name);
    }
    return out;
}
/**
 * A cancellation line from the booking that only says what the policy box
 * already says: the same words, a bare "non-refundable" next to a
 * non-refundable policy, or "free cancellation until <date>" next to a policy
 * naming that date. Such lines are left out of "As stated on your booking";
 * the box is hidden when nothing else is left.
 */
export function repeatsCancellationPolicy(line, policy) {
    const key = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const k = key(line);
    if (!k)
        return true;
    const policyText = policy.join(" ");
    if (policy.some((p) => { const pk = key(p); return pk.length > 0 && (pk.includes(k) || k.includes(pk)); }))
        return true;
    if (/non[\s-]?refundable/i.test(policyText) &&
        /^\s*(?:this\s+(?:booking|reservation|rate|room)\s+is\s+)?(?:non[\s-]?refundable|no\s+cancell?ations?\s+(?:is\s+|are\s+)?(?:allowed|permitted)|cannot\s+be\s+cancell?ed)\s*\.?\s*$/i.test(line))
        return true;
    if (/free\s+cancell?ation/i.test(line) && /free\s+cancell?ation/i.test(policyText)) {
        const dates = line.match(/\b\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+\d{4}\b/g) ?? [];
        const norm = (d) => key(d).replace(/^0/, "");
        const pk = key(policyText);
        const rest = key(line.replace(/\b\d{1,2}\s+[A-Za-z]{3,9}\.?,?\s+\d{4}\b/g, "").replace(/free\s+cancell?ation|until|till|up\s*to|before|by|on|\./gi, ""));
        if (dates.length === 1 && pk.includes(norm(dates[0])) && rest === "")
            return true;
    }
    return false;
}
/* ── the voucher ── */
export async function generateHotelVoucherRedesignHTML(params, opts = {}) {
    if (params.reconciled !== true) {
        throw new Error("Cannot generate voucher: booking has not been reconciled with hotel. Please wait for confirmation to complete.");
    }
    const now = opts.now ?? new Date();
    const { hotelName, hotelAddress, hotelPhone, checkIn, checkOut, roomName, bookingId, confirmationNo, bookingRefNo, rateConditions, guestFirstName, leadGuestName, allGuestNames, inclusions, cancelPolicies, cancellationDeadline, displayVoucherStatus, hotelPolicies, stayFacts, specialRequests, displayPrice, isDemo = false, source = "extracted", } = params;
    const name = (hotelName || "").trim();
    const first = (guestFirstName || "").trim() || "Valued Guest";
    // A line naming the booking platform/supplier never prints (supplierLines.ts).
    const notes = splitHotelNotes(withoutSupplierLines(rateConditions ?? []));
    const terms = notes.terms.length > 0 ? notes.terms : [...HOTEL_FALLBACK_TERMS];
    const usingFallbackTerms = notes.terms.length === 0;
    /* 2 — greeting */
    // No negative letter-spacing here: with the italic run it makes PDFium
    // (Chrome/Edge copy) drop the space in "Your Stay".
    const greeting = heroGreeting({
        headline: `<h1 style="font-size:22px;font-weight:800;color:${INK};line-height:1.2;">Your Sanctuary Awaits, ${esc(first)}. <span style="color:${ORANGE};font-style:italic;white-space:nowrap;">Enjoy Your Stay.</span></h1>`,
        sub: name ? `<div style="font-size:12px;color:${MUTED};margin-top:5px;">Your reservation at ${esc(name)} is confirmed.</div>` : "",
        photo: PHOTO_HOTEL_ROOM,
        // Cover; the bed sits in the right half of the photo, clear of the fade.
        fit: { mode: "cover", position: "50% 66%", fadeEnd: 42 },
        caption: "Representative image",
    });
    /* 3 — hotel card */
    const conf = String(confirmationNo || "").trim();
    const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${name} ${hotelAddress || ""}`.trim())}`;
    const qr = name ? await qrDataUrl(mapsUrl) : "";
    const dateCell = (label, iso, time) => {
        const day = voucherDay(iso);
        if (!day)
            return "";
        const wd = voucherWeekday(iso);
        const sub = [wd, time].filter(Boolean).join(" · ");
        return `<div style="display:flex;gap:9px;align-items:flex-start;">${icon("calendar", 20)}
        <div><div class="label">${esc(label)}</div><div style="font-size:15px;font-weight:800;color:${INK};line-height:1.25;margin-top:1px;">${esc(day)}</div>${sub ? `<div style="font-size:12px;color:${MUTED};">${esc(sub)}</div>` : ""}</div></div>`;
    };
    const ciCell = dateCell("Check-in", checkIn, (hotelPolicies?.checkInTime || "").trim());
    const coCell = dateCell("Check-out", checkOut, (hotelPolicies?.checkOutTime || "").trim());
    const datesRow = ciCell || coCell
        ? `<div style="display:flex;border-top:1px solid ${LINE};margin-top:10px;padding-top:9px;">
        ${ciCell ? `<div style="flex:1;">${ciCell}</div>` : ""}
        ${ciCell && coCell ? `<div style="width:1px;background:${LINE};margin:0 14px;"></div>` : ""}
        ${coCell ? `<div style="flex:1;">${coCell}</div>` : ""}
      </div>`
        : "";
    const addressHtml = (hotelAddress || "").trim()
        ? `<div style="display:flex;gap:5px;align-items:flex-start;margin-top:4px;font-size:12px;color:${MUTED};line-height:1.35;">${icon("pin", 13, MUTED)}<span>${esc((hotelAddress || "").trim())}</span></div>`
        : "";
    const phoneHtml = (hotelPhone || "").trim()
        ? `<div style="display:flex;gap:5px;align-items:center;margin-top:2px;font-size:12px;color:${MUTED};">${icon("phone", 12, MUTED)}<span>${esc((hotelPhone || "").trim())}</span></div>`
        : "";
    const confHtml = conf
        ? `<div style="flex-shrink:0;max-width:200px;">
        <div class="label">Hotel confirmation no.<br/>show at check-in</div>
        <div style="margin-top:4px;background:${ORANGE_TINT};border-radius:8px;padding:4px 12px;font-size:17px;font-weight:800;color:${ORANGE};letter-spacing:1px;word-break:break-all;">${esc(conf)}</div>
      </div>`
        : "";
    const hotelCard = name || datesRow || conf
        ? `<div class="card" style="display:flex;overflow:hidden;" data-block="hotel">
        <div style="flex:1;padding:12px 16px;min-width:0;">
          <div style="display:flex;gap:14px;justify-content:space-between;align-items:flex-start;">
            <div style="display:flex;gap:9px;align-items:flex-start;min-width:0;">${icon("bed", 24)}
              <div style="min-width:0;"><div style="font-size:17px;font-weight:800;color:${INK};line-height:1.2;">${esc(name)}</div>${addressHtml}${phoneHtml}</div>
            </div>
            ${confHtml}
          </div>
          ${datesRow}
        </div>
        ${qr ? `<div style="width:112px;flex-shrink:0;border-left:1px solid ${LINE};background:${CARD_BG};display:flex;flex-direction:column;align-items:center;justify-content:center;padding:8px;">
          <img src="${qr}" width="84" height="84" style="width:84px;height:84px;display:block;" alt="Directions QR"/>
          <div style="font-size:11px;font-weight:800;letter-spacing:0.4px;color:${INK};text-align:center;margin-top:5px;line-height:1.3;">SCAN FOR<br/>DIRECTIONS</div>
        </div>` : ""}
      </div>`
        : "";
    /* 4 — booking ID / room type / primary guest / supplier voucher no. */
    const id = String(bookingId || "").trim();
    const refNo = String(bookingRefNo || "").trim();
    const party = travellingParty(leadGuestName, allGuestNames);
    const facts = [];
    if (id)
        facts.push({ icon: "ticket", label: "Booking ID", value: id });
    if ((roomName || "").trim())
        facts.push({ icon: "door", label: "Room type", value: (roomName || "").trim() });
    if (party[0])
        facts.push({ icon: "user", label: "Primary guest", value: party[0] });
    if (refNo && refNo !== id && refNo !== conf)
        facts.push({ icon: "ticket", label: "Supplier voucher no.", value: refNo });
    const factsCard = facts.length
        ? `<div class="card" style="display:flex;padding:9px 4px;" data-block="facts">${facts
            .map((f, i) => `<div style="flex:1;min-width:0;display:flex;gap:8px;align-items:flex-start;padding:0 12px;${i ? `border-left:1px solid ${LINE};` : ""}">${icon(f.icon, 18)}<div style="min-width:0;"><div class="label">${esc(f.label)}</div><div class="value" style="margin-top:2px;word-break:break-word;">${esc(f.value)}</div></div></div>`)
            .join("")}</div>`
        : "";
    /* 5 — stay */
    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const stay = [];
    if (stayFacts?.adults)
        stay.push(plural(stayFacts.adults, "adult", "adults"));
    else if (stayFacts?.guests)
        stay.push(plural(stayFacts.guests, "guest", "guests"));
    if (stayFacts?.children)
        stay.push(plural(stayFacts.children, "child", "children"));
    if (stayFacts?.rooms)
        stay.push(plural(stayFacts.rooms, "room", "rooms"));
    if (stayFacts?.nights)
        stay.push(plural(stayFacts.nights, "night", "nights"));
    const sep = (on) => (on ? `margin-top:6px;padding-top:6px;border-top:1px solid ${LINE};` : "");
    const guestsLine = party.length > 1
        ? `<div style="${sep(stay.length > 0)}"><div class="label">Guests (${party.length})</div><div style="font-size:12px;font-weight:700;color:${INK};line-height:1.45;margin-top:1px;">${party.map(esc).join(" &nbsp;&bull;&nbsp; ")}</div></div>`
        : "";
    const requests = mentionsSupplier(specialRequests) ? "" : (specialRequests || "").trim();
    const requestsLine = requests
        ? `<div style="${sep(stay.length > 0 || !!guestsLine)}"><div class="label">Special requests</div><div style="font-size:12px;color:${INK};line-height:1.4;margin-top:1px;">${esc(requests)}</div></div>`
        : "";
    const stayCard = stay.length || guestsLine || requestsLine
        ? `<div class="card" style="padding:9px 16px;background:${CARD_BG};" data-block="stay">
        ${stay.length ? `<div style="display:flex;gap:10px;align-items:baseline;"><div class="label">Stay</div><div class="value">${stay.map(esc).join(" &bull; ")}</div></div>` : ""}
        ${guestsLine}${requestsLine}
      </div>`
        : "";
    /* 7 — what's included | check-in information */
    const listBox = (ic, title, items, block) => `<div class="card" style="padding:10px 14px;display:flex;gap:10px;align-items:flex-start;background:${CARD_BG};" data-block="${block}">
      <div style="width:30px;height:30px;border-radius:50%;background:#fff;border:1px solid ${LINE};display:flex;align-items:center;justify-content:center;flex-shrink:0;">${icon(ic, 17)}</div>
      <div style="min-width:0;"><div class="label" style="color:${INK};margin-bottom:3px;">${esc(title)}</div>
      <ul class="plain">${items.map((t) => `<li><span class="dot"></span><span>${esc(t)}</span></li>`).join("")}</ul></div>
    </div>`;
    const included = withoutSupplierLines((inclusions ?? []).map((s) => String(s ?? "").trim())).filter(Boolean);
    const times = [
        (hotelPolicies?.checkInTime || "").trim() ? `Check-in time: ${(hotelPolicies?.checkInTime || "").trim()}` : "",
        (hotelPolicies?.checkOutTime || "").trim() ? `Check-out time: ${(hotelPolicies?.checkOutTime || "").trim()}` : "",
    ].filter(Boolean);
    const checkInInfo = [...times, ...notes.checkIn];
    const infoBoxes = [
        included.length ? listBox("check", "What's included", included, "included") : "",
        checkInInfo.length ? listBox("info", "Check-in information", checkInInfo, "check-in-info") : "",
    ].filter(Boolean);
    const infoRow = infoBoxes.length ? `<div class="row">${infoBoxes.join("")}</div>` : "";
    /* 8 — cancellation policy | as stated on your booking */
    const cancelLines = (cancellationPolicyLines({ cancelPolicies, checkOut, cancellationDeadline, source, refundable: params.refundable }) ?? []).filter((l) => !mentionsSupplier(l.text));
    const policyTexts = cancelLines.map((l) => l.text);
    const stated = notes.cancellation.filter((l) => !repeatsCancellationPolicy(l, policyTexts));
    const cancelBox = cancelLines.length
        ? `<div class="card" style="padding:10px 14px;background:${ORANGE_TINT};border-color:#F2D3C8;display:flex;gap:10px;align-items:flex-start;" data-block="cancellation">
        ${icon("calendarX", 22)}
        <div><div class="label" style="color:${INK};margin-bottom:3px;">Cancellation policy</div>${cancelLines
            .map((l) => `<div style="font-size:12px;font-weight:700;color:${INK};line-height:1.4;">${esc(l.text)}</div>`)
            .join("")}</div>
      </div>`
        : "";
    const statedBox = stated.length
        ? `<div class="card" style="padding:10px 14px;background:#EEF4FA;border-color:#D5E3F1;display:flex;gap:10px;align-items:flex-start;" data-block="cancellation-stated">
        ${icon("info", 20, NAVY)}
        <div><div class="label" style="color:${INK};margin-bottom:3px;">As stated on your booking</div>
        <ul class="plain">${stated.map((t) => `<li><span class="dot" style="background:${NAVY};"></span><span>${esc(t)}</span></li>`).join("")}</ul></div>
      </div>`
        : "";
    const cancelRow = cancelBox || statedBox ? `<div class="row" style="align-items:stretch;">${cancelBox}${statedBox}</div>` : "";
    /* 9 — terms: the one block whose rows may flow onto the next page */
    const termsList = `<div data-block="terms" data-fallback="${usingFallbackTerms ? "yes" : "no"}">
      <div class="label" style="color:${INK};margin-bottom:3px;break-after:avoid;page-break-after:avoid;">Booking Terms &amp; Conditions</div>
      <ol style="list-style:none;">${terms
        .map((t, i) => `<li style="display:flex;gap:9px;align-items:flex-start;padding:3px 0;border-bottom:1px solid ${LINE};${NO_SPLIT}">
          <span style="width:17px;height:17px;border-radius:50%;background:${ORANGE_TINT};color:${ORANGE};font-size:11px;font-weight:800;display:flex;align-items:center;justify-content:center;flex-shrink:0;">${i + 1}</span>
          <span style="font-size:11px;line-height:1.4;color:${INK};padding-top:1px;">${esc(t)}</span></li>`)
        .join("")}</ol>
    </div>`;
    /* 11 — thank you */
    const thanks = `<div style="${NO_SPLIT}background:${ORANGE_TINT};border-radius:10px;padding:8px 14px;display:flex;align-items:center;justify-content:center;gap:9px;" data-block="thanks">
      ${icon("bed", 18)}<div style="font-size:12px;font-weight:700;font-style:italic;color:${INK};">Thank you for booking with PlumTrips. We wish you a pleasant stay.</div>
    </div>`;
    const status = (displayVoucherStatus || "CONFIRMED").trim() || "CONFIRMED";
    const firstHeader = headerBand(`${brandImg(PLUMTRIPS_LOGO_WHITE, 30, "Plumtrips")}${headerTitle("Hotel voucher")}`, confirmedPill(status));
    const body = [
        greeting,
        hotelCard,
        factsCard,
        stayCard,
        chargesCard(displayPrice, "hotel"),
        infoRow,
        cancelRow,
        termsList,
        offerStrip(opts.offer),
        thanks,
        demoDisclaimer(isDemo),
    ].filter(Boolean).join("\n");
    return flowDocument({
        title: `Hotel Voucher${name ? ` | ${name}` : ""}`,
        firstHeader,
        runningLabel: LABEL_HOTEL_CONTINUED,
        runningText: "HOTEL VOUCHER (continued)",
        body,
        now,
        isDemo,
    });
}
