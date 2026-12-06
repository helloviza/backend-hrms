// apps/backend/src/services/bookingDocuments.ts
//
// BOOKING DOCUMENTS on an approval request — the tickets and vouchers its
// requester, approver and Workspace Leaders may download.
//
//   • Which files: the ticket / voucher attachments of the manual booking that
//     completed the request (meta.bookingDocuments, bytes in S3), and files ops
//     uploaded on the queue's old Mark Processed (meta.attachments, kind
//     "admin_pdf", local disk). Never a manual booking's "internal" or
//     legacy "other" files and never proposal option PDFs (supplier quotes,
//     staff only).
//   • Who: requestDocumentsVisibleTo — Travel Desk staff inside their queue
//     scope, the requester, the approver, Workspace Leaders of the request's
//     own company, and (approval workflow) everyone on its chain — watchers
//     included — and its travel admins. Everyone else gets 404 (not 403: a request of
//     another company does not exist for them).
//   • How: GET /api/approvals/requests/:id/documents/:docId/download streams the
//     file; customers never receive a URL or an S3 key, only { id, name, type,
//     size }.
//
// syncRequestFromManualBooking is the Book Now → manual booking → Booked path:
// a manual booking linked to a request (source ADMIN_QUEUE, sourceBookingId =
// request id) that is saved Done (CONFIRMED) completes the request through the
// one markRequestDone path — documents from the booking, final prices from the
// booking (staff-only fields), and the "booking done" email via the outbox
// with the documents attached. Saved Pending / WIP, the request stays (or
// becomes) "Booking in progress". A request already booked gets its document
// list refreshed — and, when that brings customer documents it was never
// sent, ONE "documents ready" email with just those (never a file twice:
// meta.documentsEmailed lists every attachment id already emailed).
import fs from "fs";
import mongoose from "mongoose";
import ApprovalRequest from "../models/ApprovalRequest.js";
import ManualBooking from "../models/ManualBooking.js";
import { actorStamp } from "./actorNames.js";
import { markRequestDone, notifyDocumentsReady, notifyRequesterProgress } from "./approvalProgress.js";
import {
  caseInQueueScope,
  isManagerOrLeaderOfRequest,
  isOwnerOfRequest,
  leaderCustomerIdsForSession,
} from "../routes/approvals.security.js";
import { requestDocuments, publicDocuments, CUSTOMER_DOC_TYPES as CUSTOMER_TYPES, type RequestDocument } from "./requestDocumentList.js";
import { isPartnerLeadCase } from "./partnerLeadCase.js";
import { actsAsWorkspaceLeader } from "./activeMembership.js";
import { isWorkflowParticipant } from "./approvalWorkflow/engine.js";
import { isDeskAdmin } from "./travelDeskPhase.js";
import { itemKeyOf } from "./requestItems.js";
import { PREF_LABEL } from "./travelDeskEdits.js";

export { requestDocuments, publicDocuments, type RequestDocument };

type AnyObj = Record<string, any>;

/** S3 bytes, loaded lazily: utils/s3Upload reads config/env on import. */
async function s3Bytes(key: string): Promise<Buffer> {
  const { getObjectBuffer } = await import("../utils/s3Upload.js");
  return getObjectBuffer(key);
}
const str = (v: any) => String(v ?? "").trim();

/**
 * May the caller see (and download) this request's booking documents? Staff
 * inside their queue scope; the requester; the approver / leaders copied on
 * the request; a Workspace Leader of the request's own company.
 */
