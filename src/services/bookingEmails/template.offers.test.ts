// apps/backend/src/services/bookingEmails/template.offers.test.ts
//
// Booking emails P2 (docs/audits/booking-emails-plan.md §7.1-D, §7.7):
//   W   the wider email: a fluid card up to 800px, Outlook gets a fixed 800px
//       table, the hero fills the width, the phone layout starts at 599px;
//       approval emails keep their 600px card
//   P   pickEmailPromos: date window, active, surfaces, email type, one per
//       slot, newest updated wins; pickVoucherOffer: old offers unchanged,
//       now also active + dates + surfaces
//   T   the offer section: one → one full-width card, two → side by side,
//       none → byte-identical to the no-ads golden; UTM tags (own params
//       kept), https-only links, escaping, "Offers for you"
//   C   normaliseOffers: limits, https, dates, ids, updatedAt only on change
//
// Pure: no database, no network.
import { describe, it, expect } from "vitest";
import {
  pickEmailPromos,
  pickVoucherOffer,
  offerStatus,
  offerSurfaces,
  emailPromoOf,
} from "@plumtrips/shared/voucher-templates/voucherOffer";
import { flightEmailViewOf, hotelEmailViewOf, renderBookingEmail, promoLink, shownOfferIds, EMAIL_WIDTH } from "./template.js";
import { promoSlotOf } from "./send.js";
import { renderEmailShell } from "../emailLayout.js";
import { normaliseOffers, OfferConfigError } from "../offerConfig.js";
import { ORIGIN, SAMPLE_FLIGHT_LEGS, SAMPLE_HOTEL, SAMPLE_CTX, SAMPLE_HOTEL_CTX } from "./__fixtures__/samples.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const golden = (f: string) => fs.readFileSync(path.join(here, "__golden__", f), "utf8").replace(/\r\n/g, "\n");
const NOW = new Date("2026-12-26T10:00:00Z");
const flight = (promos?: any) => renderBookingEmail(flightEmailViewOf(SAMPLE_FLIGHT_LEGS, ORIGIN), { ...SAMPLE_CTX, ...(promos !== undefined ? { promos } : {}) });
const hotel = (promos?: any) => renderBookingEmail(hotelEmailViewOf(SAMPLE_HOTEL, ORIGIN), { ...SAMPLE_HOTEL_CTX, ...(promos !== undefined ? { promos } : {}) });
const count = (s: string, n: string) => s.split(n).length - 1;

const item = (o: Record<string, any> = {}) => ({
  id: "offer-1",
  enabled: true,
  headline: "Helloviza visas",
  surfaces: ["email"],
  emailTypes: ["flight_ticket"],
  slot: 1,
  updatedAt: "2026-12-20T00:00:00Z",
  ...o,
});

describe("W — the wider email", () => {
  it("fluid card: width 100%, max-width 800px, centred; Outlook a fixed 800px table", () => {
    const html = flight().html;
    expect(EMAIL_WIDTH).toBe(800);
    expect(html).toContain('<!--[if mso]><table role="presentation" width="800" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td><![endif]-->');
    expect(html).toMatch(/<table role="presentation" class="container" width="100%"[^>]*style="width:100%;max-width:800px;margin:0 auto;/);
    expect(html).not.toContain("max-width:600px");
  });

  it("the hero image fills the 800px card", () => {
    expect(flight().html).toMatch(/<img src="[^"]*Airport_Hero\.jpg" width="800" alt="" class="hero-img" style="display:block;width:100%;max-width:100%;height:auto;/);
  });

  it("phone layout at 599px and below (desktop from 600px: 5 packing icons a row, contacts side by side)", () => {
    const html = flight().html;
    expect(html).toContain("@media screen and (max-width:599px)");
    expect(html).not.toContain("max-width:620px");
    expect(html).toMatch(/class="pk-c" valign="top" align="center" width="20%"/);
  });

  it("approval emails keep the fixed 600px card", () => {
    const html = renderEmailShell({ title: "t", preheader: "p" }, "<tr><td>x</td></tr>");
    expect(html).toContain('class="container" width="600"');
    expect(html).toContain("width:600px;max-width:600px;");
    expect(html).toContain("@media screen and (max-width:620px)");
  });
});

