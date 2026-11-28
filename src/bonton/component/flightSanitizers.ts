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

export const upper = (s: string) => String(s || "").trim().toUpperCase();

function sanitizeName(name: string): string {
  if (!name) return "X";
  let clean = name.replace(/[^a-zA-Z\s\-']/g, "").trim();
  clean = clean.replace(/\s{2,}/g, " ").replace(/-{2,}/g, "-");
  clean = clean.slice(0, 32).trim();
  return clean || "X";
}

function sanitizeTitle(title: string): string {
  const titleMap: Record<string, string> = {
    MR: "Mr", MRS: "Mrs", MS: "Ms", MISS: "Miss", MSTR: "Mstr", MASTER: "Mstr",
  };
  const up = (title || "Mr").toUpperCase();
  return titleMap[up] || "Mr";
}

function sanitizeContactNo(raw: string | undefined): string {
  const digits = (raw || "").replace(/\D/g, "").slice(-10);
  if (digits.length >= 10) return digits;
  throw new Error("Valid 10-digit phone number is required for contact");
}

function sanitizeIsoDate(dateStr: string | undefined): string {
  if (!dateStr) return "";
  if (/^\d{4}-\d{2}-\d{2}/.test(dateStr)) {
    return dateStr.includes("T") ? dateStr : dateStr + "T00:00:00";
  }
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(dateStr)) {
    const [day, month, year] = dateStr.split("/");
    return `${year}-${month}-${day}T00:00:00`;
  }
  if (/^\d{2}-\d{2}-\d{4}$/.test(dateStr)) {
    const [day, month, year] = dateStr.split("-");
    return `${year}-${month}-${day}T00:00:00`;
  }
  return "";
}

function sanitizeDOB(dob: string | undefined, pxt: BontonBookPax["pxt"]): string {
  const iso = sanitizeIsoDate(dob);
  if (!iso) {
    if (pxt === "Child") throw new Error("Date of birth (dob) is required for Child passengers");
    if (pxt === "Infant") throw new Error("Date of birth (dob) is required for Infant passengers");
    if (!dob) return "";
    if (pxt === "Adult") throw new Error("Invalid dob format for Adult passenger");
  }
  return iso;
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
      throw new Error("AirAsia requires nationality (nat) info for the first passenger");
    }
  }

  if (code === "SG") {
    for (const p of pax) {
      const fn = (p.fn || "").trim().toUpperCase();
      const ln = (p.ln || "").trim().toUpperCase();
      if (fn && ln && fn === ln) {
        throw new Error(`SpiceJet requires fn and ln to be different for passenger: ${p.fn} ${p.ln}`);
      }
    }
  }

  const dest = (destinationCode || "").toUpperCase();

  if (code === "SG" && SPICEJET_GULF_DESTINATIONS.has(dest)) {
    for (const p of pax) {
      if (!p.pno) {
        throw new Error(`Passport (pno) is mandatory for SpiceJet Gulf route (${dest}) — missing for: ${p.fn} ${p.ln}`);
      }
    }
  }

  if ((code === "SG" || code === "6E") && NEPAL_DESTINATIONS.has(dest)) {
    for (const p of pax) {
      if ((p.pxt === "Adult" || p.pxt === "Child") && !p.pno) {
        throw new Error(`Passport (pno) is mandatory for ${code === "SG" ? "SpiceJet" : "IndiGo"} flights to Nepal — missing for: ${p.fn} ${p.ln}`);
      }
    }
  }
}

/** Cleans/validates one Bonton-shaped pax entry in place. Same field
 *  names in and out — no renaming, only sanitization. */
export function sanitizePaxForBonton(input: BontonBookPax, index: number): BontonBookPax {
  const isIndianResident = (input.nat || "IN").toUpperCase() === "IN";

  if (isIndianResident && !input.panc) {
    throw new Error(`panc (PAN card) is mandatory for Indian resident passenger #${index + 1} (${input.fn} ${input.ln})`);
  }

  return {
    ttl: sanitizeTitle(input.ttl),
    fn: sanitizeName(input.fn),
    ln: sanitizeName(input.ln),
    pxt: input.pxt,
    dob: sanitizeDOB(input.dob, input.pxt),
    pno: input.pno || undefined,
    panc: input.panc || undefined,
    pexp: input.pexp ? sanitizeIsoDate(input.pexp) : undefined,
    pcn: input.pcn || undefined,
    nat: upper(input.nat || "IN"),
    ffair: input.ffair || undefined,
    ffno: input.ffno || undefined,
    fdocid: input.fdocid || undefined,
    ssr: input.ssr && input.ssr.length ? input.ssr : undefined,
  };
}

export function sanitizeContactForBonton(contact: { email: string; cno: string; cc?: string }) {
  return {
    email: (contact.email || "").trim(),
    cno: sanitizeContactNo(contact.cno),
    cc: contact.cc || "+91",
  };
}

export function isMultiCityTrip(body: any): boolean {
  return (
    body?.tripType === "multiCity" &&
    Array.isArray(body?.segments) &&
    body.segments.length >= 2
  );
}