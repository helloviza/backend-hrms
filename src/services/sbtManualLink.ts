// apps/backend/src/services/sbtManualLink.ts
//
// SBT → Manual Booking link — Phase P1 of docs/specs/sbt-to-manual-booking-spec.md.
//
// Every confirmed SBT flight / hotel gets ONE linked ManualBooking: CONFIRMED,
// booked by the client (bookedBy = the SBT booking user, clientSelfBooked),
// priced from the API (actual) and the charge (quoted), both LOCKED.
//
// Entry points
//   onSbtBookingWrite   — the SBT models' save + mirror-resync hooks, through
//                         services/sbtManualLinkTrigger.ts (never awaited there).
//   ensureLinkedManualBooking — one booking, idempotent. Also what POST
//                         /admin/manual-bookings/import-from-sbt calls (via IMPORT).
//   sweepManualLinks    — jobs/sbt-manual-link-sweep.ts, every 10 minutes.
//
// Rules
//   - Switch: SBTConfig "global".manualLinkEnabled (default OFF). Automatic
//     linking (hooks + sweep) only for SBT bookings made since the switch was
//     first turned on (manualLinkEnabledAt) — older ones are the P2 backfill.
//     The staff import ignores the switch.
//   - Fails CLOSED while the unique index on ManualBooking.sbtLink.bookingId is
//     not verified (bootstrap/ensureSbtManualLinkIndexes.ts): without it two
//     racing creates could both win.
//   - Idempotent: that index, plus "already linked" checks first. An E11000 on
//     it = another writer won → its row is returned.
//   - A row from the old import (source SBT, sourceBookingId, no sbtLink) counts
//     as linked: never a second booking for it (P2 adopts it).
//   - Test bookings never link. Demo bookings link with isDemo (never invoiced).
//   - Only CONFIRMED links. A hotel HOLD links when it is vouchered (CONFIRMED).
//   - Never throws into the booking path: failures are recorded on the SBT doc
//     (manualLinkError / Attempts / AttemptAt) and retried by the sweep; ops
//     are alerted once, after the 3rd failure.
//   - The TravelBooking mirror is NOT switched in P1: linked rows have source
//     SBT_AUTO / SBT, which buildManualBookingMirror skips, so the SBT row stays
//     the one dashboard row.
//   - The client is the SBT workspace's OWN Customer (clientFor): the HOUSE
//     workspace → the Plumtrips house customer (booked by Plumtrips staff,
//     sbtLink.bookerKind HOUSE_STAFF); any other workspace → its
//     CustomerWorkspace.customerId, only when that Customer belongs to it.
//     Anything else is refused (NO_CUSTOMER / CUSTOMER_MISMATCH) and flagged
//     for ops — never guessed. (The house CustomerWorkspace's own customerId
//     does not name the house customer, so it is never read for HOUSE.)
//   - Cancellation: when the linked SBT booking turns CANCELLED, the Manual
//     Booking turns CANCELLED too (unless it is invoiced: then only the note
//     and the ops alert — a credit note is Finance's call). CANCEL_PENDING is
//     noted only. sbtLink.sbtStatus + refund / charge are kept up to date, and
//     the sweep re-checks recent cancellations in case a hook was lost. Price
//     is never changed.
//
// SBT docs are written with the NATIVE collection (no hooks), so recording a
// link or a failure never re-enters this service or the mirror sync.
import mongoose from "mongoose";
import ManualBooking, { type SbtLinkModel } from "../models/ManualBooking.js";
import { saveWithBookingRefRetry } from "../utils/sbtLinkLock.js";
import SBTBooking from "../models/SBTBooking.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import SBTConfig from "../models/SBTConfig.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import Customer from "../models/Customer.js";
import User from "../models/User.js";
import { sbtCabin } from "./ticketFallback.js";
import { sendMail } from "../utils/mailer.js";
import { DESK_EMAIL } from "./actorNames.js";
import { istDateString } from "../utils/dateIST.js";
import { sbtLogger } from "../utils/logger.js";
import { sbtLinkIndexAvailable } from "../bootstrap/ensureSbtManualLinkIndexes.js";
import { HOUSE_CUSTOMER_ID, HOUSE_WORKSPACE_ID } from "../utils/bookingAccess.js";
import { activeBookedForCustomer } from "./sbtBookedFor.js";

type AnyObj = Record<string, any>;

export const ALERT_AFTER_FAILURES = 3;
export const CANCEL_STATUSES = ["CANCELLED", "CANCEL_PENDING"] as const;

const modelOf = (m: SbtLinkModel): any => (m === "SBTBooking" ? SBTBooking : SBTHotelBooking);
const r2 = (n: number) => Math.round(n * 100) / 100;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

/* ── Switch ────────────────────────────────────────────────────────── */

export interface ManualLinkSettings { enabled: boolean; enabledAt: Date | null }
let settingsCache: { at: number; value: ManualLinkSettings } | null = null;
const SETTINGS_TTL_MS = 30_000;

export async function manualLinkSettings(): Promise<ManualLinkSettings> {
  if (settingsCache && Date.now() - settingsCache.at < SETTINGS_TTL_MS) return settingsCache.value;
  const doc: any = await SBTConfig.findOne({ key: "global" }).select("manualLinkEnabled manualLinkEnabledAt").lean();
  const value = { enabled: doc?.manualLinkEnabled === true, enabledAt: doc?.manualLinkEnabledAt ? new Date(doc.manualLinkEnabledAt) : null };
  settingsCache = { at: Date.now(), value };
  return value;
}

export function resetManualLinkSettingsCache(): void {
  settingsCache = null;
}

/* ── Mapping (pure) ────────────────────────────────────────────────── */

