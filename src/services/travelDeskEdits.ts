// apps/backend/src/services/travelDeskEdits.ts
//
// §25 A: what the client's travel admin may add when sending a request to
// Plumtrips (workflow option travelDesk.options.edits):
//   note        one note for Plumtrips (≤ 1,000 characters)
//   changes     per service, preference changes (the request form's own
//               preference fields), stored BESIDE the requester's values
//               (meta.deskPreferences) — never over them
//   added       new services (the request form's rules, its travellers),
//               marked meta.addedBy; they count towards completion
//   notNeeded   a service is not needed, with a reason (meta.services[key]
//               NOT_NEEDED) — never deleted; not every service
//
// planDeskEdits validates everything and returns the $set the send applies in
// the same atomic claim, plus a plain summary for the history row and emails.
// Channel-neutral: the in-app dialog and the one-time link send the same input.
import { DecisionError } from "./approvalDecisions.js";
import { checkCartItems, CartItemError } from "./approvalCartItems.js";
import { prepareCartTravellers, TravellerError } from "./approvalTravellers.js";
import { bookingTypeOfRequestItem, serviceName } from "./bookingDocuments.js";
import { itemKeyOf, newItemKey } from "./requestItems.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();

export const MAX_DESK_NOTE = 1000;
export const MAX_DESK_ADDED = 5;

/** Preference fields the travel admin may set, per service type (plus notes on every service). */
export const DESK_PREFERENCE_KEYS: Record<string, string[]> = {
  FLIGHT: ["preferredTime", "preferredAirline", "cabinClass", "directOnly", "flexibleDates"],
  HOTEL: ["hotelType", "starRating", "roomType", "mealPlan", "locationPreference"],
  CAB: ["vehicleType", "flightNumber", "pickupTime", "luggage"],
};
const BOOLEAN_KEYS = new Set(["directOnly", "flexibleDates"]);
export const PREF_LABEL: Record<string, string> = {
  preferredTime: "Preferred time", preferredAirline: "Preferred airline", cabinClass: "Cabin", directOnly: "Direct flights only",
  flexibleDates: "Dates flexible", hotelType: "Hotel type", starRating: "Star rating", roomType: "Room type", mealPlan: "Meal plan",
  locationPreference: "Location preference", vehicleType: "Vehicle", flightNumber: "Flight number", pickupTime: "Pickup time",
  luggage: "Luggage", notes: "Notes",
};

export type DeskEditsInput = {
  note?: string;
  changes?: Array<{ key: string; preferences: Record<string, any> }>;
  added?: any[];
  notNeeded?: Array<{ key: string; reason: string }>;
};

export type DeskChange = { key: string; service: string; kind: "preferences" | "added" | "not_needed" | "client_booked" | "sent"; text: string };

export function hasDeskEdits(input: DeskEditsInput | null | undefined): boolean {
  if (!input) return false;
  return !!(str(input.note) || input.changes?.length || input.added?.length || input.notNeeded?.length);
}

const bad = (code: string, message: string) => new DecisionError(400, code, message);

/** "Flight · BLR → DEL" — names a service in summaries. */
export function serviceText(item: AnyObj): string {
  const m = item?.meta || {};
  const where = m.origin && m.destination ? `${m.origin} → ${m.destination}` : str(m.city?.name ?? m.city) || str(m.destination) || str(item?.title);
  return [serviceName(bookingTypeOfRequestItem(item?.type)), where].filter(Boolean).join(" · ");
}

function prefValue(k: string, v: any): any {
  if (BOOLEAN_KEYS.has(k)) {
    if (typeof v !== "boolean") throw bad("INVALID_PREFERENCE", `${PREF_LABEL[k]}: choose yes or no.`);
    return v;
  }
  const s = str(v);
  const max = k === "notes" ? 1000 : 200;
  if (s.length > max) throw bad("INVALID_PREFERENCE", `${PREF_LABEL[k]}: at most ${max} characters.`);
  return s;
}

/**
 * Validates the travel admin's edits against the request and returns the
 * fields the send sets, and what changed (for the history row and emails).
 * Throws DecisionError 400 with a code naming the problem.
 */
