/* ── Cancellation policy display — shared utility ────────────────────────────
   Canonical source for cancellation-policy chip rendering across SBT hotel
   surfaces (Review, Confirmed, Detail, Guests, PaymentMode, Voucher).

   Centralizes the chip-strip pattern first introduced at SBTHotelReview.tsx
   (per-tier chip with charge label · "From [date]"). All consumers should
   import buildCancellationChips for full multi-tier displays or
   buildCancellationSummary for compact one-liners (room cards, summary boxes).
   ────────────────────────────────────────────────────────────────────────── */
/** Stitch design-system tone palette already in use elsewhere in the app. */
export const TONE_PALETTE = {
    success: { background: "#E1F5EE", color: "#085041", border: "#5DCAA5", iconChar: "✓" },
    warning: { background: "#FAEEDA", color: "#633806", border: "#F0C674", iconChar: "⚠" },
    danger: { background: "#FCEBEB", color: "#791F1F", border: "#E5A5A5", iconChar: "✕" },
    info: { background: "#EEF2FF", color: "#1E3A8A", border: "#C7D2FE", iconChar: "ℹ" },
};
/** Parse TBO date "DD-MM-YYYY HH:mm:ss" (or ISO fallback) into Date. */
export function parseTBODate(input) {
    if (!input || typeof input !== "string")
        return null;
    const m = input.match(/^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2}):(\d{2}))?$/);
    if (m) {
        const [, dd, mm, yyyy, hh = "00", mi = "00", ss = "00"] = m;
        const d = new Date(Number(yyyy), Number(mm) - 1, Number(dd), Number(hh), Number(mi), Number(ss));
        return isNaN(d.getTime()) ? null : d;
    }
    const d = new Date(input);
    return isNaN(d.getTime()) ? null : d;
}
/**
 * A TBO date as an instant. TBO states cancellation times in IST
 * ("DD-MM-YYYY HH:mm:ss"), so the same deadline is the same instant in the
 * browser and on the (UTC) server. Use for comparing with now — parseTBODate
 * stays the wall-clock reading used for display.
 */
