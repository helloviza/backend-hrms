import { type VoucherPrice } from "./displayPrice.js";
export declare const CABIN_MAP: Record<number, string>;
export interface OfferItem {
    enabled: boolean;
    title: string;
    description: string;
    ctaText: string;
    ctaUrl: string;
    bgColor: string;
    imageUrl: string;
}
/** @deprecated use OfferItem */
export type OfferConfig = OfferItem;
/**
 * One row of the passenger manifest.
 *
 * The optional fields carry values that genuinely vary per passenger on a real
 * ticket. They are optional so existing callers (the SBT booking flow) keep
 * rendering exactly as before; when a field is absent the manifest falls back to
 * the booking-level value and then to the template's own default.
 */
export interface TicketPassenger {
    title: string;
    firstName: string;
    lastName: string;
    paxType: string;
    isLead: boolean;
    /** Per-passenger e-ticket number; falls back to the booking-level ticketId. */
    ticketNumber?: string | null;
    /** Allowances exactly as printed on the source document ("25 Kgs/adult", "1PC"). */
    checkInBaggage?: string | null;
    cabinBaggage?: string | null;
    seat?: string | null;
    meal?: string | null;
    /**
     * False when the source states no passenger type (paxType is then the
     * adapter's "adult" default). Read only by the redesigned ticket, which
     * prints no type it was not given; absent = stated (SBT).
     */
    paxTypeStated?: boolean;
}
export interface TicketBooking {
    pnr: string;
    bookingId: string;
    ticketId: string;
    status: string;
    origin: {
        code: string;
        city: string;
    };
    destination: {
        code: string;
        city: string;
    };
    departureTime: string;
    arrivalTime: string;
    /**
     * The leg's flight time, already worked out by the caller ("3h 35m"), or ""
     * for none. When given (even ""), it is printed as is instead of being
     * computed from departureTime/arrivalTime, which are local wall-clock times
     * with no zone and so give the wrong answer across time zones. The
     * extracted-voucher adapter always sets it; SBT callers leave it unset and
     * keep the computation below.
     */
    duration?: string | null;
    airlineCode: string;
    airlineName: string;
    flightNumber: string;
    cabin: number;
    passengers: TicketPassenger[];
    /**
     * Leg-level allowance, used when a passenger carries no value of its own.
     * Allowance is a property of the segment + fare, so it differs between legs.
     */
    checkInBaggage?: string | null;
    cabinBaggage?: string | null;
    /**
     * How this leg is titled on its own page: "Return" (default), "Onward", or
     * "Connecting". Reads into "<label> Journey" / "<label> E-Ticket" /
     * "<label> Flight", so it must be a bare adjective, not a sentence.
     */
    legLabel?: string | null;
    baseFare: number;
    taxes: number;
    extras: number;
    totalFare: number;
    currency: string;
    /** Low-cost carrier. Says nothing about refunds — see `refundable`. */
    isLCC: boolean;
    /**
     * Whether the BOOKED fare is refundable, as the supplier stated it (TBO
     * IsRefundable / NonRefundable, saved on the booking): true → "Refundable
     * (cancellation charges as per fare rules)", false → "Non-refundable",
     * absent / null → unknown, and the ticket claims neither.
     */
    refundable?: boolean | null;
    bookedAt?: string;
    createdAt: string;
    isDemo?: boolean;
    /**
     * Read only by the redesigned ticket (ticketRedesign.ts), which prints
     * nothing the source did not state. false = the departure/arrival clock was
     * not stated (the time in departureTime/arrivalTime is a 00:00 placeholder),
     * or the cabin was not stated (cabin is the adapter's Economy default).
     * Absent = stated (the SBT pages never set them).
     */
    departureTimeStated?: boolean;
    arrivalTimeStated?: boolean;
    cabinStated?: boolean;
}
export declare function getWebCheckInUrl(airline: string, pnr: string): string;
export declare function generateFlightSection(b: TicketBooking, segmentLabel: string): string;
/**
 * One extra page for a leg beyond the first, titled by `rb.legLabel`.
 *
 * There is no "Page X of N": the HTML can't know how many pages the printer
 * will make (one leg's content can run past A4), and counting legs printed
 * "Page 1 of 1" on two-page PDFs. `_opts` is accepted for older callers.
 */
export declare function generateReturnPageHTML(rb: TicketBooking, logoUrl?: string, _opts?: {
    pageIndex?: number;
    totalPages?: number;
}): Promise<string>;
/**
 * `displayPrice` (6th, optional) is the voucher flow's client price; the SBT
 * pages never pass it, so their ticket is byte-identical to before.
 */
export declare function generateTicketHTML(b: TicketBooking, offers?: OfferItem[], returnBooking?: TicketBooking | TicketBooking[], logoUrl?: string, showPrintButton?: boolean, displayPrice?: VoucherPrice | null): Promise<string>;
export declare const REFUNDABLE_TEXT = "Refundable (cancellation charges as per fare rules)";
export declare const NON_REFUNDABLE_TEXT = "Non-refundable";
/**
 * The trip's refund status: one status when every leg states the same, else
 * "mixed" (each leg is listed on its own), or null when no leg states one
 * (the ticket then claims neither).
 */
export declare function tripRefundStatus(legs: ReadonlyArray<Pick<TicketBooking, "refundable">>): "refundable" | "non-refundable" | "mixed" | null;
