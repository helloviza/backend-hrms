// apps/backend/src/services/bookingEmails/__fixtures__/samples.ts
//
// The sample bookings and render contexts behind the golden HTML
// (template.golden.test.ts) and docs/samples/booking-emails
// (template.samples.test.ts). Fictional: names, PNRs and addresses are made up.
// Pure data — no vitest import, so any test or script can use it.
import type { RenderContext, PromoSlot } from "../template.js";

export const NOW = new Date("2026-12-26T10:00:00Z");
export const ORIGIN = { frontendOrigin: "https://hrms.plumtrips.com" };
export const HERO = "https://plumbox.plumtrips.com/email-assets/Airport_Hero.jpg";

/** Fictional bookings (names, PNRs and addresses are made up). Fares are set so a leak would show. */
export const SAMPLE_FLIGHT_LEGS = [
  {
    _id: "64b000000000000000000001",
    pnr: "ZXQ1AB", bookingId: "90000001", status: "CONFIRMED",
    origin: { code: "DEL", city: "New Delhi" }, destination: { code: "BOM", city: "Mumbai" },
    departureTime: "2027-01-20T07:00:00", arrivalTime: "2027-01-20T09:10:00",
    airlineCode: "6E", airlineName: "IndiGo", flightNumber: "2131", cabin: 2,
    passengers: [
      { title: "Mr", firstName: "Aarav", lastName: "Kulkarni", paxType: "adult", isLead: true, email: "aarav@acme.test" },
      { title: "Ms", firstName: "Meera", lastName: "O'Neil <Kulkarni>", paxType: "adult", isLead: false, email: "meera@acme.test" },
    ],
    totalFare: 6400, baseFare: 5200, taxes: 1200, currency: "INR",
    tripType: "RETURN", multiCityGroupId: "grp-1", legIndex: 0,
    raw: { Response: { Response: { FlightItinerary: {
      Segments: [{ Baggage: "15 Kg", CabinBaggage: "7 Kg", Craft: "A320neo", Duration: 130, AccumulatedDuration: 130 }],
      Passenger: [
        { FirstName: "Aarav", LastName: "Kulkarni", SeatDynamic: [{ Code: "12A", Price: 450 }], MealDynamic: [{ AirlineDescription: "Veg Meal", Price: 350, Currency: "INR" }] },
        { FirstName: "Meera", LastName: "O'Neil <Kulkarni>", SeatDynamic: [{ Code: "12B", Price: 450 }] },
      ],
    } } } },
  },
  {
    _id: "64b000000000000000000002",
    pnr: "ZXQ2CD", bookingId: "90000002", status: "CONFIRMED",
    origin: { code: "BOM", city: "Mumbai" }, destination: { code: "DEL", city: "New Delhi" },
    departureTime: "2027-01-24T23:30:00", arrivalTime: "2027-01-25T01:40:00",
    airlineCode: "6E", airlineName: "IndiGo", flightNumber: "2132", cabin: 2,
    passengers: [
      { title: "Mr", firstName: "Aarav", lastName: "Kulkarni", paxType: "adult", isLead: true },
      { title: "Ms", firstName: "Meera", lastName: "O'Neil <Kulkarni>", paxType: "adult", isLead: false },
    ],
    totalFare: 5900, currency: "INR",
    tripType: "RETURN", multiCityGroupId: "grp-1", legIndex: 1,
    raw: { Response: { Response: { FlightItinerary: { Segments: [{ Baggage: "15 Kg", CabinBaggage: "7 Kg", Craft: "A321", Duration: 130 }] } } } },
  },
];

