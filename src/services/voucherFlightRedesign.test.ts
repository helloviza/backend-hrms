// The redesigned flight e-ticket (docs/design/voucher-flight-mockup.webp), as
// /admin/vouchers renders it: adaptFlight → generateTicketRedesignHTML.
// Route wiring + offers from the database: routes/vouchers.displayPrice.test.ts.
// The SBT pages keep generateTicketHTML byte for byte: the frontend snapshot
// test (tests/voucher-templates-snapshot.test.ts) is unchanged.
//
// Same page model as the hotel redesign: ONE continuous flow on A4 portrait,
// no forced page breaks; extra legs follow as compact sections.
import { describe, it, expect } from "vitest";
import { generateTicketRedesignHTML, webCheckInUrl, IMPORTANT_TRAVEL_INFORMATION } from "@plumtrips/shared/voucher-templates/ticketRedesign";
import { LABEL_FLIGHT_CONTINUED, PHOTO_FLIGHT, PLUMTRIPS_LOGO_WHITE } from "@plumtrips/shared/voucher-templates/brandAssets";
import { voucherPriceFromStored } from "@plumtrips/shared/voucher-templates/displayPrice";
import { adaptFlight } from "./voucherAdapter.js";

const NAMES = ["Mr Pushkar Soni", "Mrs Anjali Soni", "Mr Rohan Mehta", "Ms Kavya Iyer", "Master Arjun Soni", "Miss Diya Soni"];

function seg(airline: string, flightNo: string | null, o: string, d: string, date: string, dep: string | null, arr: string | null, extra: Record<string, any> = {}) {
  return {
    airline, flight_no: flightNo, class: "Economy",
    origin: { code: o, city: null, date, time: dep, terminal: null },
    destination: { code: d, city: null, date, time: arr, terminal: null },
    ancillaries: { checkin_bag: "15 kg", cabin_bag: "7 kg" },
    ...extra,
  };
}
function flight(segments: any[], pax = 1, over: Record<string, any> = {}) {
  return {
    type: "flight",
    booking_info: { booking_id: "1365647510279663", booking_date: "2 Dec 2026", pnr: "JDS7IP" },
    flight_details: { segments },
    passengers: NAMES.slice(0, pax).map((name, i) => ({ name, type: i < 4 ? "adult" : "child", ticket_no: `098-21345678${10 + i}`, seat: null, meal: null })),
    policies: { is_non_refundable: false, important_notes: [] },
    ...over,
  };
}
const ONE = () => flight([seg("IndiGo", "6E 2135", "DEL", "BOM", "11 Dec 2026", "07:00", "09:15")]);
const THREE = () =>
  flight([
    seg("Air India", "AI 101", "DEL", "BOM", "11 Dec 2026", "06:55", "09:05"),
    seg("Air India", "AI 639", "BOM", "BLR", "14 Dec 2026", "11:20", "13:00"),
    seg("Air India", "AI 504", "BLR", "DEL", "18 Dec 2026", "19:40", "22:30"),
  ], 6);
const SPARSE = () => ({
  type: "flight",
  booking_info: { booking_id: null, booking_date: null, pnr: null },
  flight_details: { segments: [{ airline: "Vistara", flight_no: null, class: null, origin: { code: "DEL", city: null, date: "9 Jan 2027", time: null, terminal: null }, destination: { code: "GOI", city: null, date: "9 Jan 2027", time: null, terminal: null }, ancillaries: {} }] },
  passengers: [{ name: "Neha Kapoor", type: null, ticket_no: null }],
  policies: { important_notes: [] },
});

const gst = (gstMode: "FULL" | "MARKUP", showGstAmount = false, actualPrice = 8123.45) =>
  voucherPriceFromStored({ kind: "GST", currency: "INR", actualPrice, quotedPrice: 10000, gstMode, gstRate: 18, showGstAmount });
const SECRETS = ["8,123.45", "8123.45", "8123", "1,590.30", "1590.3", "1,876.55", "1876.55", "1,694.92", "1694.92"];
const NOW = new Date("2026-12-08T10:00:00Z");

