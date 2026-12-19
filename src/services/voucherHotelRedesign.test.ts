// The redesigned hotel voucher (docs/design/voucher-hotel-mockup.webp), as
// /admin/vouchers renders it: adaptHotel → generateHotelVoucherRedesignHTML.
// Route wiring + offers from the database: routes/vouchers.displayPrice.test.ts.
// The SBT pages keep generateHotelVoucherHTML byte for byte: the frontend
// snapshot test (tests/voucher-templates-snapshot.test.ts) is unchanged.
//
// Page model: ONE continuous flow on A4 portrait, no forced page breaks;
// Chromium decides the page count. The running header ("continued") and the
// footer are position:fixed (painted on every page) with matching thead/tfoot
// spacers so content never runs under them.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { generateHotelVoucherRedesignHTML, repeatsCancellationPolicy } from "@plumtrips/shared/voucher-templates/hotelVoucherRedesign";
import { LABEL_HOTEL_CONTINUED, PHOTO_HOTEL_ROOM, PLUMTRIPS_LOGO_WHITE } from "@plumtrips/shared/voucher-templates/brandAssets";
import { HOTEL_FALLBACK_TERMS, splitHotelNotes } from "@plumtrips/shared/voucher-templates/hotelNotes";
import { pickVoucherOffer } from "@plumtrips/shared/voucher-templates/voucherOffer";
import { voucherPriceFromStored } from "@plumtrips/shared/voucher-templates/displayPrice";
import { computeVoucherGst } from "@plumtrips/shared/voucher-templates/voucherGst";
import { adaptHotel } from "./voucherAdapter.js";

const TERMS = [
  "You must present a photo ID at the time of check-in. Hotel may ask for a deposit for extra services.",
  "All extra charges should be collected directly from clients prior to departure such as parking, phone calls, room service, city tax, etc.",
  "In case of wrong residency or nationality selected at the time of booking, supplement charges may be payable to the hotel on check-in / check-out.",
  "Any special request for bed type, early check-in, late check-out, smoking rooms, etc., is not guaranteed.",
  "Early check-out will attract full cancellation charges unless otherwise specified.",
  "Pets are not allowed at the property.",
  "Pets are not allowed at the property.", // repeated in the source: printed once
];

function hotel(over: Record<string, any> = {}) {
  return {
    type: "hotel",
    booking_info: { booking_id: "HB-883104", booking_date: "2 Dec 2026", voucher_no: "SV-55120", supplier_conf_no: "52395", pnr: null },
    hotel_details: { name: "Saneer Boutique Hotel", address: "14 MG Road, Bengaluru 560001", city: "Bengaluru", country: "India", contact: "+91 80 4110 2200" },
    stay_details: { check_in_date: "11 Dec 2026", check_in_time: "2:00 PM", check_out_date: "13 Dec 2026", check_out_time: "12:00 PM", total_nights: "2 nights" },
    guest_details: { primary_guest: "Mr Sameer Sortur", total_pax: "1", adults: 1, children: 0, all_guest_names: ["Mr Sameer Sortur"] },
    room_details: { room_type: "Deluxe Room", no_of_rooms: "1", inclusions: ["Breakfast for 1 guest"], special_requests: null },
    policies: { cancellation_deadline: null, is_non_refundable: true, important_notes: TERMS },
    ...over,
  };
}
const SPARSE = hotel({
  booking_info: { booking_id: null, booking_date: null, voucher_no: null, supplier_conf_no: null, pnr: null },
  hotel_details: { name: "Hotel Sunrise Inn", address: null, city: null, country: null, contact: null },
  stay_details: { check_in_date: "4 Jan 2027", check_in_time: null, check_out_date: "5 Jan 2027", check_out_time: null, total_nights: null },
  guest_details: { primary_guest: null, total_pax: null, adults: 0, children: 0, all_guest_names: [] },
  room_details: { room_type: null, no_of_rooms: null, inclusions: [], special_requests: null },
  policies: { cancellation_deadline: null, is_non_refundable: null, important_notes: [] },
});

const gst = (gstMode: "FULL" | "MARKUP", showGstAmount = false, actualPrice = 8123.45) =>
  voucherPriceFromStored({ kind: "GST", currency: "INR", actualPrice, quotedPrice: 10000, gstMode, gstRate: 18, showGstAmount });
