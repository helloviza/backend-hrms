// apps/backend/src/services/bookingEmails/sbtResend.ts
//
// "Email ticket" / "Email voucher" on an SBT booking (plan §7.5): a RESEND to
// the recipients the company's settings give — no free-text TO. Who may:
//   - the booker (the booking's userId);
//   - a Workspace Leader, for their own company's bookings;
//   - HOUSE travel-desk staff (platform staff with a staff role or the
//     manualBookings WRITE permission), for any company.
// The booker / Workspace Leader scope is GET /api/sbt/flights/bookings/:id/ticket's
// (demo users see demo bookings only; others' TEST bookings never).
import mongoose from "mongoose";
import SBTBooking from "../../models/SBTBooking.js";
import SBTHotelBooking from "../../models/SBTHotelBooking.js";
import { isPlatformStaff } from "../../middleware/requirePlatformAdmin.js";
import { hasModulePermission } from "../../middleware/requirePermission.js";
import { ownTestBookingsClause } from "../houseSbt.js";
import { isHotelVoucherReconciled } from "@plumtrips/shared/voucher-templates/sbtHotelVoucherParams";
import { sendBookingEmail, previewBookingEmail } from "./send.js";
import { deskActorOf, sendResultResponse, sendErrorResponse, bookingEmailLogView, emailsSwitchedOff, EMAILS_OFF_MESSAGE } from "./deskSend.js";

export const NOT_RECONCILED_MESSAGE = "The booking is still being confirmed with the hotel. Try again in a few minutes.";

type AnyObj = Record<string, any>;
type Kind = "SBT_FLIGHT" | "SBT_HOTEL";

const norm = (r: unknown) => String(r).toUpperCase().replace(/[\s_-]/g, "");
const STAFF_ROLES = new Set(["SUPERADMIN", "ADMIN", "HR", "OPS"]);

/** HOUSE travel-desk staff: in the HOUSE workspace, with a staff role or Manual Bookings WRITE. */
export async function isHouseDeskStaff(req: any): Promise<boolean> {
  if (!isPlatformStaff(req)) return false;
  const roles: string[] = (req.user?.roles || []).map(norm);
  if (roles.some((r) => STAFF_ROLES.has(r))) return true;
  return hasModulePermission(req, "manualBookings", "WRITE");
}

function isWorkspaceLeader(req: any): boolean {
  return (req.user?.roles || []).map(norm).includes("WORKSPACELEADER") || req.user?.customerMemberRole === "WORKSPACE_LEADER";
}

/** The booking the caller may resend, or null (answered as 404 — never "not yours"). */
export async function sbtBookingForResend(req: any, kind: Kind): Promise<AnyObj | null> {
  const id = String(req.params.id ?? "");
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  const Model: any = kind === "SBT_HOTEL" ? SBTHotelBooking : SBTBooking;
  if (await isHouseDeskStaff(req)) return Model.findById(id).lean();

  const rawId = req.user?._id ?? req.user?.id ?? req.user?.sub;
  if (!rawId) return null;
  const demoClause = { ...(req.user?.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } }), ...ownTestBookingsClause(rawId) };
  let owner: AnyObj;
  if (isWorkspaceLeader(req)) {
    if (kind === "SBT_HOTEL") {
      // The hotel list's Workspace Leader scope (getHotelBookingsHandler): the session's workspace.
      if (!req.workspaceObjectId) return null;
      owner = { workspaceId: req.workspaceObjectId };
    } else {
      const customerId = req.workspace?.customerId || req.user?.customerId;
      if (!customerId) return null;
      owner = { customerId };
    }
  } else {
    owner = { userId: mongoose.Types.ObjectId.isValid(String(rawId)) ? new mongoose.Types.ObjectId(String(rawId)) : rawId };
  }
  return Model.findOne({ _id: id, ...owner, ...demoClause }).lean();
}

const NOT_FOUND = { error: "Booking not found" };

/** POST /api/sbt/{flights|hotels}/bookings/:id/ticket-email */
export function sbtResendHandler(kind: Kind) {
  return async (req: any, res: any) => {
    try {
      const booking = await sbtBookingForResend(req, kind);
      if (!booking) return res.status(404).json(NOT_FOUND);
      if (String(booking.status || "").toUpperCase() === "CANCELLED") {
        return res.status(409).json({ ok: false, code: "CANCELLED", error: "This booking is cancelled.", message: "This booking is cancelled." });
      }
      const r = await sendBookingEmail({ kind, bookingId: booking._id, trigger: "RESEND", actor: await deskActorOf(req) });
      return sendResultResponse(res, r);
    } catch (err) {
      return sendErrorResponse(res, err, `SBT ${kind} resend`);
    }
  };
}

/** GET /api/sbt/{flights|hotels}/bookings/:id/ticket-email — who a resend would go to (the confirm). */
export function sbtResendPreviewHandler(kind: Kind) {
  return async (req: any, res: any) => {
    try {
      const booking = await sbtBookingForResend(req, kind);
      if (!booking) return res.status(404).json(NOT_FOUND);
      const p = await previewBookingEmail({ kind, bookingId: booking._id, trigger: "RESEND", actor: await deskActorOf(req) });
      const staff = await isHouseDeskStaff(req);
      const last = (await bookingEmailLogView([{ kind, bookingId: booking._id }], { staff }))[0] || null;
      const ready = kind !== "SBT_HOTEL" || isHotelVoucherReconciled(booking, new Date());
      const warnings = [
        ...(emailsSwitchedOff() ? [EMAILS_OFF_MESSAGE] : []),
        ...(ready ? [] : [NOT_RECONCILED_MESSAGE]),
        // The company's automatic switch is staff information only.
        ...p.warnings.filter((w) => staff || !w.startsWith("Automatic")),
      ];
      return res.json({
        ok: true,
        to: p.to,
        cc: p.cc,
        // BCC never shown to a customer; staff see how many.
        ...(staff ? { bccCount: p.bccCount } : {}),
        isTest: p.isTest,
        emailsOff: emailsSwitchedOff(),
        ready,
        warnings,
        last,
      });
    } catch (err) {
      return sendErrorResponse(res, err, `SBT ${kind} resend preview`);
    }
  };
}
