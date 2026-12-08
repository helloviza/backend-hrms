// GST price on hotel vouchers: the shared validator and printed lines, the v2
// template block, and the adapter (which must drop the actual price before
// anything renders). Parity with Manual Bookings: voucherGst.parity.test.ts.
// v1 pdfkit: pdfService.test.ts. API: routes/vouchers.displayPrice.test.ts.
import { describe, it, expect } from "vitest";
import {
  formatInr2,
  formatVoucherPriceText,
  gstDisplayPrice,
  gstPriceLines,
  priceLineText,
  validateGstPrice,
  voucherPriceFromStored,
  type GstPriceInput,
} from "@plumtrips/shared/voucher-templates/displayPrice";
import { generateHotelVoucherHTML } from "@plumtrips/shared/voucher-templates/hotelVoucherGenerator";
import { adapterInput, adaptHotel, displayPriceOf } from "./voucherAdapter.js";

// A cost that can't be confused with anything else on the voucher.
const ACTUAL = 8123.45;
const FULL: GstPriceInput = { actualPrice: ACTUAL, quotedPrice: 10000, gstMode: "FULL", gstRate: 18, showGstAmount: false };
const MARKUP_HIDDEN: GstPriceInput = { ...FULL, gstMode: "MARKUP" };
const MARKUP_SHOWN: GstPriceInput = { ...FULL, gstMode: "MARKUP", showGstAmount: true };
const actualForms = ["8,123.45", "8123.45", "8123", "8,123"];
// The MARKUP service fee and margin, and the FULL margin — ops-only, never printed.
const opsOnly = ["1,590.30", "1590.3", "1,876.55", "1876.55"];

describe("formatInr2", () => {
  it.each([
    [10000, "₹10,000.00"],
    [11800, "₹11,800.00"],
    [305.08, "₹305.08"],
    [0, "₹0.00"],
    [123456.5, "₹1,23,456.50"],
    [9999999.99, "₹99,99,999.99"],
  ])("%s → %s", (n, out) => {
    expect(formatInr2(n)).toBe(out);
  });
  it("plainCurrency writes INR (v1 pdfkit has no ₹)", () => {
    expect(formatInr2(11800, { plainCurrency: true })).toBe("INR 11,800.00");
  });
});

describe("printed lines", () => {
  const text = (p: GstPriceInput) => gstPriceLines(gstDisplayPrice(p)).map(priceLineText);

  it("FULL: Room Charges / GST @18% / Total", () => {
    expect(text(FULL)).toEqual(["Room Charges ₹10,000.00", "GST @18% ₹1,800.00", "Total ₹11,800.00"]);
  });
  it("MARKUP, GST hidden: one line, inclusive of all taxes", () => {
    expect(text(MARKUP_HIDDEN)).toEqual(["Total Room Charges ₹10,000.00 (inclusive of all taxes)"]);
  });
  it("MARKUP, GST shown: the total and the GST inside it", () => {
    // 10000 − 8123.45 = 1876.55; × 18/118 = 286.253… → 286.25
    expect(text(MARKUP_SHOWN)).toEqual(["Total Room Charges ₹10,000.00", "Inclusive of GST @18%: ₹286.25"]);
  });
  it("the audit example: 8000 / 10000 markup shows ₹305.08", () => {
    expect(text({ ...MARKUP_SHOWN, actualPrice: 8000 })[1]).toBe("Inclusive of GST @18%: ₹305.08");
  });
  it("FULL never shows the 'show GST' variant, whatever was stored", () => {
    expect(gstDisplayPrice({ ...FULL, showGstAmount: true }).showGstAmount).toBe(false);
  });
  it("only ever 'GST' — never IGST / CGST / SGST", () => {
    for (const p of [FULL, MARKUP_HIDDEN, MARKUP_SHOWN]) {
      const t = text(p).join(" ");
      expect(t).not.toMatch(/IGST|CGST|SGST|UTGST/);
    }
  });
  it("the page's one-line text joins the printed lines", () => {
    expect(formatVoucherPriceText(gstDisplayPrice(FULL))).toBe("Room Charges ₹10,000.00 · GST @18% ₹1,800.00 · Total ₹11,800.00");
    expect(formatVoucherPriceText({ amount: 12500, currency: "INR", inclusiveOfTaxes: true })).toBe("₹12,500 (incl. taxes)");
  });
  it("what prints carries no actual price", () => {
    const p = gstDisplayPrice(MARKUP_SHOWN);
    expect(Object.keys(p)).not.toContain("actualPrice");
    expect(JSON.stringify(p)).not.toContain("8123");
  });
});

