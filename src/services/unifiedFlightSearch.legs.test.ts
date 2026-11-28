import { describe, expect, it } from "vitest";
import {
  buildBontonSearchView,
  classifyBontonLeg,
  expandBontonFareOptions,
  flightLeg,
  normalizeBontonFareQuote,
  normalizeBontonFlight,
  rankUnifiedFlights,
  resolveBontonLegContext,
  splitFlightsByLeg,
} from "./unifiedFlightSearch.js";

describe("Bonton domestic return leg bifurcation", () => {
  // Shapes copied from a live DEL→BOM RETURN search (trip: "RETURN", isdom: true)
  const onwardItem = (overrides: Record<string, any> = {}) => ({
    id: "ONW-1",
    tId: "TRIP-1",
    isret: false,
    isdomret: true,
    org: "DEL",
    des: "BOM",
    salpr: 2244,
    cur: "INR",
    totdur: 60,
    rettdur: 0,
    stp: 0,
    rstp: 0,
    farcls: "OFFER_FARE_WITH_PNR",
    fltseg: [{ trpin: "0", isreturn: false, orgapco: "DEL", desapco: "BOM", airco: "9I", fltno: "11111",
      deptm: "2026-12-14T12:00:00", arrtm: "2026-12-14T13:00:00", durtj: 60, adtbag: "5" }],
    // Same-direction summary, NOT a paired return
    disseg: [{ trpin: "0", isreturn: false, orgapco: "DEL", desapco: "BOM", airco: "9I", fltno: "11111" }],
    morflt: [],
    ...overrides,
  });
  const returnItem = (overrides: Record<string, any> = {}) => ({
    id: "RET-1",
    tId: "TRIP-1",
    isret: true,
    isdomret: true,
    org: "BOM",
    des: "DEL",
    salpr: 3100,
    cur: "INR",
    totdur: 125,
    rettdur: 0,
    stp: 0,
    rstp: 0,
    fltseg: [{ trpin: "0", orgapco: "BOM", desapco: "DEL", airco: "AI", fltno: "2679",
      deptm: "2026-12-19T09:00:00", arrtm: "2026-12-19T11:05:00", durtj: 125 }],
    disseg: [{ trpin: "0", orgapco: "BOM", desapco: "DEL", airco: "AI", fltno: "2679" }],
    morflt: [],
    ...overrides,
  });
  const searchData = (flt: any[], extra: Record<string, any> = {}) => ({
    org: "DEL", dst: "BOM", trip: "RETURN", isdom: true, iscmp: true, cnt: flt.length, flt,
    fltdata: { depair: ["DEL", "DXN", "HDO"], rdepair: ["BOM", "NMI"] },
    ...extra,
  });

  it("classifies onward, explicit return, and combined round-trip items", () => {
    expect(classifyBontonLeg(onwardItem())).toBe("ONWARD");
    expect(classifyBontonLeg(returnItem())).toBe("RETURN");
    expect(classifyBontonLeg({
      isret: true, org: "DEL", des: "BOM",
      fltseg: [{ orgapco: "DEL", desapco: "BOM" }],
      disseg: [{ orgapco: "BOM", desapco: "DEL" }],
    })).toBe("ROUND_TRIP");
    expect(classifyBontonLeg({
      fltseg: [{ trpin: "0", orgapco: "DEL", desapco: "BOM" }, { trpin: "1", orgapco: "BOM", desapco: "DEL" }],
    })).toBe("ROUND_TRIP");
  });

  it("detects a return leg from airport groups when Bonton sends isret:false", () => {
    const ctx = resolveBontonLegContext(searchData([]), "ctx-groups");
    // Return from Navi Mumbai into Hindon — not a plain BOM→DEL match
    const item = returnItem({ isret: false, org: "NMI", des: "HDO",
      fltseg: [{ trpin: "0", orgapco: "NMI", desapco: "HDO" }], disseg: [] });
    expect(classifyBontonLeg(item)).toBe("ONWARD");          // no context → can't tell
    expect(classifyBontonLeg(item, ctx)).toBe("RETURN");     // with context → correct
    // Onward to NMI stays onward
    expect(classifyBontonLeg(onwardItem({ des: "NMI" }), ctx)).toBe("ONWARD");
  });

  it("does not let sparse morflt fltseg or morflt isret override the parent", () => {
    const parent = returnItem({
      morflt: [{
        id: "RET-1-FLEX", tId: "TRIP-1", salpr: 4100, farcls: "FLEX", isret: false,
        // stub segment exactly like live morflt: no orgapco/desapco/trpin/adtbag
        fltseg: [{ segin: "1", airco: "AI", fltno: "2679", orgctco: "BOM", desctco: "DEL", durtj: 0 }],
      }],
    });
    const [, flex] = expandBontonFareOptions(parent);
    expect(flex.isret).toBe(true);
    expect(flex.fltseg).toBe(parent.fltseg);
    expect(flex.salpr).toBe(4100);
    const normalized = normalizeBontonFlight(flex, "flex");
    expect(normalized.leg).toBe("RETURN");
    expect(normalized.segments[0]).toMatchObject({ origin: "BOM", destination: "DEL", journeyIndex: 1 });
  });

  it("normalizes a separate return leg with duration from totdur and journeyIndex 1", () => {
    const flight = normalizeBontonFlight(returnItem(), "ret");
    expect(flight).toMatchObject({
      leg: "RETURN", isDomesticReturn: true, journeyIndex: 1,
      origin: "BOM", destination: "DEL", durationMinutes: 125, stops: 0,
      providerRef: { id: "RET-1", tId: "TRIP-1", isret: true, isdomret: true },
    });
  });

  it("keeps a multi-segment return leg's final destination", () => {
    const flight = normalizeBontonFlight(returnItem({
      totdur: 300, stp: 1,
      fltseg: [
        { trpin: "0", orgapco: "BOM", desapco: "GOI", airco: "IX", fltno: "1" },
        { trpin: "0", orgapco: "GOI", desapco: "DEL", airco: "IX", fltno: "2" },
      ],
      org: undefined, des: undefined,
    }), "ret-multi");
    expect(flight.origin).toBe("BOM");
    expect(flight.destination).toBe("DEL");
    expect(flight.stops).toBe(1);
  });

  it("builds a search view split into onward and return columns", () => {
    const view = buildBontonSearchView(searchData([onwardItem(), returnItem(), onwardItem({ id: "ONW-2", salpr: 2000 })]),
      { stid: "view-1" });
    expect(view.isDomesticReturn).toBe(true);
    expect(view.tripType).toBe("RETURN");
    expect(view.onward.map((f) => f.providerRef?.id)).toEqual(["ONW-2", "ONW-1"]);
    expect(view.return.map((f) => f.providerRef?.id)).toEqual(["RET-1"]);
    expect(view.roundTrip).toHaveLength(0);
    expect(view.onward.map((f) => f.currencyRank)).toEqual([1, 2]);
    expect(view.return.map((f) => f.currencyRank)).toEqual([1]);
    expect(view.ranking.legCounts).toEqual({ ONWARD: 2, RETURN: 1, ROUND_TRIP: 0 });
  });

  it("asks for more pages when only onward legs have arrived", () => {
    const view = buildBontonSearchView(searchData([onwardItem()], { cnt: 155 }), { stid: "view-2", consumedCount: 20 });
    expect(view.return).toHaveLength(0);
    expect(view.hasMore).toBe(true);
    expect(view.needsMoreForReturn).toBe(true);
  });

  it("reuses the stored context on /next pages that omit trip, isdom and fltdata", () => {
    buildBontonSearchView(searchData([onwardItem()]), { stid: "view-3" });
    const nextPage = { iscmp: true, cnt: 2, flt: [returnItem({ isret: false, org: "NMI", des: "DEL",
      fltseg: [{ trpin: "0", orgapco: "NMI", desapco: "DEL" }], disseg: [] })] };
    const view = buildBontonSearchView(nextPage, { stid: "view-3", consumedCount: 2 });
    expect(view.isDomesticReturn).toBe(true);
    expect(view.return).toHaveLength(1);
  });

  it("ranks legs separately so onward and return each start at rank 1", () => {
    const result = rankUnifiedFlights([
      normalizeBontonFlight(returnItem({ salpr: 1000 }), "r"),
      normalizeBontonFlight(onwardItem({ salpr: 5000 }), "o"),
    ]);
    expect(result.flights.map((f) => [f.leg, f.currencyRank])).toEqual([["ONWARD", 1], ["RETURN", 1]]);
  });

  it("falls back to journeyIndex when leg is missing", () => {
    expect(flightLeg({ journeyIndex: 1 })).toBe("RETURN");
    expect(flightLeg({})).toBe("ONWARD");
    const split = splitFlightsByLeg([
      { id: "a", journeyIndex: 1 } as any,
      { id: "b" } as any,
    ]);
    expect(split.return.map((f) => f.id)).toEqual(["a"]);
    expect(split.onward.map((f) => f.id)).toEqual(["b"]);
  });

  it("quotes a domestic return from two separate selections", () => {
    const quote = normalizeBontonFareQuote({
      slpr: 5344, cur: "INR",
      ow: { org: "DEL", dst: "BOM", ttldur: 60, stp: 0 },
      seg: [{ orgapc: "DEL", desapc: "BOM", airco: "9I", fltno: "11111" }],
    }, "q", onwardItem(), returnItem());
    expect(quote.leg).toBe("ROUND_TRIP");
    expect(quote.payableAmount).toBe(5344);
    expect(quote.segments.map((s) => [s.origin, s.destination, s.journeyIndex]))
      .toEqual([["DEL", "BOM", 0], ["BOM", "DEL", 1]]);
    expect(quote.durationMinutes).toBe(185);
  });

  it("does not crash when the quote already contains both trip markers", () => {
    expect(() => normalizeBontonFareQuote({
      slpr: 5000, cur: "INR",
      seg: [
        { trpin: "0", orgapc: "DEL", desapc: "BOM", airco: "AI", fltno: "1" },
        { trpin: "1", orgapc: "BOM", desapc: "DEL", airco: "AI", fltno: "2" },
      ],
    }, "q2")).not.toThrow();
  });
});