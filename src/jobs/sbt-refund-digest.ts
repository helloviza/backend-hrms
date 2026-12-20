// Daily Ops email, 10:00 IST: SBT refunds pending for more than 24 hours —
// flights and hotels waiting on TBO's refund (AWAITING_SUPPLIER) or stuck with
// Ops (NEEDS_OPS). Sent only when there is at least one. One email a day even
// with several App Runner instances: the day is claimed in Mongo first.
// Same rows as Admin → Booking Refunds (models/SBTFlightRefund.ts,
// models/SBTHotelRefund.ts); the expected amount is services/sbtRefundExpected.ts.
import cron from "node-cron";
import mongoose from "mongoose";
import logger from "../utils/logger.js";
import { sendMail } from "../utils/mailer.js";
import SBTFlightRefund from "../models/SBTFlightRefund.js";
import SBTHotelRefund from "../models/SBTHotelRefund.js";
import SBTBooking from "../models/SBTBooking.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import User from "../models/User.js";
import { DESK_EMAIL, personName } from "../services/actorNames.js";
import { flightExpectedRefund, hotelExpectedRefund } from "../services/sbtRefundExpected.js";

type AnyObj = Record<string, any>;

const H = 3_600_000;
export const PENDING_OVER_MS = 24 * H;
// FRONTEND_ORIGIN may list several origins (CORS): the first is the app.
const FRONTEND = String(process.env.FRONTEND_ORIGIN || "https://plumbox.plumtrips.com").split(",")[0].trim();

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));
const inr = (n: number | null | undefined) => (n == null ? "—" : `₹${(Math.round(n * 100) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`);

export function ageText(ms: number): string {
  const h = Math.floor(ms / H);
  return h < 48 ? `${h} h` : `${Math.floor(h / 24)} d ${h % 24} h`;
}

export interface DigestRow {
  type: "FLIGHT" | "HOTEL"; booking: string; what: string; customer: string;
  paidBy: "Wallet" | "Card"; expected: number | null; status: string; ageMs: number; refundId: string;
}

/** The refunds pending for more than 24 h, oldest first (test / demo bookings left out). */
export async function pendingRefundRows(now: Date = new Date()): Promise<DigestRow[]> {
  const q = { status: { $in: ["AWAITING_SUPPLIER", "NEEDS_OPS"] }, detectedAt: { $lte: new Date(now.getTime() - PENDING_OVER_MS) } };
  const [flights, hotels] = await Promise.all([
    SBTFlightRefund.find(q).sort({ detectedAt: 1 }).limit(500).lean() as Promise<AnyObj[]>,
    SBTHotelRefund.find(q).sort({ detectedAt: 1 }).limit(500).lean() as Promise<AnyObj[]>,
  ]);
  const fDocs = new Map(((await SBTBooking.find({ _id: { $in: flights.map((r) => r.bookingDocId) } }).lean()) as AnyObj[]).map((d) => [String(d._id), d]));
  const hDocs = new Map(((await SBTHotelBooking.find({ _id: { $in: hotels.map((r) => r.bookingDocId) } }).lean()) as AnyObj[]).map((d) => [String(d._id), d]));
  const docs = [...fDocs.values(), ...hDocs.values()];
  const wsIds = [...new Set(docs.map((d) => String(d.workspaceId ?? "")).filter((x) => mongoose.Types.ObjectId.isValid(x)))];
  const userIds = [...new Set(docs.map((d) => String(d.userId ?? "")).filter((x) => mongoose.Types.ObjectId.isValid(x)))];
  const wsName = new Map(((await CustomerWorkspace.find({ _id: { $in: wsIds } }).select("companyName").lean()) as AnyObj[]).map((w) => [String(w._id), w.companyName]));
  const userName = new Map(((await User.find({ _id: { $in: userIds } }).lean()) as AnyObj[]).map((u) => [String(u._id), personName(u)]));
  const customerOf = (d: AnyObj) => [wsName.get(String(d.workspaceId)), userName.get(String(d.userId))].filter(Boolean).join(" · ") || "—";

  const rows: DigestRow[] = [];
  for (const r of flights) {
    const d = fDocs.get(String(r.bookingDocId));
    if (!d || d.isTest === true || d.isDemo === true) continue;
    const exp = r.status === "AWAITING_SUPPLIER" ? await flightExpectedRefund(r, d).catch(() => null) : null;
    rows.push({
      type: "FLIGHT", refundId: String(r._id), status: r.status,
      booking: `PNR ${d.pnr || "—"} · ${[d.origin?.code, d.destination?.code].filter(Boolean).join("-") || "—"}`,
      what: r.kind === "BOOKING" ? "Whole booking" : r.label || r.unitKey, customer: customerOf(d),
      paidBy: d.paymentMode === "official" ? "Wallet" : "Card", expected: exp?.amount ?? null,
      ageMs: now.getTime() - new Date(r.detectedAt).getTime(),
    });
  }
  for (const r of hotels) {
    const d = hDocs.get(String(r.bookingDocId));
    if (!d || d.isTest === true || d.isDemo === true) continue;
    rows.push({
      type: "HOTEL", refundId: String(r._id), status: r.status,
      booking: `${d.hotelName || "Hotel"} · conf. ${d.confirmationNo || "—"}`,
      what: r.kind === "BOOKING" ? "Whole booking" : r.label || r.unitKey, customer: customerOf(d),
      paidBy: d.paymentMode === "official" ? "Wallet" : "Card",
      expected: r.status === "AWAITING_SUPPLIER" ? hotelExpectedRefund(r, d).amount : null,
      ageMs: now.getTime() - new Date(r.detectedAt).getTime(),
    });
  }
  return rows.sort((a, b) => b.ageMs - a.ageMs);
}