describe("validateGstPrice", () => {
  const ok = { actualPrice: 8000, quotedPrice: 10000, gstMode: "MARKUP", gstRate: 18 };
  it("accepts numbers and numeric strings; showGstAmount defaults to false", () => {
    expect(validateGstPrice(ok)).toEqual({ ok: true, value: { ...ok, showGstAmount: false } });
    expect(validateGstPrice({ ...ok, actualPrice: "8000.5", gstRate: "12", showGstAmount: true })).toEqual({
      ok: true,
      value: { ...ok, actualPrice: 8000.5, gstRate: 12, showGstAmount: true },
    });
  });
  it("FULL forces showGstAmount false", () => {
    const r = validateGstPrice({ ...ok, gstMode: "FULL", showGstAmount: true });
    expect(r.ok && r.value.showGstAmount).toBe(false);
  });
  it("keeps only the inputs: totals sent by the client are dropped", () => {
    const r = validateGstPrice({ ...ok, gst: 1, total: 1, computed: { total: 1 }, roomCharges: 1 });
    expect(r.ok && Object.keys(r.value).sort()).toEqual(["actualPrice", "gstMode", "gstRate", "quotedPrice", "showGstAmount"]);
  });
  it.each([
    [{ ...ok, actualPrice: 0 }, "actualPrice"],
    [{ ...ok, actualPrice: -1 }, "actualPrice"],
    [{ ...ok, actualPrice: 1.234 }, "actualPrice"],
    [{ ...ok, actualPrice: undefined }, "actualPrice"],
    [{ ...ok, quotedPrice: "abc" }, "quotedPrice"],
    [{ ...ok, quotedPrice: 10_000_000 }, "quotedPrice"],
    [{ ...ok, quotedPrice: "10.001" }, "quotedPrice"],
    [{ ...ok, gstMode: "ON_MARKUP" }, "gstMode"],
    [{ ...ok, gstMode: undefined }, "gstMode"],
    [{ ...ok, gstRate: 28 }, "gstRate"],
    [{ ...ok, gstRate: 18.5 }, "gstRate"],
    [{ ...ok, gstRate: "" }, "gstRate"],
    [{ ...ok, gstRate: undefined }, "gstRate"],
    [{ ...ok, showGstAmount: "yes" }, "showGstAmount"],
    [{ ...ok, currency: "USD" }, "currency"],
  ])("refuses %j (%s)", (input, field) => {
    const r = validateGstPrice(input);
    expect(r.ok).toBe(false);
    expect((r as { errors?: Record<string, string> }).errors?.[field]).toBeTruthy();
  });
});

const baseParams = {
  hotelName: "Hotel Lumen",
  hotelAddress: "1 Lake Road",
  checkIn: "2026-10-10",
  checkOut: "2026-10-12",
  roomName: "Deluxe",
  bookingId: "BK-1",
  confirmationNo: "",
  bookingRefNo: "",
  guestFirstName: "Asha",
  leadGuestName: "Asha Rao",
  inclusions: [],
  cancelPolicies: [],
  displayVoucherStatus: "CONFIRMED",
  qrUrl: "",
  reconciled: true,
  showPrintButton: false,
  source: "extracted" as const,
};

describe("v2 template", () => {
  const html = (p: GstPriceInput) => generateHotelVoucherHTML({ ...baseParams, displayPrice: gstDisplayPrice(p) });

  it("FULL: a Summary of Charges block where Total Amount was, with the three lines", async () => {
    const h = await html(FULL);
    expect(h).toContain("Summary of Charges");
    expect(h).not.toContain("Total Amount");
    for (const s of ["Room Charges", "₹10,000.00", "GST @18%", "₹1,800.00", ">Total<", "₹11,800.00"]) expect(h).toContain(s);
    expect(h.indexOf("Summary of Charges")).toBeGreaterThan(h.indexOf("Primary Guest"));
    expect(h.indexOf("Summary of Charges")).toBeLessThan(h.indexOf("Reservation Reference"));
  });
  it("MARKUP hidden: one line, inclusive of all taxes, no GST figure", async () => {
    const h = await html(MARKUP_HIDDEN);
    expect(h).toContain("Total Room Charges");
    expect(h).toContain("₹10,000.00");
    expect(h).toContain("(inclusive of all taxes)");
    expect(h).not.toContain("286.25");
    expect(h).not.toContain("GST @");
  });
  it("MARKUP shown: the total and 'Inclusive of GST @18%:'", async () => {
    const h = await html(MARKUP_SHOWN);
    expect(h).toContain("Total Room Charges");
    expect(h).toContain("Inclusive of GST @18%:");
    expect(h).toContain("₹286.25");
  });
  it("never prints the actual price, the service fee or the margin", async () => {
    for (const p of [FULL, MARKUP_HIDDEN, MARKUP_SHOWN]) {
      const h = await html(p);
      for (const s of [...actualForms, ...opsOnly]) expect(h).not.toContain(s);
      expect(h).not.toMatch(/IGST|CGST|SGST/);
    }
  });
  it("a legacy single amount still prints the Total Amount row, unchanged", async () => {
    const h = await generateHotelVoucherHTML({ ...baseParams, displayPrice: { amount: 12500, currency: "INR", inclusiveOfTaxes: true } });
    expect(h).toContain("Total Amount");
    expect(h).toContain("₹12,500 (inclusive of all taxes)");
    expect(h).not.toContain("Summary of Charges");
  });
});