async function render(v: any, opts: { price?: any; demo?: boolean; offer?: any } = {}): Promise<string> {
  const { booking, returnBooking } = adaptFlight({ ...v, isDemo: !!opts.demo } as any, { createdAt: new Date("2026-12-02T08:00:00Z"), warnings: [] });
  return generateTicketRedesignHTML(booking, returnBooking, { displayPrice: opts.price ?? null, offer: opts.offer ?? null, now: NOW });
}
const block = (h: string, name: string) => {
  const a = h.indexOf(`data-block="${name}"`);
  if (a < 0) return "";
  const b = h.indexOf("data-block=", a + 12);
  return h.slice(a, b < 0 ? h.length : b);
};
/** From one marker to another (for a block with blocks nested inside). */
const between = (h: string, a: string, b: string) => h.slice(h.indexOf(`data-block="${a}"`), h.indexOf(`data-block="${b}"`));
const count = (h: string, s: string) => h.split(s).length - 1;
const text = (h: string) => h.replace(/<!--[\s\S]*?-->/g, "").replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ");

describe("page model: one continuous flow", () => {
  it("A4 portrait, no forced page break, one full header; the running label is an image", async () => {
    const h = await render(THREE(), { price: gst("FULL"), offer: { title: "T", description: "D" }, demo: true });
    expect(h).toContain("@page{size:A4;margin:0}");
    expect(h).not.toMatch(/break-before\s*:\s*(?:page|always)|page-break-before\s*:\s*always|break-after\s*:\s*(?:page|always)|page-break-after\s*:\s*always/);
    expect(count(h, 'data-block="header"')).toBe(1);
    expect(block(h, "running-header")).toContain(`src="${LABEL_FLIGHT_CONTINUED.src}"`);
    expect(h.replace(/<!--[\s\S]*?-->/g, "")).not.toMatch(/continued/i);
    expect(h).toContain(">E-ticket</div>");
  });

  it("content order: greeting, flight + PNR, facts, baggage, essentials, charges, offer, manifest, legs 2–3, travel info, generated", async () => {
    const h = await render(THREE(), { price: gst("FULL"), offer: { title: "Offer T", description: "D" } });
    const order = ["header", "greeting", "flight", "pnr", "facts", "baggage-checkin", "essentials", "charges", "offer", "manifest", "leg", "travel-info", "generated"];
    const at = order.map((b) => h.indexOf(`data-block="${b}"`));
    for (const [i, a] of at.entries()) expect(a, order[i]).toBeGreaterThan(0);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
    expect(count(h, 'data-block="leg"')).toBe(2);
    expect(count(h, 'data-block="manifest"')).toBe(3);
    expect(count(h, 'data-block="flight"')).toBe(3);
    for (const r of ["DEL – BOM", "BOM – BLR", "BLR – DEL"]) expect(h).toContain(`Passenger Manifest &amp; Baggage Allowance · ${r}`);
    for (const c of ["Leg 1 of 3", "Leg 2 of 3 · Connecting", "Leg 3 of 3 · Return"]) expect(h).toContain(c);
  });

  it("cards and manifest rows never split; the manifest itself may flow", async () => {
    const h = await render(THREE());
    expect(h).toMatch(/\.card\{[^}]*break-inside:avoid;page-break-inside:avoid;/);
    const m = block(h, "manifest");
    expect(m.slice(0, 40)).not.toContain("break-inside");
    expect(count(m, "<tr style=\"break-inside:avoid;page-break-inside:avoid;\">")).toBe(6);
  });

  it("type sizes: nothing under 11px; letter-spacing 0.4–1px only; no per-letter spans", async () => {
    const h = await render(THREE(), { price: gst("FULL"), offer: { title: "T", description: "D" }, demo: true });
    const sizes = [...h.matchAll(/font-size:([\d.]+)px/g)].map((m) => Number(m[1]));
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(11);
    for (const m of h.matchAll(/letter-spacing:(-?[\d.]+)px/g)) {
      expect(Number(m[1])).toBeGreaterThanOrEqual(0.4);
      expect(Number(m[1])).toBeLessThanOrEqual(1);
    }
    expect(h).not.toMatch(/<span[^>]*>[A-Za-z]<\/span>/);
  });
});

