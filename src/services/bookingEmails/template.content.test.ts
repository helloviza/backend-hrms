// apps/backend/src/services/bookingEmails/template.content.test.ts
//
// Booking emails — content + bug-fix pass (2026-12-26, after the first real
// send, MB-2612-0607 DEL⇄CCU):
//   1. every leg of a round trip / multi-city gets a card (SBT split return,
//      SBT special return, SBT multi-booking trip, Manual Booking legs and
//      legacy flat rows with a return date);
//   2. greeting = first name, never a title alone ("Hi there," fallback);
//      traveller names and avatar initials likewise;
//   3. raw cabin / fare codes ("VR") never print;
//   4. empty facts are left out (no "—"); subject "PNR …" only with a PNR;
//   5. Booking ID / PNR never wrap;
//   6. tagline "Travel | Stay | Visa | Group Booking";
//   7–11. DigiYatra (India-domestic only), packing rules, important
//      information, Contact us (desk + airline support only when filled in),
//      footer note; hotel equivalents; still no price anywhere.
//
// Pure: no database, no network.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import {
  flightEmailViewOf,
  hotelEmailViewOf,
  manualEmailViewOf,
  renderBookingEmail,
  subjectOf,
  greetingNameOf,
  greetingOf,
  tidyCase,
  cabinName,
  stripTitle,
  isIndiaDomestic,
  airlineSupportFor,
  hotelContactOf,
  manualFlightLegs,
  TAGLINE,
  FOOTER_NOTE,
  DIGIYATRA_URL,
  PASSENGER_CHARTER_URL,
  BOOKING_EMAIL_ICONS,
  PACKING_NOT_ALLOWED,
  PACKING_HAND_ONLY,
  DIGIYATRA_LOGO_FILE,
  DIGIYATRA_LOGO_SIZE,
  DIGIYATRA_LOGO_BG,
  digiYatraLogoUrl,
} from "./template.js";
import {
  ORIGIN,
  SAMPLE_CTX,
  SAMPLE_HOTEL,
  SAMPLE_HOTEL_CTX,
  SAMPLE_FLIGHT_LEGS,
  SAMPLE_ROUND_TRIP,
  SAMPLE_INTERNATIONAL,
  SAMPLE_AIRLINE_CONTACTS,
} from "./__fixtures__/samples.js";
import { AIRLINE_CONTACT_SEED, IATA_CODE_RE } from "../../models/AirlineContact.js";
import { cleanAirlineContactFields } from "../../routes/admin.airlineContacts.js";

const visible = (html: string) =>
  html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#39;/g, "'")
    .replace(/&rarr;/g, "→")
    .replace(/&middot;/g, "·")
    .replace(/\s+/g, " ");

const round = () => renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), SAMPLE_CTX);
const intl = (contacts = SAMPLE_AIRLINE_CONTACTS) =>
  renderBookingEmail(flightEmailViewOf([SAMPLE_INTERNATIONAL], ORIGIN), { ...SAMPLE_CTX, airlineContacts: contacts });
const hotel = () => renderBookingEmail(hotelEmailViewOf(SAMPLE_HOTEL, ORIGIN), SAMPLE_HOTEL_CTX);
const mbFlight = (over: Record<string, unknown> = {}) => ({
  bookingRef: "MB-2612-0607", type: "FLIGHT", status: "CONFIRMED",
  travelDate: "2027-01-12T00:00:00Z", returnDate: "2027-01-15T00:00:00Z",
  passengers: [{ name: "Mr Sujit Banerjee", type: "ADULT" }, { name: "Mrs Ritu Banerjee", type: "ADULT" }],
  itinerary: {
    tripType: "ROUND_TRIP",
    legs: [
      { origin: "DEL", destination: "CCU", airline: "IndiGo", flightNo: "6E 2172", departDate: "2027-01-12T00:00:00Z", departTime: "06:10", cabinClass: "VR" },
      { origin: "CCU", destination: "DEL", airline: "IndiGo", flightNo: "6E 6571", departDate: "2027-01-15T00:00:00Z", departTime: "19:40", cabinClass: "Economy" },
    ],
  },
  supplierPNR: "QWE7RT",
  pricing: { quotedPrice: 14200, actualPrice: 13000 },
  ...over,
});

