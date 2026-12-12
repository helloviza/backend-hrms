// apps/backend/src/services/sbtFlightCancel.test.ts
//
// SBT flight cancellation figures (services/sbtFlightCancel.ts), pure parts:
//   • fare-rule bands (flat MiniFareRules and structured FareRules with a fee
//     per passenger type): the band for the hours left before departure, per
//     passenger per journey; ₹99 corporate gives ₹99 a head, never ₹3,000;
//   • departure times read in the departure airport's own zone;
//   • the preview order: TBO's live charge → stored rules → GetBookingDetails
//     rules → no number; figures shown openly: fare paid − airline charge −
//     Plumtrips service fee (our margin) = refund;
//   • settlement: TBO's RefundedAmount (cost basis), only once TBO completes.
// All data is fictional.
import { describe, it, expect } from "vitest";
import {
  parseFeeDetail, bandsFor, bandsFromFareRules, estimateFromBands, hoursBeforeDeparture, flightCancelPreview,
  ticketSettlements, withStatusReply, settlementState, settlementFigures, serviceFeeOf, bookingBands,
  NO_FIGURE_TEXT, NON_REFUNDABLE_TEXT, SERVICE_FEE_LABEL,
} from "./sbtFlightCancel.js";

const NOW = new Date("2026-12-13T06:30:00.000Z"); // 13 Dec 12:00 IST
const DEP = "2026-12-28T19:05:00"; // 15 days ahead, local time, no zone (as TBO sends it)
const BLR = { code: "BLR", city: "Bengaluru" };

// A corporate LCC fare: 0–3 h not allowed, 3 h and above ₹99 a passenger.
const CORPORATE_99 = [[
  { JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "0", To: "3", Unit: "HOURS", Details: "Non Refundable" },
  { JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "3", To: "", Unit: "HOURS", Details: "INR 99.00" },
  { JourneyPoints: "BLR-DEL", Type: "Reissue", From: "0", To: "3", Unit: "HOURS", Details: "Not Allowed" },
  { JourneyPoints: "BLR-DEL", Type: "Reissue", From: "3", To: "", Unit: "HOURS", Details: "INR 250" },
]];
// The same fare as TBO's structured FareRules (per passenger type, ISO windows).
const STRUCTURED_99 = [{
  Origin: "BLR", Destination: "DEL", FareRuleDetail: "",
  MiniFarRules: { Rules: [
    { Type: 0, FromDuration: "PT0H", ToDuration: "PT3H", PaxPenalties: [{ PassengerType: 1, AirlineFee: null, Currency: "INR" }] },
    { Type: 0, FromDuration: "PT3H", ToDuration: null, PaxPenalties: [
      { PassengerType: 1, AirlineFee: 99, Currency: "INR" }, { PassengerType: 2, AirlineFee: 99, Currency: "INR" },
      { PassengerType: 3, AirlineFee: 0, Currency: "INR" },
    ] },
  ] },
}];
const adult = { paxType: "adult", firstName: "Test", lastName: "Traveller" };
const infant = { ...adult, paxType: "infant" };
// Paid 10,805; our net 10,737.58 → Plumtrips service fee 67.42.
const booking = (extra: Record<string, unknown> = {}) => ({
  bookingId: "91000001", pnr: "TST001", ticketingStatus: "TICKETED", isLCC: true,
  totalFare: 10805, netAmount: 10737.58, extras: 0, departureTime: DEP, origin: BLR,
  passengers: [adult], raw: { MiniFareRules: CORPORATE_99 }, ...extra,
});
const none = { liveCharges: null, bookingDetails: null };

