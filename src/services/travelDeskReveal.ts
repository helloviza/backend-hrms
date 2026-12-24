// apps/backend/src/services/travelDeskReveal.ts
//
// The client travel desk's audited "Show": one traveller's full passport
// number and DOB, from the request, for a travel admin who books the trip
// themselves. The reveal itself (read the row, write the audit, answer) is
// services/requestReveal.ts, shared with the ops queue's "Show"; this file is
// only WHO may use it on WHICH request and row. Checked on every click.
//
// Allowed, all must hold:
//   - the caller is on the company's travel desk list right now (the live
//     list, or the published workflow's list when the company has none), and
//     is an active member of the company;
//   - the request's own workflow has the travel desk on;
//   - the request is approved and at the client desk (adminState
//     "client_desk") — every traveller; OR
//   - the desk booked services itself ("Booked by us", or the per-service
//     split): only travellers on those services, until the day after the last
//     date of THOSE services (IST).
// Refused: not approved yet, declined, withdrawn, cancelled, sent to
// Plumtrips (unless back at the client desk), a service whose booker is not
// recorded, a desk service with no usable date, and anyone not on the list.
import mongoose from "mongoose";
import CustomerMember from "../models/CustomerMember.js";
import WorkspaceMembership from "../models/WorkspaceMembership.js";
import { activeWorkflowFor } from "./approvalWorkflow/store.js";
import { isUserInactive } from "./approvalDeciders.js";
import { addDays, itemDates, serviceOf } from "./approvalItemRules.js";
import { itemKeyOf } from "./requestItems.js";
import { emailsOf, liveDeskList } from "./travelDeskList.js";
import { waitingAtDesk } from "./travelDeskPhase.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();

export class DeskRevealRefusal extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}
const refuse = (status: number, code: string, message: string) => new DeskRevealRefusal(status, code, message);

/** Today's date in IST, YYYY-MM-DD. */
export function istToday(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}

/** The emails on the company's travel desk right now (live list, else the published workflow's). */
export async function currentDeskEmails(workspaceId: any): Promise<string[]> {
  const live = await liveDeskList(workspaceId);
  if (live) return emailsOf(live);
  const wf: any = await activeWorkflowFor(workspaceId);
  return wf?.travelDesk?.enabled ? (wf.travelDesk.adminEmails || []).map(norm).filter(Boolean) : [];
}

/**
 * Throws unless `email` (user `userId`) is on the company's desk list now and
 * an active member of the company (an ACTIVE membership of the workspace or
 * an active CustomerMember row of its customer; a deactivated user never).
 */
export async function assertDeskPerson(workspace: AnyObj, email: string, userId: string): Promise<void> {
  const workspaceId = workspace?._id;
  const customerId = str(workspace?.customerId);
  const e = norm(email);
  if (!e || !(await currentDeskEmails(workspaceId)).includes(e)) {
    throw refuse(403, "NOT_ON_TRAVEL_DESK", "Only people on your company's travel desk list can show passport details.");
  }
  if (await isUserInactive(e, workspaceId)) throw refuse(403, "NOT_ON_TRAVEL_DESK", "Your account is not active.");
  const ws = mongoose.Types.ObjectId.isValid(str(workspaceId)) ? new mongoose.Types.ObjectId(str(workspaceId)) : null;
  const uid = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : null;
  const [membership, member] = await Promise.all([
    uid && ws ? WorkspaceMembership.exists({ userId: uid, workspaceId: ws, status: "ACTIVE" }) : null,
    customerId ? CustomerMember.exists({ customerId, email: e, isActive: true }) : null,
  ]);
  if (!membership && !member) throw refuse(403, "NOT_ON_TRAVEL_DESK", "You are not an active member of this company.");
}

/** The services the desk booked itself, by index; [] when none is recorded. Cancelled / not-needed ones never count. */
function deskBookedItems(ar: AnyObj): number[] {
  const items: AnyObj[] = Array.isArray(ar?.cartItems) ? ar.cartItems : [];
  const services: AnyObj = ar?.meta?.services && typeof ar.meta.services === "object" ? ar.meta.services : {};
  const cancelled = (it: AnyObj, s: AnyObj) => /cancel/i.test(str(s?.status)) || /cancel/i.test(str(it?.status)) || /cancel/i.test(str(it?.meta?.status));
  const out: number[] = [];
  if (ar?.meta?.travelDesk?.split) {
    // Per-service split: only a service recorded as booked by the desk, with who booked it.
    items.forEach((it, i) => {
      const s = services[itemKeyOf(it, i)];
      if (str(s?.status) === "CLIENT_BOOKED" && norm(s?.by?.email) && !cancelled(it, s)) out.push(i);
    });
    return out;
  }
  if (str(ar?.meta?.travelDesk?.state) !== "BOOKED" || !norm(ar?.meta?.travelDesk?.bookedBy?.email)) return out;
  // Whole request "Booked by us": every service except not-needed / cancelled ones.
  items.forEach((it, i) => {
    const s = services[itemKeyOf(it, i)];
    if (str(s?.status) === "NOT_NEEDED" || cancelled(it, s)) return;
    out.push(i);
  });
  return out;
}