describe("1. multi-leg: one card per leg", () => {
  it("SBT split return (return reply inside the same booking): both directions, return without PNR", () => {
    const v = flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN);
    expect(v.legs.map((l) => `${l.origin.code}-${l.destination.code}`)).toEqual(["DEL-CCU", "CCU-DEL"]);
    expect(v.legs.map((l) => l.flightNo)).toEqual(["6E 2172", "6E 6571"]);
    expect(v.legs[0].pnr).toBe("QWE7RT");
    expect(v.legs[1].pnr).toBe("");
    expect(v.legs[1].bookingId).toBe("90000011");
    expect(v.legs[1].date).toBe("Fri, 15 Jan 2027");
    const t = visible(round().html);
    expect(t).toContain("Flight 1 of 2");
    expect(t).toContain("Flight 2 of 2");
    expect(t).toMatch(/CCU Kolkata Fri, 15 Jan 2027 19:40/);
  });

  it("seats stay with their own direction", () => {
    const v = flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN);
    expect(v.legs[0].travellers.map((t) => t.seat)).toEqual(["14C", "14D"]);
    expect(v.legs[1].travellers.map((t) => t.seat)).toEqual([null, null]);
  });

  it("SBT special return (both directions in one reply, TripIndicator 2)", () => {
    const seg = (o: string, d: string, dep: string, trip: number) => ({
      TripIndicator: trip, Airline: { AirlineCode: "AI", AirlineName: "Air India", FlightNumber: trip === 1 ? "101" : "102" },
      Origin: { Airport: { AirportCode: o, CityName: o, CountryCode: o === "LHR" ? "GB" : "IN" }, DepTime: dep },
      Destination: { Airport: { AirportCode: d, CityName: d, CountryCode: d === "LHR" ? "GB" : "IN" }, ArrTime: dep },
    });
    const b = {
      ...SAMPLE_INTERNATIONAL, origin: { code: "DEL", city: "Delhi" }, destination: { code: "LHR", city: "London" },
      raw: { Response: { Response: { FlightItinerary: { Segments: [seg("DEL", "LHR", "2027-05-01T10:00:00", 1), seg("LHR", "DEL", "2027-05-10T21:00:00", 2)] } } } },
    };
    const v = flightEmailViewOf([b], ORIGIN);
    expect(v.legs.map((l) => `${l.origin.code}-${l.destination.code}`)).toEqual(["DEL-LHR", "LHR-DEL"]);
    expect(v.legs.map((l) => l.pnr)).toEqual(["INT9KL", "INT9KL"]);
  });

  it("SBT trip of two bookings (round trip / multi-city legs) still gives one card each", () => {
    expect(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN).legs).toHaveLength(2);
  });

  it("Manual Booking with legs: every leg; return PNR from the SBT link when it has one", () => {
    const v = manualEmailViewOf(mbFlight({ sbtLink: { returnPnr: "RET9ZZ" } }), ORIGIN);
    if (v.kind !== "flight") throw new Error("flight expected");
    expect(v.legs.map((l) => `${l.origin.code}-${l.destination.code}`)).toEqual(["DEL-CCU", "CCU-DEL"]);
    expect(v.legs.map((l) => l.pnr)).toEqual(["QWE7RT", "RET9ZZ"]);
    expect(v.legs[0].travellers.map((t) => t.name)).toEqual(["Mr Sujit Banerjee", "Mrs Ritu Banerjee"]);
  });

  it("Manual Booking, legacy flat row with a return date: the return leg is added", () => {
    const mb = mbFlight({ itinerary: { origin: "Delhi", destination: "Kolkata", airline: "IndiGo", flightNo: "6E 2172" } });
    const legs = manualFlightLegs(mb);
    expect(legs.map((l) => `${l.origin}-${l.destination}`)).toEqual(["Delhi-Kolkata", "Kolkata-Delhi"]);
    const v = manualEmailViewOf(mb, ORIGIN);
    if (v.kind !== "flight") throw new Error("flight expected");
    expect(v.legs[1].date).toBe("Fri, 15 Jan 2027");
    expect(v.legs[1].airline).toBe(""); // never guessed
  });

  it("Manual Booking: one-way and multi-city never get an invented return", () => {
    expect(manualFlightLegs(mbFlight({ itinerary: { tripType: "ONE_WAY", legs: [{ origin: "DEL", destination: "CCU" }] } }))).toHaveLength(1);
    expect(manualFlightLegs(mbFlight({ itinerary: { tripType: "MULTI_CITY", legs: [{ origin: "DEL", destination: "CCU" }, { origin: "CCU", destination: "BOM" }] } }))).toHaveLength(2);
    expect(manualFlightLegs(mbFlight({ returnDate: undefined, itinerary: { legs: [{ origin: "DEL", destination: "CCU" }] } }))).toHaveLength(1);
  });
});