/** "YYYY-MM-DD…" → that calendar day at UTC midnight (the booking form's convention). */
export function dateOnly(raw: unknown): Date | undefined {
  const m = String(raw ?? "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return undefined;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** "…THH:MM…" → "HH:MM" as printed (SBT times are local wall clock). */
export function clockOf(raw: unknown): string | undefined {
  const m = String(raw ?? "").match(/T(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : undefined;
}

function fmtDuration(min: unknown): string | undefined {
  const n = Number(min);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const h = Math.floor(n / 60);
  const m = Math.round(n % 60);
  return h ? `${h}h${m ? ` ${m}m` : ""}` : `${m}m`;
}

function itineraryOf(resp: AnyObj | null | undefined): AnyObj | null {
  if (!resp || typeof resp !== "object") return null;
  return resp?.Response?.Response?.FlightItinerary ?? resp?.Response?.FlightItinerary ?? resp?.FlightItinerary ?? null;
}

function segmentsOf(resp: AnyObj | null | undefined): AnyObj[] {
  const segs = itineraryOf(resp)?.Segments;
  if (!Array.isArray(segs)) return [];
  return (segs as any[]).flat().filter((s) => s && typeof s === "object");
}

/** Every printed segment of the kept supplier response, outbound then return. */
export function flightSegments(sbt: AnyObj): Array<AnyObj & { _inbound: boolean }> {
  const out = segmentsOf(sbt.raw).map((s) => ({ ...s, _inbound: Number(s.TripIndicator) === 2 }));
  const ret = segmentsOf(sbt.raw?.returnTicketResult).map((s) => ({ ...s, _inbound: true }));
  return [...out, ...ret];
}

function flightNoOf(seg: AnyObj): string {
  const code = String(seg?.Airline?.AirlineCode || "").trim();
  const no = String(seg?.Airline?.FlightNumber || "").trim();
  if (!no) return "";
  return /^\d+$/.test(no) && code ? `${code}${no}` : no;
}

export function legsFromSbtFlight(sbt: AnyObj): AnyObj[] {
  const segs = flightSegments(sbt);
  if (!segs.length) {
    return [{
      origin: sbt.origin?.city || sbt.origin?.code || "",
      destination: sbt.destination?.city || sbt.destination?.code || "",
      flightNo: sbt.flightNumber || "",
      airline: sbt.airlineName || "",
      departDate: dateOnly(sbt.departureTime),
      departTime: clockOf(sbt.departureTime),
      arriveDate: dateOnly(sbt.arrivalTime),
      arriveTime: clockOf(sbt.arrivalTime),
      cabinClass: sbtCabin(sbt.cabin) ?? undefined,
    }];
  }
  return segs.map((s, i) => {
    const next = segs[i + 1];
    // A layover is printed after this leg when the next one continues the
    // same direction (TBO's GroundTime sits on the segment that follows).
    const layover = next && next._inbound === s._inbound ? fmtDuration(next.GroundTime) : undefined;
    return {
      origin: s.Origin?.Airport?.CityName || s.Origin?.Airport?.AirportCode || "",
      destination: s.Destination?.Airport?.CityName || s.Destination?.Airport?.AirportCode || "",
      flightNo: flightNoOf(s),
      airline: s.Airline?.AirlineName || sbt.airlineName || "",
      departDate: dateOnly(s.Origin?.DepTime),
      departTime: clockOf(s.Origin?.DepTime),
      arriveDate: dateOnly(s.Destination?.ArrTime),
      arriveTime: clockOf(s.Destination?.ArrTime),
      cabinClass: sbtCabin(s.CabinClass ?? sbt.cabin) ?? undefined,
      ...(layover ? { layover } : {}),
    };
  });
}

function paxTypeOf(v: unknown): "ADULT" | "CHILD" | "INFANT" {
  const s = String(v ?? "").toUpperCase();
  if (s === "CHILD" || s === "2") return "CHILD";
  if (s === "INFANT" || s === "3") return "INFANT";
  return "ADULT";
}

/** The most of the published fare TBO's commission can be; above it the figures are not trusted. */
export const MAX_COMMISSION_SHARE = 0.1;

export type SbtPricingBasis = "MARGIN_RECORD" | "TBO_NET" | "NET_FALLBACK" | "SUPPLIER_NET";

const fareOf = (r: AnyObj | null | undefined): AnyObj | null =>
  r?.Response?.Response?.FlightItinerary?.Fare ?? r?.Response?.FlightItinerary?.Fare ?? r?.FlightItinerary?.Fare ?? null;

/**
 * TBO's fares for a flight, from its own Ticket reply kept on the booking (a
 * split return carries the inbound's reply inside): Σ PublishedFare and
 * Σ commission (PublishedFare − OfferedFare). null when any fare lacks either.
 */
export function tboFlightFares(sbt: AnyObj): { published: number; commission: number } | null {
  const fares = [fareOf(sbt?.raw), fareOf(sbt?.raw?.returnTicketResult)].filter(Boolean) as AnyObj[];
  if (!fares.length) return null;
  let published = 0;
  let commission = 0;
  for (const fare of fares) {
    const p = Number(fare.PublishedFare);
    const o = Number(fare.OfferedFare);
    if (!(p > 0) || !(o > 0) || o > p) return null;
    published += p;
    commission += p - o;
  }
  return { published: r2(published), commission: r2(commission) };
}

/**
 * Invoice pricing: actual = what we owe TBO, quoted = the charge.
 *
 * The margin is applied to TBO's PUBLISHED fare (routes/sbt.flights.ts
 * FareQuote), while we pay TBO the OFFERED fare (published − TBO's
 * commission). With a margin record, a flight whose kept Ticket reply covers
 * the whole charge (Σ published + margin + add-ons = charge, to the rupee)
 * costs charge − margin − commission (TBO_NET: Diff = margin + commission).
 * A reply covering part of it (one leg of a return, an add-on not recorded in
 * extras) is not used: charge − margin, as before (MARGIN_RECORD; add-ons at
 * cost) — a margin is never invented. Without a record: net + add-ons
 * (NET_FALLBACK).
 */
export function sbtLinkPricing(sbt: AnyObj): { actualPrice: number; quotedPrice: number; basis: SbtPricingBasis } {
  const quoted = r2(Number(sbt.totalFare) || 0);
  // Bonton booking: the cost is Bonton's own fare — its purchase price kept on
  // the booking (raw FlightItinerary.Fare.OfferedFare) + the add-ons charged.
  if (sbt.provider === "BONTON") {
    const net = Number(fareOf(sbt?.raw)?.OfferedFare);
    if (net > 0) return { actualPrice: r2(net + (Number(sbt.extras) || 0)), quotedPrice: quoted, basis: "SUPPLIER_NET" };
  }
  const recorded = typeof sbt.marginSource === "string" && sbt.marginSource !== "";
  if (recorded) {
    const margin = Number(sbt.marginAmount) || 0;
    const cost = quoted - margin;
    const tbo = tboFlightFares(sbt);
    const whole = !!tbo && Math.abs(tbo.published + margin + (Number(sbt.extras) || 0) - quoted) <= 1;
    if (tbo && whole && tbo.commission > 0 && tbo.commission <= cost * MAX_COMMISSION_SHARE) {
      return { actualPrice: r2(cost - tbo.commission), quotedPrice: quoted, basis: "TBO_NET" };
    }
    return { actualPrice: r2(cost), quotedPrice: quoted, basis: "MARGIN_RECORD" };
  }
  const net = (Number(sbt.netAmount) || 0) + (Number(sbt.extras) || 0);
  return { actualPrice: r2(net > 0 ? net : quoted), quotedPrice: quoted, basis: "NET_FALLBACK" };
}

export type BookerKind = "CLIENT" | "HOUSE_STAFF";

export interface LinkContext {
  customerId: string;
  /** Who booked it in SBT: the client's own people, or Plumtrips staff (HOUSE workspace). */
  bookerKind?: BookerKind;
  user: { _id: unknown; email?: string; phone?: string; name?: string } | null;
  via: "AUTO" | "IMPORT";
  actor?: { _id?: unknown; email?: string } | null;
  paymentId?: string;
  /** Snapshots from checkout (P4): the SBT booking's own, else its payment row's. */
  walletMode?: "PREPAID" | "POSTPAID" | null;
  billTo?: AnyObj | null;
  now?: Date;
}

/** The ManualBooking to create for this SBT booking (no write). */
export function mapSbtToManualBooking(model: SbtLinkModel, sbt: AnyObj, ctx: LinkContext): AnyObj {
  const { actualPrice, quotedPrice, basis } = sbtLinkPricing(sbt);
  const now = ctx.now ?? new Date();
  const isFlight = model === "SBTBooking";
  const userEmail = ctx.user?.email || "";
  const userPhone = ctx.user?.phone || "";
  const linkedOn = istDateString(now);
  const bookerKind: BookerKind = ctx.bookerKind ?? "CLIENT";
  const bookedIn = bookerKind === "HOUSE_STAFF" ? "Booked online in SBT by Plumtrips staff" : "Booked online in SBT";
  const notes = ctx.via === "IMPORT"
    ? `${bookedIn} · linked from the SBT queue by ${ctx.actor?.email || "staff"} on ${linkedOn}`
    : `${bookedIn} · linked automatically on ${linkedOn}`;
  const lockedType = isFlight ? "FLIGHT" : "HOTEL";

  const common = {
    workspaceId: oid(ctx.customerId),
    type: lockedType,
    source: ctx.via === "IMPORT" ? "SBT" : "SBT_AUTO",
    sourceBookingId: sbt._id,
    status: "CONFIRMED",
    bookingDate: sbt.bookedAt ? new Date(sbt.bookedAt) : sbt.createdAt ? new Date(sbt.createdAt) : now,
    bookedBy: sbt.userId,
    createdBy: String(sbt.userId),
    createdByEmail: userEmail || undefined,
    clientSelfBooked: true,
    pricing: { actualPrice, quotedPrice, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR" },
    notes,
    isDemo: sbt.isDemo === true,
    createdByDemoUser: sbt.createdByDemoUser === true,
    ...(ctx.billTo ? { billTo: ctx.billTo } : {}),
    // The GST the supplier was given (who the airline / hotel invoices).
    ...(sbt.supplierGst?.gstin ? { supplierGst: sbt.supplierGst } : {}),
    pricingLocked: {
      at: now, by: "SYSTEM", reason: "SBT_API_PRICE",
      actualPrice, quotedPrice, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR", type: lockedType,
    },
  };
  const link = {
    model,
    bookingId: sbt._id,
    paymentId: ctx.paymentId,
    multiCityGroupId: sbt.multiCityGroupId || undefined,
    legIndex: typeof sbt.legIndex === "number" ? sbt.legIndex : undefined,
    returnPnr: sbt.returnPnr || undefined,
    paymentMode: sbt.paymentMode === "official" ? "official" : "personal",
    walletMode: ctx.walletMode ?? null,
    sbtStatus: String(sbt.status || ""),
    syncedAt: now,
    createdVia: ctx.via,
    pricingBasis: basis,
    bookerKind,
  };

  if (isFlight) {
    const legs = legsFromSbtFlight(sbt);
    const segs = flightSegments(sbt);
    const roundTrip = !!sbt.returnPnr || segs.some((s) => s._inbound);
    const firstInbound = segs.find((s) => s._inbound);
    const pax = Array.isArray(sbt.passengers) ? sbt.passengers : [];
    return {
      ...common,
      sourceBookingRef: sbt.pnr || sbt.bookingId || String(sbt._id),
      travelDate: legs[0]?.departDate ?? dateOnly(sbt.departureTime),
      returnDate: roundTrip ? dateOnly(firstInbound?.Origin?.DepTime) : undefined,
      sector: `${sbt.origin?.city || ""}-${sbt.destination?.city || ""}`,
      itinerary: {
        description: `${sbt.origin?.city || ""} → ${sbt.destination?.city || ""}`,
        tripType: roundTrip ? "ROUND_TRIP" : "ONE_WAY",
        legs,
      },
      passengers: pax.map((p: AnyObj, i: number) => {
        const lead = p.isLead === true || (i === 0 && !pax.some((q: AnyObj) => q.isLead === true));
        return {
          name: `${p.firstName || ""} ${p.lastName || ""}`.trim() || "Passenger",
          email: p.email || (lead ? sbt.contactEmail || userEmail : "") || undefined,
          phone: p.contactNo || p.phone || (lead ? sbt.contactPhone || userPhone : "") || undefined,
          type: paxTypeOf(p.paxType),
        };
      }),
      supplierName: sbt.provider === "BONTON" ? "Bonton" : sbt.airlineName || "TBO",
      supplierPNR: sbt.pnr || sbt.bookingId,
      sbtLink: link,
    };
  }

  const checkIn = dateOnly(sbt.checkIn);
  const checkOut = dateOnly(sbt.checkOut);
  const nights = checkIn && checkOut ? Math.max(1, Math.round((checkOut.getTime() - checkIn.getTime()) / 86400000)) : undefined;
  const guests = Array.isArray(sbt.guests) ? sbt.guests : [];
  return {
    ...common,
    sourceBookingRef: sbt.confirmationNo || sbt.bookingRefNo || sbt.bookingId || String(sbt._id),
    travelDate: checkIn,
    returnDate: checkOut,
    sector: sbt.cityName || "",
    itinerary: {
      hotelName: sbt.hotelName || "",
      roomType: sbt.roomName || "",
      destination: sbt.cityName || "",
      nights,
      roomCount: Math.max(1, Number(sbt.rooms) || 1),
      description: sbt.hotelName || "",
    },
    passengers: guests.map((g: AnyObj, i: number) => {
      const lead = g.LeadPassenger === true || (i === 0 && !guests.some((q: AnyObj) => q.LeadPassenger === true));
      return {
        name: `${g.FirstName || ""} ${g.LastName || ""}`.trim() || "Guest",
        email: lead ? userEmail || undefined : undefined,
        phone: lead ? userPhone || undefined : undefined,
        type: Number(g.PaxType) === 2 ? "CHILD" : "ADULT",
      };
    }),
    supplierName: "TBO",
    supplierPNR: sbt.confirmationNo || sbt.bookingRefNo || sbt.bookingId,
    sbtLink: link,
  };
}

/* ── Lookups ───────────────────────────────────────────────────────── */

/** The ManualBooking already linked to this SBT booking (new link or old import), or null. */
export async function existingLinkedBooking(sbtId: unknown): Promise<AnyObj | null> {
  const id = oid(sbtId);
  const linked = await ManualBooking.findOne({ "sbtLink.bookingId": id }).lean();
  if (linked) return linked;
  return ManualBooking.findOne({ sourceBookingId: id, source: { $in: ["SBT", "SBT_AUTO"] } }).lean();
}

/** ok → customerId + bookerKind; not ok → reason + error (flagged for ops, never guessed). */
export interface ClientResolution {
  ok: boolean;
  customerId?: string;
  bookerKind?: BookerKind;
  reason?: "NO_CUSTOMER" | "CUSTOMER_MISMATCH";
  error?: string;
}

/**
 * The client (Customer._id) of an SBT booking: its workspace's OWN Customer.
 *   HOUSE workspace → the customer the staffer booked it for ("Booked for",
 *     sbt.bookedForCustomerId — services/sbtBookedFor.ts) when that is an
 *     ACTIVE non-House customer, else the Plumtrips house customer. Either
 *     way bookerKind HOUSE_STAFF: Plumtrips staff booked it, and the Manual
 *     Booking's client stays editable (services/manualBookingClientLock.ts).
 *   Other workspace → CustomerWorkspace.customerId, when that Customer exists,
 *   is not the house customer, and (if it names a workspace) names this one.
 * Never a fallback: anything else is refused and flagged for ops.
 */
export async function clientFor(sbt: AnyObj): Promise<ClientResolution> {
  const ws = String(sbt?.workspaceId ?? "");
  if (!ws || !mongoose.isValidObjectId(ws)) return { ok: false, reason: "NO_CUSTOMER", error: "The SBT booking has no workspace" };
  if (ws === HOUSE_WORKSPACE_ID) {
    const bookedFor = sbt?.bookedForCustomerId ? await activeBookedForCustomer(sbt.bookedForCustomerId) : null;
    if (bookedFor) return { ok: true, customerId: String(bookedFor._id), bookerKind: "HOUSE_STAFF" };
    if (!(await Customer.exists({ _id: HOUSE_CUSTOMER_ID }))) {
      return { ok: false, reason: "NO_CUSTOMER", error: "The Plumtrips house customer record is missing" };
    }
    return { ok: true, customerId: HOUSE_CUSTOMER_ID, bookerKind: "HOUSE_STAFF" };
  }
  const cws: any = await CustomerWorkspace.findById(ws).select("customerId").lean();
  const cid = cws?.customerId ? String(cws.customerId) : "";
  if (!cid || !mongoose.isValidObjectId(cid)) return { ok: false, reason: "NO_CUSTOMER", error: "The SBT workspace has no client company" };
  const cust: any = await Customer.findById(cid).select("workspaceId").lean();
  if (!cust) return { ok: false, reason: "NO_CUSTOMER", error: `The SBT workspace's client company ${cid} does not exist` };
  if (cid === HOUSE_CUSTOMER_ID) {
    return { ok: false, reason: "CUSTOMER_MISMATCH", error: `Workspace ${ws} points at the Plumtrips house customer` };
  }
  if (cust.workspaceId && String(cust.workspaceId) !== ws) {
    return { ok: false, reason: "CUSTOMER_MISMATCH", error: `Workspace ${ws} points at client ${cid}, which belongs to workspace ${String(cust.workspaceId)}` };
  }
  return { ok: true, customerId: cid, bookerKind: "CLIENT" };
}

/** The checkout payment row behind this SBT booking: its id and snapshots. */
async function paymentRowFor(model: SbtLinkModel, sbt: AnyObj): Promise<{ id?: string; walletMode?: "PREPAID" | "POSTPAID" | null; billTo?: AnyObj | null }> {
  const db = mongoose.connection.db;
  if (!db) return {};
  const id = String(sbt._id);
  // The same keys paymentFactsForSave matched the booking's payment by
  // (services/sbtPaymentGate.ts), plus the ids the checkout records after.
  const or: AnyObj[] = [{ bookingDocIds: id }];
  if (model === "SBTHotelBooking") or.push({ heldBookingId: id });
  if (sbt.razorpayOrderId) or.push({ razorpayOrderId: sbt.razorpayOrderId });
  if (sbt.bookingId && String(sbt.bookingId) !== "0") or.push({ tboBookingId: String(sbt.bookingId) });
  if (sbt.clientReferenceId) or.push({ clientReferenceId: String(sbt.clientReferenceId) });
  const row = await db.collection("sbtpayments").findOne(
    // Workspace, not user: a booking made for an L1's request is owned by the
    // requester while the payment row is the booker's.
    { product: model === "SBTBooking" ? "FLIGHT" : "HOTEL", workspaceId: String(sbt.workspaceId), $or: or },
    { projection: { _id: 1, mode: 1, walletMode: 1, billTo: 1 }, sort: { createdAt: -1 } },
  );
  if (!row?._id) return {};
  return {
    id: String(row._id),
    walletMode: row.mode === "OFFICIAL" && (row.walletMode === "PREPAID" || row.walletMode === "POSTPAID") ? row.walletMode : null,
    billTo: row.billTo && typeof row.billTo === "object" ? row.billTo : null,
  };
}

/* ── When a booking is ready to link ───────────────────────────────── */

/**
 * CONFIRMED is not enough. A hotel's /book stamps CONFIRMED on its skeleton
 * (net + margin) BEFORE bookings/save writes the charged totalFare and
 * paymentStatus from the payment row — linking then would lock a ₹0 price.
 * So an automatic link also needs the charge (totalFare > 0) and the payment
 * (paymentStatus "paid"; the demo simulator has no payment row). The write
 * that sets them re-triggers the hook. A staff import (IMPORT) needs the
 * charge only: older bookings predate the payment flag.
 */
export function linkableReason(sbt: AnyObj, via: "AUTO" | "IMPORT" = "AUTO"): null | "NOT_CONFIRMED" | "NOT_PRICED" | "NOT_PAID" {
  if (String(sbt?.status || "").toUpperCase() !== "CONFIRMED") return "NOT_CONFIRMED";
  if (!(Number(sbt.totalFare) > 0)) return "NOT_PRICED";
  if (via === "AUTO" && sbt.paymentStatus !== "paid" && sbt.isDemo !== true) return "NOT_PAID";
  return null;
}

/* ── Create ────────────────────────────────────────────────────────── */

export type LinkResult =
  | { status: "created"; booking: AnyObj }
  | { status: "exists"; booking: AnyObj; legacy: boolean }
  | { status: "skipped"; reason: "TEST" | "NOT_CONFIRMED" | "NOT_PRICED" | "NOT_PAID" }
  | { status: "failed"; reason: string; error: string };

const isLinkIndexDup = (err: any) =>
  err?.code === 11000 && (Object.prototype.hasOwnProperty.call(err?.keyPattern || {}, "sbtLink.bookingId") || /sbtLink/.test(String(err?.message || "")));

/**
 * Link one SBT booking (the doc, lean or hydrated). Idempotent. Never throws:
 * a failure is returned (and, unless `record:false`, written to the SBT doc).
 */
export async function ensureLinkedManualBooking(
  model: SbtLinkModel,
  sbt: AnyObj,
  opts: { via: "AUTO" | "IMPORT"; actor?: { _id?: unknown; email?: string } | null; record?: boolean; now?: Date } = { via: "AUTO" },
): Promise<LinkResult> {
  const record = opts.record !== false;
  try {
    if (sbt.isTest === true) return { status: "skipped", reason: "TEST" };

    const existing = await existingLinkedBooking(sbt._id);
    if (existing) {
      if (String(sbt.manualBookingId || "") !== String(existing._id)) {
        await setBackPointer(model, sbt._id, existing._id);
      }
      return { status: "exists", booking: existing, legacy: !existing.sbtLink };
    }

    const notReady = linkableReason(sbt, opts.via);
    if (notReady) return { status: "skipped", reason: notReady };

    if (!(await sbtLinkIndexAvailable())) {
      return await failed(model, sbt, "INDEX_MISSING", "The ManualBooking link index is missing — linking is disabled until it is built", record);
    }

    const client = await clientFor(sbt);
    if (!client.ok) return await failed(model, sbt, client.reason!, client.error!, record);
    const customerId = client.customerId!;
    const bookerKind = client.bookerKind!;

    const user: any = sbt.userId ? await User.findById(sbt.userId).select("email phone name").lean() : null;
    const pay = await paymentRowFor(model, sbt);
    const walletMode = sbt.walletMode === "PREPAID" || sbt.walletMode === "POSTPAID" ? sbt.walletMode : pay.walletMode ?? null;
    const billTo = sbt.billTo && typeof sbt.billTo === "object" ? sbt.billTo : pay.billTo ?? null;
    const data = mapSbtToManualBooking(model, sbt, { customerId, bookerKind, user, via: opts.via, actor: opts.actor, paymentId: pay.id, walletMode, billTo, now: opts.now });
    if (!data.travelDate) return await failed(model, sbt, "NO_TRAVEL_DATE", "The SBT booking has no readable travel date", record);

    let saved: any;
    try {
      saved = await saveWithBookingRefRetry(new ManualBooking(data));
    } catch (err: any) {
      if (isLinkIndexDup(err)) {
        const winner = await existingLinkedBooking(sbt._id);
        if (winner) return { status: "exists", booking: winner, legacy: false };
      }
      throw err;
    }
    await setBackPointer(model, sbt._id, saved._id);
    sbtLogger.info("[SBT-MANUAL-LINK] linked", { model, sbtId: String(sbt._id), bookingRef: saved.bookingRef, via: opts.via });
    return { status: "created", booking: saved.toObject() };
  } catch (err: any) {
    return await failed(model, sbt, "ERROR", String(err?.message || err), record);
  }
}

async function setBackPointer(model: SbtLinkModel, sbtId: unknown, mbId: unknown) {
  await modelOf(model).collection.updateOne(
    { _id: oid(sbtId) },
    { $set: { manualBookingId: oid(mbId) }, $unset: { manualLinkError: "" } },
  );
}

async function failed(model: SbtLinkModel, sbt: AnyObj, reason: string, error: string, record: boolean): Promise<LinkResult> {
  sbtLogger.warn("[SBT-MANUAL-LINK] link failed", { model, sbtId: String(sbt?._id), reason, error });
  if (record && sbt?._id) {
    try {
      await recordLinkFailure(model, sbt, `${reason}: ${error}`);
    } catch (e: any) {
      sbtLogger.error("[SBT-MANUAL-LINK] could not record the failure", { sbtId: String(sbt._id), error: e?.message });
    }
  }
  return { status: "failed", reason, error };
}

/** +1 attempt; the 3rd failure alerts ops (once). */
export async function recordLinkFailure(model: SbtLinkModel, sbt: AnyObj, message: string): Promise<number> {
  const coll = modelOf(model).collection;
  const after: any = await coll.findOneAndUpdate(
    { _id: oid(sbt._id) },
    { $set: { manualLinkError: message.slice(0, 500), manualLinkAttemptAt: new Date() }, $inc: { manualLinkAttempts: 1 } },
    { returnDocument: "after", projection: { manualLinkAttempts: 1, manualLinkAlertedAt: 1, pnr: 1, confirmationNo: 1, workspaceId: 1 } },
  );
  const row = after?.value !== undefined ? after.value : after; // driver 5 vs 6 result shape
  const attempts = Number(row?.manualLinkAttempts) || 0;
  if (attempts >= ALERT_AFTER_FAILURES && !row?.manualLinkAlertedAt) {
    const claimed = await coll.updateOne({ _id: oid(sbt._id), manualLinkAlertedAt: { $in: [null] } }, { $set: { manualLinkAlertedAt: new Date() } });
    if (claimed.modifiedCount === 1) {
      await alertOps(`Manual Booking link failed ${attempts}× — ${model === "SBTBooking" ? "flight" : "hotel"} ${row?.pnr || row?.confirmationNo || sbt._id}`, [
        `An SBT booking could not be linked to a Manual Booking after ${attempts} attempts.`,
        `Last error: ${message}`,
        `SBT ${model} ${String(sbt._id)} · workspace ${String(row?.workspaceId ?? sbt.workspaceId ?? "")}`,
        "It is listed in Manual Bookings → Import from SBT (the repair view). Link it from there once the cause is fixed.",
      ]);
    }
  }
  return attempts;
}

async function alertOps(subject: string, lines: string[]) {
  try {
    await sendMail({
      template: "sbt.manual-link.ops-alert",
      to: DESK_EMAIL,
      subject: `[SBT] ${subject}`,
      kind: "NOTIFICATIONS",
      html: `<p>${lines.map((l) => String(l).replace(/[<>&]/g, "")).join("<br/>")}</p>`,
    });
  } catch (err: any) {
    sbtLogger.error("[SBT-MANUAL-LINK] ops alert email failed", { subject, error: err?.message });
  }
}

/* ── Status changes on a linked booking ───────────────────────────── */

/** Manual Booking statuses an SBT cancellation closes. INVOICED never: a credit note is Finance's call. */
export const MB_CLOSABLE_STATUSES = ["PENDING", "WIP", "CONFIRMED"] as const;
export const SBT_CANCEL_REASON = "Cancelled in SBT";

const money = (v: unknown): number => (v === null || v === undefined || v === "" ? NaN : Number(v));

/** Invoiced = INVOICED, an invoice id on it, or a live invoice that lists it. */
async function isInvoiced(booking: AnyObj): Promise<boolean> {
  if (booking.status === "INVOICED" || booking.invoiceId) return true;
  const db = mongoose.connection.db;
  if (!db) return false;
  return (await db.collection("invoices").countDocuments({ bookingIds: oid(booking._id), status: { $ne: "CANCELLED" } }, { limit: 1 })) > 0;
}

/**
 * Bring the linked booking in line with its SBT booking. Idempotent.
 *   - A new SBT status is recorded (sbtLink.sbtStatus). CANCELLED closes the
 *     Manual Booking (status CANCELLED, cancelledAt, reason "Cancelled in
 *     SBT") unless it is invoiced; CANCEL_PENDING only notes. Each cancel
 *     status adds a note and alerts ops once.
 *   - The same status with new refund / charge figures (the settlement after a
 *     flight cancel) updates the figures only.
 * Price is never changed.
 */
export async function noteSbtStatus(model: SbtLinkModel, sbt: AnyObj, booking: AnyObj): Promise<"noted" | "figures" | "unchanged"> {
  if (!booking?.sbtLink) return "unchanged";
  const status = String(sbt.status || "");
  const refund = money(sbt.refundedAmount);
  const charge = money(sbt.cancellationCharge);
  const figures: AnyObj = {};
  // Figures recorded by hand (the actuals, sbtLink.figuresBy) are never overwritten by the SBT booking's.
  const ownFigures = !booking.sbtLink.figuresBy;
  if (ownFigures && Number.isFinite(refund) && refund !== booking.sbtLink.refundedAmount) figures["sbtLink.refundedAmount"] = refund;
  if (ownFigures && Number.isFinite(charge) && charge !== booking.sbtLink.cancellationCharge) figures["sbtLink.cancellationCharge"] = charge;

  if (booking.sbtLink.sbtStatus === status) {
    if (!Object.keys(figures).length) return "unchanged";
    const r = await ManualBooking.updateOne({ _id: booking._id, "sbtLink.sbtStatus": status }, { $set: { ...figures, "sbtLink.syncedAt": new Date() } });
    return r.modifiedCount === 1 ? "figures" : "unchanged";
  }

  const isCancel = (CANCEL_STATUSES as readonly string[]).includes(status);
  const set: AnyObj = { ...figures, "sbtLink.sbtStatus": status, "sbtLink.syncedAt": new Date() };
  const invoiced = isCancel ? await isInvoiced(booking) : false;
  const closes = status === "CANCELLED" && !invoiced && (MB_CLOSABLE_STATUSES as readonly string[]).includes(booking.status);
  if (closes) {
    set.status = "CANCELLED";
    set.cancelledAt = new Date();
    set.cancellationReason = SBT_CANCEL_REASON;
  }
  let outcome = "";
  if (isCancel) {
    const inr = (n: number) => (Number.isFinite(n) ? `₹${n.toLocaleString("en-IN")}` : "not known yet");
    outcome = status === "CANCEL_PENDING"
      ? "Status and price not changed until the supplier confirms."
      : closes ? "Manual Booking cancelled; price not changed."
        : invoiced ? "Already invoiced: status and price not changed — Finance to review (credit note)."
          : `Manual Booking status (${booking.status}) not changed; price not changed.`;
    const line = status === "CANCEL_PENDING"
      ? `${istDateString()} · Cancellation requested in SBT (awaiting the supplier) — refund ${inr(refund)}, charge ${inr(charge)}. ${outcome}`
      : `${istDateString()} · Cancelled in SBT — refund ${inr(refund)}, charge ${inr(charge)}. ${outcome}`;
    set.notes = [String(booking.notes || "").trim(), line].filter(Boolean).join("\n");
  }
  const r = await ManualBooking.updateOne(
    { _id: booking._id, "sbtLink.sbtStatus": { $ne: status } },
    { $set: set },
  );
  if (r.modifiedCount !== 1) return "unchanged";
  if (isCancel) {
    sbtLogger.info("[SBT-MANUAL-LINK] cancellation synced", { model, sbtId: String(sbt._id), bookingRef: booking.bookingRef, status, closed: closes, invoiced });
    await alertOps(`Linked booking ${booking.bookingRef} ${status === "CANCELLED" ? "cancelled" : "cancellation pending"} in SBT`, [
      `${booking.bookingRef} (${booking.type}) was ${status === "CANCELLED" ? "cancelled" : "sent for cancellation"} in SBT.`,
      `Refund: ${Number.isFinite(refund) ? refund : "not known yet"} · Charge: ${Number.isFinite(charge) ? charge : "not known yet"}.`,
      outcome,
    ]);
  }
  return "noted";
}

/* ── Correcting rows linked before these rules (scripts/fix-sbt-linked-manual-bookings.ts) ── */

export interface LinkCorrection {
  /** Move the booking to this client (Customer._id). */
  client?: { from: string; to: string };
  /** Set sbtLink.bookerKind (the badge). */
  bookerKind?: BookerKind;
  /**
   * The SBT booking is cancelled: close the Manual Booking. `actuals` (from
   * the script's list of known outcomes) replace the SBT booking's figures:
   * null = not known, recorded without an amount.
   */
  close?: {
    sbtStatus: string;
    refundedAmount?: number;
    cancellationCharge?: number;
    actuals?: { refundedAmount: number | null; cancellationCharge: number | null; note: string };
  };
  /** Cost = what we owe TBO (sbtLinkPricing). */
  pricing?: { fromActual: number; toActual: number; basis: SbtPricingBasis };
  /** Left alone, with why — for ops. */
  blocked: string[];
}

/**
 * What a linked booking needs to match today's rules. Pure: the caller looks
 * up the client (clientFor) and whether it is invoiced. An invoiced booking
 * only gets its label; client, status and price are Finance's call.
 *
 * A booking whose client was changed by hand (any clientMoves entry — the
 * Manual Booking form or POST /:id/move-client) is left alone entirely
 * (2026-12-19): clientFor would put a staff booking back on House, undoing
 * the customer Ops chose (scripts/fix-sbt-linked-manual-bookings.ts).
 */
export const CLIENT_CHANGED_BY_HAND = "CLIENT CHANGED BY HAND: left alone (it has a client move on record)";
export function planLinkCorrection(input: { mb: AnyObj; sbt: AnyObj; client: ClientResolution; invoiced: boolean }): LinkCorrection {
  const { mb, sbt, client, invoiced } = input;
  if (Array.isArray(mb.clientMoves) && mb.clientMoves.length) return { blocked: [CLIENT_CHANGED_BY_HAND] };
  const out: LinkCorrection = { blocked: [] };
  if (!client.ok) {
    out.blocked.push(`${client.reason}: ${client.error}`);
  } else {
    if (String(mb.workspaceId) !== client.customerId) {
      if (invoiced) out.blocked.push("INVOICED: client not moved");
      else out.client = { from: String(mb.workspaceId), to: client.customerId };
    }
    if (mb.sbtLink?.bookerKind !== client.bookerKind) out.bookerKind = client.bookerKind;
  }
  if (String(sbt.status) === "CANCELLED" && mb.status !== "CANCELLED") {
    if (invoiced || !(MB_CLOSABLE_STATUSES as readonly string[]).includes(mb.status)) {
      out.blocked.push(`CANCELLED in SBT but the booking is ${invoiced ? "invoiced" : mb.status}: not closed`);
    } else {
      const refund = money(sbt.refundedAmount);
      const charge = money(sbt.cancellationCharge);
      out.close = {
        sbtStatus: "CANCELLED",
        ...(Number.isFinite(refund) ? { refundedAmount: refund } : {}),
        ...(Number.isFinite(charge) ? { cancellationCharge: charge } : {}),
      };
    }
  }
  const p = sbtLinkPricing(sbt);
  const actual = Number(mb.pricing?.actualPrice);
  const quoted = Number(mb.pricing?.quotedPrice);
  if (Math.abs(p.actualPrice - actual) >= 0.01) {
    if (invoiced) out.blocked.push("INVOICED: cost not changed");
    else if (Math.abs(p.quotedPrice - quoted) >= 0.01) out.blocked.push(`charge ${quoted} ≠ SBT ${p.quotedPrice}: cost not changed`);
    else out.pricing = { fromActual: actual, toActual: p.actualPrice, basis: p.basis };
  } else if (p.basis !== mb.sbtLink?.pricingBasis && !invoiced) {
    out.pricing = { fromActual: actual, toActual: p.actualPrice, basis: p.basis };
  }
  return out;
}

/** True when the plan changes something. */
export const correctionHasChanges = (c: LinkCorrection) => !!(c.client || c.bookerKind || c.close || c.pricing);

/** Invoiced = INVOICED, an invoice id on it, or a live invoice that lists it. */
export async function linkedBookingInvoiced(booking: AnyObj): Promise<boolean> {
  return isInvoiced(booking);
}

/* ── Hook entry ────────────────────────────────────────────────────── */

/** Called (queued) after every SBT booking save / mirrored query write. */
export async function onSbtBookingWrite(model: SbtLinkModel, id: string): Promise<void> {
  if (!mongoose.isValidObjectId(id) || mongoose.connection.readyState !== 1) return;
  const sbt: AnyObj | null = await modelOf(model).collection.findOne({ _id: oid(id) });
  if (!sbt) return;

  // Already linked: only the status note (works with the switch off too —
  // staff-linked rows still hear about their cancellation).
  const linked = sbt.manualBookingId
    ? await ManualBooking.findOne({ _id: sbt.manualBookingId }).lean()
    : await ManualBooking.findOne({ "sbtLink.bookingId": sbt._id }).lean();
  if (linked) {
    await noteSbtStatus(model, sbt, linked);
    return;
  }

  if (sbt.isTest === true || linkableReason(sbt, "AUTO")) return;
  const settings = await manualLinkSettings();
  if (!settings.enabled) return;
  if (!settings.enabledAt || new Date(sbt.bookedAt || sbt.createdAt || 0) < settings.enabledAt) return;
  await ensureLinkedManualBooking(model, sbt, { via: "AUTO" });
}

/* ── Sweep ─────────────────────────────────────────────────────────── */

export const SWEEP_MIN_AGE_MS = 2 * 60 * 1000; // let the hook go first
export const SWEEP_BATCH = 100;

/** How far back the sweep re-checks cancellations of linked bookings. */
export const CANCEL_RECHECK_MS = 24 * 60 * 60 * 1000;

/**
 * Linked bookings whose SBT booking was cancelled — or whose flight refund was
 * settled — in the last 24 hours, re-checked against their link: the hook is
 * queued and never retried (a restart or an error loses it), and the flight
 * settlement writes no field the hooks watch. Older ones are left to
 * scripts/fix-sbt-linked-manual-bookings.ts. Works with the switch off.
 */
export async function reconcileRecentCancellations(now: Date = new Date()): Promise<{ checked: number; synced: number }> {
  const out = { checked: 0, synced: 0 };
  for (const model of ["SBTBooking", "SBTHotelBooking"] as const) {
    const docs: AnyObj[] = await modelOf(model).collection
      .find({
        status: { $in: [...CANCEL_STATUSES] },
        manualBookingId: { $ne: null },
        $or: [
          { cancelledAt: { $gte: new Date(now.getTime() - CANCEL_RECHECK_MS) } },
          { "cancellation.settledAt": { $gte: new Date(now.getTime() - CANCEL_RECHECK_MS) } },
        ],
      })
      .limit(SWEEP_BATCH)
      .toArray();
    for (const sbt of docs) {
      const booking = await ManualBooking.findOne({ _id: sbt.manualBookingId, "sbtLink.bookingId": sbt._id }).lean();
      if (!booking) continue;
      out.checked += 1;
      if ((await noteSbtStatus(model, sbt, booking)) !== "unchanged") out.synced += 1;
    }
  }
  return out;
}

/** Link confirmed SBT bookings the hook missed (since the switch went on), and re-check recent cancellations. */
export async function sweepManualLinks(now: Date = new Date()): Promise<{ scanned: number; created: number; failed: number; exists: number; cancelSynced: number }> {
  const out = { scanned: 0, created: 0, failed: 0, exists: 0, cancelSynced: 0 };
  const recheck = await reconcileRecentCancellations(now);
  out.cancelSynced = recheck.synced;
  const settings = await manualLinkSettings();
  if (!settings.enabled || !settings.enabledAt) return out;
  for (const model of ["SBTBooking", "SBTHotelBooking"] as const) {
    const docs: AnyObj[] = await modelOf(model).collection
      .find({
        // Same readiness as linkableReason(…, "AUTO"): confirmed, priced, paid (or demo).
        status: "CONFIRMED",
        totalFare: { $gt: 0 },
        $or: [{ paymentStatus: "paid" }, { isDemo: true }],
        isTest: { $ne: true },
        manualBookingId: { $in: [null] },
        bookedAt: { $gte: settings.enabledAt, $lte: new Date(now.getTime() - SWEEP_MIN_AGE_MS) },
      })
      .sort({ bookedAt: 1 })
      .limit(SWEEP_BATCH)
      .toArray();
    for (const sbt of docs) {
      out.scanned += 1;
      const r = await ensureLinkedManualBooking(model, sbt, { via: "AUTO" });
      if (r.status === "created") out.created += 1;
      else if (r.status === "failed") out.failed += 1;
      else if (r.status === "exists") out.exists += 1;
    }
  }
  return out;
}
