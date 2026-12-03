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
import { ActionTokenError, claimActionToken, loadActionToken, releaseActionToken, DESK_STEP } from "../services/actionTokens.js";
import { CLIENT_DESK, isDeskAdmin } from "../services/travelDeskPhase.js";
import { deskUploadMiddleware, storeDeskFiles } from "../services/travelDeskUploads.js";
import { actorName } from "../services/actorNames.js";

const router = Router();
type AnyObj = Record<string, any>;
const str = (v: any) => String(v ?? "").trim();

const INTENTS: Record<string, RequestAction> = { send: "travel_desk_send", booked: "travel_desk_booked" };

function travellerNames(cartItems: any[]): string[] {
  const trs = Array.isArray(cartItems?.[0]?.meta?.travellers) ? cartItems[0].meta.travellers : [];
  return trs.map((t: any) => [t?.firstName, t?.lastName].map(str).filter(Boolean).join(" ")).filter(Boolean);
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
        actions: state === "OPEN" ? Object.keys(INTENTS).filter((k) => tok.actions.includes(INTENTS[k])) : [],
      },
    });
  } catch (e) {
    return sendError(res, e);
  }
});

router.post("/:token", deskUploadMiddleware, async (req: AnyObj, res) => {
  setNoStore(res);
  const token = str(req.params.token);
  let claimed = false;
  try {
    const action = INTENTS[str(req.body?.action).toLowerCase()];
    if (!action) return res.status(400).json({ ok: false, error: "Invalid action", code: "INVALID_ACTION" });
    const tok: any = await loadActionToken(token);
    if (!tok.actions.includes(action)) return res.status(400).json({ ok: false, error: "This link cannot do that.", code: "ACTION_NOT_ALLOWED" });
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

    // Refuse before storing any file or spending the link: the action's own checks.
    if (action === "travel_desk_booked" && (!reference || !isDeskAdmin(ar, tok.email) || str(ar.adminState) !== CLIENT_DESK)) {
      await performRequestAction({ ...base, input: { reference } });
    }
    await claimActionToken(token, action);
    claimed = true;
    const files = action === "travel_desk_booked" ? await storeDeskFiles(ar, req.files as any[], tok.userId) : [];
    const out = await performRequestAction({ ...base, input: action === "travel_desk_booked" ? { reference, files } : {} });
    return res.json({ ok: true, message: out.message || "Done." });
  } catch (e) {
    // Refused (or failed): nothing happened, so the link still works.
    if (claimed) await releaseActionToken(token).catch(() => {});
    return sendError(res, e);
  }
});

export default router;
