// apps/backend/src/services/bookingEmails/documents.ts
//
// The files a booking ticket / voucher email carries
// (docs/audits/booking-emails-plan.md §7.2):
//
//   SBT flight   the e-ticket for the whole trip (every leg), rendered with
//                hideFare — no price anywhere — to a PDF;
//   SBT hotel    the hotel voucher from the CUSTOMER view of the booking
//                (costs stripped, as the browser gets it), hideFare, to a PDF;
//                refused NOT_RECONCILED until the booking is reconciled;
//   Manual       the Manual Booking files the sender chose — customer
//                document types only (ticket / voucher / document), sent as
//                uploaded; never "internal" or legacy "other".
//
// A TEST booking's PDF keeps the TEST banner. A generated PDF is rendered by
// the html→pdf Lambda, else in-process Puppeteer, and stored at
// booking-emails/<kind>/<bookingId>/<sendId>.pdf so a retry re-reads the same
// file and the log can name it. Any render / store failure throws
// BookingEmailError — the caller fails the send; an email never goes out
// without its file.
import { generateHotelVoucherHTML } from "@plumtrips/shared/voucher-templates/hotelVoucherGenerator";
import { sbtHotelVoucherParamsOf, HotelVoucherNotReconciled, isHotelVoucherReconciled } from "@plumtrips/shared/voucher-templates/sbtHotelVoucherParams";
import { PLUMTRIPS_LOGO } from "@plumtrips/shared/voucher-templates/brandAssets";
import { isTestBooking, withTestBanner } from "@plumtrips/shared/voucher-templates/testBanner";
import type { OfferItem } from "@plumtrips/shared/voucher-templates/ticketGenerator";
import SBTConfig from "../../models/SBTConfig.js";
import SBTBooking from "../../models/SBTBooking.js";
import SBTHotelBooking from "../../models/SBTHotelBooking.js";
import { CUSTOMER_DOCUMENT_TYPES } from "../../models/ManualBooking.js";
import type { BookingEmailAttachment, BookingEmailKind } from "../../models/BookingEmailLog.js";
import { sbtTicketHTML, orderLegs } from "../sbtTicket.js";
import { activeVoucherOffer } from "../voucherOffers.js";
import { customerHotelBooking } from "../sbtQuote.js";
import { invokeRendererLambda } from "../voucherLambdaRenderer.js";
import { renderHtmlToPdf } from "../voucherPdfRenderer.js";
import { putObjectAtKey } from "../../utils/s3Upload.js";
import { getCompanySettings } from "../../utils/companySettings.js";
import logger from "../../utils/logger.js";

type AnyObj = Record<string, any>;

export type BookingEmailErrorCode =
  | "NOT_RECONCILED"
  | "RENDER_FAILED"
  | "STORE_FAILED"
  | "NO_ATTACHMENTS"
  | "INVALID_ATTACHMENT"
  | "ATTACHMENTS_TOO_LARGE"
  | "NO_RECIPIENTS"
  | "NOT_FOUND"
  | "NOT_SBT_LINKED"
  | "TOO_SOON"
  | "RATE_LIMITED"
  | "ENQUIRY";

export class BookingEmailError extends Error {
  constructor(public code: BookingEmailErrorCode, message: string, public status = 409) {
    super(message);
  }
}

export type DocumentFile = BookingEmailAttachment & { contentType: string };

/** The S3 key a generated PDF is stored at. */
export function generatedPdfKey(kind: BookingEmailKind, bookingId: unknown, sendId: unknown): string {
  return `booking-emails/${kind}/${String(bookingId)}/${String(sendId)}.pdf`;
}

/** HTML → PDF: the deployed Lambda first, in-process Puppeteer if it fails. Throws RENDER_FAILED. */
export async function renderPdf(html: string): Promise<Buffer> {
  try {
    return await invokeRendererLambda(html);
  } catch (lambdaErr: any) {
    logger.warn("[booking-emails] Lambda render failed; trying in-process", { error: lambdaErr?.message });
    try {
      return await renderHtmlToPdf(html);
    } catch (err: any) {
      throw new BookingEmailError("RENDER_FAILED", `The PDF could not be rendered: ${err?.message || err}`, 502);
    }
  }
}

