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
 * Two DUMMY ads for the promo slots (P2 fills these from the offers store).
 * Images are existing hosted email assets; links go to example.com.
 */
export const SAMPLE_PROMOS: [PromoSlot, PromoSlot] = [
  {
    headline: "Sample ad: airport lounge access",
    text: "Dummy promo for slot 1 — relax before your flight. Not a real offer.",
    imageUrl: "https://plumbox.plumtrips.com/email-assets/inv-plane.jpg",
    linkUrl: "https://example.com/promo/lounge?utm_source=booking-email&utm_medium=email&utm_campaign=sample-slot-1",
    linkLabel: "See lounges",
  },
  {
    headline: "Sample ad: travel eSIM for your trip",
    text: "Dummy promo for slot 2 — data that works when you land. Not a real offer.",
    imageUrl: "https://plumbox.plumtrips.com/email-assets/inv-hero.jpg",
    linkUrl: "https://example.com/promo/esim?utm_source=booking-email&utm_medium=email&utm_campaign=sample-slot-2",
    linkLabel: "Get an eSIM",
  },
];