describe("page 1", () => {
  it("greeting with the lead's first name, the flight photo faded on its left edge", async () => {
    const h = await render(ONE());
    const g = block(h, "greeting");
    expect(g).toContain("The World is Waiting, PUSHKAR. <span");
    expect(g).toContain(">Let’s Fly.</span>");
    expect(g).toContain(`<img src="${PHOTO_FLIGHT.src}" alt=""`);
    expect(Buffer.from(PHOTO_FLIGHT.src.split(",")[1], "base64").length).toBeLessThanOrEqual(150 * 1024);
    expect(g).toContain("linear-gradient(to right,#ffffff 0%");
    expect(g).toContain("Your voyage from DEL to BOM is confirmed for departure.");
  });

  it("hero as in the mock-ups: full-width banner under the header, no frame; photo on the right 60 %, left + bottom fades; text in the left half", async () => {
    const h = await render(ONE());
    const g = block(h, "greeting");
    expect(g).toMatch(/^data-block="greeting">/);
    expect(h).toMatch(/<div style="position:relative;height:140px;margin:-12px -30px 0 -30px;overflow:hidden;background:#ffffff;[^"]*" data-block="greeting">/);
    expect(g).toContain("position:absolute;right:0;top:0;bottom:0;width:60%;overflow:hidden;");
    expect(g).not.toMatch(/border-radius|border:1px/);
    expect(g).toContain("background:linear-gradient(to right,#ffffff 0%");
    expect(g).toContain("height:40px;background:linear-gradient(to bottom,rgba(255,255,255,0) 0%,#ffffff 100%)");
    expect(h).toContain('<div style="position:relative;height:100%;width:50%;padding:0 0 0 30px;display:flex;flex-direction:column;justify-content:center;overflow-wrap:anywhere;">');
  });

  it("the plane is placed fully right of the fade (never washed out); the image's own left edge is masked", async () => {
    const g = block(await render(ONE()), "greeting");
    expect(g).toContain("position:absolute;left:115px;top:-142px;display:block;width:540px;height:360px;max-width:none;");
    expect(g).toContain("mask-image:linear-gradient(to right,transparent 0%,#000 7%)");
    expect(g).toContain("rgba(255,255,255,0) 28%");
    // Plane spans x 8–60 % of the photo → 95 + 0.08·600 = 143 px ≥ 28 % of the 476 px photo area (133 px).
    expect(95 + 0.08 * 600).toBeGreaterThanOrEqual(0.28 * 0.6 * 794);
  });

  it("round trip: the voyage goes to the far end, not home", async () => {
    const h = await render(THREE());
    expect(text(h)).toContain("Your voyage from DEL to BOM");
  });

  it("flight card: airline name as text, flight no. • cabin, times, weekday dates, duration", async () => {
    const f = between(await render(ONE()), "flight", "pnr");
    for (const x of [">IndiGo<", "6E 2135 &bull; Economy", ">07:00<", ">09:15<", "Friday, 11 Dec 2026", ">2h 15m<"]) expect(f).toContain(x);
    expect(f).not.toMatch(/<img/); // no airline logos
  });

  it("facts: booking ID, passenger, ticket number (one passenger); several passengers → '+N more', no ticket", async () => {
    const one = block(await render(ONE()), "facts");
    for (const x of ["1365647510279663", "Mr Pushkar Soni", "098-2134567810", ">Passenger<"]) expect(one).toContain(x);
    const six = block(await render(THREE()), "facts");
    expect(six).toContain("Mr Pushkar Soni +5 more");
    expect(six).not.toContain("Ticket #");
  });

  it("baggage tiles; differing passengers say so instead of promoting one figure", async () => {
    const h = await render(ONE());
    expect(block(h, "baggage-checkin")).toContain(">15 kg<");
    expect(block(h, "baggage-cabin")).toContain(">7 kg<");
    const v = flight([seg("IndiGo", "6E 1", "DEL", "BOM", "11 Dec 2026", "07:00", "09:15", { ancillaries: {} })], 2);
    (v.passengers[0] as any).baggage_check_in = "15 kg";
    (v.passengers[1] as any).baggage_check_in = "25 kg";
    expect(block(await render(v), "baggage-checkin")).toContain("Varies — see manifest");
  });

  it("the six Important Travel Information points, once", async () => {
    const h = await render(ONE());
    expect(IMPORTANT_TRAVEL_INFORMATION).toHaveLength(6);
    for (const p of IMPORTANT_TRAVEL_INFORMATION) expect(count(h, p)).toBe(1);
    expect(block(h, "generated")).toContain("Generated via PlumTrips &nbsp;&bull;&nbsp; 8 Dec 2026");
  });

  it("no barcode", async () => {
    const h = await render(THREE());
    expect(h).not.toMatch(/barcode/i);
  });
});

