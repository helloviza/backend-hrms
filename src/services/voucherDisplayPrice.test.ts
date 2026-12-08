// Display price: the shared formatter and validator, the v2 template row, and
// the adapter's reading of the record (never of extractedJson). The v1 pdfkit
// side is in pdfService.test.ts; the API in routes/vouchers.displayPrice.test.ts.
import { describe, it, expect } from "vitest";
import {
  formatDisplayAmount,
  formatDisplayPrice,
  formatDisplayPriceShort,
  validateDisplayPrice,
} from "@plumtrips/shared/voucher-templates/displayPrice";
import { generateHotelVoucherHTML } from "@plumtrips/shared/voucher-templates/hotelVoucherGenerator";
import { adapterInput, adaptHotel, displayPriceOf } from "./voucherAdapter.js";

describe("formatter", () => {
  it.each([
    [1, "₹1"],
    [999, "₹999"],
    [1000, "₹1,000"],
    [12500, "₹12,500"],
    [123456, "₹1,23,456"],
    [1234567, "₹12,34,567"],
    [9999999.99, "₹99,99,999.99"],
    [12500.5, "₹12,500.50"],
    [0.05, "₹0.05"],
  ])("INR %s → %s (Indian grouping, paise only when present)", (amount, out) => {
    expect(formatDisplayAmount({ amount, currency: "INR" })).toBe(out);
  });

  it.each([
    [{ amount: 1250, currency: "USD" }, "USD 1,250.00"],
    [{ amount: 1234567.5, currency: "EUR" }, "EUR 1,234,567.50"],
    [{ amount: 99.9, currency: "AED" }, "AED 99.90"],
    [{ amount: 100, currency: "THB" }, "THB 100.00"],
    [{ amount: 0.1 + 0.2, currency: "GBP" }, "GBP 0.30"],
  ] as const)("%j → %s (code, standard grouping, 2 decimals)", (p, out) => {
    expect(formatDisplayAmount(p)).toBe(out);
  });

  it("the printed and the short forms", () => {
    expect(formatDisplayPrice({ amount: 12500, currency: "INR", inclusiveOfTaxes: true })).toBe("₹12,500 (inclusive of all taxes)");
    expect(formatDisplayPrice({ amount: 1250, currency: "USD", inclusiveOfTaxes: false })).toBe("USD 1,250.00 (excluding taxes)");
    expect(formatDisplayPriceShort({ amount: 12500, currency: "INR", inclusiveOfTaxes: true })).toBe("₹12,500 (incl. taxes)");
    expect(formatDisplayPriceShort({ amount: 1250, currency: "SGD", inclusiveOfTaxes: false })).toBe("SGD 1,250.00 (excl. taxes)");
  });

  it("plainCurrency (v1 pdfkit, no ₹ glyph): INR keeps Indian grouping, written as a code", () => {
    expect(formatDisplayPrice({ amount: 123456, currency: "INR", inclusiveOfTaxes: true }, { plainCurrency: true })).toBe(
      "INR 1,23,456 (inclusive of all taxes)",
    );
    expect(formatDisplayPrice({ amount: 1250, currency: "USD", inclusiveOfTaxes: true }, { plainCurrency: true })).toBe(
      "USD 1,250.00 (inclusive of all taxes)",
    );
  });
});

