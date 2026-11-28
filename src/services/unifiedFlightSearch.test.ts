import { describe, expect, it } from "vitest";
import {
  bontonHasMoreResults,
  classifyBontonFailure,
  dedupeBontonResults,
  expandBontonFareOptions,
  normalizeBontonFlight,
  normalizeBontonFareQuote,
  normalizeTboFlight,
  parseRankingCriteria,
  rankUnifiedFlights,
  resolveUnifiedCabinClass,
} from "./unifiedFlightSearch.js";
import {
  normalizeBontonSsr,
  getUnifiedFlightProviderAdapter,
  hasUnifiedFlightProvider,
  UnsupportedUnifiedProviderError,
  resolveTboUnifiedOperation,
} from "./unifiedFlightProviders.js";

describe("unified flight search normalization", () => {
  it("expands Bonton fare options while retaining the parent itinerary", () => {
    const segments = [{ airco: "AI", fltno: "101", orgapco: "DEL", desapco: "BOM" }];
    const options = expandBontonFareOptions({
      id: "base",
      tId: "quote-base",
      salpr: 10000,
      farcls: "Saver",
      fltseg: segments,
      morflt: [
        { id: "flex", tId: "quote-flex", salpr: 12000, farcls: "Flex" },
        { id: "flex", tId: "quote-flex", salpr: 12000, farcls: "Flex" },
      ],
    });

    expect(options).toHaveLength(2);
    expect(options[1]).toMatchObject({
      id: "flex",
      tId: "quote-flex",
      fltseg: segments,
      farcls: "Flex",
    });
  });

  it("normalizes Bonton seat, meal, and baggage SSR by segment and row", () => {
    const result = normalizeBontonSsr({
      dtl: [{
        trpt: "1",
        frapc: "DEL",
        toapc: "BOM",
        airco: "AI",
        fltno: "101",
        smseat: [[
          { code: "4A", rowno: "4", sno: "A", seattyp: "Window", prc: "0", avlt: 1, cur: "INR" },
          { code: "", rowno: "4", sno: "", isempty: true },
        ]],
      }],
    }, {
      dtl: [{
        trpt: "1",
        frapc: "DEL",
        toapc: "BOM",
        airco: "AI",
        fltno: "101",
        mel: [{ code: "VGML", des: "Vegetarian meal", disnm: "Veg Meal", amt: "250" }],
        ssrl: [{ code: "BAG5", des: "Extra 5 kg", weight: "5 KG", amt: "500" }],
      }],
    });

    expect(result.seat[0].SegmentSeat[0].RowSeats[0].Seats).toHaveLength(1);
    expect(result.seat[0].SegmentSeat[0].RowSeats[0].Seats[0]).toMatchObject({
      Code: "4A",
      RowNo: "4",
      SeatNo: "A",
      SeatType: 1,
      Price: 0,
      AvailablityType: 1,
    });
    expect(result.meals[0][0]).toMatchObject({
      Code: "VGML",
      Description: "Vegetarian meal",
      AirlineDescription: "Veg Meal",
      Price: 250,
    });
    expect(result.baggage[0][0]).toMatchObject({
      Code: "BAG5",
      Description: "Extra 5 kg",
      Weight: "5 KG",
      Price: 500,
    });
  });

  it("parses string-encoded Bonton seat maps for both return legs", () => {
    const result = normalizeBontonSsr(JSON.stringify({
      dtl: JSON.stringify([
        {
          trpt: "1",
          frapc: "DEL",
          toapc: "BOM",
          airco: "AI",
          fltno: "101",
          smseat: JSON.stringify([[
            JSON.stringify({ code: "4A", seattyp: "Window", prc: "0", avlt: "1", cur: "INR" }),
          ]]),
        },
        {
          trpt: "2",
          frapc: "BOM",
          toapc: "DEL",
          airco: "AI",
          fltno: "102",
          smseat: JSON.stringify([[
            "@{code=5C; seattyp=Aisle; prc=250; avlt=1; cur=INR}",
            "@{code=5D; seattyp=Window; prc=0; isempty=true}",
          ]]),
        },
      ]),
    }), null);

    expect(result.seat).toHaveLength(2);
    expect(result.seat.map((segment) => segment.SegmentSeat[0].RowSeats[0].Seats)).toEqual([
      [expect.objectContaining({ Code: "4A", RowNo: "4", SeatNo: "A", AvailablityType: 1 })],
      [expect.objectContaining({ Code: "5C", RowNo: "5", SeatNo: "C", AvailablityType: 1 })],
    ]);
  });

  it("preserves separate Bonton SSR entries for both return legs", () => {
    const result = normalizeBontonSsr({
      dtl: [
        {
          trpt: "1",
          frapc: "DEL",
          toapc: "BOM",
          airco: "AI",
          fltno: "101",
          smseat: [[{ code: "4A", seattyp: "Window", prc: "0", avlt: 1 }]],
        },
        {
          trpt: "2",
          frapc: "BOM",
          toapc: "DEL",
          airco: "AI",
          fltno: "101",
          smseat: [[{ code: "4A", seattyp: "Window", prc: "0", avlt: 1 }]],
        },
      ],
    }, null);

    expect(result.seat).toHaveLength(2);
    expect(result.seat.map((segment) =>
      segment.SegmentSeat[0].RowSeats[0].Seats[0].Origin,
    )).toEqual(["DEL", "BOM"]);
  });

  it("parses live stringified Bonton meal and baggage entries", () => {
    const result = normalizeBontonSsr(null, {
      dtl: [
        {
          typ: "Baggage",
          frapc: "DEL",
          toapc: "BOM",
          mel: ["@{des=Prepaid Excess Baggage 5kg; amt=3638; cur=INR; code=BAG5; disnm=Prepaid Excess Baggage 5kg}"],
        },
        {
          typ: "MealDynamic",
          frapc: "DEL",
          toapc: "BLR",
          mel: ["@{des=Vegetarian meal; amt=400; cur=INR; code=VGML; disnm=Veg Meal}"],
        },
      ],
    });

    expect(result.baggage[0][0]).toMatchObject({
      Code: "BAG5",
      Description: "Prepaid Excess Baggage 5kg",
      Price: 3638,
    });
    expect(result.meals[0][0]).toMatchObject({
      Code: "VGML",
      Description: "Vegetarian meal",
      AirlineDescription: "Veg Meal",
      Price: 400,
    });
  });

  it("normalizes UI cabin codes and labels for both providers", () => {
    expect(resolveUnifiedCabinClass(2)).toEqual({ tbo: 2, bonton: "Economy" });
    expect(resolveUnifiedCabinClass("Premium Economy")).toEqual({ tbo: 3, bonton: "Premium Economy" });
    expect(resolveUnifiedCabinClass(4)).toEqual({ tbo: 4, bonton: "Business" });
    expect(resolveUnifiedCabinClass("First Class")).toEqual({ tbo: 6, bonton: "First" });
    expect(resolveUnifiedCabinClass(99)).toBeNull();
  });

  it("distinguishes missing Bonton configuration from provider failures", () => {
    expect(classifyBontonFailure(new Error("BONTON_FLIGHT_BASE_URL is not configured")))
      .toBe("CONFIGURATION_MISSING");
    expect(classifyBontonFailure(new Error("Bonton search timed out")))
      .toBe("PROVIDER_UNAVAILABLE");
  });

  it("normalizes TBO selling fare and preserves journey segments", () => {
    const flight = normalizeTboFlight({
      ResultIndex: "TBO-1",
      IsLCC: true,
      IsRefundable: true,
      Fare: { PublishedFare: 12500, Currency: "inr" },
      Segments: [[
        {
          Duration: 80,
          Baggage: "15 KG",
          Airline: { AirlineCode: "AI", AirlineName: "Air India", FlightNumber: "101" },
          Origin: { DepTime: "2026-12-01T10:00:00", Airport: { AirportCode: "DEL" } },
          Destination: { ArrTime: "2026-12-01T11:20:00", Airport: { AirportCode: "BOM" } },
        },
        {
          Duration: 90,
          Baggage: "15 KG",
          Airline: { AirlineCode: "AI", AirlineName: "Air India", FlightNumber: "202" },
          Origin: { DepTime: "2026-12-01T12:00:00", Airport: { AirportCode: "BOM" } },
          Destination: { ArrTime: "2026-12-01T13:30:00", Airport: { AirportCode: "BLR" } },
        },
      ]],
    }, "result-1");

    expect(flight).toMatchObject({
      id: "result-1",
      provider: "TBO",
      isLCC: true,
      origin: "DEL",
      destination: "BLR",
      departureTime: "2026-12-01T10:00:00",
      arrivalTime: "2026-12-01T13:30:00",
      durationMinutes: 170,
      stops: 1,
      refundable: true,
      payableAmount: 12500,
      currency: "INR",
    });
    expect(flight.segments).toHaveLength(2);
  });

  it("retains the TBO return-result direction for the frontend return list", () => {
    const flight = normalizeTboFlight({
      ResultIndex: "TBO-RETURN",
      Fare: { PublishedFare: 9000, Currency: "INR" },
      Segments: [[{
        Airline: { AirlineCode: "AI", FlightNumber: "201" },
        Origin: { DepTime: "2026-12-03T10:00:00", Airport: { AirportCode: "BOM" } },
        Destination: { ArrTime: "2026-12-03T12:00:00", Airport: { AirportCode: "DEL" } },
      }]],
    }, "result-return", 1);

    expect(flight.journeyIndex).toBe(1);
    expect(flight.segments[0].origin).toBe("BOM");
  });

  it("normalizes Bonton sale price, itinerary, baggage, and stops", () => {
    const flight = normalizeBontonFlight({
      id: "BONTON-1",
      org: "DEL",
      des: "BOM",
      stdt: "2026-12-01T10:00:00",
      edtm: "2026-12-01T12:00:00",
      salpr: 8300,
      cur: "inr",
      totdur: 120,
      rettdur: 0,
      stp: 0,
      rstp: 0,
      isrf: false,
      fltseg: [{
        orgapco: "DEL",
        desapco: "BOM",
        deptm: "2026-12-01T10:00:00",
        arrtm: "2026-12-01T12:00:00",
        airco: "6E",
        airna: "IndiGo",
        fltno: "501",
        durtj: 120,
        adtbag: "15 KG",
      }],
    }, "result-2");

    expect(flight).toMatchObject({
      id: "result-2",
      provider: "BONTON",
      origin: "DEL",
      destination: "BOM",
      durationMinutes: 120,
      stops: 0,
      refundable: false,
      payableAmount: 8300,
      currency: "INR",
      baggage: "15 KG",
    });
  });

  it("keeps unavailable Bonton duration and stop data unknown", () => {
    const flight = normalizeBontonFlight({
      id: "BONTON-2",
      isret: true,
      fltseg: [],
    }, "result-3");

    expect(flight.durationMinutes).toBeNull();
    expect(flight.stops).toBeNull();
    expect(flight.payableAmount).toBeNull();
  });

  it("does not add a return journey to a one-way Bonton result", () => {
    const flight = normalizeBontonFlight({
      id: "BONTON-ONEWAY",
      isret: false,
      fltseg: [
        { trpin: 0, orgapco: "DEL", desapco: "BLR", airco: "AI", fltno: "101" },
        { trpin: 0, orgapco: "BLR", desapco: "BOM", airco: "AI", fltno: "102" },
      ],
    }, "result-oneway");

    expect(flight.segments).toHaveLength(2);
    expect(flight.segments.map((segment) => segment.journeyIndex)).toEqual([0, 0]);
    expect(flight.segments.at(-1)?.destination).toBe("BOM");
  });

  it("normalizes Bonton return outbound and inbound segments as separate journeys", () => {
    const flight = normalizeBontonFlight({
      id: "BONTON-RETURN",
      isret: true,
      org: "DEL",
      des: "BOM",
      fltseg: [{ trpin: 0, orgapco: "DEL", desapco: "BOM", airco: "AI", fltno: "101" }],
      diseg: [{ orgapco: "BOM", desapco: "DEL", airco: "AI", fltno: "102" }],
    }, "result-return");

    expect(flight.segments).toHaveLength(2);
    expect(flight.segments.map((segment) => segment.journeyIndex)).toEqual([0, 1]);
    expect(flight.segments[1]).toMatchObject({
      origin: "BOM",
      destination: "DEL",
      flightNumber: "102",
      journeyIndex: 1,
    });
  });

  it("normalizes one-based Bonton trip markers without duplicating return segments", () => {
    const returnSegment = {
      trpin: 2,
      orgapco: "BOM",
      desapco: "DEL",
      airco: "AI",
      fltno: "102",
      deptm: "2026-12-05T10:00:00",
    };
    const flight = normalizeBontonFlight({
      id: "BONTON-RETURN-ONE-BASED",
      isret: true,
      fltseg: [
        { trpin: 1, orgapco: "DEL", desapco: "BLR", airco: "AI", fltno: "101" },
        { trpin: 1, orgapco: "BLR", desapco: "BOM", airco: "AI", fltno: "103" },
        returnSegment,
      ],
      diseg: [returnSegment],
    }, "result-return-one-based");

    expect(flight.segments).toHaveLength(3);
    expect(flight.segments.map((segment) => segment.journeyIndex)).toEqual([0, 0, 1]);
    expect(flight.segments[2]).toMatchObject({ origin: "BOM", destination: "DEL", flightNumber: "102" });
  });

  it("normalizes string-encoded Bonton inbound segment arrays", () => {
    const flight = normalizeBontonFlight({
      id: "BONTON-RETURN-STRING",
      isret: true,
      fltseg: [{ orgapco: "DEL", desapco: "BOM", airco: "AI", fltno: "101" }],
      diseg: JSON.stringify([{ orgapco: "BOM", desapco: "DEL", airco: "AI", fltno: "102" }]),
    }, "result-return-string");

    expect(flight.segments.map((segment) => segment.journeyIndex)).toEqual([0, 1]);
    expect(flight.segments[1]).toMatchObject({ origin: "BOM", destination: "DEL", flightNumber: "102" });
  });

  it("puts Bonton results marked isret and isreturn directly in the inbound journey", () => {
    const flight = normalizeBontonFlight({
      id: "BONTON-INBOUND-ONLY",
      isret: true,
      org: "BOM",
      des: "DEL",
      fltseg: [{
        trpin: "1",
        isreturn: true,
        orgapco: "BOM",
        desapco: "DEL",
        airco: "6E",
        fltno: "6284",
      }],
      disseg: [{
        trpin: "1",
        isreturn: true,
        orgapco: "BOM",
        desapco: "DEL",
        airco: "6E",
        fltno: "6284",
      }],
    }, "result-inbound-only");

    expect(flight.journeyIndex).toBe(1);
    expect(flight.segments).toHaveLength(1);
    expect(flight.segments[0].journeyIndex).toBe(1);
  });

  it("normalizes the Bonton one-way fare-quote response shape", () => {
    const flight = normalizeBontonFareQuote({
      slpr: 8500,
      cur: "inr",
      isrf: true,
      ow: { org: "DEL", dst: "BOM", sttm: "2026-12-01T10:00:00", entm: "2026-12-01T12:00:00", ttldur: 120, stp: 0 },
      seg: [{
        orgapc: "DEL",
        desapc: "BOM",
        deptm: "2026-12-01T10:00:00",
        arrtm: "2026-12-01T12:00:00",
        airco: "6E",
        airnm: "IndiGo",
        fltno: "501",
        ttldurtj: 120,
        adtbag: "15 KG",
      }],
    }, "quote-result");

    expect(flight).toMatchObject({
      id: "quote-result",
      provider: "BONTON",
      origin: "DEL",
      destination: "BOM",
      payableAmount: 8500,
      currency: "INR",
      durationMinutes: 120,
      stops: 0,
      refundable: true,
      segments: [{
        origin: "DEL",
        destination: "BOM",
        airlineName: "IndiGo",
        durationMinutes: 120,
        baggage: "15 KG",
      }],
    });
  });

  it("uses the quoted total and keeps both Bonton return journeys", () => {
    const flight = normalizeBontonFareQuote({
      slpr: 12650.4,
      cur: "inr",
      ow: {
        org: "DEL",
        dst: "BOM",
        sttm: "2026-12-01T10:00:00",
        entm: "2026-12-01T12:00:00",
        ttldur: 120,
        stp: 0,
      },
      seg: [{
        trpin: 0,
        orgapc: "DEL",
        desapc: "BOM",
        deptm: "2026-12-01T10:00:00",
        arrtm: "2026-12-01T12:00:00",
        airco: "6E",
        fltno: "101",
      }],
    }, "quote-return", {
      isret: true,
      farcls: "Flex",
      diseg: [{
        orgapco: "BOM",
        desapco: "DEL",
        deptm: "2026-12-05T10:00:00",
        arrtm: "2026-12-05T12:00:00",
        airco: "6E",
        fltno: "102",
      }],
    });

    expect(flight.payableAmount).toBe(12650.4);
    expect(flight.fareClass).toBe("Flex");
    expect(flight.segments.map((segment) => segment.journeyIndex)).toEqual([0, 1]);
  });

  it("does not duplicate a standalone Bonton inbound itinerary from disseg", () => {
    const flight = normalizeBontonFareQuote({
      slpr: 5987,
      cur: "INR",
      ow: { org: "BOM", dst: "DEL", ttldur: 110, stp: 0 },
      seg: [{
        trpin: 0,
        orgapc: "BOM",
        desapc: "DEL",
        airco: "6E",
        fltno: "5171",
      }],
    }, "quote-inbound", {
      isret: true,
      disseg: [{
        orgapco: "BOM",
        desapco: "DEL",
        airco: "6E",
        fltno: "5171",
      }],
    });

    expect(flight.journeyIndex).toBe(1);
    expect(flight.segments).toHaveLength(1);
    expect(flight.segments[0].journeyIndex).toBe(1);
  });
});

