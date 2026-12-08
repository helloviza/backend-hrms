// GST price on FLIGHT tickets (extracted vouchers): the same price as hotel —
// one calculation, the same three printed variants, the same cost hiding —
// with the flight labels ("Total Fare"), printed once for the whole booking
// (every passenger, every leg) on page 1, between the passenger manifest and
// Important Travel Information. v2 = the shared template, v1 = pdfkit.
// Parity with Manual Bookings FLIGHT / DUMMY_FLIGHT: voucherGst.parity.test.ts.
// API: routes/vouchers.displayPrice.test.ts. Hotel: voucherGstPrice.test.ts.
import { describe, it, expect } from "vitest";
import { inflateSync } from "node:zlib";
import { PDFArray, PDFDocument, PDFRawStream } from "pdf-lib";
import {
  formatVoucherPriceText,
  gstDisplayPrice,
  gstPriceLines,
  priceLineText,
  type GstPriceInput,
} from "@plumtrips/shared/voucher-templates/displayPrice";
import { generateTicketHTML } from "@plumtrips/shared/voucher-templates/ticketGenerator";
import { adapterInput, adaptFlight, displayPriceOf } from "./voucherAdapter.js";
import { generateTravelPDF, v1FlightPriceBlockHeight, V1_FLIGHT_PRICE } from "./pdfService.js";
import type { PlumtripsVoucher } from "../types/index.js";

// A cost that can't be confused with anything else on the ticket.
const ACTUAL = 8123.45;
const FULL: GstPriceInput = { actualPrice: ACTUAL, quotedPrice: 10000, gstMode: "FULL", gstRate: 18, showGstAmount: false };
const MARKUP_HIDDEN: GstPriceInput = { ...FULL, gstMode: "MARKUP" };
const MARKUP_SHOWN: GstPriceInput = { ...FULL, gstMode: "MARKUP", showGstAmount: true };
const VARIANTS = [
  ["FULL", FULL],
  ["MARKUP, GST hidden", MARKUP_HIDDEN],
  ["MARKUP, GST shown", MARKUP_SHOWN],
] as const;
const actualForms = ["8,123.45", "8123.45", "8123", "8,123"];
// The MARKUP service fee and margin, and the FULL margin — ops-only, never printed.
const opsOnly = ["1,590.30", "1590.3", "1,876.55", "1876.55"];

const FIRST = ["Arjun", "Sara", "Vikram", "Ananya", "Rohan", "Meera", "Kabir", "Ishita", "Aditya", "Nandini"];
const LAST = ["Mehta", "Krishnamurthy", "Bhattacharya", "Raghunathan", "Iyer", "Chattopadhyay"];
const paxNames = (n: number) =>
  Array.from({ length: n }, (_, i) => `${i % 2 ? "Mrs" : "Mr"} ${FIRST[i % FIRST.length]} ${String.fromCharCode(65 + Math.floor(i / FIRST.length))}. ${LAST[i % LAST.length]}`);

/** An extracted flight ticket: `legs` segments (≤ 4), `pax` passengers. */
function ticket(legs = 1, pax = 2): PlumtripsVoucher {
  const route = [["DEL", "BOM"], ["BOM", "BLR"], ["BLR", "MAA"], ["MAA", "DEL"]];
  const seg = (i: number) => ({
    airline: "Air India",
    flight_no: `AI 23${60 + i}`,
    class: "Economy",
    duration: "2h 10m",
    layover_duration: null,
    origin: { city: null, code: route[i][0], time: "06:55", date: `${15 + i} Oct 2026`, terminal: "3" },
    destination: { city: null, code: route[i][1], time: "09:05", date: `${15 + i} Oct 2026`, terminal: "2" },
    ancillaries: { cabin_bag: "7 Kg", checkin_bag: "15 Kg", seat: null, meal: null, barcode_string: null },
  });
  return {
    type: "flight",
    booking_info: { booking_id: "FB-77120", booking_date: "12 Oct 2026", voucher_no: null, supplier_conf_no: null, pnr: "8RLUYX" },
    policies: { cancellation_deadline: null, is_non_refundable: false, important_notes: ["Carry a printed copy of this ticket."] },
    flight_details: { segments: Array.from({ length: legs }, (_, i) => seg(i)) },
    passengers: paxNames(pax).map((name, i) => ({ name, type: "adult", ticket_no: `098-2400${String(i).padStart(5, "0")}`, seat: null })),
  } as unknown as PlumtripsVoucher;
}