describe("2. greeting and names", () => {
  it("first name, title stripped; full name; then nothing", () => {
    expect(greetingNameOf("Mr Sujit", "Mr Sujit Banerjee")).toBe("Sujit");
    expect(greetingNameOf("SUJIT")).toBe("Sujit");
    expect(greetingNameOf("Mr.", "Mr. Sujit Banerjee")).toBe("Sujit Banerjee"); // first name is a title alone → full name
    expect(greetingNameOf("", "Banerjee")).toBe("Banerjee");
    expect(greetingNameOf("Mr", "Mr")).toBe("");
    expect(greetingNameOf("", "")).toBe("");
    expect(stripTitle("Dr. Mrs Anita Rao")).toBe("Anita Rao");
    expect(stripTitle("Drew Barry")).toBe("Drew Barry");
  });

  it("Manual Booking names with titles: 'Hi Sujit and Ritu,' (was 'Hi Mr,')", () => {
    const t = visible(renderBookingEmail(manualEmailViewOf(mbFlight(), ORIGIN), SAMPLE_CTX).html);
    expect(t).toContain("Hi Sujit and Ritu, your e-ticket is attached");
    expect(t).not.toContain("Hi Mr");
    expect(t).toContain(" SB Mr Sujit Banerjee");
  });

  it("first name only", () => {
    const b = { ...SAMPLE_INTERNATIONAL, passengers: [{ title: "", firstName: "Anaya", lastName: "", paxType: "adult", isLead: true }] };
    expect(visible(renderBookingEmail(flightEmailViewOf([b], ORIGIN), SAMPLE_CTX).html)).toContain("Hi Anaya, your e-ticket");
  });

  it("missing name: 'Hi there,'; a title alone never prints as a traveller", () => {
    const b = { ...SAMPLE_INTERNATIONAL, passengers: [{ title: "Mr", firstName: "", lastName: "", paxType: "adult", isLead: true }] };
    const t = visible(renderBookingEmail(flightEmailViewOf([b], ORIGIN), SAMPLE_CTX).html);
    expect(t).toContain("Hi there, your e-ticket is attached");
    expect(t).not.toMatch(/Hi Mr|\bMr Adult/);
    expect(t).toContain("Traveller Adult");
    const mb = manualEmailViewOf(mbFlight({ passengers: [{ name: "Mr", type: "ADULT" }] }), ORIGIN);
    expect(visible(renderBookingEmail(mb, SAMPLE_CTX).html)).toContain("Hi there,");
    expect(renderBookingEmail(mb, SAMPLE_CTX).text).toContain("Hi there,");
  });

  it("hotel guests: title-only rows dropped, greeting from the lead guest", () => {
    const v = hotelEmailViewOf({ ...SAMPLE_HOTEL, guests: [{ Title: "Mr", FirstName: "", LastName: "", LeadPassenger: true }, { Title: "Ms", FirstName: "ISHA", LastName: "Rao" }] }, ORIGIN);
    expect(v.hotel.guests.map((g) => g.name)).toEqual(["Ms ISHA Rao"]);
    expect(v.greetingName).toBe("Isha"); // the unnamed lead is skipped, never "Hi Mr,"
  });
});

describe("3. cabin", () => {
  it("only Economy / Premium Economy / Business / First print", () => {
    expect(cabinName("VR")).toBe("");
    expect(cabinName("All")).toBe("");
    expect(cabinName(1)).toBe("");
    expect(cabinName(2)).toBe("Economy");
    expect(cabinName("3")).toBe("Premium Economy");
    expect(cabinName(5)).toBe("Business");
    expect(cabinName("First Class")).toBe("First");
    expect(cabinName("ECONOMY SAVER")).toBe("Economy");
  });
  it("the raw fare code never reaches the email", () => {
    for (const m of [round(), renderBookingEmail(manualEmailViewOf(mbFlight(), ORIGIN), SAMPLE_CTX)]) {
      expect(visible(m.html)).not.toMatch(/\bVR\b/);
      expect(m.text).not.toMatch(/\bVR\b/);
    }
  });
});

