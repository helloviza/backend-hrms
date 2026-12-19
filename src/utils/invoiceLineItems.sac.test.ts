// SAC auto-fill in the invoice line builders. Each row carries
// getSacForLine(row.type, row.rowType, settings): SERVICE_FEE rows the
// agent-fee SAC, every other row its service's SAC, "" when not configured.
// A label only: every other field (amounts, GST) is identical with or
// without settings. Test codes are arbitrary digits, not real SAC values.
import { describe, it, expect } from "vitest";
import { buildLineItemsForBooking, buildCombinedLineItems } from "./invoiceLineItems.js";

const SETTINGS = {
  sacCodes: {
    byServiceType: { FLIGHT: "111111", HOTEL: "222222", VISA: "33333333", GROUP_BOOKING: "444444" },
    serviceFeeSac: "999999",
  },
};

const base = { travelDate: new Date("2026-12-20"), passengers: [{ name: "Asha Rao" }] };
const flightMarkup = {
  ...base, bookingRef: "MB-F1", type: "FLIGHT",
  // supplierCost / markupAmount / diff as the ManualBooking pre-save hook stores them.
  pricing: { gstMode: "ON_MARKUP", gstPercent: 18, actualPrice: 10000, quotedPrice: 11180, supplierCost: 10000, markupAmount: 1180, diff: 1180 },
};
const hotelOnFull = {
  ...base, bookingRef: "MB-H1", type: "HOTEL", returnDate: new Date("2026-12-22"),
  pricing: { gstMode: "ON_FULL", gstPercent: 18, quotedPrice: 5000, grandTotal: 5900 },
};
const visaLoss = {
  ...base, bookingRef: "MB-V1", type: "VISA",
  pricing: { gstMode: "ON_MARKUP", gstPercent: 18, actualPrice: 6000, quotedPrice: 5500 },
};
const groupRows = {
  ...base, bookingRef: "MB-G1", type: "GROUP_BOOKING",
  lineItems: [
    { sNo: 1, itemDescription: "Coach", quantity: 2, quotedRate: 1000, gstAmount: 360, amount: 2360 },
    { sNo: 2, itemDescription: "Lunch", quantity: 10, quotedRate: 200, gstAmount: 100, amount: 2100 },
  ],
};
const groupLegacyRows = {
  ...base, bookingRef: "MB-G2", type: "GROUP_BOOKING",
  lineItems: [{ sNo: 1, itemDescription: "Coach", quantity: 1, rate: 1000, gstAmount: 180, amount: 1180 }],
};

const withoutSac = (lines: any[]) => lines.map(({ sac, ...rest }) => rest);

describe("buildLineItemsForBooking stamps sac on every exit", () => {
  it("ON_MARKUP: COST row → the service SAC, Transaction Fees row → the agent-fee SAC", () => {
    const lines = buildLineItemsForBooking(flightMarkup, SETTINGS);
    expect(lines.map((l) => [l.rowType, l.sac])).toEqual([["COST", "111111"], ["SERVICE_FEE", "999999"]]);
  });

  it("ON_FULL single row → the service SAC (8-digit codes pass through)", () => {
    expect(buildLineItemsForBooking(hotelOnFull, SETTINGS).map((l) => [l.rowType, l.sac])).toEqual([["COST", "222222"]]);
  });

  it("ON_MARKUP no-markup / loss COST row → the service SAC", () => {
    expect(buildLineItemsForBooking(visaLoss, SETTINGS).map((l) => [l.rowType, l.sac])).toEqual([["COST", "33333333"]]);
  });

  it("group-booking rows (two-rate and legacy) → the group type's SAC", () => {
    expect(buildLineItemsForBooking(groupRows, SETTINGS).map((l) => l.sac)).toEqual(["444444", "444444"]);
    expect(buildLineItemsForBooking(groupLegacyRows, SETTINGS).map((l) => l.sac)).toEqual(["444444"]);
  });

  it("a service type with no code → \"\" on its COST row; its fee row still gets the agent-fee SAC", () => {
    const cab = { ...flightMarkup, bookingRef: "MB-C1", type: "CAB" };
    expect(buildLineItemsForBooking(cab, SETTINGS).map((l) => [l.rowType, l.sac])).toEqual([["COST", ""], ["SERVICE_FEE", "999999"]]);
  });
});

describe("buildCombinedLineItems stamps sac on both rows", () => {
  it("single-type group → that type's SAC on COST, agent-fee SAC on Transaction Fees", () => {
    const lines = buildCombinedLineItems([flightMarkup, { ...flightMarkup, bookingRef: "MB-F2" }], SETTINGS);
    expect(lines.map((l) => [l.type, l.rowType, l.sac])).toEqual([["FLIGHT", "COST", "111111"], ["FLIGHT", "SERVICE_FEE", "999999"]]);
  });

  it("DUMMY-merged group (DUMMY_FLIGHT + DUMMY_HOTEL) has no mapping → COST sac \"\" (fee row keeps the agent-fee SAC)", () => {
    const settings = { sacCodes: { ...SETTINGS.sacCodes, byServiceType: { ...SETTINGS.sacCodes.byServiceType, DUMMY_FLIGHT: "555555", DUMMY_HOTEL: "666666" } } };
    const lines = buildCombinedLineItems([
      { ...flightMarkup, bookingRef: "MB-D1", type: "DUMMY_FLIGHT" },
      { ...flightMarkup, bookingRef: "MB-D2", type: "DUMMY_HOTEL" },
    ], settings);
    expect(lines.map((l) => [l.type, l.rowType, l.sac])).toEqual([["DUMMY", "COST", ""], ["DUMMY", "SERVICE_FEE", "999999"]]);
  });

  it("mixed groups each resolve their own SAC", () => {
    const lines = buildCombinedLineItems([flightMarkup, hotelOnFull, visaLoss], SETTINGS);
    expect(lines.map((l) => [l.type, l.rowType, l.sac])).toEqual([
      ["FLIGHT", "COST", "111111"], ["FLIGHT", "SERVICE_FEE", "999999"],
      ["HOTEL", "COST", "222222"],
      ["VISA", "COST", "33333333"],
    ]);
  });
});

describe("unset config and unchanged figures", () => {
  const all = [flightMarkup, hotelOnFull, visaLoss, groupRows, groupLegacyRows];

  it("no settings / empty sacCodes / no sacCodes → sac \"\" everywhere, no crash", () => {
    for (const settings of [undefined, null, {}, { sacCodes: { byServiceType: {}, serviceFeeSac: "" } }] as any[]) {
      const per = all.flatMap((b) => buildLineItemsForBooking(b, settings));
      const combined = buildCombinedLineItems(all, settings);
      expect([...per, ...combined].every((l) => l.sac === "")).toBe(true);
    }
  });

  it("every field except sac is identical with and without settings (amounts, GST, rows)", () => {
    for (const b of all) {
      expect(withoutSac(buildLineItemsForBooking(b, SETTINGS))).toEqual(withoutSac(buildLineItemsForBooking(b)));
    }
    expect(withoutSac(buildCombinedLineItems(all, SETTINGS))).toEqual(withoutSac(buildCombinedLineItems(all)));
  });

  it("the known figures of an ON_MARKUP flight are unchanged", () => {
    const [cost, fee] = buildLineItemsForBooking(flightMarkup, SETTINGS);
    expect([cost.qty, cost.rate, cost.igst, cost.amount]).toEqual([1, 10000, 0, 10000]);
    expect([fee.qty, fee.rate, fee.igst, fee.amount]).toEqual([1, 1000, 180, 1180]);
  });
});
