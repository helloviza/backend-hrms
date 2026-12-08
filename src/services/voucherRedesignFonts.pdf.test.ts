// ₹ on the redesigned vouchers comes from fonts INSIDE the HTML, never a
// system font. Prod renders on a Lambda whose Chromium has almost no fonts:
// there "₹" printed as a box, because the renderers only inject Manrope's
// latin files (no U+20B9). The v3 templates now embed their own family.
//
// The PDF test mimics the Lambda as far as a dev machine can: plain headless
// Chromium, NO renderer-injected fonts, every non-data: request aborted. A
// system font can't be removed from Windows/macOS, so instead we prove none
// was used: every font embedded in the PDF must be one of our Manrope faces
// (a fallback would show up as another font — Segoe UI, Nirmala, Noto …),
// and a Manrope face must map U+20B9 (so the text layer reads "₹"). Needs the
// backend's dev Chrome (puppeteer); skipped where it isn't installed.
import { describe, it, expect, afterAll } from "vitest";
import { existsSync } from "node:fs";
import zlib from "node:zlib";
import { PDFDocument, PDFDict, PDFName, PDFRawStream, PDFRef } from "pdf-lib";
import { generateHotelVoucherRedesignHTML } from "@plumtrips/shared/voucher-templates/hotelVoucherRedesign";
import { generateTicketRedesignHTML } from "@plumtrips/shared/voucher-templates/ticketRedesign";
import { VOUCHER_FONT_CSS, VOUCHER_FONT_FACES, VOUCHER_FONT_FAMILY, VOUCHER_FONT_WEIGHTS } from "@plumtrips/shared/voucher-templates/voucherFonts";
import { voucherPriceFromStored } from "@plumtrips/shared/voucher-templates/displayPrice";
import { adaptFlight, adaptHotel } from "./voucherAdapter.js";

const RUPEE = "₹";
const markup = voucherPriceFromStored({ kind: "GST", currency: "INR", actualPrice: 8000, quotedPrice: 10000, gstMode: "MARKUP", gstRate: 18, showGstAmount: true });
const full = voucherPriceFromStored({ kind: "GST", currency: "INR", actualPrice: 8000, quotedPrice: 10000, gstMode: "FULL", gstRate: 18, showGstAmount: true });
const OFFER = { title: `Save ${RUPEE}500 on your next stay`, description: `On spends above ${RUPEE}5,000.` };

async function hotelHtml(price: any): Promise<string> {
  const v: any = {
    type: "hotel",
    booking_info: { booking_id: "HB-1", voucher_no: null, supplier_conf_no: "52395", pnr: null },
    hotel_details: { name: "Saneer Boutique Hotel", address: "14 MG Road, Bengaluru" },
    stay_details: { check_in_date: "11 Dec 2026", check_out_date: "13 Dec 2026" },
    guest_details: { primary_guest: "Mr Sameer Sortur", all_guest_names: ["Mr Sameer Sortur"] },
    room_details: { room_type: "Deluxe Room", inclusions: [`Breakfast worth ${RUPEE}500`] },
    policies: { is_non_refundable: true, important_notes: [`A security deposit of ${RUPEE}2,000 is collected at check-in.`] },
  };
  const params = adaptHotel({ ...v, displayPrice: price } as any, { createdAt: new Date("2026-12-02T08:00:00Z"), warnings: [] });
  return generateHotelVoucherRedesignHTML(params, { offer: OFFER, now: new Date("2026-12-08T10:00:00Z") });
}
async function flightHtml(price: any): Promise<string> {
  const v: any = {
    type: "flight",
    booking_info: { booking_id: "1365647510279663", pnr: "JDS7IP" },
    flight_details: { segments: [{ airline: "IndiGo", flight_no: "6E 2135", class: "Economy", origin: { code: "DEL", date: "11 Dec 2026", time: "07:00" }, destination: { code: "BOM", date: "11 Dec 2026", time: "09:15" }, ancillaries: { checkin_bag: "15 kg", cabin_bag: "7 kg" } }] },
    passengers: [{ name: "Mr Pushkar Soni", type: "adult", ticket_no: "098-2134567810" }],
    policies: { important_notes: [] },
  };
  const { booking, returnBooking } = adaptFlight(v, { createdAt: new Date("2026-12-02T08:00:00Z"), warnings: [] });
  return generateTicketRedesignHTML(booking, returnBooking, { displayPrice: price, offer: OFFER, now: new Date("2026-12-08T10:00:00Z") });
}

