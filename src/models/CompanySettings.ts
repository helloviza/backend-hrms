// apps/backend/src/models/CompanySettings.ts
import mongoose, { Schema, Document } from "mongoose";
import { GST_STATE_CODES } from "../utils/gstDetection.js";

// Mirrors GSTIN_RE in routes/directCustomers.ts / components/admin/DirectCustomerModal.tsx —
// keep in sync rather than inventing a divergent pattern.
export const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

export interface IGstProfile {
  _id?: mongoose.Types.ObjectId;
  state: string;
  stateCode: string;
  gstin: string;
  legalName: string;
  addressLine1: string;
  addressLine2: string;
  city: string;
  pincode: string;
  isDefault: boolean;
  active: boolean;
  // Per-GSTIN invoice/credit-note numbering series. Empty/absent = the bare
  // legacy series (INV-${period}${seq}) — reserved for the default profile.
  // Every other profile gets its own series: INV-${prefix}${period}${seq}.
  invoiceSeriesPrefix?: string;
  // Per-profile "Invoice Start Number" — mirrors the flat invoiceStartNumber
  // below, but scoped to this profile's own Counter series.
  invoiceStartNumber?: number;
}

export interface ICompanySettings extends Document {
  // Company Info
  companyName: string;
  gstin: string;
  address: string;        // legacy freeform — kept for backward compat
  addressLine1: string;
  addressLine2: string;
  city: string;
  country: string;
  pincode: string;
  email: string;
  phone: string;
  website: string;
  state: string;
  supplierState: string;
  supplierStateCode: string;
  // Additive multi-GSTIN registry. Empty by default — every existing reader
  // keeps using the flat gstin/supplierState/supplierStateCode fields above,
  // which the PUT route mirrors from whichever profile has isDefault:true.
  gstProfiles: IGstProfile[];
  // WHICH REGISTRATION THE D2C (helloviza.ai) CHANNEL ISSUES UNDER.
  //
  // A GSTIN string, not a gstProfiles[]._id, deliberately: the GSTIN is
  // already the join key everywhere downstream — utils/sellerGstResolver.ts
  // matches on it, models/Invoice.ts's and models/CreditNote.ts's numbering
  // hooks match on it, and Customer.defaultSellerGstin is the same shape. A
  // profile _id would be a fourth identity for one thing.
  //
  // EMPTY IS THE DEFAULT AND MEANS "NO OPINION". services/d2cInvoicing.ts
  // OMITS opts.sellerGstin entirely when this is blank, so the resolver
  // takes its ordinary global-isDefault path — identical to what a D2C
  // invoice would have done before this field existed. Nothing else in the
  // codebase reads it, so a blank value is inert for every B2B caller.
  //
  // Validated on write (routes/companySettings.ts) against the ACTIVE
  // profiles, the same rule routes/customers.ts already applies to
  // Customer.defaultSellerGstin.
  d2cSellerGstin: string;
  logoUrl: string;
  // Bank Details
  bankAccountHolder: string;
  bankAccountNumber: string;
  bankIfsc: string;
  bankBranch: string;
  bankAccountType: string;
  // Report Email
  reportsFromEmail: string;
  reportsFromName: string;
  // Notification email routing
  supportEmail?: string;
  /** The desk's WhatsApp number (booking emails' concierge footer, plan §7.2); "" = not shown. */
  whatsapp?: string;
  /**
   * Ops copy of every ticket / voucher email (plan §7.1-B): ≤ 3 addresses,
   * BCC only. Plumtrips-internal — never sent to a non-HOUSE caller.
   */
  bookingEmailBcc: string[];
  /**
   * Automatic ticket / voucher emails, all companies (jobs/booking-email-sweep.ts;
   * services/bookingEmails/autoSwitch.ts). Only checkouts completed at or after
   * `since` are emailed; each company must also be on in its own settings.
   */
  bookingEmailsAuto?: {
    enabled: boolean;
    since: Date | null;
    offAt: Date | null;
    changedBy: { userId: string; name: string; email: string } | null;
    changedAt: Date | null;
  };
  opsEmail?: string;
  accountManagerEmail?: string;
  // Invoice Numbering
  invoiceStartNumber: number;
  // Cadence for every NON-default GST profile's own invoice/credit-note
  // series (period component of the number). The default profile's series
  // stays annual/bare regardless of this setting.
  invoiceSeriesCadence: "annual" | "monthly";
  // Ticket Numbering
  ticketPrefix: string;
  ticketSeqWidth: number;
  ticketStartNumber: number;
  // SAC (GST) codes for invoice line items, keyed by service type × row type.
  // Validated + written by the PUT route via utils/sacCodes.ts; resolved per
  // line by getSacForLine there. Empty by default: no real codes in code —
  // finance fills them in Company Settings.
  sacCodes: {
    byServiceType: Record<string, string>; // ManualBooking.type → SAC, for COST / pass-through rows
    serviceFeeSac: string;                 // agent-fee SAC, for SERVICE_FEE (Transaction Fees) rows
  };
}

