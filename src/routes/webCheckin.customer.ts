// apps/backend/src/routes/webCheckin.customer.ts
//
// Customer web check-in, under /api/my-bookings (server.ts mounts it on the
// SAME path and middleware chain as routes/myBookings.ts, ahead of it:
// requireAuth + requireWorkspace, no requireFeature).
//
//   GET  /:bookingRef/web-checkin                      legs, their state, the caller's requests
//   POST /:bookingRef/web-checkin                      one request per leg (merges into an open one)
//   POST /web-checkin/:id/cancel                       REQUESTED only; requester or ORG scope
//   GET  /web-checkin/:id/items/:itemId/download       presigned, Content-Disposition: attachment
//
// ACCESS — every route, before anything else: the booking must pass
// canCustomerAccessBookingAttachments (tenant = req.workspace.customerId,
// then ORG scope or the caller's email among the passengers), exactly like
// the attachment routes. Not found and not allowed are the same 404, so a
// guessed bookingRef or request id says nothing.
// VISIBILITY — ORG scope (isOrgScopeUser) sees every passenger's item; OWN
// scope only items whose passenger email is theirs (audit F-1).
import { Router } from "express";
import type { Request, Response } from "express";
import mongoose from "mongoose";
import ManualBooking from "../models/ManualBooking.js";
import WebCheckinRequest, { SEAT_PREFERENCES, type SeatPreference } from "../models/WebCheckinRequest.js";
import { canCustomerAccessBookingAttachments } from "../utils/bookingCustomerAccess.js";
import { presignGetObject } from "../utils/s3Presign.js";
import { boardingPassFilename } from "../services/webCheckinFormat.js";
import { env } from "../config/env.js";
import { personName } from "../services/actorNames.js";
import logger from "../utils/logger.js";
import { isOrgScopeUser } from "./myBookings.js";
import {
  BOOKING_FIELDS_FOR_CHECKIN,
  LEG_BLOCK_MESSAGE,
  bookingLegs,
  createOrMergeRequest,
  isBookedForCheckin,
  isBookingCancelled,
  isWebCheckinBookingType,
  itemVisibleTo,
  legBlock,
  notifyWebCheckinRequested,
  requestVisibleTo,
  resolveLegContext,
  serializeForCustomer,
  ticketRowsFor,
  type CustomerViewer,
  type NewItem,
} from "../services/webCheckin.js";

const router = Router();
type AnyObj = Record<string, any>;
const str = (v: unknown) => String(v ?? "").trim();
const NOT_FOUND = { ok: false, error: "Booking not found" };
const REQ_NOT_FOUND = { ok: false, error: "Not found" };

function viewerOf(req: Request): CustomerViewer {
  const user: any = (req as any).user;
  return {
    isOrgScope: isOrgScopeUser(user),
    email: str(user?.email).toLowerCase(),
    userId: str(user?._id ?? user?.id ?? user?.sub),
  };
}

/** The booking, or null when it doesn't exist OR the caller may not see it (one 404 for both). */
async function bookingForCustomer(req: Request, match: AnyObj): Promise<AnyObj | null> {
  const booking: AnyObj | null = await ManualBooking.findOne(match).select(BOOKING_FIELDS_FOR_CHECKIN).lean();
  if (!booking || booking.isActive === false) return null;
  const v = viewerOf(req);
  const ctx = { customerId: (req as any).workspace?.customerId ?? null, isOrgScope: v.isOrgScope, email: v.email };
  return canCustomerAccessBookingAttachments(ctx, booking) ? booking : null;
}

/** Request + its booking, both passing the tenant gate and the request visible to the caller; else null. */
async function requestForCustomer(req: Request, id: string): Promise<{ request: AnyObj; booking: AnyObj } | null> {
  if (!mongoose.isValidObjectId(id)) return null;
  const request: AnyObj | null = await WebCheckinRequest.findById(id).lean();
  if (!request) return null;
  const customerId = str((req as any).workspace?.customerId);
  if (!customerId || String(request.workspaceId) !== customerId) return null;
  const booking = await bookingForCustomer(req, { _id: request.manualBookingId });
  if (!booking) return null;
  if (!requestVisibleTo(request, viewerOf(req))) return null;
  return { request, booking };
}

