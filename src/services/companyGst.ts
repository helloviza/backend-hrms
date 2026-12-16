// apps/backend/src/services/companyGst.ts
//
// The GST details the SBT booking pages pre-fill (GET /workspace/settings →
// gstOptions), read from the company's own record — the one Company & Billing
// shows — and the GST that was actually sent to the supplier, kept on the
// booking (supplierGst).
//
// The booking pages used to read CustomerWorkspace.gstNumber / address: a
// partial copy that is blank for most companies. That copy is only a fallback
// now, for a company whose own record has none.
//
// Only the caller's own company: the Customer its workspace points at. The
// HOUSE workspace is the exception — its customerId names an unrelated client
// (utils/bookingAccess.ts) — so HOUSE never reads a linked Customer.
import mongoose from "mongoose";
import Customer from "../models/Customer.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { normalizeGstStatus, validateRegisteredGstin, type GstStatus } from "../utils/customerGst.js";
import { normalizeGstin, stateFromGstin } from "../utils/gstinState.js";
import { HOUSE_WORKSPACE_ID } from "../utils/bookingAccess.js";

type AnyObj = Record<string, any>;

export interface GstOption {
  /** The GST registration's id; "" for a company with a single GSTIN on file. */
  id: string;
  gstin: string;
  state: string;
  label: string;
  isDefault: boolean;
  companyName: string;
  address: string;
  email: string;
  phone: string;
}

export interface CompanyGst {
  gstStatus: GstStatus;
  /** The company's active GSTINs, the default one first. */
  options: GstOption[];
  companyName: string;
  address: string;
  email: string;
  phone: string;
}

export const CUSTOMER_GST_SELECT =
  "name legalName companyName gstStatus gstNumber gstRegistrations registeredAddress address email phone billingPhone contacts onboardingSnapshot";

const text = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");
const first = (...vals: unknown[]) => vals.map(text).find(Boolean) || "";
const joined = (...vals: unknown[]) => vals.map(text).filter(Boolean).join(", ");

/** Digits only, without the +91 / 0 prefix of an Indian number. */
export function gstPhone(v: unknown): string {
  const d = text(v).replace(/\D/g, "");
  if (d.length === 12 && d.startsWith("91")) return d.slice(2);
  if (d.length === 11 && d.startsWith("0")) return d.slice(1);
  return d;
}

/** Pure: what a workspace and its own Customer record say. */
export function companyGstOf(ws: AnyObj | null, customer: AnyObj | null): CompanyGst {
  const c = customer || {};
  const snap: AnyObj = c.onboardingSnapshot || {};
  const a: AnyObj = c.address || {};
  const w: AnyObj = ws?.address || {};
  const company = {
    companyName: first(c.legalName, c.companyName, c.name, ws?.companyName),
    // Same order as Company & Billing (frontend hooks/useCustomerContext.ts).
    address: first(
      snap.registeredAddress,
      c.registeredAddress,
      joined(a.street, a.street2, a.city, a.state, a.country, a.pincode),
      w.line1 ? joined(w.line1, w.line2, w.city, w.state, w.country, w.pincode) : "",
    ),
    email: first(snap.officialEmail, c.email, c.contacts?.officialEmail),
    phone: gstPhone(first(c.billingPhone, c.phone, c.contacts?.primaryPhone)),
  };
  const gstStatus = normalizeGstStatus(c.gstStatus);
  if (gstStatus === "UNREGISTERED") return { gstStatus, options: [], ...company };

  const regs: AnyObj[] = Array.isArray(c.gstRegistrations) ? c.gstRegistrations : [];
  let options: GstOption[];
  if (regs.length) {
    // Registrations are the truth once a company has any (none active = no GSTIN).
    options = regs
      .filter((r) => r?.active !== false && text(r?.gstin))
      .map((r) => {
        const state = first(r.state, stateFromGstin(r.gstin)?.state);
        const ra: AnyObj = r.address || {};
        return {
          id: String(r._id ?? ""),
          gstin: normalizeGstin(r.gstin),
          state,
          label: first(r.label, r.tradeName),
          isDefault: r.isDefault === true,
          companyName: first(r.legalName, company.companyName),
          address: text(ra.line1) ? joined(ra.line1, ra.line2, ra.city, state, ra.country, ra.pincode) : company.address,
          email: first(r.billingEmail, company.email),
          phone: company.phone,
        };
      })
      .sort((x, y) => Number(y.isDefault) - Number(x.isDefault) || x.state.localeCompare(y.state));
  } else {
    // One GSTIN on file. Older ones were never checked: one that cannot be
    // valid is not offered (the supplier would refuse the booking).
    const gstin = normalizeGstin(first(c.gstNumber, ws?.gstNumber));
    options = gstin && !validateRegisteredGstin(gstin)
      ? [{ id: "", gstin, state: stateFromGstin(gstin)?.state || "", label: "", isDefault: true, ...company }]
      : [];
  }
  return { gstStatus, options, ...company };
}

const NONE: CompanyGst = { gstStatus: "NOT_SET", options: [], companyName: "", address: "", email: "", phone: "" };

/** The GST details of the company behind a workspace. `ws` needs customerId,
 *  companyName, gstNumber and address. HOUSE → nothing. */
export async function companyGstForWorkspace(ws: AnyObj | null): Promise<CompanyGst> {
  if (!ws || String(ws._id ?? "") === HOUSE_WORKSPACE_ID) return { ...NONE };
  const customer = ws.customerId && mongoose.Types.ObjectId.isValid(String(ws.customerId))
    ? await Customer.findOne({ _id: ws.customerId }).select(CUSTOMER_GST_SELECT).lean()
    : null;
  return companyGstOf(ws, customer as AnyObj | null);
}

/** A workspace by its _id, else by customerId (a SUPERADMIN session may carry
 *  a customerId — the same fallback as requireWorkspace's resolver). */
export async function loadSettingsWorkspace(id: unknown, select: string): Promise<AnyObj | null> {
  const raw = text(id === null || id === undefined ? "" : String(id));
  if (!raw) return null;
  return ((await CustomerWorkspace.findById(raw).select(select).lean())
    ?? (await CustomerWorkspace.findOne({ customerId: raw }).select(select).lean())) as AnyObj | null;
}

/* ── what was sent to the supplier ─────────────────────────────── */

export interface SupplierGst {
  gstin: string;
  companyName: string;
  address: string;
  phone: string;
  email: string;
}

/** The GST on the passengers of a supplier request (flights: Passengers[],
 *  hotels: HotelPassenger[]) — null when none was sent. */
export function supplierGstOf(passengers: unknown): SupplierGst | null {
  const p = (Array.isArray(passengers) ? passengers : []).find((x: AnyObj) => text(x?.GSTNumber)) as AnyObj | undefined;
  if (!p) return null;
  return {
    gstin: normalizeGstin(p.GSTNumber),
    companyName: text(p.GSTCompanyName),
    address: text(p.GSTCompanyAddress),
    phone: text(p.GSTCompanyContactNumber),
    email: text(p.GSTCompanyEmail),
  };
}