export const SAMPLE_HOTEL = {
  _id: "64b0000000000000000000aa",
  bookingId: "7000001", confirmationNo: "CNF-77-2027",
  hotelName: "The Fictional Grand & Spa", hotelAddress: "1 Marine Drive, Nariman Point", cityName: "Mumbai",
  checkIn: "2027-02-10T00:00:00", checkOut: "2027-02-12T00:00:00",
  roomName: "Deluxe King, Sea View",
  inclusions: "Breakfast, Free Wi-Fi",
  starRating: 5,
  guests: [
    { Title: "Ms", FirstName: "Isha", LastName: "Rao", PaxType: 1, LeadPassenger: true },
    { Title: "Mr", FirstName: "Kabir", LastName: "Rao", PaxType: 1, LeadPassenger: false },
  ],
  isRefundable: true,
  lastCancellationDate: "2027-01-31T12:30:00Z",
  bookingDetailRaw: { HotelPolicyDetail: "Check-in time: 2:00 PM. Check-out time: 12:00 PM." },
  totalFare: 8750, netAmount: 7100, currency: "INR",
};

export const SAMPLE_CTX: RenderContext = {
  sentTo: ["aarav@acme.test", "booker@acme.test"],
  cc: ["travel@acme.test"],
  concierge: { phone: "+91 22 4000 0000", email: "support@plumtrips.com", whatsapp: "+91 90000 00000" },
  documents: ["E-ticket-ZXQ1AB.pdf"],
  heroUrl: HERO,
  now: NOW,
};
export const SAMPLE_HOTEL_CTX: RenderContext = {
  ...SAMPLE_CTX,
  sentTo: ["isha@acme.test"],
  cc: [],
  documents: ["Hotel-voucher-CNF-77-2027.pdf"],
  heroUrl: "", // no deployed hotel photo yet: the navy band alone
};

/**
 * Two DUMMY offers for the "Offers for you" slots (P2 fills these from
 * /admin/sbt/offers). Images are existing hosted email assets; links go to
 * example.com and carry one query parameter of their own (kept next to the UTM tags).
 */
export const SAMPLE_PROMOS: [PromoSlot, PromoSlot] = [
  {
    id: "sample-offer-1",
    slot: 1,
    headline: "Sample offer: visas made simple",
    text: "Dummy offer for slot 1 — apply online, track every step. Not a real offer.",
    imageUrl: "https://plumbox.plumtrips.com/email-assets/inv-plane.jpg",
    linkUrl: "https://example.com/promo/visas?ref=booking",
    linkLabel: "Know more",
  },
  {
    id: "sample-offer-2",
    slot: 2,
    headline: "Sample offer: airport transfers",
    text: "Dummy offer for slot 2 — a car waiting when you land. Not a real offer.",
    imageUrl: "https://plumbox.plumtrips.com/email-assets/inv-hero.jpg",
    linkUrl: "https://example.com/promo/transfers?ref=booking",
    linkLabel: "Book a transfer",
  },
];

/**
 * Round trip within India booked as ONE SBT booking (the split-return shape
 * behind MB-2612-0607): the outbound reply on raw, the return's own Ticket
 * reply on raw.returnTicketResult. Two travellers, the first a title-cased
 * name; the return has NO PNR yet. Cabin "VR" on the return is a fare code
 * and must never print.
 */
