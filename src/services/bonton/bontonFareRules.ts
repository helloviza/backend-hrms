// Bonton's fare rules are HTML whose layout differs by airline. Read into the
// same flat rules TBO sends on a search (MiniFareRules), so every page draws
// one summary and one details view. Seen live (Dec 2026):
//   1. "Cancellation | Amount" rows:  "Cancel within and before: 24HRS-4HRS | 4360"
//   2. "Cancellation Charges" policy: "Adult | 0 Day - 365 Day | 100 Percentage - Per Passenger"
//   3. One "Type | Cancellation Fee | Date Changes Fee" row of free text (IndiGo).
// and, read from the reply's text when no table gave a charge (Dec 2026 logs):
//   4. "CANCELLATION 5167 INR Before 5 hrs To 74 hrs …" (IX, 6E, QP, AI)
//   5. IndiGo "Cancellation Reissue INR 4999 from 3 HOURS To 1 DAYS before dept …"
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
  // "72 Hr - 365 Day": from 72 hours up to the whole booking window;
  // "0 Hr - 365 Day": the whole booking window, any time.
  if (units.length === 2 && units[1] === "Days" && Number(m[3]) >= 360) {
    return Number(m[1]) > 0 ? { From: String(Number(m[1])), To: "", Unit: units[0] } : { From: "", To: "", Unit: "" };
  }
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

/* ─────────────── layouts read from the reply's text ─────────────── */

/** Per kind: its bands ([] = none named), or null = not understood. */
type TextRead = Record<FlatRule["Type"], Band[] | null>;

const BEFORE_TO = /\bBefore\s+(\d+)\s*hrs?\s+To\s+(\d+)\s*hrs?\b/i;
const YEAR_HRS = 8760;

/** The fee written before a "Before A hrs To B hrs" window; null = not understood. */
function bandFee(s: string): string | null {
  const t = s.trim();
  const amt = t.match(/^(\d[\d,]*)\s*INR(\s*\+\s*(?:Fare Difference|Difference in Fare)(?:\s*\+\s*Taxes)?(?:\s+if any)?)?$/i);
  if (amt) return inr(num(amt[1])) + (amt[2] ? " + fare difference" : "");
  if (/^-\s*\+\s*(?:Fare Difference|Difference in Fare)(?:\s+if any)?$/i.test(t)) return "Fare difference only";
  const no = t.match(/^-\s*(.+)$/);
  return no && NOT_ALLOWED.test(no[1].trim()) ? no[1].trim() : null;
}

/** "<fee> Before A hrs To B hrs" pairs, nothing left over; null = not understood. */
function bandsBefore(body: string): Band[] | null {
  const parts = body.split(new RegExp(BEFORE_TO.source, "gi")); // [fee, A, B, fee, A, B, …, tail]
  if (parts.length < 4 || parts[parts.length - 1].trim()) return null;
  const bands: Band[] = [];
  for (let i = 0; i + 3 < parts.length; i += 3) {
    const fee = bandFee(parts[i]);
    const a = Number(parts[i + 1]), b = Number(parts[i + 2]);
    if (!fee || !(b > a)) return null;
    const win = b >= YEAR_HRS ? (a ? { From: String(a), To: "", Unit: "Hours" } : { From: "", To: "", Unit: "" })
      : { From: String(a), To: String(b), Unit: "Hours" };
    bands.push({ ...win, Details: fee });
  }
  return bands;
}

/**
 * 4. Sections in capitals, each fee followed by its window (IX, 6E, QP, AI):
 *    "NO SHOW … Before 0 hrs To 5 hrs DATE CHANGE 3667 INR + Fare Difference if any
 *     Before 5 hrs To 8760 hrs CANCELLATION 5167 INR Before 5 hrs To 74 hrs 4467 INR Before 74 hrs To 8760 hrs".
 *    NO SHOW is not a cancellation charge and is left out. A kind listed twice
 *    with different charges (two sectors) is not guessed between.
 */
function bandedText(all: string): TextRead | null {
  if (!BEFORE_TO.test(all)) return null;
  const marks = [...all.matchAll(/\b(NO[ _]SHOW|DATE CHANGE|RESCHEDULE|CANCELLATION)\b/g)];
  if (!marks.length) return null;
  const out: TextRead = { Cancellation: [], Reissue: [] };
  const firstSeen: Partial<Record<FlatRule["Type"], string>> = {};
  marks.forEach((m, i) => {
    const type: FlatRule["Type"] | null = /^(DATE|RESCH)/.test(m[1]) ? "Reissue" : m[1] === "CANCELLATION" ? "Cancellation" : null;
    if (!type || out[type] === null) return;
    const body = all.slice(m.index! + m[0].length, i + 1 < marks.length ? marks[i + 1].index : all.length);
    const bands = bandsBefore(body);
    const key = JSON.stringify(bands);
    if (bands === null || (firstSeen[type] !== undefined && firstSeen[type] !== key)) { out[type] = null; return; }
    if (firstSeen[type] === undefined) { firstSeen[type] = key; out[type] = bands; }
  });
  return out;
}