export async function requestDocumentsVisibleTo(req: AnyObj, doc: AnyObj): Promise<boolean> {
  if (!doc) return false;
  if (caseInQueueScope(req, doc)) return true;
  // A partner lead case's documents are the student's tickets and vouchers:
  // the partner (its Workspace Leaders) sees their status only, through the
  // partner tracker, never the files. Its requester is a system user.
  if (isPartnerLeadCase(doc)) return false;
  const user = req?.user || {};
  if (isOwnerOfRequest(doc, user) || isManagerOrLeaderOfRequest(doc, user)) return true;
  // Approval workflow (§24.3 c): everyone on the chain — any step's approver or a watcher such
  // as the reporting manager — and the request's travel admins get the closure, so may open it.
  const email = str(user.email).toLowerCase();
  if (isWorkflowParticipant(doc, email) || isDeskAdmin(doc, email)) return true;

  const sameWorkspace = !!doc.workspaceId && str(doc.workspaceId?._id || doc.workspaceId) === str(req.workspaceObjectId || req.workspaceId);
  // A Leader in this company (a second company's membership roles).
  if (sameWorkspace && (await actsAsWorkspaceLeader(req))) return true;
  const leaderOf = await leaderCustomerIdsForSession(req, str(user.email));
  return leaderOf.includes(str(doc.customerId));
}