describe("validator", () => {
  it("accepts numbers and numeric strings", () => {
    expect(validateDisplayPrice({ amount: 12500, currency: "INR", inclusiveOfTaxes: true })).toEqual({
      ok: true,
      value: { amount: 12500, currency: "INR", inclusiveOfTaxes: true },
    });
    expect(validateDisplayPrice({ amount: " 99.5 ", currency: "USD", inclusiveOfTaxes: false })).toMatchObject({ ok: true, value: { amount: 99.5 } });
  });

  it.each([0, -1, 12.345, "1,000", "1e3", 10_000_000, Infinity, NaN, null, true])("refuses amount %s", (amount) => {
    const r = validateDisplayPrice({ amount, currency: "INR", inclusiveOfTaxes: true });
    expect(r.ok).toBe(false);
    expect((r as any).errors.amount).toBeTruthy();
  });

  it("refuses anything but the listed currencies and a boolean tax flag", () => {
    expect((validateDisplayPrice({ amount: 1, currency: "JPY", inclusiveOfTaxes: true }) as any).errors.currency).toBeTruthy();
    expect((validateDisplayPrice({ amount: 1, currency: "INR", inclusiveOfTaxes: 1 }) as any).errors.inclusiveOfTaxes).toBeTruthy();
    expect(validateDisplayPrice(null).ok).toBe(false);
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
  it("prints a Total Amount row in the summary card when a price is set", async () => {
    const html = await generateHotelVoucherHTML({ ...baseParams, displayPrice: { amount: 12500, currency: "INR", inclusiveOfTaxes: true } });
    expect(html).toContain("Total Amount");
    expect(html).toContain("₹12,500 (inclusive of all taxes)");
    // inside the grey summary card, after Primary Guest
    expect(html.indexOf("Total Amount")).toBeGreaterThan(html.indexOf("Primary Guest"));
    expect(html.indexOf("Total Amount")).toBeLessThan(html.indexOf("Reservation Reference"));
  });

  it("no price → no row, and the HTML is identical to leaving the param out", async () => {
    const without = await generateHotelVoucherHTML(baseParams);
    expect(without).not.toContain("Total Amount");
    expect(await generateHotelVoucherHTML({ ...baseParams, displayPrice: null })).toBe(without);
  });

  it("totalFare still prints nothing (SBT callers pass it)", async () => {
    const html = await generateHotelVoucherHTML({ ...baseParams, totalFare: 45000 });
    expect(html).not.toContain("45,000");
    expect(html).not.toContain("Total Amount");
  });

  it("non-INR prints the code", async () => {
    const html = await generateHotelVoucherHTML({ ...baseParams, displayPrice: { amount: 1250, currency: "USD", inclusiveOfTaxes: false } });
    expect(html).toContain("USD 1,250.00 (excluding taxes)");
  });
});

describe("adapter", () => {
  const ej = {
    type: "hotel",
    booking_info: { booking_id: "BK-1", booking_date: "2026-09-01" },
    hotel_details: { name: "Hotel Lumen" },
    stay_details: { check_in_date: "10 Oct 2026", check_out_date: "12 Oct 2026" },
    room_details: {},
    guest_details: { primary_guest: "Asha Rao" },
    policies: { important_notes: [] },
  };
  const P = { amount: 12500, currency: "INR", inclusiveOfTaxes: true };

  it("takes the price from the record", () => {
    const p = adaptHotel(adapterInput({ docType: "hotel", extractedJson: ej, displayPrice: { ...P, setAt: new Date() } }));
    expect(p.displayPrice).toEqual(P);
  });

  it("never from extractedJson (an edited JSON can't smuggle one in)", () => {
    const p = adaptHotel(adapterInput({ docType: "hotel", extractedJson: { ...ej, displayPrice: P } }));
    expect(p.displayPrice).toBeNull();
  });

  it("for hotel and flight records (a flight ticket prints the fare too), not for another type, and not when malformed", () => {
    expect(displayPriceOf({ docType: "flight", displayPrice: P })).toEqual(displayPriceOf({ docType: "hotel", displayPrice: P }));
    expect(displayPriceOf({ docType: "flight", displayPrice: P })).not.toBeNull();
    expect(displayPriceOf({ docType: "train", displayPrice: P })).toBeNull();
    expect(displayPriceOf({ docType: "hotel", displayPrice: { ...P, currency: "JPY" } })).toBeNull();
    expect(displayPriceOf({ docType: "hotel", displayPrice: { ...P, amount: 0 } })).toBeNull();
    expect(displayPriceOf({ docType: "hotel", displayPrice: null })).toBeNull();
  });
});
