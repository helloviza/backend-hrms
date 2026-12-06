// apps/backend/src/routes/admin.webCheckin.ts
//
// Ops queue for web check-in requests — /api/admin/web-checkin, HOUSE only
// (server.ts: requireAuth + requireWorkspace + requireHouse).
//
// Gates, on every route:
//   1. requirePermission("manualBookings", "READ") to list / view,
//      "WRITE" for every action and upload (audit Q2: never READ for writes);
//   2. per record, canAccessBooking() on the request's ManualBooking — the
//      same visibility rule as Manual Bookings itself. A request whose booking
//      the caller can't see is 404 (and absent from the list).
//
// Boarding passes go to S3 under webcheckin/<requestId>/<itemId>/ and onto
// WebCheckinRequest.items[].file ONLY. Never ManualBooking.attachments, never
// enqueueExtraction, never syncRequestFromManualBooking (audit Q6).
import express from "express";
import multer from "multer";
import mongoose from "mongoose";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { requirePermission } from "../middleware/requirePermission.js";
import WebCheckinRequest, { WEBCHECKIN_STATUSES, type WebCheckinStatus } from "../models/WebCheckinRequest.js";
import ManualBooking from "../models/ManualBooking.js";
import Customer from "../models/Customer.js";
import { bookingAccessContext, canAccessBooking } from "../utils/bookingAccess.js";
import { uploadBufferToS3 } from "../utils/s3Upload.js";
import { presignGetObject } from "../utils/s3Presign.js";
import { env } from "../config/env.js";
import { hydrateActorName, personName } from "../services/actorNames.js";
import { BOOKING_FIELDS_FOR_CHECKIN, bookingChangeReport, sendWebCheckinOutcomeEmail } from "../services/webCheckin.js";
import logger from "../utils/logger.js";

const router = express.Router();
router.use(hydrateActorName);

type AnyObj = Record<string, any>;
const str = (v: unknown) => String(v ?? "").trim();
const NOT_FOUND = { ok: false, error: "Not found" };

export const BOARDING_PASS_MIME = ["application/pdf", "image/png", "image/jpeg"];
export const BOARDING_PASS_MAX_BYTES = 15 * 1024 * 1024;
const LIST_CAP = 1000;

const boardingPassUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: BOARDING_PASS_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (BOARDING_PASS_MIME.includes(file.mimetype)) return cb(null, true);
    cb(new Error("Only PDF, PNG or JPEG files are allowed."));
  },
}).single("file");

/** multer's errors (type, size, extra files) are the caller's mistake: 400, not 500. */
function uploadOne(req: any, res: any, next: any) {
  boardingPassUpload(req, res, (err: any) => {
    if (!err) return next();
    const msg = err?.code === "LIMIT_FILE_SIZE" ? "File too large (max 15 MB)." : err?.code === "LIMIT_UNEXPECTED_FILE" || err?.code === "LIMIT_FILE_COUNT" ? "Upload one file at a time." : err?.message || "Upload failed";
    res.status(400).json({ ok: false, error: msg });
  });
}

const s3 = new S3Client({
  region: env.AWS_REGION,
  credentials:
    env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
      ? { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY }
      : undefined,
});
async function deleteObjectQuietly(key: string) {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: key }));
  } catch (e: any) {
    logger.warn("[WEBCHECKIN] S3 delete failed (continuing)", { key, error: e?.message });
  }
}

const STAFF_BOOKING_FIELDS = `${BOOKING_FIELDS_FOR_CHECKIN} assignPersonName`;

/**
 * The record canAccessBooking checks. A request whose booking was hard-deleted
 * keeps a stand-in: its tenant, no creator, the request's own assignee — so
 * ALL-scope staff and whoever picked it up still see it (with the
 * "booking deleted" warning) and can fail it.
 */
function accessRecord(r: AnyObj, booking: AnyObj | null): AnyObj {
  return booking ?? { workspaceId: r.workspaceId, createdBy: null, assignPerson: r.assignedTo ?? null, assignmentStatus: null };
}

const callerId = (req: any) => str(req.user?._id ?? req.user?.id ?? req.user?.sub);

/** Request (hydrated, for save) + its booking, or null when either is missing or the caller can't see the booking. */
async function loadForStaff(req: any): Promise<{ doc: any; booking: AnyObj | null } | null> {
  const id = str(req.params.id);
  if (!mongoose.isValidObjectId(id)) return null;
  const doc: any = await WebCheckinRequest.findById(id);
  if (!doc) return null;
  const booking: AnyObj | null = await ManualBooking.findById(doc.manualBookingId).select(STAFF_BOOKING_FIELDS).lean();
  if (!canAccessBooking(await bookingAccessContext(req), accessRecord(doc, booking), "READ")) return null;
  return { doc, booking };
}