describe("unified provider dispatch", () => {
  it("selects TBO GDS, LCC, and ticket operations", () => {
    expect(resolveTboUnifiedOperation({ isLCC: false })).toBe("book");
    expect(resolveTboUnifiedOperation({ isLCC: true })).toBe("ticket-lcc");
    expect(resolveTboUnifiedOperation({ operation: "ticket", isLCC: false })).toBe("ticket");
  });

  it("resolves registered TBO and Bonton adapters", () => {
    expect(hasUnifiedFlightProvider("TBO")).toBe(true);
    expect(hasUnifiedFlightProvider("BONTON")).toBe(true);
    expect(() => getUnifiedFlightProviderAdapter("TBO")).not.toThrow();
    expect(() => getUnifiedFlightProviderAdapter("BONTON")).not.toThrow();
  });

  it("rejects providers that have not been registered", () => {
    expect(hasUnifiedFlightProvider("NEW_PROVIDER")).toBe(false);
    expect(() => getUnifiedFlightProviderAdapter("NEW_PROVIDER"))
      .toThrow(UnsupportedUnifiedProviderError);
  });
});

describe("unified flight ranking", () => {
  const flight = (id: string, provider: "TBO" | "BONTON", amount: number | null, currency: string | null = "INR") => ({
    id,
    provider,
    origin: "DEL",
    destination: "BOM",
    departureTime: "",
    arrivalTime: "",
    airlineCode: "",
    airlineName: "",
    flightNumber: "",
    segments: [],
    durationMinutes: 120,
    stops: 0,
    refundable: null,
    baggage: null,
    payableAmount: amount,
    currency,
    currencyRank: null,
  });

  describe("unified Bonton pagination helpers", () => {
    it("uses completion and provider count to decide whether another page exists", () => {
      expect(bontonHasMoreResults({ iscmp: false, cnt: 20 }, 20)).toBe(true);
      expect(bontonHasMoreResults({ iscmp: true, cnt: 25 }, 20)).toBe(true);
      expect(bontonHasMoreResults({ iscmp: true, cnt: 20 }, 20)).toBe(false);
      expect(bontonHasMoreResults({ iscmp: true }, 20)).toBe(false);
    });

    it("removes previously returned and within-page duplicate provider ids", () => {
      expect(dedupeBontonResults(
        [{ id: "a" }, { id: "b" }, { id: "b" }, {}, { id: "" }],
        ["a"],
      )).toEqual([{ id: "b" }]);
    });

    it("keeps distinct return combinations sharing an outbound flight id", () => {
      expect(dedupeBontonResults([
        { id: "outbound", tId: "outbound-trip", rId: "return-1", rwtId: "return-trip-1" },
        { id: "outbound", tId: "outbound-trip", rId: "return-2", rwtId: "return-trip-2" },
      ], [])).toHaveLength(2);
    });
  });

  it("sorts comparable fares by payable price with stable tie-breaks", () => {
    const result = rankUnifiedFlights([
      flight("z-tbo", "TBO", 9000),
      flight("b-bonton", "BONTON", 8000),
      flight("a-tbo", "TBO", 8000),
    ]);

    expect(result.flights.map((item) => item.id)).toEqual(["b-bonton", "a-tbo", "z-tbo"]);
    expect(result.flights.map((item) => item.currencyRank)).toEqual([1, 2, 3]);
    expect(result.ranking.comparable).toBe(true);
    expect(result.ranking.globallyCheapestGuaranteed).toBe(false);
    expect(result.ranking.payablePriceSemanticsVerified).toBe(true);
    expect(result.ranking.provisional).toBe(false);
    expect(result.ranking.criteria).toEqual(["price", "duration", "stops"]);
  });

  it("prioritizes the provider with the larger wallet balance", () => {
    const result = rankUnifiedFlights([
      flight("bonton-expensive", "BONTON", 8000),
      flight("tbo-cheaper", "TBO", 7000),
    ], ["price", "duration", "stops"], {
      TBO: 25000,
      BONTON: 50000,
    });

    expect(result.flights.map((item) => item.id)).toEqual([
      "bonton-expensive",
      "tbo-cheaper",
    ]);
    expect(result.ranking.providerBalances).toEqual({
      TBO: 25000,
      BONTON: 50000,
    });
  });

  it("does not compare amounts across currencies", () => {
    const result = rankUnifiedFlights([
      flight("usd", "TBO", 100, "USD"),
      flight("inr", "BONTON", 9000, "INR"),
    ]);

    expect(result.ranking.comparable).toBe(false);
    expect(result.ranking.currencies).toEqual(["INR", "USD"]);
    expect(result.flights.map((item) => item.currency)).toEqual(["INR", "USD"]);
    expect(result.ranking.provisional).toBe(true);
  });

  it("marks incomplete price data provisional", () => {
    const missingPrice = flight("unknown", "TBO", null);
    const result = rankUnifiedFlights([missingPrice]);

    expect(result.ranking.provisional).toBe(true);
    expect(result.ranking.comparable).toBe(false);
  });

  it("uses the requested criteria order and leaves unknown currency values last", () => {
    const result = rankUnifiedFlights([
      flight("cheap-slow", "TBO", 100, "INR"),
      { ...flight("fast-expensive", "BONTON", 900, "INR"), durationMinutes: 60 },
      flight("unknown-currency", "TBO", 1, null),
    ], ["duration", "price"]);

    expect(result.flights.map((item) => item.id)).toEqual([
      "fast-expensive",
      "cheap-slow",
      "unknown-currency",
    ]);
    expect(result.ranking.criteria).toEqual(["duration", "price"]);
  });

  it("rejects unknown, duplicate, or empty ranking criteria", () => {
    expect(parseRankingCriteria(undefined)).toEqual(["price", "duration", "stops"]);
    expect(parseRankingCriteria(["duration", "price"])).toEqual(["duration", "price"]);
    expect(parseRankingCriteria(["price", "price"])).toBeNull();
    expect(parseRankingCriteria(["airline"])).toBeNull();
    expect(parseRankingCriteria([])).toBeNull();
  });
});
