// apps/backend/src/services/bookingEmails/template.samples.test.ts
//
// docs/samples/booking-emails — the emails to look at in a browser:
//   flight-e-ticket-email.html          both promo slots filled (dummy ads)
//   hotel-voucher-email.html            both promo slots filled (dummy ads)
//   flight-e-ticket-email-no-ads.html   no ads: the promo row is gone entirely
// This test renders the three, checks the slots render / collapse, and fails
// when a file on disk is out of date. Rewrite them with:
//   WRITE_BOOKING_EMAIL_SAMPLES=1 vitest run src/services/bookingEmails/template.samples.test.ts
//
// Pure: no database, no network (the ad images are remote URLs, not fetched).
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { flightEmailViewOf, hotelEmailViewOf, renderBookingEmail, PROMO_IMAGE } from "./template.js";
import { ORIGIN, SAMPLE_FLIGHT_LEGS, SAMPLE_HOTEL, SAMPLE_CTX, SAMPLE_HOTEL_CTX, SAMPLE_PROMOS } from "./__fixtures__/samples.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_DIR = path.resolve(here, "../../../../../docs/samples/booking-emails");
const WRITE = process.env.WRITE_BOOKING_EMAIL_SAMPLES === "1";

const samples = {
  "flight-e-ticket-email.html": () =>
    renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, promos: SAMPLE_PROMOS }).html,
  "hotel-voucher-email.html": () =>
    renderBookingEmail(hotelEmailViewOf(SAMPLE_HOTEL, ORIGIN), { ...SAMPLE_HOTEL_CTX, promos: SAMPLE_PROMOS }).html,
  "flight-e-ticket-email-no-ads.html": () =>
    renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, promos: [] }).html,
} as const;

const count = (html: string, needle: string) => html.split(needle).length - 1;
const norm = (s: string) => s.replace(/\r\n/g, "\n");

describe("docs/samples/booking-emails", () => {
  it("both slots filled: two promo cards side by side, each with its image, headline and link", () => {
    for (const name of ["flight-e-ticket-email.html", "hotel-voucher-email.html"] as const) {
      const html = samples[name]();
      expect(count(html, 'data-block="promo"'), name).toBe(2);
      expect(count(html, 'class="stack promo-c"'), name).toBe(2);
      for (const p of SAMPLE_PROMOS) {
        expect(html).toContain(`src="${p.imageUrl}"`);
        expect(html).toContain(p.headline);
        expect(html).toContain(`href="${p.linkUrl!.replace(/&/g, "&amp;")}"`);
      }
    }
  });

  it("both promo images sit in the same fixed box (explicit width / height, cropped, centred)", () => {
    for (const name of ["flight-e-ticket-email.html", "hotel-voucher-email.html"] as const) {
      const imgs = samples[name]().match(/<img [^>]*alt="[^"]*"[^>]*object-fit:cover[^>]*>/g) || [];
      expect(imgs, name).toHaveLength(2);
      for (const tag of imgs) {
        expect(tag).toContain(`width="${PROMO_IMAGE.width}" height="${PROMO_IMAGE.height}"`);
        expect(tag).toContain(`height:${PROMO_IMAGE.height}px;object-fit:cover;object-position:center;`);
      }
    }
  });

  it("no ads: no promo card and no empty promo row", () => {
    const html = samples["flight-e-ticket-email-no-ads.html"]();
    expect(html).not.toContain('data-block="promo"');
    expect(html).not.toContain("promo-c\"");
    // Everything else is the same email: only the promo row differs.
    const withAds = samples["flight-e-ticket-email.html"]();
    expect(withAds.length).toBeGreaterThan(html.length);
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