/* ── GET /:bookingRef/web-checkin ─────────────────────────────────── */
router.get("/:bookingRef/web-checkin", async (req: Request, res: Response) => {
  try {
    const bookingRef = str(req.params.bookingRef);
    const booking = await bookingForCustomer(req, { bookingRef });
    if (!booking) return res.status(404).json(NOT_FOUND);
    const v = viewerOf(req);

    if (!isWebCheckinBookingType(booking.type)) {
      return res.json({ ok: true, eligible: false, reason: "NOT_FLIGHT", legs: [], passengers: [] });
    }
    // Not bookable now (cancelled, or back to pending): no new request, but the
    // legs still come back with whatever requests exist, so the customer sees
    // what happened to theirs. The UI offers "Initiate" only when eligible.
    const notBookable = isBookedForCheckin(booking) ? null : isBookingCancelled(booking) ? "CANCELLED" : "NOT_CONFIRMED";

    const rows = await ticketRowsFor(booking._id);
    const requests: AnyObj[] = await WebCheckinRequest.find({ manualBookingId: booking._id }).sort({ createdAt: -1 }).lean();
    const now = new Date();

    const legs = bookingLegs(booking).map((leg) => {
      const lc = resolveLegContext(booking, leg, rows);
      const forLeg = requests.filter((r) => r.legIndex === leg.legIndex && requestVisibleTo(r, v));
      // The open request if there is one, else the latest closed one that isn't a cancellation.
      const current =
        forLeg.find((r) => r.status === "REQUESTED" || r.status === "IN_PROGRESS") ||
        forLeg.find((r) => r.status === "COMPLETED" || r.status === "FAILED") ||
        null;
      const block = legBlock(leg, current?.departureAt ? new Date(current.departureAt) : lc.departureAt, now);
      return {
        legIndex: leg.legIndex,
        origin: leg.origin,
        destination: leg.destination,
        airline: leg.airline,
        flightNo: leg.flightNo,
        departDate: leg.departDate,
        departTime: leg.departTime,
        departureAt: current?.departureAt ?? lc.departureAt,
        departureKnown: !!(current?.departureAt ?? lc.departureAt),
        blocked: block,
        blockedMessage: block ? LEG_BLOCK_MESSAGE[block] : null,
        request: current ? serializeForCustomer(current, v) : null,
      };
    });

    // OWN sees (and may request for) only their own passenger entries.
    const passengers = (booking.passengers || [])
      .map((p: AnyObj, index: number) => ({ index, name: str(p.name), email: str(p.email).toLowerCase() }))
      .filter((p: AnyObj) => v.isOrgScope || (!!v.email && p.email === v.email))
      .map((p: AnyObj) => ({ index: p.index, name: p.name, isMe: !!v.email && p.email === v.email }));

    res.json({ ok: true, eligible: !notBookable, reason: notBookable, legs, passengers: notBookable ? [] : passengers });
  } catch (err: any) {
    logger.error("web-checkin GET failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to load web check-in" });
  }
});