/** Last usable date of a service (its end, else its start), or "". */
export function serviceLastDate(item: AnyObj): string {
  const type = serviceOf(item as any);
  if (!type) return "";
  const { start, end } = itemDates(type, item?.meta || {});
  return end || start || "";
}

export type DeskScope =
  /** At the desk: every traveller on the request. */
  | { all: true }
  /** After the desk booked: these services (in date), and whether one of them has no traveller list. */
  | { all: false; items: number[]; anyWithoutList: boolean };

/**
 * Which travellers of this request a desk person may reveal NOW, or a
 * refusal. Pure: the caller has already checked the person (assertDeskPerson).
 */
export function deskRevealScope(ar: AnyObj, now = new Date()): DeskScope {
  if (!ar?.workflow?.travelDesk?.enabled) {
    throw refuse(403, "NO_TRAVEL_DESK", "This request does not go through your company's travel desk.");
  }
  const status = norm(ar.status);
  const deskState = str(ar?.meta?.travelDesk?.state);
  if (ar?.meta?.revoked || deskState === "WITHDRAWN") throw refuse(409, "WITHDRAWN", "The requester withdrew this request.");
  if (status === "declined" || status === "rejected") throw refuse(409, "DECLINED", "This request was declined.");
  if (norm(ar.adminState) === "cancelled" || /CANCELLED|DECLINED/.test(str(ar.stage).toUpperCase())) {
    throw refuse(409, "CANCELLED", "This request is cancelled.");
  }
  if (status !== "approved") throw refuse(409, "NOT_APPROVED", "Passport details can be shown only after the request is approved.");
  if (waitingAtDesk(ar)) return { all: true };

  const desk = deskBookedItems(ar);
  if (!desk.length) {
    if (deskState === "BOOKED") throw refuse(409, "BOOKER_UNKNOWN", "It is not recorded who booked this request, so its passport details can't be shown.");
    throw refuse(409, "WITH_PLUMTRIPS", "This request is with Plumtrips, so its passport details are not shown to the travel desk.");
  }
  const today = istToday(now);
  const items: AnyObj[] = ar.cartItems;
  const inDate: number[] = [];
  let ended = 0;
  let noDate = 0;
  for (const i of desk) {
    const last = serviceLastDate(items[i]);
    if (!last) noDate++;
    else if (today <= addDays(last, 1)) inDate.push(i);
    else ended++;
  }
  if (!inDate.length) {
    if (ended) throw refuse(409, "TRIP_ENDED", "The trip your travel desk booked has ended, so its passport details are no longer shown.");
    throw refuse(409, "NO_TRIP_DATE", "The services your travel desk booked have no travel date, so their passport details can't be shown.");
  }
  // A service with no traveller list counts for every traveller on the
  // request — as the request drawer treats it (frontend
  // lib/approvalRequestView.ts travellersOf: one list for the whole request).
  const anyWithoutList = inDate.some((i) => !(Array.isArray(items[i]?.meta?.travellers) && items[i].meta.travellers.length));
  return { all: false, items: inDate, anyWithoutList };
}

/** A traveller's stable key: the requester ("self") or a saved profile id; "" for a typed-in traveller. Never a name. */
function stableKey(t: AnyObj): string {
  if (t?.kind === "self") return "self";
  const id = str(t?.travellerId);
  return id ? `id:${id}` : "";
}

/**
 * The row to reveal for the row clicked: the clicked row itself when its
 * service is in scope; else the same traveller (by stable key only — never by
 * name or email) on a service in scope; else a refusal.
 */
export function deskRevealRow(ar: AnyObj, scope: DeskScope, itemIndex: number, travellerIndex: number): { itemIndex: number; travellerIndex: number } {
  const items: AnyObj[] = Array.isArray(ar?.cartItems) ? ar.cartItems : [];
  const t = items[itemIndex]?.meta?.travellers?.[travellerIndex];
  if (!t || typeof t !== "object") throw refuse(404, "NO_TRAVELLER", "That traveller is not on this request.");
  if (scope.all === true) return { itemIndex, travellerIndex };
  // (explicit narrowing — strictNullChecks is off, so the union does not narrow)
  const sc = scope as Extract<DeskScope, { all: false }>;
  if (sc.items.includes(itemIndex) || sc.anyWithoutList) return { itemIndex, travellerIndex };
  const key = stableKey(t);
  if (key) {
    for (const i of sc.items) {
      const j = (items[i]?.meta?.travellers || []).findIndex((x: AnyObj) => x && stableKey(x) === key);
      if (j >= 0) return { itemIndex: i, travellerIndex: j };
    }
  }
  throw refuse(403, "NOT_ON_DESK_SERVICE", "This traveller is only on services sent to Plumtrips, so their passport details are not shown to the travel desk.");
}

/** May the desk still reveal anything on this request (for the "Booked by our desk" list)? */
export function deskRevealOpen(ar: AnyObj, now = new Date()): boolean {
  try {
    deskRevealScope(ar, now);
    return true;
  } catch {
    return false;
  }
}
