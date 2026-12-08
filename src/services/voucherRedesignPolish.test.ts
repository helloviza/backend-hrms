// Hotfix on the live v3 vouchers (hotel + flight): supplier lines dropped,
// offer image fetched by the backend (never a URL in the HTML), compact PNR
// box without a QR, booking ID hidden when it repeats the PNR.
// Fonts / ₹: voucherRedesignFonts.pdf.test.ts. Hero: the two template tests.
import { describe, it, expect, vi, afterEach } from "vitest";
import { generateHotelVoucherRedesignHTML } from "@plumtrips/shared/voucher-templates/hotelVoucherRedesign";
import { generateTicketRedesignHTML } from "@plumtrips/shared/voucher-templates/ticketRedesign";
import { mentionsSupplier, withoutSupplierLines } from "@plumtrips/shared/voucher-templates/supplierLines";
import { offerImageDataUri } from "@plumtrips/shared/voucher-templates/voucherOffer";
import { adaptFlight, adaptHotel } from "./voucherAdapter.js";
import { fetchOfferImage, OFFER_IMAGE_MAX_BYTES } from "./voucherOffers.js";

const NOW = new Date("2026-12-08T10:00:00Z");
const CTX = () => ({ createdAt: new Date("2026-12-02T08:00:00Z"), warnings: [] as string[] });

// The exact lines from the live voucher that leaked the supplier.
const LEAK_MMT = "You can download the MakemyTrip Advance Receipt from the MyTrips section of the app.";
const LEAK_MYBIZ = "Your hotel is a myBiz assured hotel";
const NEUTRAL = "GST invoice can be collected from the property";

function hotel(over: Record<string, any> = {}) {
  return {
    type: "hotel",
    booking_info: { booking_id: "HB-883104", voucher_no: null, supplier_conf_no: "52395", pnr: null },
    hotel_details: { name: "Saneer Boutique Hotel", address: "14 MG Road, Bengaluru" },
    stay_details: { check_in_date: "11 Dec 2026", check_out_date: "13 Dec 2026" },
    guest_details: { primary_guest: "Mr Sameer Sortur", all_guest_names: ["Mr Sameer Sortur"] },
    room_details: { room_type: "Deluxe Room", inclusions: ["Breakfast for 1 guest", LEAK_MYBIZ], special_requests: null },
    policies: { is_non_refundable: true, important_notes: [LEAK_MMT, NEUTRAL, "Pets are not allowed.", "Early check-in is subject to availability; book via Goibibo for upgrades.", LEAK_MYBIZ] },
    ...over,
  };
}
async function renderHotel(v: any, offer: any = null) {
  return generateHotelVoucherRedesignHTML(adaptHotel(v, CTX()), { offer, now: NOW });
}
function flight(over: Record<string, any> = {}, seg: Record<string, any> = {}) {
  return {
    type: "flight",
    booking_info: { booking_id: "1365647510279663", pnr: "JDS7IP" },
    flight_details: { segments: [{ airline: "IndiGo", flight_no: "6E 2135", class: "Economy", origin: { code: "DEL", date: "11 Dec 2026", time: "07:00" }, destination: { code: "BOM", date: "11 Dec 2026", time: "09:15" }, ancillaries: { checkin_bag: "15 kg", cabin_bag: "7 kg" }, ...seg }] },
    passengers: [{ name: "Mr Pushkar Soni", type: "adult", ticket_no: "098-2134567810" }],
    policies: { important_notes: [] },
    ...over,
  };
}
async function renderFlight(v: any, offer: any = null) {
  const { booking, returnBooking } = adaptFlight(v, CTX());
  return generateTicketRedesignHTML(booking, returnBooking, { offer, now: NOW });
}
const block = (h: string, name: string) => {
  const a = h.indexOf(`data-block="${name}"`);
  if (a < 0) return "";
  const b = h.indexOf("data-block=", a + 12);
  return h.slice(a, b < 0 ? h.length : b);
};