export function tboDateIST(input) {
    if (!input || typeof input !== "string")
        return null;
    const m = input.trim().match(/^(\d{2})-(\d{2})-(\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
    if (m) {
        const [, dd, mm, yyyy, hh = "00", mi = "00", ss = "00"] = m;
        const t = Date.UTC(+yyyy, +mm - 1, +dd, +hh, +mi, +ss) - 330 * 60 * 1000;
        return Number.isFinite(t) ? new Date(t) : null;
    }
    const d = new Date(input);
    return isNaN(d.getTime()) ? null : d;
}
/** Format Date as "13 May 2026" (en-IN). */
export function formatDateShort(date) {
    return date.toLocaleDateString("en-IN", {
        day: "numeric",
        month: "short",
        year: "numeric",
    });
}
/**
 * Format a deadline as "11 Jul 2026, 23:59 IST" (24-hour). The Date is TBO's
 * wall-clock reading (parseTBODate) and TBO states these times in IST, so no
 * zone conversion happens here — the same text in any browser time zone.
 * The comma + "IST" make the time unmistakable: a bare "11:59" was read as a
 * 12-hour clock (2026-12-25).
 */
export function formatDateTime(date) {
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    return `${formatDateShort(date)}, ${hh}:${mm} IST`;
}
/** Subtract exactly one second — used to convert "next tier's FromDate" into a deadline. */
function subtractOneSecond(date) {
    return new Date(date.getTime() - 1000);
}
/**
 * Drop policies whose FromDate falls after the checkout date.
 * Such tiers can never apply and only clutter the display.
 */
export function isCancelDateValid(fromDate, checkOut) {
    const cancel = parseTBODate(fromDate || "");
    if (!cancel)
        return false;
    const checkout = new Date(checkOut);
    if (isNaN(checkout.getTime()))
        return true;
    return cancel <= checkout;
}
/**
 * Filter to policies that can still apply: FromDate ≤ checkOut.
 * Sorted by FromDate ascending. Preserves all valid tiers (no
 * "historical tier" pruning — users see the full multi-tier policy).
 */
export function getEffectiveCancelPolicies(policies, checkOut) {
    if (!Array.isArray(policies) || policies.length === 0)
        return [];
    const filtered = policies.filter((p) => {
        if (!p?.FromDate)
            return true;
        if (!checkOut)
            return true;
        return isCancelDateValid(p.FromDate, checkOut);
    });
    const withDates = filtered
        .map((p) => ({ raw: p, parsed: parseTBODate(p.FromDate || "") }))
        .filter((x) => x.parsed !== null);
    withDates.sort((a, b) => a.parsed.getTime() - b.parsed.getTime());
    return withDates.map((x) => x.raw);
}
/**
 * The tiers that still matter at `now`: the one in force (latest FromDate
 * at or before now, IST) and every later one. A tier whose successor has
 * already begun is over — a free window that ended is never shown as free.
 * Sorted by FromDate; undated tiers dropped (as getEffectiveCancelPolicies).
 */
export function currentCancelPolicies(policies, opts) {
    const tiers = getEffectiveCancelPolicies(policies, opts?.checkOut);
    const now = (opts?.now ?? new Date()).getTime();
    let start = 0;
    for (let i = 0; i < tiers.length; i++) {
        const t = tboDateIST(tiers[i].FromDate)?.getTime();
        if (t !== undefined && t <= now)
            start = i;
    }
    return tiers.slice(start);
}
const isPercentageType = (ct) => ct === "Percentage" || ct === "Percent" || ct === 2 || ct === "2";
const isFixedType = (ct) => ct === "Fixed" || ct === 1 || ct === "1";
/**
 * Convert N CancelPolicy tiers into N CancellationChip lines using
 * deadline-style labels for the free tier and any partial tier with
 * a successor.
 *
 * Per-tier label rules:
 *   Free tier (charge=0) WITH successor       → "Free cancellation until {next.FromDate − 1s, formatted as DD MMM YYYY HH:mm}"
 *   Free tier (charge=0) WITHOUT successor    → "Free cancellation any time"
 *   Partial % tier WITH successor             → "{N}% cancellation charge from {start DD MMM YYYY} to {end DD MMM YYYY}"
 *   Partial % tier WITHOUT successor          → "{N}% cancellation charge from {start DD MMM YYYY}"
 *   100% tier                                 → "100% cancellation charge from {start DD MMM YYYY}"
 *   Fixed-currency tier (charge>0)            → "{Currency} {N} cancellation charge from {start} [to {end}]"
 *
 * Special cases:
 *   1-tier non-refundable (single 100% Percentage tier) → "Non-refundable · 100% charge from booking date"
 *   1-tier free (lone free tier, no successor)          → "Free cancellation any time"
 *   1-tier partial (rare)                               → "{N}% cancellation charge from booking date"
 *
 * Returns [] if input is empty/invalid.
 */
export function buildCancellationChips(policies, opts) {
    if (!Array.isArray(policies) || policies.length === 0)
        return [];
    // Tiers already over (a free window whose deadline passed) are not shown:
    // what is left is the policy as it stands now.
    const filtered = currentCancelPolicies(policies, { checkOut: opts?.checkOut, now: opts?.now });
    // Earlier tiers have ended (e.g. the free window): "from booking date" would be untrue.
    const tiersEnded = filtered.length < getEffectiveCancelPolicies(policies, opts?.checkOut).length;
    const sorted = filtered
        .map((p) => ({ raw: p, parsed: parseTBODate(p.FromDate || "") }))
        .filter((x) => x.parsed !== null);
    if (sorted.length === 0)
        return [];
    const currencyFallback = opts?.currencyFallback || "INR";
    // Special case: 1-tier policy
    if (sorted.length === 1) {
        const only = sorted[0];
        const charge = Number(only.raw.CancellationCharge ?? 0);
        if (charge === 0) {
            return [{
                    label: "Free cancellation any time",
                    tone: "success",
                    icon: "check",
                    isFree: true,
                }];
        }
        if (isPercentageType(only.raw.ChargeType) && charge >= 100) {
            return [{
                    label: tiersEnded ? "Non-refundable" : "Non-refundable · 100% charge from booking date",
                    tone: "danger",
                    icon: "cross",
                    isFree: false,
                    chargePercentage: 100,
                }];
        }
        if (isPercentageType(only.raw.ChargeType)) {
            return [{
                    label: `${charge}% cancellation charge from booking date`,
                    tone: "warning",
                    icon: "warning",
                    isFree: false,
                    chargePercentage: charge,
                }];
        }
        if (isFixedType(only.raw.ChargeType)) {
            const currency = only.raw.Currency || currencyFallback;
            return [{
                    label: `${currency} ${charge.toLocaleString("en-IN")} cancellation charge from booking date`,
                    tone: "warning",
                    icon: "warning",
                    isFree: false,
                }];
        }
        return [{
                label: `${charge}% cancellation charge from booking date`,
                tone: charge >= 100 ? "danger" : "warning",
                icon: charge >= 100 ? "cross" : "warning",
                isFree: false,
                chargePercentage: charge,
            }];
    }
    // Multi-tier (2 or more): deadline-style for free tier + range-style for middle, open-ended for last
    const chips = [];
    for (let i = 0; i < sorted.length; i++) {
        const current = sorted[i];
        const next = sorted[i + 1];
        const charge = Number(current.raw.CancellationCharge ?? 0);
        const chargeType = current.raw.ChargeType;
        const deadline = next ? subtractOneSecond(next.parsed) : null;
        if (charge === 0 && deadline) {
            chips.push({
                label: `Free cancellation until ${formatDateTime(deadline)}`,
                tone: "success",
                icon: "check",
                isFree: true,
            });
            continue;
        }
        if (charge === 0 && !deadline) {
            chips.push({
                label: "Free cancellation any time",
                tone: "success",
                icon: "check",
                isFree: true,
            });
            continue;
        }
        if (isPercentageType(chargeType) && charge >= 100) {
            chips.push({
                label: `100% cancellation charge from ${formatDateShort(current.parsed)}`,
                tone: "danger",
                icon: "cross",
                isFree: false,
                chargePercentage: 100,
            });
            continue;
        }
        if (isPercentageType(chargeType) && charge > 0 && charge < 100 && deadline) {
            chips.push({
                label: `${charge}% cancellation charge from ${formatDateShort(current.parsed)} to ${formatDateShort(deadline)}`,
                tone: "warning",
                icon: "warning",
                isFree: false,
                chargePercentage: charge,
            });
            continue;
        }
        if (isPercentageType(chargeType) && charge > 0 && charge < 100 && !deadline) {
            chips.push({
                label: `${charge}% cancellation charge from ${formatDateShort(current.parsed)}`,
                tone: "warning",
                icon: "warning",
                isFree: false,
                chargePercentage: charge,
            });
            continue;
        }
        if (isFixedType(chargeType) && charge > 0) {
            const currency = current.raw.Currency || currencyFallback;
            const range = deadline
                ? `from ${formatDateShort(current.parsed)} to ${formatDateShort(deadline)}`
                : `from ${formatDateShort(current.parsed)}`;
            chips.push({
                label: `${currency} ${charge.toLocaleString("en-IN")} cancellation charge ${range}`,
                tone: "warning",
                icon: "warning",
                isFree: false,
            });
            continue;
        }
        // Fallback for unknown ChargeType — treat values >100 as a fixed amount.
        if (charge <= 100) {
            chips.push({
                label: `${charge}% cancellation charge from ${formatDateShort(current.parsed)}`,
                tone: charge >= 100 ? "danger" : "warning",
                icon: charge >= 100 ? "cross" : "warning",
                isFree: false,
                chargePercentage: charge,
            });
        }
        else {
            const currency = current.raw.Currency || currencyFallback;
            chips.push({
                label: `${currency} ${charge.toLocaleString("en-IN")} cancellation charge from ${formatDateShort(current.parsed)}`,
                tone: "warning",
                icon: "warning",
                isFree: false,
            });
        }
    }
    return chips;
}
/**
 * Refundability as TBO's cancellation tiers state it — three states:
 *   true  — some tier costs less than the full price (free, or a % below 100);
 *   false — every tier charges 100% (TBO's way of saying non-refundable);
 *   null  — no tier we can read, or only fixed-amount charges (whether a fixed
 *           amount is the full price is not stated) — never guessed.
 */
export function cancelPoliciesRefundable(policies) {
    if (!Array.isArray(policies))
        return null;
    const tiers = policies.filter((p) => p && p.CancellationCharge !== undefined && p.CancellationCharge !== null && p.CancellationCharge !== "" &&
        Number.isFinite(Number(p.CancellationCharge)));
    if (tiers.length === 0)
        return null;
    if (tiers.some((p) => Number(p.CancellationCharge) === 0))
        return true;
    if (tiers.some((p) => isPercentageType(p.ChargeType) && Number(p.CancellationCharge) < 100))
        return true;
    if (tiers.every((p) => isPercentageType(p.ChargeType) && Number(p.CancellationCharge) >= 100))
        return false;
    return null;
}
/* ── One TBO room's refund status — the rule the browser and the server share ──
   Used by the room cards (Detail), the Review page, and the backend's /book and
   voucher (apps/backend/src/services/sbtHotelRefund.ts re-exports it). */
/** TBO's tiers as CancelPolicy[]: GetBookingDetail names the charge "Charge". */
export function tboCancelPolicies(list) {
    if (!Array.isArray(list))
        return [];
    return list
        .filter((p) => !!p && typeof p === "object")
        .map((p) => ({ ...p, CancellationCharge: p.CancellationCharge ?? p.Charge }));
}
/**
 * One TBO room (search Rooms[] / PreBook Rooms[] / GetBookingDetail
 * HotelRoomsDetails[]): its own IsRefundable first, then its tiers.
 * true / false only when TBO's data says so; null = not stated.
 */
export function tboRoomRefundable(room) {
    if (!room || typeof room !== "object")
        return null;
    if (typeof room.IsRefundable === "boolean")
        return room.IsRefundable;
    // TBO's own fields only — never a lower-case flag a browser could have set.
    return cancelPoliciesRefundable(tboCancelPolicies(room.CancelPolicies ?? room.CancellationPolicies));
}
/**
 * True when the tier in force now (IST) charges 100% and so does every later
 * one — e.g. "free until 18 Dec, 100% from 19 Dec" seen on 20 Dec. False when
 * no tier is in force yet (the time before the first tier is not a charge).
 */
export function freeCancellationOver(policies, opts) {
    const tiers = currentCancelPolicies(tboCancelPolicies(policies), opts);
    if (tiers.length === 0)
        return false;
    const first = tboDateIST(tiers[0].FromDate);
    if (!first || first.getTime() > (opts?.now ?? new Date()).getTime())
        return false;
    return tiers.every((p) => isPercentageType(p.ChargeType) && Number(p.CancellationCharge) >= 100);
}
/**
 * One room's refund status for DISPLAY (list badge, filters, tags): TBO's
 * status (tboRoomRefundable), except that a free window already over reads
 * non-refundable. Holds, /book and stored refund status keep TBO's own flag.
 */
export function roomRefundableNow(room, opts) {
    const base = tboRoomRefundable(room);
    if (base === false)
        return false;
    if (room && freeCancellationOver(room.CancelPolicies ?? room.CancellationPolicies, opts))
        return false;
    return base;
}
/** Hotel voucher refund wording (SBT): TBO said the rate is non-refundable. */
export const HOTEL_NON_REFUNDABLE_TEXT = "Non-refundable";
/** Hotel voucher refund wording (SBT): TBO stated neither tiers nor refundability. */
export const HOTEL_POLICY_UNSTATED_TEXT = "Cancellation as per hotel policy";
/** Pre-booking room tag: TBO said the rate is non-refundable. */
export const HOTEL_RATE_NON_REFUNDABLE_TEXT = "Non-refundable rate";
/** Pre-booking room tag: TBO said refundable, without a dated free window ahead. */
export const HOTEL_RATE_REFUNDABLE_TEXT = "Refundable";
/**
 * The pre-booking room tag (room cards, Review). Three states, from TBO only:
 *   false → "Non-refundable rate";
 *   true  → "Free cancellation until <date>" when a free tier ends at a dated
 *           next tier still ahead of `now` (same date wording as the chips),
 *           else "Refundable";
 *   null / not stated → "Cancellation as per hotel policy" — never either promise.
 */
export function hotelRefundTag(refundable, policies, opts) {
    const now = opts?.now ?? new Date();
    const over = freeCancellationOver(policies, { checkOut: opts?.checkOut, now });
    if (refundable === false || (refundable === true && over)) {
        return { status: "non-refundable", label: HOTEL_RATE_NON_REFUNDABLE_TEXT, tone: "danger" };
    }
    if (refundable !== true)
        return { status: "unknown", label: HOTEL_POLICY_UNSTATED_TEXT, tone: "info" };
    const tiers = getEffectiveCancelPolicies(tboCancelPolicies(policies), opts?.checkOut)
        .map((p) => ({ at: tboDateIST(p.FromDate || ""), shown: parseTBODate(p.FromDate || ""), charge: Number(p.CancellationCharge) }))
        .filter((t) => t.at !== null && t.shown !== null && Number.isFinite(t.charge));
    for (let i = 0; i < tiers.length - 1; i++) {
        if (tiers[i].charge !== 0)
            continue;
        // Compared as an IST instant; shown as TBO's own wall-clock date.
        if (tiers[i + 1].at.getTime() - 1000 > now.getTime()) {
            const until = new Date(tiers[i + 1].shown.getTime() - 1000);
            return { status: "free-until", label: `Free cancellation until ${formatDateTime(until)}`, tone: "success" };
        }
    }
    return { status: "refundable", label: HOTEL_RATE_REFUNDABLE_TEXT, tone: "success" };
}
/**
 * Compact one-liner for tight spaces (room cards, summary boxes).
 * Returns the first (most permissive) chip plus an isRefundable flag
 * based on whether any free tier exists.
 */
export function buildCancellationSummary(policies, opts) {
    const chips = buildCancellationChips(policies, opts);
    if (chips.length === 0) {
        return {
            label: "Cancellation policy unavailable",
            isRefundable: false,
            tone: "info",
        };
    }
    const first = chips[0];
    return {
        label: first.label,
        isRefundable: first.isFree,
        tone: first.tone,
    };
}