function companyName(c: AnyObj | null | undefined): string {
  return str(c?.legalName || c?.name || c?.companyName);
}

/** Staff shape: everything, except the S3 key. */
export function serializeForStaff(r: AnyObj, extra: { company?: string; booking?: AnyObj | null } = {}) {
  return {
    _id: String(r._id),
    workspaceId: String(r.workspaceId),
    company: extra.company ?? "",
    manualBookingId: String(r.manualBookingId),
    bookingRef: r.bookingRef,
    bookingAssignee: extra.booking ? str(extra.booking.assignPersonName) : "",
    // Read-only comparison of the snapshot with the booking now (never stored).
    bookingChanged: bookingChangeReport(r, extra.booking ?? null),
    legIndex: r.legIndex,
    leg: r.leg || {},
    departureAt: r.departureAt || null,
    departureAtSetByOps: !!r.departureAtSetByOps,
    pnr: r.pnr || null,
    requestedBy: String(r.requestedBy),
    requestedByName: r.requestedByName || "",
    requestedByEmail: r.requestedByEmail || "",
    seatPreference: r.seatPreference,
    customerNote: r.customerNote || "",
    status: r.status,
    assignedTo: r.assignedTo ? String(r.assignedTo) : null,
    assignedToName: r.assignedToName || "",
    opsNote: r.opsNote || "",
    failureReason: r.failureReason || "",
    requestedAt: r.requestedAt,
    inProgressAt: r.inProgressAt || null,
    completedAt: r.completedAt || null,
    failedAt: r.failedAt || null,
    cancelledAt: r.cancelledAt || null,
    closedByName: r.closedByName || "",
    items: (r.items || []).map((i: AnyObj) => ({
      _id: String(i._id),
      passengerIndex: i.passengerIndex,
      passengerName: i.passengerName,
      passengerEmail: i.passengerEmail || "",
      status: i.status,
      seat: i.seat || "",
      failureReason: i.failureReason || "",
      file: i.file?.s3Key
        ? { originalFilename: i.file.originalFilename, mimeType: i.file.mimeType, size: i.file.size, uploadedAt: i.file.uploadedAt }
        : null,
    })),
    updatedAt: r.updatedAt,
  };
}

function isVersionError(e: any) {
  return e?.name === "VersionError";
}
const STALE = { ok: false, code: "STALE", error: "This request changed while you were working on it. Reload and try again." };

/** Sort: departure ascending, unknown last; then oldest request first. */
export function queueOrder(a: AnyObj, b: AnyObj): number {
  const da = a.departureAt ? new Date(a.departureAt).getTime() : Infinity;
  const db = b.departureAt ? new Date(b.departureAt).getTime() : Infinity;
  if (da !== db) return da - db;
  return new Date(a.requestedAt).getTime() - new Date(b.requestedAt).getTime();
}

/* ── GET / — the queue ──────────────────────────────────────────────
 * ?status=REQUESTED,IN_PROGRESS  ?company=<Customer._id>
 * ?from=YYYY-MM-DD&to=YYYY-MM-DD (leg date)  ?scope=all|my|unassigned */