export async function planDeskEdits(
  ar: AnyObj,
  input: DeskEditsInput,
  who: { email: string; name: string },
  now = new Date(),
): Promise<{ set: AnyObj; changes: DeskChange[]; note: string }> {
  if (!ar?.workflow?.travelDesk?.options?.edits) {
    throw bad("EDITS_NOT_ENABLED", "Notes and changes to the services are not turned on for your company. Send it as it is.");
  }
  const note = str(input.note);
  if (note.length > MAX_DESK_NOTE) throw bad("NOTE_TOO_LONG", `The note can be at most ${MAX_DESK_NOTE} characters.`);

  // Every existing service with its key ("i<n>" written for an older request without keys).
  const items: AnyObj[] = (Array.isArray(ar.cartItems) ? ar.cartItems : []).map((it: AnyObj, i: number) => ({ ...it, itemKey: itemKeyOf(it, i) }));
  const byKey = new Map(items.map((it, i) => [it.itemKey, i]));
  const changes: DeskChange[] = [];
  const services: AnyObj = { ...(ar.meta?.services || {}) };
  let cartChanged = false;

  // Preferences, beside the requester's values.
  const seenPref = new Set<string>();
  for (const c of Array.isArray(input.changes) ? input.changes : []) {
    const key = str(c?.key);
    if (!byKey.has(key) || seenPref.has(key)) throw bad("ITEM_NOT_ON_REQUEST", "That service is not on this request.");
    seenPref.add(key);
    const idx = byKey.get(key)!;
    const item = items[idx];
    const type = bookingTypeOfRequestItem(item.type);
    const allowed = new Set([...(DESK_PREFERENCE_KEYS[type === "TRANSFER" ? "CAB" : type] || []), "notes"]);
    const prefs: AnyObj = {};
    for (const [k, v] of Object.entries(c?.preferences || {})) {
      if (!allowed.has(k)) throw bad("INVALID_PREFERENCE", `${serviceName(type)}: "${k}" can't be changed here.`);
      prefs[k] = prefValue(k, v);
    }
    if (!Object.keys(prefs).length) continue;
    // The request form's own rules, on the service as Plumtrips will book it.
    try {
      checkCartItems([{ ...item, meta: { ...(item.meta || {}), ...prefs } }], { now });
    } catch (e) {
      if (e instanceof CartItemError) throw bad(e.code || "INVALID_PREFERENCE", `${serviceText(item)}: ${e.message}`);
      throw e;
    }
    items[idx] = { ...item, meta: { ...(item.meta || {}), deskPreferences: { ...(item.meta?.deskPreferences || {}), ...prefs } } };
    cartChanged = true;
    const text = Object.entries(prefs)
      .map(([k, v]) => (v === true ? PREF_LABEL[k] : v === false ? `${PREF_LABEL[k]}: no` : `${PREF_LABEL[k]}: ${v}`))
      .join(", ");
    changes.push({ key, service: type, kind: "preferences", text: `${serviceText(item)} — ${text}` });
  }

  // Added services: the request form's rules, the requester's travellers.
  const added = Array.isArray(input.added) ? input.added : [];
  if (added.length > MAX_DESK_ADDED) throw bad("TOO_MANY_ADDED", `Add at most ${MAX_DESK_ADDED} services at a time.`);
  if (added.length) {
    let checked: AnyObj[];
    try {
      const clean = added.map((a: AnyObj) => {
        const meta = { ...(a?.meta || {}) };
        delete meta.selection;
        delete meta.optionRef;
        delete meta.deskPreferences;
        delete meta.addedBy;
        // The request's travellers when the travel admin names none (the link page never shows them).
        if (!Array.isArray(meta.travellers) || !meta.travellers.length) {
          const first = items.find((it) => Array.isArray(it.meta?.travellers) && it.meta.travellers.length);
          if (first) meta.travellers = first.meta.travellers;
        }
        return { type: str(a?.type), title: str(a?.title) || undefined, qty: 1, price: 0, meta };
      });
      checked = checkCartItems(
        await prepareCartTravellers({ cartItems: clean, workspaceId: ar.workspaceId, ownerUserId: String(ar.frontlinerId || "") }),
        { now },
      );
    } catch (e) {
      if (e instanceof CartItemError) throw bad(e.code || "INVALID_SERVICE", `Added service: ${e.message}`);
      if (e instanceof TravellerError) throw bad("INVALID_TRAVELLER", `Added service: ${(e as Error).message}`);
      throw e;
    }
    for (const it of checked) {
      const key = newItemKey();
      const item: AnyObj = { ...it, price: 0, itemKey: key, meta: { ...(it.meta || {}), addedBy: { email: who.email, name: who.name, at: now } } };
      items.push(item);
      byKey.set(key, items.length - 1);
      changes.push({ key, service: bookingTypeOfRequestItem(item.type), kind: "added", text: `Added: ${serviceText(item)}` });
    }
    cartChanged = true;
  }

  // Not needed (never deleted), with a reason; something must be left to send.
  const seenNN = new Set<string>();
  for (const n of Array.isArray(input.notNeeded) ? input.notNeeded : []) {
    const key = str(n?.key);
    if (!byKey.has(key) || seenNN.has(key)) throw bad("ITEM_NOT_ON_REQUEST", "That service is not on this request.");
    const reason = str(n?.reason);
    if (reason.length < 3) throw bad("REASON_REQUIRED", "Say why the service is not needed.");
    if (reason.length > 500) throw bad("REASON_TOO_LONG", "The reason can be at most 500 characters.");
    seenNN.add(key);
    const item = items[byKey.get(key)!];
    services[key] = { status: "NOT_NEEDED", reason, by: { email: who.email, name: who.name }, at: now, via: "travel_desk" };
    changes.push({ key, service: bookingTypeOfRequestItem(item.type), kind: "not_needed", text: `Not needed: ${serviceText(item)} — ${reason}` });
  }
  const open = items.filter((it) => str(services[it.itemKey]?.status) !== "NOT_NEEDED" && str(services[it.itemKey]?.status) !== "CLIENT_BOOKED");
  if (!open.length) throw bad("NOTHING_TO_SEND", "Every service is marked not needed — there is nothing to send. Ask the requester to withdraw it instead.");

  const set: AnyObj = {};
  if (cartChanged) set.cartItems = items;
  if (seenNN.size) set["meta.services"] = services;
  if (note) set["meta.travelDesk.note"] = note;
  if (changes.length) set["meta.travelDesk.changes"] = changes;
  return { set, changes, note };
}

