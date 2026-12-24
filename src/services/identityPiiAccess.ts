// apps/backend/src/services/identityPiiAccess.ts
//
// WHO MAY BE HANDED A TRAVELLER'S FULL PASSPORT NUMBER AND DATE OF BIRTH
// (docs/audits/travel-clearance-readiness-audit.md §4.1 / H4, 2026-12-24).
//
// The one rule every route that returns a traveller's identity applies:
//
//   SELF              the traveller's own claimed record (claimedBy = caller,
//                     or linkedMemberId = the caller's member row).
//   WORKSPACE_LEADER  a Workspace Leader of the session's workspace.
//   SBT_BOOKER        an SBT booker (sbtRole L2 / BOTH) in the session's
//                     company — ONLY when the route is the booking autofill
//                     (purpose "booking"), never on a general read.
//   STAFF_IDENTITY_PII  Plumtrips staff holding the travellerIdentityPII
//                     grant (holdsCapability; SUPERADMIN always passes it).
//
// Everyone else — a plain requester, an approver, a direct SBT booker with
// no sbtRole — gets the passport last-4 masked and the DOB masked.
//
// Every release to someone OTHER than the subject is written to
// IdentityAccessLog first. If that write fails the full value is NOT
// released: the caller gets the masked one.
import CustomerMember from "../models/CustomerMember.js";
import IdentityAccessLog from "../models/IdentityAccessLog.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { isPlatformStaff } from "../middleware/requirePlatformAdmin.js";
import { holdsCapability } from "./capabilityProbe.js";
import { getActiveMembership, isActiveWorkspaceLeader } from "./activeMembership.js";
import { maskTailId, maskDateOfBirth, findMaskedIdentityFields, stripMaskedIdentityFields } from "../utils/piiMask.js";
import logger from "../utils/logger.js";

const log = logger.child({ module: "identity-pii-access" });

export type IdentityPurpose = "view" | "booking";

export type IdentityBasis =
  | "SELF"
  | "WORKSPACE_LEADER"
  | "SBT_BOOKER"
  | "STAFF_IDENTITY_PII"
  | "SUPERADMIN";

export type IdentityViewer = {
  userId: string;
  email: string;
  isSuperAdmin: boolean;
  staffIdentityPii: boolean;
  memberId: string | null;
  isWorkspaceLeader: boolean;
  isSbtBooker: boolean;
};

function str(v: unknown): string {
  return String(v ?? "").trim();
}

function userIdOf(req: any): string {
  return str(req?.user?._id ?? req?.user?.id ?? req?.user?.sub);
}

const SBT_BOOKER_ROLES = new Set(["L2", "BOTH"]);

/**
 * The caller's standing for identity reads in the session's workspace.
 * `member` may be passed when the route already loaded the CustomerMember
 * row (undefined = look it up; null = known to have none).
 */
export async function resolveIdentityViewer(req: any, opts: { member?: any | null } = {}): Promise<IdentityViewer> {
  const userId = userIdOf(req);
  const email = str(req?.user?.email).toLowerCase();
  const superAdmin = isSuperAdmin(req);
  const customerId = str(req?.workspace?.customerId);

  let member: any | null = opts.member === undefined ? null : opts.member;
  if (opts.member === undefined && customerId && email) {
    try {
      member = await CustomerMember.findOne({ customerId, email }).lean();
    } catch {
      member = null;
    }
  }
  const memberActive = !!member && member.isActive !== false;

  let am: Awaited<ReturnType<typeof getActiveMembership>> = null;
  try {
    am = await getActiveMembership(req);
  } catch {
    am = null;
  }
  const amInWorkspace = !!am && !!customerId && str(am.customerId) === customerId;

  let staffIdentityPii = superAdmin;
  // The grant counts only for Plumtrips staff: a client user who holds
  // travellerIdentityPII in UserPermission must not read every traveller
  // in full through it (an approver, say). Leaders have their own basis.
  if (!staffIdentityPii && isPlatformStaff(req)) {
    try {
      staffIdentityPii = await holdsCapability(req, "travellerIdentityPII");
    } catch {
      staffIdentityPii = false;
    }
  }

  return {
    userId,
    email,
    isSuperAdmin: superAdmin,
    staffIdentityPii,
    memberId: memberActive ? str(member._id) : null,
    isWorkspaceLeader:
      (memberActive && str(member.role).toUpperCase() === "WORKSPACE_LEADER") ||
      (amInWorkspace && isActiveWorkspaceLeader(am)),
    isSbtBooker: amInWorkspace && SBT_BOOKER_ROLES.has(str(am?.flags?.sbtRole).toUpperCase()),
  };
}