const SECRETS = ["8,123.45", "8123.45", "8123", "1,590.30", "1590.3", "1,876.55", "1876.55", "1,694.92", "1694.92"];
const NOW = new Date("2026-12-08T10:00:00Z");
// The voucher shows only cancellation tiers not yet over (a past free window is
// never "free"): the clock is this voucher's own "today", before its deadlines.
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

async function render(v: any, opts: { price?: any; demo?: boolean; offer?: any } = {}): Promise<string> {
  const params = adaptHotel({ ...v, displayPrice: opts.price ?? null, isDemo: !!opts.demo } as any, { createdAt: new Date("2026-12-02T08:00:00Z"), warnings: [] });
  return generateHotelVoucherRedesignHTML(params, { offer: opts.offer ?? null, now: NOW });
}
/** The block's HTML: from its data-block marker to the next one. */
const block = (h: string, name: string) => {
  const a = h.indexOf(`data-block="${name}"`);
  if (a < 0) return "";
  const b = h.indexOf("data-block=", a + 12);
  return h.slice(a, b < 0 ? h.length : b);
};
const count = (h: string, s: string) => h.split(s).length - 1;
/** The flowing body: everything after page 1's header. */
const body = (h: string) => h.slice(h.indexOf('<div class="body">'));

describe("page model: one continuous flow, the engine decides the page count", () => {
  it("A4 portrait, no forced page break, no second full header", async () => {
    const h = await render(hotel(), { price: gst("FULL"), offer: { title: "T", description: "D" }, demo: true });
    expect(h).toContain("@page{size:A4;margin:0}");
    expect(h).not.toMatch(/break-before\s*:\s*(?:page|always)|page-break-before\s*:\s*always|break-after\s*:\s*(?:page|always)|page-break-after\s*:\s*always/);
    expect(h).not.toContain('data-page="');
    expect(count(h, 'data-block="header"')).toBe(1);
    expect(count(h, "CONFIRMED")).toBe(1);
  });

  it("running header + footer on every page; thead/tfoot spacers keep content clear of them", async () => {
    const h = await render(hotel());
    // The label is an IMAGE: the fixed header is also painted (hidden) on page 1,
    // and as text "continued" would land in page 1's text layer.
    expect(block(h, "running-header")).toContain(`src="${LABEL_HOTEL_CONTINUED.src}"`);
    expect(h.replace(/<!--[\s\S]*?-->/g, "")).not.toMatch(/continued/i);
    expect(h).toMatch(/\.run-head\{position:fixed;top:0;/);
    expect(h).toMatch(/\.run-foot\{position:fixed;bottom:0;/);
    expect(h).toMatch(/<thead><tr><td><div class="sp-head"><\/div><\/td><\/tr><\/thead>/);
    expect(h).toMatch(/<tfoot><tr><td><div class="sp-foot"><\/div><\/td><\/tr><\/tfoot>/);
    // Page 1's own header covers the running header (higher z-index).
    expect(h).toMatch(/\.first-head\{position:relative;z-index:2;/);
    expect(count(h, 'data-block="footer"')).toBe(1);
  });

  it("cards never split; the terms list may flow, row by row", async () => {
    const h = await render(hotel(), { price: gst("FULL") });
    expect(h).toMatch(/\.card\{[^}]*break-inside:avoid;page-break-inside:avoid;/);
    expect(h).toMatch(/\.row\{[^}]*break-inside:avoid/);
    const terms = block(h, "terms");
    expect(terms.slice(0, 80)).not.toContain("break-inside:avoid");
    expect(count(terms, "<li ")).toBeGreaterThan(0);
    expect(count(terms, "<li ")).toBe((terms.match(/<li style="[^"]*break-inside:avoid;page-break-inside:avoid;/g) ?? []).length);
  });

  it("content order, top to bottom", async () => {
    const h = await render(hotel(), { price: gst("FULL"), offer: { title: "Offer T", description: "D" } });
    const order = ["header", "greeting", "hotel", "facts", "stay", "charges", "included", "check-in-info", "cancellation", "cancellation-stated", "terms", "offer", "thanks"];
    const at = order.map((b) => h.indexOf(`data-block="${b}"`));
    for (const [i, a] of at.entries()) expect(a, order[i]).toBeGreaterThan(0);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
  });

  it("type sizes: body text ≥ 12px (9pt); nothing under 11px (8pt)", async () => {
    const h = await render(hotel(), { price: gst("FULL"), offer: { title: "T", description: "D" } });
    // The photo's "Representative image" caption is the one tiny text (10px).
    const caption = h.match(/<div style="[^"]*" data-block="photo-caption">/)?.[0] ?? "";
    expect(caption).toContain("font-size:10px");
    const sizes = [...h.replace(caption, "").matchAll(/font-size:([\d.]+)px/g)].map((m) => Number(m[1]));
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(11);
    expect(h).toMatch(/body\{[^}]*font-size:12px/);
    expect(h).toMatch(/ul\.plain li\{[^}]*font-size:12px/);
    expect(block(h, "terms")).toContain("font-size:11px;line-height:1.4");
  });
});

describe("hero photo + copyable text (PDFium splits words with letter-spacing over ~1px)", () => {
  it("hotel photo inlined as a JPEG ≤150 KB, faded on its left edge, with the Representative image caption", async () => {
    const h = await render(hotel());
    const g = block(h, "greeting");
    expect(g).toContain(`<img src="${PHOTO_HOTEL_ROOM.src}" alt=""`);
    expect(PHOTO_HOTEL_ROOM.src.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect(Buffer.from(PHOTO_HOTEL_ROOM.src.split(",")[1], "base64").length).toBeLessThanOrEqual(150 * 1024);
    expect(g).toContain("linear-gradient(to right,#ffffff 0%");
    expect(g).toContain("object-fit:cover;object-position:50% 66%;"); // the bed, right of the fade
    // Small and subtle: 10px, muted navy, no badge behind it.
    expect(h).toContain('<div style="position:absolute;right:12px;bottom:6px;font-size:10px;line-height:1.3;color:rgba(11,37,69,0.55);" data-block="photo-caption">Representative image</div>');
  });

  it("hero as in the mock-ups: full-width banner under the header, no frame; photo on the right 60 %, left + bottom fades; text in the left half", async () => {
    const h = await render(hotel());
    const g = block(h, "greeting");
    expect(g).toMatch(/^data-block="greeting">/);
    expect(h).toMatch(/<div style="position:relative;height:168px;margin:-12px -30px 0 -30px;overflow:hidden;background:#ffffff;[^"]*" data-block="greeting">/);
    expect(g).toContain("position:absolute;right:0;top:0;bottom:0;width:60%;overflow:hidden;");
    expect(g).not.toMatch(/border-radius|border:1px/);
    expect(g).toContain("background:linear-gradient(to right,#ffffff 0%");
    expect(g).toContain("height:40px;background:linear-gradient(to bottom,rgba(255,255,255,0) 0%,#ffffff 100%)");
    expect(h).toContain('<div style="position:relative;height:100%;width:50%;padding:0 0 0 30px;display:flex;flex-direction:column;justify-content:center;overflow-wrap:anywhere;">');
  });

  it("letter-spacing only in CSS, 0.4–1px (never negative, never wider); no per-letter spans", async () => {
    const h = await render(hotel(), { price: gst("FULL"), offer: { title: "T", description: "D" }, demo: true });
    const spacings = [...h.matchAll(/letter-spacing:(-?[\d.]+)px/g)].map((m) => Number(m[1]));
    expect(spacings.length).toBeGreaterThan(0);
    for (const v of spacings) {
      expect(v).toBeGreaterThanOrEqual(0.4);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(h).toContain(">Hotel voucher</div>");
    expect(h).toContain("Sameer. <span");
    expect(h).toContain(">Enjoy Your Stay.</span>");
    expect(h).not.toMatch(/<span[^>]*>[A-Za-z]<\/span>/);
  });
});

describe("rich voucher", () => {
  it("prints every fact", async () => {
    const h = await render(hotel(), { price: gst("FULL") });
    for (const x of [
      "Hotel voucher", "CONFIRMED", "Your Sanctuary Awaits, Sameer.", "Enjoy Your Stay.",
      "Your reservation at Saneer Boutique Hotel is confirmed.", "Saneer Boutique Hotel", "52395",
      "11 Dec 2026", "Friday", "13 Dec 2026", "Sunday", "HB-883104", "Deluxe Room", "Mr Sameer Sortur", "SV-55120",
      "1 adult", "1 room", "2 nights", "Breakfast for 1 guest", "SCAN FOR<br/>DIRECTIONS", "Summary of Charges",
      "Cancellation policy", "Non-refundable", "Booking Terms &amp; Conditions", "Thank you for booking with PlumTrips",
    ]) expect(h, x).toContain(x);
    expect(block(h, "hotel")).toMatch(/<img src="data:image\/png;base64,[^"]+" width="84" height="84"[^>]*alt="Directions QR"/);
  });

  it("splits the notes: check-in → Check-in information, cancellation → stated box, the rest numbered; each once", async () => {
    const h = await render(hotel());
    expect(block(h, "check-in-info")).toContain("You must present a photo ID");
    expect(block(h, "terms")).not.toContain("You must present a photo ID");
    // Mentions check-in in passing → a term, not check-in information.
    expect(block(h, "terms")).toContain("In case of wrong residency");
    expect(block(h, "terms")).toContain("Any special request for bed type");
    expect(block(h, "check-in-info")).not.toContain("In case of wrong residency");
    expect(block(h, "cancellation-stated")).toContain("Early check-out will attract full cancellation charges");
    expect(block(h, "terms")).not.toContain("Early check-out will attract");
    expect(count(h, "Pets are not allowed at the property.")).toBe(1);
    expect(h).toContain('data-fallback="no"');
    for (const t of HOTEL_FALLBACK_TERMS) expect(h).not.toContain(t.replace(/'/g, "&#39;"));
  });

  it("check-in / check-out times print in Check-in information", async () => {
    const info = block(await render(hotel()), "check-in-info");
    expect(info).toContain("Check-in time: 2:00 PM");
    expect(info).toContain("Check-out time: 12:00 PM");
  });
});

describe("cancellation: the stated box never just repeats the policy box", () => {
  it("free cancellation until the policy's own date → stated box hidden", async () => {
    const h = await render(hotel({ policies: { cancellation_deadline: "9 Dec 2026", is_non_refundable: false, important_notes: ["Free cancellation until 9 Dec 2026."] } }));
    expect(block(h, "cancellation")).toContain("9 Dec 2026");
    expect(h).not.toContain('data-block="cancellation-stated"');
    expect(h).not.toContain("Free cancellation until 9 Dec 2026.");
  });

  it("a bare 'non-refundable' next to a non-refundable policy → hidden; a line that adds something stays", async () => {
    const h = await render(hotel({ policies: { cancellation_deadline: null, is_non_refundable: true, important_notes: ["This booking is non-refundable.", "No-show will be charged in full."] } }));
    const stated = block(h, "cancellation-stated");
    expect(stated).toContain("No-show will be charged in full.");
    expect(stated).not.toContain("This booking is non-refundable.");
  });

  it("repeatsCancellationPolicy", () => {
    const nonRef = ["Non-refundable · 100% charge from booking date"];
    expect(repeatsCancellationPolicy("Non-refundable.", nonRef)).toBe(true);
    expect(repeatsCancellationPolicy("No cancellation is allowed.", nonRef)).toBe(true);
    expect(repeatsCancellationPolicy("Non-refundable · 100% charge from booking date", nonRef)).toBe(true);
    expect(repeatsCancellationPolicy("Early check-out will attract full cancellation charges.", nonRef)).toBe(false);
    const free = ["Free cancellation before 9 Dec 2026", "100% cancellation charge from 9 Dec 2026"];
    expect(repeatsCancellationPolicy("Free cancellation until 9 Dec 2026.", free)).toBe(true);
    expect(repeatsCancellationPolicy("Free cancellation until 7 Dec 2026.", free)).toBe(false); // a different date is NOT a repeat
    expect(repeatsCancellationPolicy("Free cancellation until 9 Dec 2026, then one night's charge.", free)).toBe(false);
    expect(repeatsCancellationPolicy("Non-refundable.", free)).toBe(false);
  });
});

describe("sparse voucher: missing data hides its box, nothing is invented", () => {
  it("hides every empty box and never prints a bare dash", async () => {
    const h = await render(SPARSE);
    for (const b of ["facts", "stay", "included", "check-in-info", "charges", "offer", "cancellation-stated"]) {
      expect(h, b).not.toContain(`data-block="${b}"`);
    }
    expect(h).not.toMatch(/>\s*(?:—|-|–)\s*</);
    expect(h).not.toContain("Hotel confirmation no.");
    expect(h).toContain("Valued Guest.");
    expect(h).toContain("Hotel Sunrise Inn");
    expect(h).toContain("4 Jan 2027");
  });

  it("unknown refundability is never printed as refundable", async () => {
    const c = block(await render(SPARSE), "cancellation");
    expect(c).toContain("As per supplier policy — contact support");
    expect(c).not.toMatch(/Free cancellation|Refundable/);
  });
});

describe("no terms on the source", () => {
  it("prints the 4 neutral fallback lines, numbered", async () => {
    const h = await render(hotel({ policies: { cancellation_deadline: null, is_non_refundable: null, important_notes: ["Photo ID is mandatory at check-in."] } }));
    expect(h).toContain('data-fallback="yes"');
    for (const t of HOTEL_FALLBACK_TERMS) expect(block(h, "terms")).toContain(t.replace(/'/g, "&#39;"));
    expect(block(h, "check-in-info")).toContain("Photo ID is mandatory at check-in.");
  });
});

describe("price modes (the existing GST logic, never the actual price)", () => {
  it("the GST figures are computeVoucherGst's: 8123.45 → ₹286.25, 8000 → ₹305.08 (quoted 10000, MARKUP 18%)", () => {
    expect(computeVoucherGst({ actual: 8123.45, quoted: 10000, rate: 18, mode: "MARKUP" }).gst).toBe(286.25);
    expect(computeVoucherGst({ actual: 8000, quoted: 10000, rate: 18, mode: "MARKUP" }).gst).toBe(305.08);
  });

  it.each([
    ["FULL", gst("FULL"), ["Room Charges", "₹10,000.00", "GST @18%", "₹1,800.00", "Total", "₹11,800.00"]],
    ["MARKUP, GST hidden", gst("MARKUP"), ["Total Room Charges", "₹10,000.00", "(inclusive of all taxes)"]],
    ["MARKUP, GST shown (actual 8123.45)", gst("MARKUP", true), ["Total Room Charges", "Inclusive of GST @18%:", "₹286.25"]],
    ["MARKUP, GST shown (actual 8000)", gst("MARKUP", true, 8000), ["Total Room Charges", "Inclusive of GST @18%:", "₹305.08"]],
    ["single amount (USD)", voucherPriceFromStored({ amount: 412.5, currency: "USD", inclusiveOfTaxes: true }), ["Total Amount", "USD 412.50 (inclusive of all taxes)"]],
  ])("%s", async (_n, price, expected) => {
    const h = await render(hotel(), { price });
    const charges = block(h, "charges");
    for (const x of expected as string[]) expect(charges, x).toContain(x);
    expect(count(h, 'data-block="charges"')).toBe(1);
    expect(h).toMatch(/<div class="card"[^>]*data-block="charges"/);
    for (const x of SECRETS) expect(h).not.toContain(x);
  });

  it("no price → no charges card", async () => {
    expect(await render(hotel())).not.toContain('data-block="charges"');
  });
});

describe("many guests", () => {
  it("names everyone once, lead first", async () => {
    const names = ["Mrs Ananya Raghunathan", "Mr Vikram Bhattacharya", "Ms Meera Chattopadhyay", "Mr Rohan Iyer", "Mrs Ishita Krishnamurthy", "Mr Kabir Mehta", "Master Aditya Raghunathan", "Miss Nandini Raghunathan"];
    const h = await render(hotel({ guest_details: { primary_guest: "Ananya Raghunathan", total_pax: "8", adults: 6, children: 2, all_guest_names: names } }));
    expect(h).toContain("Guests (8)");
    for (const n of names.slice(1)) expect(h).toContain(n);
    expect(h).toContain("6 adults");
    expect(h).toContain("2 children");
  });
});

describe("demo", () => {
  it("watermark (fixed: on every page) + disclaimer on a demo voucher, neither on a real one", async () => {
    const d = await render(hotel(), { demo: true });
    expect(d).toMatch(/<div style="position:fixed;[^"]*" data-block="demo-watermark">SAMPLE — NOT A REAL RESERVATION<\/div>/);
    expect(d).toContain("generated for demonstration purposes only");
    const r = await render(hotel());
    expect(r).not.toContain("SAMPLE — NOT A REAL RESERVATION");
    expect(r).not.toContain("demonstration purposes");
  });
});

describe("offer strip", () => {
  it("prints the given offer, and nothing when there is none", async () => {
    const on = await render(hotel(), { offer: { title: "Monsoon stay offer", description: "Ask the desk." } });
    expect(body(on)).toContain('data-block="offer"');
    expect(block(on, "offer")).toContain("Monsoon stay offer");
    const off = await render(hotel());
    expect(off).not.toContain('data-block="offer"');
    expect(off).not.toContain("privilege discount");
  });

  it("pickVoucherOffer: first enabled with text, in list order", () => {
    expect(pickVoucherOffer(undefined)).toBeNull();
    expect(pickVoucherOffer([{ enabled: false, title: "a" }])).toBeNull();
    expect(pickVoucherOffer([{ enabled: true, title: " ", description: "" }, { enabled: true, title: "B", description: "b" }, { enabled: true, title: "C" }])).toEqual({ title: "B", description: "b", imageUrl: null });
    expect(pickVoucherOffer([{ enabled: true, title: "T", imageUrl: " https://x.example/a.png " }])).toEqual({ title: "T", description: "", imageUrl: "https://x.example/a.png" });
    expect(pickVoucherOffer([{ enabled: "true", title: "string flag is not enabled" }])).toBeNull();
  });
});

describe("self-contained: nothing fetched at render time", () => {
  it("no remote URL, no @import, no <link>; images are data URIs", async () => {
    const h = await render(hotel(), { price: gst("FULL"), offer: { title: "T", description: "D" } });
    const withoutSvgNs = h.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "");
    expect(withoutSvgNs).not.toMatch(/https?:\/\//);
    expect(h).not.toContain("@import");
    expect(h).not.toMatch(/<link\b/i);
    for (const m of h.matchAll(/<img src="([^"]{0,30})/g)) expect(m[1]).toMatch(/^data:image\//);
  });

  it("uses the real logo (white in both headers, normal in the footer) and the co-brand", async () => {
    const h = await render(hotel());
    expect(count(h, 'alt="Plumtrips"')).toBe(2); // page-1 header + footer (the running header's is decorative)
    expect(count(h, `src="${PLUMTRIPS_LOGO_WHITE.src}"`)).toBe(2); // page-1 header + running header
    expect(count(h, 'alt="helloviza.ai x Plumtrips"')).toBe(1);
    expect(h).toContain("Visas | Flights | Hotels | Transfers | Group Booking");
    expect(h).toContain("hello@plumtrips.com");
    expect(h).toContain("Peachmint Trips and Planners Pvt. Ltd.");
    expect(h).not.toContain(">PlumTrips</"); // never a text wordmark standing in for the logo
  });

  it("refuses an unreconciled booking, like the old template", async () => {
    const params = adaptHotel(hotel() as any, { createdAt: null, warnings: [] });
    await expect(generateHotelVoucherRedesignHTML({ ...params, reconciled: false })).rejects.toThrow(/reconciled/);
  });
});

describe("splitHotelNotes", () => {
  it("cancellation first, then check-in, then terms; duplicates once", () => {
    expect(
      splitHotelNotes([
        "No-show will be charged in full.",
        "Check-in time is 2 PM.",
        "Please carry a valid passport.",
        "Present this voucher at reception.",
        "Early check-in is subject to availability.",
        "City tax is payable at the hotel.",
        "City tax is payable at the hotel. ",
        "",
        null,
      ]),
    ).toEqual({
      cancellation: ["No-show will be charged in full."],
      checkIn: ["Check-in time is 2 PM.", "Please carry a valid passport.", "Present this voucher at reception."],
      terms: ["Early check-in is subject to availability.", "City tax is payable at the hotel."],
    });
  });
});
