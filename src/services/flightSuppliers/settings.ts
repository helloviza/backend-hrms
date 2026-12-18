// Which flight suppliers a workspace uses. Stored on
// CustomerWorkspace.flightSuppliers ({ TBO: true, BONTON: false }), a field
// that is never selected by default, so no customer reply can carry it.
// Read fresh on every use (no cache): a switch works at once, everywhere.
//
// "Off" means no call to that supplier for the workspace: no search, quote,
// checkout, status sync or online cancel. Bookings already made stay as they
// are and their cancel / date change goes to the travel desk; checks resume
// when the supplier is switched on again. FLIGHTS only: hotels are not affected.
//
// Rules (changeWorkspaceSupplier / changeSupplierDefault): a demo workspace
// never gets a supplier that is not demoAllowed; with flight booking on, at
// least one supplier that can be used must stay on; every change is audited.
import mongoose from "mongoose";
import CustomerWorkspace from "../../models/CustomerWorkspace.js";
import FlightSupplierAudit from "../../models/FlightSupplierAudit.js";
import SBTBooking from "../../models/SBTBooking.js";
import SBTConfig from "../../models/SBTConfig.js";
import { HOUSE_WORKSPACE_ID } from "../../utils/bookingAccess.js";
import { sbtLogger } from "../../utils/logger.js";
import { nameOrUnknown, userNames, SYSTEM_NAME } from "../actorNames.js";
import { FLIGHT_SUPPLIERS_KEY, readSupplierDefaults } from "./defaults.js";
import { FLIGHT_SUPPLIERS, supplierDef, supplierUsable, switchesOf, type FlightSupplierDef, type FlightSupplierId } from "./registry.js";

type AnyObj = Record<string, any>;

/* ───────────────────────── reading ───────────────────────── */

/** Is the supplier on for this workspace: env master, configured, its own switch, not demo? */
export async function supplierOnFor(id: FlightSupplierId, workspaceId: unknown): Promise<boolean> {
  const d = supplierDef(id)!;
  if (!supplierUsable(d, false)) return false;
  const ws = String(workspaceId ?? "");
  // No workspace on the record / request: what an unset switch means.
  if (!mongoose.isValidObjectId(ws)) return d.whenUnset;
  let doc: AnyObj | null;
  try {
    doc = (await CustomerWorkspace.findById(ws).select("flightSuppliers isDemo").lean()) as AnyObj | null;
  } catch (err: any) {
    if (d.whenUnset) throw err;
    sbtLogger.warn("[flight-suppliers] switch not read — supplier off for this request", { supplier: id, err: err?.message });
    return false; // never on by accident
  }
  return switchesOf(doc?.flightSuppliers)[id] && supplierUsable(d, doc?.isDemo === true);
}

/** The same for a request: its workspace, and never a demo login where that is not allowed. */
export async function supplierOnForRequest(id: FlightSupplierId, req: AnyObj): Promise<boolean> {
  const user = req?.user || {};
  if (!supplierDef(id)!.demoAllowed && (user.isDemoUser === true || user._demoImpersonation)) return false;
  return supplierOnFor(id, req?.workspaceObjectId ?? req?.workspaceId);
}

/** A booking filter for background jobs: only the workspaces this supplier is on for. */
export async function supplierOnBookingFilter(id: FlightSupplierId): Promise<AnyObj> {
  const d = supplierDef(id)!;
  const path = `flightSuppliers.${id}`;
  if (d.whenUnset) {
    const off = await CustomerWorkspace.distinct("_id", { [path]: false });
    return off.length ? { workspaceId: { $nin: off } } : {};
  }
  return { workspaceId: { $in: await CustomerWorkspace.distinct("_id", { [path]: true, ...(d.demoAllowed ? {} : { isDemo: { $ne: true } }) }) } };
}

/** What a customer is told when the workspace's suppliers can't do this (never names one). */
export const NOT_ONLINE = {
  error: "This isn't available online for your company. Please contact the Plumtrips travel desk.",
  code: "NOT_AVAILABLE",
};

/* ───────────────────────── changing ───────────────────────── */

export interface Actor { id?: string; email?: string }
export type ChangeRefusal = { ok: false; status: number; code: string; error: string };
const refuse = (status: number, code: string, error: string): ChangeRefusal => ({ ok: false, status, code, error });
const CHANGED = refuse(409, "CHANGED_ELSEWHERE", "These switches were just changed by someone else. Check them and try again.");

