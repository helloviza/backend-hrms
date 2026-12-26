// apps/backend/src/services/sbtTicket.ts
//
// The SBT flight e-ticket: one design everywhere — the shared v3 template
// (ticketRedesign.ts) that /admin/vouchers uses — built on the server from the
// saved bookings, every leg of the trip in one document (a round trip: both
// flights; multi-city: every leg).
//
// Refund status comes from the BOOKED fare, as TBO stated it, never from the
// carrier type. Incident 2026-12-12 (OFWG7B / R6Z6NS, Akasa corporate fare):
// TBO said IsRefundable true at FareQuote and NonRefundable false on the
// Ticket reply, but the ticket printed "NON-REFUNDABLE" because the template
// read isLCC and the save looked for FlightItinerary.IsRefundable, which the
// Ticket reply does not carry.

import type { TicketBooking } from "@plumtrips/shared/voucher-templates/ticketGenerator";
import { generateTicketRedesignHTML } from "@plumtrips/shared/voucher-templates/ticketRedesign";
import type { VoucherPrice } from "@plumtrips/shared/voucher-templates/displayPrice";
import type { VoucherOffer } from "@plumtrips/shared/voucher-templates/voucherOffer";

type AnyObj = Record<string, any>;

/** The FlightItinerary of a Book / Ticket / GetBookingDetails reply as saved on SBTBooking.raw. */
function itineraryOf(raw: unknown): AnyObj | null {
  const r = raw as AnyObj | null | undefined;
  const fi = r?.Response?.Response?.FlightItinerary ?? r?.Response?.FlightItinerary ?? r?.FlightItinerary;
  return fi && typeof fi === "object" ? fi : null;
}

/**
 * Is the booked fare refundable, per TBO's reply? IsRefundable when present,
 * else the itinerary's NonRefundable (what the Ticket reply carries); neither
 * → undefined (unknown — the ticket then claims nothing).
 */
export function bookedFareRefundable(raw: unknown): boolean | undefined {
  const fi = itineraryOf(raw);
  if (!fi) return undefined;
  if (typeof fi.IsRefundable === "boolean") return fi.IsRefundable;
  if (typeof fi.NonRefundable === "boolean") return !fi.NonRefundable;
  return undefined;
}

/** A saved booking's refund status: the stored flag, else its saved TBO reply (bookings before the flag was saved). */
export function bookingRefundable(doc: AnyObj): boolean | null {
  if (typeof doc?.isRefundable === "boolean") return doc.isRefundable;
  return bookedFareRefundable(doc?.raw) ?? null;
}

/** "Return" for a round trip's second flight; otherwise the template's default. */
function legLabelOf(doc: AnyObj): string | null {
  return doc?.tripType === "RETURN" && Number(doc?.legIndex) > 0 ? "Return" : null;
}

const str = (v: unknown) => (v == null ? "" : String(v));
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : str(v));

/** One saved SBTBooking → the shared template's TicketBooking (selling prices only). */
export function ticketBookingOf(doc: AnyObj): TicketBooking {
  return {
    pnr: str(doc.pnr),
    bookingId: str(doc.bookingId),
    ticketId: str(doc.ticketId),
    status: str(doc.status) || "CONFIRMED",
    origin: { code: str(doc.origin?.code), city: str(doc.origin?.city) },
    destination: { code: str(doc.destination?.code), city: str(doc.destination?.city) },
    departureTime: str(doc.departureTime),
    arrivalTime: str(doc.arrivalTime),
    airlineCode: str(doc.airlineCode),
    airlineName: str(doc.airlineName),
    flightNumber: str(doc.flightNumber),
    cabin: num(doc.cabin) || 2,
    passengers: (Array.isArray(doc.passengers) ? doc.passengers : []).map((p: AnyObj) => ({
      title: str(p?.title),
      firstName: str(p?.firstName),
      lastName: str(p?.lastName),
      paxType: str(p?.paxType) || "adult",
      isLead: p?.isLead === true,
    })),
    legLabel: legLabelOf(doc),
    baseFare: num(doc.baseFare),
    taxes: num(doc.taxes),
    extras: num(doc.extras),
    totalFare: num(doc.totalFare),
    currency: str(doc.currency) || "INR",
    isLCC: doc.isLCC === true,
    refundable: bookingRefundable(doc),
    bookedAt: iso(doc.bookedAt),
    createdAt: iso(doc.createdAt),
    isDemo: doc.isDemo === true,
  };
}

/** What the traveller paid for the whole trip, printed once: each leg's own share added up. */
export function tripDisplayPrice(docs: AnyObj[]): VoucherPrice | null {
  const total = docs.reduce((s, d) => s + num(d?.totalFare), 0);
  if (!(total > 0)) return null;
  const currency = str(docs[0]?.currency) || "INR";
  if (currency !== "INR") return null;
  return { amount: Math.round(total * 100) / 100, currency: "INR", inclusiveOfTaxes: true };
}

/** Legs in trip order (outbound first). */
export function orderLegs(docs: AnyObj[]): AnyObj[] {
  return [...docs].sort((a, b) => num(a?.legIndex) - num(b?.legIndex));
}

/** A leg with every fare field zeroed (hideFare): nothing to print even if a template reads one. */
function withoutFare(t: TicketBooking): TicketBooking {
  return { ...t, baseFare: 0, taxes: 0, extras: 0, totalFare: 0 };
}

/**
 * The e-ticket HTML for a trip (one booking, or every leg of a round trip /
 * multi-city). `hideFare`: no price anywhere (booking emails,
 * docs/audits/booking-emails-plan.md); default false = the page as before.
 */
export async function sbtTicketHTML(
  docs: AnyObj[],
  opts: { offer?: VoucherOffer | null; now?: Date; hideFare?: boolean } = {},
): Promise<string> {
  const legs = orderLegs(docs);
  if (!legs.length) throw new Error("No booking to ticket");
  const tickets = legs.map(ticketBookingOf).map((t) => (opts.hideFare ? withoutFare(t) : t));
  const [first, ...later] = tickets;
  return generateTicketRedesignHTML(first, later, {
    displayPrice: opts.hideFare ? null : tripDisplayPrice(legs),
    offer: opts.offer ?? null,
    ...(opts.now ? { now: opts.now } : {}),
  });
}
