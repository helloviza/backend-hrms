// apps/backend/src/services/approvalTravellers.ts
//
// Travellers on an approval request (Flow 2 / Flow 3), cartItems[].meta.travellers.
//
//   kind "self"   — the request owner. ALWAYS rebuilt here from the owner's own
//                   profile (the TravellerProfile they have claimed, the record
//                   /profile/customer?tab=my-profile edits). Whatever the client
//                   sent for it is discarded; only the fact that self is included
//                   is taken from the request.
//   kind "manual" — typed on the form for this request only. Stored on the
//                   request and nowhere else: nothing here writes to
//                   TravellerProfile, CustomerMember, User or any other
//                   collection, and the company travellers list is never read.
//
// fillSelfTravellerGaps (audit §27) is the one write: the request form's
// inline fields for what the owner's OWN profile is missing (date of birth,
// nationality, passport number and expiry, phone). It fills empty fields
// only, on the profile claimed by the caller, never anyone else's.
//
// The only TravellerProfile read is resolveMyTravellerProfiles — claimedBy ===
// the owner — the same strict resolve the My Profile tab uses.

import crypto from "crypto";
import TravellerProfile from "../models/TravellerProfile.js";
import { resolveMyTravellerProfiles } from "./travellerIdentity.service.js";
import { maskTailId, isMaskedIdentityValue } from "../utils/piiMask.js";
import { normaliseToIso2 } from "../utils/countryCodes.js";

export type TravellerKind = "self" | "manual";

export type RequestTraveller = {
  travellerId: string;
  kind: TravellerKind;
  firstName: string;
  middleName?: string;
  lastName: string;
  dob?: string;
  gender?: string;
  nationality?: string;
  passportNumber?: string;
  passportExpiry?: string;
  phone?: string;
  email?: string;
};

export class TravellerError extends Error {
  status = 400;
  constructor(public code: string, message: string, public missing?: string[]) {
    super(message);
  }
}

const SELF_ALWAYS = ["firstName", "lastName", "dob"] as const;
const INTERNATIONAL = ["passportNumber", "passportExpiry", "nationality"] as const;

function str(v: any, max = 120): string {
  return String(v ?? "").trim().slice(0, max);
}

function isMasked(v: string) {
  return v.includes("*");
}

export type SelfTravellerResult = {
  /** ok = exactly one claimed profile; none / duplicate_claims = nothing usable. */
  status: "ok" | "none" | "duplicate_claims";
  traveller: RequestTraveller | null;
  /** Missing for any trip (name + DOB). */
  missing: string[];
  /** Additionally missing for an international trip. */
  missingInternational: string[];
};

export async function loadSelfTraveller(workspaceId: any, userId: string): Promise<SelfTravellerResult> {
  const empty = { traveller: null, missing: [...SELF_ALWAYS], missingInternational: [...INTERNATIONAL] };
  if (!workspaceId || !userId) return { status: "none", ...empty };

  const resolved = await resolveMyTravellerProfiles(workspaceId, userId);
  // ResolveMeResult does not narrow here (strictNullChecks is off).
  if (!resolved.resolved) return { status: (resolved as any).reason, ...empty };

  const p: any = await TravellerProfile.findOne({ _id: (resolved as any).traveller.id, workspaceId })
    .select("firstName middleName lastName dob gender nationality passportNo passportExpiry mobile mobileCountryCode email")
    .lean();
  if (!p) return { status: "none", ...empty };

  const traveller: RequestTraveller = {
    travellerId: `self-${String(p._id)}`,
    kind: "self",
    firstName: str(p.firstName),
    middleName: str(p.middleName) || undefined,
    lastName: str(p.lastName),
    dob: str(p.dob) || undefined,
    gender: str(p.gender) || undefined,
    nationality: str(p.nationality) || undefined,
    passportNumber: str(p.passportNo) || undefined,
    passportExpiry: str(p.passportExpiry) || undefined,
    phone: [str(p.mobileCountryCode), str(p.mobile)].filter(Boolean).join(" ") || undefined,
    email: str(p.email) || undefined,
  };
  return {
    status: "ok",
    traveller,
    missing: SELF_ALWAYS.filter((k) => !(traveller as any)[k]),
    missingInternational: INTERNATIONAL.filter((k) => !(traveller as any)[k]),
  };
}

/**
 * The fields the self-traveller check can ask for (approvalItemRules
 * travellerIssues): date of birth (flights, hotels, visas, cabs), nationality,
 * passport number and expiry (international), phone (eSIM, when there is no
 * email). First and last name are required on every profile, so never missing.
 */