router.get("/", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const filter: AnyObj = {};
    const statuses = str(req.query.status)
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter((s): s is WebCheckinStatus => (WEBCHECKIN_STATUSES as readonly string[]).includes(s));
    if (statuses.length) filter.status = { $in: statuses };

    const scope = str(req.query.scope).toLowerCase();
    const me = callerId(req);
    if (scope === "my") {
      if (!mongoose.isValidObjectId(me)) return res.json({ ok: true, requests: [], companies: [], truncated: false });
      filter.assignedTo = new mongoose.Types.ObjectId(me);
    } else if (scope === "unassigned") {
      filter.assignedTo = null;
    }

    const from = str(req.query.from);
    const to = str(req.query.to);
    if (/^\d{4}-\d{2}-\d{2}$/.test(from) || /^\d{4}-\d{2}-\d{2}$/.test(to)) {
      filter["leg.departDate"] = {};
      if (/^\d{4}-\d{2}-\d{2}$/.test(from)) filter["leg.departDate"].$gte = new Date(`${from}T00:00:00.000+05:30`);
      if (/^\d{4}-\d{2}-\d{2}$/.test(to)) filter["leg.departDate"].$lte = new Date(`${to}T23:59:59.999+05:30`);
    }

    const rows: AnyObj[] = await WebCheckinRequest.find(filter).sort({ requestedAt: -1 }).limit(LIST_CAP + 1).lean();
    const truncated = rows.length > LIST_CAP;
    const candidates = rows.slice(0, LIST_CAP);

    // Per-record visibility: the Manual Bookings rule on each request's booking.
    const bookings: AnyObj[] = await ManualBooking.find({ _id: { $in: [...new Set(candidates.map((r) => String(r.manualBookingId)))] } })
      .select(STAFF_BOOKING_FIELDS)
      .lean();
    const byId = new Map(bookings.map((b) => [String(b._id), b]));
    const ctx = await bookingAccessContext(req);
    const visible = candidates.filter((r) => {
      return canAccessBooking(ctx, accessRecord(r, byId.get(String(r.manualBookingId)) ?? null), "READ");
    });

    const customers: AnyObj[] = await Customer.find({ _id: { $in: [...new Set(visible.map((r) => String(r.workspaceId)))] } })
      .select("legalName name companyName")
      .lean();
    const names = new Map(customers.map((c) => [String(c._id), companyName(c)]));
    const companies = [...names.entries()].map(([id, name]) => ({ id, name: name || id })).sort((a, b) => a.name.localeCompare(b.name));

    const company = str(req.query.company);
    const out = (company ? visible.filter((r) => String(r.workspaceId) === company) : visible)
      .sort(queueOrder)
      .map((r) => serializeForStaff(r, { company: names.get(String(r.workspaceId)) || "", booking: byId.get(String(r.manualBookingId)) }));

    res.json({ ok: true, requests: out, companies, truncated });
  } catch (err: any) {
    logger.error("[WEBCHECKIN] list failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to load web check-in requests" });
  }
});

/* ── GET /:id ─────────────────────────────────────────────────────── */
router.get("/:id", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const found = await loadForStaff(req);
    if (!found) return res.status(404).json(NOT_FOUND);
    const c: AnyObj | null = await Customer.findById(found.doc.workspaceId).select("legalName name companyName").lean();
    res.json({ ok: true, request: serializeForStaff(found.doc.toObject(), { company: companyName(c), booking: found.booking }) });
  } catch (err: any) {
    logger.error("[WEBCHECKIN] detail failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to load request" });
  }
});

/* ── GET /:id/items/:itemId/file — staff view / download ─────────── */
router.get("/:id/items/:itemId/file", requirePermission("manualBookings", "READ"), async (req: any, res: any) => {
  try {
    const found = await loadForStaff(req);
    if (!found) return res.status(404).json(NOT_FOUND);
    const item = found.doc.items.id(str(req.params.itemId));
    if (!item?.file?.s3Key) return res.status(404).json(NOT_FOUND);
    const view = req.query.view === "1";
    const url = await presignGetObject({
      bucket: env.S3_BUCKET,
      key: item.file.s3Key,
      filename: item.file.originalFilename,
      expiresInSeconds: env.PRESIGN_TTL,
      ...(view ? { view: true, contentType: item.file.mimeType } : { forceDownload: true }),
    });
    res.json({ ok: true, url, expiresIn: env.PRESIGN_TTL });
  } catch (err: any) {
    logger.error("[WEBCHECKIN] file url failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to get file link" });
  }
});

async function respond(res: any, doc: any, booking: AnyObj | null) {
  const c: AnyObj | null = await Customer.findById(doc.workspaceId).select("legalName name companyName").lean();
  res.json({ ok: true, request: serializeForStaff(doc.toObject(), { company: companyName(c), booking }) });
}

/* ── PATCH /:id/pick-up → IN_PROGRESS, assignedTo = me ───────────── */
router.patch("/:id/pick-up", requirePermission("manualBookings", "WRITE"), async (req: any, res: any) => {
  try {
    const found = await loadForStaff(req);
    if (!found) return res.status(404).json(NOT_FOUND);
    const { doc } = found;
    if (doc.status !== "REQUESTED" && doc.status !== "IN_PROGRESS") {
      return res.status(409).json({ ok: false, code: "CLOSED", error: `This request is ${String(doc.status).toLowerCase().replace("_", " ")}.` });
    }
    const me = callerId(req);
    if (!mongoose.isValidObjectId(me)) return res.status(401).json({ ok: false, error: "Not authenticated" });
    doc.assignedTo = new mongoose.Types.ObjectId(me);
    doc.assignedToName = personName(req.user) || str(req.user?.email);
    if (doc.status === "REQUESTED") {
      doc.status = "IN_PROGRESS";
      doc.inProgressAt = new Date();
    }
    await doc.save();
    await respond(res, doc, found.booking);
  } catch (err: any) {
    if (isVersionError(err)) return res.status(409).json(STALE);
    logger.error("[WEBCHECKIN] pick-up failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to pick up" });
  }
});

