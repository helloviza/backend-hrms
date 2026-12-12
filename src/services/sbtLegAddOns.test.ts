// apps/backend/src/services/sbtLegAddOns.test.ts
//
// Each flight of a multi-leg trip keeps only its own seats / meals / bags, and
// ticketLCC's "NoMeal" placeholder is always for the flight being ticketed
// (incident 2026-12-12: the return was sent the outbound's NoMeal → TBO
// "Invalid Meal Data" → the retry found the TraceId expired).
import { describe, it, expect } from "vitest";
import { entryBelongsToLeg, ownLegAddOns, hasPricedAddOns, legFlightOfSave, type LegFlight } from "./sbtLegAddOns.js";
import { noMealRefFor, ownFlightOf } from "./tbo.flight.service.js";

const OB: LegFlight = { airlineCode: "IX", flightNumber: "1490", origin: "BLR", destination: "TRV" };
const IB: LegFlight = { airlineCode: "IX", flightNumber: "2548", origin: "TRV", destination: "BLR" };
const meal = (fn: string, o: string, d: string, codeV = "NoMeal", price = 0) =>
  ({ Code: codeV, Description: 2, AirlineCode: "IX", FlightNumber: fn, WayType: 2, Quantity: 1, Price: price, Currency: "INR", Origin: o, Destination: d });
const seatNode = (...seats: Array<[string, string, string, number]>) =>
  ({ SegmentSeat: seats.map(([c, o, d, p]) => ({ RowSeats: [{ Seats: [{ Code: c, Origin: o, Destination: d, Price: p }] }] })) });
// Fictional passenger.
const pax = (extra: Record<string, unknown> = {}) => ({ Title: "Mr", FirstName: "Arjun", LastName: "Testwala", PaxType: 1, IsLeadPax: true, ...extra });

describe("entryBelongsToLeg", () => {
  it("places each direction's entry on its own leg only", () => {
    expect(entryBelongsToLeg(meal("1490", "BLR", "TRV"), [OB, IB], 0)).toBe(true);
    expect(entryBelongsToLeg(meal("1490", "BLR", "TRV"), [OB, IB], 1)).toBe(false);
    expect(entryBelongsToLeg(meal("2548", "TRV", "BLR"), [OB, IB], 1)).toBe(true);
    expect(entryBelongsToLeg(meal("2548", "TRV", "BLR"), [OB, IB], 0)).toBe(false);
  });

  it("each segment of a connecting flight stays with its direction", () => {
    const ob: LegFlight = { flightNumber: "101", origin: "DEL", destination: "COK" };
    const ib: LegFlight = { flightNumber: "202", origin: "COK", destination: "DEL" };
    // DEL→BOM→COK outbound, COK→BLR→DEL return
    expect(entryBelongsToLeg({ Code: "S", Origin: "DEL", Destination: "BOM", FlightNumber: "101" }, [ob, ib], 0)).toBe(true);
    expect(entryBelongsToLeg({ Code: "S", Origin: "BOM", Destination: "COK", FlightNumber: "305" }, [ob, ib], 0)).toBe(true);
    expect(entryBelongsToLeg({ Code: "S", Origin: "COK", Destination: "BLR", FlightNumber: "202" }, [ob, ib], 1)).toBe(true);
    expect(entryBelongsToLeg({ Code: "S", Origin: "BLR", Destination: "DEL", FlightNumber: "406" }, [ob, ib], 1)).toBe(true);
    expect(entryBelongsToLeg({ Code: "S", Origin: "BLR", Destination: "DEL", FlightNumber: "406" }, [ob, ib], 0)).toBe(false);
  });

  it("another leg's flight number is never kept, even on a matching route", () => {
    expect(entryBelongsToLeg(meal("2548", "BLR", "TRV"), [OB, IB], 0)).toBe(false);
  });

  it("multi-city: when two legs' routes both match, the flight number decides", () => {
    const l1: LegFlight = { flightNumber: "11", origin: "DEL", destination: "BOM" };
    const l2: LegFlight = { flightNumber: "22", origin: "GOI", destination: "BOM" };
    const e = (fn: string) => ({ Code: "M", Origin: "GOI", Destination: "BOM", FlightNumber: fn });
    expect(entryBelongsToLeg(e("22"), [l1, l2], 1)).toBe(true);
    expect(entryBelongsToLeg(e("22"), [l1, l2], 0)).toBe(false);
    expect(entryBelongsToLeg(e(""), [l1, l2], 0)).toBe(false);
  });
});

