// apps/backend/src/services/sbtRefundExpected.test.ts
//
// Admin → Booking Refunds pre-fill (services/sbtRefundExpected.ts): what TBO
// is expected to refund us, on our cost, at the cancel time —
//   • hotels: the booking's TBO cancellation tier at the cancel time, on net;
//     a room its equal share; non-refundable 0; no tier / no net → no figure;
//   • flights: only when the stored fare rule gives a figure (never a live TBO
//     call); a passenger their share; a leg → no figure.
// All data is fictional.
import { describe, it, expect } from "vitest";
import { hotelExpectedRefund, flightExpectedRefund, EXPECTED_LABEL } from "./sbtRefundExpected.js";

const at = (iso: string) => new Date(iso);
// TBO tiers (dates IST, as TBO sends them): free until 20 Dec, then 50 %, then 100 %.
const TIERS = [
  { FromDate: "01-12-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 },
  { FromDate: "20-12-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 50 },
  { FromDate: "25-12-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 },
];
// Paid 11,800; our net 11,000 (service fee 800 is ours, never TBO's).
const hotel = (extra: Record<string, unknown> = {}) => ({
  totalFare: 11800, netAmount: 11000, rooms: 1, isRefundable: true, refundableFromTbo: true, cancelPolicies: TIERS,
  cancelledAt: at("2026-12-14T06:30:00Z"), ...extra,
});
const rec = (extra: Record<string, unknown> = {}) => ({ kind: "BOOKING", unitKey: "ALL", detectedAt: at("2026-12-14T06:31:00Z"), ...extra });

describe("hotels — the TBO tier at the cancel time, on our net", () => {
  it("free tier → the whole net; 50 % tier → half; 100 % → 0", () => {
    expect(hotelExpectedRefund(rec(), hotel())).toMatchObject({ amount: 11000 });
    expect(hotelExpectedRefund(rec(), hotel({ cancelledAt: at("2026-12-21T06:30:00Z") })).amount).toBe(5500);
    expect(hotelExpectedRefund(rec(), hotel({ cancelledAt: at("2026-12-26T06:30:00Z") })).amount).toBe(0);
  });

  it("uses the cancel time, not today; falls back to when the record found it", () => {
    // Cancelled in the free window: still the whole net when read later.
    expect(hotelExpectedRefund(rec(), hotel()).amount).toBe(11000);
    expect(hotelExpectedRefund(rec({ detectedAt: at("2026-12-21T06:30:00Z") }), hotel({ cancelledAt: undefined })).amount).toBe(5500);
  });

  it("one room of two → its equal share", () => {
    const r = hotelExpectedRefund(rec({ kind: "ROOM", unitKey: "r:2" }), hotel({ rooms: 2 }));
    expect(r.amount).toBe(5500);
    expect(r.basis).toMatch(/room share 1\/2/);
  });

  it("non-refundable → 0; no net or no tier → no figure (the field stays empty)", () => {
    expect(hotelExpectedRefund(rec(), hotel({ isRefundable: false, refundableFromTbo: true })).amount).toBe(0);
    expect(hotelExpectedRefund(rec(), hotel({ netAmount: undefined })).amount).toBeNull();
    expect(hotelExpectedRefund(rec(), hotel({ cancelPolicies: [] })).amount).toBeNull();
  });
});

const CORPORATE_99 = [[
  { JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "0", To: "3", Unit: "HOURS", Details: "Non Refundable" },
  { JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "3", To: "", Unit: "HOURS", Details: "INR 99.00" },
]];
const adult = (fare: number) => ({ paxType: "adult", firstName: "Test", lastName: "Traveller", fare: { BaseFare: fare, Tax: 0 } });
// Paid 10,805; net 10,737.58 → service fee 67.42 (ours).
const flight = (extra: Record<string, unknown> = {}) => ({
  bookingId: "91000001", pnr: "TST001", ticketingStatus: "TICKETED", isLCC: true,
  totalFare: 10805, netAmount: 10737.58, extras: 0, departureTime: "2026-12-28T19:05:00", origin: { code: "BLR" },
  passengers: [adult(10805)], raw: { MiniFareRules: CORPORATE_99 }, cancelledAt: at("2026-12-13T06:30:00Z"), ...extra,
});

describe("flights — only where the stored fare rule gives a figure", () => {
  it("₹99 + GST off our net: 10,737.58 − 116.82 = 10,620.76", async () => {
    const r = await flightExpectedRefund(rec(), flight());
    expect(r.amount).toBe(10620.76);
    expect(r.basis).toMatch(/Fare rule at cancel time/);
  });

  it("one passenger of two → their fare share", async () => {
    const r = await flightExpectedRefund(rec({ kind: "PASSENGER", paxIndex: 1 }), flight({ passengers: [adult(7000), adult(3000)] }));
    // Two passengers: ₹99 + GST each → 10,737.58 − 233.64 = 10,503.94; passenger 2 is 30 %.
    expect(r.amount).toBe(3151.18);
  });

  it("no figure: no rule, a percentage rule, a leg, inside the non-refundable window", async () => {
    expect((await flightExpectedRefund(rec(), flight({ raw: {} }))).amount).toBeNull();
    const pct = [[{ JourneyPoints: "BLR-DEL", Type: "Cancellation", From: "0", To: "", Unit: "HOURS", Details: "10% of booking fee" }]];
    expect((await flightExpectedRefund(rec(), flight({ raw: { MiniFareRules: pct } }))).amount).toBeNull();
    expect((await flightExpectedRefund(rec({ kind: "SEGMENT" }), flight())).amount).toBeNull();
    expect((await flightExpectedRefund(rec(), flight({ cancelledAt: at("2026-12-28T12:00:00Z") }))).amount).toBeNull();
  });

  it("the label says it is an expectation", () => {
    expect(EXPECTED_LABEL).toBe("expected — check against TBO credit note");
  });
});
