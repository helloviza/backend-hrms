// apps/backend/src/services/cstepFareRules.test.ts
//
// Fare attributes (instant, from the search) and fare rules (one more call,
// on demand) for CSTEP flight options — 2026-12-21. Nothing here names the
// supplier to a client; a charge is never guessed.
import { describe, it, expect, vi } from "vitest";

const { fakeLog } = vi.hoisted(() => {
  const fakeLog: any = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  fakeLog.child = () => fakeLog;
  return { fakeLog };
});
vi.mock("../utils/logger.js", () => ({ default: fakeLog, sbtLogger: fakeLog, logger: fakeLog }));
// The cache is Mongo; these tests call the supplier layer directly.
vi.mock("../models/cstep/CstepFareRulesCache.js", () => ({ default: {} }));

process.env.JWT_SECRET ||= "qc";
delete process.env.TBO_ENV;

const { fareAttributesOf, fareTypeOf, bagText, fareTermsLine, sealRef, unsealRef, sealSupplier, unsealSupplier, signOption, verifiedRef, cleanSentOption, compactMiniRules, publicRequest, FARE_RULES_WORDING } =
  await import("./cstepFlightOptions.js");
const { fetchFareRules, rulesFromBands } = await import("./cstepFareRules.js");

const SUPPLIER = /TBO|BONTON|Bonton|supplier/;
const seg = (o: any = {}) => ({ Airline: { AirlineCode: "6E", AirlineName: "IndiGo", FlightNumber: "2341", FareClass: "R" }, Baggage: "15 Kg", CabinBaggage: "7 Kg", ...o });

describe("fare attributes — instant, from the search result", () => {
  it("TBO: fare family, refundability, check-in + cabin baggage, booking class", () => {
    expect(fareAttributesOf({ IsRefundable: false, FareClassification: { Type: "Saver" }, Segments: [[seg()]] })).toEqual({
      fareType: "Saver", refundable: false, baggageCheckIn: "15 kg", baggageCabin: "7 kg", fareClass: "R",
    });
    expect(fareAttributesOf({ IsRefundable: true, FareClassification: { Type: "FLEXI PLUS" }, Segments: [[seg({ Baggage: "20KG" })]] })).toMatchObject({
      fareType: "Flexi Plus", refundable: true, baggageCheckIn: "20 kg",
    });
  });
  it("fare type: FareClassification, else ResultFareType; TBO's Publish reads Regular; a supplier word is dropped", () => {
    expect(fareTypeOf({ ResultFareType: "CorporateFare" })).toBe("Corporate");
    expect(fareTypeOf({ FareClassification: { Type: "Publish" } })).toBe("Regular");
    expect(fareTypeOf({ FareClassification: { Type: "TBO Special" } })).toBeUndefined();
    expect(fareTypeOf({})).toBeUndefined();
  });
  it("baggage text: kg, pieces, none", () => {
    expect(bagText("15 Kg")).toBe("15 kg");
    expect(bagText("1 PC")).toBe("1 piece");
    expect(bagText("2PCS")).toBe("2 pieces");
    expect(bagText("0 Kg")).toBe("None");
    expect(bagText("")).toBeUndefined();
  });
  it("refundability not stated → left out (never guessed)", () => {
    expect(fareAttributesOf({ Segments: [[seg()]] }).refundable).toBeUndefined();
  });
  it("the terms line", () => {
    expect(fareTermsLine({ fareType: "Saver", refundable: false, baggageCheckIn: "15 kg", baggageCabin: "7 kg" })).toBe("Saver · Non-refundable · Check-in 15 kg · Cabin 7 kg");
    expect(fareTermsLine({})).toBe("");
  });
});

describe("the sealed ref — what the rules are read from", () => {
  it("round-trips supplier, session, result and the search's short rules; opaque to the client", () => {
    const mini = compactMiniRules([[{ JourneyPoints: "DEL-BOM", Type: "Cancellation", From: "0", To: "2", Unit: "Days", Details: "INR 3,500" }, { Type: "Baggage", Details: "x" }]]);
    expect(mini).toHaveLength(1);
    const ref = sealRef({ supplier: "TBO", traceId: "trace-1", resultIndex: "OB7", mini });
    expect(ref).not.toMatch(SUPPLIER);
    expect(ref).not.toContain("trace-1");
    expect(unsealRef(ref)).toEqual({ supplier: "TBO", traceId: "trace-1", resultIndex: "OB7", mini });
  });
  it("a supplier-only ref (sealed before fare rules) still reads", () => {
    expect(unsealSupplier(sealSupplier("BONTON"))).toBe("BONTON");
    expect(unsealRef("not-a-ref")).toBeNull();
  });
  it("the attributes are signed: flipping one makes the option MANUAL, with no attributes kept", () => {
    const o = { direction: "ONWARD" as const, flightNo: "6E-2341", fare: 4730, source: "LIVE" as const, fareType: "Saver", refundable: false, baggageCheckIn: "15 kg" };
    const s = signOption(o, "case1", "TBO", { traceId: "t", resultIndex: "OB1" });
    expect(verifiedRef(s, "case1")).toMatchObject({ supplier: "TBO", traceId: "t", resultIndex: "OB1" });
    const ok = cleanSentOption(s, "case1");
    expect(ok.ok && ok.option).toMatchObject({ source: "LIVE", fareType: "Saver", refundable: false, baggageCheckIn: "15 kg" });
    const forged = cleanSentOption({ ...s, refundable: true }, "case1");
    expect(forged.ok && forged.option.source).toBe("MANUAL");
    expect(forged.ok && "refundable" in forged.option).toBe(false);
    expect(forged.ok && "fareType" in forged.option).toBe(false);
  });
  it("the rules wording is added on every client view", () => {
    const r = publicRequest({ flightOptions: { options: [{ source: "LIVE", fareRules: { status: "OK", cancellation: [], change: [] } }] } });
    expect(r.flightOptions.options[0].fareRules.wording).toBe(FARE_RULES_WORDING);
    expect(FARE_RULES_WORDING).toBe("Fare rules as of search · confirmed at booking");
  });
});