/** Is this record the viewer's own (claimed by them, or linked to their member row)? */
export function isOwnTravellerRecord(viewer: IdentityViewer, subject: any): boolean {
  if (!subject) return false;
  if (viewer.userId && subject.claimedBy && str(subject.claimedBy) === viewer.userId) return true;
  if (viewer.memberId && subject.linkedMemberId && str(subject.linkedMemberId) === viewer.memberId) return true;
  return false;
}

/**
 * Why the viewer may have this subject's full identity, or null when they
 * may not. `subject` is a TravellerProfile-shaped object (claimedBy /
 * linkedMemberId); pass null for a subject that is not a profile (an SBT
 * booking passenger, a consumer), which can never be SELF here.
 */
export function identityBasisFor(
  viewer: IdentityViewer,
  subject: any | null,
  purpose: IdentityPurpose = "view",
): IdentityBasis | null {
  if (subject && isOwnTravellerRecord(viewer, subject)) return "SELF";
  if (viewer.isSuperAdmin) return "SUPERADMIN";
  if (viewer.staffIdentityPii) return "STAFF_IDENTITY_PII";
  if (viewer.isWorkspaceLeader) return "WORKSPACE_LEADER";
  if (purpose === "booking" && viewer.isSbtBooker) return "SBT_BOOKER";
  return null;
}

export type IdentityAccessEntry = {
  basis: Exclude<IdentityBasis, "SELF"> | "AUDITED_REVEAL";
  subjectType: "TRAVELLER_PROFILE" | "CONSUMER_PROFILE" | "SBT_FLIGHT_BOOKING" | "MANUAL_BOOKING" | "APPROVAL_REQUEST";
  subjectId: string;
  workspaceId?: unknown;
  surface: string;
  fields: string[];
  contextId?: string | null;
};

/**
 * Writes the access rows. Resolves true only when every row was stored —
 * the caller must release the full values ONLY on true.
 */
export async function recordIdentityAccess(viewer: IdentityViewer, entries: IdentityAccessEntry[]): Promise<boolean> {
  if (!entries.length) return true;
  if (!viewer.userId) return false;
  try {
    await IdentityAccessLog.insertMany(
      entries.map((e) => ({
        actorUserId: viewer.userId,
        actorEmail: viewer.email || undefined,
        basis: e.basis,
        subjectType: e.subjectType,
        subjectId: e.subjectId,
        workspaceId: e.workspaceId || null,
        surface: e.surface,
        fields: e.fields,
        contextId: e.contextId ?? null,
      })),
      { ordered: true },
    );
    return true;
  } catch (err: any) {
    // Never the values: the error message of an insert holds none, but the
    // entries are kept out of the log line all the same.
    log.error("identity access log write failed — full values withheld", {
      surface: entries[0]?.surface,
      count: entries.length,
      error: err?.message,
    });
    return false;
  }
}

/**
 * A TravellerProfile-shaped object with its passport number, DOB, PAN and
 * Aadhaar masked (pan / aadhaar are { number, docId } on the profile; flat
 * panNumber / aadhaarNumber on some shapes).
 */
export function withholdTravellerIdentity<T extends Record<string, any>>(t: T): T {
  if (!t || typeof t !== "object") return t;
  const out: any = { ...t };
  if ("passportNo" in out) out.passportNo = maskTailId(out.passportNo) ?? out.passportNo;
  if ("dob" in out) out.dob = maskDateOfBirth(out.dob);
  for (const k of ["pan", "aadhaar"]) {
    const v = out[k];
    if (v && typeof v === "object" && v.number) out[k] = { ...(v.toObject?.() ?? v), number: maskTailId(v.number) };
    else if (typeof v === "string" && v) out[k] = maskTailId(v);
  }
  for (const k of ["panNumber", "aadhaarNumber"]) if (typeof out[k] === "string" && out[k]) out[k] = maskTailId(out[k]);
  return out;
}

/** Names (never values) of the identity fields present on a traveller-shaped record. */
export function identityFieldNames(t: any): string[] {
  return [
    t?.passportNo ? "passportNo" : "",
    t?.dob ? "dob" : "",
    t?.pan?.number || (typeof t?.pan === "string" && t.pan) ? "pan" : "",
    t?.aadhaar?.number || (typeof t?.aadhaar === "string" && t.aadhaar) ? "aadhaar" : "",
  ].filter(Boolean);
}

/** Is there a PAN / Aadhaar number on this record (either shape)? */
export function hasIdNumbers(t: any): boolean {
  return !!(t?.pan?.number || t?.aadhaar?.number || (typeof t?.pan === "string" && t.pan) || (typeof t?.aadhaar === "string" && t.aadhaar));
}

/* ─────────────────────────────────────────────────────────────────────
 * A MASK IS NEVER SENT ON (2026-12-24, Travel Clearance step 1 part 2)
 *
 * The masks above go to clients. One can come straight back: an open tab
 * autofilled before this rule, or a form re-posting what it was shown. Such
 * a payload must never reach a supplier (TBO / Bonton would book a passenger
 * with passport "****4567"), a payment, or the database. Refused with 400
 * and the field paths (never the values), before anything else runs.
 * ───────────────────────────────────────────────────────────────────── */