describe("4. empty facts hidden; subject", () => {
  it("no '—' placeholders; empty PNR / seat / meal / aircraft / terminal left out", () => {
    const m = round();
    const t = visible(m.html);
    expect(t).not.toMatch(/ — (Booking|Airline|Seat|Meal)| —$/);
    expect(t).not.toMatch(/(Airline PNR|Seat|Meal) —/);
    // The return card: Booking ID only (no PNR, seat or meal; no aircraft line).
    const ret = t.slice(t.indexOf("Flight 2 of 2"), t.indexOf("Traveller Details"));
    expect(ret).toContain("Booking ID 90000011");
    expect(ret).not.toContain("Airline PNR");
    expect(ret).not.toMatch(/\bSeat\b|\bMeal\b/);
    expect(ret).toContain("Terminal 1"); // arrival terminal shown when known
    const out = t.slice(t.indexOf("Flight 1 of 2"), t.indexOf("Flight 2 of 2"));
    expect(out).toContain("Terminal 1"); // DEL departure
    expect(out.match(/Terminal/g)).toHaveLength(1); // CCU has none
    expect(m.text).not.toContain("—\n");
    expect(m.text).not.toMatch(/: —/);
  });

  it("hotel: an empty confirmation number is left out", () => {
    const t = visible(renderBookingEmail(hotelEmailViewOf({ ...SAMPLE_HOTEL, confirmationNo: "" }, ORIGIN), SAMPLE_HOTEL_CTX).html);
    expect(t).not.toContain("Hotel Confirmation No.");
    expect(t).toContain("Booking ID 7000001 Status Confirmed");
  });

  it("subject: PNR only when one exists, else 'Booking <id>', never 'PNR pending'", () => {
    expect(round().subject).toBe("Your e-ticket — DEL → CCU → DEL — PNR QWE7RT");
    const none = flightEmailViewOf([{ ...SAMPLE_ROUND_TRIP, pnr: "" }], ORIGIN);
    expect(subjectOf(none)).toBe("Your e-ticket — DEL → CCU → DEL — Booking 90000010");
    const mb = manualEmailViewOf(mbFlight({ supplierPNR: "" }), ORIGIN);
    expect(subjectOf(mb)).toBe("Your e-ticket — DEL → CCU → DEL — Booking MB-2612-0607");
    expect(subjectOf(mb)).not.toContain("pending");
  });
});

describe("5. Booking ID and PNR never wrap", () => {
  it("nowrap on the values (and kept on phones)", () => {
    const html = round().html;
    expect(html).toMatch(/class="nowrap" style="[^"]*white-space:nowrap;[^"]*">90000010</);
    expect(html).toMatch(/class="nowrap" style="[^"]*white-space:nowrap;[^"]*">QWE7RT</);
    expect(html).toContain(".nowrap{white-space:nowrap!important;}");
    expect(hotel().html).toMatch(/class="nowrap" style="[^"]*white-space:nowrap;[^"]*">CNF-77-2027</);
  });
});

describe("6. tagline", () => {
  it("header and footer, HTML and text; MICE gone", () => {
    for (const m of [round(), hotel()]) {
      expect(visible(m.html).split(TAGLINE).length - 1).toBe(2);
      expect(m.text).toContain(TAGLINE);
      expect(m.html + m.text).not.toContain("MICE");
    }
    expect(TAGLINE).toBe("Travel | Stay | Visa | Group Booking");
  });
});

describe("7. DigiYatra: India-domestic flights only", () => {
  it("shown when every airport is in India", () => {
    const m = round();
    expect(visible(m.html)).toContain("Skip the queues with DigiYatra");
    expect(m.html).toContain(`href="${DIGIYATRA_URL}"`);
    expect(m.text).toContain("SKIP THE QUEUES WITH DIGIYATRA");
  });
  it("not shown for an international trip, a hotel, or an unknown airport", () => {
    expect(visible(intl().html)).not.toContain("DigiYatra");
    expect(visible(hotel().html)).not.toContain("DigiYatra");
    const unknown = flightEmailViewOf([{ ...SAMPLE_INTERNATIONAL, origin: { code: "XXX", city: "" }, destination: { code: "YYY", city: "" }, raw: {} }], ORIGIN);
    expect(isIndiaDomestic(unknown.legs)).toBe(false);
  });
  it("Manual Booking legs resolve their airports from the lookup table", () => {
    const v = manualEmailViewOf(mbFlight(), ORIGIN);
    if (v.kind !== "flight") throw new Error("flight expected");
    expect(isIndiaDomestic(v.legs)).toBe(true);
    const abroad = manualEmailViewOf(mbFlight({ itinerary: { legs: [{ origin: "DEL", destination: "DXB" }] }, returnDate: undefined }), ORIGIN);
    if (abroad.kind !== "flight") throw new Error("flight expected");
    expect(isIndiaDomestic(abroad.legs)).toBe(false);
  });
});