describe("fare-rule fees", () => {
  it("reads TBO's Details values", () => {
    expect(parseFeeDetail("INR 99.00")).toEqual({ kind: "amount", amount: 99 });
    expect(parseFeeDetail("INR 3,500")).toEqual({ kind: "amount", amount: 3500 });
    expect(parseFeeDetail("Free")).toEqual({ kind: "amount", amount: 0 });
    expect(parseFeeDetail("10% of booking fee")).toEqual({ kind: "percent", pct: 10 });
    expect(parseFeeDetail("100%")).toEqual({ kind: "none" });
    expect(parseFeeDetail("Non Refundable")).toEqual({ kind: "none" });
    expect(parseFeeDetail("Not Allowed")).toEqual({ kind: "none" });
    expect(parseFeeDetail("USD 50")).toEqual({ kind: "unknown" });
  });

  it("ignores TBO's all-blank placeholder rule", () => {
    expect(bandsFor([[{ JourneyPoints: "", Type: "", From: "", To: "", Unit: "", Details: "" }]], "Cancellation")).toEqual([]);
  });

  it("reads structured FareRules (per passenger type, ISO windows)", () => {
    const b = bandsFromFareRules(STRUCTURED_99, "Cancellation");
    expect(b).toHaveLength(2);
    expect(b[1]).toMatchObject({ journey: "BLR-DEL", fromH: 3, toH: null, paxFees: { 1: { kind: "amount", amount: 99 }, 3: { kind: "amount", amount: 0 } } });
    expect(b[1].text).toContain("Adult INR 99.00");
  });
});

describe("departure time in the departure airport's zone", () => {
  it("BLR is IST, DXB is UTC+4, LHR is GMT in December", () => {
    expect(hoursBeforeDeparture("2026-12-13T14:00:00", { code: "BLR" }, NOW)).toBeCloseTo(2, 5);
    expect(hoursBeforeDeparture("2026-12-13T14:00:00", { code: "DXB" }, NOW)).toBeCloseTo(3.5, 5);
    expect(hoursBeforeDeparture("2026-12-13T14:00:00", { code: "LHR" }, NOW)).toBeCloseTo(7.5, 5);
  });

  it("a time with its own offset is taken as is; an unknown airport gives no hours (no guess)", () => {
    expect(hoursBeforeDeparture("2026-12-13T14:00:00+04:00", { code: "XQX" }, NOW)).toBeCloseTo(3.5, 5);
    expect(hoursBeforeDeparture("2026-12-13T14:00:00", { code: "XQX" }, NOW)).toBeNull();
  });

  it("the band follows the airport zone: 14:00 Dubai is 3.5 h away (₹99), 14:00 Bengaluru is 2 h (not allowed)", () => {
    const bands = bandsFor([[
      { JourneyPoints: "DXB-BOM", Type: "Cancellation", From: "0", To: "3", Unit: "HOURS", Details: "Non Refundable" },
      { JourneyPoints: "DXB-BOM", Type: "Cancellation", From: "3", To: "", Unit: "HOURS", Details: "INR 99" },
    ]], "Cancellation");
    const at = (code: string) => estimateFromBands({ bands, departureTime: "2026-12-13T14:00:00", origin: { code }, passengers: [adult], now: NOW });
    expect(at("DXB")).toMatchObject({ kind: "AMOUNT", charge: 99 });
    expect(at("BLR")).toMatchObject({ kind: "NOT_ALLOWED" });
  });
});

describe("estimateFromBands", () => {
  const est = (over: Record<string, unknown> = {}) => estimateFromBands({
    bands: bandsFor(CORPORATE_99, "Cancellation"), departureTime: DEP, origin: BLR, passengers: [adult], now: NOW, ...over,
  } as any);

  it("corporate fare: ₹99 a passenger for 3 hours and above", () => {
    expect(est()).toMatchObject({ kind: "AMOUNT", charge: 99 });
    expect(est({ passengers: [adult, { ...adult, paxType: "child" }] })).toMatchObject({ kind: "AMOUNT", charge: 198 });
  });

  it("each journey's band is added (per passenger per sector)", () => {
    const twoJourneys = [CORPORATE_99[0], [
      { JourneyPoints: "DEL-BLR", Type: "Cancellation", From: "0", To: "2", Unit: "DAYS", Details: "INR 3000" },
      { JourneyPoints: "DEL-BLR", Type: "Cancellation", From: "2", To: "", Unit: "DAYS", Details: "INR 1500" },
    ]];
    expect(est({ bands: bandsFor(twoJourneys, "Cancellation"), passengers: [adult, adult] })).toMatchObject({ kind: "AMOUNT", charge: 3198 });
  });

  it("flat rules: no number for a percentage or an infant; structured rules price the infant", () => {
    const pct = bandsFor([[{ JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "0", To: "", Unit: "HOURS", Details: "10% of booking fee" }]], "Cancellation");
    expect(est({ bands: pct })).toMatchObject({ kind: "NONE", ruleText: expect.stringContaining("10% of booking fee") });
    expect(est({ passengers: [adult, infant] })).toMatchObject({ kind: "NONE", ruleText: expect.stringContaining("INR 99.00") });
    expect(est({ bands: bandsFromFareRules(STRUCTURED_99, "Cancellation"), passengers: [adult, infant] })).toMatchObject({ kind: "AMOUNT", charge: 99 });
    expect(est({ bands: [] })).toEqual({ kind: "NONE", reason: "no fare rule data" });
  });
});

