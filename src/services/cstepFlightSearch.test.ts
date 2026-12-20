// apps/backend/src/services/cstepFlightSearch.test.ts
//
// The CSTEP Desk search against the LIVE suppliers' code path (TBO_ENV not
// mock), with the suppliers' answers stubbed at their client functions:
//   - TBO ok → results at the margined (selling) fare, +% and −%
//   - TBO non-success WITH results → still shown (as the SBT search does)
//   - TBO non-success, no results → ERROR carrying TBO's own message, logged,
//     and the response is marked partial — never a silent "OK"
//   - TBO "no result" → an honest empty OK
//   - Bonton → margin + its payment-gateway charge, exactly as SBT prices it
// Real: optionFromTboResult / signOption, sellingFlightResults, addPgToSelling.
// Stubbed: searchFlights, searchBontonOneWay, supplierOnFor, flightRouteMargins, logger.
import { describe, it, expect, vi, beforeEach } from "vitest";

process.env.JWT_SECRET ||= "qc";
delete process.env.TBO_ENV;

const tboSearch = vi.fn();
const bontonSearch = vi.fn();
const on = { TBO: true, BONTON: false };
let pct = 10;

vi.mock("./tbo.flight.service.js", () => ({ searchFlights: (...a: any[]) => tboSearch(...a) }));
vi.mock("./bonton/bontonFlights.js", () => ({ searchBontonOneWay: (...a: any[]) => bontonSearch(...a) }));
vi.mock("./flightSuppliers/settings.js", () => ({ supplierOnFor: async (s: "TBO" | "BONTON") => on[s] }));
vi.mock("./sbtMargin.js", async (orig) => ({ ...(await orig<any>()), flightRouteMargins: async () => ({ domestic: pct, international: pct }) }));
const { warn, fakeLog } = vi.hoisted(() => {
  const warn = vi.fn();
  const fakeLog: any = { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() };
  fakeLog.child = () => fakeLog;
  return { warn, fakeLog };
});
vi.mock("../utils/logger.js", () => ({ default: fakeLog }));

const { searchCstepFlights } = await import("./cstepFlightSearch.js");
const { applyMargin } = await import("../utils/margin.js");
const { bontonPgCharge } = await import("./bonton/bontonPg.js");
const { unsealSupplier } = await import("./cstepFlightOptions.js");
/** The supplier is sealed in each result — the test unseals it; a client cannot. */
const supplierOf = (o: any) => unsealSupplier(o.ref);

const flight = (ri: string, fno: string, net: number, dep = "2027-02-10T06:00:00") => ({
  ResultIndex: ri,
  Fare: { BaseFare: net - 700, Tax: 700, PublishedFare: net, OfferedFare: net - 120, TotalFare: net, Currency: "INR" },
  Segments: [[{
    Airline: { AirlineCode: fno.slice(0, 2), AirlineName: "QC Air", FlightNumber: fno.split("-")[1] },
    Origin: { Airport: { AirportCode: "DEL", CityName: "Delhi", CountryCode: "IN" }, DepTime: dep },
    Destination: { Airport: { AirportCode: "BOM", CityName: "Mumbai", CountryCode: "IN" }, ArrTime: "2027-02-10T08:15:00" },
    Duration: 135,
  }]],
});
const tboAnswer = (status: number, results: any[] = [], err?: { ErrorCode: number; ErrorMessage: string }) => ({
  Response: { ResponseStatus: status, Error: err ?? { ErrorCode: 0, ErrorMessage: "" }, Results: results.length ? [results] : [] },
});
const req = { workspaceObjectId: "ws1" };
const input = { direction: "ONWARD" as const, origin: "DEL", destination: "BOM", date: "2027-02-10" };

beforeEach(() => {
  tboSearch.mockReset();
  bontonSearch.mockReset();
  warn.mockReset();
  on.TBO = true;
  on.BONTON = false;
  pct = 10;
  delete process.env.SBT_BONTON_PG_CHARGE_PCT;
});

