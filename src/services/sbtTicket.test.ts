// The SBT flight e-ticket: refund status from the booked fare, one design
// (the shared v3 template) for one-way, round trip and multi-city.
//
// Incident 2026-12-12: a round trip on a low-cost carrier's corporate fare
// (TBO: IsRefundable true at FareQuote, NonRefundable false on the Ticket
// reply) printed "NON-REFUNDABLE" — the template read isLCC, and the save
// looked for FlightItinerary.IsRefundable, which the Ticket reply lacks.
// All names and references below are fictional.
import { describe, it, expect } from "vitest";
import { generateTicketHTML, tripRefundStatus } from "@plumtrips/shared/voucher-templates/ticketGenerator";
import { bookedFareRefundable, bookingRefundable, orderLegs, sbtTicketHTML, ticketBookingOf, tripDisplayPrice } from "./sbtTicket.js";
import { adaptFlight } from "./voucherAdapter.js";

const NOW = new Date("2026-12-12T10:00:00Z");
const GROUP = "grp-fictional-1";

/** A saved SBTBooking as the Ticket reply leaves it (no IsRefundable; NonRefundable stated, null = not stated). */
function saved(over: Record<string, any> = {}, nonRefundable: boolean | null = false): Record<string, any> {
  return {
    _id: "64b000000000000000000001",
    pnr: "ZXQ1AB", bookingId: "90000001", ticketId: "", status: "CONFIRMED",
    origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
    departureTime: "2026-12-20T07:00:00", arrivalTime: "2026-12-20T09:10:00",
    airlineCode: "QP", airlineName: "Akasa Air", flightNumber: "QP 1101", cabin: 2,
    passengers: [{ title: "Mr", firstName: "Aarav", lastName: "Kulkarni", paxType: "adult", isLead: true, email: "aarav@example.test", phone: "9000000000" }],
    totalFare: 6400, baseFare: 5200, taxes: 1200, extras: 0, currency: "INR",
    isLCC: true,
    bookedAt: new Date("2026-12-12T15:30:00Z"), createdAt: new Date("2026-12-12T15:30:00Z"),
    raw: { Response: { Response: { FlightItinerary: { IsLCC: true, ResultFareType: "RegularFare", FareClassification: "Corporate#rgb(1,2,3)", ...(nonRefundable === null ? {} : { NonRefundable: nonRefundable }) } } } },
    ...over,
  };
}
const roundTrip = (obNonRef: boolean | null = false, ibNonRef: boolean | null = false) => [
  // stored out of order on purpose: the ticket orders by legIndex
  saved({ _id: "64b000000000000000000002", pnr: "ZXQ2CD", bookingId: "90000002", flightNumber: "QP 1102", origin: { code: "BOM", city: "Mumbai" }, destination: { code: "DEL", city: "Delhi" }, departureTime: "2026-12-24T18:00:00", arrivalTime: "2026-12-24T20:05:00", totalFare: 5900, tripType: "RETURN", multiCityGroupId: GROUP, legIndex: 1, legCount: 2 }, ibNonRef),
  saved({ tripType: "RETURN", multiCityGroupId: GROUP, legIndex: 0, legCount: 2 }, obNonRef),
];
const multiCity = () => [
  saved({ multiCityGroupId: GROUP, legIndex: 0, legCount: 3, tripType: "MULTI_CITY" }),
  saved({ _id: "64b000000000000000000003", pnr: "ZXQ3EF", flightNumber: "QP 1201", origin: { code: "BOM", city: "Mumbai" }, destination: { code: "BLR", city: "Bengaluru" }, multiCityGroupId: GROUP, legIndex: 1, legCount: 3, tripType: "MULTI_CITY" }),
  saved({ _id: "64b000000000000000000004", pnr: "ZXQ4GH", flightNumber: "QP 1301", origin: { code: "BLR", city: "Bengaluru" }, destination: { code: "DEL", city: "Delhi" }, multiCityGroupId: GROUP, legIndex: 2, legCount: 3, tripType: "MULTI_CITY" }),
];

const between = (h: string, from: string, to: string) => {
  const a = h.indexOf(`data-block="${from}"`);
  const b = h.indexOf(`data-block="${to}"`, a + 1);
  return a < 0 ? "" : h.slice(a, b < 0 ? undefined : b);
};
const count = (h: string, s: string) => h.split(s).length - 1;
const REFUNDABLE = "Refundable (cancellation charges as per fare rules)";