/** "INR 4999 from 3 HOURS To 1 DAYS before dept" | "INR 3499 from 3 DAYS & above before dept". */
const INDIGO_BAND = /INR\s*(\d[\d,]*)\s+from\s+(\d+)\s*(HOURS?|DAYS?)\s+(?:To\s+(\d+)\s*(HOURS?|DAYS?)|&\s*above)\s+before\s+dept\b/gi;

/**
 * 5. IndiGo's two lists under "Cancellation Reissue", each ending with an
 *    "& above" band: the first list is cancellation, the second reissue.
 *    "from 3 HOURS To 1 DAYS" is read as 3-24 hours.
 */
function indigoText(all: string): TextRead | null {
  const head = all.match(/\bCancellation\s+Reissue\b/i);
  if (!head) return null;
  const groups: Band[][] = [[]];
  let bad = false;
  const rest = all.slice(head.index! + head[0].length).replace(INDIGO_BAND, (_m, amt, a, ua, b, ub) => {
    const ha = /^d/i.test(ua) ? "Days" : "Hours";
    const hb = ub ? (/^d/i.test(ub) ? "Days" : "Hours") : ha;
    let band: Omit<Band, "Details">;
    if (!b) band = { From: String(Number(a)), To: "", Unit: ha };
    else if (ha === hb) band = { From: String(Number(a)), To: String(Number(b)), Unit: ha };
    else if (ha === "Hours") band = { From: String(Number(a)), To: String(Number(b) * 24), Unit: "Hours" };
    else { bad = true; band = { From: "", To: "", Unit: "" }; }
    groups[groups.length - 1].push({ ...band, Details: inr(num(amt)) });
    if (!b) groups.push([]);
    return " ";
  });
  // Nothing else in it but the fare basis code; exactly two lists.
  if (bad || rest.replace(/The FareBasisCode is:\s*\S+/i, "").trim()) return null;
  if (groups.length !== 3 || groups[2].length || !groups[0].length || !groups[1].length) return null;
  return { Cancellation: groups[0], Reissue: groups[1] };
}

/** Why a reply gave no rule, for the log: an error message instead of rules,
 *  rules that name no charge at all, or a layout not read yet. */
export function noRuleKind(html: string): "error_reply" | "no_figures" | "unread" {
  const t = clean(html);
  if (!t || /^response is null\b|^flight not found\b/i.test(t)) return "error_reply";
  return /(?:INR|Rs\.?|₹)\s*\d|\d[\d,]*\s*(?:INR\b|Amount\b|Percentage\b|%)/i.test(t) ? "unread" : "no_figures";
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
  // A short reply with no figure that says it plainly: "Special Non refundable
  // fares / No show No Refund", "Non-Refundable, Non-Changeable as per Series Fare policy."
  if (!found.Cancellation.length && !found.Reissue.length && !unread.size && all.length <= 200 && !/\d/.test(all)) {
    if (/\bnon[- ]?refundable\b/i.test(all)) found.Cancellation.push({ From: "", To: "", Unit: "", Details: "Non-refundable" });
    if (/\bnon[- ]?changeable\b/i.test(all)) found.Reissue.push({ From: "", To: "", Unit: "", Details: "Non-changeable" });
  }

  // No table gave a charge: the layouts that read as running text (their own
  // strict reading replaces the tables' verdict).
  if (!found.Cancellation.length && !found.Reissue.length) {
    const t = bandedText(all) || indigoText(all);
    if (t) {
      unread.clear();
      for (const k of ["Cancellation", "Reissue"] as const) {
        if (t[k] === null) unread.add(k);
        else found[k].push(...t[k]!);
      }
    }
  }

  const seen = new Set<string>();
  return (["Cancellation", "Reissue"] as const).flatMap((Type) =>
    (unread.has(Type) ? [] : found[Type]).map((b) => ({ JourneyPoints: journey, Type, ...b })))
    .filter((r) => { const k = JSON.stringify(r); return seen.has(k) ? false : !!seen.add(k); });
}