/** Streams one document; false when it is not one of the request's booking documents. */
export async function sendRequestDocument(res: AnyObj, doc: AnyObj, docId: string): Promise<boolean> {
  const found = requestDocuments(doc).find((d) => d.id === docId);
  if (!found) return false;
  const name = found.name.replace(/["\r\n]/g, "");
  if (found._s3Key) {
    const bytes = await s3Bytes(found._s3Key);
    res.setHeader("Content-Type", found.mime || "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.setHeader("Content-Length", String(bytes.length));
    res.end(bytes);
    return true;
  }
  if (found._localPath && fs.existsSync(found._localPath)) {
    res.setHeader("Content-Type", found.mime || "application/pdf");
    res.download(found._localPath, name);
    return true;
  }
  return false;
}

/** Mail attachments for the "booking done" email: fetched from S3 at send time (retries too). */
function emailAttachmentsOf(docs: AnyObj[]) {
  return docs
    .filter((d) => CUSTOMER_TYPES.has(str(d?.type).toLowerCase()) && str(d?.s3Key))
    .map((d) => ({ filename: str(d.filename) || "document.pdf", s3Key: str(d.s3Key), contentType: str(d.mime) || "application/pdf" }));
}

/* ───────────────────────── manual booking → request ───────────────────────── */

const DONE_STATUSES = new Set(["CONFIRMED", "INVOICED"]);
const OPEN_STATUSES = new Set(["PENDING", "WIP"]);

/** The request a manual booking was created for (Book Now), or null. */
export function linkedRequestId(booking: AnyObj): string {
  const id = str(booking?.sourceBookingId);
  return str(booking?.source).toUpperCase() === "ADMIN_QUEUE" && mongoose.isValidObjectId(id) ? id : "";
}

/** The ticket / voucher attachments of a booking as stored on the request (staff-only s3Key). */
function bookingDocsOf(booking: AnyObj) {
  return (Array.isArray(booking?.attachments) ? booking.attachments : [])
    .filter((a: AnyObj) => CUSTOMER_TYPES.has(str(a?.type).toLowerCase()))
    .map((a: AnyObj) => ({
      attachmentId: str(a._id),
      type: str(a.type).toLowerCase(),
      filename: str(a.originalFilename),
      s3Key: str(a.s3Key),
      size: Number(a.size) || 0,
      mime: str(a.mimeType),
      uploadedAt: a.uploadedAt || new Date(),
    }));
}

/** Customer-safe one-liner for the trail: "Ticket issued and shared". */
function bookedText(booking: AnyObj, docs: AnyObj[]): string {
  const t = str(booking?.type).toUpperCase();
  const hasTicket = docs.some((d) => d.type === "ticket");
  const hasVoucher = docs.some((d) => d.type === "voucher");
  if (t.includes("FLIGHT") || hasTicket) return docs.length ? "Ticket issued and shared" : "Ticket issued";
  if (t.includes("HOTEL") || hasVoucher) return docs.length ? "Hotel confirmed and voucher shared" : "Hotel confirmed";
  return docs.length ? "Booking confirmed and documents shared" : "Booking confirmed";
}

/**
 * The request's document list after one booking's save: that booking's
 * entries are replaced by `docs`, every other booking's are kept. A request
 * can have several bookings (one per service), and each used to overwrite the
 * whole list. Entries carry the booking they came from (manualBookingId);
 * entries written before that field existed belong to the booking that last
 * synced (meta.manualBookingId) and are tagged with it here.
 */
function mergedBookingDocs(meta: AnyObj, bookingId: string, docs: AnyObj[]): AnyObj[] {
  const legacyOwner = str(meta?.manualBookingId);
  const existing = (Array.isArray(meta?.bookingDocuments) ? meta.bookingDocuments : []).map((d: AnyObj) => ({
    ...d,
    manualBookingId: str(d?.manualBookingId) || legacyOwner,
  }));
  return [...existing.filter((d: AnyObj) => d.manualBookingId !== bookingId), ...docs.map((d) => ({ ...d, manualBookingId: bookingId }))];
}

export type SyncOutcome = "completed" | "documents_updated" | "in_progress" | "partly_booked" | "none";

/** Request item type → manual booking type (same map as the Book Now prefill, manualBookingPrefill.logic.ts). */
export function bookingTypeOfRequestItem(type: any): string {
  const t = str(type).toLowerCase();
  if (t.includes("flight") || t === "air") return "FLIGHT";
  if (t.includes("hotel") || t === "stay") return "HOTEL";
  if (t.includes("visa")) return "VISA";
  if (t === "cab" || t === "taxi" || t === "transfer") return "CAB";
  if (t === "forex") return "FOREX";
  if (t === "esim") return "ESIM";
  if (t === "holiday" || t === "package") return "HOLIDAYS";
  if (t === "mice" || t === "event" || t === "events") return "EVENTS";
  if (t === "rail" || t === "train") return "TRAIN";
  return "OTHER";
}
/** A booking's type as a service (a TRANSFER booking covers a cab item). */
const serviceOfBooking = (type: any) => (str(type).toUpperCase() === "TRANSFER" ? "CAB" : str(type).toUpperCase());

const SERVICE_NAME: Record<string, string> = {
  FLIGHT: "Flight", HOTEL: "Hotel", CAB: "Cab", VISA: "Visa", FOREX: "Forex", ESIM: "eSIM", HOLIDAYS: "Holiday", EVENTS: "Event", TRAIN: "Train", OTHER: "Other",
};
export const serviceName = (s: string) => SERVICE_NAME[s] || s;

/**
 * The request's services with their keys (§25 F; services/requestItems.ts —
 * old requests: the position key "i<n>").
 */
export function requestServices(doc: AnyObj): Array<{ key: string; index: number; service: string; item: AnyObj }> {
  return (Array.isArray(doc?.cartItems) ? doc.cartItems : []).map((item: AnyObj, index: number) => ({
    key: itemKeyOf(item, index),
    index,
    service: bookingTypeOfRequestItem(item?.type),
    item,
  }));
}

/** One requested service's state: booked by Plumtrips, booked by the client's travel desk, not needed, or still to book. */
export type ServiceState = "BOOKED" | "CLIENT_BOOKED" | "NOT_NEEDED" | "TO_BOOK";
export type ServiceLine = { key: string; index: number; service: string; state: ServiceState; bookingId?: string };

/**
 * Per service, from the request's Done (Confirmed / Invoiced) Book Now
 * bookings and its own record (meta.services[key]: CLIENT_BOOKED /
 * NOT_NEEDED). A booking that names a service (sourceItemKey) covers that
 * service only; a booking that names none — every booking made before keys
 * existed — covers every service of its type, as before.
 */
export function serviceLines(doc: AnyObj, doneBookings: AnyObj[]): ServiceLine[] {
  const items = requestServices(doc);
  const keys = new Set(items.map((i) => i.key));
  const byKey = new Map<string, string>();
  const byType = new Map<string, string>();
  for (const b of doneBookings) {
    const k = str(b?.sourceItemKey);
    if (k && keys.has(k)) {
      if (!byKey.has(k)) byKey.set(k, str(b?._id));
    } else {
      const s = serviceOfBooking(b?.type);
      if (!byType.has(s)) byType.set(s, str(b?._id));
    }
  }
  const own: AnyObj = doc?.meta?.services && typeof doc.meta.services === "object" ? doc.meta.services : {};
  return items.map(({ key, index, service }) => {
    const rec = own[key] || {};
    if (byKey.has(key)) return { key, index, service, state: "BOOKED" as const, bookingId: byKey.get(key) };
    if (str(rec.status) === "CLIENT_BOOKED") return { key, index, service, state: "CLIENT_BOOKED" as const };
    if (str(rec.status) === "NOT_NEEDED") return { key, index, service, state: "NOT_NEEDED" as const };
    if (byType.has(service)) return { key, index, service, state: "BOOKED" as const, bookingId: byType.get(service) };
    return { key, index, service, state: "TO_BOOK" as const };
  });
}

const uniq = (list: string[]) => Array.from(new Set(list));

/**
 * Approval workflow completion ALL_SERVICES_BOOKED (D6), per service (§25 F).
 * `current` is the booking being synced (counted even if its save is not
 * visible to this read yet). `booked` / `missing` are service TYPES (the
 * emails and "Book next: Hotel, Cab" name them); `missingKeys` are the
 * services still to book, in request order.
 */
export async function serviceCoverage(
  doc: AnyObj,
  current: AnyObj,
): Promise<{ booked: string[]; missing: string[]; missingKeys: string[]; lines: ServiceLine[] }> {
  const rows: AnyObj[] = await ManualBooking.find({
    source: "ADMIN_QUEUE",
    sourceBookingId: String(doc._id),
    isActive: { $ne: false },
    status: { $in: Array.from(DONE_STATUSES) },
  })
    .select("_id type status sourceItemKey")
    .lean()
    .exec();
  const done = rows.filter((r) => str(r._id) !== str(current?._id));
  if (DONE_STATUSES.has(str(current?.status).toUpperCase())) done.push(current);
  const lines = serviceLines(doc, done);
  return {
    booked: uniq(lines.filter((l) => l.state === "BOOKED" || l.state === "CLIENT_BOOKED").map((l) => l.service)),
    missing: uniq(lines.filter((l) => l.state === "TO_BOOK").map((l) => l.service)),
    missingKeys: lines.filter((l) => l.state === "TO_BOOK").map((l) => l.key),
    lines,
  };
}

/**
 * Where a request with several services stands, for the customer emails
 * (QC 2026-12-06): `booked` = the service(s) the booking just confirmed
 * (every booked one when none is given), `done` of `total` services booked
 * (booked by Plumtrips or by the client's travel desk; a service marked not
 * needed is not counted in either), `remaining` = what is still to book.
 */
export type ServiceProgress = { booked: string[]; done: number; total: number; remaining: string[] };
export function serviceProgressOf(lines: ServiceLine[], bookingId = ""): ServiceProgress {
  const isBooked = (l: ServiceLine) => l.state === "BOOKED" || l.state === "CLIENT_BOOKED";
  const mine = bookingId ? lines.filter((l) => l.bookingId === bookingId) : [];
  return {
    booked: uniq((mine.length ? mine : lines.filter(isBooked)).map((l) => serviceName(l.service))),
    done: lines.filter(isBooked).length,
    total: lines.filter((l) => l.state !== "NOT_NEEDED").length,
    remaining: uniq(lines.filter((l) => l.state === "TO_BOOK").map((l) => serviceName(l.service))),
  };
}

/**
 * The closure ("Booking processed") of a request with several services
 * (completion ALL_SERVICES_BOOKED): it is complete, so every service not
 * marked not needed is booked — "all N services booked". {} for one service.
 */
export function closureProgressOf(doc: AnyObj): { serviceProgress?: ServiceProgress } {
  const own: AnyObj = doc?.meta?.services && typeof doc.meta.services === "object" ? doc.meta.services : {};
  const live = requestServices(doc).filter((s) => str(own[s.key]?.status) !== "NOT_NEEDED");
  if (live.length < 2) return {};
  return { serviceProgress: { booked: uniq(live.map((s) => serviceName(s.service))), done: live.length, total: live.length, remaining: [] } };
}

/**
 * Staff "mark done" (queue PUT /admin/:id/done, proposal page booking/done)
 * follows the queue's rule for an approval-workflow request that completes
 * when every service is booked (completion ALL_SERVICES_BOOKED, D6): it is
 * done only when no service is still to book — each one booked (by Plumtrips
 * or the client's travel desk) or marked not needed. A partly booked request
 * is finished with "Mark done (rest not needed)" and a note
 * (finishPartlyBooked). Null = may be marked done. Other requests: no rule.
 */
export async function markDoneRefusal(doc: AnyObj): Promise<{ status: 409; code: "SERVICES_NOT_BOOKED"; error: string; missing: string[] } | null> {
  if (str(doc?.workflow?.completion) !== "ALL_SERVICES_BOOKED") return null;
  const cover = await serviceCoverage(doc, {});
  if (!cover.missing.length) return null;
  const missing = cover.missing.map(serviceName);
  return {
    status: 409,
    code: "SERVICES_NOT_BOOKED",
    error: `Not every service on this request is booked yet — still to book: ${missing.join(", ")}. Book ${missing.length === 1 ? "it" : "them"} first, or use "Mark done (rest not needed)" with a note.`,
    missing,
  };
}

/**
 * §25 B: the closure's per-service table — one row per requested service:
 * booked by Plumtrips (booking ref, supplier), booked by the client's travel
 * desk (who, reference), not needed (reason). A request the travel desk
 * booked whole reads "booked by the travel desk" on every row.
 */
export async function serviceTableRows(doc: AnyObj): Promise<Array<{ label: string; text: string }>> {
  const rows: AnyObj[] = await ManualBooking.find({
    source: "ADMIN_QUEUE",
    sourceBookingId: String(doc._id),
    isActive: { $ne: false },
    status: { $in: Array.from(DONE_STATUSES) },
  })
    .select("_id type status sourceItemKey bookingRef supplierName")
    .lean()
    .exec();
  const byId = new Map(rows.map((r) => [str(r._id), r]));
  const lines = serviceLines(doc, rows);
  const items = requestServices(doc);
  const own: AnyObj = doc?.meta?.services || {};
  const desk: AnyObj = doc?.meta?.travelDesk || {};
  const deskWhole = str(desk.state) === "BOOKED" && !Object.values(own).some((s: any) => str(s?.status) === "CLIENT_BOOKED");
  const company = str(doc?.customerName) || "your company";
  return lines.map((l) => {
    const it = items[l.index]?.item || {};
    const m = it.meta || {};
    const where = m.origin && m.destination ? `${m.origin} → ${m.destination}` : str(m.city?.name ?? m.city) || str(m.destination);
    // §25 D: a service the travel desk added says so; changed preferences read "requested → travel desk".
    const label = [serviceName(l.service), where].filter(Boolean).join(" · ") + (m.addedBy ? " (added by travel desk)" : "");
    const dp: AnyObj = m.deskPreferences && typeof m.deskPreferences === "object" ? m.deskPreferences : {};
    const shown = (v: any) => (v === true ? "yes" : v === false ? "no" : str(v) || "—");
    const changed = Object.keys(dp)
      .map((k) => `${PREF_LABEL[k] || k}: ${shown(m[k])} → ${shown(dp[k])}`)
      .join(", ");
    const withChanges = (text: string) => (changed ? `${text}. Travel desk changed: ${changed}` : text);
    if (deskWhole) return { label, text: withChanges(`Booked by ${company}'s travel desk (${[str(desk.bookedBy?.name), str(desk.reference)].filter(Boolean).join(", ")})`) };
    if (l.state === "BOOKED") {
      const b: AnyObj = byId.get(str(l.bookingId)) || {};
      const detail = [str(b.bookingRef), str(b.supplierName)].filter(Boolean).join(", ");
      return { label, text: withChanges(`Booked by Plumtrips${detail ? ` (${detail})` : ""}`) };
    }
    if (l.state === "CLIENT_BOOKED") {
      const s = own[l.key] || {};
      return { label, text: withChanges(`Booked by ${company}'s travel desk (${[str(s.by?.name), str(s.reference)].filter(Boolean).join(", ")})`) };
    }
    if (l.state === "NOT_NEEDED") return { label, text: `Not needed${str(own[l.key]?.reason) ? ` — ${str(own[l.key].reason)}` : ""}` };
    return { label, text: "Not booked" };
  });
}

/** The customer documents of a document list that can be emailed (an S3 file of a customer type). */
const emailable = (list: AnyObj[]) =>
  list.filter((d) => CUSTOMER_TYPES.has(str(d?.type).toLowerCase()) && str(d?.s3Key) && str(d?.attachmentId));

/**
 * Attachment ids the customer was already emailed. Requests booked before
 * meta.documentsEmailed existed: everything on their list then counts as
 * handled (only documents added from now on are new).
 */
function emailedIdsOf(meta: AnyObj): Set<string> {
  if (Array.isArray(meta?.documentsEmailed)) return new Set(meta.documentsEmailed.map(str));
  return new Set(emailable(Array.isArray(meta?.bookingDocuments) ? meta.bookingDocuments : []).map((d) => str(d.attachmentId)));
}

const actorOf = (actor: AnyObj) => ({
  sub: str(actor?.sub || actor?._id || actor?.id),
  email: str(actor?.email).toLowerCase(),
  name: str(actor?.name) || [str(actor?.firstName), str(actor?.lastName)].filter(Boolean).join(" "),
});

/**
 * Called after a manual booking is created, saved or has an attachment added
 * or removed. Never throws (the booking save already succeeded); returns what
 * it did, for the caller's response and for tests.
 */
export async function syncRequestFromManualBooking(
  booking: AnyObj,
  actor: AnyObj,
  // notify: false — repair scripts: refresh the list only, no "documents
  // ready" email and no record of one (send-documents-ready-backfill does that).
  opts: { notify?: boolean } = {},
): Promise<SyncOutcome> {
  const notify = opts.notify !== false;
  const rid = linkedRequestId(booking);
  if (!rid) return "none";
  try {
    const doc: any = await ApprovalRequest.findById(rid).exec();
    if (!doc) return "none";
    const status = str(booking.status).toUpperCase();
    const stage = str(doc.stage).toUpperCase();
    const closed = str(doc.adminState) === "cancelled" || stage === "BOOKING_CANCELLED" || !!doc.meta?.revoked;
    if (closed) return "none";
    const booked = stage === "COMPLETED" || str(doc.adminState) === "done";

    const docs = bookingDocsOf(booking);
    doc.meta = doc.meta || {};
    const merged = mergedBookingDocs(doc.meta, String(booking._id), docs);
    const setDocs = () => {
      doc.meta.manualBookingId = String(booking._id);
      doc.meta.bookingDocuments = merged;
      doc.markModified("meta");
    };

    if (booked) {
      // Already booked: keep the document list in step with the booking (a
      // replaced ticket, a second voucher, a type changed). No new trail
      // row; documents the customer was never sent go out once, in one
      // "documents ready" email.
      const ids = (list: AnyObj[]) => JSON.stringify(list.map((d: AnyObj) => `${str(d.manualBookingId)}:${str(d.attachmentId)}`));
      const unchanged = ids(doc.meta.bookingDocuments || []) === ids(merged) &&
        (doc.meta.bookingDocuments || []).every((d: AnyObj) => str(d.manualBookingId));
      if (unchanged && str(doc.meta.manualBookingId) === String(booking._id)) {
        return "none";
      }
      const emailed = emailedIdsOf(doc.meta);
      const fresh = notify ? emailable(merged).filter((d) => !emailed.has(str(d.attachmentId))) : [];
      setDocs();
      if (fresh.length) doc.meta.documentsEmailed = [...emailed, ...fresh.map((d) => str(d.attachmentId))];
      await doc.save();
      if (fresh.length) {
        // A request with several services (completion ALL_SERVICES_BOOKED) is
        // complete here: the email says they are all booked.
        const progress =
          doc.workflow?.completion === "ALL_SERVICES_BOOKED" && requestServices(doc).length > 1
            ? serviceProgressOf((await serviceCoverage(doc, booking)).lines, String(booking._id))
            : undefined;
        await notifyDocumentsReady(doc, emailAttachmentsOf(fresh), actorOf(actor), progress ? { serviceProgress: progress } : {});
      }
      return "documents_updated";
    }

    // Approval workflow, completion ALL_SERVICES_BOOKED (D6): done only when every
    // requested service has a confirmed booking (or staff mark it done). Until
    // then the request is "Partly booked" and each booking's documents go out
    // as they are confirmed (the documents-ready email).
    if (DONE_STATUSES.has(status) && doc.workflow?.completion === "ALL_SERVICES_BOOKED") {
      const cover = await serviceCoverage(doc, booking);
      if (cover.missing.length) {
        const emailed = emailedIdsOf(doc.meta);
        const fresh = notify ? emailable(merged).filter((d) => !emailed.has(str(d.attachmentId))) : [];
        setDocs();
        const before = JSON.stringify(doc.meta.partlyBooked?.booked || []);
        doc.meta.partlyBooked = { booked: cover.booked, missing: cover.missing, missingKeys: cover.missingKeys, at: new Date() };
        doc.meta.documentsEmailed = [...emailed, ...fresh.map((d) => str(d.attachmentId))];
        const startedNow = stage !== "BOOKING_IN_PROGRESS";
        if (startedNow) {
          doc.stage = "BOOKING_IN_PROGRESS";
          doc.adminState = "in_progress";
        }
        if (before !== JSON.stringify(cover.booked)) {
          doc.history = [
            ...(doc.history || []),
            {
              action: "partly_booked",
              at: new Date(),
              by: str(actor?.sub || actor?._id) || "admin",
              userEmail: str(actor?.email).toLowerCase(),
              comment: `${cover.booked.map(serviceName).join(", ")} booked — still to book: ${cover.missing.map(serviceName).join(", ")}`,
              ...actorStamp(actor, "staff"),
            },
          ];
        }
        await doc.save();
        // Says which service this booking covers and "X of Y services booked — more to follow".
        if (fresh.length) {
          await notifyDocumentsReady(doc, emailAttachmentsOf(fresh), actorOf(actor), {
            serviceProgress: serviceProgressOf(cover.lines, String(booking._id)),
          });
        }
        return "partly_booked";
      }
    }

    if (DONE_STATUSES.has(status)) {
      setDocs();
      if (doc.meta.partlyBooked) {
        const all = Array.from(new Set((doc.cartItems || []).map((i: AnyObj) => bookingTypeOfRequestItem(i?.type))));
        doc.meta.partlyBooked = { ...doc.meta.partlyBooked, booked: all, missing: [], missingKeys: [], completedAt: new Date() };
      }
      const pricing = booking.pricing || {};
      const sell = Number(pricing.grandTotal) || Number(pricing.quotedPrice) || undefined;
      const cost = Number(pricing.actualPrice) || undefined;
      // The email carries every customer document on the request (another
      // booking of the same case may have added some while it was open), and
      // records them as sent.
      const sendNow = emailable(merged);
      await markRequestDone({
        doc,
        admin: actorOf(actor),
        comment: bookedText(booking, docs),
        bookingAmount: sell,
        actualBookingPrice: cost,
        extraAttachments: emailAttachmentsOf(sendNow),
        service: str(booking.type),
      });
      await ApprovalRequest.updateOne({ _id: doc._id }, { $set: { "meta.documentsEmailed": sendNow.map((d) => str(d.attachmentId)) } }).exec();
      return "completed";
    }

    if (OPEN_STATUSES.has(status)) {
      let changed = false;
      if (str(doc.meta.manualBookingId) !== String(booking._id)) {
        doc.meta.manualBookingId = String(booking._id);
        doc.markModified("meta");
        changed = true;
      }
      // Not yet in progress (Book Now's start-booking did not land): start it,
      // once — the same row and email start-booking writes.
      const wasInProgress = stage === "BOOKING_IN_PROGRESS";
      if (!wasInProgress) {
        doc.stage = "BOOKING_IN_PROGRESS";
        doc.adminState = "in_progress";
        doc.history = [
          ...(doc.history || []),
          { action: "booking_started", at: new Date(), by: str(actor?.sub || actor?._id) || "admin", userEmail: str(actor?.email).toLowerCase(), ...actorStamp(actor, "staff") },
        ];
        changed = true;
      }
      if (changed) await doc.save();
      if (!wasInProgress) await notifyRequesterProgress(doc, "booking_started");
      return "in_progress";
    }
    return "none";
  } catch (err: any) {
    console.error("[bookingDocuments] request sync failed", rid, err?.message || err);
    return "none";
  }
}

export class FinishError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

/**
 * "Mark done (rest not needed)" (D11, F1). A request under an approval
 * workflow with completion ALL_SERVICES_BOOKED is "Partly booked" until every
 * requested service has a confirmed booking. When the client no longer needs
 * the rest (e.g. "no cab"), staff finish it here with a note: the request
 * completes like a booked one (booking_done to the requester, copying the
 * approver, Workspace Leaders and travel admins; the watcher FYI), and the
 * services left unbooked are recorded on meta.partlyBooked.notNeeded and named
 * in those emails. Never for a request without a workflow, and never when
 * nothing is booked (that is a cancellation).
 */
export async function finishPartlyBooked(doc: any, actor: AnyObj, rawNote: any): Promise<{ doc: any; message: string; notNeeded: string[] }> {
  const note = str(rawNote).slice(0, 1000);
  if (note.length < 3) throw new FinishError(400, "NOTE_REQUIRED", "Say why the rest is not needed.");
  if (!doc?.workflow || doc.workflow.completion !== "ALL_SERVICES_BOOKED") {
    throw new FinishError(400, "NOT_PARTLY_BOOKED", "Only a partly booked request (approval workflow) can be marked done this way.");
  }
  const stage = str(doc.stage).toUpperCase();
  if (stage === "COMPLETED" || str(doc.adminState) === "done") throw new FinishError(409, "ALREADY_BOOKED", "This request is already booked.");
  if (str(doc.adminState) === "cancelled" || stage === "BOOKING_CANCELLED" || doc.meta?.revoked) {
    throw new FinishError(409, "ALREADY_CANCELLED", "This request is cancelled.");
  }
  if (stage !== "BOOKING_IN_PROGRESS") throw new FinishError(400, "NOT_IN_PROGRESS", "Only a request that is being booked can be marked done.");

  const cover = await serviceCoverage(doc, {});
  if (!cover.booked.length) {
    throw new FinishError(409, "NOTHING_BOOKED", "Nothing is booked on this request yet. Use Cancel request instead.");
  }

  const a = actorOf(actor);
  doc.meta = doc.meta || {};
  const merged: AnyObj[] = Array.isArray(doc.meta.bookingDocuments) ? doc.meta.bookingDocuments : [];
  // Per service (§25 F): each one still to book is recorded as not needed, with the note.
  const services: AnyObj = { ...(doc.meta.services || {}) };
  for (const key of cover.missingKeys) services[key] = { ...(services[key] || {}), status: "NOT_NEEDED", reason: note, by: { email: a.email, name: a.name }, at: new Date() };
  doc.meta.services = services;
  doc.meta.partlyBooked = {
    ...(doc.meta.partlyBooked || {}),
    booked: cover.booked,
    missing: [],
    missingKeys: [],
    notNeeded: cover.missing,
    notNeededNote: note,
    completedAt: new Date(),
    completedBy: { email: a.email, name: a.name },
  };
  doc.markModified("meta");
  const notNeededText = cover.missing.length ? `Not needed: ${cover.missing.map(serviceName).join(", ")}. ` : "";
  const sendNow = emailable(merged);
  const out = await markRequestDone({
    doc,
    admin: a,
    comment: `Marked done by the Travel Desk. ${notNeededText}${note}`,
    extraAttachments: emailAttachmentsOf(sendNow),
  });
  await ApprovalRequest.updateOne({ _id: doc._id }, { $set: { "meta.documentsEmailed": sendNow.map((d) => str(d.attachmentId)) } }).exec();
  return { doc: out.doc, message: out.message, notNeeded: cover.missing };
}
