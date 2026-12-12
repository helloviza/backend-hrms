// apps/backend/src/services/sbtFlightCancel.exact.test.ts
//
// The Cancel preview shows the airline's exact fee from wherever TBO put it.
// Fixtures are shaped exactly like TBO's real replies (read 2026-12-13 for an
// Akasa corporate booking); every value is fictional (route BLR-HYD, ₹150):
//   • FareQuote  Response.Results.MiniFareRules — an array of arrays of
//     { CFARExcludedDetails, JourneyPoints, Type, From, To, Unit, Details,
//       OnlineReissueAllowed, OnlineRefundAllowed }, Unit "HOURS" / "Hours";
//   • FareRule   Response.FareRules[].MiniFareRules — an OBJECT
//     { Currency, Rules: [{ DepartureType, FromDuration "PT3H", ToDuration null,
//       Type 0|1, PaxPenalties: [{ AirlineFee, Currency, PassengerType }] }] },
//     beside an empty 23-character HTML FareRuleDetail;
//   • GetBookingDetails — MiniFareRules [], FareRules with only the empty HTML
//     shell, PenaltyCharges { ReissueCharge: "", CancellationCharge: "" };
//   • a FareRuleDetail written as an HTML table ("3 hours and above",
//     "Adult INR 150.00"), as other airlines send it;
//   • prod's "[TBO] {…}" log lines, for bookings saved before the rules were kept.
import { describe, it, expect } from "vitest";
import {
  bandsFor, bandsFromFareRules, bandsFromRuleText, ruleTextLines, bookingBands, bookingNonRefundable,
  estimateFromBands, flightCancelPreview, withFetchedRules, structuredFareRules,
} from "./sbtFlightCancel.js";
import { rulesFromTboLogLines } from "./sbtFlightCancelRulesFromLog.js";

const NOW = new Date("2026-12-13T06:30:00.000Z"); // 13 Dec 12:00 IST
const DEP = "2026-12-28T19:05:00";
const BLR = { code: "BLR", city: "Bengaluru" };
const HTML_SHELL = "<ul><li></li></ul><br/>"; // 23 chars, no rule in it

// FareQuote Response.Results.MiniFareRules (nested: one array per journey).
const FQ_MINI = [[
  { CFARExcludedDetails: null, JourneyPoints: "BLR-HYD", Type: "Cancellation", From: "2", To: "", Unit: "HOURS", Details: "INR 150", OnlineReissueAllowed: false, OnlineRefundAllowed: false },
  { CFARExcludedDetails: null, JourneyPoints: "BLR-HYD", Type: "Reissue", From: "0", To: "2", Unit: "Hours", Details: "100%", OnlineReissueAllowed: false, OnlineRefundAllowed: false },
  { CFARExcludedDetails: null, JourneyPoints: "BLR-HYD", Type: "Reissue", From: "2", To: "", Unit: "HOURS", Details: "NIL", OnlineReissueAllowed: false, OnlineRefundAllowed: false },
  { CFARExcludedDetails: null, JourneyPoints: "BLR-HYD", Type: "Cancellation", From: "0", To: "2", Unit: "Hours", Details: "100%", OnlineReissueAllowed: false, OnlineRefundAllowed: false },
]];
// FareRule Response.FareRules[] (structured, MiniFareRules is an object).
const FR_RULES = [{
  Origin: "BLR", Destination: "HYD", Airline: "XY", FareBasisCode: "TSTCORP1", FareRuleDetail: HTML_SHELL, FareRestriction: null,
  MiniFareRules: { Currency: "", Rules: [
    { DepartureType: "BEFORE DEPARTURE", FromDuration: "PT3H", PaxPenalties: [{ AirlineFee: 150, Currency: "INR", PassengerType: 1 }], ToDuration: null, Type: 0 },
    { DepartureType: "BEFORE DEPARTURE", FromDuration: "PT3H", PaxPenalties: [{ AirlineFee: 0, Currency: "INR", PassengerType: 1 }], ToDuration: null, Type: 1 },
  ] },
}];
// GetBookingDetails Response.FlightItinerary — no rule anywhere.
const GBD_EMPTY = { Response: { ResponseStatus: 1, FlightItinerary: {
  MiniFareRules: [], CancellationCharges: null, PenaltyCharges: { ReissueCharge: "", CancellationCharge: "" },
  FareRules: [{ Origin: "BLR", Destination: "HYD", Airline: "XY", FareBasisCode: "TSTCORP1", FareRuleDetail: HTML_SHELL, FareRuleIndex: "", FareInclusions: [] }],
} } };
// A FareRuleDetail written as an HTML table.
const HTML_TABLE = "<p><b>Cancellation</b></p><table><tr><th>Time before departure</th><th>Charges</th></tr>"
  + "<tr><td>3 hours and above</td><td>Adult INR 150.00, Child INR 150.00</td></tr>"
  + "<tr><td>0 to 3 hours</td><td>Non Refundable</td></tr></table>"
  + "<p><b>Date change</b></p><table><tr><td>3 hours and above</td><td>Adult INR 0.00</td></tr></table>"
  + "<p>GST, RAF &amp; any other applicable charges are extra.</p>";

