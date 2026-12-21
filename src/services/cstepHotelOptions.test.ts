// apps/backend/src/services/cstepHotelOptions.test.ts
//
// Hotel options (2026-12-21) — the pure parts: tiers → cancellation policy,
// the PreBook read (and its fallback to the search's tiers), sealing /
// signing, labels, acknowledged-vs-booked.
import { describe, it, expect, beforeAll } from "vitest";

process.env.JWT_SECRET ||= "qc";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.MONGO_URI ||= "mongodb://127.0.0.1:1/cstep_qc_unused";

const H = await import("./cstepHotelOptions.js");
const { fareOptionLabels, publicFlightOptions } = await import("./cstepFlightOptions.js");
const { fetchHotelRules } = await import("./cstepHotelRules.js");

const NOW = new Date("2027-01-05T06:00:00Z"); // 5 Jan 2027, IST
const TIERS = [
  { FromDate: "01-01-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 },
  { FromDate: "07-02-2027 00:00:00", ChargeType: "Fixed", CancellationCharge: 3000 },
  { FromDate: "09-02-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 100 },
];

describe("hotelRulesFromTiers", () => {
  it("free window, a fixed charge read as a share of our net, then non-refundable", () => {
    const r = H.hotelRulesFromTiers(TIERS, { refundable: true, net: 12000, checkIn: "2027-02-10" }, NOW);
    expect(r.status).toBe("OK");
    expect(r.freeCancelUntil).toBe("2027-02-06");
    expect(r.cancellation).toEqual([
      { window: "5 Jan 2027 to 6 Feb 2027", charge: "Free cancellation" },
      { window: "7 Feb 2027 to 8 Feb 2027", charge: "25% of the stay" },
      { window: "From 9 Feb 2027", charge: "100% of the stay (non-refundable)" },
    ]);
    // Our net amount never shows.
    expect(JSON.stringify(r)).not.toMatch(/3,?000|12,?000/);
  });

  it("a fixed charge without our net reads 'As per hotel policy' — never guessed", () => {
    const r = H.hotelRulesFromTiers(TIERS, { refundable: true, checkIn: "2027-02-10" }, NOW);
    expect(r.cancellation[1].charge).toBe("As per hotel policy");
  });

  it("a free window already over is not free (the SBT display rule)", () => {
    const later = new Date("2027-02-08T06:00:00Z");
    const r = H.hotelRulesFromTiers(TIERS, { refundable: true, net: 12000 }, later);
    expect(r.freeCancelUntil).toBeUndefined();
    expect(r.cancellation[0]).toEqual({ window: "8 Feb 2027 to 8 Feb 2027", charge: "25% of the stay" });
  });

  it("IsRefundable false wins over a free tier; no tiers → unavailable", () => {
    expect(H.hotelRulesFromTiers(TIERS, { refundable: false, net: 12000 }, NOW).freeCancelUntil).toBeUndefined();
    expect(H.hotelRulesFromTiers([], {}, NOW).status).toBe("UNAVAILABLE");
  });
});

describe("fetchHotelRules — PreBook first, the search's tiers as the fallback", () => {
  const saved = process.env.TBO_ENV;
  beforeAll(() => {
    delete process.env.TBO_ENV;
    return () => {
      process.env.TBO_ENV = saved;
    };
  });
  const ref = { supplier: "TBO" as const, bookingCode: "BC-1", tiers: TIERS, net: 12000, checkIn: "2027-02-10" };

  it("uses PreBook's confirmed tiers when it answers", async () => {
    const prebook = async () => ({
      Status: { Code: 200 },
      HotelResult: [{ Rooms: [{ IsRefundable: true, NetAmount: 12000, CancelPolicies: [{ FromDate: "01-01-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 0 }, { FromDate: "05-02-2027 00:00:00", ChargeType: "Percentage", CancellationCharge: 50 }] }] }],
    });
    const r = await fetchHotelRules(ref, { refundable: true }, { tboPrebook: prebook });
    expect(r.freeCancelUntil).toBe("2027-02-04");
    expect(r.cancellation.at(-1)!.charge).toBe("50% of the stay");
  });

  it("falls back to the search's tiers when PreBook refuses or throws", async () => {
    const refused = await fetchHotelRules(ref, { refundable: true }, { tboPrebook: async () => ({ Status: { Code: 500, Description: "Unexpected Error" } }) });
    const thrown = await fetchHotelRules(ref, { refundable: true }, { tboPrebook: async () => { throw new Error("socket hang up"); } });
    for (const r of [refused, thrown]) {
      expect(r.status).toBe("OK");
      expect(r.cancellation.some((x) => x.charge === "25% of the stay")).toBe(true);
    }
  });
});

describe("sealing, signing, labels", () => {
  const stay = { city: "Pune", checkIn: "2027-03-01", checkOut: "2027-03-03" };
  const hotel = { HotelName: "Hyatt Pune", HotelRating: "FiveStar", Address: "Kalyani Nagar", CityName: "Pune" };
  const room = (n: string, meal: string, ref: boolean) => ({ Name: [n], MealType: meal, IsRefundable: ref, TotalFare: 10000 });

  it("an untouched rate verifies; an edited one or another case's does not; the ref opens only here", () => {
    const o = H.hotelOptionFromRoom(hotel, room("King Room", "Room_Only", false), stay, 12000)!;
    expect(o).toMatchObject({ roomType: "King Room", board: "Room only", refundable: false, nights: 2, fare: 12000, farePerNight: 6000, starRating: 5 });
    const s = H.signHotelOption(o, "case1", { supplier: "TBO", hotelCode: "1234", bookingCode: "BC" });
    expect(H.verifiedHotelRef(s, "case1")).toMatchObject({ supplier: "TBO", hotelCode: "1234", bookingCode: "BC" });
    expect(H.verifiedHotelRef({ ...s, fare: 11000 }, "case1")).toBeNull();
    expect(H.verifiedHotelRef(s, "case2")).toBeNull();
    expect(s.hotelKey).toBe(H.hotelKeyFor("1234", "case1"));
    expect(s.hotelKey).not.toBe(H.hotelKeyFor("1234", "case2"));
    expect(JSON.stringify({ ...s, ref: undefined })).not.toMatch(/1234|BC/);
  });

  it("several rates of one hotel for one stay → 'Rate option n' by price; flights keep 'Fare option n'", () => {
    const base = { kind: "HOTEL", stayKey: "pune|2027-03-01|2027-03-03", hotelKey: "k1", hotelName: "Hyatt Pune" };
    const list = [
      { ...base, fare: 14000 },
      { ...base, fare: 12000 },
      { kind: "HOTEL", stayKey: "goa|2027-03-03|2027-03-05", hotelKey: "k2", hotelName: "Taj", fare: 9000 },
      { direction: "ONWARD", flightNo: "6E-1", date: "2027-03-01", depTime: "06:00", arrTime: "08:00", fare: 5000 },
      { direction: "ONWARD", flightNo: "6E-1", date: "2027-03-01", depTime: "06:00", arrTime: "08:00", fare: 4000 },
    ];
    const l = fareOptionLabels(list);
    expect([l.get(0), l.get(1), l.get(2), l.get(3), l.get(4)]).toEqual(["Rate option 2", "Rate option 1", undefined, "Fare option 2", "Fare option 1"]);
  });

  it("a client's view of a hotel option: LIVE/MANUAL, live-fare wording, the hotel policy wording", () => {
    const pub: any = publicFlightOptions({ options: [{ kind: "HOTEL", source: "LIVE", fareRules: { status: "OK", wording: "x" } }] });
    expect(pub.options[0]).toMatchObject({ fareLabel: "Live fare · confirmed at booking", fareRules: { wording: "Cancellation policy as of search · confirmed at booking" } });
    const manual: any = publicFlightOptions({ options: [{ kind: "HOTEL", source: "MANUAL", fareRules: { status: "UNAVAILABLE", wording: "x" } }] });
    expect(manual.options[0].fareRules.wording).toBe("Cancellation policy as entered by the Desk · confirmed at booking");
  });
});

describe("compareHotelBooking", () => {
  const ack = { _id: "a1", stayKey: "pune|2027-03-01|2027-03-03", hotelName: "Hyatt Pune", fare: 12000 };
  it("same hotel (name read loosely), fare within 10% — a fare deviation, not material", () => {
    const c = H.compareHotelBooking(ack, { _id: "l1", hotelName: "HYATT, Pune", amount: 13000 });
    expect(c).toMatchObject({ hotelDeviates: false, fareDeviates: true, material: false });
  });
  it("another hotel, or none recorded, or nothing booked — material", () => {
    expect(H.compareHotelBooking(ack, { _id: "l1", hotelName: "Marriott", amount: 12000 }).material).toBe(true);
    expect(H.compareHotelBooking(ack, { _id: "l1", amount: 12000 }).hotelDeviates).toBe(true);
    const none = H.compareHotelBooking(ack, undefined);
    expect(H.hotelComparisonLine(none)).toBe("Hotel, Pune: acknowledged Hyatt Pune — no hotel booked for this stay");
  });
  it("fare 10% or more above — material", () => {
    expect(H.compareHotelBooking(ack, { _id: "l1", hotelName: "Hyatt Pune", amount: 13200 }).material).toBe(true);
  });
});
