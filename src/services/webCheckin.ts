// apps/backend/src/services/webCheckin.ts
//
// Web check-in: everything the customer and Ops routers share — which
// bookings and legs qualify, when a leg departs, its PNR, who sees which
// passenger's boarding pass, and the two notifications. Design:
// docs/audits/web-checkin-audit.md.
//
// Departure instant of a leg (WebCheckinRequest.departureAt):
//   1. the leg's own date + printed time (ManualBooking.itinerary.legs[]),
//      read as the ORIGIN airport's wall clock (IST for India, the airport /
//      country zone abroad — data/airportTimezones);
//   2. else the extracted ticket (ExtractedDocument.flightRows, the same rows
//      services/ticketFallback reads) for the segment that leaves the leg's
//      origin on (about) the leg's date;
//   3. else null — "to be confirmed", Ops can set it.
// Never a guess: an unreadable time or an unknown zone is null, not IST.
import mongoose from "mongoose";
import WebCheckinRequest, {
  OPEN_WEBCHECKIN_STATUSES,
  WEBCHECKIN_CUTOFF_MINUTES,
  type WebCheckinStatus,
} from "../models/WebCheckinRequest.js";
import User from "../models/User.js";
import Customer from "../models/Customer.js";
import { travelLookup, travelCountryOf } from "../data/destinationLookup.js";
import { departureTimeZone, localToUtcMs } from "../data/airportTimezones.js";
import { parseClockTime } from "../utils/flightTime.js";
import { firstStop, parseTicketDate, loadTicketRows } from "./ticketFallback.js";
import { notifyUser } from "./notificationDispatch.js";
import { enqueueEmail } from "./emailOutbox.js";
import { DISABLE_EMAILS, frontendBaseUrl } from "../routes/approvals.security.js";
import { HOUSE_WORKSPACE_ID } from "../utils/bookingAccess.js";
import { buildWebCheckinOutcomeEmail } from "./webCheckinEmail.js";
import logger from "../utils/logger.js";

type AnyObj = Record<string, any>;
const DAY = 86_400_000;
const str = (v: unknown) => String(v ?? "").trim();
const lowerEmail = (v: unknown) => str(v).toLowerCase();

/* ── Which bookings ───────────────────────────────────────────────── */

/** FLIGHT* only — FLIGHT, FLIGHT_RESCHEDULE. DUMMY_FLIGHT never (a dummy ticket is not flown). */
export function isWebCheckinBookingType(type: unknown): boolean {
  return str(type).toUpperCase().startsWith("FLIGHT");
}

/** The booking is live and booked: Done (CONFIRMED / INVOICED), not deleted, not cancelled in SBT. */
export function isBookedForCheckin(b: AnyObj): boolean {
  const status = str(b?.status).toUpperCase();
  if (status !== "CONFIRMED" && status !== "INVOICED") return false;
  if (b?.isActive === false) return false;
  const sbt = str(b?.sbtLink?.sbtStatus).toUpperCase();
  if (sbt === "CANCELLED" || sbt === "CANCEL_PENDING") return false;
  return true;
}

/** Cancelled in Manual Bookings, or cancelled / being cancelled in SBT. */
export function isBookingCancelled(b: AnyObj): boolean {
  if (str(b?.status).toUpperCase() === "CANCELLED") return true;
  const sbt = str(b?.sbtLink?.sbtStatus).toUpperCase();
  return sbt === "CANCELLED" || sbt === "CANCEL_PENDING";
}

export const BOOKING_FIELDS_FOR_CHECKIN =
  "workspaceId bookingRef type status isActive travelDate bookingDate supplierPNR " +
  "itinerary.origin itinerary.destination itinerary.airline itinerary.flightNo itinerary.legs " +
  "passengers.name passengers.email createdBy bookedBy assignPerson assignmentStatus sbtLink.sbtStatus";

/* ── Legs ─────────────────────────────────────────────────────────── */

export type CheckinLeg = {
  legIndex: number;
  origin: string;
  destination: string;
  airline: string;
  flightNo: string;
  departDate: Date | null;
  departTime: string;
  departTimeUnknown: boolean;
};