const adult = { paxType: "adult" };
const base = (extra: Record<string, unknown> = {}) => ({
  _id: undefined, bookingId: "91000002", ticketingStatus: "TICKETED", isLCC: true, traceId: "trace-test-0001",
  airlineCode: "XY", flightNumber: "1234", origin: BLR, destination: { code: "HYD", city: "Hyderabad" },
  totalFare: 10805, netAmount: 10737.58, extras: 0, departureTime: DEP, passengers: [adult],
  createdAt: new Date("2026-12-12T15:31:01.000Z"),
  raw: { MiniFareRules: [], Response: { Response: { FlightItinerary: { MiniFareRules: [], FareRules: [{ FareRuleDetail: HTML_SHELL }] } } } },
  cancelPolicies: [{ Origin: "BLR", Destination: "HYD", FareRuleDetail: HTML_SHELL, FareRestriction: null }],
  ...extra,
});

describe("where TBO puts the fee — every shape is read", () => {
  it("FareQuote MiniFareRules (array of arrays, Unit HOURS/Hours, 'INR 150', '100%')", () => {
    const b = bandsFor(FQ_MINI, "Cancellation");
    expect(b.map((x) => [x.journey, x.fromH, x.toH, x.fee])).toEqual([
      ["BLR-HYD", 2, null, { kind: "amount", amount: 150 }],
      ["BLR-HYD", 0, 2, { kind: "none" }],
    ]);
  });

  it("FareRule FareRules[].MiniFareRules object (Rules, PT3H, PaxPenalties per type)", () => {
    const b = bandsFromFareRules(FR_RULES, "Cancellation");
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ journey: "BLR-HYD", fromH: 3, toH: null, paxFees: { 1: { kind: "amount", amount: 150 } } });
    expect(bandsFromFareRules(FR_RULES, "Reissue")[0].paxFees).toEqual({ 1: { kind: "amount", amount: 0 } });
  });

  it("an HTML table in FareRuleDetail: windows, per-passenger fees, its own Cancellation section", () => {
    expect(ruleTextLines(HTML_TABLE)).toContain("3 hours and above : Adult INR 150.00, Child INR 150.00");
    const c = bandsFromRuleText(HTML_TABLE, "Cancellation", "BLR-HYD");
    expect(c.map((x) => [x.fromH, x.toH, x.paxFees ?? x.fee])).toEqual([
      [3, null, { 1: { kind: "amount", amount: 150 }, 2: { kind: "amount", amount: 150 } }],
      [0, 3, { kind: "none" }],
    ]);
    expect(bandsFromRuleText(HTML_TABLE, "Reissue", "BLR-HYD").map((x) => [x.fromH, x.paxFees])).toEqual([[3, { 1: { kind: "amount", amount: 0 } }]]);
    // A plain-text line naming its type works without a heading.
    expect(bandsFromRuleText("Cancellation fee 24 hrs and above: INR 3,000 | Within 24 hrs: 100%", "Cancellation"))
      .toHaveLength(0); // one line, two windows: not split, so not guessed
    expect(bandsFromRuleText("Cancellation: 24 hrs and above INR 3,000\nCancellation: within 24 hrs 100%", "Cancellation").map((x) => [x.fromH, x.toH, x.fee]))
      .toEqual([[24, null, { kind: "amount", amount: 3000 }], [0, 24, { kind: "none" }]]);
    // An empty HTML shell has no lines (as GetBookingDetails sends it).
    expect(ruleTextLines(HTML_SHELL)).toEqual([]);
  });

  it("a per-window 'Non Refundable' row does not make the whole fare non-refundable", () => {
    expect(bookingNonRefundable({ cancelPolicies: [{ FareRuleDetail: HTML_TABLE }] })).toBe(false);
    expect(bookingNonRefundable({ cancelPolicies: [{ FareRuleDetail: "This fare is Non Refundable." }] })).toBe(true);
  });
});

