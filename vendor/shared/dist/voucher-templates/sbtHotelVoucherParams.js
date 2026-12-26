// packages/shared/src/voucher-templates/sbtHotelVoucherParams.ts
//
// An SBT hotel booking → the params generateHotelVoucherHTML takes. The same
// rules the SBT pages use in the browser (apps/frontend/src/pages/sbt/
// SBTHotelBookings.tsx downloadVoucher), here so the server can render the
// voucher for booking emails (docs/audits/booking-emails-plan.md §7.2) and
// the pages can switch to this one builder later.
//
// Input: the CUSTOMER view of the booking (backend customerHotelBooking —
// costs stripped, cancellation tiers as percentages), exactly what the
// browser receives. Never pass the raw document.
//
// Not reconciled (TBO cert Item 31: no voucher before the deferred status
// check, or 5 minutes for bookings older than that infrastructure) → throws
// HotelVoucherNotReconciled (code NOT_RECONCILED) instead of building params
// the generator would refuse.
import QRCode from "qrcode";
import { extractFirstName, parseAdditionalConditions, parseHotelPolicies, } from "./hotelVoucherGenerator.js";
/** Same window as the SBT pages' Download gate. */
export const HOTEL_VOUCHER_RECONCILE_GRACE_MS = 5 * 60 * 1000;
export class HotelVoucherNotReconciled extends Error {
    code = "NOT_RECONCILED";
    constructor() {
        super("The hotel voucher is not ready yet: the booking is still being confirmed with the hotel.");
    }
}
/** Has the booking been reconciled with TBO (or is it old enough to pre-date the check)? */
export function isHotelVoucherReconciled(b, now = new Date()) {
    if (b?.statusCheckDone === true)
        return true;
    const at = b?.createdAt ?? b?.bookedAt;
    const ageMs = at ? now.getTime() - new Date(at).getTime() : Infinity;
    return ageMs > HOTEL_VOUCHER_RECONCILE_GRACE_MS;
}
/** The Google Maps search link the voucher's QR code points at. */
export function hotelMapsUrl(b) {
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent((b?.hotelName || "Hotel") + " " + (b?.hotelAddress || ""))}`;
}
/** The lead guest's name as the SBT pages print it. */
function leadGuestNameOf(b) {
    return (b.guestName ||
        b.leadGuestName ||
        b.guests?.[0]?.name ||
        (b.guests?.[0]?.FirstName ? `${b.guests[0].FirstName} ${b.guests[0].LastName || ""}`.trim() : "") ||
        b.primaryGuest ||
        b.leadGuest ||
        "");
}
function displayVoucherStatusOf(b) {
    if (b.voucherStatus === "GENERATED")
        return "CONFIRMED";
    if (b.voucherStatus === "FAILED" && b.status === "CONFIRMED")
        return "CONFIRMED";
    return b.isHeld ? "HOLD" : "CONFIRMED";
}
/**
 * The voucher params for one SBT hotel booking (customer view). Throws
 * HotelVoucherNotReconciled when the voucher may not be shown yet.
 */
export async function sbtHotelVoucherParamsOf(b, ctx = {}) {
    if (!isHotelVoucherReconciled(b, ctx.now))
        throw new HotelVoucherNotReconciled();
    const rawGuestName = leadGuestNameOf(b);
    const inclusionsRaw = b.inclusions || b.roomInclusion || "";
    const inclusions = typeof inclusionsRaw === "string"
        ? inclusionsRaw.split(",").map((s) => s.trim()).filter(Boolean)
        : Array.isArray(inclusionsRaw) ? inclusionsRaw : [];
    const qrUrl = ctx.qrUrl ?? (await QRCode.toDataURL(hotelMapsUrl(b)));
    const params = {
        hotelName: b.hotelName || "Hotel",
        hotelAddress: b.hotelAddress || "",
        checkIn: b.checkIn,
        checkOut: b.checkOut,
        bookingId: b.bookingId || b._id,
        confirmationNo: b.confirmationNo || "",
        bookingRefNo: b.bookingRefNo || "",
        invoiceNumber: b.invoiceNumber || "",
        roomName: b.roomName || b.roomType || "",
        guestFirstName: extractFirstName(b.guests?.[0]?.FirstName || rawGuestName),
        leadGuestName: rawGuestName || "—",
        inclusions,
        cancelPolicies: b.cancelPolicies || b.cancellationPolicies || [],
        // Server-resolved from TBO (true / false / null) — null prints no promise.
        refundable: typeof b.isRefundable === "boolean" ? b.isRefundable : null,
        displayVoucherStatus: displayVoucherStatusOf(b),
        totalFare: b.totalFare || b.amount || 0,
        tboReferenceNo: b.tboReferenceNo ?? null,
        hotelPolicies: parseHotelPolicies(b.bookingDetailRaw),
        additionalConditions: parseAdditionalConditions(b.bookingDetailRaw),
        qrUrl,
        logoBodyBase64: ctx.logoBodyBase64 ?? "",
        offers: (ctx.offers ?? []).filter((o) => o?.enabled),
        supportEmail: ctx.supportEmail,
        reconciled: true,
    };
    if (ctx.hideFare)
        params.hideFare = true;
    if (ctx.showPrintButton === false)
        params.showPrintButton = false;
    return params;
}
