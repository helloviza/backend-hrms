// apps/backend/src/utils/sacFormat.ts
//
// The SAC code format and its display, with no imports: the PDF renderers
// (invoicePdf.ts, creditNotePdf.ts) use it without loading the ManualBooking
// model that utils/sacCodes.ts needs. sacCodes.ts re-exports SAC_RE / cleanSac.

/** A SAC code is exactly 6 or exactly 8 digits. */
export const SAC_RE = /^(\d{6}|\d{8})$/;

/** A stored line's sac, kept only when it is a valid code; anything else → "". */
export function cleanSac(v: unknown): string {
  const s = typeof v === "string" ? v.trim() : "";
  return SAC_RE.test(s) ? s : "";
}

/** What the HSN/SAC column shows: the code, or "—" when unset / not a valid code. */
export function sacCell(v: unknown): string {
  return cleanSac(v) || "—";
}
