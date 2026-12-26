// apps/backend/src/services/bookingEmails/recipients.ts
//
// Who a booking ticket / voucher email goes to (docs/audits/booking-emails-
// plan.md §7.2):
//
//   TO   the travellers (flight passengers + the booking contact; hotel
//        guests; Manual Booking passengers) when the company sends to
//        travellers, and the booker (the account that booked) when it sends
//        to bookers. A Plumtrips staff booker (a HOUSE "Booked for" booking)
//        is copied, never addressed.
//   CC   the company's fixed CC list, and — with ccTravellerManager — each
//        traveller's reporting manager (TravellerProfile.reportingManagerId,
//        an active user). Addresses from settings never land in TO.
//   BCC  the global ops BCC.
//
// Every address is cleaned (trimmed, lower-cased, valid), each appears once
// (TO wins over CC wins over BCC), and the whole list is capped at
// MAX_RECIPIENTS (TO first). Whatever was left out is in `dropped` with why.
//
// Whose settings: a HOUSE "Booked for" booking uses bookedForCustomerId's
// company; otherwise the booking's own company.
import mongoose from "mongoose";
import CustomerWorkspace from "../../models/CustomerWorkspace.js";
import TravellerProfile from "../../models/TravellerProfile.js";
import User from "../../models/User.js";
import { isStaffEmail } from "../actorNames.js";
import { cleanEmail, hotelGuestEmailsOf } from "./hotelGuests.js";
import { bookingEmailSettingsFor, globalBookingEmailBcc, type BookingEmailSettings } from "./settings.js";
import type { BookingEmailKind } from "../../models/BookingEmailLog.js";

type AnyObj = Record<string, any>;

export const MAX_RECIPIENTS = 20;

export type DroppedRecipient = { email: string; reason: "INVALID" | "DUPLICATE" | "CAP" };

export type ResolvedRecipients = {
  to: string[];
  cc: string[];
  bcc: string[];
  dropped: DroppedRecipient[];
  /** Whose settings applied (Customer._id). */
  customerId: string;
  /** The CustomerWorkspace the booking belongs to (null when none). */
  workspaceId: string | null;
  settings: BookingEmailSettings;
};

const oid = (v: unknown) => (mongoose.Types.ObjectId.isValid(String(v ?? "")) ? new mongoose.Types.ObjectId(String(v)) : null);

/** Customer._id and CustomerWorkspace._id for a booking. MB: workspaceId IS the Customer id. */
export async function companyOf(kind: BookingEmailKind, booking: AnyObj): Promise<{ customerId: string; workspaceId: string | null }> {
  if (kind === "MANUAL") {
    const customerId = String(booking?.workspaceId ?? "");
    const ws = customerId ? ((await CustomerWorkspace.findOne({ customerId }).select("_id").lean()) as AnyObj | null) : null;
    return { customerId: booking?.bookedForCustomerId ? String(booking.bookedForCustomerId) : customerId, workspaceId: ws?._id ? String(ws._id) : null };
  }
  const wsId = oid(booking?.workspaceId);
  const ws = wsId ? ((await CustomerWorkspace.findById(wsId).select("customerId").lean()) as AnyObj | null) : null;
  const own = String(ws?.customerId || booking?.customerId || "");
  return { customerId: booking?.bookedForCustomerId ? String(booking.bookedForCustomerId) : own, workspaceId: wsId ? String(wsId) : null };
}

/** The travellers' emails, lead first, each once. */
export async function travellerEmailsOf(kind: BookingEmailKind, booking: AnyObj, legs?: AnyObj[]): Promise<string[]> {
  const out: string[] = [];
  if (kind === "SBT_FLIGHT") {
    for (const leg of legs?.length ? legs : [booking]) {
      const pax: AnyObj[] = Array.isArray(leg?.passengers) ? leg.passengers : [];
      for (const p of [...pax.filter((x) => x?.isLead), ...pax.filter((x) => !x?.isLead)]) out.push(cleanEmail(p?.email));
      out.push(cleanEmail(leg?.contactEmail));
    }
  } else if (kind === "SBT_HOTEL") {
    out.push(...(await hotelGuestEmailsOf(booking)));
  } else {
    for (const p of Array.isArray(booking?.passengers) ? booking.passengers : []) out.push(cleanEmail(p?.email));
  }
  return [...new Set(out.filter(Boolean))];
}