export function digestHtml(rows: DigestRow[]): string {
  const th = 'style="text-align:left;padding:6px 8px;border-bottom:2px solid #e5e7eb;font-size:12px;color:#475569"';
  const td = 'style="padding:6px 8px;border-bottom:1px solid #f1f5f9;font-size:13px;vertical-align:top"';
  return `<p>${rows.length} SBT refund${rows.length === 1 ? " has" : "s have"} been pending for more than 24 hours.</p>
<table style="border-collapse:collapse;width:100%">
<tr><th ${th}>Booking</th><th ${th}>Type</th><th ${th}>Cancelled</th><th ${th}>Customer</th><th ${th}>Paid by</th><th ${th}>Expected from TBO</th><th ${th}>Status</th><th ${th}>Age</th></tr>
${rows.map((r) => `<tr><td ${td}>${esc(r.booking)}</td><td ${td}>${r.type === "HOTEL" ? "Hotel" : "Flight"}</td><td ${td}>${esc(r.what)}</td><td ${td}>${esc(r.customer)}</td><td ${td}>${r.paidBy}</td><td ${td}>${inr(r.expected)}</td><td ${td}>${r.status === "NEEDS_OPS" ? "Needs Ops" : "Awaiting TBO refund"}</td><td ${td}>${ageText(r.ageMs)}</td></tr>`).join("\n")}
</table>
<p style="font-size:12px;color:#64748b">Expected = what TBO should refund us (cost basis) from the hotel tier / fare rule at the cancel time — check against the TBO credit note. Confirm in <a href="${FRONTEND}/admin/sbt/booking-refunds">Admin → Booking Refunds</a>.</p>`;
}

/** India date "YYYY-MM-DD". */
const istDay = (d: Date) => new Date(d.getTime() + 5.5 * H).toISOString().slice(0, 10);

/** Claim today's digest (one email a day across instances). */
async function claimDay(day: string): Promise<boolean> {
  try {
    await mongoose.connection.collection("sbtrefunddigestruns").insertOne({ _id: day as any, at: new Date() });
    return true;
  } catch (err: any) {
    if (err?.code === 11000) return false;
    throw err;
  }
}

export async function runSbtRefundDigest(now: Date = new Date()): Promise<{ sent: boolean; rows: number; skipped?: string }> {
  if (!(await claimDay(istDay(now)))) return { sent: false, rows: 0, skipped: "already run today" };
  const rows = await pendingRefundRows(now);
  if (!rows.length) return { sent: false, rows: 0 };
  await sendMail({
    template: "sbt.refund-digest",
    to: DESK_EMAIL,
    subject: `[SBT] ${rows.length} refund${rows.length === 1 ? "" : "s"} pending over 24 h`,
    kind: "NOTIFICATIONS",
    html: digestHtml(rows),
  } as any);
  return { sent: true, rows: rows.length };
}

export function startSbtRefundDigestCron(): void {
  cron.schedule("0 10 * * *", async () => {
    try {
      const r = await runSbtRefundDigest();
      logger.info("[SBTRefundDigest] run", r);
    } catch (err: any) {
      logger.error("[SBTRefundDigest] run failed", { error: err?.message });
    }
  }, { timezone: "Asia/Kolkata" });
  logger.info("[SBTRefundDigest] Cron scheduled — daily 10:00 IST");
}
