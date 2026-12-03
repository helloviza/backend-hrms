// apps/backend/src/routes/actionLinks.ts
//
// PUBLIC (no login) one-time action links — mounted at /api/public/action-links.
// Today: the travel desk email (travel_desk_pending), "Send to Plumtrips" and
// "Booked by us". The token is server-side (services/actionTokens.ts): one
// request, one step, one login, its allowed actions; single use; expires.
//
//   GET  /:token  — what the page shows. READ-ONLY: opening a link (or an
//                   email scanner fetching it) never changes anything.
//   POST /:token  — { action: "send" | "booked", reference, files[] }
//                   (multipart for files) — through the one action service,
//                   exactly as the in-app buttons, as the link's login.
//
// Responses are price-free and carry no other person's contact details.
import { Router } from "express";
import ApprovalRequest from "../models/ApprovalRequest.js";
import { setNoStore, stripPriceText } from "./approvals.security.js";
import { pickTripSummary } from "./approvals.email.js";
import { performRequestAction, DecisionError, type RequestAction } from "../services/requestActions.js";
import { ActionTokenError, claimActionToken, loadActionToken, releaseActionToken, DESK_STEP, tokenAllows } from "../services/actionTokens.js";
import { CLIENT_DESK, isDeskAdmin } from "../services/travelDeskPhase.js";
import { deskSplitUploadMiddleware, storeDeskFiles, splitBody } from "../services/travelDeskUploads.js";
import { checkSplit } from "../services/travelDeskEdits.js";
import { MAX_DESK_FILES } from "../services/travelDeskPhase.js";
import { actorName } from "../services/actorNames.js";
import { bookingTypeOfRequestItem, serviceName } from "../services/bookingDocuments.js";
import { DESK_PREFERENCE_KEYS } from "../services/travelDeskEdits.js";
import { itemKeyOf } from "../services/requestItems.js";

/** "Flight · BLR → DEL · 2027-02-10" — a service, no prices. */
function serviceLabelOf(it: AnyObj): string {
  const m = it?.meta || {};
  const where = m.origin && m.destination ? `${m.origin} → ${m.destination}` : String(m.city?.name ?? m.city ?? m.destination ?? it?.title ?? "").trim();
  const when = String(m.departDate || m.checkIn || m.pickupDate || m.travelDate || "").trim();
  return [serviceName(bookingTypeOfRequestItem(it?.type)), where, when].filter(Boolean).join(" · ");
}

const router = Router();
type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();

const INTENTS: Record<string, RequestAction> = { send: "travel_desk_send", booked: "travel_desk_booked", split: "travel_desk_split" };

function travellerNames(cartItems: any[]): string[] {
  const trs = Array.isArray(cartItems?.[0]?.meta?.travellers) ? cartItems[0].meta.travellers : [];
  return trs.map((t: any) => [t?.firstName, t?.lastName].map(str).filter(Boolean).join(" ")).filter(Boolean);
}

/** §25 A: the travel admin's edits (JSON body; the service validates them). */
function deskEditsOfBody(b: AnyObj) {
  return {
    note: typeof b?.note === "string" ? b.note : undefined,
    changes: Array.isArray(b?.changes) ? b.changes : undefined,
    added: Array.isArray(b?.added) ? b.added : undefined,
    notNeeded: Array.isArray(b?.notNeeded) ? b.notNeeded : undefined,
  };
}

function sendError(res: any, e: any) {
  if (e instanceof ActionTokenError || e instanceof DecisionError) {
    return res.status(e.status).json({ ok: false, error: e.message, code: e.code });
  }
  return res.status(500).json({ ok: false, error: "Something went wrong. Open Plumbox to act on the request." });
}

/** OPEN: you may act · USED: this link was used · EXPIRED · SENT / BOOKED / WITHDRAWN: the desk phase is over · NOT_ALLOWED */
function deskState(ar: AnyObj, tok: AnyObj): string {
  if (tok.usedAt) return "USED";
  const phase = str(ar?.meta?.travelDesk?.state);
  if (phase === "SENT" || phase === "BOOKED" || phase === "WITHDRAWN") return phase;
  if (new Date(tok.expiresAt).getTime() <= Date.now()) return "EXPIRED";
  if (str(ar.adminState) !== CLIENT_DESK || !isDeskAdmin(ar, tok.email)) return "NOT_ALLOWED";
  return "OPEN";
}

