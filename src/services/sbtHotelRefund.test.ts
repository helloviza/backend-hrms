// SBT hotel refund status: three states from TBO only, and the voucher wording
// for each — "Free cancellation until <date>" only from a TBO free window,
// "Non-refundable" only when TBO said so, otherwise "Cancellation as per hotel
// policy" with no promise. Fictional names and bookings throughout.
import { describe, it, expect } from "vitest";
import {
  hotelBookingRefundable,
  hotelCancelNow,
  HOTEL_CANCEL_UNKNOWN_TEXT,
  tboIstDate,
  tboRoomRefundable,
} from "./sbtHotelRefund.js";
import { customerHotelBooking } from "./sbtQuote.js";
import { toCustomerSafeHotel } from "../utils/customerSafeBooking.js";
import { cancelPoliciesRefundable } from "@plumtrips/shared/voucher-templates/cancellationPolicy";
import {
  cancellationPolicyLines,
  generateHotelVoucherHTML,
  HOTEL_NON_REFUNDABLE_TEXT,
  HOTEL_POLICY_UNSTATED_TEXT,
  type HotelVoucherParams,
} from "@plumtrips/shared/voucher-templates/hotelVoucherGenerator";
import { generateHotelVoucherRedesignHTML } from "@plumtrips/shared/voucher-templates/hotelVoucherRedesign";

