// apps/backend/src/scripts/fix-sbt-linked-manual-bookings.ts
//
// Brings Manual Bookings linked to SBT bookings BEFORE 2026-12-13 in line with
// today's rules (services/sbtManualLink.ts planLinkCorrection):
//   - client = the SBT workspace's own Customer. HOUSE bookings were put on the
//     Customer the house CustomerWorkspace.customerId names (not the house
//     customer); they move to the Plumtrips house customer and are labelled
//     "Plumtrips staff" (sbtLink.bookerKind HOUSE_STAFF).
//   - an SBT booking that is CANCELLED closes its Manual Booking (the old hook
//     only added a note).
//   - cost = what we owe TBO (TBO_NET) where the net is believable.
// Invoiced bookings only get the label; the rest is listed for Finance.
// Never guesses a client: a workspace without a safe link is listed, not moved.
// Never touches a booking whose client was changed by hand (clientMoves —
// planLinkCorrection's CLIENT_CHANGED_BY_HAND; re-checked at apply time).
//
// DRY RUN by default: every driver write is blocked for the whole run.
//
// REQUIRED                 --expect-db=<name>   must equal the connected database
// OPTIONAL                 --ref=<MB-…>         only this booking
// REQUIRED WITH --apply    --expect-count=<n>   must equal the bookings that would change
//
//   MONGO_URI=… npx tsx src/scripts/fix-sbt-linked-manual-bookings.ts --expect-db=<db> [--ref=MB-…]
//   MONGO_URI=… npx tsx src/scripts/fix-sbt-linked-manual-bookings.ts --expect-db=<db> --expect-count=<n> --apply
//
// Reads MONGO_URI from the shell only. Prints booking refs, masked ids and
// amounts — no passenger or client names.
import mongoose from "mongoose";
import ManualBooking from "../models/ManualBooking.js";
import {
  clientFor, planLinkCorrection, correctionHasChanges, linkedBookingInvoiced, SBT_CANCEL_REASON, type LinkCorrection,
} from "../services/sbtManualLink.js";
import { istDateString } from "../utils/dateIST.js";
import { blockDriverWrites } from "./resync-travel-booking-mirrors.js";

type AnyObj = Record<string, any>;
const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const mask = (id: unknown) => (id ? `…${String(id).slice(-6)}` : "∅");
const BY = "SCRIPT fix-sbt-linked-manual-bookings";

export interface PlannedRow { ref: string; mbId: string; plan: LinkCorrection }

/**
 * What really happened to cancellations whose SBT figures are the old ₹3,000
 * estimate (Imran, 2026-12-13). Recorded instead of the SBT booking's figures;
 * null = not known yet (no amount recorded).
 */
export const KNOWN_ACTUALS: Record<string, { refundedAmount: number | null; cancellationCharge: number | null; note: string }> = {
  // Wallet booking: the whole fare was credited back on 12 Dec.
  "MB-2612-0314": { refundedAmount: 11653, cancellationCharge: 0, note: "full credit given 12 Dec; over-credit pending wallet adjustment" },
  // Card booking: no refund recorded anywhere yet.
  "MB-2611-0562": { refundedAmount: null, cancellationCharge: null, note: "refund pending Ops confirmation" },
};

/** Every linked booking and what it needs (reads only). */
export async function planAll(onlyRef?: string): Promise<PlannedRow[]> {
  const db = mongoose.connection.db!;
  const rows = (await ManualBooking.find({ "sbtLink.bookingId": { $exists: true }, ...(onlyRef ? { bookingRef: onlyRef } : {}) })
    .sort({ bookingRef: 1 }).lean()) as AnyObj[];
  const out: PlannedRow[] = [];
  for (const mb of rows) {
    const coll = mb.sbtLink.model === "SBTHotelBooking" ? "sbthotelbookings" : "sbtbookings";
    const sbt = await db.collection(coll).findOne({ _id: mb.sbtLink.bookingId });
    if (!sbt) { out.push({ ref: mb.bookingRef, mbId: String(mb._id), plan: { blocked: ["SBT booking not found"] } }); continue; }
    const plan = planLinkCorrection({ mb, sbt, client: await clientFor(sbt), invoiced: await linkedBookingInvoiced(mb) });
    const actuals = KNOWN_ACTUALS[mb.bookingRef];
    if (actuals && plan.close) plan.close = { sbtStatus: plan.close.sbtStatus, actuals };
    else if (actuals) plan.blocked.push("known actuals listed, but the booking is not being closed: not recorded");
    out.push({ ref: mb.bookingRef, mbId: String(mb._id), plan });
  }
  return out;
}