const CompanySettingsSchema = new Schema<ICompanySettings>(
  {
    companyName:         { type: String, default: "" },
    gstin:               { type: String, default: "" },
    address:             { type: String, default: "" },   // legacy freeform
    addressLine1:        { type: String, default: "" },
    addressLine2:        { type: String, default: "" },
    city:                { type: String, default: "" },
    country:             { type: String, default: "India" },
    pincode:             { type: String, default: "" },
    email:               { type: String, default: "" },
    phone:               { type: String, default: "" },
    website:             { type: String, default: "" },
    state:               { type: String, default: "" },
    supplierState: {
      type: String,
      default: "Karnataka",
      enum: [
        "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh",
        "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Jharkhand",
        "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur",
        "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab",
        "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura",
        "Uttar Pradesh", "Uttarakhand", "West Bengal",
        "Andaman and Nicobar Islands", "Chandigarh", "Dadra and Nagar Haveli and Daman and Diu",
        "Delhi", "Jammu and Kashmir", "Ladakh", "Lakshadweep", "Puducherry",
      ],
    },
    supplierStateCode:   { type: String, default: "29" },
    gstProfiles: {
      type: [{
        state:         { type: String, required: true },
        stateCode:     { type: String, required: true },
        gstin:         { type: String, required: true, uppercase: true, trim: true },
        legalName:     { type: String, default: "" },
        addressLine1:  { type: String, default: "" },
        addressLine2:  { type: String, default: "" },
        city:          { type: String, default: "" },
        pincode:       { type: String, default: "" },
        isDefault:     { type: Boolean, default: false },
        active:        { type: Boolean, default: true },
        invoiceSeriesPrefix: { type: String, default: "", trim: true, uppercase: true },
        invoiceStartNumber:  { type: Number, default: 1, min: 1 },
      }],
      default: [],
    },
    // See the interface field above. Default "" = fall through to the global
    // isDefault profile, which is exactly today's behaviour.
    d2cSellerGstin:      { type: String, default: "", trim: true, uppercase: true },
    logoUrl:             { type: String, default: "" },
    bankAccountHolder:   { type: String, default: "" },
    bankAccountNumber:   { type: String, default: "" },
    bankIfsc:            { type: String, default: "" },
    bankBranch:          { type: String, default: "" },
    bankAccountType:     { type: String, default: "Current Account" },
    reportsFromEmail:    { type: String, default: "" },
    reportsFromName:     { type: String, default: "Plumtrips Reports" },
    supportEmail:        { type: String, default: "hello@plumtrips.com", trim: true },
    whatsapp:            { type: String, default: "", trim: true },
    bookingEmailBcc:     { type: [String], default: () => [] },
    bookingEmailsAuto: {
      enabled:   { type: Boolean, default: false },
      since:     { type: Date, default: null },
      offAt:     { type: Date, default: null },
      changedBy: { type: Schema.Types.Mixed, default: null },
      changedAt: { type: Date, default: null },
    },
    opsEmail:            { type: String, default: "neelb@plumtrips.com", trim: true },
    accountManagerEmail: { type: String, default: "", trim: true },
    invoiceStartNumber:  { type: Number, default: 1 },
    invoiceSeriesCadence: { type: String, enum: ["annual", "monthly"], default: "annual" },
    ticketPrefix: {
      type: String,
      default: "PT",
      validate: {
        validator: (v: string) => /^[A-Z]{2,10}$/.test(v),
        message: "Ticket prefix must be 2-10 uppercase letters only",
      },
    },
    ticketSeqWidth:      { type: Number, default: 3, enum: [3, 4, 5] },
    ticketStartNumber:   { type: Number, default: 1, min: 1, max: 99999 },
    // See the interface field above. byServiceType is Mixed: its keys are the
    // MANUAL_BOOKING_TYPES, checked on write in utils/sacCodes.ts (which keeps
    // this model free of the ManualBooking import graph).
    sacCodes: {
      byServiceType: { type: Schema.Types.Mixed, default: () => ({}) },
      serviceFeeSac: { type: String, default: "", trim: true },
    },
  },
  // minimize:false keeps an empty sacCodes.byServiceType ({}) in API output, so
  // the GET/PUT always return the full sacCodes shape. No other field here is
  // an object, so nothing else changes.
  { timestamps: true, toJSON: { minimize: false } },
);