/** One line for the history row: "Note: …. Changed: …; Added: …; Not needed: …". */
export function deskEditsSummary(note: string, changes: DeskChange[]): string {
  return [note ? `Note: ${note}` : "", changes.map((c) => c.text).join("; ")].filter(Boolean).join(". ");
}

/* ───────────────────────── §25 B: per-service split ───────────────────────── */

export const MAX_SPLIT_FILES = 10;
export type SplitChoice = { key: string; choice: "booked" | "send" | "not_needed"; reference?: string; reason?: string };

/**
 * Validates a split (workflow option travelDesk.options.split) before any
 * file is stored: every service still open gets exactly one choice — booked
 * by us (a reference), send to Plumtrips, or not needed (a reason) — and each
 * file names a service booked by us (≤ 5 each, ≤ 10 in all). Something must
 * be booked or sent. Returns the choices, normalised, in request order.
 */
export function checkSplit(ar: AnyObj, rawItems: any, fileKeys: string[] = []): SplitChoice[] {
  if (!ar?.workflow?.travelDesk?.options?.split) {
    throw bad("SPLIT_NOT_ENABLED", "Booking some services yourselves and sending the rest is not turned on for your company.");
  }
  const items: AnyObj[] = (Array.isArray(ar.cartItems) ? ar.cartItems : []).map((it: AnyObj, i: number) => ({ ...it, itemKey: itemKeyOf(it, i) }));
  const done = (k: string) => ["NOT_NEEDED", "CLIENT_BOOKED"].includes(str(ar.meta?.services?.[k]?.status));
  const open = items.filter((it) => !done(it.itemKey));
  const given = new Map<string, AnyObj>();
  for (const c of Array.isArray(rawItems) ? rawItems : []) {
    const key = str(c?.key);
    if (!items.some((it) => it.itemKey === key) || done(key) || given.has(key)) throw bad("ITEM_NOT_ON_REQUEST", "That service is not on this request (or is already settled).");
    given.set(key, c);
  }
  const out: SplitChoice[] = [];
  for (const it of open) {
    const c = given.get(it.itemKey);
    const label = serviceText(it);
    if (!c) throw bad("CHOICE_REQUIRED", `${label}: choose booked by us, send to Plumtrips, or not needed.`);
    const choice = str(c.choice);
    if (choice === "booked") {
      const reference = str(c.reference);
      if (!reference) throw bad("REFERENCE_REQUIRED", `${label}: enter the booking reference (PNR or confirmation number).`);
      if (reference.length > 120) throw bad("REFERENCE_TOO_LONG", `${label}: the reference can be at most 120 characters.`);
      out.push({ key: it.itemKey, choice, reference });
    } else if (choice === "not_needed") {
      const reason = str(c.reason);
      if (reason.length < 3) throw bad("REASON_REQUIRED", `${label}: say why it is not needed.`);
      if (reason.length > 500) throw bad("REASON_TOO_LONG", `${label}: the reason can be at most 500 characters.`);
      out.push({ key: it.itemKey, choice, reason });
    } else if (choice === "send") {
      out.push({ key: it.itemKey, choice });
    } else {
      throw bad("CHOICE_REQUIRED", `${label}: choose booked by us, send to Plumtrips, or not needed.`);
    }
  }
  if (!out.some((c) => c.choice !== "not_needed")) {
    throw bad("NOTHING_TO_SEND", "Every service is marked not needed — there is nothing to book. Ask the requester to withdraw it instead.");
  }
  if (fileKeys.length > MAX_SPLIT_FILES) throw bad("TOO_MANY_FILES", `Attach at most ${MAX_SPLIT_FILES} files in all.`);
  const perKey = new Map<string, number>();
  for (const k of fileKeys) {
    if (out.find((c) => c.key === k)?.choice !== "booked") throw bad("FILE_NOT_FOR_BOOKED", "Attach files only to services you booked.");
    perKey.set(k, (perKey.get(k) || 0) + 1);
    if (perKey.get(k)! > 5) throw bad("TOO_MANY_FILES", "Attach at most 5 files per service.");
  }
  return out;
}