describe("bookedFareRefundable: the booked fare as TBO stated it", () => {
  const fi = (x: Record<string, unknown>) => ({ Response: { Response: { FlightItinerary: x } } });
  it("IsRefundable when present (Book / GetBookingDetails)", () => {
    expect(bookedFareRefundable(fi({ IsRefundable: true }))).toBe(true);
    expect(bookedFareRefundable(fi({ IsRefundable: false, NonRefundable: false }))).toBe(false);
  });
  it("else NonRefundable (the Ticket reply carries only that)", () => {
    expect(bookedFareRefundable(fi({ NonRefundable: false }))).toBe(true);
    expect(bookedFareRefundable(fi({ NonRefundable: true }))).toBe(false);
    expect(bookedFareRefundable({ Response: { FlightItinerary: { NonRefundable: false } } })).toBe(true);
  });
  it("neither, or no itinerary → unknown; IsLCC is never read", () => {
    expect(bookedFareRefundable(fi({ IsLCC: true }))).toBeUndefined();
    expect(bookedFareRefundable(fi({ IsRefundable: "true" }))).toBeUndefined();
    expect(bookedFareRefundable(null)).toBeUndefined();
    expect(bookedFareRefundable({})).toBeUndefined();
  });
  it("a saved booking: the stored flag wins, else its saved reply (older bookings)", () => {
    expect(bookingRefundable(saved({ isRefundable: false }))).toBe(false);
    expect(bookingRefundable(saved({}, false))).toBe(true);
    expect(bookingRefundable(saved({}, true))).toBe(false);
    expect(bookingRefundable(saved({}, null))).toBeNull();
  });
});

describe("refund status on the v3 e-ticket", () => {
  it("refundable fare on a low-cost carrier → Refundable, never Non-refundable (the incident)", async () => {
    const h = await sbtTicketHTML(roundTrip(false, false), { now: NOW });
    const info = between(h, "travel-info", "generated");
    expect(info).toContain('data-block="refundable"');
    expect(info).toContain(REFUNDABLE);
    expect(h).not.toContain('data-block="non-refundable"');
    expect(h.toLowerCase()).not.toContain("non-refundable");
  });
  it("non-refundable fare → Non-refundable, no Refundable claim", async () => {
    const h = await sbtTicketHTML([saved({}, true)], { now: NOW });
    const info = between(h, "travel-info", "generated");
    expect(info).toContain('data-block="non-refundable"');
    expect(info).toContain(">Non-refundable<");
    expect(h).not.toContain(REFUNDABLE);
    expect(h).not.toContain('data-block="refundable"');
  });
  it("unknown → neither", async () => {
    const h = await sbtTicketHTML([saved({}, null)], { now: NOW });
    expect(h).not.toContain('data-block="refundable"');
    expect(h).not.toContain('data-block="non-refundable"');
    expect(h).not.toContain('data-block="refund-status"');
    expect(h.toLowerCase()).not.toContain("refundable");
  });
  it("legs that differ → each leg listed, no trip-wide pill", async () => {
    const h = await sbtTicketHTML(roundTrip(false, true), { now: NOW });
    expect(h).not.toContain('data-block="refundable"');
    expect(h).not.toContain('data-block="non-refundable"');
    const info = between(h, "travel-info", "generated");
    expect(count(info, 'data-block="refund-status"')).toBe(2);
    expect(info).toMatch(/DEL.{0,20}BOM: Refundable \(cancellation charges as per fare rules\)/);
    expect(info).toMatch(/BOM.{0,20}DEL: Non-refundable/);
  });
  it("tripRefundStatus", () => {
    expect(tripRefundStatus([{ refundable: true }, { refundable: true }])).toBe("refundable");
    expect(tripRefundStatus([{ refundable: false }])).toBe("non-refundable");
    expect(tripRefundStatus([{ refundable: true }, { refundable: null }])).toBe("mixed");
    expect(tripRefundStatus([{ refundable: null }, {}])).toBeNull();
  });
});