/** legs[] as stored, or ONE leg from the flat itinerary + travelDate on a booking without legs[]. */
export function bookingLegs(b: AnyObj): CheckinLeg[] {
  const it = b?.itinerary || {};
  const legs: AnyObj[] = Array.isArray(it.legs) ? it.legs : [];
  if (legs.length) {
    return legs.map((l, i) => ({
      legIndex: i,
      origin: str(l.origin),
      destination: str(l.destination),
      airline: str(l.airline),
      flightNo: str(l.flightNo),
      departDate: l.departDate ? new Date(l.departDate) : null,
      departTime: str(l.departTime),
      departTimeUnknown: l.departTimeUnknown === true,
    }));
  }
  return [
    {
      legIndex: 0,
      origin: str(it.origin),
      destination: str(it.destination),
      airline: str(it.airline),
      flightNo: str(it.flightNo),
      departDate: b?.travelDate ? new Date(b.travelDate) : null,
      departTime: "",
      departTimeUnknown: false,
    },
  ];
}

/**
 * Date.UTC of the IST calendar day of a stored date. A leg date saved as
 * "YYYY-MM-DD" is UTC midnight (IST 05:30, same day); one saved as IST
 * midnight is 18:30Z the day before (IST 00:00, the intended day). Both
 * land on the intended calendar day.
 */
export function istDayUtcMs(d: Date): number {
  const shifted = new Date(d.getTime() + 330 * 60_000);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
}

/** Zone of a departure point (IATA code or city), or null when unknown. */
export function departureZone(point: unknown): string | null {
  const code = firstStop(point);
  const country = travelCountryOf(code);
  if (country === "IN") return "Asia/Kolkata";
  return country ? departureTimeZone(code, country) : null;
}

/** 1. From the leg itself: its date + printed time at the origin's zone. */
export function departureFromLeg(leg: CheckinLeg): Date | null {
  if (!leg.departDate || leg.departTimeUnknown) return null;
  const minutes = parseClockTime(leg.departTime);
  if (minutes == null) return null;
  const tz = departureZone(leg.origin);
  if (!tz) return null;
  return new Date(localToUtcMs(istDayUtcMs(leg.departDate), minutes, tz));
}

const normCode = (s: unknown) => str(s).toUpperCase().replace(/[^A-Z0-9]/g, "");
function sameStop(a: unknown, b: unknown): boolean {
  const na = normCode(a);
  const nb = normCode(firstStop(b));
  if (!na || !nb) return false;
  if (na === nb) return true;
  const ca = travelLookup(a)?.city;
  return !!ca && ca === travelLookup(firstStop(b))?.city;
}

export type TicketRowLite = {
  segmentIndex?: number | null;
  depAirport?: string | null;
  depCity?: string | null;
  depDate?: string | null;
  depTime?: string | null;
  flightNo?: string | null;
  pnr?: string | null;
};

/**
 * 2. The ticket segment for this leg: leaves the leg's origin, dated within a
 * day of the leg's date (within 7 days of travelDate for a booking without
 * legs[] — same window as ticketFallback). Same flight number preferred, then
 * the closest date. Null when nothing fits.
 */
export function ticketSegmentForLeg(b: AnyObj, leg: CheckinLeg, rows: TicketRowLite[]): { row: TicketRowLite; day: Date } | null {
  if (!rows?.length || !leg.origin) return null;
  const anchor = leg.departDate ?? (b?.travelDate ? new Date(b.travelDate) : null);
  if (!anchor) return null;
  const anchorDay = istDayUtcMs(anchor);
  const window = Array.isArray(b?.itinerary?.legs) && b.itinerary.legs.length ? 1 * DAY : 7 * DAY;
  const yearHint = new Date(anchorDay).getUTCFullYear();
  const wantFlight = normCode(leg.flightNo);

  const candidates = rows
    .filter((r) => sameStop(r.depAirport, leg.origin) || sameStop(r.depCity, leg.origin))
    .map((r) => ({ row: r, day: parseTicketDate(r.depDate, yearHint) }))
    .filter((x): x is { row: TicketRowLite; day: Date } => !!x.day && Math.abs(x.day.getTime() - anchorDay) <= window);
  if (!candidates.length) return null;
  candidates.sort((a, b2) => {
    const fa = wantFlight && normCode(a.row.flightNo) === wantFlight ? 0 : 1;
    const fb = wantFlight && normCode(b2.row.flightNo) === wantFlight ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return Math.abs(a.day.getTime() - anchorDay) - Math.abs(b2.day.getTime() - anchorDay);
  });
  return candidates[0];
}

/** Departure instant of a ticket segment: printed time at the departure airport's zone. */
export function departureFromTicket(seg: { row: TicketRowLite; day: Date } | null): Date | null {
  if (!seg) return null;
  const minutes = parseClockTime(seg.row.depTime);
  if (minutes == null) return null;
  const tz = departureZone(seg.row.depAirport) ?? departureZone(seg.row.depCity);
  if (!tz) return null;
  return new Date(localToUtcMs(seg.day.getTime(), minutes, tz));
}