describe("8–9. packing rules + important information", () => {
  it("flight emails carry both, in order after the baggage strip", () => {
    for (const m of [round(), intl()]) {
      const t = visible(m.html);
      const at = (s: string) => t.indexOf(s);
      expect(at("Reach the airport")).toBeGreaterThan(0);
      expect(at("Packing rules")).toBeGreaterThan(at("Reach the airport"));
      expect(at("Not allowed on the aircraft")).toBeGreaterThan(at("Packing rules"));
      expect(at("Carry in hand baggage only")).toBeGreaterThan(at("Not allowed on the aircraft"));
      expect(at("For a smooth journey")).toBeGreaterThan(at("Carry in hand baggage only"));
      expect(at("Contact us")).toBeGreaterThan(at("For a smooth journey"));
      expect(at(FOOTER_NOTE)).toBeGreaterThan(at("Contact us"));
      for (const x of [...PACKING_NOT_ALLOWED, ...PACKING_HAND_ONLY]) expect(t).toContain(x.label);
      expect(m.html).toContain(`href="${PASSENGER_CHARTER_URL}"`);
      expect(t).toMatch(/never ask for your OTP/);
      expect(m.text).toContain("PACKING RULES");
      expect(m.text).toContain("For a smooth journey");
    }
  });
  it("icons are hosted PNGs (no SVG), 48 px, five per row, files present in the frontend", () => {
    const html = round().html;
    const icons = html.match(/<img src="[^"]*\/email-assets\/booking\/[^"]+"[^>]*>/g) || [];
    expect(icons.length).toBe(13); // 12 packing + the DigiYatra logo
    for (const tag of icons) expect(tag).toMatch(/\.png"/);
    expect(html).not.toMatch(/\.svg|<svg/i);
    expect(html.match(/width="48" height="48"/g)?.length).toBe(12);
    expect(html.match(/class="pk-c"/g)?.length).toBe(12);
    expect(html).toContain(".pk-c{display:inline-block!important;width:31%!important;");
    for (const f of BOOKING_EMAIL_ICONS) {
      expect(fs.existsSync(new URL(`../../../../frontend/public/email-assets/booking/${f}`, import.meta.url)), f).toBe(true);
    }
  });
  it("hotel emails: the hotel version, no packing rules", () => {
    const t = visible(hotel().html);
    expect(t).toContain("For a smooth stay");
    expect(t).toContain("refundable security deposit");
    expect(t).toContain("minibar, room service and laundry");
    expect(t).toContain("Early check-in and late check-out");
    expect(t).not.toContain("Packing rules");
  });
});

describe("10. Contact us", () => {
  it("desk card: phone, email, WhatsApp; each hidden when empty", () => {
    const t = visible(round().html);
    expect(t).toMatch(/PlumTrips travel desk Write to support@plumtrips\.com or contact your Relationship Manager\. Phone \+91 22 4000 0000 WhatsApp \+91 90000 00000/);
    const bare = visible(renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...SAMPLE_CTX, concierge: { email: "support@plumtrips.com", phone: "", whatsapp: "" } }).html);
    expect(bare).toContain("PlumTrips travel desk Write to support@plumtrips.com or contact your Relationship Manager. This is an automated email");
  });
  it("airline card: shown when the airline's row is filled in, hidden when empty / missing / disabled", () => {
    const shown = visible(intl().html);
    expect(shown).toContain("Air India support Phone +91 00000 00000 Email support@airline.example Website airline.example/help");
    expect(intl().text).toContain("Air India support");
    // IndiGo's row has no details: no card.
    expect(visible(renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...SAMPLE_CTX, airlineContacts: SAMPLE_AIRLINE_CONTACTS }).html)).not.toContain("IndiGo support");
    expect(visible(intl([]).html)).not.toContain("support Phone");
    expect(visible(intl([{ ...SAMPLE_AIRLINE_CONTACTS[0], active: false }]).html)).not.toContain("Air India support");
  });
  it("matched by code, else by airline name (Manual Bookings without a flight number)", () => {
    const v = manualEmailViewOf(mbFlight({ itinerary: { legs: [{ origin: "BOM", destination: "DXB", airline: "Air India" }] }, returnDate: undefined }), ORIGIN);
    if (v.kind !== "flight") throw new Error("flight expected");
    expect(airlineSupportFor(v.legs, SAMPLE_AIRLINE_CONTACTS).map((c) => c.code)).toEqual(["AI"]);
  });
  it("hotel: the hotel's own card only when the booking has a phone / email", () => {
    expect(visible(hotel().html)).not.toMatch(/The Fictional Grand & Spa Phone/);
    const withPhone = hotelEmailViewOf({ ...SAMPLE_HOTEL, bookingDetailRaw: { ...SAMPLE_HOTEL.bookingDetailRaw, HotelDetails: { PhoneNumber: "+91 22 6600 0000", Email: "stay@grand.example" } } }, ORIGIN);
    const t = visible(renderBookingEmail(withPhone, SAMPLE_HOTEL_CTX).html);
    expect(t).toContain("The Fictional Grand & Spa Phone +91 22 6600 0000 Email stay@grand.example");
    // a guest's own phone is never taken for the hotel's
    expect(hotelContactOf({ bookingDetailRaw: { GuestDetails: { Phone: "9999999999" } } })).toEqual({ phone: "", email: "" });
  });
});

describe("11. footer note", () => {
  it("in every kind of email, HTML and text", () => {
    const svc = renderBookingEmail(manualEmailViewOf({ bookingRef: "MB-1", type: "VISA", passengers: [{ name: "A B" }], itinerary: { visaCountry: "Japan" } }, ORIGIN), SAMPLE_CTX);
    for (const m of [round(), hotel(), svc]) {
      expect(visible(m.html)).toContain(FOOTER_NOTE);
      expect(m.text).toContain(FOOTER_NOTE);
    }
  });
});

