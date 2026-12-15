// Bonton's fare rules are HTML whose layout differs by airline. Read into the
// same flat rules TBO sends on a search (MiniFareRules), so every page draws
// one summary and one details view. Seen live (Dec 2026):
//   1. "Cancellation | Amount" rows:  "Cancel within and before: 24HRS-4HRS | 4360"
//   2. "Cancellation Charges" policy: "Adult | 0 Day - 365 Day | 100 Percentage - Per Passenger"
//   3. One "Type | Cancellation Fee | Date Changes Fee" row of free text (IndiGo).
// Anything not understood gives no rule: the page then says "As per airline
// rules". A charge is never guessed.

export interface FlatRule { JourneyPoints: string; Type: "Cancellation" | "Reissue"; From: string; To: string; Unit: string; Details: string }
type Band = Pick<FlatRule, "From" | "To" | "Unit" | "Details">;

const clean = (s: string) => s
  .replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/&amp;/gi, "&").replace(/\s+/g, " ").trim();

/** Table rows as their non-empty cells; a nested table's rows come out as rows of their own. */
function rowsOf(html: string): string[][] {
  return html.split(/<tr\b[^>]*>|<\/tr>|<\/table>/i)
    .map((r) => r.split(/<\/t[dh]>/i).map(clean).filter(Boolean))
    .filter((r) => r.length);
}

const typeOf = (s: string): FlatRule["Type"] | null =>
  /^cancell?ation\b/i.test(s) ? "Cancellation" : /^(reschedul|reissue|date ?change)/i.test(s) ? "Reissue" : null;

const inr = (n: number) => `INR ${n.toLocaleString("en-IN")}`;
const num = (s: string) => Number(s.replace(/,/g, ""));
const NOT_ALLOWED = /^(non[- ]?refundable|non[- ]?changeable|not (allowed|permitted|refundable))$/i;

/** "4360" | "INR 4360" | "100 Percentage - Per Passenger" | "Non Refundable" → the fee text; null = not understood. */
function simpleFee(s: string): string | null {
  const t = s.replace(/\s*-?\s*per (passenger|pax)\s*$/i, "").trim();
  const pct = t.match(/^(\d+(?:\.\d+)?)\s*(?:%|percentage|percent)$/i);
  if (pct) return `${Number(pct[1])}% of fare`;
  const amt = t.match(/^(?:(?:INR|Rs\.?|₹)\s*)?(\d[\d,]*(?:\.\d+)?)(?:\s*(?:INR|Rs\.?|amount))?$/i);
  if (amt) return inr(num(amt[1]));
  return NOT_ALLOWED.test(t) ? t : null;
}

/** "24HRS" | "24HRS-4HRS" | "0 Day - 365 Day" | "Anytime" → the window before departure; null = not understood. */
function windowOf(s: string): Omit<Band, "Details"> | null {
  if (/^any ?time$/i.test(s)) return { From: "", To: "", Unit: "" };
  const m = s.match(/^(\d+)\s*(hrs?|hours?|days?)?(?:\s*-\s*(\d+)\s*(hrs?|hours?|days?)?)?$/i);
  if (!m) return null;
  const units = [m[2], m[4]].filter(Boolean).map((u) => (/^d/i.test(u) ? "Days" : "Hours"));
  // "72 Hr - 365 Day": from 72 hours up to the whole booking window.
  if (units.length === 2 && units[1] === "Days" && Number(m[3]) >= 360 && Number(m[1]) > 0) return { From: String(Number(m[1])), To: "", Unit: units[0] };
  if (!units.length || (units.length === 2 && units[0] !== units[1])) return null;
  const ends = [Number(m[1]), ...(m[3] ? [Number(m[3])] : [])].sort((a, b) => a - b);
  // "0 Day - 365 Day" is the whole booking window: any time.
  if (units[0] === "Days" && ends.length === 2 && ends[0] === 0 && ends[1] >= 360) return { From: "", To: "", Unit: "" };
  return { From: String(ends[0]), To: ends.length === 2 ? String(ends[1]) : "", Unit: units[0] };
}

const MONEY = String.raw`(?:INR|Rs\.?)\s*\d[\d,]*(?:\s*\+\s*(?:INR|Rs\.?)?\s*\d[\d,]*(?![\d,]*\s*%))*(?:\s*\+\s*\d+\s*%\s*GST)?`;

