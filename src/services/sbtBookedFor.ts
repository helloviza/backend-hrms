/* ── "Booked for": the customer a Plumtrips HOUSE staffer books SBT travel for ──
 * 2026-12-19. A HOUSE staffer books in the HOUSE workspace (wallet, policy and
 * approvals stay HOUSE), so the linked Manual Booking used to land on the House
 * customer and Ops corrected it by hand. Now checkout can carry the customer:
 *
 *   POST /sbt/{flights,hotels}/checkout { bookedForCustomerId }
 *     → resolveCheckoutBookedFor (here): HOUSE staff only, booking in the HOUSE
 *       workspace, an ACTIVE customer that is not House; refused otherwise,
 *       before any money moves. Not kept on a TEST / demo checkout.
 *     → SBTPayment.bookedForCustomerId (services/sbtFulfil.ts createCheckoutHandler)
 *     → every SBT booking the row pays for (paymentFactsForSave → flight / hotel
 *       bookings/save; held-room pay → generate-voucher), never from a body
 *     → clientFor's HOUSE branch (services/sbtManualLink.ts): the Manual Booking
 *       goes to that customer, bookerKind stays HOUSE_STAFF (client editable).
 * Empty = today's behaviour: the House customer.
 */
import mongoose from "mongoose";
import Customer from "../models/Customer.js";
import { HOUSE_CUSTOMER_ID, HOUSE_WORKSPACE_ID } from "../utils/bookingAccess.js";

/** The customer, when `id` names one that exists, is ACTIVE and is not House; else null. */
export async function activeBookedForCustomer(id: unknown): Promise<{ _id: mongoose.Types.ObjectId; name: string } | null> {
  const s = String(id ?? "").trim();
  if (!s || !mongoose.isValidObjectId(s) || s === HOUSE_CUSTOMER_ID) return null;
  const c: any = await Customer.findById(s).select("legalName companyName name status").lean();
  if (!c || String(c.status || "ACTIVE").toUpperCase() !== "ACTIVE") return null;
  return { _id: c._id, name: String(c.legalName || c.companyName || c.name || "") };
}

export type BookedForRefusal = { ok: false; status: number; code: string; error: string };

/**
 * The checkout's "Booked for", validated. `isTravelDesk` = isTravelDeskCaller(req)
 * (SuperAdmin or HOUSE). A field from anyone else is refused, never dropped.
 * Absent / empty → { ok: true } with no customer (House, as today).
 */
export async function resolveCheckoutBookedFor(
  input: unknown,
  ctx: { isTravelDesk: boolean; workspaceId: unknown },
): Promise<{ ok: true; customerId?: mongoose.Types.ObjectId } | BookedForRefusal> {
  if (input === undefined || input === null || String(input).trim() === "") return { ok: true };
  if (!ctx.isTravelDesk) {
    return { ok: false, status: 403, code: "BOOKED_FOR_NOT_ALLOWED", error: "Only Plumtrips staff can book for a customer." };
  }
  // A SuperAdmin booking inside a customer's workspace already books for that
  // customer (clientFor's CLIENT branch); "Booked for" would be ignored there.
  if (String(ctx.workspaceId ?? "") !== HOUSE_WORKSPACE_ID) {
    return { ok: false, status: 400, code: "BOOKED_FOR_NOT_HOUSE", error: "\"Booked for\" applies only to bookings made in the Plumtrips workspace." };
  }
  const c = await activeBookedForCustomer(input);
  if (!c) {
    return { ok: false, status: 400, code: "BOOKED_FOR_INVALID", error: "Pick an active registered client to book for (not Plumtrips House)." };
  }
  return { ok: true, customerId: c._id };
}