/** The booker's email (the account that booked an SBT booking). MB: none — the desk is not the booker. */
export async function bookerEmailOf(kind: BookingEmailKind, booking: AnyObj): Promise<string> {
  if (kind === "MANUAL") return "";
  const id = oid(booking?.userId);
  if (!id) return "";
  const u = (await User.findById(id).select("email").lean()) as AnyObj | null;
  return cleanEmail(u?.email);
}

/** Each traveller's active reporting manager (TravellerProfile in the booking's workspace). */
export async function managerEmailsOf(workspaceId: string | null, travellerEmails: string[]): Promise<string[]> {
  const ws = oid(workspaceId);
  if (!ws || !travellerEmails.length) return [];
  const profiles = (await TravellerProfile.find({ workspaceId: ws, email: { $in: travellerEmails } })
    .select("reportingManagerId")
    .lean()) as AnyObj[];
  const ids = [...new Set(profiles.map((p) => String(p.reportingManagerId || "")).filter((x) => mongoose.Types.ObjectId.isValid(x)))];
  if (!ids.length) return [];
  const users = (await User.find({ _id: { $in: ids } }).select("email status").lean()) as AnyObj[];
  return users
    .filter((u) => String(u.status || "").toUpperCase() !== "INACTIVE")
    .map((u) => cleanEmail(u.email))
    .filter(Boolean);
}

/**
 * TO / CC / BCC lists cleaned, each address once (TO > CC > BCC), capped at
 * MAX_RECIPIENTS in that order. Pure — used for the automatic lists and to
 * check what a person typed in the desk modal.
 */
export function normaliseRecipients(input: { to: unknown[]; cc?: unknown[]; bcc?: unknown[] }, cap = MAX_RECIPIENTS) {
  const seen = new Set<string>();
  const dropped: DroppedRecipient[] = [];
  let count = 0;
  const take = (list: unknown[] | undefined) => {
    const out: string[] = [];
    for (const raw of list || []) {
      const shown = String(raw ?? "").trim();
      if (!shown) continue;
      const e = cleanEmail(shown);
      if (!e) { dropped.push({ email: shown, reason: "INVALID" }); continue; }
      if (seen.has(e)) { dropped.push({ email: e, reason: "DUPLICATE" }); continue; }
      seen.add(e);
      if (count >= cap) { dropped.push({ email: e, reason: "CAP" }); continue; }
      count++;
      out.push(e);
    }
    return out;
  };
  const to = take(input.to);
  const cc = take(input.cc);
  const bcc = take(input.bcc);
  return { to, cc, bcc, dropped };
}

/**
 * The recipients for one booking email, from the company's settings.
 * `legs`: every leg of a flight trip (multi-city / round trip), else [booking].
 */
export async function resolveRecipients(kind: BookingEmailKind, booking: AnyObj, legs?: AnyObj[]): Promise<ResolvedRecipients> {
  const { customerId, workspaceId } = await companyOf(kind, booking);
  const settings = await bookingEmailSettingsFor(customerId);

  const travellers = await travellerEmailsOf(kind, booking, legs);
  const booker = await bookerEmailOf(kind, booking);

  const to: string[] = [];
  const cc: string[] = [];
  if (settings.sendToTraveller) to.push(...travellers);
  if (settings.sendToBooker && booker) (isStaffEmail(booker) ? cc : to).push(booker);
  // Settings addresses are copies only: never in TO, whatever they are.
  cc.push(...settings.ccEmails);
  if (settings.ccTravellerManager) cc.push(...(await managerEmailsOf(workspaceId, travellers)));
  const bcc = await globalBookingEmailBcc();

  // A staff address may only be copied: one in TO (a typo'd booking contact) moves to CC.
  const staffInTo = to.filter((e) => isStaffEmail(e));
  const n = normaliseRecipients({ to: to.filter((e) => !isStaffEmail(e)), cc: [...staffInTo, ...cc], bcc });
  return { ...n, customerId, workspaceId, settings };
}