describe("embedded fonts (both v3 templates)", () => {
  it("own family, never Manrope by name; 4 weights × latin + latin-ext; the latin-ext faces cover U+20B9", async () => {
    expect(VOUCHER_FONT_FAMILY).not.toMatch(/manrope/i);
    expect(VOUCHER_FONT_FACES).toHaveLength(8);
    for (const w of VOUCHER_FONT_WEIGHTS) {
      const ext = VOUCHER_FONT_FACES.find((f) => f.weight === w && f.subset === "latin-ext")!;
      expect(ext.unicodeRange).toMatch(/U\+20AD-20C0/); // 20B9 in range
      expect(VOUCHER_FONT_FACES.find((f) => f.weight === w && f.subset === "latin")!.unicodeRange).toMatch(/^U\+0000-00FF/);
    }
    for (const h of [await hotelHtml(full), await flightHtml(full)]) {
      expect(h).toContain(VOUCHER_FONT_CSS);
      expect(h).toContain(`body{font-family:'${VOUCHER_FONT_FAMILY}',sans-serif;`);
      expect(h).not.toMatch(/font-family:\s*'?Manrope/);
      // Every weight's ₹ face starts loading in <head>, so the renderer's font gate waits for it.
      expect(h).toContain(`[400,600,700,800].forEach(function(w){f.load(w+" 12px '${VOUCHER_FONT_FAMILY}'","A₹");});`);
      expect(h).toContain(RUPEE);
    }
  });
});

/* ── PDF: render with only the embedded fonts available, inspect the fonts ── */

let puppeteer: any = null;
try {
  puppeteer = (await import("puppeteer")).default;
  if (!existsSync(puppeteer.executablePath())) puppeteer = null;
} catch {
  puppeteer = null;
}
let browser: any = null;
afterAll(async () => {
  await browser?.close();
});

async function pdfOf(html: string): Promise<Buffer> {
  browser ??= await puppeteer.launch({ headless: true, args: ["--font-render-hinting=none", "--disable-lcd-text"] });
  const page = await browser.newPage();
  try {
    await page.setRequestInterception(true);
    page.on("request", (r: any) => (r.url().startsWith("data:") ? r.continue() : r.abort()));
    await page.setContent(html, { waitUntil: "load" });
    await page.evaluate(() => (globalThis as any).document.fonts.ready);
    return Buffer.from(await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true }));
  } finally {
    await page.close();
  }
}

/** Every font in the PDF: its BaseFont and whether its ToUnicode maps a glyph to U+20B9. */
async function fontsOf(pdf: Buffer): Promise<{ base: string; rupee: boolean }[]> {
  const doc = await PDFDocument.load(pdf);
  const out: { base: string; rupee: boolean }[] = [];
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || obj.get(PDFName.of("Type"))?.toString() !== "/Font") continue;
    const sub = obj.get(PDFName.of("Subtype"))?.toString();
    if (sub === "/CIDFontType0" || sub === "/CIDFontType2") continue; // descendants: the Type0 parent carries the name + ToUnicode
    const base = obj.get(PDFName.of("BaseFont"))?.toString() ?? "";
    const tu = obj.get(PDFName.of("ToUnicode"));
    let rupee = false;
    if (tu instanceof PDFRef) {
      const s = doc.context.lookup(tu) as PDFRawStream;
      const cmap = zlib.inflateSync(Buffer.from(s.contents)).toString("latin1");
      rupee = /<20B9>/i.test(cmap);
    }
    out.push({ base, rupee });
  }
  return out;
}

describe.runIf(!!puppeteer)("PDF with only the embedded fonts: ₹ is drawn by an embedded Manrope face", () => {
  for (const [name, make] of [
    ["hotel, mark-up shown (Room Charges / Inclusive of GST, notes, inclusions, offer)", () => hotelHtml(markup)],
    ["hotel, full GST (Room Charges / GST / Total)", () => hotelHtml(full)],
    ["flight, mark-up shown (Total Fare / Inclusive of GST, offer)", () => flightHtml(markup)],
    ["flight, full GST (Total Fare / GST / Total)", () => flightHtml(full)],
  ] as const) {
    it(name, async () => {
      const fonts = await fontsOf(await pdfOf(await make()));
      expect(fonts.length).toBeGreaterThan(0);
      // No fallback font at all: only our embedded faces. The fontsource files
      // carry the internal name "ManropeExtraLight-<weight>" (cut from the
      // variable font), so a system-installed Manrope would show another name.
      for (const f of fonts) expect(f.base, f.base).toMatch(/^\/[A-Z]{6}\+ManropeExtraLight-(Regular|SemiBold|Bold|ExtraBold)$/);
      // ₹ is mapped (ToUnicode → the text layer reads "₹") in every weight it
      // prints in: amounts 600/800; notes, inclusions, offer text 400; offer title 800.
      const withRupee = new Set(fonts.filter((f) => f.rupee).map((f) => f.base.replace(/^\/[A-Z]{6}\+/, "")));
      expect([...withRupee].sort()).toEqual(["ManropeExtraLight-ExtraBold", "ManropeExtraLight-Regular", "ManropeExtraLight-SemiBold"]);
    }, 60_000);
  }
});