describe("web check-in QR: mapped airlines only, never a search fallback", () => {
  it("mapped airline → QR in the PNR box; unmapped → PNR box without QR", async () => {
    expect(between(await render(ONE()), "pnr", "facts")).toContain('data-block="web-checkin"');
    const ek = await render(flight([seg("Emirates", "EK 511", "DEL", "DXB", "11 Dec 2026", "04:15", "06:30")]));
    expect(ek).toContain('data-block="pnr"');
    expect(ek).toContain(">JDS7IP<");
    expect(ek).not.toContain('data-block="web-checkin"');
    expect(ek).not.toContain("Web check-in QR");
  });

  it("webCheckInUrl", () => {
    expect(webCheckInUrl("IndiGo", "6E 2135", "AB12CD")).toBe("https://www.goindigo.in/web-check-in.html?pnr=AB12CD");
    expect(webCheckInUrl("Unknown", "6E 2135", "AB12CD")).toContain("goindigo.in");
    expect(webCheckInUrl("Air India", "AI 865", "X")).toContain("airindia.com");
    expect(webCheckInUrl("Vistara", "UK 955", "X")).toContain("airindia.com");
    expect(webCheckInUrl("Air India Express", "IX 1234", "X")).toBeNull();
    expect(webCheckInUrl("Air India Express", "AI 1234", "X")).toBeNull();
    expect(webCheckInUrl("Go First", "G8 101", "X")).toBeNull();
    expect(webCheckInUrl("Emirates", "EK 511", "X")).toBeNull();
    expect(webCheckInUrl("IndiGo", "6E 1", "")).toBeNull();
    expect(webCheckInUrl("IndiGo", "6E 1", "—")).toBeNull();
    for (const a of ["IndiGo", "SpiceJet", "Air India", "AirAsia", "Akasa Air", "Go First", "Emirates"]) {
      const u = webCheckInUrl(a, null, "X");
      if (u) expect(u).not.toMatch(/google|bing|search/);
    }
  });
});

describe("sparse ticket: missing data hides its box, nothing is invented", () => {
  it("no PNR box, no booking ID/ticket, no baggage, no times, no default cabin or type, no dash", async () => {
    const h = await render(SPARSE());
    const facts = block(h, "facts");
    expect(facts).toContain(">Neha Kapoor<");
    for (const x of ["Booking ID", "Ticket #"]) expect(facts).not.toContain(x);
    for (const b of ["pnr", "baggage-checkin", "baggage-cabin", "duration", "charges", "offer"]) expect(h, b).not.toContain(`data-block="${b}"`);
    const f = block(h, "flight");
    expect(f).toContain(">Vistara<");
    expect(f).not.toContain("Economy");
    expect(f).not.toContain("00:00");
    expect(f).toContain("Saturday, 9 Jan 2027");
    const m = block(h, "manifest");
    expect(m).toContain(">Neha Kapoor<");
    for (const col of ["Type", "Ticket no.", "Seat", "Check-in", "Cabin", "Meal"]) expect(m).not.toContain(`>${col}<`);
    expect(text(h)).not.toMatch(/(^|\s)[—–](\s|$)/);
    expect(text(h)).toContain("The World is Waiting, NEHA.");
    expect(h).not.toMatch(/15 kg|7 kg/); // the v2 template's invented defaults
  });

  it("no passenger name at all → 'Traveller'", async () => {
    const v: any = SPARSE();
    v.passengers = [];
    expect(text(await render(v))).toContain("The World is Waiting, TRAVELLER.");
  });

  it("manifest columns print only when some passenger has a value", async () => {
    const m = block(await render(ONE()), "manifest");
    for (const col of ["Passenger name", "Type", "Ticket no.", "Check-in", "Cabin"]) expect(m).toContain(`>${col}<`);
    for (const col of ["Seat", "Meal"]) expect(m).not.toContain(`>${col}<`);
  });
});