/* ── POST /:bookingRef/web-checkin ────────────────────────────────── */
function intList(v: unknown): number[] | null {
  if (!Array.isArray(v) || !v.length) return null;
  const out = v.map((x) => Number(x));
  if (out.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return [...new Set(out)];
}

router.post("/:bookingRef/web-checkin", async (req: Request, res: Response) => {
  try {
    const bookingRef = str(req.params.bookingRef);
    const booking = await bookingForCustomer(req, { bookingRef });
    if (!booking) return res.status(404).json(NOT_FOUND);
    const v = viewerOf(req);
    const user: any = (req as any).user;
    if (!mongoose.isValidObjectId(v.userId)) return res.status(401).json({ ok: false, error: "Not authenticated" });

    if (!isWebCheckinBookingType(booking.type)) {
      return res.status(409).json({ ok: false, code: "NOT_ELIGIBLE", error: "Web check-in is available for flight bookings only." });
    }
    if (isBookingCancelled(booking)) {
      return res.status(409).json({ ok: false, code: "BOOKING_CANCELLED", error: "This booking has been cancelled." });
    }
    if (!isBookedForCheckin(booking)) {
      return res.status(409).json({ ok: false, code: "NOT_CONFIRMED", error: "Web check-in opens once the booking is confirmed." });
    }

    const body = req.body || {};
    const legIndexes = intList(body.legIndexes);
    const passengerIndexes = intList(body.passengerIndexes);
    if (!legIndexes) return res.status(400).json({ ok: false, error: "Choose at least one flight." });
    if (!passengerIndexes) return res.status(400).json({ ok: false, error: "Choose at least one passenger." });
    const seatPreference: SeatPreference = SEAT_PREFERENCES.includes(body.seatPreference) ? body.seatPreference : "NO_PREFERENCE";
    if (body.seatPreference != null && !SEAT_PREFERENCES.includes(body.seatPreference)) {
      return res.status(400).json({ ok: false, error: `seatPreference must be one of: ${SEAT_PREFERENCES.join(", ")}` });
    }
    const note = str(body.note);
    if (note.length > 500) return res.status(400).json({ ok: false, error: "Note is limited to 500 characters." });

    const legs = bookingLegs(booking);
    const passengers: AnyObj[] = booking.passengers || [];
    if (legIndexes.some((i) => i >= legs.length)) return res.status(400).json({ ok: false, error: "Unknown flight leg." });
    if (passengerIndexes.some((i) => i >= passengers.length)) return res.status(400).json({ ok: false, error: "Unknown passenger." });

    // OWN scope: only passengers whose email is the caller's own.
    if (!v.isOrgScope) {
      const notMine = passengerIndexes.filter((i) => !v.email || str(passengers[i]?.email).toLowerCase() !== v.email);
      if (notMine.length) {
        return res.status(403).json({ ok: false, code: "PASSENGER_NOT_ALLOWED", error: "You can request web check-in for yourself only." });
      }
    }

    const rows = await ticketRowsFor(booking._id);
    const now = new Date();
    const contexts = legIndexes.map((i) => resolveLegContext(booking, legs[i], rows));
    // An open request may already carry an Ops-confirmed time for the leg: that one wins.
    const open: AnyObj[] = await WebCheckinRequest.find({
      manualBookingId: booking._id,
      legIndex: { $in: legIndexes },
      status: { $in: ["REQUESTED", "IN_PROGRESS"] },
    })
      .select("legIndex departureAt")
      .lean();
    const blocked = contexts
      .map((c) => {
        const known = open.find((o) => o.legIndex === c.leg.legIndex)?.departureAt;
        const block = legBlock(c.leg, known ? new Date(known) : c.departureAt, now);
        return block ? { legIndex: c.leg.legIndex, code: block, message: LEG_BLOCK_MESSAGE[block] } : null;
      })
      .filter(Boolean);
    if (blocked.length) {
      return res.status(409).json({ ok: false, code: "LEG_CLOSED", error: (blocked[0] as AnyObj).message, legs: blocked });
    }

    const items: NewItem[] = passengerIndexes.map((i) => ({
      passengerIndex: i,
      passengerName: str(passengers[i]?.name) || `Passenger ${i + 1}`,
      ...(str(passengers[i]?.email) ? { passengerEmail: str(passengers[i].email).toLowerCase() } : {}),
    }));

    const results: AnyObj[] = [];
    for (const c of contexts) {
      const { request, created, added } = await createOrMergeRequest(
        {
          workspaceId: booking.workspaceId,
          manualBookingId: booking._id,
          bookingRef: booking.bookingRef,
          legIndex: c.leg.legIndex,
          leg: {
            airline: c.leg.airline,
            flightNo: c.leg.flightNo,
            origin: c.leg.origin,
            destination: c.leg.destination,
            departDate: c.leg.departDate,
            departTime: c.leg.departTime,
          },
          departureAt: c.departureAt,
          departureAtSetByOps: false,
          pnr: c.pnr,
          requestedBy: new mongoose.Types.ObjectId(v.userId),
          requestedByName: personName(user) || str(user?.email),
          requestedByEmail: v.email,
          seatPreference,
          customerNote: note,
          status: "REQUESTED",
          requestedAt: now,
        },
        items,
      );
      if (created) await notifyWebCheckinRequested(request, booking);
      results.push({ request: serializeForCustomer(request, v), created, added });
    }

    res.status(results.some((r) => r.created) ? 201 : 200).json({ ok: true, results });
  } catch (err: any) {
    logger.error("web-checkin POST failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to request web check-in" });
  }
});