/** Flight booking is on: the workspace's flag; HOUSE always (middleware/requireFeature.ts). */
const flightBookingOn = (ws: AnyObj) => String(ws._id) === HOUSE_WORKSPACE_ID || ws.config?.features?.flightBookingEnabled === true;

const anyUsable = (on: Record<string, boolean>, isDemo: boolean) => FLIGHT_SUPPLIERS.some((d) => on[d.id] && supplierUsable(d, isDemo));

const loadWs = (id: unknown) => CustomerWorkspace.findById(String(id))
  .select("flightSuppliers isDemo config.features.flightBookingEnabled").lean() as Promise<AnyObj | null>;

/** May flight booking be switched on? Not while the workspace has no supplier to sell from. */
export async function flightBookingRefusal(workspaceId: unknown): Promise<ChangeRefusal | null> {
  const ws = await loadWs(workspaceId);
  if (!ws || anyUsable(switchesOf(ws.flightSuppliers), ws.isDemo === true)) return null;
  return refuse(409, "NO_FLIGHT_SUPPLIER", "Switch on a flight supplier for this workspace first.");
}

const auditRow = (a: AnyObj, actor: Actor) => ({
  ...a,
  actorId: mongoose.isValidObjectId(actor.id) ? actor.id : undefined,
  actorEmail: actor.email || undefined,
});

/** One workspace switch. Saved together with its audit row: no audit row, no change. */
export async function changeWorkspaceSupplier(workspaceId: string, id: unknown, enabled: boolean, actor: Actor): Promise<{ ok: true } | ChangeRefusal> {
  const d = supplierDef(id);
  if (!d) return refuse(400, "UNKNOWN_SUPPLIER", "Unknown supplier");
  const ws = mongoose.isValidObjectId(workspaceId) ? await loadWs(workspaceId) : null;
  if (!ws) return refuse(404, "NOT_FOUND", "Workspace not found");
  const isDemo = ws.isDemo === true;
  const before = switchesOf(ws.flightSuppliers);
  if (enabled && isDemo && !d.demoAllowed) return refuse(409, "DEMO_WORKSPACE", `${d.label} is never used for a demo workspace.`);
  if (!enabled && flightBookingOn(ws) && !anyUsable({ ...before, [d.id]: false }, isDemo)) {
    return refuse(409, "LAST_SUPPLIER", `Flight booking is on here, so at least one working supplier must stay on. Switch on another supplier before turning ${d.label} off.`);
  }
  if (ws.flightSuppliers?.[d.id] === enabled) return { ok: true };
  // Only if no switch moved since it was read (two changes at once could turn the last one off).
  const asRead = Object.fromEntries(FLIGHT_SUPPLIERS.map((s) => {
    const v = ws.flightSuppliers?.[s.id];
    return [`flightSuppliers.${s.id}`, typeof v === "boolean" ? v : { $exists: false }];
  }));
  const path = `flightSuppliers.${d.id}`;
  const moved = await CustomerWorkspace.updateOne({ _id: ws._id, ...asRead }, { $set: { [path]: enabled } });
  if (moved.modifiedCount !== 1) return CHANGED;
  const stored = ws.flightSuppliers?.[d.id];
  const from = typeof stored === "boolean" ? stored : null;
  try {
    await FlightSupplierAudit.create(auditRow({ scope: "WORKSPACE", workspaceId: ws._id, supplier: d.id, from, to: enabled }, actor));
  } catch (err) {
    await CustomerWorkspace.updateOne({ _id: ws._id, [path]: enabled }, from === null ? { $unset: { [path]: 1 } } : { $set: { [path]: from } });
    throw err;
  }
  sbtLogger.info("[flight-suppliers] workspace switch changed", { workspaceId: String(ws._id), supplier: d.id, from, to: enabled, by: actor.id });
  return { ok: true };
}

