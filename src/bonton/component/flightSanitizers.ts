// apps/backend/src/component/flight/flightSanitizers.ts
//
// FIX: This now validates/cleans data using Bonton's OWN field names
// throughout (ttl/fn/ln/pxt/dob/pno/panc/pexp/pcn/nat/ffair/ffno, plus
// dId/pax/gstad/gstcno/gstcn/gstno/gste/isg/email/cno/cc at the top
// level) instead of translating through a separate friendly naming
// scheme (title/firstName/paxType, passengers/contact.email). The
// request body the frontend sends now IS the Bonton-named shape —
// this file only sanitizes values, it no longer renames keys.

import type { BontonBookPax } from "./flightComponent.js";

export type BookInput = {
  dId: string;
  pax: BontonBookPax[];
  gstad?: string;
  gstcno?: string;
  gstcn?: string;
  gstno?: string;
  gste?: string;
  isg?: boolean;
  email: string;
  cno: string;
  cc?: string;
};

export class BontonInputValidationError extends Error {
  readonly code = "BONTON_INPUT_INVALID";

  constructor(message: string) {
    super(message);
    this.name = "BontonInputValidationError";
  }
}

export function isBontonInputValidationError(error: unknown): error is BontonInputValidationError {
  return error instanceof BontonInputValidationError
    || (typeof error === "object" && error !== null
      && (error as { code?: unknown }).code === "BONTON_INPUT_INVALID");
}

export const upper = (s: string) => String(s || "").trim().toUpperCase();

function sanitizeName(name: string | undefined, field: string, index: number): string {
  if (!name?.trim()) throw new BontonInputValidationError(`${field} is required for passenger #${index + 1}`);
  let clean = name.replace(/[^a-zA-Z\s\-']/g, "").trim();
  clean = clean.replace(/\s{2,}/g, " ").replace(/-{2,}/g, "-");
  clean = clean.slice(0, 32).trim();
  if (!clean) throw new BontonInputValidationError(`${field} is invalid for passenger #${index + 1}`);
  return clean;
}

function sanitizeTitle(title: string | undefined, gender: string | undefined, index: number): string {
  const titleMap: Record<string, string> = {
    MR: "Mr", MRS: "Mrs", MS: "Ms", MISS: "Miss", MSTR: "Mstr", MASTER: "Mstr",
  };
  const up = String(title || "").trim().toUpperCase();
  const sanitized = titleMap[up];
  if (!sanitized) throw new BontonInputValidationError(`A valid title is required for passenger #${index + 1}`);

  const genderValue = String(gender || "").trim().toLowerCase();
  const normalizedGender = genderValue === "m" ? "male" : genderValue === "f" ? "female" : genderValue;
  if (normalizedGender && !["male", "female"].includes(normalizedGender)) {
    throw new BontonInputValidationError(`A valid gender is required for passenger #${index + 1}`);
  }
  const titleGender = sanitized === "Mr" || sanitized === "Mstr" ? "male" : "female";
  if (normalizedGender && normalizedGender !== titleGender) {
    throw new BontonInputValidationError(`Title and gender do not match for passenger #${index + 1}`);
  }
  return sanitized;
}

function sanitizeContactNo(raw: string | undefined): string {
  const digits = (raw || "").replace(/\D/g, "").slice(-10);
  if (digits.length >= 10) return digits;
  throw new BontonInputValidationError("A valid contact phone number is required");
}

function sanitizeIsoDate(dateStr: string | undefined, field: string): string {
  if (!dateStr) return "";
  const value = dateStr.trim();
  let isoDate: string | null = null;
  if (/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) {
    isoDate = value.slice(0, 10);
  } else if (/^\d{2}[/-]\d{2}[/-]\d{4}$/.test(value)) {
    const [day, month, year] = value.split(/[/-]/);
    isoDate = `${year}-${month}-${day}`;
  }
  if (!isoDate) throw new BontonInputValidationError(`Invalid ${field} date`);

  const [year, month, day] = isoDate.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    throw new BontonInputValidationError(`Invalid ${field} date`);
  }
  if (value.includes("T") && !Number.isFinite(Date.parse(value))) {
    throw new BontonInputValidationError(`Invalid ${field} date`);
  }
  return value.includes("T") ? value : `${isoDate}T00:00:00`;
}

function sanitizeDOB(dob: string | undefined, pxt: BontonBookPax["pxt"]): string {
  const iso = sanitizeIsoDate(dob, "date of birth");
  if (!iso) {
    if (pxt === "Child" || pxt === "Infant") {
      throw new BontonInputValidationError(`Date of birth is required for ${pxt.toLowerCase()} passengers`);
    }
    if (!dob) return "";
  }
  return iso;
}

function validatePaxAge(pax: BontonBookPax, departureDate: string | undefined): void {
  if (!pax.dob || !departureDate) return;
  const birth = new Date(pax.dob).getTime();
  const departure = new Date(departureDate).getTime();
  if (!Number.isFinite(birth) || !Number.isFinite(departure)) return;
  const born = new Date(birth);
  const trip = new Date(departure);
  let age = trip.getUTCFullYear() - born.getUTCFullYear();
  if (trip.getUTCMonth() < born.getUTCMonth()
    || (trip.getUTCMonth() === born.getUTCMonth() && trip.getUTCDate() < born.getUTCDate())) age--;

  const valid = pax.pxt === "Adult" ? age >= 12
    : pax.pxt === "Child" ? age >= 2 && age < 12
      : age >= 0 && age < 2;
  if (!valid) throw new BontonInputValidationError(`Date of birth does not match passenger type ${pax.pxt}`);
}

const SPICEJET_GULF_DESTINATIONS = new Set(["DXB", "RUH", "SHJ"]);
const NEPAL_DESTINATIONS = new Set(["KTM"]);

export function validateAirlineSpecific(
  airlineCode: string,
  pax: BontonBookPax[],
  destinationCode: string,
): void {
  const code = (airlineCode || "").toUpperCase();

  if (code === "I5" || code === "AK") {
    const first = pax[0];
    if (first && !first.nat) {
      throw new BontonInputValidationError("Nationality is required for the selected route");
    }
  }

  if (code === "SG") {
    for (const p of pax) {
      const fn = (p.fn || "").trim().toUpperCase();
      const ln = (p.ln || "").trim().toUpperCase();
      if (fn && ln && fn === ln) {
        throw new BontonInputValidationError("Passenger first and last names must be different for the selected route");
      }
    }
  }

  const dest = (destinationCode || "").toUpperCase();

  if (code === "SG" && SPICEJET_GULF_DESTINATIONS.has(dest)) {
    for (const p of pax) {
      if (!p.pno) {
        throw new BontonInputValidationError("A passport is required for the selected route");
      }
    }
  }

  if ((code === "SG" || code === "6E") && NEPAL_DESTINATIONS.has(dest)) {
    for (const p of pax) {
      if ((p.pxt === "Adult" || p.pxt === "Child") && !p.pno) {
        throw new BontonInputValidationError("A passport is required for the selected route");
      }
    }
  }
}

/** Cleans/validates one Bonton-shaped pax entry in place. Same field
 *  names in and out — no renaming, only sanitization. */
export function sanitizePaxForBonton(input: BontonBookPax, index: number): BontonBookPax {
  if (!input || !["Adult", "Child", "Infant"].includes(input.pxt)) {
    throw new BontonInputValidationError(`A valid passenger type is required for passenger #${index + 1}`);
  }
  const isIndianResident = (input.nat || "IN").toUpperCase() === "IN";
  const nat = upper(input.nat || "IN");
  if (!/^[A-Z]{2}$/.test(nat)) throw new BontonInputValidationError(`A valid nationality is required for passenger #${index + 1}`);

  const panc = upper(input.panc || "");
  if (isIndianResident && !panc) {
    throw new BontonInputValidationError(`PAN is required for Indian resident passenger #${index + 1}`);
  }
  if (panc && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panc)) {
    throw new BontonInputValidationError(`A valid PAN is required for passenger #${index + 1}`);
  }

  const pno = upper(input.pno || "");
  if (pno && !/^[A-Z0-9]{5,15}$/.test(pno)) {
    throw new BontonInputValidationError(`A valid passport number is required for passenger #${index + 1}`);
  }
  const pcn = upper(input.pcn || "");
  if (pcn && !/^[A-Z]{2}$/.test(pcn)) {
    throw new BontonInputValidationError(`A valid passport issuing country is required for passenger #${index + 1}`);
  }

  return {
    ttl: sanitizeTitle(input.ttl, input.gender, index),
    fn: sanitizeName(input.fn, "First name", index),
    ln: sanitizeName(input.ln, "Last name", index),
    pxt: input.pxt,
    dob: sanitizeDOB(input.dob, input.pxt),
    pno: pno || undefined,
    panc: panc || undefined,
    pexp: input.pexp ? sanitizeIsoDate(input.pexp, "passport expiry") : undefined,
    pcn: pcn || undefined,
    nat,
    ffair: input.ffair || undefined,
    ffno: input.ffno || undefined,
    fdocid: input.fdocid || undefined,
    ssr: input.ssr && input.ssr.length ? input.ssr : undefined,
  };
}

