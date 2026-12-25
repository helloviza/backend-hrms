/**
 * A free-cancellation date already in the past (IST) is never shown as free
 * cancellation — one rule (packages/shared cancellationPolicy.ts) used by the
 * hotel list, details, review, voucher, booking pages and the approvals drawer.
 *
 * The Novotel case (2026-12-19 dry run): TBO's tiers "free, then 100% from
 * 19 Dec 2026"; seen on 20 Dec the review page said "Free cancellation until
 * 18 Dec 2026 23:59" while the list said Non-refundable.
 */
import { describe, it, expect } from "vitest";
import {
  buildCancellationChips,
  currentCancelPolicies,
  freeCancellationOver,
  hotelRefundTag,
  roomRefundableNow,
  tboDateIST,
} from "@plumtrips/shared/voucher-templates/cancellationPolicy";
import { cancellationPolicyLines } from "@plumtrips/shared/voucher-templates/hotelVoucherGenerator";
import { cancelByDate, toHotelSearchResult } from "./approvalSearch/selection.js";

const NOVOTEL = [
  { FromDate: "17-12-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 },
  { FromDate: "19-12-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 },
];
const CHECK_OUT = "2027-01-03";
/** An IST wall-clock time as an instant (the tests run in any time zone). */
const ist = (s: string) => new Date(`${s}+05:30`);
const TODAY = ist("2026-12-20T00:15:00");

describe("the Novotel case: deadline 18 Dec 2026, today 20 Dec", () => {
  it("chips: plain 'Non-refundable', nothing free, no past date", () => {
    const chips = buildCancellationChips(NOVOTEL, { checkOut: CHECK_OUT, now: TODAY });
    expect(chips).toEqual([
      { label: "Non-refundable", tone: "danger", icon: "cross", isFree: false, chargePercentage: 100 },
    ]);
  });

  it("list badge / filter and review tag agree: non-refundable", () => {
    for (const IsRefundable of [true, undefined]) {
      const room = { IsRefundable, CancelPolicies: NOVOTEL };
      expect(roomRefundableNow(room, { checkOut: CHECK_OUT, now: TODAY })).toBe(false);
      expect(hotelRefundTag(IsRefundable ?? null, NOVOTEL, { checkOut: CHECK_OUT, now: TODAY }).status)
        .toBe(IsRefundable ? "non-refundable" : "unknown");
    }
    expect(hotelRefundTag(true, NOVOTEL, { checkOut: CHECK_OUT, now: TODAY }).label).toBe("Non-refundable rate");
  });

  it("voucher (SBT booking made while it was free): 'Non-refundable', not the past date", () => {
    // cancellationPolicyLines reads the real clock, as the voucher does.
    const lines = cancellationPolicyLines({ cancelPolicies: NOVOTEL, checkOut: CHECK_OUT, refundable: true });
    const now = Date.now();
    if (now > ist("2026-12-19T00:00:00").getTime()) {
      expect(lines).toEqual([{ text: "Non-refundable", tone: "danger", kind: "chip" }]);
    }
    expect(JSON.stringify(lines)).not.toContain("18 Dec 2026");
  });

  it("approvals drawer: no cancel-by date, not refundable", () => {
    const room = { IsRefundable: true, CancelPolicies: NOVOTEL, Name: ["Twin"], MealType: "Room_Only", BookingCode: "X!TB!1" };
    expect(cancelByDate(room, TODAY)).toBeNull();
    const card = toHotelSearchResult({
      hotel: { HotelCode: "1", HotelName: "Novotel", Rooms: [room] },
      checkIn: "2027-01-02", checkOut: CHECK_OUT, refFor: (j: number) => `ref-${j}`,
    } as any);
    expect(card.rooms[0]).toMatchObject({ refundable: false, cancelBy: null });
  });
});

describe("before the deadline nothing changes", () => {
  it("18 Dec 20:00 IST: 'Free cancellation until 18 Dec 2026, 23:59 IST' everywhere", () => {
    const now = ist("2026-12-18T20:00:00");
    const chips = buildCancellationChips(NOVOTEL, { checkOut: CHECK_OUT, now });
    expect(chips.map((c) => c.label)).toEqual([
      "Free cancellation until 18 Dec 2026, 23:59 IST",
      "100% cancellation charge from 19 Dec 2026",
    ]);
    expect(hotelRefundTag(true, NOVOTEL, { checkOut: CHECK_OUT, now })).toMatchObject({
      status: "free-until", label: "Free cancellation until 18 Dec 2026, 23:59 IST",
    });
    expect(roomRefundableNow({ IsRefundable: true, CancelPolicies: NOVOTEL }, { now })).toBe(true);
    expect(cancelByDate({ IsRefundable: true, CancelPolicies: NOVOTEL }, now)).toBe("2026-12-19");
  });

  it("no tier in force yet (a lone 100% tier ahead) is not called over", () => {
    const ahead = [{ FromDate: "25-12-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 }];
    expect(freeCancellationOver(ahead, { now: TODAY })).toBe(false);
    expect(roomRefundableNow({ IsRefundable: true, CancelPolicies: ahead }, { now: TODAY })).toBe(true);
    // Unchanged wording for this shape.
    expect(buildCancellationChips(ahead, { checkOut: CHECK_OUT, now: TODAY })[0].label)
      .toBe("Non-refundable · 100% charge from booking date");
  });
});

describe("the boundary is IST, whatever the machine's time zone", () => {
  it("18 Dec 23:59:00 IST is still free; 19 Dec 00:00:01 IST is not", () => {
    expect(tboDateIST("19-12-2026 00:00:00")?.toISOString()).toBe("2026-12-18T18:30:00.000Z");
    const before = ist("2026-12-18T23:59:00");
    const after = ist("2026-12-19T00:00:01");
    expect(freeCancellationOver(NOVOTEL, { now: before })).toBe(false);
    expect(freeCancellationOver(NOVOTEL, { now: after })).toBe(true);
    expect(hotelRefundTag(true, NOVOTEL, { now: before }).status).toBe("free-until");
    expect(hotelRefundTag(true, NOVOTEL, { now: after }).status).toBe("non-refundable");
  });
});

describe("a later slab still ahead is shown instead", () => {
  const SLABS = [
    { FromDate: "10-12-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 },
    { FromDate: "19-12-2026 00:00:00", ChargeType: "Percentage", CancellationCharge: 50 },
    { FromDate: "01-01-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 },
  ];
  it("free tier gone; the 50% slab in force and the 100% slab ahead are shown", () => {
    expect(currentCancelPolicies(SLABS, { checkOut: CHECK_OUT, now: TODAY }).map((p) => p.CancellationCharge)).toEqual([50, 100]);
    const labels = buildCancellationChips(SLABS, { checkOut: CHECK_OUT, now: TODAY }).map((c) => c.label);
    expect(labels).toEqual([
      "50% cancellation charge from 19 Dec 2026 to 31 Dec 2026",
      "100% cancellation charge from 1 Jan 2027",
    ]);
    expect(labels.join(" ")).not.toMatch(/free/i);
    // Part of the price comes back: still refundable, but never "free until".
    expect(roomRefundableNow({ CancelPolicies: SLABS }, { now: TODAY })).toBe(true);
    expect(hotelRefundTag(true, SLABS, { checkOut: CHECK_OUT, now: TODAY }).status).toBe("refundable");
    expect(cancelByDate({ IsRefundable: true, CancelPolicies: SLABS }, TODAY)).toBeNull();
  });
});