/** A stored record, as VoucherExtraction keeps it (the GST price carries the actual price). */
function record(dp: unknown, legs = 1, pax = 2) {
  return { docType: "flight", createdAt: new Date("2026-10-12T08:00:00Z"), displayPrice: dp, extractedJson: ticket(legs, pax) };
}
const stored = (p: GstPriceInput) => ({ kind: "GST", currency: "INR", ...p });

/** The v2 HTML for a stored record, exactly as routes/vouchers.ts renders it. */
async function v2(rec: any): Promise<string> {
  const v = adapterInput(rec);
  const { booking, returnBooking } = adaptFlight(v, { createdAt: rec.createdAt, warnings: [] });
  return generateTicketHTML(booking, [], returnBooking, undefined, false, v.displayPrice ?? null);
}

/**
 * v1 pdfkit text per PAGE: pdf-lib finds each page's content streams (the
 * body, and the footer pdfkit adds later as a separate stream); pdfkit
 * deflates them and writes standard-font text as hex glyph codes in TJ arrays.
 */
async function pdfPages(buf: Buffer): Promise<string[]> {
  const doc = await PDFDocument.load(buf);
  return doc.getPages().map((page) => {
    const contents = page.node.Contents();
    const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r)) : [contents];
    const out: string[] = [];
    for (const st of streams) {
      if (!(st instanceof PDFRawStream)) continue;
      const content = inflateSync(Buffer.from(st.contents)).toString("latin1");
      const ops = /\[((?:[^\]])*)\]\s*TJ|<([0-9a-fA-F]*)>\s*Tj/g;
      for (let o = ops.exec(content); o; o = ops.exec(content)) {
        const hex = o[1] != null ? [...o[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => h[1]).join("") : o[2];
        out.push(Buffer.from(hex, "hex").toString("latin1"));
      }
    }
    return out.join("\n");
  });
}
async function v1(rec: any): Promise<string[]> {
  return pdfPages(await generateTravelPDF(rec.extractedJson, { displayPrice: displayPriceOf(rec) }));
}

describe("printed lines: flight labels", () => {
  const lines = (p: GstPriceInput) => gstPriceLines(gstDisplayPrice(p), { subject: "flight" }).map(priceLineText);
  it("FULL: Total Fare / GST @18% / Total", () => {
    expect(lines(FULL)).toEqual(["Total Fare ₹10,000.00", "GST @18% ₹1,800.00", "Total ₹11,800.00"]);
  });
  it("MARKUP, GST hidden: one line, inclusive of all taxes", () => {
    expect(lines(MARKUP_HIDDEN)).toEqual(["Total Fare ₹10,000.00 (inclusive of all taxes)"]);
  });
  it("MARKUP, GST shown: the total and the GST inside it", () => {
    expect(lines(MARKUP_SHOWN)).toEqual(["Total Fare ₹10,000.00", "Inclusive of GST @18%: ₹286.25"]);
  });
  it("hotel stays the default: Room Charges, unchanged", () => {
    expect(gstPriceLines(gstDisplayPrice(FULL)).map(priceLineText)[0]).toBe("Room Charges ₹10,000.00");
    expect(gstPriceLines(gstDisplayPrice(MARKUP_HIDDEN), { subject: "hotel" }).map(priceLineText)[0]).toBe(
      "Total Room Charges ₹10,000.00 (inclusive of all taxes)",
    );
  });
  it("the page's one-line text follows the subject", () => {
    expect(formatVoucherPriceText(gstDisplayPrice(MARKUP_SHOWN), "flight")).toBe("Total Fare ₹10,000.00 · Inclusive of GST @18%: ₹286.25");
    expect(formatVoucherPriceText(gstDisplayPrice(MARKUP_SHOWN))).toBe("Total Room Charges ₹10,000.00 · Inclusive of GST @18%: ₹286.25");
  });
});