/* ── POST /web-checkin/:id/cancel ─────────────────────────────────── */
router.post("/web-checkin/:id/cancel", async (req: Request, res: Response) => {
  try {
    const found = await requestForCustomer(req, str(req.params.id));
    if (!found) return res.status(404).json(REQ_NOT_FOUND);
    const v = viewerOf(req);
    const r = found.request;
    if (!v.isOrgScope && String(r.requestedBy) !== v.userId) {
      return res.status(403).json({ ok: false, error: "Only the person who requested this check-in can cancel it." });
    }
    if (r.status !== "REQUESTED") {
      return res.status(409).json({ ok: false, code: "NOT_CANCELLABLE", error: "This check-in is already being handled and can no longer be cancelled." });
    }
    // Conditional on REQUESTED (Ops may pick it up at the same moment) and
    // bumps __v so a stale Ops save can't resurrect it.
    const upd = await WebCheckinRequest.updateOne(
      { _id: r._id, status: "REQUESTED" },
      { $set: { status: "CANCELLED", cancelledAt: new Date(), cancelledBy: new mongoose.Types.ObjectId(v.userId) }, $inc: { __v: 1 } },
    );
    if (!upd.modifiedCount) {
      return res.status(409).json({ ok: false, code: "NOT_CANCELLABLE", error: "This check-in is already being handled and can no longer be cancelled." });
    }
    const fresh = await WebCheckinRequest.findById(r._id).lean();
    res.json({ ok: true, request: serializeForCustomer(fresh as AnyObj, v) });
  } catch (err: any) {
    logger.error("web-checkin cancel failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to cancel" });
  }
});

/* ── GET /web-checkin/:id/items/:itemId/download ──────────────────── */
router.get("/web-checkin/:id/items/:itemId/download", async (req: Request, res: Response) => {
  try {
    const found = await requestForCustomer(req, str(req.params.id));
    if (!found || found.request.status !== "COMPLETED") return res.status(404).json(REQ_NOT_FOUND);
    const v = viewerOf(req);
    const item = (found.request.items || []).find((i: AnyObj) => String(i._id) === str(req.params.itemId));
    // Another passenger's pass is "not found", the same as an unknown id.
    if (!item || !itemVisibleTo(item, v) || !item.file?.s3Key) return res.status(404).json(REQ_NOT_FOUND);

    const url = await presignGetObject({
      bucket: env.S3_BUCKET,
      key: item.file.s3Key,
      // Built on the server; Ops' own file name (item.file.originalFilename) is never shown to customers.
      filename: boardingPassFilename(found.request.leg, item.passengerName, item.file.mimeType),
      expiresInSeconds: env.PRESIGN_TTL,
      forceDownload: true,
    });
    res.json({ ok: true, url, expiresIn: env.PRESIGN_TTL });
  } catch (err: any) {
    logger.error("web-checkin download failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to get download link" });
  }
});

export default router;