describe("the preview shows the exact fee + GST and the refund worked out from it", () => {
  it("new booking (FareQuote rules kept at save): ₹150 + GST = ₹177, refund = paid − service fee − 177", async () => {
    const p = await flightCancelPreview(base({ raw: { MiniFareRules: FQ_MINI } }), { now: NOW, liveCharges: null, bookingDetails: null });
    expect(p).toMatchObject({ chargeSource: "FARE_RULES", airlineFee: 150, airlineFeeGst: 27, cancellationCharge: 177, serviceFee: 67.42, refundAmount: 10560.58 });
    expect(p.cancellationCharge! + p.serviceFee + p.refundAmount!).toBeCloseTo(10805, 2);
  });

  it("a fare rule only as an HTML table (Ticket reply cancelPolicies) — 2 adults ₹300 + GST", async () => {
    const p = await flightCancelPreview(base({ cancelPolicies: [{ Origin: "BLR", Destination: "HYD", FareRuleDetail: HTML_TABLE }], passengers: [adult, adult] }),
      { now: NOW, liveCharges: null, bookingDetails: null });
    expect(p).toMatchObject({ chargeSource: "FARE_RULES", airlineFee: 300, airlineFeeGst: 54, cancellationCharge: 354 });
  });

  it("old booking, GetBookingDetails has no rule (real shape) → sentence only; a text table there is kept and used", async () => {
    let calls = 0;
    const p = await flightCancelPreview(base(), { now: NOW, liveCharges: null, bookingDetails: async () => { calls++; return GBD_EMPTY; } });
    expect(p).toMatchObject({ chargeSource: "NONE", cancellationCharge: null, refundAmount: null });
    expect(calls).toBe(1);
    const withText = await withFetchedRules(base(), async () => ({ Response: { FlightItinerary: { MiniFareRules: [], FareRules: [{ Origin: "BLR", Destination: "HYD", FareRuleDetail: HTML_TABLE }] } } }), NOW);
    expect(withText.cancelRules.fareRules).toHaveLength(1);
    const kept = (await withFetchedRules(base(), async () => GBD_EMPTY, NOW)).cancelRules;
    expect(kept).toMatchObject({ source: "GET_BOOKING_DETAILS", miniFareRules: [], fareRules: [] }); // the empty shell is not kept
    expect((await flightCancelPreview(withText, { now: NOW, liveCharges: null, bookingDetails: null })).airlineFee).toBe(150);
  });

  it("rules backfilled from the TBO log: the FareRule's structured rule is used first (3 h, as TBO's page shows)", async () => {
    const b = base({ cancelRules: { source: "TBO_LOG", fetchedAt: NOW, miniFareRules: FQ_MINI, fareRules: FR_RULES } });
    expect(bookingBands(b, "Cancellation")[0]).toMatchObject({ fromH: 3, text: "Adult INR 150.00" });
    const p = await flightCancelPreview(b, { now: NOW, liveCharges: null, bookingDetails: async () => { throw new Error("must not be asked"); } });
    expect(p).toMatchObject({ chargeSource: "FARE_RULES", airlineFee: 150, cancellationCharge: 177, refundAmount: 10560.58 });
    // 2.5 h before departure: the FareRule says nothing there (from 3 h) — no number, never the FareQuote's cheaper band.
    const late = estimateFromBands({ bands: bookingBands(b, "Cancellation"), departureTime: DEP, origin: BLR, passengers: [adult], now: new Date("2026-12-28T11:05:00.000Z") });
    expect(late.kind).toBe("NONE");
  });
});