export type LegContext = {
  leg: CheckinLeg;
  departureAt: Date | null;
  pnr: string | null;
};

/** Departure + PNR of one leg. supplierPNR first; the ticket segment's PNR when the booking has none. */
export function resolveLegContext(b: AnyObj, leg: CheckinLeg, rows: TicketRowLite[]): LegContext {
  const seg = ticketSegmentForLeg(b, leg, rows);
  const departureAt = departureFromLeg(leg) ?? departureFromTicket(seg);
  let pnr: string | null = str(b?.supplierPNR) || null;
  if (!pnr && seg) {
    const sameSegment = rows.filter((r) => r.segmentIndex === seg.row.segmentIndex && str(r.pnr));
    pnr = str(seg.row.pnr) || str(sameSegment[0]?.pnr) || null;
  }
  return { leg, departureAt, pnr };
}

export async function ticketRowsFor(bookingId: unknown): Promise<TicketRowLite[]> {
  return (await loadTicketRows(bookingId)) as TicketRowLite[];
}

/* ── Eligibility of a leg ─────────────────────────────────────────── */

export type LegBlock = "DEPARTED" | "TOO_LATE";

/**
 * Departure known: departed, or closer than WEBCHECKIN_CUTOFF_MINUTES → blocked.
 * Unknown: only a leg whose date (IST day) is already past is blocked —
 * "today, time unknown" is allowed and Ops confirms the time.
 */
export function legBlock(leg: CheckinLeg, departureAt: Date | null, now = new Date()): LegBlock | null {
  if (departureAt) {
    const ms = departureAt.getTime() - now.getTime();
    if (ms <= 0) return "DEPARTED";
    if (ms < WEBCHECKIN_CUTOFF_MINUTES * 60_000) return "TOO_LATE";
    return null;
  }
  if (leg.departDate && istDayUtcMs(leg.departDate) < istDayUtcMs(now)) return "DEPARTED";
  return null;
}

export const LEG_BLOCK_MESSAGE: Record<LegBlock, string> = {
  DEPARTED: "This flight has already departed.",
  TOO_LATE: "Check-in closes 2h before departure.",
};

/* ── Who sees what (customer side) ────────────────────────────────── */

export type CustomerViewer = { isOrgScope: boolean; email: string; userId: string };

/** ORG sees every passenger's item; OWN only the items whose passenger email is theirs (audit F-1). */
export function itemVisibleTo(item: AnyObj, v: CustomerViewer): boolean {
  if (v.isOrgScope) return true;
  return !!v.email && lowerEmail(item?.passengerEmail) === v.email;
}

/** OWN sees a request they raised or one carrying their own passenger item. */
export function requestVisibleTo(r: AnyObj, v: CustomerViewer): boolean {
  if (v.isOrgScope) return true;
  if (v.userId && String(r?.requestedBy) === v.userId) return true;
  return (r?.items || []).some((i: AnyObj) => itemVisibleTo(i, v));
}

export function canCancel(r: AnyObj, v: CustomerViewer): boolean {
  if (r?.status !== "REQUESTED") return false;
  return v.isOrgScope || (!!v.userId && String(r?.requestedBy) === v.userId);
}

/** The customer-safe shape. No PNR, ops note, assignee or S3 key. */
export function serializeForCustomer(r: AnyObj, v: CustomerViewer) {
  return {
    _id: String(r._id),
    legIndex: r.legIndex,
    status: r.status as WebCheckinStatus,
    seatPreference: r.seatPreference,
    customerNote: r.customerNote || "",
    requestedAt: r.requestedAt,
    requestedByName: r.requestedByName || "",
    requestedByMe: !!v.userId && String(r.requestedBy) === v.userId,
    completedAt: r.completedAt || null,
    failedAt: r.failedAt || null,
    failureReason: r.status === "FAILED" ? r.failureReason || "" : "",
    departureAt: r.departureAt || null,
    canCancel: canCancel(r, v),
    items: (r.items || [])
      .filter((i: AnyObj) => itemVisibleTo(i, v))
      .map((i: AnyObj) => ({
        _id: String(i._id),
        passengerName: i.passengerName,
        status: i.status,
        seat: i.seat || "",
        failureReason: i.status === "FAILED" ? i.failureReason || "" : "",
        // Downloadable only once the request is COMPLETED.
        hasBoardingPass: r.status === "COMPLETED" && !!i.file?.s3Key,
      })),
  };
}

/* ── Notifications ────────────────────────────────────────────────── */

