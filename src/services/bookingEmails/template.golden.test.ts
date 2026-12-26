// apps/backend/src/services/bookingEmails/template.golden.test.ts
//
// Booking emails P1a — the email itself (docs/audits/booking-emails-plan.md
// §7.2, §10; owner-approved design 2026-12-26): golden HTML for the flight and
// hotel emails (a layout change shows up as a diff in __golden__/), no "₹" and
// no amount anywhere (a meal row that carries a price is in the fixture on
// purpose), sections in the approved order, empty promo slots render nothing,
// every name escaped, the hero is an <img> on a solid navy cell, the documents
// box lists only the attached files, a plain-text alternative, the subjects.
//
// Pure: no database, no network.
import { describe, it, expect } from "vitest";
import {
  flightEmailViewOf,
  hotelEmailViewOf,
  manualEmailViewOf,
  renderBookingEmail,
  subjectOf,
  promoSlot,
  bookingEmailHeroUrl,
  type RenderContext,
} from "./template.js";

import {
  NOW,
  ORIGIN,
  HERO,
  SAMPLE_FLIGHT_LEGS,
  SAMPLE_HOTEL,
  SAMPLE_CTX,
  SAMPLE_HOTEL_CTX,
} from "./__fixtures__/samples.js";

// Fictional bookings: __fixtures__/samples.ts (shared with template.samples.test.ts).

const flight = () => renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), SAMPLE_CTX);
const hotel = () => renderBookingEmail(hotelEmailViewOf(SAMPLE_HOTEL, ORIGIN), SAMPLE_HOTEL_CTX);

const visible = (html: string) =>
  html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