/** Apply one plan. Guarded on the values it was planned from. */
export async function applyOne(row: PlannedRow, now = new Date()): Promise<boolean> {
  const { plan } = row;
  const mb: any = await ManualBooking.findById(row.mbId);
  if (!mb) return false;
  // Changed by hand since the plan was made: leave it (see planLinkCorrection).
  if (Array.isArray(mb.clientMoves) && mb.clientMoves.length) return false;
  if (plan.client && String(mb.workspaceId) !== plan.client.from) return false;
  if (plan.close && mb.status === "CANCELLED") return false;

  const lines: string[] = [];
  if (plan.client) {
    mb.workspaceId = new mongoose.Types.ObjectId(plan.client.to);
    lines.push(`client corrected to the SBT workspace's own client${plan.bookerKind === "HOUSE_STAFF" ? " (Plumtrips house — booked by Plumtrips staff)" : ""}`);
  }
  if (plan.bookerKind) mb.set("sbtLink.bookerKind", plan.bookerKind);
  if (plan.close) {
    mb.status = "CANCELLED";
    mb.cancelledAt = now;
    mb.cancellationReason = SBT_CANCEL_REASON;
    mb.set("sbtLink.sbtStatus", plan.close.sbtStatus);
    mb.set("sbtLink.syncedAt", now);
    const a = plan.close.actuals;
    if (a) {
      mb.set("sbtLink.refundedAmount", a.refundedAmount ?? undefined);
      mb.set("sbtLink.cancellationCharge", a.cancellationCharge ?? undefined);
      mb.set("sbtLink.figuresBy", BY);
      const amounts = a.refundedAmount !== null ? ` — refund ₹${a.refundedAmount.toLocaleString("en-IN")}, charge ₹${(a.cancellationCharge ?? 0).toLocaleString("en-IN")}` : "";
      lines.push(`cancelled to match its SBT booking (${a.note}${amounts})`);
    } else {
      if (plan.close.refundedAmount !== undefined) mb.set("sbtLink.refundedAmount", plan.close.refundedAmount);
      if (plan.close.cancellationCharge !== undefined) mb.set("sbtLink.cancellationCharge", plan.close.cancellationCharge);
      lines.push("cancelled to match its SBT booking");
    }
  }
  if (plan.pricing) {
    const before = { actualPrice: mb.pricing?.actualPrice, pricingBasis: mb.sbtLink?.pricingBasis };
    mb.set("pricing.actualPrice", plan.pricing.toActual);
    mb.set("pricingLocked.actualPrice", plan.pricing.toActual);
    mb.set("sbtLink.pricingBasis", plan.pricing.basis);
    const history = [...(mb.pricingLocked?.history ?? []), {
      at: now, by: BY, action: "CORRECT", reason: "cost = what we owe TBO (offered fare + add-ons)",
      before, after: { actualPrice: plan.pricing.toActual, pricingBasis: plan.pricing.basis },
    }];
    mb.set("pricingLocked.history", history);
    mb.$locals.allowLockedPricingWrite = true;
    lines.push(`cost ${plan.pricing.fromActual} → ${plan.pricing.toActual} (${plan.pricing.basis})`);
  }
  if (lines.length) mb.notes = [String(mb.notes || "").trim(), `${istDateString(now)} · Corrected: ${lines.join("; ")}.`].filter(Boolean).join("\n");
  await mb.save();
  return true;
}

export function describe(row: PlannedRow): string {
  const p = row.plan;
  const parts: string[] = [];
  if (p.client) parts.push(`client ${mask(p.client.from)} → ${mask(p.client.to)}`);
  if (p.bookerKind) parts.push(`label ${p.bookerKind === "HOUSE_STAFF" ? "Plumtrips staff" : "Client self-booked"}`);
  if (p.close?.actuals) {
    const a = p.close.actuals;
    parts.push(`status → CANCELLED (actuals: ${a.refundedAmount !== null ? `refund ${a.refundedAmount}, charge ${a.cancellationCharge ?? 0}` : "no amounts"}; note "${a.note}")`);
  } else if (p.close) parts.push(`status → CANCELLED (SBT ${p.close.sbtStatus}${p.close.refundedAmount !== undefined ? `, refund ${p.close.refundedAmount}` : ""}${p.close.cancellationCharge !== undefined ? `, charge ${p.close.cancellationCharge}` : ""})`);
  if (p.pricing) parts.push(`cost ${p.pricing.fromActual} → ${p.pricing.toActual} (${p.pricing.basis}; Diff +${(p.pricing.fromActual - p.pricing.toActual).toFixed(2)})`);
  if (p.blocked.length) parts.push(`LEFT FOR OPS: ${p.blocked.join(" | ")}`);
  return `${row.ref}  ${parts.join("; ") || "nothing to change"}`;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI not set");
  const expectDb = arg("expect-db");
  if (!expectDb) throw new Error("--expect-db=<name> is required");
  if (!apply) blockDriverWrites();
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    const db = mongoose.connection.db!.databaseName;
    console.log(`TARGET host=${mongoose.connection.host} db=${db} mode=${apply ? "APPLY" : "DRY RUN"}`);
    if (db !== expectDb) throw new Error(`connected to ${db}, expected ${expectDb}`);
    const rows = await planAll(arg("ref"));
    const changing = rows.filter((r) => correctionHasChanges(r.plan));
    for (const r of rows) console.log(describe(r));
    console.log(`\nlinked bookings ${rows.length} · would change ${changing.length} · left for ops ${rows.filter((r) => r.plan.blocked.length).length}`);
    if (!apply) return;
    const expect = Number(arg("expect-count"));
    if (!Number.isInteger(expect) || expect !== changing.length) throw new Error(`--expect-count=${arg("expect-count")} does not match ${changing.length}`);
    let done = 0;
    for (const r of changing) if (await applyOne(r)) done += 1;
    console.log(`applied ${done} of ${changing.length}`);
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && /fix-sbt-linked-manual-bookings\.(ts|js)$/.test(process.argv[1].replace(/\\/g, "/"))) {
  main().catch((e) => { console.error(e?.message || e); process.exit(1); });
}