// Shared validation for the gstProfiles registry — used by the pre('validate')
// hook below (fires for .save()/.create() document writes, e.g. the seed
// script) AND by the companySettings PUT route (which writes via
// findOneAndUpdate, so it validates explicitly rather than relying on the
// hook, since findOneAndUpdate does not run document middleware).
// Empty/undefined stays valid — this is what keeps every existing caller
// (which only reads the flat fields) working unchanged until a profile exists.
export function validateGstProfiles(
  profiles: Array<Partial<IGstProfile>> | undefined | null,
): string | null {
  if (!profiles || profiles.length === 0) return null;

  const defaults = profiles.filter((p) => p.isDefault);
  if (defaults.length !== 1) {
    return `gstProfiles must have exactly one isDefault:true profile (found ${defaults.length})`;
  }
  if (!defaults[0].active) {
    return `The default GST profile ("${defaults[0].state}") must be active:true`;
  }

  for (const p of profiles) {
    const gstin = (p.gstin || "").toUpperCase().trim();
    if (!GSTIN_RE.test(gstin)) {
      return `GST profile "${p.state || "(no state)"}" has an invalid GSTIN: "${p.gstin || ""}"`;
    }
    const expectedCode = GST_STATE_CODES[p.state || ""];
    if (!expectedCode) {
      return `GST profile has an unknown state: "${p.state}"`;
    }
    if (p.stateCode !== expectedCode) {
      return `GST profile "${p.state}" stateCode must be "${expectedCode}" (got "${p.stateCode}")`;
    }
    if (gstin.slice(0, 2) !== expectedCode) {
      return `GST profile "${p.state}" GSTIN "${gstin}" prefix does not match its state code ("${expectedCode}")`;
    }
  }

  // Invoice-numbering series: exactly one ACTIVE profile may have an empty
  // invoiceSeriesPrefix (the bare/legacy series), and it must be the default
  // profile — this is what guarantees the default's series never moves.
  // Every other active profile needs its own non-empty, unique prefix.
  const activeProfiles = profiles.filter((p) => p.active);
  const emptyPrefixProfiles = activeProfiles.filter((p) => !(p.invoiceSeriesPrefix || "").trim());
  if (emptyPrefixProfiles.length !== 1) {
    return `Exactly one active GST profile may have an empty Invoice Series Prefix, reserved for the default series (found ${emptyPrefixProfiles.length})`;
  }
  if (!emptyPrefixProfiles[0].isDefault) {
    return `The GST profile with an empty Invoice Series Prefix must be the Default profile ("${emptyPrefixProfiles[0].state}" is not marked default)`;
  }
  const seenPrefixes = new Set<string>();
  for (const p of activeProfiles) {
    const prefix = (p.invoiceSeriesPrefix || "").trim().toUpperCase();
    if (!prefix) continue;
    if (!/^[A-Z0-9]{1,10}$/.test(prefix)) {
      return `GST profile "${p.state}" has an invalid Invoice Series Prefix "${prefix}" — must be 1-10 uppercase letters/digits`;
    }
    if (seenPrefixes.has(prefix)) {
      return `Invoice Series Prefix "${prefix}" is used by more than one active GST profile — prefixes must be unique`;
    }
    seenPrefixes.add(prefix);
  }

  return null;
}