/* ── PATCH /:id/departure { departureAt: ISO } — only while unknown (or set by Ops before) ── */
router.patch("/:id/departure", requirePermission("manualBookings", "WRITE"), async (req: any, res: any) => {
  try {
    const found = await loadForStaff(req);
    if (!found) return res.status(404).json(NOT_FOUND);
    const { doc } = found;
    if (doc.status !== "REQUESTED" && doc.status !== "IN_PROGRESS") {
      return res.status(409).json({ ok: false, code: "CLOSED", error: "This request is closed." });
    }
    if (doc.departureAt && !doc.departureAtSetByOps) {
      return res.status(409).json({ ok: false, code: "DEPARTURE_KNOWN", error: "The departure time comes from the booking or its ticket. Correct it on the booking." });
    }
    const raw = str(req.body?.departureAt);
    const when = new Date(raw);
    if (!raw || Number.isNaN(when.getTime())) return res.status(400).json({ ok: false, error: "departureAt must be a date-time." });
    doc.departureAt = when;
    doc.departureAtSetByOps = true;
    await doc.save();
    await respond(res, doc, found.booking);
  } catch (err: any) {
    if (isVersionError(err)) return res.status(409).json(STALE);
    logger.error("[WEBCHECKIN] departure failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to set departure" });
  }
});

/* ── POST /:id/items/:itemId/boarding-pass (multipart "file", optional "seat") ── */
router.post("/:id/items/:itemId/boarding-pass", requirePermission("manualBookings", "WRITE"), uploadOne, async (req: any, res: any) => {
  let uploadedKey: string | null = null;
  try {
    const found = await loadForStaff(req);
    if (!found) return res.status(404).json(NOT_FOUND);
    const { doc } = found;
    if (doc.status !== "IN_PROGRESS") {
      return res.status(409).json({ ok: false, code: "NOT_IN_PROGRESS", error: "Pick up the request before uploading boarding passes." });
    }
    const item = doc.items.id(str(req.params.itemId));
    if (!item) return res.status(404).json(NOT_FOUND);
    const file = req.file;
    if (!file?.buffer) return res.status(400).json({ ok: false, error: "File is required." });
    const seat = str(req.body?.seat);
    if (seat.length > 10) return res.status(400).json({ ok: false, error: "Seat is at most 10 characters." });

    const me = callerId(req);
    const uploaded = await uploadBufferToS3({
      buffer: file.buffer,
      mime: file.mimetype,
      originalName: file.originalname,
      customerId: String(doc.workspaceId),
      createdBy: me,
      keyPrefix: `webcheckin/${doc._id}/${item._id}`,
    });
    uploadedKey = uploaded.key;

    const previousKey: string | null = item.file?.s3Key || null;
    item.file = {
      s3Key: uploaded.key,
      mimeType: file.mimetype,
      size: file.size,
      originalFilename: file.originalname,
      uploadedBy: new mongoose.Types.ObjectId(me),
      uploadedAt: new Date(),
    };
    item.status = "CHECKED_IN";
    item.failureReason = undefined;
    if (seat) item.seat = seat;
    await doc.save();
    uploadedKey = null; // saved: keep it
    if (previousKey && previousKey !== uploaded.key) await deleteObjectQuietly(previousKey);
    await respond(res, doc, found.booking);
  } catch (err: any) {
    if (uploadedKey) await deleteObjectQuietly(uploadedKey);
    if (isVersionError(err)) return res.status(409).json(STALE);
    logger.error("[WEBCHECKIN] upload failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Upload failed" });
  }
});

/* ── PATCH /:id/complete { itemFailures?: { [itemId]: reason }, opsNote? } ──
 * Needs ≥1 item CHECKED_IN with a file. Every other item must end FAILED
 * with a reason — already, or via itemFailures in this call. */
