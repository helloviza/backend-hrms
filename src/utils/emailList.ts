// apps/backend/src/utils/emailList.ts
//
// A short list of email addresses typed by staff (booking-email CC list, ops
// BCC): every entry trimmed and lower-cased, each address once, all valid, and
// no more than `max`. Refuses the whole list on the first bad entry rather than
// dropping it silently — a typo in a CC list must be seen, not lost.
import { cleanEmail } from "../services/bookingEmails/hotelGuests.js";

/** ok → emails is the cleaned list; else error says why ("" when ok). */
export type EmailListResult = { ok: boolean; emails: string[]; error: string };

export function cleanEmailList(input: unknown, max: number, label = "Email list"): EmailListResult {
  if (input == null) return { ok: true, emails: [], error: "" };
  if (!Array.isArray(input)) return { ok: false, emails: [], error: `${label} must be a list of email addresses` };
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") return { ok: false, emails: [], error: `${label}: every entry must be an email address` };
    if (!raw.trim()) continue;
    const e = cleanEmail(raw);
    if (!e) return { ok: false, emails: [], error: `${label}: "${raw.trim()}" is not a valid email address` };
    if (!out.includes(e)) out.push(e);
  }
  if (out.length > max) return { ok: false, emails: [], error: `${label} can hold at most ${max} addresses (got ${out.length})` };
  return { ok: true, emails: out, error: "" };
}
