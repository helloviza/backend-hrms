// The flight search balancer's pure parts: twin key, merge, order, balance
// gating, Bonton's time budget, PG charge. Route-level behaviour (search,
// wallet check, checkout) is in routes/sbt.bonton.test.ts.
import { describe, it, expect, afterEach } from "vitest";
import {
  twinKey, bagOf, balanceFlightLists, sortBalanced, gateList, gateResults, noneDropped,
  withinGrace, addPgToSelling, bontonPgByResultIndex, sellingPriceOf,
} from "./sbtFlightBalancer.js";

type AnyObj = Record<string, any>;
const seg = (over: AnyObj = {}) => ({
  Airline: { AirlineCode: "ZZ", FlightNumber: "101", FareClass: "SAVER" }, CabinClass: 2, Baggage: "15 KG",
  Origin: { Airport: { AirportCode: "DEL" }, DepTime: "2027-02-10T06:00:00" },
  Destination: { Airport: { AirportCode: "BOM" }, ArrTime: "2027-02-10T08:10:00" }, ...over,
});
const fare = (ri: string, published: number, over: AnyObj = {}, segs: AnyObj[] = [seg()]) => ({
  ResultIndex: ri, IsRefundable: true, Fare: { PublishedFare: published, OfferedFare: published - 200 }, Segments: [segs], ...over,
});
const price = (f: AnyObj) => Number(f.Fare.PublishedFare);

afterEach(() => { delete process.env.SBT_BONTON_PG_CHARGE_PCT; delete process.env.TBO_BALANCE_BUFFER; delete process.env.BONTON_FLOAT_BUFFER; });

describe("twinKey", () => {
  it("the same product from both suppliers has one key, whatever the spelling", () => {
    const tbo = fare("OB", 1, {}, [seg({ Airline: { AirlineCode: "zz", FlightNumber: "0101", FareClass: "saver" }, Baggage: "15 Kilograms" })]);
    const bon = fare("X2~a", 1, {}, [seg({ Baggage: "15 Kg" })]);
    expect(twinKey(tbo)).toBe(twinKey(bon));
  });

  it("every segment counts (a connection differs from a direct)", () => {
    const direct = fare("A", 1);
    const via = fare("B", 1, {}, [seg(), seg({ Airline: { AirlineCode: "ZZ", FlightNumber: "102", FareClass: "SAVER" } })]);
    expect(twinKey(direct)).not.toBe(twinKey(via));
  });

  it("no segments: no key (never anyone's twin)", () => {
    expect(twinKey({ ResultIndex: "X", Fare: {} })).toBe("");
  });

  it("baggage spellings", () => {
    expect(bagOf("15 KG")).toBe("15KG");
    expect(bagOf("15Kg")).toBe("15KG");
    expect(bagOf("1 PC")).toBe("1PC");
    expect(bagOf("2 Pieces")).toBe("2PC");
    expect(bagOf("")).toBe("");
  });
});

describe("balanceFlightLists", () => {
  it("no Bonton fare: TBO's list comes back as it is (same array)", () => {
    const tbo = [fare("B", 9), fare("A", 1)];
    expect(balanceFlightLists(tbo, [], price).list).toBe(tbo);
  });

  it("strictly cheaper Bonton twin replaces; equal keeps TBO; more expensive keeps TBO", () => {
    expect(balanceFlightLists([fare("T", 100)], [fare("X2~b", 99)], price).list.map((f) => f.ResultIndex)).toEqual(["X2~b"]);
    expect(balanceFlightLists([fare("T", 100)], [fare("X2~b", 100)], price).list.map((f) => f.ResultIndex)).toEqual(["T"]);
    expect(balanceFlightLists([fare("T", 100)], [fare("X2~b", 101)], price).list.map((f) => f.ResultIndex)).toEqual(["T"]);
  });

  it("counts what it replaced and what TBO kept", () => {
    const r = balanceFlightLists([fare("T1", 100), fare("T2", 120)], [fare("X2~b", 90)], price);
    expect(r.replaced).toBe(2);
    expect(r.list.map((f) => f.ResultIndex)).toEqual(["X2~b"]);
    const k = balanceFlightLists([fare("T1", 100), fare("T2", 80)], [fare("X2~b", 90)], price);
    expect(k.tboKept).toBe(1);
    expect(k.list.map((f) => f.ResultIndex)).toEqual(["T2", "T1"]);
  });

  it("Bonton's own twins collapse to its cheapest", () => {
    const r = balanceFlightLists([], [fare("X2~a", 100), fare("X2~b", 90)], price);
    expect(r.list.map((f) => f.ResultIndex)).toEqual(["X2~b"]);
  });
});