export const SELF_FILLABLE_FIELDS = ["dob", "nationality", "passportNumber", "passportExpiry", "phone"] as const;
export type SelfFillableField = (typeof SELF_FILLABLE_FIELDS)[number];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
function validIsoDate(v: string): boolean {
  if (!ISO_DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/**
 * Fill what the caller's OWN profile is missing, from the request form
 * (audit §27). Only empty fields are written — a value already on the profile
 * is kept (changing it is My Profile's job, with its own rules). Only the
 * profile claimed by this login is ever touched.
 *
 * Returns the fields written. Throws TravellerError: 409 SELF_PROFILE_NONE /
 * SELF_PROFILE_DUPLICATE when there is no single own profile, 400
 * SELF_FILL_INVALID naming the field when a value is not usable.
 */
export async function fillSelfTravellerGaps(
  workspaceId: any,
  userId: string,
  input: Record<string, any>,
  today: string,
): Promise<{ filled: SelfFillableField[] }> {
  const resolved: any = workspaceId && userId ? await resolveMyTravellerProfiles(workspaceId, userId) : { resolved: false, reason: "none" };
  if (!resolved.resolved) {
    const e = new TravellerError(
      resolved.reason === "duplicate_claims" ? "SELF_PROFILE_DUPLICATE" : "SELF_PROFILE_NONE",
      resolved.reason === "duplicate_claims"
        ? "More than one traveller profile is linked to your login. Ask your workspace leader to fix this."
        : "Your traveller profile isn't set up yet. Set it up in My Profile.",
    );
    e.status = 409;
    throw e;
  }
  const p: any = await TravellerProfile.findOne({ _id: resolved.traveller.id, workspaceId, claimedBy: userId })
    .select("dob nationality passportNo passportExpiry mobile mobileCountryCode email")
    .lean();
  if (!p) {
    const e = new TravellerError("SELF_PROFILE_NONE", "Your traveller profile isn't set up yet. Set it up in My Profile.");
    e.status = 409;
    throw e;
  }

  const bad = (field: string, message: string) => new TravellerError("SELF_FILL_INVALID", message, [field]);
  const set: Record<string, any> = {};
  const filled: SelfFillableField[] = [];
  const given = (k: SelfFillableField) => str(input?.[k], 60);

  const dob = given("dob");
  if (dob && !str(p.dob)) {
    if (!validIsoDate(dob) || dob < "1900-01-01" || dob > today) throw bad("dob", "Enter a valid date of birth.");
    set.dob = dob;
    filled.push("dob");
  }
  const nationality = given("nationality");
  if (nationality && !str(p.nationality)) {
    const iso2 = normaliseToIso2(nationality);
    if (!iso2) throw bad("nationality", "Choose your nationality from the list.");
    set.nationality = iso2;
    filled.push("nationality");
  }
  const passport = given("passportNumber").toUpperCase().replace(/\s+/g, "");
  if (passport && !str(p.passportNo)) {
    if (!/^[A-Z0-9]{5,20}$/.test(passport)) throw bad("passportNumber", "Enter the passport number as printed (letters and digits).");
    set.passportNo = passport;
    filled.push("passportNumber");
  }
  const expiry = given("passportExpiry");
  if (expiry && !str(p.passportExpiry)) {
    if (!validIsoDate(expiry)) throw bad("passportExpiry", "Enter a valid passport expiry date.");
    set.passportExpiry = expiry;
    filled.push("passportExpiry");
  }
  const phone = given("phone");
  if (phone && !str(p.mobile)) {
    const m = phone.match(/^\s*(\+\d{1,4})?[\s-]*([\d\s-]{6,20})\s*$/);
    const digits = m ? m[2].replace(/\D/g, "") : "";
    if (!m || digits.length < 6 || digits.length > 15) throw bad("phone", "Enter a valid phone number.");
    set.mobile = digits;
    if (m[1] && !str(p.mobileCountryCode)) set.mobileCountryCode = m[1];
    filled.push("phone");
  }

  if (filled.length) {
    // Conditional on the link still being this caller's: a profile re-linked
    // meanwhile is not written.
    await TravellerProfile.updateOne({ _id: p._id, workspaceId, claimedBy: userId }, { $set: { ...set, updatedBy: userId } });
  }
  return { filled };
}

/** Every passport stored on these cart items, for restoring masked round-trips. */
function storedTravellers(existingCartItems: any[]): any[] {
  const out: any[] = [];
  for (const it of Array.isArray(existingCartItems) ? existingCartItems : []) {
    const trs = it?.meta?.travellers;
    if (Array.isArray(trs)) out.push(...trs.filter((t: any) => t && typeof t === "object"));
  }
  return out;
}

/**
 * Customers get passports back masked, so an edit sends "****4567" for an
 * unchanged passport. Put the stored number back: same travellerId first, then
 * (requests saved before travellerId existed) same name with the same mask.
 */
function restorePassport(incoming: string, t: any, stored: any[]): string {
  if (!isMasked(incoming)) return incoming;
  const sameMask = (s: any) => {
    const v = str(s?.passportNumber);
    return v && !isMasked(v) && maskTailId(v) === incoming;
  };
  const byId = t.travellerId ? stored.find((s) => str(s.travellerId) === t.travellerId && sameMask(s)) : null;
  const byName =
    byId ||
    stored.find(
      (s) =>
        str(s.firstName).toLowerCase() === t.firstName.toLowerCase() &&
        str(s.lastName).toLowerCase() === t.lastName.toLowerCase() &&
        sameMask(s),
    );
  if (byName) return str(byName.passportNumber);
  throw new TravellerError(
    "PASSPORT_REENTER",
    `Traveller ${t.firstName} ${t.lastName}: please re-enter the full passport number.`,
  );
}

/**
 * Staff payloads carry the DOB masked ("••••-••-••", utils/piiMask.ts), so an
 * edit can send the mask back for an unchanged DOB. Put the stored one back
 * by its stable travellerId only; without one certain match the edit is
 * refused (DOB_REENTER) — a mask is never stored and never silently dropped.
 */
function restoreDob(t: any, stored: any[], idFromClient: boolean): string {
  // By the traveller's stable id ONLY — never by list position or name: two
  // travellers can share a name, and a renamed one is still the same person.
  // The id must be one the client sent back (a new id matches nothing), and
  // the stored travellers carrying it must agree on one real DOB.
  const matches = idFromClient
    ? stored.filter((s) => str(s.travellerId) === t.travellerId && str(s?.dob) && !isMaskedIdentityValue(str(s.dob)))
    : [];
  // The same traveller sits on several items (flight + hotel): one distinct DOB.
  const dobs = [...new Set(matches.map((m) => str(m.dob)))];
  if (dobs.length === 1) return dobs[0];
  throw new TravellerError(
    "DOB_REENTER",
    `Traveller ${str(t.firstName)} ${str(t.lastName)}: please re-enter the full date of birth.`,
  );
}

/** Same person (name + DOB + passport) on several items of one request → one id. */
function personKey(raw: any) {
  return [raw?.firstName, raw?.lastName, raw?.dob, raw?.passportNumber ?? raw?.passportNo].map((v) => str(v).toLowerCase()).join("|");
}

function manualTraveller(raw: any, stored: any[], ids: Map<string, string> = new Map()): RequestTraveller {
  const idIn = str(raw?.travellerId, 64);
  const key = personKey(raw);
  const id = /^m-[a-f0-9]{16}$/.test(idIn) ? idIn : ids.get(key) || `m-${crypto.randomBytes(8).toString("hex")}`;
  if (!ids.has(key)) ids.set(key, id);
  const t: RequestTraveller = {
    travellerId: id,
    kind: "manual",
    firstName: str(raw?.firstName),
    middleName: str(raw?.middleName) || undefined,
    lastName: str(raw?.lastName),
    dob: str(raw?.dob, 10) || undefined,
    gender: str(raw?.gender, 20) || undefined,
    nationality: str(raw?.nationality, 60) || undefined,
    passportNumber: str(raw?.passportNumber ?? raw?.passportNo, 20).toUpperCase() || undefined,
    passportExpiry: str(raw?.passportExpiry, 10) || undefined,
    phone: str(raw?.phone ?? raw?.mobile, 30) || undefined,
    email: str(raw?.email, 120).toLowerCase() || undefined,
  };
  if (t.passportNumber) t.passportNumber = restorePassport(t.passportNumber, t, stored);
  if (t.dob && isMaskedIdentityValue(t.dob)) t.dob = restoreDob(t, stored, idIn === id);
  return t;
}

/**
 * Rebuilds meta.travellers on every cart item: self (from the owner's profile)
 * when the client marked it included, then the manual travellers. Which
 * fields each service needs, and whether a traveller is needed at all, is
 * checked afterwards per item (approvalCartItems.checkCartItems), so a forex,
 * eSIM, holiday or MICE item isn't held to flight rules.
 */
export async function prepareCartTravellers(opts: {
  cartItems: any[];
  workspaceId: any;
  ownerUserId: string;
  existingCartItems?: any[];
}): Promise<any[]> {
  const stored = storedTravellers(opts.existingCartItems || []);
  let self: SelfTravellerResult | null = null;
  const ids = new Map<string, string>();

  const out: any[] = [];
  for (const item of opts.cartItems) {
    const meta = item?.meta && typeof item.meta === "object" ? item.meta : {};
    const incoming: any[] = Array.isArray(meta.travellers) ? meta.travellers.filter((t: any) => t && typeof t === "object") : [];
    const includeSelf = incoming.some((t) => t.kind === "self");

    const travellers: RequestTraveller[] = [];
    if (includeSelf) {
      self = self || (await loadSelfTraveller(opts.workspaceId, opts.ownerUserId));
      if (self.status === "duplicate_claims") {
        throw new TravellerError(
          "SELF_PROFILE_DUPLICATE",
          "More than one traveller profile is linked to your login. Fix this in My Profile, or untick yourself.",
        );
      }
      // No profile yet: an empty self, which the item rules report as
      // "Complete your profile" for the services that need one.
      travellers.push(self.traveller ? { ...self.traveller } : { travellerId: "self", kind: "self", firstName: "", lastName: "" });
    }

    for (const raw of incoming.filter((t) => t.kind !== "self")) travellers.push(manualTraveller(raw, stored, ids));

    out.push({ ...item, meta: { ...meta, travellers } });
  }
  return out;
}