describe("adapter: a flight record's price", () => {
  it("is read for flight records, recomputed, and never carries the actual price", () => {
    const p = displayPriceOf(record(stored(FULL))) as any;
    expect(p).toMatchObject({ kind: "GST", roomCharges: 10000, gst: 1800, total: 11800 });
    expect(p).not.toHaveProperty("actualPrice");
    expect(JSON.stringify(adapterInput(record(stored(FULL))).displayPrice)).not.toContain("8123");
  });
  it("never from extractedJson", () => {
    const rec: any = record(null);
    rec.extractedJson.displayPrice = stored(FULL);
    expect(adapterInput(rec).displayPrice).toBeNull();
  });
});

describe("v2 ticket", () => {
  it.each(VARIANTS)("%s: a Summary of Charges card after the manifest, before Important Travel Information", async (_n, p) => {
    const h = await v2(record(stored(p)));
    expect(h.match(/data-block="charges"/g)?.length).toBe(1);
    expect(h).toContain("Summary of Charges");
    expect(h).toContain("Total Fare");
    expect(h).not.toContain("Room Charges");
    const at = h.indexOf('data-block="charges"');
    expect(at).toBeGreaterThan(h.lastIndexOf("Passenger Manifest", h.indexOf("Important Travel Information")));
    expect(at).toBeLessThan(h.indexOf("Important Travel Information"));
    // the card never splits across pages
    const open = h.lastIndexOf("<div", at);
    expect(h.slice(open, at)).toContain("break-inside:avoid;page-break-inside:avoid;");
    for (const s of [...actualForms, ...opsOnly]) expect(h).not.toContain(s);
    expect(h).not.toMatch(/IGST|CGST|SGST/);
  });
  it("the three variants print their own lines", async () => {
    const full = await v2(record(stored(FULL)));
    for (const s of ["GST @18%", "₹1,800.00", ">Total<", "₹11,800.00"]) expect(full).toContain(s);
    const hidden = await v2(record(stored(MARKUP_HIDDEN)));
    expect(hidden).toContain("(inclusive of all taxes)");
    expect(hidden).not.toContain("GST @");
    expect(hidden).not.toContain("286.25");
    const shown = await v2(record(stored(MARKUP_SHOWN)));
    expect(shown).toContain("Inclusive of GST @18%:");
    expect(shown).toContain("₹286.25");
  });
  it("a non-INR single amount prints Total Amount; a legacy INR single amount too", async () => {
    const usd = await v2(record({ amount: 1250, currency: "USD", inclusiveOfTaxes: true }));
    expect(usd).toContain("Total Amount");
    expect(usd).toContain("USD 1,250.00 (inclusive of all taxes)");
    expect(usd).not.toContain("Summary of Charges");
    const legacy = await v2(record({ amount: 12500, currency: "INR", inclusiveOfTaxes: false }));
    expect(legacy).toContain("₹12,500 (excluding taxes)");
  });
  it("no price: the ticket is byte-identical to the five-argument call (as before)", async () => {
    for (const [legs, pax] of [[1, 2], [3, 6]]) {
      const v = adapterInput(record(null, legs, pax));
      const { booking, returnBooking } = adaptFlight(v, { createdAt: "2026-10-12T08:00:00Z", warnings: [] });
      const five = await generateTicketHTML(booking, [], returnBooking, undefined, false);
      expect(await generateTicketHTML(booking, [], returnBooking, undefined, false, null)).toBe(five);
      expect(five).not.toContain('data-block="charges"');
      expect(await v2(record(null, legs, pax))).toBe(five);
    }
  });
  it("never uses TicketBooking's fare fields: they stay 0 and the price comes only from displayPrice", async () => {
    const v = adapterInput(record(stored(FULL), 3, 6));
    const { booking, returnBooking } = adaptFlight(v, { createdAt: "2026-10-12T08:00:00Z", warnings: [] });
    for (const b of [booking, ...((returnBooking as any[]) ?? [])]) {
      expect([b.baseFare, b.taxes, b.extras, b.totalFare]).toEqual([0, 0, 0, 0]);
    }
  });
  it("3 legs, 6 passengers: printed once, on page 1 (before the first leg page), whole-booking price", async () => {
    const h = await v2(record(stored(FULL), 3, 6));
    expect(h.match(/data-block="charges"/g)?.length).toBe(1);
    expect(h.match(/page-break-before:always/g)?.length).toBe(2); // legs 2 and 3 on their own pages
    expect(h.indexOf('data-block="charges"')).toBeLessThan(h.indexOf("page-break-before:always"));
    for (const s of [...actualForms, ...opsOnly]) expect(h).not.toContain(s);
  });
});