describe("P — pickers", () => {
  it("date window: before / inside / after / open-ended (start inclusive, end exclusive)", () => {
    const o = item({ startsAt: "2026-12-26T00:00:00Z", endsAt: "2026-12-31T00:00:00Z" });
    const at = (iso: string) => pickEmailPromos({ flight: [o] }, "flight_ticket", new Date(iso))[0]?.id ?? null;
    expect(at("2026-12-25T23:59:59Z")).toBeNull();
    expect(at("2026-12-26T00:00:00Z")).toBe("offer-1");
    expect(at("2026-12-30T23:59:59Z")).toBe("offer-1");
    expect(at("2026-12-31T00:00:00Z")).toBeNull();
    expect(pickEmailPromos({ flight: [item()] }, "flight_ticket", new Date("2030-01-01"))[0]?.id).toBe("offer-1");
    expect(offerStatus(o, new Date("2026-12-25T00:00:00Z"))).toBe("scheduled");
    expect(offerStatus(o, new Date("2027-01-01T00:00:00Z"))).toBe("expired");
    expect(offerStatus({ ...o, active: false }, NOW)).toBe("off");
    expect(offerStatus(o, NOW)).toBe("live");
  });

  it("active=false is hidden (email and PDF)", () => {
    expect(pickEmailPromos({ flight: [item({ active: false })] }, "flight_ticket", NOW)).toEqual([null, null]);
    expect(pickVoucherOffer([{ enabled: true, title: "T", active: false }], NOW)).toBeNull();
  });

  it("email only: surfaces must include email, emailTypes the type, and a headline", () => {
    expect(pickEmailPromos({ flight: [item({ surfaces: ["pdf"] })] }, "flight_ticket", NOW)[0]).toBeNull();
    expect(pickEmailPromos({ flight: [item({ surfaces: undefined })] }, "flight_ticket", NOW)[0]).toBeNull();
    expect(pickEmailPromos({ flight: [item()] }, "hotel_voucher", NOW)[0]).toBeNull();
    expect(pickEmailPromos({ flight: [item({ headline: " " })] }, "flight_ticket", NOW)[0]).toBeNull();
    // the hotel list is searched too
    expect(pickEmailPromos({ hotel: [item({ emailTypes: ["hotel_voucher"] })] }, "hotel_voucher", NOW)[0]?.id).toBe("offer-1");
  });

  it("per slot at most one; newest updated wins", () => {
    const cfg = {
      flight: [
        item({ id: "older-s1", updatedAt: "2026-12-01T00:00:00Z" }),
        item({ id: "newer-s1", updatedAt: "2026-12-24T00:00:00Z" }),
        item({ id: "only-s2", slot: 2 }),
      ],
      hotel: [item({ id: "newest-s1", updatedAt: "2026-12-25T00:00:00Z", emailTypes: ["flight_ticket", "hotel_voucher"] })],
    };
    const [a, b] = pickEmailPromos(cfg, "flight_ticket", NOW);
    expect(a).toMatchObject({ id: "newest-s1", slot: 1 });
    expect(b).toMatchObject({ id: "only-s2", slot: 2 });
  });

  it("card text: trimmed to the limits, default button label, https only", () => {
    const c = emailPromoOf(item({ headline: "H".repeat(70), body: "B".repeat(130), linkUrl: "http://x.example", imageUrl: "javascript:alert(1)" }))!;
    expect(c.headline).toHaveLength(60);
    expect(c.body).toHaveLength(120);
    expect(c.ctaLabel).toBe("Know more");
    expect(c.linkUrl).toBe("");
    expect(c.imageUrl).toBe("");
  });

  it("old PDF offers are picked exactly as before (no email fields = PDF, always on)", () => {
    const old = [{ enabled: false, title: "off" }, { enabled: true, title: "Lounge", description: "d", imageUrl: "https://x.example/a.png" }];
    expect(offerSurfaces(old[1])).toEqual(["pdf"]);
    expect(pickVoucherOffer(old)).toEqual({ title: "Lounge", description: "d", imageUrl: "https://x.example/a.png" });
    expect(pickVoucherOffer(old, new Date("2035-01-01"))).toEqual({ title: "Lounge", description: "d", imageUrl: "https://x.example/a.png" });
  });

  it("the PDF skips an email-only offer and one outside its dates", () => {
    const list = [
      { enabled: true, title: "email only", surfaces: ["email"] },
      { enabled: true, title: "next week", startsAt: "2027-01-02T00:00:00Z" },
      { enabled: true, title: "both", surfaces: ["pdf", "email"] },
    ];
    expect(pickVoucherOffer(list, NOW)?.title).toBe("both");
  });
});