describe("still no price anywhere", () => {
  it("round trip, international, hotel, Manual Booking", () => {
    for (const m of [round(), intl(), hotel(), renderBookingEmail(manualEmailViewOf(mbFlight(), ORIGIN), SAMPLE_CTX)]) {
      for (const s of [visible(m.html), m.text, m.subject]) {
        expect(s).not.toContain("₹");
        expect(s).not.toMatch(/\bINR\b|\bprice\b|\bamount\b|\bpaid\b|\bpayment\b|\btotal\b/i);
        for (const a of ["14200", "14,200", "38900", "38,900", "13000", "13,000"]) expect(s).not.toContain(a);
      }
    }
  });
});

describe("AirlineContact list", () => {
  it("seeds six codes + names only, no contact details", () => {
    expect(AIRLINE_CONTACT_SEED.map((s) => s.code)).toEqual(["6E", "AI", "IX", "QP", "SG"]);
    for (const s of AIRLINE_CONTACT_SEED) {
      expect(IATA_CODE_RE.test(s.code)).toBe(true);
      expect(Object.keys(s).sort()).toEqual(["code", "name"]);
    }
  });
  it("admin field validation", () => {
    expect(cleanAirlineContactFields({ name: "IndiGo", phone: "+91 00000 00000" }, { requireName: true })).toEqual({ fields: { name: "IndiGo", phone: "+91 00000 00000" } });
    expect(cleanAirlineContactFields({}, { requireName: true })).toEqual({ error: "Airline name is required" });
    expect("error" in cleanAirlineContactFields({ phone: "call us" }, { requireName: false })).toBe(true);
    expect("error" in cleanAirlineContactFields({ email: "x@" }, { requireName: false })).toBe(true);
    expect("error" in cleanAirlineContactFields({ website: "http://insecure.example" }, { requireName: false })).toBe(true);
    expect(cleanAirlineContactFields({ phone: "", email: "", website: "" }, { requireName: false })).toEqual({ fields: { phone: "", email: "", website: "" } });
    expect(cleanAirlineContactFields({ active: false }, { requireName: false })).toEqual({ fields: { active: false } });
  });
});

describe("DigiYatra logo (official file) with text fallback", () => {
  it("the official logo sits in the heading row, linked to the official site, alt DigiYatra, on its own dark background", () => {
    const html = round().html;
    const tag = html.match(/<img [^>]*data-logo="digiyatra"[^>]*>/)?.[0] || "";
    expect(tag).toContain(`src="https://plumbox.plumtrips.com/email-assets/booking/${DIGIYATRA_LOGO_FILE}"`);
    expect(tag).toContain('alt="DigiYatra"');
    expect(tag).toContain(`width="${DIGIYATRA_LOGO_SIZE.width}" height="${DIGIYATRA_LOGO_SIZE.height}"`);
    expect(html).toMatch(new RegExp(`bgcolor="${DIGIYATRA_LOGO_BG}"[^>]*>\\s*<a href="${DIGIYATRA_URL.replace(/[.\/]/g, "\\$&")}"[^>]*><img [^>]*data-logo="digiyatra"`));
    expect(visible(html)).toContain("Skip the queues with DigiYatra");
    expect(html).not.toContain("booking/digiyatra.png"); // the drawn icon is only the text fallback
    expect(fs.existsSync(new URL(`../../../../frontend/public/email-assets/booking/${DIGIYATRA_LOGO_FILE}`, import.meta.url))).toBe(true);
  });
  it("no logo URL → the text heading with the simple icon, never a drawn logo", () => {
    const html = renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...SAMPLE_CTX, digiyatraLogoUrl: "" }).html;
    expect(html).not.toContain('data-logo="digiyatra"');
    expect(html).toContain("booking/digiyatra.png");
    expect(visible(html)).toContain("Skip the queues with DigiYatra");
  });
  it("BOOKING_EMAIL_DIGIYATRA_LOGO_URL: 'off' → text; an https URL → that file; unset → the shipped file", () => {
    const keep = process.env.BOOKING_EMAIL_DIGIYATRA_LOGO_URL;
    try {
      process.env.BOOKING_EMAIL_DIGIYATRA_LOGO_URL = "off";
      expect(digiYatraLogoUrl()).toBe("");
      expect(round().html).not.toContain('data-logo="digiyatra"');
      process.env.BOOKING_EMAIL_DIGIYATRA_LOGO_URL = "https://cdn.example.test/dy.png";
      expect(digiYatraLogoUrl()).toBe("https://cdn.example.test/dy.png");
      delete process.env.BOOKING_EMAIL_DIGIYATRA_LOGO_URL;
      expect(digiYatraLogoUrl()).toMatch(/\/email-assets\/booking\/digiyatra-logo\.png$/);
    } finally {
      if (keep == null) delete process.env.BOOKING_EMAIL_DIGIYATRA_LOGO_URL;
      else process.env.BOOKING_EMAIL_DIGIYATRA_LOGO_URL = keep;
    }
  });
});