describe("ownLegAddOns", () => {
  const both = [pax({
    MealDynamic: [meal("1490", "BLR", "TRV"), meal("2548", "TRV", "BLR")],
    Baggage: [{ Code: "XBPA", Price: 900, Origin: "TRV", Destination: "BLR", FlightNumber: "2548" }],
    SeatDynamic: [seatNode(["12A", "BLR", "TRV", 400], ["20C", "TRV", "BLR", 300])],
  })];

  it("the incident's lists: each leg ends up with its own meal, bag and seat", () => {
    const [ob] = ownLegAddOns(both, [OB, IB], 0);
    const [ib] = ownLegAddOns(both, [OB, IB], 1);
    expect(ob.MealDynamic.map((m: any) => m.FlightNumber)).toEqual(["1490"]);
    expect(ib.MealDynamic.map((m: any) => m.FlightNumber)).toEqual(["2548"]);
    expect(ob.Baggage).toBeUndefined();
    expect(ib.Baggage.map((b: any) => b.Code)).toEqual(["XBPA"]);
    expect(ob.SeatDynamic[0].SegmentSeat.map((s: any) => s.RowSeats[0].Seats[0].Code)).toEqual(["12A"]);
    expect(ib.SeatDynamic[0].SegmentSeat.map((s: any) => s.RowSeats[0].Seats[0].Code)).toEqual(["20C"]);
    expect(ob.FirstName).toBe("Arjun"); // the rest of the passenger untouched
  });

  it("an unknown route leaves the list exactly as sent", () => {
    expect(ownLegAddOns(both, [OB, { flightNumber: "2548" }], 1)).toBe(both);
  });

  it("hasPricedAddOns: NoMeal placeholders are not paid add-ons", () => {
    expect(hasPricedAddOns([pax({ MealDynamic: [meal("1490", "BLR", "TRV")] })])).toBe(false);
    expect(hasPricedAddOns([pax({ SeatDynamic: [seatNode(["12A", "BLR", "TRV", 400])] })])).toBe(true);
  });

  it("legFlightOfSave reads a booking-details save, with fallbacks", () => {
    expect(legFlightOfSave({ origin: { code: "trv" }, destination: { code: "BLR" }, flightNumber: "2548", airlineCode: "IX" }))
      .toEqual({ airlineCode: "IX", flightNumber: "2548", origin: "TRV", destination: "BLR" });
    expect(legFlightOfSave({ origin: { code: "TRV" } }, { destination: "BLR", flightNumber: "2548" }))
      .toEqual({ airlineCode: undefined, flightNumber: "2548", origin: "TRV", destination: "BLR" });
  });
});

describe("ticketLCC NoMeal placeholder (noMealRefFor / ownFlightOf)", () => {
  const incidentMeals = [meal("1490", "BLR", "TRV"), meal("2548", "TRV", "BLR")];

  it("the return leg (legFlight 2548) gets its own flight's placeholder, never rawMeals[0]", () => {
    const own = ownFlightOf({ legFlight: IB });
    expect(noMealRefFor(incidentMeals, own)?.FlightNumber).toBe("2548");
    expect(noMealRefFor(incidentMeals, own)?.Origin).toBe("TRV");
  });

  it("the outbound leg gets its own", () => {
    expect(noMealRefFor(incidentMeals, ownFlightOf({ legFlight: OB }))?.FlightNumber).toBe("1490");
  });

  it("own flight not in the list at all: the placeholder is built from the flight itself", () => {
    const ref = noMealRefFor([meal("1490", "BLR", "TRV")], ownFlightOf({ legFlight: IB }));
    expect([ref.FlightNumber, ref.Origin, ref.Destination, ref.AirlineCode]).toEqual(["2548", "TRV", "BLR", "IX"]);
  });

  it("quoted Segments (TBO shape) identify the flight before legFlight", () => {
    const segs = [[{ Airline: { AirlineCode: "IX", FlightNumber: "2548" },
      Origin: { Airport: { AirportCode: "TRV" } }, Destination: { Airport: { AirportCode: "BLR" } } }]];
    expect(noMealRefFor(incidentMeals, ownFlightOf({ Segments: segs, legFlight: OB }))?.FlightNumber).toBe("2548");
  });

  it("nothing identifies the flight (special return, one Ticket for both): first entry, as before", () => {
    expect(ownFlightOf({})).toBeNull();
    expect(noMealRefFor(incidentMeals, null)?.FlightNumber).toBe("1490");
  });
});