const AMOUNTS = ["6,400", "6400", "5,900", "5900", "12,300", "12300", "5,200", "5200", "1,200", "1200", "8,750", "8750", "7,100", "7100", "350", "450"];
function noMoney(s: string) {
  expect(s).not.toContain("₹");
  expect(s).not.toMatch(/&#8377;|&#x20b9;/i);
  expect(s).not.toMatch(/\bINR\b|\bRs\.?\s?\d|\bprice\b|\bfare\b(?! rules)|\bamount\b|\bpayment\b|\bpaid\b|\btotal\b|\binvoice\b/i);
  for (const a of AMOUNTS) expect(s, `amount ${a}`).not.toContain(a);
}
/** "As per fare" is the baggage fallback wording, not a price. */
const withoutBaggageFallback = (s: string) => s.replace(/As per fare/g, "");

describe("golden HTML", () => {
  it("flight email", async () => {
    await expect(flight().html).toMatchFileSnapshot("./__golden__/flight-email.html");
  });
  it("hotel email", async () => {
    await expect(hotel().html).toMatchFileSnapshot("./__golden__/hotel-email.html");
  });
  it("plain-text alternatives", async () => {
    await expect(flight().text).toMatchFileSnapshot("./__golden__/flight-email.txt");
    await expect(hotel().text).toMatchFileSnapshot("./__golden__/hotel-email.txt");
  });
});

describe("no price anywhere", () => {
  for (const [name, r] of [["flight", flight], ["hotel", hotel]] as const) {
    it(`${name}: HTML text, plain text, subject`, () => {
      const m = r();
      noMoney(withoutBaggageFallback(visible(m.html)));
      noMoney(withoutBaggageFallback(m.text));
      noMoney(m.subject);
      for (const a of ["6400", "5900", "8750", "7100"]) expect(m.html).not.toContain(a);
    });
  }
});

describe("structure (approved design)", () => {
  it("flight: sections in the approved order", () => {
    const t = visible(flight().html);
    const order = [
      "Your Corporate Travel Partner", "Travel | Stay | Visa | Group Booking",
      "Flight Confirmation", "Your Flight is Confirmed!", "Hi Aarav and Meera, your e-ticket is attached",
      "Flight 1 of 2", "IndiGo · 6E 2131", "A320neo · Economy", "Ticketed", "DEL", "New Delhi", "07:00", "2h 10m · Non-stop", "BOM",
      "Booking ID", "90000001", "Airline PNR", "ZXQ1AB", "Seat", "12A, 12B", "Meal", "Veg Meal",
      "Flight 2 of 2",
      "Traveller Details", "AK", "Mr Aarav Kulkarni", "Adult · Economy",
      "Your Travel Documents", "E-ticket-ZXQ1AB.pdf", "Attached to this email",
      "View Booking →", "Web Check-in",
      "Check-in bag", "15 Kg", "Cabin bag", "7 Kg", "Web check-in", "Reach the airport",
      "Skip the queues with DigiYatra", "Packing rules", "Not allowed on the aircraft", "Carry in hand baggage only",
      "Important information", "For a smooth journey",
      "Contact us", "PlumTrips travel desk", "Write to", "support@plumtrips.com", "or contact your Relationship Manager.", "+91 22 4000 0000", "+91 90000 00000",
      "This is an automated email.",
      "Sent to aarav@acme.test, booker@acme.test · CC: travel@acme.test", "Travel | Stay | Visa | Group Booking",
    ];
    let at = -1;
    for (const s of order) {
      const i = t.indexOf(s, at + 1);
      expect(i, `"${s}" after position ${at}`).toBeGreaterThan(at);
      at = i;
    }
  });

  it("hotel: sections in the approved order", () => {
    const h = visible(hotel().html);
    const order = [
      "Your Corporate Travel Partner", "Hotel Confirmation", "Your Stay is Confirmed!", "Hi Isha and Kabir, your hotel voucher is attached",
      "The Fictional Grand & Spa", "1 Marine Drive, Nariman Point, Mumbai", "Map",
      "Check-in", "Wed, 10 Feb 2027", "Check-out", "Fri, 12 Feb 2027", "Duration", "2 Nights", "Guests", "2 Adults",
      "Room details", "Deluxe King, Sea View", "Breakfast · Free Wi-Fi",
      "Booking ID", "7000001", "Hotel Confirmation No.", "CNF-77-2027", "Status", "Confirmed",
      "Guest Details", "IR", "Ms Isha Rao", "Adult · Lead guest",
      "Your Travel Documents", "Hotel-voucher-CNF-77-2027.pdf",
      "View Booking →", "Get Directions",
      "Included in your stay", "Meal plan", "Breakfast", "Wi-Fi", "Included", "Free cancellation", "Until 31 Jan 2027, 18:00 IST",
      "Important information", "For a smooth stay",
      "Contact us", "PlumTrips travel desk", "This is an automated email.", "Sent to isha@acme.test",
    ];
    let at = -1;
    for (const s of order) {
      const i = h.indexOf(s, at + 1);
      expect(i, `"${s}" after position ${at}`).toBeGreaterThan(at);
      at = i;
    }
    expect(h).not.toContain("CC:");
    expect(hotel().html).toContain("&#9733;&#9733;&#9733;&#9733;&#9733;");
  });

  it("palette, logo, serif headline", () => {
    const html = flight().html;
    for (const c of ["#123A6B", "#13294B", "#C9573A", "#FBEFE8", "#FBEDE6"]) expect(html).toContain(c);
    expect(html).toContain('src="https://plumbox.plumtrips.com/email-assets/logo.png"');
    expect(html).toMatch(/<h1[^>]*font-family:Georgia/);
    expect(html).toContain('src="https://pics.avs.io/80/80/6E.png"');
  });

  it("hero: an <img> on a solid navy cell; none when no URL (navy band alone)", () => {
    const f = flight().html;
    expect(f).toMatch(/<td bgcolor="#123A6B" style="background:#123A6B;font-size:0;line-height:0;">\s*<img src="https:\/\/plumbox\.plumtrips\.com\/email-assets\/Airport_Hero\.jpg"/);
    expect(hotel().html).not.toContain('class="hero-img"');
    expect(hotel().html).toContain("Your Stay is Confirmed!");
    // non-https hero URLs are dropped
    const bad = renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, heroUrl: "javascript:alert(1)" }).html;
    expect(bad).not.toContain("hero-img");
  });

  it("hero URL config: env per kind, deployed default for flights only", () => {
    const keep = { ...process.env };
    try {
      delete process.env.BOOKING_EMAIL_HERO_FLIGHT_URL;
      delete process.env.BOOKING_EMAIL_HERO_HOTEL_URL;
      expect(bookingEmailHeroUrl("flight")).toMatch(/\/Airport_Hero\.jpg$/);
      expect(bookingEmailHeroUrl("hotel")).toBe("");
      process.env.BOOKING_EMAIL_HERO_HOTEL_URL = "https://cdn.example.test/hotel.jpg";
      expect(bookingEmailHeroUrl("hotel")).toBe("https://cdn.example.test/hotel.jpg");
      process.env.BOOKING_EMAIL_HERO_FLIGHT_URL = "http://insecure.test/x.jpg";
      expect(bookingEmailHeroUrl("flight")).toBe("");
    } finally {
      process.env = keep;
    }
  });

  it("documents box lists only the attached files; absent when none", () => {
    const m = renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, documents: [] });
    expect(visible(m.html)).not.toContain("Your Travel Documents");
    expect(visible(flight().html).match(/Attached to this email/g)).toHaveLength(1);
  });

  it("concierge rows hide when the setting is empty", () => {
    const m = renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, concierge: { email: "support@plumtrips.com" } });
    const t = visible(m.html);
    expect(t).toContain("PlumTrips travel desk");
    expect(t).not.toContain("WhatsApp");
    expect(t).not.toMatch(/Phone /);
    expect(flight().html).toContain('href="https://wa.me/919000000000"');
    expect(flight().html).toContain('href="tel:+912240000000"');
  });

  it("empty promo slots render nothing; one fills the width; two sit side by side", () => {
    const none = renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, promos: [null, { headline: "  " }] }).html;
    expect(none).toBe(flight().html);
    expect(none).not.toContain('data-block="promo"');
    expect(promoSlot(undefined)).toBe("");
    const one = renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, promos: [{ headline: "Airport lounge <offer>", text: "Ask the desk", linkUrl: "https://example.test/x" }] }).html;
    expect(one.split('data-block="promo"').length - 1).toBe(1);
    expect(one).not.toContain(`class="stack promo-c"`);
    expect(one).toContain("Airport lounge &lt;offer&gt;");
    const two = renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, promos: [{ headline: "A" }, { headline: "B" }] }).html;
    expect(two.split('class="stack promo-c"').length - 1).toBe(2);
  });

  it("every name is escaped", () => {
    const m = flight();
    expect(m.html).not.toContain("<Kulkarni>");
    expect(m.html).toContain("O&#39;Neil &lt;Kulkarni&gt;");
    expect(hotel().html).toContain("The Fictional Grand &amp; Spa");
    const evil = renderBookingEmail(hotelEmailViewOf({ ...SAMPLE_HOTEL, hotelName: `<img src=x onerror=alert(1)>`, guests: [{ FirstName: `"><script>x</script>`, LeadPassenger: true }] }, ORIGIN), SAMPLE_HOTEL_CTX);
    expect(evil.html).not.toMatch(/<img src=x|<script>x/);
  });

  it("subjects", () => {
    expect(flight().subject).toBe("Your e-ticket — DEL → BOM → DEL — PNR ZXQ1AB / ZXQ2CD");
    expect(hotel().subject).toBe("Your hotel voucher — The Fictional Grand & Spa — 10 Feb 2027");
    expect(subjectOf({ ...flightEmailViewOf(SAMPLE_FLIGHT_LEGS.slice(0, 1), ORIGIN), isTest: true })).toBe("[TEST] Your e-ticket — DEL → BOM — PNR ZXQ1AB");
  });

  it("a TEST booking says so in the hero pill and on the card", () => {
    const m = renderBookingEmail(flightEmailViewOf([{ ...SAMPLE_FLIGHT_LEGS[0], isTest: true }], ORIGIN), SAMPLE_CTX);
    const t = visible(m.html);
    expect(t).toContain("Test booking — not valid for travel");
    expect(t).not.toContain("Flight Confirmation");
    expect(t).not.toContain("Ticketed");
  });

  it("next-day arrival shows the arrival date under ARR", () => {
    const t = visible(flight().html);
    expect(t).toMatch(/DEL New Delhi Mon, 25 Jan 2027 01:40/);
  });

  it("Manual Booking views: flight, hotel and other services, no price", () => {
    const mb = { bookingRef: "MB-2701-0001", status: "CONFIRMED", passengers: [{ name: "Neel Shah", email: "n@x.test" }], travelDate: "2027-01-15T00:00:00Z", returnDate: "2027-01-17T00:00:00Z", amount: 9999, actualPrice: 8888 };
    const ctx = { ...SAMPLE_CTX, documents: ["Ticket-Neel.pdf"] };
    const f = renderBookingEmail(manualEmailViewOf({ ...mb, type: "FLIGHT", itinerary: { legs: [{ origin: "DEL", destination: "GOI", airline: "IndiGo", flightNo: "6E 501", departDate: "2027-01-15T00:00:00Z", departTime: "06:30" }] } }, ORIGIN), ctx);
    // A returnDate with only the outbound leg entered: the return leg is added; no PNR → "Booking <ref>".
    expect(f.subject).toBe("Your e-ticket — DEL → GOI → DEL — Booking MB-2701-0001");
    expect(visible(f.html)).toContain("Confirmed");
    const h = renderBookingEmail(manualEmailViewOf({ ...mb, type: "HOTEL", itinerary: { hotelName: "Goa Stay", roomType: "Twin" } }, ORIGIN), ctx);
    expect(h.subject).toBe("Your hotel voucher — Goa Stay — 15 Jan 2027");
    expect(visible(h.html)).toContain("2 Nights");
    const v = renderBookingEmail(manualEmailViewOf({ ...mb, type: "VISA", itinerary: { visaCountry: "Japan", visaType: "Tourist" } }, ORIGIN), ctx);
    expect(v.subject).toBe("Your booking documents — Visa — MB-2701-0001");
    expect(visible(v.html)).toContain("Your Visa is Confirmed!");
    expect(visible(v.html)).toContain("Japan");
    for (const m of [f, h, v]) {
      expect(m.html).not.toMatch(/9999|8888|9,999|8,888|₹/);
      expect(m.text).not.toMatch(/9999|8888|₹/);
    }
  });
});