describe("PlumTrips support card", () => {
  const rm = { name: "Priya Menon", email: "priya.menon@plumtrips.example", phone: "+91 98000 00000" };
  it("body text with the support mailbox as a mailto link (CompanySettings.supportEmail)", () => {
    for (const m of [round(), hotel()]) {
      expect(visible(m.html)).toContain("PlumTrips travel desk Write to support@plumtrips.com or contact your Relationship Manager.");
      expect(m.html).toContain('href="mailto:support@plumtrips.com"');
      expect(m.text).toContain("Write to support@plumtrips.com or contact your Relationship Manager.");
    }
  });
  it("hello@plumtrips.com when the setting is empty or not an address", () => {
    for (const email of ["", "not-an-email"]) {
      const m = renderBookingEmail(hotelEmailViewOf(SAMPLE_HOTEL, ORIGIN), { ...SAMPLE_HOTEL_CTX, concierge: { email } });
      expect(m.html).toContain('href="mailto:hello@plumtrips.com"');
      expect(visible(m.html)).toContain("Write to hello@plumtrips.com or contact your Relationship Manager.");
    }
  });
  it("Company Settings phone / WhatsApp lines stay, each hidden when empty", () => {
    expect(visible(round().html)).toMatch(/Relationship Manager\. Phone \+91 22 4000 0000 WhatsApp \+91 90000 00000/);
    const bare = visible(renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...SAMPLE_CTX, concierge: { email: "support@plumtrips.com", phone: "", whatsapp: "" } }).html);
    expect(bare).toContain("or contact your Relationship Manager. This is an automated email");
  });
  it("RM line when the company has one: name, email, phone (each hidden when empty); none when not assigned", () => {
    const withRm = renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...SAMPLE_CTX, relationshipManager: rm });
    const t = visible(withRm.html);
    expect(t).toContain("Your Relationship Manager: Priya Menon priya.menon@plumtrips.example · +91 98000 00000");
    expect(withRm.html).toContain('href="mailto:priya.menon@plumtrips.example"');
    expect(withRm.html).toContain('href="tel:+919800000000"');
    expect(withRm.text).toContain("Your Relationship Manager: Priya Menon");
    const nameOnly = visible(renderBookingEmail(hotelEmailViewOf(SAMPLE_HOTEL, ORIGIN), { ...SAMPLE_HOTEL_CTX, relationshipManager: { name: "Priya Menon", email: "", phone: "" } }).html);
    expect(nameOnly).toContain("Your Relationship Manager: Priya Menon Phone");
    expect(nameOnly).not.toContain("priya.menon@");
    for (const none of [undefined, null, { name: "", email: "x@y.test" }]) {
      const m = renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...SAMPLE_CTX, relationshipManager: none as any });
      expect(m.html).not.toContain('data-block="rm"');
      expect(m.text).not.toContain("Your Relationship Manager:");
    }
  });
  it("still no price with the RM line", () => {
    const m = renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...SAMPLE_CTX, relationshipManager: rm });
    for (const s of [visible(m.html), m.text]) {
      expect(s).not.toContain("₹");
      expect(s).not.toMatch(/\bINR\b|\bprice\b|\bamount\b|\bpaid\b|\btotal\b/i);
      expect(s).not.toContain("14200");
    }
  });
});

