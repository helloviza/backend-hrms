// Parity: the voucher GST calculation (@plumtrips/shared computeVoucherGst)
// against the Manual Bookings save hook — the figures a REAL ManualBooking
// document ends up with after .save(), not a copy of its formula. Same
// inputs → the same paise, rounding quirks included.
//
// Real in-memory mongod (as ManualBooking.legs.test.ts): the thing compared
// is a pre("save") hook, which a literal fixture would never run.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose, { Types } from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import ManualBooking from "../models/ManualBooking.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { computeVoucherGst, type VoucherGstMode, type VoucherGstRate } from "@plumtrips/shared/voucher-templates/voucherGst";

let mongod: MongoMemoryServer;
const customerId = new Types.ObjectId();
const userId = new Types.ObjectId();

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("voucher-gst-parity"));
  await CustomerWorkspace.create({ customerId: String(customerId), name: "Parity Test Co" });
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

/** Save a booking (HOTEL unless said) and return the pricing the hook wrote. */
async function savedPricing(
  actual: number,
  quoted: number,
  mode: VoucherGstMode,
  rate: VoucherGstRate,
  type: "HOTEL" | "FLIGHT" | "DUMMY_FLIGHT" = "HOTEL",
) {
  const doc = await ManualBooking.create({
    workspaceId: customerId,
    bookedBy: userId,
    type,
    supplierName: "Parity Supplier",
    givenBy: "Ops",
    travelDate: new Date("2026-12-20T00:00:00.000Z"),
    passengers: [{ name: "Asha Rao", type: "ADULT" }],
    pricing: { actualPrice: actual, quotedPrice: quoted, gstMode: mode === "MARKUP" ? "ON_MARKUP" : "ON_FULL", gstPercent: rate },
  });
  const fresh: any = await ManualBooking.findById(doc._id).lean();
  return fresh.pricing;
}

// [actual, quoted, mode, rate, what the case is about]
const CASES: [number, number, VoucherGstMode, VoucherGstRate, string][] = [
  [8000, 10000, "MARKUP", 18, "the audit example: 305.08 inside, total 10000"],
  [8000, 10000, "FULL", 18, "the audit example: 1800 on top, total 11800"],
  [1, 10000, "FULL", 18, "Full Amount ignores the cost: 1800 / 11800"],
  [10000, 9000, "MARKUP", 18, "loss in markup mode: GST 0"],
  [9000, 9000, "MARKUP", 18, "no markup: GST 0"],
  [10000, 9000, "FULL", 18, "loss in full mode: GST still on the quoted price"],
  [1000, 1234.75, "FULL", 18, "222.255 → 222.25 (toFixed, not half-up)"],
  [1, 10.25, "FULL", 18, "1.845 → 1.84"],
  [1, 1.25, "FULL", 18, "0.225 → 0.23"],
  [1, 5555.25, "FULL", 18, "999.945 → 999.95"],
  [100.1, 100.3, "MARKUP", 18, "float noise in the difference"],
  [4567.89, 5678.91, "MARKUP", 18, "odd paise"],
  [4567.89, 5678.91, "FULL", 18, "odd paise"],
  [8000, 10000, "MARKUP", 0, "rate 0"],
  [8000, 10000, "FULL", 0, "rate 0"],
  [8000, 10000, "MARKUP", 5, "rate 5"],
  [8000, 10000, "FULL", 5, "rate 5"],
  [8000, 10000, "MARKUP", 12, "rate 12"],
  [8000, 10000, "FULL", 12, "rate 12"],
  [7333.33, 9999.99, "MARKUP", 12, "rate 12, odd paise"],
  [7333.33, 9999.99, "FULL", 5, "rate 5, odd paise"],
  [9_999_000.5, 9_999_999.99, "MARKUP", 18, "near the cap"],
  [1, 9_999_999.99, "FULL", 18, "near the cap"],
];

describe("computeVoucherGst = the ManualBooking save hook", () => {
  it.each(CASES)("actual %s, quoted %s, %s @%s%% (%s)", async (actual, quoted, mode, rate) => {
    const p = await savedPricing(actual, quoted, mode, rate);
    const v = computeVoucherGst({ actual, quoted, mode, rate });

    expect(v.gst).toBe(p.gstAmount);
    expect(v.total).toBe(p.grandTotal);
    expect(v.margin).toBe(p.basePrice);
    if (mode === "MARKUP") {
      expect(v.serviceFee).toBe(p.basePrice);
      expect(v.roomCharges).toBe(p.grandTotal); // the client pays the quoted price
    } else {
      expect(v.serviceFee).toBeUndefined();
      expect(v.roomCharges).toBe(p.quotedPrice);
    }
  });

  // Flight tickets use the same calculation: Manual Bookings offers flights
  // (FLIGHT and DUMMY_FLIGHT) both GST modes and every rate, with no
  // type-specific branch in the hook — this proves the voucher matches it.
  it.each(CASES.flatMap((c) => (["FLIGHT", "DUMMY_FLIGHT"] as const).map((t) => [t, ...c] as const)))(
    "%s: actual %s, quoted %s, %s @%s%% (%s)",
    async (type, actual, quoted, mode, rate) => {
      const p = await savedPricing(actual, quoted, mode, rate, type);
      const v = computeVoucherGst({ actual, quoted, mode, rate });
      expect(v.gst).toBe(p.gstAmount);
      expect(v.total).toBe(p.grandTotal);
      expect(v.margin).toBe(p.basePrice);
      expect(v.roomCharges).toBe(mode === "MARKUP" ? p.grandTotal : p.quotedPrice); // the fare
    },
  );

  it("the expected figures, spelled out", () => {
    expect(computeVoucherGst({ actual: 8000, quoted: 10000, mode: "MARKUP", rate: 18 })).toEqual({
      roomCharges: 10000, serviceFee: 1694.92, gst: 305.08, total: 10000, margin: 1694.92,
    });
    expect(computeVoucherGst({ actual: 8000, quoted: 10000, mode: "FULL", rate: 18 })).toEqual({
      roomCharges: 10000, gst: 1800, total: 11800, margin: 2000,
    });
    expect(computeVoucherGst({ actual: 10000, quoted: 9000, mode: "MARKUP", rate: 18 }).gst).toBe(0);
    expect(computeVoucherGst({ actual: 1000, quoted: 1234.75, mode: "FULL", rate: 18 }).gst).toBe(222.25);
  });
});