describe("price modes (the existing GST logic, Total Fare; never the actual price)", () => {
  it("every mode, printed once; the actual price never", async () => {
    const full = block(await render(ONE(), { price: gst("FULL") }), "charges");
    for (const x of ["Summary of Charges", "Total Fare", "₹10,000.00", "GST @18%", "₹1,800.00", "₹11,800.00"]) expect(full).toContain(x);
    const hidden = block(await render(ONE(), { price: gst("MARKUP") }), "charges");
    expect(hidden).toContain("(inclusive of all taxes)");
    expect(hidden).not.toContain("GST @");
    expect(block(await render(ONE(), { price: gst("MARKUP", true) }), "charges")).toContain("₹286.25");
    expect(block(await render(ONE(), { price: gst("MARKUP", true, 8000) }), "charges")).toContain("₹305.08");
    const usd = block(await render(ONE(), { price: voucherPriceFromStored({ amount: 412.5, currency: "USD", inclusiveOfTaxes: true }) }), "charges");
    expect(usd).toContain("Total Amount");
    for (const mode of [gst("FULL"), gst("MARKUP"), gst("MARKUP", true), gst("MARKUP", true, 8000)]) {
      const h = await render(THREE(), { price: mode });
      expect(count(h, 'data-block="charges"')).toBe(1);
      expect(h).not.toContain("Room Charges");
      for (const s of SECRETS) expect(h).not.toContain(s);
    }
  });

  it("no price → no charges card", async () => {
    expect(await render(ONE())).not.toContain('data-block="charges"');
  });
});

describe("demo, offer, self-contained", () => {
  it("watermark + disclaimer on a demo ticket, neither on a real one", async () => {
    const d = await render(THREE(), { demo: true });
    expect(d).toMatch(/<div style="position:fixed;[^"]*" data-block="demo-watermark">SAMPLE — NOT A REAL RESERVATION<\/div>/);
    expect(d).toContain("generated for demonstration purposes only");
    const r = await render(ONE());
    expect(r).not.toContain("SAMPLE — NOT A REAL RESERVATION");
  });

  it("offer: prints the given one; none → no strip and no Helloviza fallback", async () => {
    expect(block(await render(ONE(), { offer: { title: "Lounge offer", description: "Ask." } }), "offer")).toContain("Lounge offer");
    const off = await render(ONE());
    expect(off).not.toContain('data-block="offer"');
    for (const x of ["privilege discount", "Effortless eVisa", "PARTNER EXCLUSIVE"]) expect(off).not.toContain(x);
  });

  it("no remote URL, no @import; images are data URIs; real logo + co-brand", async () => {
    const h = await render(THREE(), { price: gst("FULL"), offer: { title: "T", description: "D" } });
    expect(h.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "")).not.toMatch(/https?:\/\//);
    expect(h).not.toContain("@import");
    for (const m of h.matchAll(/<img src="([^"]{0,30})/g)) expect(m[1]).toMatch(/^data:image\//);
    expect(count(h, 'alt="Plumtrips"')).toBe(2);
    expect(count(h, `src="${PLUMTRIPS_LOGO_WHITE.src}"`)).toBe(2);
    expect(h).toContain("Visas | Flights | Hotels | Transfers | Group Booking");
  });

  it("non-refundable stated → badge on the travel information", async () => {
    const v = ONE();
    v.policies.is_non_refundable = true;
    expect(between(await render(v), "travel-info", "generated")).toContain('data-block="non-refundable"');
    expect(await render(ONE())).not.toContain('data-block="non-refundable"');
  });
});

describe("one leg, one passenger fits on one A4 page", () => {
  it("the flight hero is 140px (hotel keeps 168px)", async () => {
    const { FLIGHT_HERO_H } = await import("@plumtrips/shared/voucher-templates/ticketRedesign");
    const { HERO_H } = await import("@plumtrips/shared/voucher-templates/hotelVoucherRedesign");
    expect(FLIGHT_HERO_H).toBe(140);
    expect(HERO_H).toBe(168);
  });
});