describe("v1 pdfkit ticket", () => {
  it.each(VARIANTS)("%s: SUMMARY OF CHARGES after the manifest, before Important Information", async (_n, p) => {
    const text = (await v1(record(stored(p)))).join("\n");
    const at = text.indexOf("SUMMARY OF CHARGES");
    expect(at).toBeGreaterThan(text.indexOf("PASSENGER MANIFEST"));
    expect(at).toBeLessThan(text.indexOf("IMPORTANT INFORMATION"));
    expect(text).toContain("Total Fare");
    expect(text).toContain("INR 10,000.00");
    expect(text).not.toContain("Room Charges");
    for (const s of [...actualForms, ...opsOnly]) expect(text).not.toContain(s);
  });
  it("the three variants print their own lines", async () => {
    const full = (await v1(record(stored(FULL)))).join("\n");
    for (const s of ["GST @18%", "INR 1,800.00", "Total", "INR 11,800.00"]) expect(full).toContain(s);
    const hidden = (await v1(record(stored(MARKUP_HIDDEN)))).join("\n");
    expect(hidden).toContain("(inclusive of all taxes)");
    expect(hidden).not.toContain("GST @");
    const shown = (await v1(record(stored(MARKUP_SHOWN)))).join("\n");
    expect(shown).toContain("Inclusive of GST @18%:");
    expect(shown).toContain("INR 286.25");
  });
  it("a non-INR single amount: TOTAL AMOUNT with the amount", async () => {
    const text = (await v1(record({ amount: 1250, currency: "USD", inclusiveOfTaxes: true }))).join("\n");
    expect(text).toContain("TOTAL AMOUNT");
    expect(text).toContain("USD 1,250.00 (inclusive of all taxes)");
    expect(text).not.toContain("SUMMARY OF CHARGES");
  });
  it("no price: no price section", async () => {
    const text = (await v1(record(null, 3, 6))).join("\n");
    expect(text).not.toContain("SUMMARY OF CHARGES");
    expect(text).not.toContain("TOTAL AMOUNT");
    expect(text).not.toContain("Total Fare");
  });
  it("the block's height is its real height: banner + lines (+ rule, + note)", () => {
    const h = (p: GstPriceInput) => v1FlightPriceBlockHeight(gstPriceLines(gstDisplayPrice(p), { subject: "flight" }));
    const { header, line, suffix, rule } = V1_FLIGHT_PRICE;
    expect(h(FULL)).toBe(header + 3 * line + rule);
    expect(h(MARKUP_HIDDEN)).toBe(header + line + suffix);
    expect(h(MARKUP_SHOWN)).toBe(header + 2 * line);
  });
  it("never splits across pages, whatever the passenger count (1–70); at the edge it starts a new page", async () => {
    const lastLine: Record<string, string> = { FULL: "INR 11,800.00", "MARKUP, GST hidden": "(inclusive of all taxes)", "MARKUP, GST shown": "INR 286.25" };
    let movedToNewPage = 0;
    for (const [name, p] of VARIANTS) {
      for (let pax = 1; pax <= 70; pax++) {
        const pages = await v1(record(stored(p), 3, pax));
        const head = pages.findIndex((t) => t.includes("SUMMARY OF CHARGES"));
        const tail = pages.findIndex((t) => t.includes(lastLine[name]));
        expect(head, `${name} ${pax} pax`).toBeGreaterThanOrEqual(0);
        expect(tail, `${name} ${pax} pax: block split`).toBe(head);
        // the block opened a page: nothing from the ticket body precedes it there
        const before = pages[head].slice(0, pages[head].indexOf("SUMMARY OF CHARGES"));
        if (head > 0 && !/\d+\. Mr|\d+\. Mrs/.test(before)) movedToNewPage++;
      }
    }
    // the sweep reached the page edge (the check had to act), so the test has teeth
    expect(movedToNewPage).toBeGreaterThan(0);
  }, 120_000);
});