/** "Rs 3999+100 + 18% Gst" → "INR 4,099 + 18% GST". */
function moneyText(s: string): string {
  const gst = s.match(/(\d+)\s*%\s*GST/i);
  const amounts = [...s.replace(/\+?\s*\d+\s*%\s*GST/i, "").matchAll(/\d[\d,]*/g)].map((m) => num(m[0]));
  const total = amounts.reduce((t, n) => t + n, 0);
  return inr(total) + (gst ? ` + ${gst[1]}% GST` : "");
}

/** A free-text fee cell → its bands ([] = not understood). */
function textBands(cell: string): Band[] {
  if (NOT_ALLOWED.test(cell)) return [{ From: "", To: "", Unit: "", Details: cell }];
  const bands: Band[] = [];
  const timed = new RegExp(String.raw`\b(?:within\s+(\d+)\s*-\s*(\d+)|before\s+(\d+))\s*(?:hrs?|hours?)\.?\s*:?\s*(${MONEY})`, "gi");
  const rest = cell.replace(timed, (_all, a, b, before, money) => {
    const ends = (before ? [before] : [a, b]).map(Number).sort((x, y) => x - y);
    bands.push({ From: String(ends[0]), To: ends.length === 2 ? String(ends[1]) : "", Unit: "Hours", Details: moneyText(money) });
    return " ";
  });
  // A timed charge left unread: showing only some of them would mislead.
  if (new RegExp(String.raw`\d\s*(?:hrs?|hours?|days?)\.?\s*:?\s*(?:INR|Rs)`, "i").test(rest)) return [];
  if (bands.length) return bands;
  const only = cell.match(new RegExp(`^${MONEY}`, "i"));
  if (!only || (cell.match(/\b(?:INR|Rs)\b/gi) || []).length !== (only[0].match(/\b(?:INR|Rs)\b/gi) || []).length) return [];
  const cutoff = cell.match(/permitted\s+(\d+)\s*(?:hrs?|hours?)\s+before/i);
  return [{ From: cutoff ? String(Number(cutoff[1])) : "", To: "", Unit: cutoff ? "Hours" : "", Details: moneyText(only[0]) }];
}

export function parseBontonFareRules(html: string, journey: string): FlatRule[] {
  const found: Record<FlatRule["Type"], Band[]> = { Cancellation: [], Reissue: [] };
  const unread = new Set<FlatRule["Type"]>();
  let section: FlatRule["Type"] | null = null;
  let columns: Array<FlatRule["Type"] | null> | null = null;

  for (const cells of rowsOf(html)) {
    if (/^type$/i.test(cells[0]) && cells.some((c) => /fee/i.test(c))) { columns = cells.map(typeOf); section = null; continue; }
    if (columns) {
      const cols = columns;
      columns = null; // the first passenger row (All / Adult) is the one shown
      if (cells.length === cols.length) cols.forEach((t, i) => { if (t) found[t].push(...textBands(cells[i])); });
      continue;
    }
    if (cells.length === 1) {
      const t = typeOf(cells[0]);
      if (t) section = t;
      else if (/^baggage/i.test(cells[0])) section = null;
      continue;
    }
    if (!section || (cells.length === 2 && /^policy$/i.test(cells[0]))) continue;
    if (cells.length === 3 && /^(child|infant)/i.test(cells[0])) continue; // charges shown are per adult
    const [label, amount] = cells.slice(-2);
    const win = windowOf(label.replace(/^[^:]*:\s*/, ""));
    const fee = simpleFee(amount);
    if (win && fee) found[section].push({ ...win, Details: fee });
    else unread.add(section);
  }

  // The whole reply is just "Non Refundable".
  const all = clean(html);
  if (!found.Cancellation.length && NOT_ALLOWED.test(all)) found.Cancellation.push({ From: "", To: "", Unit: "", Details: all });

  const seen = new Set<string>();
  return (["Cancellation", "Reissue"] as const).flatMap((Type) =>
    (unread.has(Type) ? [] : found[Type]).map((b) => ({ JourneyPoints: journey, Type, ...b })))
    .filter((r) => { const k = JSON.stringify(r); return seen.has(k) ? false : !!seen.add(k); });
}