const FREE_UNTIL_8_MAR = [
  { FromDate: "01-03-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 },
  { FromDate: "09-03-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 },
];
const FULL_CHARGE = [{ FromDate: "01-03-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 }];
const PARTIAL = [{ FromDate: "01-03-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 50 }];
const FIXED_ONLY = [{ FromDate: "01-03-2027 00:00:00", ChargeType: "Fixed", CancellationCharge: 2500 }];

describe("cancelPoliciesRefundable — what TBO's tiers say", () => {
  it.each([
    ["a free tier", FREE_UNTIL_8_MAR, true],
    ["a partial % charge", PARTIAL, true],
    ["every tier 100%", FULL_CHARGE, false],
    ["fixed amounts only (full price or not is unstated)", FIXED_ONLY, null],
    ["no tiers", [], null],
    ["tiers without a charge", [{ FromDate: "01-03-2027 00:00:00" }], null],
  ] as const)("%s → %s", (_label, tiers, expected) => {
    expect(cancelPoliciesRefundable(tiers as any)).toBe(expected);
  });
  it("numeric ChargeType 2 is a percentage (GetBookingDetail)", () => {
    expect(cancelPoliciesRefundable([{ FromDate: "01-03-2027", ChargeType: 2, CancellationCharge: 100 }])).toBe(false);
  });
});

describe("tboRoomRefundable — one TBO room", () => {
  it("IsRefundable wins over the tiers", () => {
    expect(tboRoomRefundable({ IsRefundable: false, CancelPolicies: FREE_UNTIL_8_MAR })).toBe(false);
    expect(tboRoomRefundable({ IsRefundable: true, CancelPolicies: FULL_CHARGE })).toBe(true);
  });
  it("no IsRefundable → the tiers; GetBookingDetail's 'Charge' key is read too", () => {
    expect(tboRoomRefundable({ CancelPolicies: FREE_UNTIL_8_MAR })).toBe(true);
    expect(tboRoomRefundable({ CancellationPolicies: [{ FromDate: "01-03-2027", ChargeType: 2, Charge: 100 }] })).toBe(false);
  });
  it("nothing stated → null", () => {
    expect(tboRoomRefundable({})).toBeNull();
    expect(tboRoomRefundable(null)).toBeNull();
  });
});

describe("hotelBookingRefundable — a saved booking", () => {
  it("saved since the fix (refundableFromTbo): the stored value, null stays null", () => {
    expect(hotelBookingRefundable({ refundableFromTbo: true, isRefundable: true })).toBe(true);
    expect(hotelBookingRefundable({ refundableFromTbo: true, isRefundable: false })).toBe(false);
    expect(hotelBookingRefundable({ refundableFromTbo: true, isRefundable: null, cancelPolicies: FREE_UNTIL_8_MAR })).toBeNull();
  });
  it("older booking: its stored flag (the browser's guess) is ignored", () => {
    expect(hotelBookingRefundable({ isRefundable: true })).toBeNull();
    expect(hotelBookingRefundable({ isRefundable: false })).toBeNull();
  });
  it("older booking: GetBookingDetail rooms first, then the stored TBO tiers", () => {
    expect(hotelBookingRefundable({ isRefundable: true, cancelPolicies: FULL_CHARGE })).toBe(false);
    expect(hotelBookingRefundable({ isRefundable: false, cancelPolicies: FREE_UNTIL_8_MAR })).toBe(true);
    expect(hotelBookingRefundable({ bookingDetailRaw: { HotelRoomsDetails: [{ IsRefundable: false }] }, cancelPolicies: FREE_UNTIL_8_MAR })).toBe(false);
    expect(hotelBookingRefundable({ bookingDetailRaw: { Rooms: [{ IsRefundable: true }] } })).toBe(true);
  });
  it("rooms that disagree are not a statement → falls back to the tiers", () => {
    const detail = { HotelRoomsDetails: [{ IsRefundable: true }, { IsRefundable: false }] };
    expect(hotelBookingRefundable({ bookingDetailRaw: detail })).toBeNull();
    expect(hotelBookingRefundable({ bookingDetailRaw: detail, cancelPolicies: FULL_CHARGE })).toBe(false);
  });
});

describe("customer copies carry the resolved status", () => {
  const oldGuess = { _id: "b1", hotelName: "Hotel Saffron Court", isRefundable: true, cancelPolicies: [], netAmount: 8000, totalFare: 9000 };
  it("customerHotelBooking: older 'true' with no TBO data → null; the marker is not sent", () => {
    const out = customerHotelBooking({ ...oldGuess, refundableFromTbo: undefined });
    expect(out.isRefundable).toBeNull();
    expect(customerHotelBooking({ ...oldGuess, refundableFromTbo: true, isRefundable: false })).not.toHaveProperty("refundableFromTbo");
  });
  it("toCustomerSafeHotel (My Space, billing) uses the same rule", () => {
    expect(toCustomerSafeHotel(oldGuess).isRefundable).toBeNull();
    expect(toCustomerSafeHotel({ ...oldGuess, cancelPolicies: FULL_CHARGE }).isRefundable).toBe(false);
  });
});

/* ── voucher wording ── */
const voucher = (refundable: boolean | null, cancelPolicies: any[]): HotelVoucherParams => ({
  hotelName: "Hotel Saffron Court",
  hotelAddress: "12 Lake Road, Udaipur",
  checkIn: "2027-03-10",
  checkOut: "2027-03-12",
  roomName: "Deluxe Room",
  bookingId: "5550101",
  confirmationNo: "CNF-SAMPLE-01",
  bookingRefNo: "REF-SAMPLE-01",
  invoiceNumber: "",
  guestFirstName: "Nandini",
  leadGuestName: "Ms Nandini Rao",
  inclusions: [],
  cancelPolicies,
  displayVoucherStatus: "CONFIRMED",
  totalFare: 11200,
  qrUrl: "https://example.test/booking/5550101",
  reconciled: true,
  showPrintButton: false,
  refundable,
});

const cases = [
  {
    name: "refundable with a free window",
    params: voucher(true, FREE_UNTIL_8_MAR),
    has: ["Free cancellation until 8 Mar 2027, 23:59 IST"],
    not: [HOTEL_NON_REFUNDABLE_TEXT, HOTEL_POLICY_UNSTATED_TEXT, "Free cancellation available"],
  },
  {
    name: "non-refundable (TBO said so)",
    params: voucher(false, FULL_CHARGE),
    has: [HOTEL_NON_REFUNDABLE_TEXT],
    not: ["Free cancellation", HOTEL_POLICY_UNSTATED_TEXT],
  },
  {
    name: "unknown (TBO said nothing)",
    params: voucher(null, []),
    has: [HOTEL_POLICY_UNSTATED_TEXT],
    not: ["Free cancellation", HOTEL_NON_REFUNDABLE_TEXT],
  },
];

describe("cancellationPolicyLines — SBT voucher lines", () => {
  it.each(cases)("$name", ({ params, has, not }) => {
    const text = (cancellationPolicyLines(params) ?? []).map((l) => l.text).join(" | ");
    for (const s of has) expect(text).toContain(s);
    for (const s of not) expect(text).not.toContain(s);
  });
  it("unknown refundability no longer reads as 'Free cancellation available' when the tiers are unreadable", () => {
    const text = (cancellationPolicyLines(voucher(null, [{ ChargeType: "Percentage" }])) ?? []).map((l) => l.text);
    expect(text).toEqual([HOTEL_POLICY_UNSTATED_TEXT]);
  });
  it("refundable without readable tiers makes no promise either", () => {
    const text = (cancellationPolicyLines(voucher(true, [])) ?? []).map((l) => l.text);
    expect(text).toEqual([HOTEL_POLICY_UNSTATED_TEXT]);
  });
});

describe("rendered vouchers (SBT generator and v3 redesign)", () => {
  it.each(cases)("$name — SBT voucher", async ({ params, has, not }) => {
    const html = await generateHotelVoucherHTML(params);
    expect(html).toContain("Cancellation Policy");
    for (const s of has) expect(html).toContain(s);
    for (const s of not) expect(html).not.toContain(s);
  });
  // v3 is /admin/vouchers only today (default source "extracted"); given an SBT booking it words it the same.
  it.each(cases)("$name — v3 design", async ({ params, has, not }) => {
    const html = await generateHotelVoucherRedesignHTML({ ...params, source: "sbt" });
    for (const s of has) expect(html).toContain(s);
    for (const s of not) expect(html).not.toContain(s);
  });
});

/* ── hotelCancelNow — what cancelling now costs (cancel preview, date-change dialog) ── */
describe("hotelCancelNow", () => {
  const booking = (cancelPolicies: any[], extra: Record<string, unknown> = {}) =>
    ({ hotelName: "Hotel Lotus Bay", totalFare: 10000, cancelPolicies, refundableFromTbo: true, isRefundable: null, ...extra });
  const at = (iso: string) => new Date(iso);

  it("a free tier covering now → free, with the window's end; full refund", () => {
    const t = hotelCancelNow(booking(FREE_UNTIL_8_MAR, { isRefundable: true }), at("2027-03-05T06:00:00Z"));
    expect(t.status).toBe("free");
    expect(t.isFreeCancel).toBe(true);
    expect(t.refundAmount).toBe(10000);
    expect(t.policyApplied).toMatch(/^Free cancellation until 8 Mar 2027/);
    expect(t.freeUntil).toBe("2027-03-08T18:29:59.000Z"); // 8 Mar 23:59:59 IST
  });

  it("after the free window → the actual tier charge, never 'free'", () => {
    const t = hotelCancelNow(booking(FREE_UNTIL_8_MAR, { isRefundable: true }), at("2027-03-09T06:00:00Z"));
    expect(t).toMatchObject({ status: "charge", isFreeCancel: false, chargePercent: 100, cancellationCharge: 10000, refundAmount: 0 });
  });

  it("tier dates are India time: 30 min into 9 Mar IST is already charged", () => {
    expect(tboIstDate("09-03-2027 00:00:00")?.toISOString()).toBe("2027-03-08T18:30:00.000Z");
    expect(hotelCancelNow(booking(FREE_UNTIL_8_MAR), at("2027-03-08T19:00:00Z")).status).toBe("charge");
  });

  it("a partial % tier → that charge and the refund", () => {
    const t = hotelCancelNow(booking(PARTIAL), at("2027-03-05T06:00:00Z"));
    expect(t).toMatchObject({ status: "charge", chargePercent: 50, cancellationCharge: 5000, refundAmount: 5000 });
  });

  it("a fixed tier → the amount, no percent", () => {
    const t = hotelCancelNow(booking(FIXED_ONLY), at("2027-03-05T06:00:00Z"));
    expect(t).toMatchObject({ status: "charge", chargePercent: null, cancellationCharge: 2500, refundAmount: 7500 });
  });

  it("no tiers → 'as per hotel policy', no figures, never free", () => {
    const t = hotelCancelNow(booking([]), at("2027-03-05T06:00:00Z"));
    expect(t).toMatchObject({ status: "unknown", isFreeCancel: false, cancellationCharge: null, refundAmount: null });
    expect(t.policyApplied).toBe(HOTEL_CANCEL_UNKNOWN_TEXT);
    expect(t.policyApplied).not.toMatch(/free/i);
  });

  it("now before the first tier → unknown, not free", () => {
    expect(hotelCancelNow(booking(FREE_UNTIL_8_MAR), at("2027-02-01T06:00:00Z")).status).toBe("unknown");
  });

  it("TBO said non-refundable → no refund", () => {
    const t = hotelCancelNow(booking([], { isRefundable: false }), at("2027-03-05T06:00:00Z"));
    expect(t).toMatchObject({ status: "non-refundable", cancellationCharge: 10000, refundAmount: 0 });
  });

  it("an older booking's stored 'refundable' guess does not make it free", () => {
    const t = hotelCancelNow({ totalFare: 10000, isRefundable: true, cancelPolicies: [] }, at("2027-03-05T06:00:00Z"));
    expect(t.status).toBe("unknown");
  });
});