/**
 * In-app bell for the booking's assigned staff, else its creator (createdBy,
 * then bookedBy). The bell lists by the RECIPIENT's own workspace, so it is
 * read off their User record — the requester is a customer in another one.
 * Never throws.
 */
export async function notifyWebCheckinRequested(request: AnyObj, booking: AnyObj): Promise<string | null> {
  try {
    const candidates = [booking?.assignPerson, booking?.createdBy, booking?.bookedBy].map((x) => str(x?._id ?? x));
    const recipient = candidates.find((id) => mongoose.isValidObjectId(id));
    if (!recipient) return null;
    const user: AnyObj | null = await User.findById(recipient).select("workspaceId").lean();
    const ws = str(user?.workspaceId) || HOUSE_WORKSPACE_ID;
    const leg = request.leg || {};
    const sector = [leg.origin, leg.destination].filter(Boolean).join(" → ");
    await notifyUser(
      recipient,
      ws,
      "WEBCHECKIN_REQUESTED",
      `Web check-in requested · ${request.bookingRef}`,
      `${sector || "Flight"}${leg.flightNo ? ` · ${leg.flightNo}` : ""} · ${(request.items || []).length} passenger(s)`,
      `/admin/manual-bookings/web-checkin?id=${request._id}`,
    );
    return recipient;
  } catch (e: any) {
    logger.error("[WEBCHECKIN] notify failed", { id: String(request?._id), error: e?.message });
    return null;
  }
}

/** The portal page a customer lands on from the email. */
export const travelDocumentsUrl = () => `${frontendBaseUrl()}/profile/customer?tab=travel-documents`;

/**
 * ONE email per request on COMPLETED or FAILED — never per file. To the
 * requester and every passenger on the request with an email. Portal link
 * only: no attachment, no PNR, no barcode. Never throws.
 */
export async function sendWebCheckinOutcomeEmail(request: AnyObj): Promise<{ queued: boolean; to: string[]; skipped?: string }> {
  const status = request?.status;
  if (status !== "COMPLETED" && status !== "FAILED") return { queued: false, to: [], skipped: "not-final" };
  const to = [...new Set([request.requestedByEmail, ...(request.items || []).map((i: AnyObj) => i.passengerEmail)].map(lowerEmail).filter((e) => /^[^\s@]+@[^\s@]+$/.test(e)))];
  if (!to.length) return { queued: false, to, skipped: "no-recipients" };
  if (DISABLE_EMAILS) return { queued: false, to, skipped: "disabled" };
  try {
    const customer: AnyObj | null = await Customer.findById(request.workspaceId).select("legalName name companyName").lean();
    const { subject, html, text } = buildWebCheckinOutcomeEmail(request, travelDocumentsUrl());
    const res = await enqueueEmail({
      event: status === "COMPLETED" ? "webcheckin_completed" : "webcheckin_failed",
      kind: "NOTIFICATIONS",
      to,
      subject,
      html,
      text,
      caseCode: request.bookingRef,
      customerName: str(customer?.legalName || customer?.name || customer?.companyName),
    });
    // FAILED = the first try failed AND no retries are left; PENDING = retried by the outbox worker.
    return { queued: res.status !== "FAILED", to, ...(res.status === "FAILED" ? { skipped: "send-failed" } : {}) };
  } catch (e: any) {
    logger.error("[WEBCHECKIN] outcome email failed", { id: String(request?._id), error: e?.message });
    return { queued: false, to, skipped: "error" };
  }
}

/* ── Create or merge ──────────────────────────────────────────────── */

export type NewItem = { passengerIndex: number; passengerName: string; passengerEmail?: string };

/**
 * One request per leg. An OPEN request for the leg already exists → the
 * missing passengers are ADDED to it (never a second request, never an
 * error). Each push is conditional on the passenger not being there yet and
 * the request still open, and bumps __v so an Ops save racing it (complete /
 * fail on a stale copy) fails instead of closing over a passenger it never saw.
 */