export const MASKED_IDENTITY_CODE = "MASKED_IDENTITY_NOT_ACCEPTED";
export const MASKED_IDENTITY_MESSAGE =
  "A passport number, date of birth or PAN on this booking is hidden (shown like ****4567), so it can't be used. " +
  "Enter the full value. If this page was open before an update, reload it. Nothing has been charged.";

/** The refusal body for a payload carrying masks, or null when it has none. */
export function maskedIdentityRefusal(payload: unknown): { error: string; code: string; fields: string[] } | null {
  const fields = findMaskedIdentityFields(payload);
  return fields.length ? { error: MASKED_IDENTITY_MESSAGE, code: MASKED_IDENTITY_CODE, fields } : null;
}

/** A save of a booking the supplier has ALREADY made (flights / hotels POST /bookings/save). */
export function isBookedSavePath(path: string): boolean {
  return /\/bookings\/save\/?$/.test(String(path || "").split("?")[0]);
}

/**
 * A booking the supplier has already booked or ticketed is ALWAYS saved: a
 * hidden passenger value is removed from what is stored (never sent on, never
 * stored as a mask), and ops are told which fields to check. Returns the
 * removed paths (never values).
 */
export function removeMaskedIdentityForSave(body: unknown): string[] {
  return body && typeof body === "object" ? stripMaskedIdentityFields(body) : [];
}

/**
 * Express middleware: refuses a write whose body carries a masked identity
 * value. Mounted ahead of every route of the SBT routers, so it runs before
 * the payment gate, the checkout, and every supplier call. The one exception
 * is the save of an already-made booking: never refused (a real ticket must
 * be recorded) — the hidden values are removed and ops are flagged.
 */
export function refuseMaskedIdentityBody(req: any, res: any, next: any) {
  const m = String(req?.method || "").toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return next();
  const path = String(req?.originalUrl || req?.url || "");
  if (isBookedSavePath(path)) {
    const removed = removeMaskedIdentityForSave(req?.body);
    if (removed.length) {
      log.warn("booked save: hidden identity fields removed before saving", { path: path.split("?")[0], fields: removed });
      const product = /\/hotels\//.test(path) ? "HOTEL" : "FLIGHT";
      const json = res.json.bind(res);
      res.json = (body: any) => {
        const out = json(body);
        const doc = body?.booking;
        if (doc?._id) {
          void import("./sbtFlightRefundLedger.js")
            .then(({ alertOpsFor }) =>
              alertOpsFor(doc, "Booking saved with a hidden passenger detail removed", [
                "The supplier booking is saved. These passenger fields arrived masked (shown like ****4567) and were NOT stored:",
                ...removed.map((f) => `- ${f}`),
                "Check the passenger's passport / date of birth / PAN with the traveller and the supplier.",
              ], product as any),
            )
            .catch(() => {});
        }
        return out;
      };
    }
    return next();
  }
  const refusal = maskedIdentityRefusal(req?.body);
  if (!refusal) return next();
  log.warn("masked identity refused before supplier / payment", {
    path: String(req?.originalUrl || req?.url || "").split("?")[0],
    userId: userIdOf(req) || null,
    fields: refusal.fields,
  });
  return res.status(400).json(refusal);
}

/**
 * The common case: decide, log when it is someone else's record, and return
 * either the record untouched or with the identity masked.
 */
export async function releaseTravellerIdentity<T extends Record<string, any>>(
  viewer: IdentityViewer,
  traveller: T,
  ctx: { surface: string; purpose?: IdentityPurpose; workspaceId?: unknown; contextId?: string | null },
): Promise<{ traveller: T; withheld: boolean; basis: IdentityBasis | null }> {
  const hasIdentity = !!(traveller?.passportNo || traveller?.dob || hasIdNumbers(traveller));
  const basis = identityBasisFor(viewer, traveller, ctx.purpose ?? "view");
  if (!basis) return { traveller: withholdTravellerIdentity(traveller), withheld: hasIdentity, basis: null };
  if (basis === "SELF" || !hasIdentity) return { traveller, withheld: false, basis };
  const ok = await recordIdentityAccess(viewer, [
    {
      basis,
      subjectType: "TRAVELLER_PROFILE",
      subjectId: str(traveller._id),
      workspaceId: ctx.workspaceId ?? traveller.workspaceId,
      surface: ctx.surface,
      fields: identityFieldNames(traveller),
      contextId: ctx.contextId ?? null,
    },
  ]);
  if (!ok) return { traveller: withholdTravellerIdentity(traveller), withheld: true, basis: null };
  return { traveller, withheld: false, basis };
}
