// apps/backend/src/services/bookingEmails/offerPreview.ts
//
// /admin/sbt/offers → "Email offers" preview: the real booking email
// (renderBookingEmail) for a sample flight / hotel booking (fictional data from
// __fixtures__/samples.ts), with the live company contact details, hero and
// airline contacts, and the offers that would go out NOW — picked from the
// saved list, or from the page's unsaved edits (`draft`). Nothing is sent.
import SBTConfig from "../../models/SBTConfig.js";
import { getCompanySettings } from "../../utils/companySettings.js";
import { activeAirlineContacts } from "../../models/AirlineContact.js";
import { pickEmailPromos } from "@plumtrips/shared/voucher-templates/voucherOffer";
import { flightEmailViewOf, hotelEmailViewOf, renderBookingEmail, bookingEmailHeroUrl, shownOfferIds } from "./template.js";
import { promoSlotOf } from "./send.js";
import { SAMPLE_ROUND_TRIP, SAMPLE_HOTEL } from "./__fixtures__/samples.js";

const frontendOrigin = () => (process.env.FRONTEND_ORIGIN || "https://plumbox.plumtrips.com").replace(/\/+$/, "");

export type OfferPreview = { subject: string; html: string; offerIds: string[]; source: "saved" | "draft" };

export async function renderOfferPreview(
  type: "flight" | "hotel",
  o: { draft?: { flight: unknown[]; hotel: unknown[] } | null; now?: Date } = {},
): Promise<OfferPreview> {
  const now = o.now ?? new Date();
  const config = o.draft ?? ((await SBTConfig.findOne({ key: "offers" }).lean())?.value ?? {});
  const promos = pickEmailPromos(config, type === "flight" ? "flight_ticket" : "hotel_voucher", now).map(promoSlotOf);
  const view = type === "flight"
    ? flightEmailViewOf([SAMPLE_ROUND_TRIP], { frontendOrigin: frontendOrigin() })
    : hotelEmailViewOf(SAMPLE_HOTEL, { frontendOrigin: frontendOrigin() });
  const desk = await getCompanySettings();
  const mail = renderBookingEmail(view, {
    sentTo: ["traveller@example.com"],
    cc: [],
    concierge: { email: desk.supportEmail, phone: desk.supportPhone, whatsapp: desk.supportWhatsapp },
    documents: [type === "flight" ? "E-ticket-SAMPLE.pdf" : "Hotel-voucher-SAMPLE.pdf"],
    heroUrl: bookingEmailHeroUrl(view.kind),
    promos,
    airlineContacts: type === "flight" ? await activeAirlineContacts() : [],
    relationshipManager: null,
    now,
  });
  return { subject: mail.subject, html: mail.html, offerIds: shownOfferIds(promos), source: o.draft ? "draft" : "saved" };
}
