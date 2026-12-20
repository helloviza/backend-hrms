// apps/backend/src/services/cstepFlightOptions.supplier.test.ts
//
// The supplier never reaches a client (2026-12-21): a search result is
// source LIVE with the supplier sealed in `ref`; the client cannot read it,
// and changing anything (fields, ref, sig) makes the option MANUAL. Cases
// stored before carry TBO / BONTON in `source` — publicRequest shows LIVE.
import { describe, it, expect } from "vitest";

process.env.JWT_SECRET ||= "qc";

const {
  sealSupplier,
  unsealSupplier,
  signOption,
  verifyOption,
  cleanSentOption,
  publicRequest,
  fareOptionLabels,
  pickLine,
  LIVE_FARE_WORDING,
} = await import("./cstepFlightOptions.js");

const base = {
  direction: "ONWARD" as const,
  airline: "IndiGo",
  flightNo: "6E-2341",
  fromCode: "BLR",
  toCode: "BOM",
  date: "2027-01-12",
  depTime: "06:00",
  arrTime: "08:15",
  fare: 4730,
  currency: "INR",
  source: "LIVE" as const,
};

describe("sealed supplier", () => {
  it("round-trips, and two seals of one supplier look unrelated", () => {
    const a = sealSupplier("TBO");
    const b = sealSupplier("TBO");
    expect(a).not.toBe(b);
    expect(unsealSupplier(a)).toBe("TBO");
    expect(unsealSupplier(sealSupplier("BONTON"))).toBe("BONTON");
    expect(a).not.toMatch(/TBO|BONTON/i);
  });
  it("rejects anything not sealed here", () => {
    expect(unsealSupplier("")).toBeNull();
    expect(unsealSupplier(Buffer.from("TBO").toString("base64url"))).toBeNull();
    const t = Buffer.from(sealSupplier("TBO"), "base64url");
    t[t.length - 1] ^= 1;
    expect(unsealSupplier(t.toString("base64url"))).toBeNull();
  });
});

describe("a sent option is LIVE only when untouched", () => {
  const signed = signOption(base, "case1", "BONTON");
  it("untouched → LIVE, and the supplier comes back for the records", () => {
    const r = cleanSentOption(signed, "case1");
    expect(r).toMatchObject({ ok: true, supplier: "BONTON", option: { source: "LIVE", fareLabel: LIVE_FARE_WORDING } });
    expect((r as any).option).not.toHaveProperty("ref");
    expect((r as any).option).not.toHaveProperty("fareIndicative");
  });
  it("another case, an edited fare, a swapped ref, or a forged source → MANUAL, no supplier", () => {
    expect(verifyOption(signed, "case2")).toBeNull();
    expect(verifyOption({ ...signed, fare: 1 }, "case1")).toBeNull();
    expect(verifyOption({ ...signed, ref: sealSupplier("TBO") }, "case1")).toBeNull();
    expect(verifyOption({ ...signed, source: "TBO" }, "case1")).toBeNull();
    expect(cleanSentOption({ ...signed, fare: 1 }, "case1")).toMatchObject({ ok: true, supplier: null, option: { source: "MANUAL" } });
  });
});

describe("publicRequest — what a client gets", () => {
  it("older TBO / BONTON options read LIVE; the supplier record and the indicative flag are dropped", () => {
    const r = publicRequest({
      _id: "r1",
      flightOptionSuppliers: [{ optionId: "a", supplier: "TBO" }],
      flightOptions: {
        status: "SENT",
        options: [
          { ...base, _id: "a", source: "TBO", fareIndicative: true },
          { ...base, _id: "b", source: "BONTON", fareIndicative: true },
          { ...base, _id: "c", source: "MANUAL" },
        ],
      },
    });
    expect(r).not.toHaveProperty("flightOptionSuppliers");
    expect(r.flightOptions.options.map((o: any) => o.source)).toEqual(["LIVE", "LIVE", "MANUAL"]);
    expect(r.flightOptions.options.every((o: any) => o.fareLabel === LIVE_FARE_WORDING && !("fareIndicative" in o))).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/TBO|BONTON/);
  });
});

describe("wording", () => {
  it("the acknowledgement line says live fare, not indicative", () => {
    expect(pickLine(base)).toBe("Onward: 6E-2341 IndiGo on 2027-01-12 06:00→08:15, ₹4,730 (live fare, confirmed at booking)");
  });
  it("fareOptionLabels: same flight at several fares, by price", () => {
    const m = fareOptionLabels([{ ...base, fare: 5930 }, { ...base, flightNo: "AI-864" }, { ...base, flightNo: "6E 2341", fare: 4730 }]);
    expect([m.get(0), m.get(1), m.get(2)]).toEqual(["Fare option 2", undefined, "Fare option 1"]);
  });
});
