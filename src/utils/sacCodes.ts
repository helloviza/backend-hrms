// apps/backend/src/utils/sacCodes.ts
//
// SAC (Services Accounting Code) config for invoice line items — the GST code
// each invoice row must carry. Stored on CompanySettings.sacCodes:
//
//   sacCodes: {
//     byServiceType: { FLIGHT: "......", HOTEL: "......", ... }, // COST / pass-through / single taxed rows
//     serviceFeeSac: "......",                                    // the agent-fee SAC for SERVICE_FEE ("Transaction Fees") rows
//   }
//
// Keyed by service type × row type: under ON_MARKUP the COST row is the
// underlying service (air, hotel, …) and the SERVICE_FEE row is the agent's
// own fee, which takes the travel-agent SAC regardless of service type.
//
// NO real SAC values live in code on purpose: finance fills them in Company
// Settings. Empty is valid and means "not set yet" — the resolver returns ""
// and the (later) PDF slice renders "—".
//
// This file is pure: no DB access, no invoice wiring. getSacForLine is the
// contract the later auto-fill slice will call from the line builders.
import { MANUAL_BOOKING_TYPES } from "../models/ManualBooking.js";

/** A SAC code is exactly 6 or exactly 8 digits. */
export const SAC_RE = /^(\d{6}|\d{8})$/;

// Built on first use, not at import: routes/invoices.ts and the line builders
// import this file only for getSacForLine / cleanSac, and must not depend on
// the ManualBooking type list being readable at load time.
let knownTypes: ReadonlySet<string> | null = null;
const isKnownType = (t: string): boolean => (knownTypes ??= new Set(MANUAL_BOOKING_TYPES)).has(t);

export interface SacCodes {
  byServiceType: Record<string, string>;
  serviceFeeSac: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** "" / null / undefined → valid empty; otherwise must be a string matching SAC_RE (after trim). */
function codeError(label: string, v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") return `${label} must be a string`;
  const s = v.trim();
  if (s === "" || SAC_RE.test(s)) return null;
  return `${label} "${v}" is not a valid SAC code — it must be exactly 6 or 8 digits`;
}

/**
 * Validates a (possibly partial) sacCodes payload from the Company Settings PUT.
 * Returns an error message, or null when valid. Partial and empty maps are
 * valid — finance fills them in incrementally.
 */
export function validateSacCodes(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (!isPlainObject(input)) return "sacCodes must be an object";

  for (const k of Object.keys(input)) {
    if (k !== "byServiceType" && k !== "serviceFeeSac") {
      return `sacCodes has an unknown field "${k}"`;
    }
  }

  const map = input.byServiceType;
  if (map !== undefined && map !== null) {
    if (!isPlainObject(map)) return "sacCodes.byServiceType must be an object";
    for (const [type, code] of Object.entries(map)) {
      if (!isKnownType(type)) {
        return `sacCodes.byServiceType has an unknown service type "${type}"`;
      }
      const err = codeError(`SAC for ${type}`, code);
      if (err) return err;
    }
  }

  return codeError("Agent / Transaction-Fee SAC", input.serviceFeeSac);
}

/**
 * Turns a VALIDATED payload into the Mongo $set entries to write. Dotted keys,
 * so a PUT that sends only one half leaves the other half alone. The map is
 * written whole (it is the full intended state: a cleared field drops out)
 * and keeps only filled codes, trimmed.
 */
export function sacCodesSetEntries(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!isPlainObject(input)) return out;
  const map = input.byServiceType;
  if (isPlainObject(map)) {
    const filled: Record<string, string> = {};
    for (const [type, code] of Object.entries(map)) {
      const s = typeof code === "string" ? code.trim() : "";
      if (s) filled[type] = s;
    }
    out["sacCodes.byServiceType"] = filled;
  } else if (map === null) {
    out["sacCodes.byServiceType"] = {};
  }
  if (input.serviceFeeSac !== undefined) {
    out["sacCodes.serviceFeeSac"] =
      typeof input.serviceFeeSac === "string" ? input.serviceFeeSac.trim() : "";
  }
  return out;
}

/**
 * The SAC an invoice line should carry.
 *   rowType "SERVICE_FEE"            → settings.sacCodes.serviceFeeSac
 *   anything else (COST / pass-through / single taxed line)
 *                                    → settings.sacCodes.byServiceType[serviceType]
 *   missing / unset / no settings    → ""
 */
export function getSacForLine(
  serviceType: string | null | undefined,
  rowType: string | null | undefined,
  settings: { sacCodes?: Partial<SacCodes> | null } | null | undefined,
): string {
  const sac = settings?.sacCodes;
  if (!sac) return "";
  const raw = rowType === "SERVICE_FEE"
    ? sac.serviceFeeSac
    : sac.byServiceType?.[String(serviceType ?? "")];
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * A line item's stored sac, coerced: a valid SAC (trimmed) or "". Used where
 * lines are re-shaped from stored or client-sent data (invoice edit /
 * add-bookings, credit-note copies), so a SAC survives the copy but junk
 * never lands on a tax document.
 */
export function cleanSac(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  return SAC_RE.test(s) ? s : "";
}