async function storePdf(kind: BookingEmailKind, bookingId: unknown, sendId: unknown, filename: string, buffer: Buffer): Promise<DocumentFile> {
  const key = generatedPdfKey(kind, bookingId, sendId);
  try {
    await putObjectAtKey({ key, buffer, mime: "application/pdf" });
  } catch (err: any) {
    throw new BookingEmailError("STORE_FAILED", `The PDF could not be stored: ${err?.message || err}`, 502);
  }
  return { filename, s3Key: key, source: "GENERATED", attachmentId: null, size: buffer.length, contentType: "application/pdf" };
}

const safeName = (s: unknown) => String(s ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);

/** The e-ticket HTML for an email: whole trip, no price, TEST banner when it is a TEST booking. */
export async function flightTicketHtmlForEmail(legs: AnyObj[]): Promise<string> {
  const ordered = orderLegs(legs);
  const html = await sbtTicketHTML(ordered, { hideFare: true, offer: await activeVoucherOffer("flight") });
  return ordered.some((l) => isTestBooking(l)) ? withTestBanner(html) : html;
}

/** The enabled hotel offers (SBTConfig "offers".hotel), as the SBT pages read them. */
async function hotelOffers(): Promise<OfferItem[]> {
  try {
    const doc = (await SBTConfig.findOne({ key: "offers" }).lean()) as AnyObj | null;
    const list = Array.isArray(doc?.value?.hotel) ? doc!.value.hotel : [];
    return list.filter((o: AnyObj) => o?.enabled);
  } catch {
    return [];
  }
}

/** The hotel voucher HTML for an email: customer view, no price, TEST banner when it is a TEST booking. */
export async function hotelVoucherHtmlForEmail(booking: AnyObj, now: Date = new Date()): Promise<string> {
  let params;
  try {
    params = await sbtHotelVoucherParamsOf(customerHotelBooking(booking), {
      hideFare: true,
      showPrintButton: false,
      logoBodyBase64: PLUMTRIPS_LOGO.src,
      offers: await hotelOffers(),
      supportEmail: (await getCompanySettings()).supportEmail,
      now,
    });
  } catch (err: any) {
    if (err instanceof HotelVoucherNotReconciled || err?.code === "NOT_RECONCILED") {
      throw new BookingEmailError("NOT_RECONCILED", err.message);
    }
    throw err;
  }
  const html = await generateHotelVoucherHTML(params);
  return isTestBooking(booking) ? withTestBanner(html) : html;
}

/** The SBT booking a Manual Booking mirrors (its sbtLink), with every leg of a flight trip. */
export type LinkedSbt = { kind: "SBT_FLIGHT" | "SBT_HOTEL"; booking: AnyObj; legs: AnyObj[] };

export async function linkedSbtOf(mb: AnyObj): Promise<LinkedSbt | null> {
  const link = mb?.sbtLink;
  if (!link?.bookingId) return null;
  if (link.model === "SBTHotelBooking") {
    const booking = (await SBTHotelBooking.findById(link.bookingId).lean()) as AnyObj | null;
    return booking ? { kind: "SBT_HOTEL", booking, legs: [booking] } : null;
  }
  const booking = (await SBTBooking.findById(link.bookingId).lean()) as AnyObj | null;
  if (!booking) return null;
  const legs = booking.multiCityGroupId
    ? ((await SBTBooking.find({ multiCityGroupId: booking.multiCityGroupId, userId: booking.userId }).lean()) as AnyObj[])
    : [booking];
  return { kind: "SBT_FLIGHT", booking, legs: legs.length ? legs : [booking] };
}