describe("rulesFromTboLogLines — the booking's own FareQuote / FareRule from prod's [TBO] lines", () => {
  const seg = (airline: string, no: string, from: string) => ({ Airline: { AirlineCode: airline, FlightNumber: no }, Origin: { Airport: { AirportCode: from } } });
  const line = (o: Record<string, unknown>) => `[TBO] ${JSON.stringify({ tag: "[TBO]", clientReferenceId: null, bookingId: null, durationMs: 700, ...o })}`;
  const LINES = [
    line({ method: "FareRule", traceId: "trace-test-0001", timestamp: "2026-12-12T15:30:27.428Z", request: { TraceId: "trace-test-0001", ResultIndex: "OB7[TBO]abc" }, response: { Response: { ResponseStatus: 1, FareRules: FR_RULES } } }),
    line({ method: "FareQuote", traceId: "trace-test-0001", timestamp: "2026-12-12T15:30:28.130Z", request: { ResultIndex: "OB7[TBO]abc" }, response: { Response: { ResponseStatus: 1, Results: { Segments: [[seg("XY", "1234", "BLR")]], MiniFareRules: FQ_MINI, FareRules: [{ FareRuleDetail: "" }] } } } }),
    // Another fare the user looked at in the same search: not this flight.
    line({ method: "FareQuote", traceId: "trace-test-0001", timestamp: "2026-12-12T15:29:00.000Z", request: { ResultIndex: "OB9[TBO]def" }, response: { Response: { Results: { Segments: [[seg("XY", "5678", "BLR")]], MiniFareRules: [[{ JourneyPoints: "BLR-HYD", Type: "Cancellation", From: "0", To: "", Unit: "HOURS", Details: "INR 3500" }]] } } } }),
    line({ method: "SSR", traceId: "trace-test-0001", timestamp: "2026-12-12T15:30:28.856Z", request: { ResultIndex: "OB7[TBO]abc" }, response: { Response: {} } }),
    // A different search.
    line({ method: "FareQuote", traceId: "trace-other", timestamp: "2026-12-12T15:30:28.000Z", request: { ResultIndex: "OB7[TBO]abc" }, response: { Response: { Results: { Segments: [[seg("XY", "1234", "BLR")]], MiniFareRules: [[{ JourneyPoints: "BLR-HYD", Type: "Cancellation", From: "0", To: "", Unit: "HOURS", Details: "INR 1" }]] } } } }),
    "[TBO] GetBookingDetails traceId=no-trace stdout-stringify-failed=x",
  ];

  it("picks this flight's FareQuote and the FareRule of the same result", () => {
    const r = rulesFromTboLogLines(LINES, base())!;
    expect(r.resultIndex).toBe("OB7[TBO]abc");
    expect(bandsFor(r.miniFareRules, "Cancellation").map((x) => x.text)).toEqual(["INR 150", "100%"]);
    expect(r.fareRules).toEqual([{ Origin: "BLR", Destination: "HYD", Airline: "XY", FareBasisCode: "TSTCORP1", MiniFareRules: FR_RULES[0].MiniFareRules }]);
  });

  it("no matching flight, or only quotes after the booking was saved → nothing (never another fare's rules)", () => {
    expect(rulesFromTboLogLines(LINES, base({ flightNumber: "9999" }))).toBeNull();
    expect(rulesFromTboLogLines(LINES, base({ createdAt: new Date("2026-12-12T15:00:00.000Z") }))).toBeNull();
    expect(rulesFromTboLogLines(LINES, base({ traceId: "" }))).toBeNull();
  });
});

describe("new bookings keep the FareRule reply's rules (structuredFareRules) and they win", () => {
  it("keeps only FareRules entries carrying structured rules, as TBO sends them", () => {
    const reply = { Response: { ResponseStatus: 1, TraceId: "t", FareRules: [...FR_RULES, { Origin: "HYD", Destination: "BLR", FareRuleDetail: HTML_SHELL }] } };
    expect(structuredFareRules(reply)).toEqual([{ Origin: "BLR", Destination: "HYD", Airline: "XY", FareBasisCode: "TSTCORP1", MiniFareRules: FR_RULES[0].MiniFareRules }]);
    expect(structuredFareRules({ Response: { ResponseStatus: 1, FareRules: [{ FareRuleDetail: HTML_SHELL }] } })).toEqual([]);
    expect(structuredFareRules(null)).toEqual([]);
  });

  it("booking with both: the FareRule rule (from 3 h) wins over the FareQuote's list (from 2 h)", async () => {
    const b = base({ raw: { MiniFareRules: FQ_MINI }, cancelRules: { source: "FARE_RULE", fetchedAt: NOW, fareRules: structuredFareRules({ Response: { FareRules: FR_RULES } }), miniFareRules: [] } });
    expect(bookingBands(b, "Cancellation").map((x) => [x.fromH, x.toH, x.text])).toEqual([[3, null, "Adult INR 150.00"]]);
    expect(bookingBands(b, "Reissue").map((x) => [x.fromH, x.text])).toEqual([[3, "Adult INR 0.00"]]);
    const p = await flightCancelPreview(b, { now: NOW, liveCharges: null, bookingDetails: async () => { throw new Error("must not be asked"); } });
    expect(p).toMatchObject({ chargeSource: "FARE_RULES", airlineFee: 150, cancellationCharge: 177 });
    // Without the FareRule rules the FareQuote list still prices it.
    expect(bookingBands(base({ raw: { MiniFareRules: FQ_MINI } }), "Cancellation")[0]).toMatchObject({ fromH: 2, text: "INR 150" });
  });
});