describe("supplier / booking-platform lines never print (one shared list, both variants)", () => {
  it("the list: every named platform, any case; 'click here' and 'download … receipt'; neutral lines kept", () => {
    for (const leak of [
      LEAK_MMT, LEAK_MYBIZ, "Booked on MAKEMYTRIP", "MMT support: 0124…", "Manage it in My Trips", "Goibibo", "go ibibo",
      "cleartrip", "Yatra.com", "EaseMyTrip", "Agoda", "Booking.com", "Expedia", "Hotels.com", "TBO ref", "Travel Boutique Online",
      "RateHawk", "Hotelbeds", "Click here to manage", "Download your payment receipt",
    ]) expect(mentionsSupplier(leak), leak).toBe(true);
    for (const ok of [NEUTRAL, "Pets are not allowed.", "PlumTrips support: hello@plumtrips.com", "Book a taxi at the desk", "Free Wi-Fi", "TBO123 is the booking ref"]) {
      expect(mentionsSupplier(ok), ok).toBe(false);
    }
    expect(withoutSupplierLines([LEAK_MMT, NEUTRAL, null, LEAK_MYBIZ])).toEqual([NEUTRAL, null]);
  });

  it("hotel: the live voucher's lines are gone from notes, terms, inclusions and requests; the neutral line stays", async () => {
    const h = await renderHotel(hotel({ room_details: { room_type: "Deluxe Room", inclusions: ["Breakfast for 1 guest", LEAK_MYBIZ], special_requests: "See MakeMyTrip app" } }));
    for (const x of ["MakemyTrip", "myBiz", "MyTrips", "Goibibo", "MakeMyTrip"]) expect(h).not.toMatch(new RegExp(x, "i"));
    expect(h).toContain(NEUTRAL);
    expect(h).toContain("Pets are not allowed.");
    expect(block(h, "included")).toContain("Breakfast for 1 guest");
    expect(h).not.toContain("Special requests"); // the request only named the supplier's app
  });

  it("hotel: when every note was a supplier line, the neutral fallback terms print", async () => {
    const h = await renderHotel(hotel({ policies: { is_non_refundable: true, important_notes: [LEAK_MMT, LEAK_MYBIZ] } }));
    expect(h).not.toMatch(/makemytrip|mybiz/i);
    expect(block(h, "terms")).toContain("<li");
  });

  it("flight: a supplier line in a free-text field (baggage, meal) is dropped", async () => {
    const v = flight({}, { ancillaries: { checkin_bag: "As per MakeMyTrip baggage policy", cabin_bag: "7 kg" } });
    v.passengers[0] = { ...v.passengers[0], meal: "Pre-book on the Cleartrip app" } as any;
    const h = await renderFlight(v);
    expect(h).not.toMatch(/makemytrip|cleartrip/i);
    expect(h).not.toContain('data-block="baggage-checkin"');
    expect(block(h, "baggage-cabin")).toContain(">7 kg<");
  });
});