describe("sortBalanced", () => {
  it("price, then departure, then TBO before Bonton", () => {
    const list = [
      fare("X2~late", 100, {}, [seg({ Origin: { DepTime: "2027-02-10T09:00:00" } })]),
      fare("X2~same", 100, {}, [seg({ Airline: { AirlineCode: "QQ", FlightNumber: "1" } })]),
      fare("TBO", 100),
      fare("cheap", 50, {}, [seg({ Origin: { DepTime: "2027-02-10T23:00:00" } })]),
    ];
    expect(sortBalanced(list, price).map((f) => f.ResultIndex)).toEqual(["cheap", "TBO", "X2~same", "X2~late"]);
  });
});

describe("balance gating", () => {
  const tbo = fare("T", 1200); // net 1000
  const bon = fare("X2~b", 1200); // net 1000

  it("TBO: unreadable keeps all (same array); a known balance drops what it can't cover", () => {
    const list = [tbo];
    expect(gateList(list, { tbo: null, bonton: null })).toBe(list);
    expect(gateList(list, { tbo: 1000, bonton: null })).toEqual([tbo]);
    const d = noneDropped();
    expect(gateList(list, { tbo: 999, bonton: null }, d)).toEqual([]);
    expect(d).toEqual({ TBO: 1, BONTON: 0 });
  });

  it("Bonton: unreadable drops all (fail closed)", () => {
    expect(gateList([bon, tbo], { tbo: null, bonton: null })).toEqual([tbo]);
    expect(gateList([bon], { tbo: null, bonton: 5000 })).toEqual([bon]);
  });

  it("the buffer is kept in reserve", () => {
    process.env.TBO_BALANCE_BUFFER = "100";
    process.env.BONTON_FLOAT_BUFFER = "100";
    expect(gateList([tbo, bon], { tbo: 1050, bonton: 1050 })).toEqual([]);
  });

  it("nested Results ([[ob],[ib]])", () => {
    const d = noneDropped();
    expect(gateResults([[tbo], [fare("I", 5000)]], { tbo: 2000, bonton: null }, d)).toEqual([[tbo], []]);
    expect(d.TBO).toBe(1);
  });
});

describe("Bonton time budget", () => {
  it("late: the fallback, flagged", async () => {
    const slow = new Promise<number[]>((r) => setTimeout(() => r([1]), 200));
    expect(await withinGrace(slow, 20, [])).toEqual({ value: [], timedOut: true });
    // With a stop: told to stop, the search hands over what it has.
    const stop = new AbortController();
    const partial = new Promise<number[]>((r) => stop.signal.addEventListener("abort", () => r([7])));
    expect(await withinGrace(partial, 20, [], stop)).toEqual({ value: [7], timedOut: true });
  });
  it("in time: the value", async () => {
    expect(await withinGrace(Promise.resolve([1]), 50, [])).toEqual({ value: [1], timedOut: false });
  });
  it("a rejection is the fallback, never a throw", async () => {
    expect(await withinGrace(Promise.reject(new Error("x")), 50, [])).toEqual({ value: [], timedOut: false });
  });
});

describe("PG charge in search prices", () => {
  it("none set: nothing changes", () => {
    expect(bontonPgByResultIndex([[fare("X2~b", 1000)]]).size).toBe(0);
  });
  it("set: added to the Bonton selling fare only; the ranking price includes it", () => {
    process.env.SBT_BONTON_PG_CHARGE_PCT = "2";
    const raw = [fare("X2~b", 1000), fare("T", 1000)];
    const pg = bontonPgByResultIndex([raw]);
    expect(pg.get("X2~b")).toBe(20);
    const sold = { Response: { Results: [raw.map((f) => ({ ...f, Fare: { ...f.Fare, BaseFare: 800 } }))] } };
    addPgToSelling(sold, pg);
    expect(sold.Response.Results[0].map((f: AnyObj) => f.Fare.PublishedFare)).toEqual([1020, 1000]);
    const p = sellingPriceOf(0);
    expect(p(raw[0]) - p(raw[1])).toBe(20);
  });
});