export async function createOrMergeRequest(
  base: AnyObj,
  items: NewItem[],
): Promise<{ request: AnyObj; created: boolean; added: number }> {
  const filterOpen = { manualBookingId: base.manualBookingId, legIndex: base.legIndex, status: { $in: [...OPEN_WEBCHECKIN_STATUSES] } };
  for (let attempt = 0; attempt < 2; attempt++) {
    const open: AnyObj | null = await WebCheckinRequest.findOne(filterOpen).lean();
    if (open) {
      let added = 0;
      for (const it of items) {
        const r = await WebCheckinRequest.updateOne(
          { _id: open._id, status: { $in: [...OPEN_WEBCHECKIN_STATUSES] }, "items.passengerIndex": { $ne: it.passengerIndex } },
          { $push: { items: { ...it, status: "PENDING" } }, $inc: { __v: 1 } },
        );
        added += r.modifiedCount;
      }
      const request = await WebCheckinRequest.findById(open._id).lean();
      return { request: request as AnyObj, created: false, added };
    }
    try {
      const doc = await WebCheckinRequest.create({ ...base, items: items.map((i) => ({ ...i, status: "PENDING" })) });
      return { request: doc.toObject(), created: true, added: items.length };
    } catch (e: any) {
      // Lost the race to another open request for this leg → merge into it.
      if (e?.code !== 11000) throw e;
    }
  }
  throw new Error("Could not create or merge the web check-in request");
}

/* ── Has the booking moved under an open request? ─────────────────── */

export type BookingChange = { changed: boolean; reasons: string[] };

const sameText = (a: unknown, b: unknown) => str(a).toUpperCase() === str(b).toUpperCase();
const sameFlight = (a: unknown, b: unknown) => normCode(a) === normCode(b);
const dayKey = (d: unknown) => (d ? istDayUtcMs(new Date(d as any)) : null);
const fmtDay = (d: unknown) =>
  d ? new Date(dayKey(d) as number).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }) : "no date";

/** Is this request item's passenger still on the booking? By email when the item has one, else by name. */
function passengerStillOn(item: AnyObj, passengers: AnyObj[]): boolean {
  const email = lowerEmail(item.passengerEmail);
  if (email) return passengers.some((p) => lowerEmail(p?.email) === email);
  const name = str(item.passengerName).toLowerCase();
  return !!name && passengers.some((p) => str(p?.name).toLowerCase() === name);
}

/**
 * Compare a request's snapshot (leg + passengers, taken when it was raised)
 * with the booking as it is NOW. Read-only: computed per response, never
 * written back. `booking` null = the booking no longer exists.
 * Reasons are written for Ops, in plain words.
 */
export function bookingChangeReport(r: AnyObj, booking: AnyObj | null): BookingChange {
  const reasons: string[] = [];
  if (!booking) return { changed: true, reasons: ["The booking has been deleted."] };
  if (booking.isActive === false) reasons.push("The booking has been deleted.");
  const status = str(booking.status).toUpperCase();
  const sbt = str(booking?.sbtLink?.sbtStatus).toUpperCase();
  if (status === "CANCELLED" || sbt === "CANCELLED" || sbt === "CANCEL_PENDING") {
    reasons.push(sbt === "CANCEL_PENDING" && status !== "CANCELLED" ? "The booking is being cancelled." : "The booking has been cancelled.");
  } else if (status && status !== "CONFIRMED" && status !== "INVOICED") {
    reasons.push(`The booking is no longer confirmed (now ${status.toLowerCase()}).`);
  }

  const snap: AnyObj = r.leg || {};
  const now = bookingLegs(booking).find((l) => l.legIndex === r.legIndex);
  const hasLegsArray = Array.isArray(booking?.itinerary?.legs) && booking.itinerary.legs.length > 0;
  if (!now || (r.legIndex > 0 && !hasLegsArray)) {
    reasons.push(`This flight (leg ${r.legIndex + 1}) is no longer on the booking.`);
  } else {
    const sector = (o: unknown, d: unknown) => `${str(o) || "?"} → ${str(d) || "?"}`;
    if (!sameText(snap.origin, now.origin) || !sameText(snap.destination, now.destination)) {
      reasons.push(`Sector changed from ${sector(snap.origin, snap.destination)} to ${sector(now.origin, now.destination)}.`);
    }
    if (!sameFlight(snap.flightNo, now.flightNo)) {
      reasons.push(`Flight number changed from ${str(snap.flightNo) || "none"} to ${now.flightNo || "none"}.`);
    }
    if (dayKey(snap.departDate) !== dayKey(now.departDate)) {
      reasons.push(`Departure date changed from ${fmtDay(snap.departDate)} to ${fmtDay(now.departDate)}.`);
    }
    if (str(snap.departTime) !== str(now.departTime)) {
      reasons.push(`Departure time changed from ${str(snap.departTime) || "not set"} to ${now.departTime || "not set"}.`);
    }
  }

  const passengers: AnyObj[] = Array.isArray(booking.passengers) ? booking.passengers : [];
  for (const it of r.items || []) {
    if (!passengerStillOn(it, passengers)) reasons.push(`${str(it.passengerName) || "A passenger"} is no longer on the booking.`);
  }
  return { changed: reasons.length > 0, reasons };
}
