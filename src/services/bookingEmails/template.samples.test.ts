// apps/backend/src/services/bookingEmails/template.samples.test.ts
//
// docs/samples/booking-emails — the emails to look at in a browser:
//   flight-round-trip-domestic.html  DEL ⇄ CCU, one booking (split return), 2
//                                    travellers, no PNR on the return; both
//                                    promo slots filled (dummy ads); DigiYatra
//   flight-international.html        BOM → DXB, a filled-in airline support card
//                                    (placeholder details), no DigiYatra, no ads:
//                                    the promo row is gone entirely
//   hotel-voucher-email.html         both promo slots filled (dummy ads)
//   flight-one-offer.html            DEL ⇄ CCU with ONE offer: the full-width
//                                    card (image left, text right)
//   hotel-voucher-no-ads.html        the hotel email with no offers
// All are the 800px fluid layout (Outlook: a fixed 800px table).
// PNG renders (desktop + 390 px phone) sit in png/ — scripts in
// docs/samples/booking-emails/README.md.
// This test renders the three, checks the slots render / collapse, and fails
// when a file on disk is out of date. Rewrite them with:
//   WRITE_BOOKING_EMAIL_SAMPLES=1 vitest run src/services/bookingEmails/template.samples.test.ts
//
// Pure: no database, no network (the ad images are remote URLs, not fetched).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flightEmailViewOf, hotelEmailViewOf, renderBookingEmail, PROMO_IMAGE, PROMO_IMAGE_SINGLE, promoLink } from "./template.js";
import { ORIGIN, SAMPLE_ROUND_TRIP, SAMPLE_INTERNATIONAL, SAMPLE_AIRLINE_CONTACTS, SAMPLE_HOTEL, SAMPLE_CTX, SAMPLE_HOTEL_CTX, SAMPLE_PROMOS, SAMPLE_RM } from "./__fixtures__/samples.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.resolve(here, "../../../../../docs/samples/booking-emails");
const WRITE = process.env.WRITE_BOOKING_EMAIL_SAMPLES === "1";

const flightCtx = { ...SAMPLE_CTX, airlineContacts: SAMPLE_AIRLINE_CONTACTS };
const samples = {
  "flight-round-trip-domestic.html": () =>
    renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...flightCtx, documents: ["E-ticket-QWE7RT.pdf"], promos: SAMPLE_PROMOS, relationshipManager: SAMPLE_RM }).html,
  "flight-international.html": () =>
    renderBookingEmail(flightEmailViewOf([SAMPLE_INTERNATIONAL], ORIGIN), { ...flightCtx, sentTo: ["anaya@acme.test"], cc: [], documents: ["E-ticket-INT9KL.pdf"], promos: [] }).html,
  "hotel-voucher-email.html": () =>
    renderBookingEmail(hotelEmailViewOf(SAMPLE_HOTEL, ORIGIN), { ...SAMPLE_HOTEL_CTX, promos: SAMPLE_PROMOS }).html,
  "flight-one-offer.html": () =>
    renderBookingEmail(flightEmailViewOf([SAMPLE_ROUND_TRIP], ORIGIN), { ...flightCtx, documents: ["E-ticket-QWE7RT.pdf"], promos: [SAMPLE_PROMOS[0], null], relationshipManager: SAMPLE_RM }).html,
  "hotel-voucher-no-ads.html": () =>
    renderBookingEmail(hotelEmailViewOf(SAMPLE_HOTEL, ORIGIN), { ...SAMPLE_HOTEL_CTX, promos: [] }).html,
} as const;

const count = (html: string, needle: string) => html.split(needle).length - 1;
const norm = (s: string) => s.replace(/\r\n/g, "\n");