describe("T — the offer section", () => {
  const one = (o: Record<string, any> = {}) => promoSlotOf({ id: "visas01", slot: 1, headline: "Helloviza visas", body: "Visas made simple", ctaLabel: "Know more", linkUrl: "https://helloviza.example/visa?src=mail&x=1", imageUrl: "https://cdn.example/v.jpg", ...o });

  it("none → byte-identical to the no-ads golden (undefined, [], [null, null])", () => {
    expect(flight().html.replace(/\r\n/g, "\n")).toBe(golden("flight-email.html"));
    expect(flight([]).html).toBe(flight().html);
    expect(flight([null, null]).html).toBe(flight().html);
    expect(hotel([null, null]).html.replace(/\r\n/g, "\n")).toBe(golden("hotel-email.html"));
    expect(flight([null, null]).text.replace(/\r\n/g, "\n")).toBe(golden("flight-email.txt"));
  });

  it("one offer → one full-width card (image left, text right), labelled \"Offers for you\"", () => {
    const html = flight([one(), null]).html;
    expect(count(html, 'data-block="promo"')).toBe(1);
    expect(html).toContain('data-slot="1" data-offer="visas01"');
    expect(html).toContain('class="stack promo-pic" valign="top" width="320"');
    expect(html).toContain('width="320" height="180" alt="Helloviza visas"');
    expect(html).not.toContain('class="stack promo-c"');
    expect(html).toContain("Offers for you");
  });

  it("a lone slot-2 offer still reports slot 2 in its UTM", () => {
    const html = flight([null, one({ slot: 2 })]).html;
    expect(html).toContain("utm_content=slot2");
    expect(count(html, 'data-block="promo"')).toBe(1);
  });

  it("two offers → side by side, 16:9 boxes of the same size", () => {
    const html = hotel([one(), one({ id: "transf1", slot: 2, headline: "Transfers" })]).html;
    expect(count(html, 'class="stack promo-c"')).toBe(2);
    expect(count(html, 'width="362" height="204"')).toBe(2);
    expect(count(html, "aspect-ratio:16/9;object-fit:cover;object-position:center;")).toBe(2);
  });

  it("UTM tags added, the link's own parameters kept, an existing utm_* replaced", () => {
    expect(promoLink("https://helloviza.example/visa?src=mail&x=1", "flight_ticket", 1)).toBe(
      "https://helloviza.example/visa?src=mail&x=1&utm_source=plumbox&utm_medium=email&utm_campaign=flight_ticket&utm_content=slot1",
    );
    expect(promoLink("https://a.example/p?utm_source=old#top", "hotel_voucher", 2)).toBe(
      "https://a.example/p?utm_source=plumbox&utm_medium=email&utm_campaign=hotel_voucher&utm_content=slot2#top",
    );
    const html = flight([one(), null]).html;
    expect(html).toContain('href="https://helloviza.example/visa?src=mail&amp;x=1&amp;utm_source=plumbox&amp;utm_medium=email&amp;utm_campaign=flight_ticket&amp;utm_content=slot1"');
  });

  it("https only: http / javascript links get no link at all", () => {
    expect(promoLink("http://a.example", "flight_ticket", 1)).toBe("");
    expect(promoLink("javascript:alert(1)", "flight_ticket", 1)).toBe("");
    const html = flight([{ headline: "No link", linkUrl: "javascript:alert(1)", imageUrl: "http://insecure.example/i.jpg" }]).html;
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("insecure.example");
    expect(html).toContain("No link");
  });

  it("every offer text is escaped", () => {
    const evil = '<img src=x onerror=alert(1)>"\'&';
    const html = flight([one({ headline: evil.slice(0, 40), text: evil, linkLabel: "<b>go</b>", id: 'x"><script>' }), null]).html;
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<b>go</b>");
    expect(html).not.toContain('"><script>');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("shownOfferIds: the ids rendered, slot order", () => {
    expect(shownOfferIds([one(), null])).toEqual(["visas01"]);
    expect(shownOfferIds([null, one({ id: "b" })])).toEqual(["b"]);
    expect(shownOfferIds([])).toEqual([]);
  });
});

describe("C — normaliseOffers (PUT /admin/sbt/offers)", () => {
  const T0 = new Date("2026-12-26T10:00:00Z");
  const T1 = new Date("2026-12-27T10:00:00Z");

  it("old items pass through untouched apart from id / active / updatedAt", () => {
    const old = { enabled: true, title: "Lounge", description: "d", ctaText: "Go", ctaUrl: "http://legacy.example", bgColor: "#004080", imageUrl: "" };
    const out = normaliseOffers({ flight: [old], hotel: [] }, null, T0);
    expect(out.flight[0]).toMatchObject({ ...old, active: true, updatedAt: T0.toISOString() });
    expect(out.flight[0].id).toMatch(/^[A-Za-z0-9_-]{6,64}$/);
    expect(out.flight[0]).not.toHaveProperty("surfaces");
  });

  it("limits, https-only link, dates, slot, email needs headline + type + slot", () => {
    const bad = (o: Record<string, any>) => {
      try {
        normaliseOffers({ flight: [o] }, null, T0);
        return [];
      } catch (e) {
        expect(e).toBeInstanceOf(OfferConfigError);
        return (e as OfferConfigError).problems;
      }
    };
    expect(bad({ headline: "x".repeat(61) })[0]).toMatch(/Headline is longer than 60/);
    expect(bad({ body: "x".repeat(121) })[0]).toMatch(/Body is longer than 120/);
    expect(bad({ ctaLabel: "x".repeat(25) })[0]).toMatch(/Button label is longer than 24/);
    expect(bad({ linkUrl: "http://a.example" })[0]).toMatch(/https/);
    expect(bad({ linkUrl: "javascript:alert(1)" })[0]).toMatch(/https/);
    expect(bad({ startsAt: "nope" })[0]).toMatch(/Start is not a valid/);
    expect(bad({ startsAt: "2027-01-02T00:00:00Z", endsAt: "2027-01-01T00:00:00Z" })[0]).toMatch(/End must be after Start/);
    expect(bad({ slot: 3 })[0]).toMatch(/Slot must be 1 or 2/);
    expect(bad({ surfaces: ["email"] })).toEqual([
      "Flight offer 1: An email offer needs a Headline.",
      "Flight offer 1: An email offer needs at least one email type.",
      "Flight offer 1: An email offer needs Slot 1 or 2.",
    ]);
    expect(bad({ headline: "ok", surfaces: ["email"], emailTypes: ["flight_ticket"], slot: 1, linkUrl: "https://a.example" })).toEqual([]);
  });

  it("updatedAt moves only when the item changed (matched by id)", () => {
    const first = normaliseOffers({ flight: [item({ id: "keep-me" }), item({ id: "edit-me" })] }, null, T0);
    const resend = normaliseOffers({ flight: [first.flight[0], { ...first.flight[1], headline: "Edited" }] }, first, T1);
    expect(resend.flight[0].updatedAt).toBe(T0.toISOString());
    expect(resend.flight[1].updatedAt).toBe(T1.toISOString());
  });

  it("dates are stored as ISO instants; a copied id is replaced", () => {
    const out = normaliseOffers({ flight: [item({ id: "dup-id", startsAt: "2026-12-27T00:00:00+05:30" }), item({ id: "dup-id" })] }, null, T0);
    expect(out.flight[0].startsAt).toBe("2026-12-26T18:30:00.000Z");
    expect(out.flight[1].id).not.toBe("dup-id");
  });
});