export const SAMPLE_ROUND_TRIP = {
  _id: "64b000000000000000000010",
  pnr: "QWE7RT", bookingId: "90000010", status: "CONFIRMED",
  origin: { code: "DEL", city: "Delhi" }, destination: { code: "CCU", city: "Kolkata" },
  departureTime: "2027-01-12T06:10:00", arrivalTime: "2027-01-12T08:25:00",
  airlineCode: "6E", airlineName: "IndiGo", flightNumber: "6E 2172", cabin: 2,
  returnPnr: "", returnBookingId: 90000011,
  passengers: [
    { title: "Mr", firstName: "SUJIT", lastName: "Banerjee", paxType: "adult", isLead: true },
    { title: "Mrs", firstName: "Ritu", lastName: "Banerjee", paxType: "adult", isLead: false },
  ],
  totalFare: 14200, currency: "INR",
  raw: {
    Response: { Response: { FlightItinerary: {
      PNR: "QWE7RT",
      Segments: [{
        TripIndicator: 1, Baggage: "15 Kg", CabinBaggage: "7 Kg", Craft: "A321", Duration: 135, CabinClass: 2,
        Airline: { AirlineCode: "6E", AirlineName: "IndiGo", FlightNumber: "2172" },
        Origin: { Airport: { AirportCode: "DEL", CityName: "Delhi", CountryCode: "IN", Terminal: "1" }, DepTime: "2027-01-12T06:10:00" },
        Destination: { Airport: { AirportCode: "CCU", CityName: "Kolkata", CountryCode: "IN", Terminal: "" }, ArrTime: "2027-01-12T08:25:00" },
      }],
      Passenger: [
        { FirstName: "SUJIT", LastName: "Banerjee", SeatDynamic: [{ Code: "14C", Origin: "DEL", Destination: "CCU", Price: 300 }] },
        { FirstName: "Ritu", LastName: "Banerjee", SeatDynamic: [{ Code: "14D", Origin: "DEL", Destination: "CCU", Price: 300 }] },
      ],
    } } },
    returnTicketResult: { Response: { Response: { FlightItinerary: {
      PNR: "", BookingId: 90000011,
      Segments: [{
        Baggage: "15 Kg", CabinBaggage: "7 Kg", Craft: "", Duration: 140, CabinClass: "VR",
        Airline: { AirlineCode: "6E", AirlineName: "IndiGo", FlightNumber: "6571" },
        Origin: { Airport: { AirportCode: "CCU", CityName: "Kolkata", CountryCode: "IN" }, DepTime: "2027-01-15T19:40:00" },
        Destination: { Airport: { AirportCode: "DEL", CityName: "Delhi", CountryCode: "IN", Terminal: "1" }, ArrTime: "2027-01-15T22:00:00" },
      }],
      Passenger: [{ FirstName: "SUJIT", LastName: "Banerjee" }, { FirstName: "Ritu", LastName: "Banerjee" }],
    } } } },
  },
};

/** International one-way (Mumbai → Dubai): no DigiYatra. */
export const SAMPLE_INTERNATIONAL = {
  _id: "64b000000000000000000020",
  pnr: "INT9KL", bookingId: "90000020", status: "CONFIRMED",
  origin: { code: "BOM", city: "Mumbai" }, destination: { code: "DXB", city: "Dubai" },
  departureTime: "2027-03-04T09:45:00", arrivalTime: "2027-03-04T11:35:00",
  airlineCode: "AI", airlineName: "Air India", flightNumber: "983", cabin: 4,
  passengers: [{ title: "Ms", firstName: "Anaya", lastName: "Fernandes", paxType: "adult", isLead: true }],
  totalFare: 38900, currency: "INR",
  raw: { Response: { Response: { FlightItinerary: { Segments: [{
    Baggage: "35 Kg", CabinBaggage: "2 x 7 Kg", Craft: "B787-8", Duration: 200, CabinClass: 4,
    Airline: { AirlineCode: "AI", AirlineName: "Air India", FlightNumber: "983" },
    Origin: { Airport: { AirportCode: "BOM", CityName: "Mumbai", CountryCode: "IN", Terminal: "2" }, DepTime: "2027-03-04T09:45:00" },
    Destination: { Airport: { AirportCode: "DXB", CityName: "Dubai", CountryCode: "AE", Terminal: "3" }, ArrTime: "2027-03-04T11:35:00" },
  }] } } } },
};

/** A filled-in airline row — PLACEHOLDER details for the sample only (not real numbers). */
export const SAMPLE_AIRLINE_CONTACTS = [
  { code: "AI", name: "Air India", phone: "+91 00000 00000", email: "support@airline.example", website: "https://airline.example/help", active: true },
  { code: "6E", name: "IndiGo", phone: "", email: "", website: "", active: true },
];

/** A fictional Relationship Manager (Customer.accountTeam.accountManager) for the round-trip sample. */
export const SAMPLE_RM = { name: "Neha Kapoor", email: "neha.kapoor@plumtrips.example", phone: "+91 90000 00001" };
