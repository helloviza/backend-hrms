// apps/backend/src/services/webCheckinFormat.ts
//
// Small pure formatters shared by the web check-in routes and the outcome
// email (kept here so webCheckin.ts ↔ webCheckinEmail.ts stay acyclic).

const str = (v: unknown) => (v == null ? "" : String(v)).trim();
const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** "6E 6022", not "6E 6E 6022": the airline only when the flight number doesn't already carry it. */
export function flightLabel(airline: unknown, flightNo: unknown): string {
  const a = str(airline);
  const f = str(flightNo);
  if (a && f && norm(f).startsWith(norm(a))) return f;
  return [a, f].filter(Boolean).join(" ");
}

const EXT_BY_MIME: Record<string, string> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
};

/** Letters, digits and single hyphens only. Accents are folded ("José" → "Jose"); apostrophes vanish ("D'Souza" → "DSouza"). */
function slug(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’‘`]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export const BOARDING_PASS_NAME_MAX = 80;

/**
 * The customer's download name, built on the server:
 *   <flightNo>-<Passenger-Name>-<ORIGIN>-<DEST>.<ext>   e.g. EK511-Aarav-Mehta-DEL-DXB.pdf
 * A missing part is left out (no flight number → "Aarav-Mehta-DEL-DXB.pdf").
 * At most 80 characters including the extension; extension from the stored
 * mimeType. Ops' uploaded file name is never used.
 */
export function boardingPassFilename(
  leg: { airline?: unknown; flightNo?: unknown; origin?: unknown; destination?: unknown } | null | undefined,
  passengerName: unknown,
  mimeType: unknown,
): string {
  const l = leg || {};
  const flight = str(l.flightNo) ? slug(flightLabel(l.airline, l.flightNo)).replace(/-/g, "") : "";
  const parts = [flight, slug(str(passengerName)), slug(str(l.origin)).toUpperCase(), slug(str(l.destination)).toUpperCase()];
  const ext = EXT_BY_MIME[str(mimeType).toLowerCase()] || "pdf";
  let base = parts.filter(Boolean).join("-").replace(/-+/g, "-") || "boarding-pass";
  const room = BOARDING_PASS_NAME_MAX - ext.length - 1;
  if (base.length > room) base = base.slice(0, room).replace(/-+$/, "");
  return `${base}.${ext}`;
}
