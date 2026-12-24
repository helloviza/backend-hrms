// apps/backend/src/services/requestReveal.ts
//
// The one audited reveal of a traveller's full passport number and DOB on an
// approval request (cartItems[i].meta.travellers[j]). Used by the ops queue's
// "Show" (POST /approvals/admin/requests/:id/passport-reveal) and the client
// travel desk's "Show" (POST /approvals/requests/:id/travel-desk/passport-reveal).
// The caller decides who may ask; this reads the row and writes the audit
// BEFORE answering — no audit row, no values. Only the passport number and the
// DOB: never PAN, Aadhaar or anything from the traveller profile.
import ApprovalRequest from "../models/ApprovalRequest.js";
import { isMaskedIdentityValue } from "../utils/piiMask.js";
import { recordIdentityAccess } from "./identityPiiAccess.js";

type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();

export type RevealResult =
  | { ok: true; passportNumber: string | null; dob: string | null; travellerName: string; entry: AnyObj }
  | { ok: false; status: number; error: string; code: string };

export async function revealRequestTraveller(opts: {
  /** Filter that finds the request for this caller (workspace scope included). */
  filter: AnyObj;
  itemIndex: number;
  travellerIndex: number;
  user: AnyObj;
  /** "TRAVEL_DESK" for the client's desk; absent for the ops queue (today's rows unchanged). */
  via?: "TRAVEL_DESK";
  /** Also write an IdentityAccessLog row (the desk's reveal); both must succeed. */
  accessLog?: { surface: string; workspaceId?: unknown };
}): Promise<RevealResult> {
  const { filter, itemIndex, travellerIndex, user } = opts;
  const doc: any = await ApprovalRequest.findOne(filter).select("cartItems workspaceId").lean();
  if (!doc) return { ok: false, status: 404, error: "Request not found", code: "NOT_FOUND" };

  const t = doc.cartItems?.[itemIndex]?.meta?.travellers?.[travellerIndex];
  const rawPassport = str(t?.passportNumber || t?.passportNo);
  const full = rawPassport && !isMaskedIdentityValue(rawPassport) ? rawPassport : "";
  const rawDob = str(t?.dob);
  const dob = rawDob && !isMaskedIdentityValue(rawDob) ? rawDob : "";
  if (!t || (!full && !dob)) {
    return { ok: false, status: 404, error: "No passport number on this traveller", code: "NOTHING_TO_SHOW" };
  }

  const entry: AnyObj = {
    at: new Date(),
    byUserId: str(user.sub || user._id),
    byEmail: str(user.email).toLowerCase(),
    byName: str(user.name || user.firstName),
    itemIndex,
    travellerIndex,
    travellerName: [t.firstName, t.middleName, t.lastName].map(str).filter(Boolean).join(" "),
    fields: [full ? "passportNumber" : "", dob ? "dob" : ""].filter(Boolean),
    ...(opts.via ? { via: opts.via } : {}),
  };
  // timestamps:false — a reveal must not move "Last update" or the queue order.
  const written = await ApprovalRequest.updateOne(filter, { $push: { passportReveals: entry } }, { timestamps: false });
  if (!written.modifiedCount) return { ok: false, status: 500, error: "Could not record the reveal", code: "AUDIT_FAILED" };

  if (opts.accessLog) {
    const logged = await recordIdentityAccess(
      { userId: entry.byUserId, email: entry.byEmail, isSuperAdmin: false, staffIdentityPii: false, memberId: null, isWorkspaceLeader: false, isSbtBooker: false },
      [
        {
          basis: "AUDITED_REVEAL",
          subjectType: "APPROVAL_REQUEST",
          subjectId: str(doc._id),
          workspaceId: opts.accessLog.workspaceId ?? doc.workspaceId,
          surface: opts.accessLog.surface,
          fields: entry.fields,
          contextId: `item:${itemIndex}/traveller:${travellerIndex}`,
        },
      ],
    );
    if (!logged) return { ok: false, status: 500, error: "Could not record the reveal", code: "AUDIT_FAILED" };
  }
  return { ok: true, passportNumber: full || null, dob: dob || null, travellerName: entry.travellerName, entry };
}