router.get("/:token", async (req, res) => {
  setNoStore(res);
  try {
    const tok: any = await loadActionToken(req.params.token, { allowUsed: true });
    const ar: any = await ApprovalRequest.findOne({ _id: tok.requestId }).lean().exec();
    if (!ar) return res.status(404).json({ ok: false, error: "Request not found", code: "NOT_FOUND" });
    const state = tok.step === DESK_STEP ? deskState(ar, tok) : "NOT_ALLOWED";
    const td = ar.meta?.travelDesk || {};
    return res.json({
      ok: true,
      link: {
        kind: "travel_desk",
        ticketId: str(ar.ticketId) || String(ar._id).slice(-6).toUpperCase(),
        requesterName: str(ar.frontlinerName) || "Requester",
        customerName: str(ar.customerName) || undefined,
        tripSummary: stripPriceText(pickTripSummary(ar.cartItems || []).seg),
        travellers: travellerNames(ar.cartItems || []),
        state,
        // Who ended the desk phase — a name only.
        doneBy: state === "SENT" || state === "BOOKED" ? str(td.by?.name || td.bookedBy?.name) || undefined : undefined,
        reference: state === "BOOKED" ? str(td.reference) || undefined : undefined,
        actions:
          state === "OPEN"
            ? Object.keys(INTENTS).filter((k) => tokenAllows(tok.actions, INTENTS[k]) && (k !== "split" || !!ar.workflow?.travelDesk?.options?.split))
            : [],
        // §25 B: per service — booked by us / send / not needed.
        split: !!ar.workflow?.travelDesk?.options?.split,
        // §25 A: with the edits option, the send form lists each service (price-free) and its preferences.
        edits: !!ar.workflow?.travelDesk?.options?.edits,
        services: (Array.isArray(ar.cartItems) ? ar.cartItems : []).map((it: AnyObj, i: number) => {
          const type = bookingTypeOfRequestItem(it?.type);
          const keys = [...(DESK_PREFERENCE_KEYS[type === "TRANSFER" ? "CAB" : type] || []), "notes"];
          const m = { ...(it?.meta || {}), ...(it?.meta?.deskPreferences || {}) };
          return {
            key: itemKeyOf(it, i),
            type,
            label: stripPriceText(serviceLabelOf(it)),
            preferences: Object.fromEntries(keys.filter((k) => m[k] !== undefined && m[k] !== "").map((k) => [k, typeof m[k] === "boolean" ? m[k] : stripPriceText(String(m[k]))])),
            notNeeded: String(ar.meta?.services?.[itemKeyOf(it, i)]?.status || "") === "NOT_NEEDED",
          };
        }),
      },
    });
  } catch (e) {
    return sendError(res, e);
  }
});

router.post("/:token", deskSplitUploadMiddleware, async (req: AnyObj, res) => {
  setNoStore(res);
  const token = str(req.params.token);
  let claimed = false;
  try {
    const action = INTENTS[str(req.body?.action).toLowerCase()];
    if (!action) return res.status(400).json({ ok: false, error: "Invalid action", code: "INVALID_ACTION" });
    const tok: any = await loadActionToken(token);
    if (!tokenAllows(tok.actions, action)) return res.status(400).json({ ok: false, error: "This link cannot do that.", code: "ACTION_NOT_ALLOWED" });
    const ar: any = await ApprovalRequest.findOne({ _id: tok.requestId }).lean().exec();
    if (!ar) return res.status(404).json({ ok: false, error: "Request not found", code: "NOT_FOUND" });

    const actor = {
      email: tok.email,
      userId: tok.userId || undefined,
      name: (await actorName({ email: tok.email, sub: tok.userId })) || undefined,
      via: "email" as const,
    };
    const reference = str(req.body?.reference);
    const base = { requestId: String(ar._id), workspaceId: ar.workspaceId, action, actor };

    const uploads = Array.isArray(req.files) ? (req.files as any[]) : [];
    // Refuse before storing any file or spending the link: the action's own checks.
    if (action === "travel_desk_booked" && uploads.length > MAX_DESK_FILES) {
      return res.status(400).json({ ok: false, error: `Attach at most ${MAX_DESK_FILES} files.`, code: "TOO_MANY_FILES" });
    }
    if (action === "travel_desk_booked" && (!reference || !isDeskAdmin(ar, tok.email) || str(ar.adminState) !== CLIENT_DESK)) {
      await performRequestAction({ ...base, input: { reference } });
    }
    const split = action === "travel_desk_split" ? splitBody(req.body) : null;
    if (action === "travel_desk_split") {
      if (!split || split.fileKeys.length !== uploads.length) return res.status(400).json({ ok: false, error: "The choices could not be read", code: "INVALID_SPLIT" });
      if (!isDeskAdmin(ar, tok.email) || str(ar.adminState) !== CLIENT_DESK) await performRequestAction({ ...base, input: { split: { items: split.items } } });
      checkSplit(ar, split.items, split.fileKeys);
    }
    await claimActionToken(token, action);
    claimed = true;
    const files = action === "travel_desk_send" ? [] : await storeDeskFiles(ar, uploads, tok.userId);
    const desk = action === "travel_desk_send" ? deskEditsOfBody(req.body) : undefined;
    const input =
      action === "travel_desk_booked"
        ? { reference, files }
        : action === "travel_desk_split"
        ? { split: { items: split!.items, note: split!.note, files: files.map((f, i) => ({ ...f, key: split!.fileKeys[i] })) } }
        : { desk };
    const out = await performRequestAction({ ...base, input });
    return res.json({ ok: true, message: out.message || "Done." });
  } catch (e) {
    // Refused (or failed): nothing happened, so the link still works.
    if (claimed) await releaseActionToken(token).catch(() => {});
    return sendError(res, e);
  }
});

export default router;