/**
 * Validates the D2C issuing-registration pointer against the profile registry.
 *
 * Mirrors the rule routes/customers.ts:362-376 already applies to
 * Customer.defaultSellerGstin: a non-empty pointer MUST name an ACTIVE
 * company registration, or the write is rejected. Empty/undefined is always
 * valid and means "fall through to the global default".
 *
 * Deliberately NOT wired into the pre('validate') hook below. That hook fires
 * on every .save(), including saves that never touched this field, and it has
 * no way to see the profiles as they will be AFTER a partial update — the PUT
 * route resolves "the profiles this pointer will actually be checked against"
 * and calls this explicitly, the same split validateGstProfiles already uses.
 */
export function validateD2CSellerGstin(
  d2cSellerGstin: string | undefined | null,
  profiles: Array<Partial<IGstProfile>> | undefined | null,
): string | null {
  const gstin = (d2cSellerGstin || "").toUpperCase().trim();
  if (!gstin) return null;
  const active = (profiles || []).filter((p) => p.active);
  const found = active.find((p) => (p.gstin || "").toUpperCase().trim() === gstin);
  if (!found) {
    return `d2cSellerGstin "${d2cSellerGstin}" does not match any active company GST registration`;
  }
  return null;
}

export const MAX_BOOKING_EMAIL_BCC = 3;

/**
 * The desk's WhatsApp number as written: "" (not shown) or digits with an
 * optional leading +, spaces / dashes / brackets allowed, 8-15 digits in all.
 * Returns the trimmed value, or an error.
 */
export function cleanWhatsapp(v: unknown): { ok: boolean; value: string; error?: string } {
  if (v == null) return { ok: true, value: "" };
  if (typeof v !== "string") return { ok: false, value: "", error: "WhatsApp number must be text" };
  const value = v.trim().replace(/\s+/g, " ");
  if (!value) return { ok: true, value: "" };
  if (!/^\+?[0-9 ()-]+$/.test(value)) {
    return { ok: false, value: "", error: `WhatsApp number "${value}" may contain only digits, spaces, dashes, brackets and a leading +` };
  }
  const digits = value.replace(/\D/g, "").length;
  if (digits < 8 || digits > 15) {
    return { ok: false, value: "", error: `WhatsApp number "${value}" must have 8 to 15 digits (got ${digits})` };
  }
  return { ok: true, value };
}

CompanySettingsSchema.pre("validate", function (next) {
  const err = validateGstProfiles(this.gstProfiles as unknown as Array<Partial<IGstProfile>>);
  if (err) return next(new Error(err));
  next();
});

const CompanySettings = mongoose.model<ICompanySettings>(
  "CompanySettings",
  CompanySettingsSchema,
);

export default CompanySettings;

export async function getCompanySettings(): Promise<ICompanySettings> {
  let settings = await CompanySettings.findOne();
  if (!settings) {
    settings = await CompanySettings.create({});
  }
  return settings;
}
