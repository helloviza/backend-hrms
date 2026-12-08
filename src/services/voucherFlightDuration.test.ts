// Flight time on extracted flight tickets (docs/audits/voucher-redesign-mapping.md §3).
// Source, in order: the duration printed on the source ticket; else arrival
// minus departure, each read as its own airport's local time
// (data/airportTimezones); else no duration. Never a guess.
// The template used to subtract the two wall-clock times as if they were in
// one zone: DEL 06:10 → DXB 08:15 printed "2h 5m" for a 3h 35m flight.
import { describe, it, expect } from "vitest";
import { generateTicketHTML, type TicketBooking } from "@plumtrips/shared/voucher-templates/ticketGenerator";
import { adaptFlight, airportZone, legDuration, parsePrintedDuration } from "./voucherAdapter.js";
import type { PlumtripsVoucher } from "../types/index.js";

type Leg = { code: string | null; city?: string | null; date: string | null; time: string | null };

/** One extracted segment, as Gemini returns it. */
function seg(origin: Leg, destination: Leg, duration: string | null = null) {
  return {
    airline: "Air India",
    flight_no: "AI 995",
    class: "Economy",
    duration,
    layover_duration: null,
    origin: { city: origin.city ?? null, code: origin.code, time: origin.time, date: origin.date, terminal: null },
    destination: { city: destination.city ?? null, code: destination.code, time: destination.time, date: destination.date, terminal: null },
    ancillaries: { cabin_bag: null, checkin_bag: null, seat: null, meal: null, barcode_string: null },
  };
}

function ticket(...segments: ReturnType<typeof seg>[]): PlumtripsVoucher {
  return {
    type: "flight",
    booking_info: { booking_id: "FB-1", booking_date: "1 Nov 2026", voucher_no: null, supplier_conf_no: null, pnr: "DUR123" },
    policies: { cancellation_deadline: null, is_non_refundable: false, important_notes: [] },
    flight_details: { segments },
    passengers: [{ name: "Mr Arjun Mehta", type: "adult", ticket_no: "098-1" }],
  } as unknown as PlumtripsVoucher;
}

const ctx = { createdAt: new Date("2026-11-01T08:00:00Z"), warnings: [] as string[] };
const durationOf = (v: PlumtripsVoucher) => adaptFlight(v, ctx).booking.duration;

/** The duration text the v2 ticket prints in the flight card(s), in page order. */
const DURATION_SLOT = /letter-spacing:2px;margin-bottom:12px;">([^<]*)<\/div>/g;
async function printed(v: PlumtripsVoucher): Promise<string[]> {
  const { booking, returnBooking } = adaptFlight(v, ctx);
  const html = await generateTicketHTML(booking, [], returnBooking, undefined, false, null);
  return [...html.matchAll(DURATION_SLOT)].map((m) => m[1]);
}