describe("one design: one-way, round trip, multi-city", () => {
  it("one-way: the v3 ticket (logo, embedded font, A4 flow), one flight, one PNR", async () => {
    const h = await sbtTicketHTML([saved()], { now: NOW });
    expect(h).toContain("E-Ticket ZXQ1AB | PlumTrips");
    expect(h).toContain('alt="Plumtrips"');
    expect(h).toContain("@font-face");
    expect(h).toContain("size:A4");
    expect(count(h, 'data-block="flight"')).toBe(1);
    expect(count(h, 'data-block="pnr"')).toBe(1);
    expect(h).not.toContain('data-block="leg"');
    expect(h).toContain("Aarav");
  });
  it("round trip: both flights in one document, outbound first, each with its own PNR, the return labelled", async () => {
    const h = await sbtTicketHTML(roundTrip(), { now: NOW });
    expect(count(h, 'data-block="flight"')).toBe(2);
    expect(count(h, 'data-block="pnr"')).toBe(2);
    expect(h.indexOf("ZXQ1AB")).toBeLessThan(h.indexOf("ZXQ2CD"));
    expect(h).toContain("Leg 2 of 2 · Return");
    expect(h.indexOf("QP 1101")).toBeLessThan(h.indexOf("QP 1102"));
  });
  it("multi-city: every leg, in order", async () => {
    const h = await sbtTicketHTML(multiCity().reverse(), { now: NOW });
    expect(count(h, 'data-block="flight"')).toBe(3);
    expect(h).toContain("Leg 1 of 3");
    expect(h).toContain("Leg 3 of 3");
    expect(h.indexOf("QP 1101")).toBeLessThan(h.indexOf("QP 1201"));
    expect(h.indexOf("QP 1201")).toBeLessThan(h.indexOf("QP 1301"));
  });
  it("offer strip from /admin/sbt/offers when there is one; none → no strip", async () => {
    const offer = { title: "Fictional winter offer", description: "Ten percent off a fictional stay.", image: null };
    expect(await sbtTicketHTML([saved()], { now: NOW, offer })).toContain("Fictional winter offer");
    expect(await sbtTicketHTML([saved()], { now: NOW })).not.toContain("Fictional winter offer");
  });
  it("prints the traveller's price for the whole trip, once; never net or margin; no contact data", async () => {
    const legs = roundTrip().map((l) => ({ ...l, netFare: 4100, margin: 900, supplierNetFare: 4000 }));
    const h = await sbtTicketHTML(legs, { now: NOW });
    expect(h).toContain("12,300");
    expect(h).not.toContain("4,100");
    expect(h).not.toContain("4,000");
    expect(h).not.toContain("aarav@example.test");
    expect(h).not.toContain("9000000000");
  });
});

describe("mapping saved bookings", () => {
  it("ticketBookingOf: refundable from the booked fare; isLCC kept but separate", () => {
    const t = ticketBookingOf(saved({}, false));
    expect(t.isLCC).toBe(true);
    expect(t.refundable).toBe(true);
    expect(t.legLabel).toBeNull();
    expect(ticketBookingOf(roundTrip()[0]).legLabel).toBe("Return");
  });
  it("orderLegs / tripDisplayPrice", () => {
    expect(orderLegs(roundTrip()).map((l) => l.pnr)).toEqual(["ZXQ1AB", "ZXQ2CD"]);
    expect(tripDisplayPrice(roundTrip())).toEqual({ amount: 12300, currency: "INR", inclusiveOfTaxes: true });
    expect(tripDisplayPrice([saved({ totalFare: 0 })])).toBeNull();
  });
});

describe("/admin/vouchers adapter: refund status no longer rides on isLCC", () => {
  const v = (isNonRef: unknown) => ({
    type: "flight",
    booking_info: { booking_id: "B1", booking_date: "2 Dec 2026", pnr: "QWE123" },
    flight_details: { segments: [{ airline: "IndiGo", flight_no: "6E 1", class: "Economy", origin: { code: "DEL", city: null, date: "11 Dec 2026", time: "07:00", terminal: null }, destination: { code: "BOM", city: null, date: "11 Dec 2026", time: "09:00", terminal: null }, ancillaries: {} }] },
    passengers: [{ name: "Mr Kabir Rao", type: "adult", ticket_no: null }],
    policies: { is_non_refundable: isNonRef, important_notes: [] },
  });
  const adapt = (x: any) => adaptFlight(x, { createdAt: NOW, warnings: [] }).booking;
  it("stated non-refundable → false; not stated (false / absent) → unknown", () => {
    expect(adapt(v(true)).refundable).toBe(false);
    expect(adapt(v(false)).refundable).toBeNull();
    expect(adapt(v(undefined)).refundable).toBeNull();
    expect(adapt(v(true)).isLCC).toBe(false);
  });
});

describe("old generator (still exported; same refund rule)", () => {
  it("a refundable LCC fare is not called non-refundable", async () => {
    const h = await generateTicketHTML(ticketBookingOf(saved({}, false)), [], undefined, undefined, false);
    expect(h).not.toContain("NON-REFUNDABLE");
    expect(h).not.toContain("This booking is non-refundable");
    const n = await generateTicketHTML(ticketBookingOf(saved({}, true)), [], undefined, undefined, false);
    expect(n).toContain("This booking is non-refundable");
  });
});