describe("offer image: fetched by the backend, never a URL in the HTML", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a9e60000000049454e44ae426082", "hex");
  const reply = (body: ConstructorParameters<typeof Response>[0], headers: Record<string, string>, status = 200) => vi.fn(async () => new Response(body, { status, headers }));

  it("success: an image/* reply becomes a data URI the strip prints as a rounded thumbnail", async () => {
    const f = reply(PNG, { "content-type": "image/png", "content-length": String(PNG.length) });
    vi.stubGlobal("fetch", f);
    const img = await fetchOfferImage("https://cdn.example.com/offer.png");
    expect(img).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
    expect(f).toHaveBeenCalledOnce();
    for (const h of [await renderHotel(hotel(), { title: "T", description: "D", image: img }), await renderFlight(flight(), { title: "T", description: "D", image: img })]) {
      const o = block(h, "offer") + block(h, "offer-image");
      expect(h).toMatch(/<img src="data:image\/png;base64,[^"]+" alt="" style="width:56px;height:56px;border-radius:10px;object-fit:cover;[^"]*" data-block="offer-image"\/>/);
      expect(o).not.toContain("cdn.example.com");
    }
  });

  it("timeout (3 s) → null → gift icon", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_u: any, init: any) => new Promise((_r, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))))));
    const p = fetchOfferImage("https://slow.example.com/a.png");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await p).toBeNull();
  });

  it("too big (declared or streamed past 500 KB) → null", async () => {
    vi.stubGlobal("fetch", reply(Buffer.alloc(10), { "content-type": "image/jpeg", "content-length": String(OFFER_IMAGE_MAX_BYTES + 1) }));
    expect(await fetchOfferImage("https://x.example.com/a.jpg")).toBeNull();
    vi.stubGlobal("fetch", reply(Buffer.alloc(OFFER_IMAGE_MAX_BYTES + 1), { "content-type": "image/jpeg" })); // no length header
    expect(await fetchOfferImage("https://x.example.com/a.jpg")).toBeNull();
    vi.stubGlobal("fetch", reply(Buffer.alloc(OFFER_IMAGE_MAX_BYTES), { "content-type": "image/jpeg" }));
    expect(await fetchOfferImage("https://x.example.com/a.jpg")).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("wrong type, error status, http:// or junk URL → null, without fetching for the last two", async () => {
    vi.stubGlobal("fetch", reply("<html></html>", { "content-type": "text/html" }));
    expect(await fetchOfferImage("https://x.example.com/a.png")).toBeNull();
    vi.stubGlobal("fetch", reply(PNG, { "content-type": "image/png" }, 404));
    expect(await fetchOfferImage("https://x.example.com/a.png")).toBeNull();
    const f = reply(PNG, { "content-type": "image/png" });
    vi.stubGlobal("fetch", f);
    expect(await fetchOfferImage("http://x.example.com/a.png")).toBeNull();
    expect(await fetchOfferImage("not a url")).toBeNull();
    expect(f).not.toHaveBeenCalled();
  });

  it("the template prints only a data:image URI; a URL (or anything else) shows the gift icon", async () => {
    expect(offerImageDataUri("https://x.example.com/a.png")).toBeNull();
    expect(offerImageDataUri("data:text/html;base64,PGh0bWw+")).toBeNull();
    expect(offerImageDataUri('data:image/png;base64,AAAA" onerror="x')).toBeNull();
    const h = await renderHotel(hotel(), { title: "T", description: "D", image: "https://x.example.com/a.png" });
    expect(h).not.toContain("x.example.com");
    expect(h).not.toContain('data-block="offer-image"');
    expect(block(h, "offer")).toContain("<svg");
  });
});

describe("flight PNR box", () => {
  it("mapped airline: navy box with the QR, as before", async () => {
    const h = await renderFlight(flight());
    expect(h).toContain('data-block="web-checkin"');
    expect(h).not.toContain('data-block="checkin-hint"');
  });

  it("unmapped airline (Etihad): compact PNR box that doesn't stretch, plus the neutral check-in line; no QR", async () => {
    const h = await renderFlight(flight({}, { airline: "Etihad Airways", flight_no: "EY 217" }));
    expect(h).not.toContain('data-block="web-checkin"');
    const pnr = block(h, "pnr");
    expect(pnr).toMatch(/^data-block="pnr">\s*<div style="background:#00477F;border-radius:12px;padding:10px 12px;/);
    expect(pnr).toContain(">JDS7IP<");
    expect(block(h, "checkin-hint")).toContain("Check in online on the airline’s website or app.");
  });

  it("booking ID that repeats the PNR is hidden; a different one prints", async () => {
    const same = await renderFlight(flight({ booking_info: { booking_id: "jds7ip", pnr: "JDS7IP" } }));
    expect(block(same, "facts")).not.toContain("Booking ID");
    expect(block(await renderFlight(flight()), "facts")).toContain("1365647510279663");
  });
});