describe("serviceFeeOf — our margin, non-refundable", () => {
  it("paid − net (add-ons excluded); 0 when the net is unknown", () => {
    expect(serviceFeeOf(booking())).toBe(67.42);
    expect(serviceFeeOf(booking({ extras: 500, totalFare: 11305 }))).toBe(67.42);
    expect(serviceFeeOf(booking({ netAmount: undefined }))).toBe(0);
    expect(serviceFeeOf(booking({ netAmount: undefined, marginAmount: 250 }))).toBe(250);
  });
});

describe("flightCancelPreview — live charge, else fare rules, else no number", () => {
  it("corporate fare ₹99: ₹99 + GST (₹116.82) deducted, the refund worked out from it, never ₹3,000", async () => {
    const p = await flightCancelPreview(booking(), { now: NOW, liveCharges: async () => ({ ok: false }), bookingDetails: null });
    expect(p).toMatchObject({
      chargeSource: "FARE_RULES", farePaid: 10805, airlineFee: 99, airlineFeeGst: 17.82, cancellationCharge: 116.82,
      serviceFee: 67.42, serviceFeeLabel: SERVICE_FEE_LABEL, refundAmount: 10620.76, gstExtra: true,
    });
    expect(p.policyText).toMatch(/final amount as confirmed by the airline/);
    expect(p.cancellationCharge).not.toBe(3000);
  });

  it("TBO's live quote comes first; its RefundAmount is on cost, like the settlement", async () => {
    const withRefund = await flightCancelPreview(booking(), { now: NOW, liveCharges: async () => ({ ok: true, cancellationCharge: 99, refundAmount: 10600, currency: "INR" }) });
    expect(withRefund).toMatchObject({ chargeSource: "SUPPLIER", refundAmount: 10600, cancellationCharge: 137.58, serviceFee: 67.42 });
    // The lines add up: paid = airline + service fee + refund.
    expect(withRefund.cancellationCharge! + withRefund.serviceFee + withRefund.refundAmount!).toBeCloseTo(10805, 2);
    const chargeOnly = await flightCancelPreview(booking(), { now: NOW, liveCharges: async () => ({ ok: true, cancellationCharge: 412 }) });
    expect(chargeOnly).toMatchObject({ chargeSource: "SUPPLIER", cancellationCharge: 412, refundAmount: 10325.58 });
  });

  it("no stored rules → TBO GetBookingDetails rules (read-only), cached on the booking", async () => {
    let calls = 0;
    const details = async () => { calls++; return { Response: { FlightItinerary: { FareRules: STRUCTURED_99 } } }; };
    const p = await flightCancelPreview(booking({ raw: {} }), { now: NOW, liveCharges: null, bookingDetails: details });
    expect(p).toMatchObject({ chargeSource: "FARE_RULES", airlineFee: 99, cancellationCharge: 116.82 });
    expect(calls).toBe(1);
    // A booking that already carries fetched rules (even none) is not asked again within a day.
    const cached = booking({ raw: {}, cancelRules: { fetchedAt: new Date(NOW.getTime() - 3600_000), miniFareRules: [], fareRules: [] } });
    expect((await flightCancelPreview(cached, { now: NOW, liveCharges: null, bookingDetails: details })).chargeSource).toBe("NONE");
    expect(calls).toBe(1);
    expect(bookingBands({ raw: {}, cancelRules: { miniFareRules: CORPORATE_99 } }, "Cancellation")).toHaveLength(2);
  });

  it("no live quote and no fare-rule data anywhere → no number, the fare-rules sentence", async () => {
    for (const isLCC of [true, false]) {
      const p = await flightCancelPreview(booking({ raw: {}, isLCC }), { now: NOW, liveCharges: null, bookingDetails: async () => ({ Response: { FlightItinerary: {} } }) });
      expect(p).toMatchObject({ chargeSource: "NONE", cancellationCharge: null, refundAmount: null, serviceFee: 67.42, policyText: NO_FIGURE_TEXT });
    }
  });

  it("a non-refundable fare says so and invents no figure", async () => {
    const p = await flightCancelPreview(booking({ isRefundable: false }), { now: NOW, ...none });
    expect(p).toMatchObject({ chargeSource: "NON_REFUNDABLE", isRefundable: false, cancellationCharge: null, policyText: NON_REFUNDABLE_TEXT });
  });

  it("test, demo and unticketed bookings never ask TBO", async () => {
    let asked = 0;
    const live = async () => { asked++; return { ok: true, cancellationCharge: 1 }; };
    const details = async () => { asked++; return {}; };
    for (const extra of [{ testSimulated: true }, { isDemo: true }, { ticketingStatus: "PENDING" }, { bookingId: "0" }]) {
      await flightCancelPreview(booking({ ...extra, raw: {} }), { now: NOW, liveCharges: live, bookingDetails: details });
    }
    expect(asked).toBe(0);
  });
});

