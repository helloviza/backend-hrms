import { type TicketBooking } from "./ticketGenerator.js";
import type { VoucherPrice } from "./displayPrice.js";
import type { VoucherOffer } from "./voucherOffer.js";
export interface TicketRedesignOptions {
    displayPrice?: VoucherPrice | null;
    /** The active flight offer (pickVoucherOffer); null/absent → no strip. */
    offer?: VoucherOffer | null;
    /** "Generated via PlumTrips" date and the copyright year; defaults to now. */
    now?: Date;
}
/** The mock-up's six general points, printed under "Important Travel Information". */
export declare const IMPORTANT_TRAVEL_INFORMATION: readonly string[];
/** The three "Travel essentials" tiles on page 1. */
export declare const TRAVEL_ESSENTIALS: readonly {
    icon: "clock" | "idcard" | "laptop";
    text: string;
}[];
/**
 * Airlines whose web check-in page the QR opens, matched by the IATA code in
 * the flight number ("6E 2135") or by name. Anything else prints the PNR box
 * without a QR — never a search-engine link.
 *   - Go First is gone (ceased operations).
 *   - Air India + Vistara (merged into Air India): airindia.com. The path was
 *     NOT verified from the build machine (the site didn't answer) — check it.
 *   - Air India Express is a separate airline: deliberately not matched.
 */
export declare const WEB_CHECKIN: readonly {
    airline: string;
    codes: readonly string[];
    name: RegExp;
    url: string;
}[];
/** The web check-in URL for this leg, or null (unmapped airline / no PNR). */
export declare function webCheckInUrl(airlineName: string | null | undefined, flightNumber: string | null | undefined, pnr: string | null | undefined): string | null;
/** Flight hero height: shorter than the hotel's so one leg + one passenger fits on one A4 page. */
export declare const FLIGHT_HERO_H = 140;
export declare function generateTicketRedesignHTML(first: TicketBooking, later: TicketBooking | TicketBooking[] | null | undefined, opts?: TicketRedesignOptions): Promise<string>;