/** One platform default (new workspaces only). Same rules, same audit. */
export async function changeSupplierDefault(id: unknown, enabled: boolean, actor: Actor): Promise<{ ok: true } | ChangeRefusal> {
  const d = supplierDef(id);
  if (!d) return refuse(400, "UNKNOWN_SUPPLIER", "Unknown supplier");
  const before = await readSupplierDefaults();
  if (!enabled && !anyUsable({ ...before, [d.id]: false }, false)) {
    return refuse(409, "LAST_SUPPLIER", `New workspaces need at least one working supplier. Switch on another one before turning ${d.label} off.`);
  }
  if (before[d.id] === enabled) return { ok: true };
  const doc = (await SBTConfig.findOneAndUpdate({ key: FLIGHT_SUPPLIERS_KEY }, { $setOnInsert: { value: {} } }, { upsert: true, new: true }).lean()) as AnyObj;
  const prev = doc.value ?? {};
  const next = { ...prev, defaults: { ...before, [d.id]: enabled } };
  // Only from the value read: two changes at once never overwrite each other.
  const moved = await SBTConfig.updateOne({ _id: doc._id, updatedAt: doc.updatedAt }, { $set: { value: next, updatedBy: String(actor.id || "") } });
  if (moved.modifiedCount !== 1) return CHANGED;
  try {
    await FlightSupplierAudit.create(auditRow({ scope: "DEFAULT", supplier: d.id, from: before[d.id], to: enabled }, actor));
  } catch (err) {
    await SBTConfig.updateOne({ _id: doc._id }, { $set: { value: prev } });
    throw err;
  }
  sbtLogger.info("[flight-suppliers] default changed", { supplier: d.id, from: before[d.id], to: enabled, by: actor.id });
  return { ok: true };
}

/* ───────────────────────── the Super Admin screen ───────────────────────── */

async function historyOf(filter: AnyObj): Promise<AnyObj[]> {
  const rows = (await FlightSupplierAudit.find(filter).sort({ createdAt: -1, _id: -1 }).limit(10).lean()) as AnyObj[];
  const names = await userNames(rows.flatMap((r) => [r.actorId, r.actorEmail]).filter(Boolean));
  return rows.map((r) => ({
    supplier: r.supplier, label: supplierDef(r.supplier)?.label ?? r.supplier, from: r.from ?? null, to: r.to, at: r.createdAt,
    by: r.actorId || r.actorEmail
      ? nameOrUnknown(names.get(String(r.actorId || "")), names.get(String(r.actorEmail || "").toLowerCase()), r.actorEmail)
      : r.source === "MIGRATION" ? "Moved from the old list" : SYSTEM_NAME,
  }));
}

const entry = (d: FlightSupplierDef, enabled: boolean, isDemo: boolean) => ({
  id: d.id, label: d.label, about: d.about, enabled,
  /** Off everywhere, whatever the switch says. */
  offEverywhere: !(d.masterOn() && d.configured()),
  /** Can't be used here at all: a demo workspace. */
  demoBlocked: isDemo && !d.demoAllowed,
});

/** Real bookings that a switch-off would leave to the travel desk, per supplier. */
async function openBookings(workspaceId: unknown): Promise<Record<string, { upcoming: number; waiting: number }>> {
  const nowIst = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 19);
  const real = { workspaceId, isTest: { $ne: true }, testSimulated: { $ne: true }, isDemo: { $ne: true } };
  const out: Record<string, { upcoming: number; waiting: number }> = {};
  for (const d of FLIGHT_SUPPLIERS) {
    // A booking with no provider was made before the second supplier: TBO.
    const mine = { ...real, provider: d.id === "TBO" ? { $in: ["TBO", null] } : d.id };
    const [upcoming, waiting] = await Promise.all([
      SBTBooking.countDocuments({ ...mine, ticketingStatus: "TICKETED", status: "CONFIRMED", departureTime: { $gte: nowIst } }),
      // Not yet confirmed, or a cancellation whose refund is not settled yet.
      SBTBooking.countDocuments({ ...mine, $or: [
        ...(d.id === "BONTON" ? [{ ticketingStatus: "PENDING" }, { "bonton.amendment.state": { $in: ["REQUESTED", "ACCEPTED"] } }] : []),
        { "cancellation.refundStatus": "PENDING" },
      ] }),
    ]);
    out[d.id] = { upcoming, waiting };
  }
  return out;
}

export async function workspaceSuppliersView(workspaceId: string): Promise<AnyObj | null> {
  const ws = mongoose.isValidObjectId(workspaceId) ? await loadWs(workspaceId) : null;
  if (!ws) return null;
  const isDemo = ws.isDemo === true;
  const on = switchesOf(ws.flightSuppliers);
  const [open, history] = await Promise.all([openBookings(ws._id), historyOf({ scope: "WORKSPACE", workspaceId: ws._id })]);
  return {
    suppliers: FLIGHT_SUPPLIERS.map((d) => ({ ...entry(d, on[d.id], isDemo), open: open[d.id] })),
    flightBookingOn: flightBookingOn(ws), isDemo, history,
  };
}

export async function supplierDefaultsView(): Promise<AnyObj> {
  const [on, history] = await Promise.all([readSupplierDefaults(), historyOf({ scope: "DEFAULT" })]);
  return { suppliers: FLIGHT_SUPPLIERS.map((d) => entry(d, on[d.id], false)), history };
}