describe("docs/samples/booking-emails", () => {
  it("both slots filled: two promo cards side by side, each with its image, headline and link", () => {
    for (const name of ["flight-round-trip-domestic.html", "hotel-voucher-email.html"] as const) {
      const html = samples[name]();
      expect(count(html, 'data-block="promo"'), name).toBe(2);
      expect(count(html, 'class="stack promo-c"'), name).toBe(2);
      const campaign = name.startsWith("flight") ? "flight_ticket" : "hotel_voucher";
      for (const p of SAMPLE_PROMOS) {
        expect(html).toContain(`src="${p.imageUrl}"`);
        expect(html).toContain(p.headline);
        expect(html).toContain(`href="${promoLink(p.linkUrl, campaign, p.slot!).replace(/&/g, "&amp;")}"`);
      }
    }
  });

  it("both promo images sit in the same fixed box (explicit width / height, cropped, centred)", () => {
    for (const name of ["flight-round-trip-domestic.html", "hotel-voucher-email.html"] as const) {
      const imgs = samples[name]().match(/<img [^>]*alt="[^"]*"[^>]*object-fit:cover[^>]*>/g) || [];
      expect(imgs, name).toHaveLength(2);
      for (const tag of imgs) {
        expect(tag).toContain(`width="${PROMO_IMAGE.width}" height="${PROMO_IMAGE.height}"`);
        expect(tag).toContain("height:auto;aspect-ratio:16/9;object-fit:cover;object-position:center;");
      }
    }
  });

  it("one offer: a single full-width card, image left (16:9 box), text right", () => {
    const html = samples["flight-one-offer.html"]();
    expect(count(html, 'data-block="promo"')).toBe(1);
    expect(html).not.toContain('class="stack promo-c"');
    expect(html).toContain(`class="stack promo-pic" valign="top" width="${PROMO_IMAGE_SINGLE.width}"`);
    expect(html).toContain(`width="${PROMO_IMAGE_SINGLE.width}" height="${PROMO_IMAGE_SINGLE.height}"`);
    expect(html).toContain("Offers for you");
  });

  it("no ads: no promo card and no empty promo row", () => {
    for (const name of ["flight-international.html", "hotel-voucher-no-ads.html"] as const) {
      const html = samples[name]();
      expect(html).not.toContain('data-block="promo"');
      expect(html).not.toContain("promo-c\"");
      expect(html).not.toContain("Offers for you");
    }
  });

  it("the requested scenarios: two directions + no PNR on one, international without DigiYatra, hotel", () => {
    const rt = samples["flight-round-trip-domestic.html"]();
    expect(rt).toContain("Flight 2 of 2");
    expect(rt.match(/Airline PNR/g)).toHaveLength(1);
    expect(rt).toContain("Skip the queues with DigiYatra");
    expect(rt).toContain('data-logo="digiyatra"');
    expect(rt).toContain("Your Relationship Manager: <b>Neha Kapoor</b>");
    expect(samples["hotel-voucher-email.html"]()).not.toContain('data-block="rm"');
    const intl = samples["flight-international.html"]();
    expect(intl).not.toContain("DigiYatra");
    expect(intl).toContain("Air India support");
    expect(samples["hotel-voucher-email.html"]()).toContain("For a smooth stay");
  });

  it("no stale sample files are left behind", () => {
    const html = fs.existsSync(SAMPLES_DIR) ? fs.readdirSync(SAMPLES_DIR).filter((f) => f.endsWith(".html")) : [];
    expect(html.sort()).toEqual(Object.keys(samples).sort());
  });

  it("the files on disk are the current renders", () => {
    if (WRITE) fs.mkdirSync(SAMPLES_DIR, { recursive: true });
    const stale: string[] = [];
    for (const [name, render] of Object.entries(samples)) {
      const file = path.join(SAMPLES_DIR, name);
      const html = render();
      if (WRITE) fs.writeFileSync(file, html, "utf8");
      else if (!fs.existsSync(file) || norm(fs.readFileSync(file, "utf8")) !== norm(html)) stale.push(name);
    }
    expect(stale, "re-run with WRITE_BOOKING_EMAIL_SAMPLES=1").toEqual([]);
  });
});