/** The Manual Booking files chosen — customer document types only, as uploaded. */
function pickUploads(booking: AnyObj, attachmentIds: string[] | undefined): DocumentFile[] {
  const ids = [...new Set((attachmentIds || []).map(String))];
  const files: AnyObj[] = Array.isArray(booking?.attachments) ? booking.attachments : [];
  return ids.map((id) => {
    const f = files.find((a) => String(a?._id) === id);
    if (!f || !CUSTOMER_DOCUMENT_TYPES.has(String(f.type))) {
      throw new BookingEmailError("INVALID_ATTACHMENT", "Only this booking's ticket, voucher or document files can be sent.", 400);
    }
    return {
      filename: String(f.originalFilename || "document"),
      s3Key: String(f.s3Key),
      source: "UPLOAD" as const,
      attachmentId: f._id,
      size: Number(f.size || 0),
      contentType: String(f.mimeType || ""),
    };
  });
}

/**
 * A Manual Booking send's files, checked WITHOUT rendering anything: the
 * chosen files are customer documents of this booking, at least one file, and
 * `generate` only for a booking that mirrors an SBT booking (a hotel one
 * reconciled). Returns the uploads and the SBT booking to generate from.
 */
export async function checkManualDocuments(args: {
  booking: AnyObj;
  attachmentIds?: string[];
  generate?: boolean;
  now?: Date;
}): Promise<{ uploads: DocumentFile[]; linked: LinkedSbt | null }> {
  const uploads = pickUploads(args.booking, args.attachmentIds);
  let linked: LinkedSbt | null = null;
  if (args.generate) {
    linked = await linkedSbtOf(args.booking);
    if (!linked) {
      throw new BookingEmailError("NOT_SBT_LINKED", "Only a booking made online (SBT) has an e-ticket or voucher to generate.", 400);
    }
    if (linked.kind === "SBT_HOTEL" && !isHotelVoucherReconciled(linked.booking, args.now ?? new Date())) {
      throw new BookingEmailError("NOT_RECONCILED", "The hotel booking is still being confirmed with the hotel. Try again in a few minutes.");
    }
  }
  if (!uploads.length && !args.generate) {
    throw new BookingEmailError("NO_ATTACHMENTS", "Choose at least one ticket, voucher or document to send.", 400);
  }
  return { uploads, linked };
}

/** The file name a generated e-ticket / voucher gets. */
export function generatedFilename(linked: LinkedSbt): string {
  if (linked.kind === "SBT_HOTEL") {
    return `Hotel-voucher-${safeName(linked.booking.confirmationNo || linked.booking.bookingId) || "booking"}.pdf`;
  }
  return `E-ticket-${safeName(orderLegs(linked.legs)[0]?.pnr) || "booking"}.pdf`;
}

/**
 * The files for one send. `legs`: every leg of a flight trip. MANUAL:
 * `attachmentIds` (the files chosen) and/or `generate` (the mirrored SBT
 * booking's e-ticket / voucher, rendered with hideFare).
 */
export async function documentsFor(args: {
  kind: BookingEmailKind;
  booking: AnyObj;
  legs?: AnyObj[];
  attachmentIds?: string[];
  generate?: boolean;
  sendId: unknown;
  now?: Date;
}): Promise<DocumentFile[]> {
  const { kind, booking, sendId } = args;
  if (kind === "SBT_FLIGHT") {
    const legs = args.legs?.length ? args.legs : [booking];
    const html = await flightTicketHtmlForEmail(legs);
    const pdf = await renderPdf(html);
    return [await storePdf(kind, booking._id, sendId, generatedFilename({ kind, booking, legs }), pdf)];
  }
  if (kind === "SBT_HOTEL") {
    const html = await hotelVoucherHtmlForEmail(booking, args.now);
    const pdf = await renderPdf(html);
    return [await storePdf(kind, booking._id, sendId, generatedFilename({ kind, booking, legs: [booking] }), pdf)];
  }
  // MANUAL: the chosen customer documents, as uploaded, + the generated one.
  const { uploads, linked } = await checkManualDocuments(args);
  if (!linked) return uploads;
  const html = linked.kind === "SBT_HOTEL" ? await hotelVoucherHtmlForEmail(linked.booking, args.now) : await flightTicketHtmlForEmail(linked.legs);
  const pdf = await renderPdf(html);
  return [...uploads, await storePdf(kind, booking._id, sendId, generatedFilename(linked), pdf)];
}