describe("fare rules — one more call per fare, never the supplier's name", () => {
  const deps = (tbo: any, bonton: any = null) => ({ tboFareRule: vi.fn(async () => tbo), bontonFareRules: vi.fn(async () => bonton) });

  it("TBO: the FareRule reply's structured rules (per passenger, ISO windows)", async () => {
    const reply = {
      Response: {
        ResponseStatus: 1,
        FareRules: [{
          Origin: "DEL", Destination: "BOM",
          MiniFareRules: { Rules: [
            { Type: 0, FromDuration: "PT0H", ToDuration: "PT4H", PaxPenalties: [{ PassengerType: 1, Currency: "INR", AirlineFee: 4300 }] },
            { Type: 0, FromDuration: "PT4H", ToDuration: "P3D", PaxPenalties: [{ PassengerType: 1, Currency: "INR", AirlineFee: 3500 }] },
            { Type: 1, FromDuration: "PT4H", ToDuration: "P3D", PaxPenalties: [{ PassengerType: 1, Currency: "INR", AirlineFee: 2999 }] },
          ] },
        }],
      },
    };
    const d = deps(reply);
    const r = await fetchFareRules({ supplier: "TBO", traceId: "t", resultIndex: "OB1" }, {}, d);
    expect(d.tboFareRule).toHaveBeenCalledWith("t", "OB1");
    expect(r.status).toBe("OK");
    expect(r.cancellation).toEqual([
      { window: "4 hours to 3 days before departure", charge: "₹3,500" },
      { window: "up to 4 hours before departure", charge: "₹4,300" },
    ]);
    expect(r.change).toEqual([{ window: "4 hours to 3 days before departure", charge: "₹2,999" }]);
    expect(r.wording).toBe(FARE_RULES_WORDING);
    expect(JSON.stringify(r)).not.toMatch(SUPPLIER);
  });

  it("TBO: no rules in the FareRule reply (or it failed / timed out) → the search's own short rules", async () => {
    const mini = [{ Type: "Cancellation", From: "0", To: "", Unit: "Days", Details: "Non Refundable" }, { Type: "Reissue", From: "2", To: "", Unit: "Days", Details: "INR 2,500" }];
    const empty = await fetchFareRules({ supplier: "TBO", traceId: "t", resultIndex: "OB1", mini }, {}, deps({ Response: { FareRules: [{ FareRuleDetail: "" }] } }));
    expect(empty.cancellation).toEqual([{ window: "Any time before departure", charge: "Non-refundable" }]);
    expect(empty.change).toEqual([{ window: "2 days and above before departure", charge: "₹2,500" }]);
    const failed = await fetchFareRules({ supplier: "TBO", traceId: "t", resultIndex: "OB1", mini }, {}, { tboFareRule: async () => { throw new Error("session expired"); }, bontonFareRules: async () => null });
    expect(failed.status).toBe("OK");
  });

  it("nothing readable anywhere → UNAVAILABLE, said plainly; a charge is never made up", async () => {
    const r = await fetchFareRules({ supplier: "TBO", traceId: "t", resultIndex: "OB1" }, {}, deps({ Response: { FareRules: [{ FareRuleDetail: "Please contact the TBO helpdesk" }] } }));
    expect(r).toMatchObject({ status: "UNAVAILABLE", cancellation: [], change: [] });
    expect(r.note).toMatch(/confirms them at booking/);
    expect(JSON.stringify(r)).not.toMatch(SUPPLIER);
  });

  it("Bonton: its fare-rules reply (flat rules), by result index", async () => {
    const d = deps(null, { Response: { MiniFareRules: [[{ Type: "Cancellation", From: "4", To: "72", Unit: "Hours", Details: "INR 4360" }, { Type: "Reissue", From: "4", To: "72", Unit: "Hours", Details: "INR 3000" }]] } });
    const r = await fetchFareRules({ supplier: "BONTON", resultIndex: "X2~abc" }, {}, d);
    expect(d.bontonFareRules).toHaveBeenCalledWith("X2~abc");
    expect(r.cancellation).toEqual([{ window: "4 hours to 3 days before departure", charge: "₹4,360" }]);
    expect(r.change).toEqual([{ window: "4 hours to 3 days before departure", charge: "₹3,000" }]);
  });

  it("a band whose charge text names the supplier is cleaned", () => {
    const r = rulesFromBands([{ journey: "", fromH: 0, toH: 24, fee: { kind: "unknown" }, text: "As per Bonton Holidays policy", window: "up to 1 day before departure" }], []);
    expect(JSON.stringify(r)).not.toMatch(SUPPLIER);
  });
});