describe("greeting: proper case + every traveller", () => {
  const pax = (first: string, last = "", title = "") => ({ title, firstName: first, lastName: last, paxType: "adult" });
  const flightGreeting = (people: any[]) =>
    visible(renderBookingEmail(flightEmailViewOf([{ ...SAMPLE_INTERNATIONAL, passengers: people }], ORIGIN), SAMPLE_CTX).html);
  const greetLine = (t: string) => t.match(/Hi [^,]+(?:, [^,]+ and team)?, your/)?.[0];

  it("ALL CAPS / all lowercase → proper case; mixed case kept as given", () => {
    expect(tidyCase("SUJIT")).toBe("Sujit");
    expect(tidyCase("sujit")).toBe("Sujit");
    expect(tidyCase("McDonald")).toBe("McDonald");
    expect(tidyCase("DeSouza")).toBe("DeSouza");
    expect(tidyCase("SINGH-RAO")).toBe("Singh-Rao");
    expect(tidyCase("D'SOUZA")).toBe("D'Souza");
    expect(greetingNameOf("SUJIT OJHA")).toBe("Sujit");
    expect(greetingNameOf("", "SUJIT OJHA")).toBe("Sujit Ojha"); // no first name → the full name (existing rule), proper-cased
    expect(greetingNameOf("asha")).toBe("Asha");
    expect(greetingNameOf("McKenzie")).toBe("McKenzie");
  });

  it("titles stripped (Mr, Mrs, Ms, Miss, Mstr, Master, Dr), title-only first token → the next name, never a title alone", () => {
    for (const t of ["Mr", "Mrs", "Ms", "Miss", "Mstr", "Master", "Dr", "MR.", "dr."]) {
      expect(greetingNameOf(`${t} SUJIT OJHA`), t).toBe("Sujit");
      expect(greetingNameOf(t, `${t} Ojha`), t).toBe("Ojha");
      expect(greetingNameOf(t, t), t).toBe("");
    }
    expect(greetingOf([{ first: "Mr", full: "Mr" }])).toBe("");
  });

  it("1 / 2 / 3+ travellers, lead first, de-duplicated", () => {
    expect(greetingOf([{ first: "SUJIT", full: "SUJIT OJHA" }])).toBe("Sujit");
    expect(greetingOf([{ first: "Sujit" }, { first: "asha" }])).toBe("Sujit and Asha");
    expect(greetingOf([{ first: "Sujit" }, { first: "Asha" }, { first: "Ravi" }])).toBe("Sujit, Asha and team");
    expect(greetingOf([{ first: "Sujit" }, { first: "Asha" }, { first: "Ravi" }, { first: "Meera" }])).toBe("Sujit, Asha and team");
    expect(greetingOf([{ first: "Sujit" }, { first: "SUJIT" }, { first: "Asha" }])).toBe("Sujit and Asha");
    expect(greetingOf([{ first: "Mr", full: "Mr" }, { first: "", full: "" }, { first: "Asha" }])).toBe("Asha");
    expect(greetingOf([])).toBe("");
  });

  it("SBT flight: the lead first even when listed second", () => {
    const people = [pax("Asha", "Ojha", "Mrs"), { ...pax("SUJIT", "OJHA", "Mr"), isLead: true }];
    expect(greetLine(flightGreeting(people))).toBe("Hi Sujit and Asha, your");
    expect(greetLine(flightGreeting([pax("SUJIT", "OJHA", "Mr")]))).toBe("Hi Sujit, your");
    expect(greetLine(flightGreeting([pax("Sujit"), pax("Asha"), pax("ravi")]))).toBe("Hi Sujit, Asha and team, your");
    expect(greetLine(flightGreeting([pax("", "", "Mr"), pax("", "")]))).toBe("Hi there, your");
    expect(flightGreeting([pax("", "", "Mr")])).toContain("Hi there, your e-ticket");
  });

  it("hotel guests: same rules", () => {
    const g = (FirstName: string, LastName = "", LeadPassenger = false, Title = "") => ({ Title, FirstName, LastName, LeadPassenger, PaxType: 1 });
    const greet = (guests: any[]) => hotelEmailViewOf({ ...SAMPLE_HOTEL, guests }, ORIGIN).greetingName;
    expect(greet([g("ISHA", "RAO", true, "Ms")])).toBe("Isha");
    expect(greet([g("Kabir", "Rao"), g("Isha", "Rao", true)])).toBe("Isha and Kabir");
    expect(greet([g("Isha", "", true), g("Kabir"), g("Anya")])).toBe("Isha, Kabir and team");
    expect(greet([g("", "", true, "Mr")])).toBe("");
  });

  it("Manual Booking passengers: same rules", () => {
    const mb = (names: string[]) => manualEmailViewOf(mbFlight({ passengers: names.map((name) => ({ name, type: "ADULT" })) }), ORIGIN).greetingName;
    expect(mb(["MR SUJIT OJHA"])).toBe("Sujit");
    expect(mb(["Mr Sujit Ojha", "Mrs ASHA OJHA"])).toBe("Sujit and Asha");
    expect(mb(["Mr Sujit Ojha", "Mrs Asha Ojha", "Master Ravi Ojha"])).toBe("Sujit, Asha and team");
    expect(mb(["Mr", ""])).toBe("");
  });

  it("names are escaped in the greeting", () => {
    const html = renderBookingEmail(flightEmailViewOf([{ ...SAMPLE_INTERNATIONAL, passengers: [pax("<b>Sujit</b>"), pax("Asha&Co")] }], ORIGIN), SAMPLE_CTX).html;
    expect(html).not.toContain("<b>Sujit</b>");
    expect(html).toContain("Hi &lt;b&gt;Sujit&lt;/b&gt; and Asha&amp;Co, your e-ticket");
  });
});