export function sanitizeContactForBonton(contact: { email: string; cno: string; cc?: string }) {
  const email = String(contact.email || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new BontonInputValidationError("A valid contact email is required");
  }
  const cc = String(contact.cc || "+91").trim();
  if (!/^\+?\d{1,4}$/.test(cc)) throw new BontonInputValidationError("A valid contact country code is required");
  return {
    email,
    cno: sanitizeContactNo(contact.cno),
    cc,
  };
}

export function sanitizeBontonCheckoutInput(input: {
  pax: unknown;
  email: string;
  cno: string;
  cc?: string;
  departureDate?: string;
}) {
  if (!Array.isArray(input.pax) || input.pax.length === 0) {
    throw new BontonInputValidationError("At least one passenger is required");
  }
  const pax = input.pax.map((passenger, index) => {
    if (!passenger || typeof passenger !== "object" || Array.isArray(passenger)) {
      throw new BontonInputValidationError(`Passenger #${index + 1} is invalid`);
    }
    const sanitized = sanitizePaxForBonton(passenger as BontonBookPax, index);
    validatePaxAge(sanitized, input.departureDate);
    if (sanitized.pno && sanitized.pexp && input.departureDate) {
      const expiryDate = sanitized.pexp.slice(0, 10);
      const departureDate = input.departureDate.slice(0, 10);
      if (Date.parse(expiryDate) < Date.parse(departureDate)) {
        throw new BontonInputValidationError(`Passport is expired for passenger #${index + 1}`);
      }
    }
    return sanitized;
  });
  return {
    pax,
    ...sanitizeContactForBonton({ email: input.email, cno: input.cno, cc: input.cc }),
  };
}

export function isMultiCityTrip(body: any): boolean {
  return (
    body?.tripType === "multiCity" &&
    Array.isArray(body?.segments) &&
    body.segments.length >= 2
  );
}