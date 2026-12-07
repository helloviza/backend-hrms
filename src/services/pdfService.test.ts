// v1 pdfkit voucher (generateTravelPDF): what it prints, read back out of the
// real PDF bytes. The v2 side of the same rules lives in voucherTemplateFacts.test.ts.
import { describe, it, expect } from "vitest";
import { inflateSync } from "node:zlib";
import { generateTravelPDF, v1ImportantNotes } from "./pdfService.js";
import { adaptHotel } from "./voucherAdapter.js";

/**
 * The text of a pdfkit PDF, one string per text-showing operator. pdfkit
 * deflates every content stream and writes the standard-font text as hex
 * glyph codes (WinAnsi), split into kerning chunks inside TJ arrays.
 */
function pdfText(buf: Buffer): string {
  const out: string[] = [];
  const bin = buf.toString("latin1");
  const re = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  for (let m = re.exec(bin); m; m = re.exec(bin)) {
    let content: string;
    try {
      content = inflateSync(Buffer.from(m[1], "latin1")).toString("latin1");
    } catch {
      continue; // not a deflated content stream (e.g. an image)
    }
    const ops = /\[((?:[^\]])*)\]\s*TJ|<([0-9a-fA-F]*)>\s*Tj/g;
    for (let o = ops.exec(content); o; o = ops.exec(content)) {
      const hex = o[1] != null ? [...o[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => h[1]).join("") : o[2];
      out.push(Buffer.from(hex, "hex").toString("latin1"));
    }
  }
  return out.join("\n");
}

function hotel(notes: string[]): any {
  return {
    type: "hotel",
    booking_info: { booking_id: "BK-1", booking_date: "2026-09-01", voucher_no: "V-1", pnr: null },
    hotel_details: { name: "Hotel Lumen", address: "1 Lake Road", city: "Udaipur", country: "India" },
    stay_details: { check_in_date: "10 Oct 2026", check_in_time: "2 PM", check_out_date: "12 Oct 2026", check_out_time: "11 AM", total_nights: "2" },
    guest_details: { primary_guest: "Asha Rao" },
    room_details: { room_type: "Deluxe", inclusions: ["Breakfast"] },
    policies: { is_non_refundable: false, important_notes: notes },
  };
}

const PRICE_NOTE = "Total booking amount: INR 12,400 (paid).";
const NORMAL_NOTE = "Photo ID is required at check-in for every guest.";
const AT_HOTEL_FEE = "Tourism Fee: INR 391.07 is payable at the property.";

describe("v1 pdfkit: price notes (isPriceNote, shared with the v2 adapter)", () => {
  it("v1ImportantNotes drops the price note and keeps the rest, in order", () => {
    expect(v1ImportantNotes(hotel([NORMAL_NOTE, PRICE_NOTE, AT_HOTEL_FEE]))).toEqual([NORMAL_NOTE, AT_HOTEL_FEE]);
  });

  it("the rendered v1 PDF prints the normal note and the at-hotel fee, never the price", async () => {
    const text = pdfText(await generateTravelPDF(hotel([NORMAL_NOTE, PRICE_NOTE, AT_HOTEL_FEE])));
    expect(text).toContain("Hotel Lumen"); // the reader works
    expect(text).toContain("Photo ID is required");
    expect(text).toContain("Tourism Fee");
    expect(text).not.toContain("12,400");
    expect(text).not.toContain("Total booking amount");
  });

  it("a voucher whose only note is a price prints no Important Information section", async () => {
    const text = pdfText(await generateTravelPDF(hotel([PRICE_NOTE])));
    expect(text).not.toContain("12,400");
    expect(text.toUpperCase()).not.toContain("IMPORTANT INFORMATION");
  });

  it("v2 unchanged: the adapter drops the same note and keeps the same two", () => {
    const p = adaptHotel(hotel([NORMAL_NOTE, PRICE_NOTE, AT_HOTEL_FEE]), { createdAt: "2026-09-01" });
    expect(p.rateConditions).toEqual([NORMAL_NOTE, AT_HOTEL_FEE]);
  });
});

describe("v1 pdfkit: display price", () => {
  it("prints TOTAL AMOUNT with an INR code (Helvetica has no ₹) and Indian grouping", async () => {
    const text = pdfText(
      await generateTravelPDF(hotel([NORMAL_NOTE]), { displayPrice: { amount: 123456, currency: "INR", inclusiveOfTaxes: true } }),
    );
    expect(text).toContain("TOTAL AMOUNT");
    expect(text).toContain("INR 1,23,456 (inclusive of all taxes)");
    expect(text).not.toContain("₹");
  });

  it("non-INR: code + 2 decimals + excluding taxes", async () => {
    const text = pdfText(
      await generateTravelPDF(hotel([]), { displayPrice: { amount: 1250, currency: "USD", inclusiveOfTaxes: false } }),
    );
    expect(text).toContain("USD 1,250.00 (excluding taxes)");
  });

  it("no price → no TOTAL AMOUNT line", async () => {
    expect(pdfText(await generateTravelPDF(hotel([])))).not.toContain("TOTAL AMOUNT");
    expect(pdfText(await generateTravelPDF(hotel([]), { displayPrice: null }))).not.toContain("TOTAL AMOUNT");
  });
});