describe("flight time across time zones (v2 ticket)", () => {
  it("DEL 06:10 → DXB 08:15 is 3h 35m (it used to print 2h 5m)", async () => {
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "DXB", date: "20 Dec 2026", time: "08:15" }));
    expect(durationOf(v)).toBe("3h 35m");
    expect(await printed(v)).toEqual(["3h 35m"]);
  });

  it("westbound: DEL 02:15 → LHR 07:20 (GMT in November) is 10h 35m, not 5h 5m", async () => {
    const v = ticket(seg({ code: "DEL", date: "20 Nov 2026", time: "02:15" }, { code: "LHR", date: "20 Nov 2026", time: "07:20" }));
    expect(durationOf(v)).toBe("10h 35m");
    expect(await printed(v)).toEqual(["10h 35m"]);
  });

  it("westbound in British Summer Time: the airport's own DST is used (DEL 02:15 → LHR 07:20 on 20 Jul is 9h 35m)", () => {
    const v = ticket(seg({ code: "DEL", date: "20 Jul 2026", time: "02:15" }, { code: "LHR", date: "20 Jul 2026", time: "07:20" }));
    expect(durationOf(v)).toBe("9h 35m");
  });

  it("overnight, eastbound across zones: DEL 21:30 → SIN 05:45 next day is 5h 45m", async () => {
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "21:30" }, { code: "SIN", date: "21 Dec 2026", time: "05:45" }));
    expect(durationOf(v)).toBe("5h 45m");
    expect(await printed(v)).toEqual(["5h 45m"]);
  });

  it("overnight, domestic: DEL 23:50 → BOM 02:05 next day is 2h 15m", () => {
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "23:50" }, { code: "BOM", date: "21 Dec 2026", time: "02:05" }));
    expect(durationOf(v)).toBe("2h 15m");
  });

  it("an airport with no known time zone → no duration printed, not a wall-clock guess", async () => {
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "XYZ", date: "20 Dec 2026", time: "08:15" }));
    expect(durationOf(v)).toBe("");
    // The old calculation would have printed "2h 5m" here.
    expect(await printed(v)).toEqual([""]);
  });

  it("an airport in a multi-zone country that isn't listed → no duration", () => {
    expect(airportZone({ code: "BZN" })).toBeNull(); // Bozeman, Montana: US, not in AIRPORT_TZ
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "BZN", date: "21 Dec 2026", time: "08:15" }));
    expect(durationOf(v)).toBe("");
  });

  it("the city stands in for a missing code (single-zone country)", () => {
    const v = ticket(seg({ code: null, city: "Delhi", date: "20 Dec 2026", time: "06:10" }, { code: null, city: "Dubai", date: "20 Dec 2026", time: "08:15" }));
    expect(durationOf(v)).toBe("3h 35m");
  });

  it("the duration printed on the source ticket wins over the calculation", async () => {
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "DXB", date: "20 Dec 2026", time: "08:15" }, "3 hrs 40 mins"));
    expect(durationOf(v)).toBe("3h 40m");
    expect(await printed(v)).toEqual(["3h 40m"]);
  });

  it("the printed duration wins even where no calculation is possible (unknown airport, no times)", () => {
    const v = ticket(seg({ code: "XYZ", date: null, time: null }, { code: "ABC", date: null, time: null }, "02:35"));
    expect(durationOf(v)).toBe("2h 35m");
  });

  it("a printed value that isn't a flight time falls back to the calculation", () => {
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "DXB", date: "20 Dec 2026", time: "08:15" }, "1 stop via BOM"));
    expect(durationOf(v)).toBe("3h 35m");
  });

  it("missing time or arrival date → no duration (never midnight-to-midnight)", () => {
    expect(durationOf(ticket(seg({ code: "DEL", date: "20 Dec 2026", time: null }, { code: "DXB", date: "20 Dec 2026", time: "08:15" })))).toBe("");
    expect(durationOf(ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "DXB", date: null, time: "08:15" })))).toBe("");
  });

  it("an arrival before departure (a misread date) → no duration", () => {
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "BOM", date: "20 Dec 2026", time: "05:00" }));
    expect(durationOf(v)).toBe("");
  });

  it("every leg of a multi-leg ticket gets its own flight time", async () => {
    const v = ticket(
      seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "DXB", date: "20 Dec 2026", time: "08:15" }),
      seg({ code: "DXB", date: "22 Dec 2026", time: "09:00" }, { code: "LHR", date: "22 Dec 2026", time: "12:55" }),
      seg({ code: "LHR", date: "28 Dec 2026", time: "21:00" }, { code: "DEL", date: "29 Dec 2026", time: "11:00" }),
    );
    const { booking, returnBooking } = adaptFlight(v, ctx);
    const legs = [booking, ...(returnBooking as TicketBooking[])];
    expect(legs.map((l) => l.duration)).toEqual(["3h 35m", "7h 55m", "8h 30m"]);
    expect(await printed(v)).toEqual(["3h 35m", "7h 55m", "8h 30m"]);
  });
});

describe("parsePrintedDuration", () => {
  it.each([
    ["3h 35m", 215], ["3h35m", 215], ["03h 35m", 215], ["3 hrs 35 mins", 215], ["3 Hr 5 Min", 185],
    ["3 hours 35 minutes", 215], ["2h", 120], ["45m", 45], ["45 mins", 45], ["03:35", 215], ["3:35 hrs", 215],
    ["2h 05m", 125],
  ])("%s → %i minutes", (raw, mins) => {
    expect(parsePrintedDuration(raw)).toBe(mins);
  });

  it.each([null, "", "Non-stop", "1 stop", "via DXB", "2 stops 3h", "3h 75m", "03:75", "0h 0m", "30h"])("%s → null", (raw) => {
    expect(parsePrintedDuration(raw as string | null)).toBeNull();
  });
});

describe("legDuration needs both clocks", () => {
  it("returns '' without dates", () => {
    expect(legDuration(seg({ code: "DEL", date: null, time: "06:10" }, { code: "DXB", date: null, time: "08:15" }) as any, { day: null, time: { h: 6, m: 10 } }, { day: null, time: { h: 8, m: 15 } })).toBe("");
  });
});

describe("SBT callers are unchanged", () => {
  it("a TicketBooking with no duration field still prints the template's own calculation", async () => {
    const v = ticket(seg({ code: "DEL", date: "20 Dec 2026", time: "06:10" }, { code: "BOM", date: "20 Dec 2026", time: "08:15" }));
    const { booking } = adaptFlight(v, ctx);
    const sbtLike = { ...booking } as TicketBooking;
    delete (sbtLike as { duration?: string | null }).duration;
    const html = await generateTicketHTML(sbtLike, [], undefined, undefined, false);
    expect([...html.matchAll(DURATION_SLOT)].map((m) => m[1])).toEqual(["2h 5m"]);
  });
});