describe("TBO", () => {
  it("+10%: the fare shown is the selling fare (margin on the published net)", async () => {
    tboSearch.mockResolvedValue(tboAnswer(1, [flight("OB1", "6E-2341", 4300), flight("OB2", "AI-864", 6300)]));
    const r = await searchCstepFlights(req, "case1", input);
    expect(r.results.map((o) => o.fare)).toEqual([applyMargin(4300, 10), applyMargin(6300, 10)]);
    expect(r.results[0].fare).toBe(4730);
    expect(r).toMatchObject({ partial: false, suppliers: [{ source: "TBO", status: "OK", count: 2 }, { source: "BONTON", status: "OFF", count: 0 }] });
    // Asked on the searched day, one adult, economy — as the SBT search does.
    expect(tboSearch).toHaveBeenCalledWith(expect.objectContaining({ origin: "DEL", destination: "BOM", departDate: "2027-02-10", adults: 1, cabinClass: 2 }));
  });
  it("−5%: the fare shown is below the net", async () => {
    pct = -5;
    tboSearch.mockResolvedValue(tboAnswer(1, [flight("OB1", "6E-2341", 4300)]));
    const r = await searchCstepFlights(req, "case1", input);
    expect(r.results[0].fare).toBe(applyMargin(4300, -5));
    expect(r.results[0].fare).toBe(4085);
  });
  it("a failure carries TBO's own reason, is logged, and marks the answer partial", async () => {
    tboSearch.mockResolvedValue(tboAnswer(3, [], { ErrorCode: 3, ErrorMessage: "Departure Date can not less than today date" }));
    const r = await searchCstepFlights(req, "case1", input);
    expect(r.results).toEqual([]);
    expect(r.partial).toBe(true);
    expect(r.suppliers[0]).toEqual({ source: "TBO", status: "ERROR", count: 0, message: "Departure Date can not less than today date" });
    expect(warn).toHaveBeenCalledWith("[CSTEP flight options] TBO search failed", expect.objectContaining({ errCode: 3, errMsg: "Departure Date can not less than today date" }));
  });
  it("results that come with a non-success status are still shown (margined)", async () => {
    tboSearch.mockResolvedValue(tboAnswer(2, [flight("OB1", "6E-2341", 4300)], { ErrorCode: 25, ErrorMessage: "Partial" }));
    const r = await searchCstepFlights(req, "case1", input);
    expect(r.results.map((o) => o.fare)).toEqual([4730]);
    expect(r.suppliers[0]).toMatchObject({ status: "OK", count: 1 });
  });
  it("'no result' is an honest empty answer, not a failure", async () => {
    tboSearch.mockResolvedValue(tboAnswer(2, [], { ErrorCode: 25, ErrorMessage: "No Result Found" }));
    const r = await searchCstepFlights(req, "case1", input);
    expect(r).toMatchObject({ results: [], partial: false, suppliers: [{ status: "OK", count: 0 }, { status: "OFF" }] });
  });
  it("a thrown error is ERROR with a plain reason", async () => {
    tboSearch.mockRejectedValue(new Error("socket hang up"));
    const r = await searchCstepFlights(req, "case1", input);
    expect(r.suppliers[0]).toEqual({ source: "TBO", status: "ERROR", count: 0, message: "The supplier could not be reached" });
    expect(r.partial).toBe(true);
  });
});

describe("Bonton — priced exactly as the SBT search prices it", () => {
  it("margin, then its payment-gateway charge on the selling fare", async () => {
    on.BONTON = true;
    process.env.SBT_BONTON_PG_CHARGE_PCT = "2";
    tboSearch.mockResolvedValue(tboAnswer(1, [flight("OB1", "6E-2341", 4300)]));
    bontonSearch.mockResolvedValue([flight("X2~abc", "QP-1101", 4000, "2027-02-10T07:00:00")]);
    const r = await searchCstepFlights(req, "case1", input);
    expect(r.results.every((o) => o.source === "LIVE")).toBe(true);
    const bt = r.results.find((o) => supplierOf(o) === "BONTON")!;
    expect(bt.fare).toBe(applyMargin(4000, 10) + bontonPgCharge(4000));
    expect(bt.fare).toBe(4400 + 80);
    expect(r.results.find((o) => supplierOf(o) === "TBO")!.fare).toBe(4730);
    expect(r.partial).toBe(false);
  });
  it("Bonton up, TBO down → partial, TBO's reason kept", async () => {
    on.BONTON = true;
    tboSearch.mockResolvedValue(tboAnswer(3, [], { ErrorCode: 2, ErrorMessage: "Invalid TokenId" }));
    bontonSearch.mockResolvedValue([flight("X2~abc", "QP-1101", 4000)]);
    const r = await searchCstepFlights(req, "case1", input);
    expect(r.results.map(supplierOf)).toEqual(["BONTON"]);
    expect(JSON.stringify(r.results, (k, v) => (k === "ref" || k === "sig" ? undefined : v))).not.toMatch(/TBO|BONTON/);
    expect(r.partial).toBe(true);
    expect(r.suppliers).toEqual([
      { source: "TBO", status: "ERROR", count: 0, message: "Invalid TokenId" },
      { source: "BONTON", status: "OK", count: 1 },
    ]);
  });
});