describe("adapter / stored → printed", () => {
  const ej = {
    type: "hotel",
    booking_info: { booking_id: "BK-1", booking_date: "2026-09-01" },
    hotel_details: { name: "Hotel Lumen" },
    stay_details: { check_in_date: "10 Oct 2026", check_out_date: "12 Oct 2026" },
    room_details: {},
    guest_details: { primary_guest: "Asha Rao" },
    policies: { important_notes: [] },
  };
  const stored = {
    kind: "GST", currency: "INR", ...FULL,
    // a stale/tampered stored total must not print: the figures are recomputed
    computed: { roomCharges: 1, gst: 1, total: 1, margin: 1 },
    setAt: new Date(),
  };

  it("recomputes from the inputs and drops the actual price", () => {
    const p: any = adaptHotel(adapterInput({ docType: "hotel", extractedJson: ej, displayPrice: stored })).displayPrice;
    expect(p).toEqual({
      kind: "GST", currency: "INR", quotedPrice: 10000, gstMode: "FULL", gstRate: 18, showGstAmount: false,
      roomCharges: 10000, gst: 1800, total: 11800,
    });
    expect("actualPrice" in p).toBe(false);
  });
  it("never from extractedJson", () => {
    expect(adaptHotel(adapterInput({ docType: "hotel", extractedJson: { ...ej, displayPrice: stored } })).displayPrice).toBeNull();
  });
  it("malformed GST records print nothing", () => {
    for (const bad of [
      { ...stored, actualPrice: 0 },
      { ...stored, quotedPrice: "x" },
      { ...stored, gstMode: "ON_FULL" },
      { ...stored, gstRate: 28 },
    ]) {
      expect(displayPriceOf({ docType: "hotel", displayPrice: bad })).toBeNull();
    }
    for (const bad of [{ ...stored, actualPrice: 0 }, { ...stored, gstRate: 28 }]) {
      expect(displayPriceOf({ docType: "flight", displayPrice: bad })).toBeNull();
    }
    expect(displayPriceOf({ docType: "train", displayPrice: stored })).toBeNull();
  });
  it("without its actual price (a READ-only GET /:id): the stored printed figures", () => {
    const { actualPrice: _a, ...rest } = stored as any;
    const printed = { roomCharges: 10000, gst: 1800, total: 11800 };
    expect(voucherPriceFromStored({ ...rest, computed: printed })).toEqual({
      kind: "GST", currency: "INR", quotedPrice: 10000, gstMode: "FULL", gstRate: 18, showGstAmount: false,
      roomCharges: 10000, gst: 1800, total: 11800,
    });
    const markup = { ...rest, gstMode: "MARKUP", showGstAmount: true, computed: { roomCharges: 10000, gst: 305.08, total: 10000 } };
    expect(formatVoucherPriceText(voucherPriceFromStored(markup)!)).toBe(
      formatVoucherPriceText(gstDisplayPrice({ actualPrice: 8000, quotedPrice: 10000, gstMode: "MARKUP", gstRate: 18, showGstAmount: true })),
    );
    for (const bad of [
      { ...rest, computed: undefined },
      { ...rest, computed: { ...printed, total: 0 } },
      { ...rest, computed: { ...printed, gst: "x" } },
      { ...rest, computed: printed, gstRate: 28 },
    ]) {
      expect(voucherPriceFromStored(bad)).toBeNull();
    }
    // With an actual price the stored figures are never trusted.
    expect(voucherPriceFromStored({ ...stored, computed: { roomCharges: 1, gst: 1, total: 1 } })).toMatchObject({ gst: 1800, total: 11800 });
  });
  it("legacy records read exactly as before", () => {
    expect(voucherPriceFromStored({ amount: 12500, currency: "INR", inclusiveOfTaxes: true, setAt: new Date() })).toEqual({
      amount: 12500, currency: "INR", inclusiveOfTaxes: true,
    });
  });
});