router.patch("/:id/complete", requirePermission("manualBookings", "WRITE"), async (req: any, res: any) => {
  try {
    const found = await loadForStaff(req);
    if (!found) return res.status(404).json(NOT_FOUND);
    const { doc } = found;
    if (doc.status !== "IN_PROGRESS") {
      return res.status(409).json({ ok: false, code: "NOT_IN_PROGRESS", error: "Only a request in progress can be completed." });
    }
    const failures: AnyObj = req.body?.itemFailures && typeof req.body.itemFailures === "object" ? req.body.itemFailures : {};
    const done = doc.items.filter((i: any) => i.status === "CHECKED_IN" && i.file?.s3Key);
    if (!done.length) {
      return res.status(400).json({ ok: false, code: "NO_BOARDING_PASS", error: "Upload at least one boarding pass before completing." });
    }
    const missing: string[] = [];
    for (const i of doc.items) {
      if (i.status === "CHECKED_IN" && i.file?.s3Key) continue;
      const reason = str(failures[String(i._id)]) || (i.status === "FAILED" ? str(i.failureReason) : "");
      if (!reason) {
        missing.push(i.passengerName);
        continue;
      }
      if (reason.length > 500) return res.status(400).json({ ok: false, error: "A reason is at most 500 characters." });
      i.status = "FAILED";
      i.failureReason = reason;
    }
    if (missing.length) {
      return res.status(400).json({
        ok: false,
        code: "ITEM_REASON_REQUIRED",
        error: `Give a reason for each passenger not checked in: ${missing.join(", ")}.`,
      });
    }
    const opsNote = str(req.body?.opsNote);
    if (opsNote.length > 1000) return res.status(400).json({ ok: false, error: "Ops note is at most 1000 characters." });
    if (opsNote) doc.opsNote = opsNote;
    doc.status = "COMPLETED";
    doc.completedAt = new Date();
    doc.closedBy = mongoose.isValidObjectId(callerId(req)) ? new mongoose.Types.ObjectId(callerId(req)) : null;
    doc.closedByName = personName(req.user) || str(req.user?.email);
    await doc.save();
    // After the save only: a stale double-click fails above and sends nothing.
    const email = await sendWebCheckinOutcomeEmail(doc.toObject());
    const c: AnyObj | null = await Customer.findById(doc.workspaceId).select("legalName name companyName").lean();
    res.json({ ok: true, request: serializeForStaff(doc.toObject(), { company: companyName(c), booking: found.booking }), email });
  } catch (err: any) {
    if (isVersionError(err)) return res.status(409).json(STALE);
    logger.error("[WEBCHECKIN] complete failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to complete" });
  }
});

/* ── PATCH /:id/fail { reason } ───────────────────────────────────── */
router.patch("/:id/fail", requirePermission("manualBookings", "WRITE"), async (req: any, res: any) => {
  try {
    const found = await loadForStaff(req);
    if (!found) return res.status(404).json(NOT_FOUND);
    const { doc } = found;
    if (doc.status !== "REQUESTED" && doc.status !== "IN_PROGRESS") {
      return res.status(409).json({ ok: false, code: "CLOSED", error: "This request is closed." });
    }
    const reason = str(req.body?.reason);
    if (!reason) return res.status(400).json({ ok: false, code: "REASON_REQUIRED", error: "A reason is required." });
    if (reason.length > 500) return res.status(400).json({ ok: false, error: "A reason is at most 500 characters." });
    // A passenger with an uploaded pass IS checked in: failing the whole
    // request would hide that pass from them. Complete it instead.
    if (doc.items.some((i: any) => i.status === "CHECKED_IN" && i.file?.s3Key)) {
      return res.status(409).json({
        ok: false,
        code: "HAS_BOARDING_PASS",
        error: "Some passengers already have a boarding pass. Complete the request and give a reason for the others.",
      });
    }
    for (const i of doc.items) {
      if (i.status !== "FAILED") {
        i.status = "FAILED";
        i.failureReason = reason;
      }
    }
    doc.status = "FAILED";
    doc.failureReason = reason;
    doc.failedAt = new Date();
    doc.closedBy = mongoose.isValidObjectId(callerId(req)) ? new mongoose.Types.ObjectId(callerId(req)) : null;
    doc.closedByName = personName(req.user) || str(req.user?.email);
    await doc.save();
    const email = await sendWebCheckinOutcomeEmail(doc.toObject());
    const c: AnyObj | null = await Customer.findById(doc.workspaceId).select("legalName name companyName").lean();
    res.json({ ok: true, request: serializeForStaff(doc.toObject(), { company: companyName(c), booking: found.booking }), email });
  } catch (err: any) {
    if (isVersionError(err)) return res.status(409).json(STALE);
    logger.error("[WEBCHECKIN] fail failed", { error: err?.message });
    res.status(500).json({ ok: false, error: "Failed to mark as failed" });
  }
});

export default router;