describe("settlement from TBO's figures (cost basis)", () => {
  const completed = { ChangeRequestId: 501, TicketId: 9001, ChangeRequestStatus: 4, CancellationCharge: 99, RefundedAmount: 10620.58, ServiceTaxOnRAF: 18, CreditNoteNo: "CN/TEST/1" };

  it("refund = TBO's RefundedAmount; the service fee is kept; the lines add up", () => {
    expect(settlementState(ticketSettlements([completed]))).toBe("SETTLED");
    const f = settlementFigures({ paid: 10805, serviceFee: 67.42, supplierRefunded: 10620.58, fee: 0 });
    expect(f).toEqual({ refund: 10620.58, airlineCharge: 117 });
    // Never more than paid − service fee; never below zero.
    expect(settlementFigures({ paid: 10805, serviceFee: 67.42, supplierRefunded: 20000, fee: 0 }).refund).toBe(10737.58);
    expect(settlementFigures({ paid: 5000, serviceFee: 50, supplierRefunded: 0, fee: 0 })).toEqual({ refund: 0, airlineCharge: 4950 });
  });

  it("a pending TBO result stays PENDING (nothing is refunded on an estimate)", () => {
    const pending = ticketSettlements([{ ChangeRequestId: 502, TicketId: 9002, ChangeRequestStatus: 1 }]);
    expect(settlementState(pending)).toBe("PENDING");
    expect(settlementState(ticketSettlements([completed, { ChangeRequestId: 503, ChangeRequestStatus: 7 }]))).toBe("PENDING");
    const done = withStatusReply(pending[0], { ResponseStatus: 1, ChangeRequestStatus: 4, CancellationCharge: 99, RefundedAmount: 10620, ServiceTaxOnRAF: 18 });
    expect(settlementState([done])).toBe("SETTLED");
    expect(withStatusReply(pending[0], { Response: { ResponseStatus: 2 } })).toEqual(pending[0]);
  });

  it("completed without a RefundedAmount is not settled", () => {
    expect(settlementState(ticketSettlements([{ ChangeRequestId: 505, ChangeRequestStatus: 4, CancellationCharge: 99 }]))).toBe("PENDING");
  });

  it("rejected → REJECTED; no change request to follow → NEEDS_OPS", () => {
    expect(settlementState(ticketSettlements([{ ChangeRequestId: 504, ChangeRequestStatus: 5 }]))).toBe("REJECTED");
    expect(settlementState([])).toBe("NEEDS_OPS");
    expect(settlementState(ticketSettlements([{ ChangeRequestStatus: 1 }]))).toBe("NEEDS_OPS");
  });
});
