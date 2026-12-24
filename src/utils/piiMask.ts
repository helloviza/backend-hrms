// apps/backend/src/utils/piiMask.ts
// Shared last-4 masking for passport/PAN-shaped identifiers — used by any
// list/export view that must not hand out full numbers to every reader with
// READ access (see docs/audits/traveller-profiles-scoping.md §4.3).
export function maskTailId(value: unknown): string | undefined {
  if (value === null || value === undefined || value === "") return value as any;
  const str = String(value);
  return str.length <= 4 ? "*".repeat(str.length) : "*".repeat(str.length - 4) + str.slice(-4);
}

/* ─────────────────────────────────────────────────────────────────────
 * PASSPORT VAULT MASKING — for the ops/cross-tenant dossier when the
 * caller does not hold travellerIdentityPII (models/UserPermission.ts).
 *
 * resolvePassportVault() (routes/workspace.travellers.ts) echoes the
 * passport number in THREE places besides the traveller record itself,
 * and masking the record alone would hand the number straight back through
 * the tab beside it:
 *   - mrz.line2         — a TD3 line 2 opens with the 9-character document
 *                         number field (positions 0–8), then its check digit;
 *   - scan.documentNumber — what the passport scan was read as;
 *   - mismatch.comparison — per-field rows whose `field` is "documentNumber"
 *                         carry the typed and extracted values side by side.
 * Everything else in the vault (names, dates, nationality, corroboration
 * state) is what the dossier's own fields already show, and stays.
 *
 * Deliberately a deep, key-driven walk rather than a hand-written copy of
 * the vault's shape: the vault has grown fields three times already, and a
 * shape-copy would silently stop masking the next one.
 * ───────────────────────────────────────────────────────────────────── */
const MRZ_TD3_DOC_NUMBER_LEN = 9;
const ALWAYS_MASK_KEYS = new Set(["passportNo", "documentNumber", "passportValue", "fileValue", "profileValue"]);
const VALUE_KEYS_MASKED_FOR_DOC_NUMBER = new Set(["typedValue", "extractedValue", "mrzValue", "vizValue", "value"]);

export function maskMrzLine2(line: unknown): unknown {
  if (typeof line !== "string" || !line) return line;
  const head = line.slice(0, MRZ_TD3_DOC_NUMBER_LEN);
  return (maskTailId(head) ?? head) + line.slice(MRZ_TD3_DOC_NUMBER_LEN);
}

export function maskPassportVault<T>(vault: T): T {
  const seen = new WeakSet<object>();
  const walk = (node: any, parent?: any): any => {
    if (node === null || typeof node !== "object") return node;
    if (seen.has(node)) return node;
    seen.add(node);
    if (Array.isArray(node)) return node.map((v) => walk(v, node));
    const out: Record<string, any> = {};
    const isDocNumberRow = String(node.field ?? "") === "documentNumber";
    for (const [k, v] of Object.entries(node)) {
      if (k === "line2" && typeof v === "string") out[k] = maskMrzLine2(v);
      else if (ALWAYS_MASK_KEYS.has(k) && typeof v === "string") out[k] = maskTailId(v);
      else if (isDocNumberRow && VALUE_KEYS_MASKED_FOR_DOC_NUMBER.has(k) && typeof v === "string") out[k] = maskTailId(v);
      else out[k] = walk(v, node);
    }
    void parent;
    return out;
  };
  return walk(vault) as T;
}

/* ─────────────────────────────────────────────────────────────────────
 * CONTACT-CHANNEL MASKING — for surfaces that must show WHO a row is
 * about without handing out a way to reach them.
 *
 * ⚠ THESE ARE SERVER-SIDE MASKS. They exist to be applied BEFORE a value
 * is written into a response body, never in a component. A frontend that
 * receives the real value and hides it has not masked anything — the
 * value is in the network tab, in the browser cache and in any log that
 * captured the response. Every caller of these functions is a route.
 *
 * The bullet is U+2022, not an asterisk, so a masked value reads as a
 * deliberate redaction rather than a wildcard or a shell glob.
 * ───────────────────────────────────────────────────────────────────── */

/**
 * "imran@gmail.com" -> "i•••@gmail.com".
 *
 * ── WHY THE DOMAIN SURVIVES ───────────────────────────────────────────
 * It is the half that is useful and the half that is not identifying: a
 * support agent needs "is this a Gmail address or their company's?" to
 * make sense of a deliverability question, and "@gmail.com" narrows the
 * person down to about two billion people. The local part is the actual
 * identifier and the actual delivery address, so it is what goes.
 *
 * A single leading character, not three: it is enough to tell two rows
 * apart at a glance, and any more starts reconstructing the address.
 * Anything that is not shaped like an email is masked WHOLE rather than
 * passed through — a value we cannot parse is a value we cannot promise
 * is safe.
 */
export function maskEmailAddress(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const str = String(value);
  const at = str.lastIndexOf("@");
  if (at <= 0 || at === str.length - 1) return "•••";
  return `${str[0]}•••${str.slice(at)}`;
}

/**
 * "+919876544417" -> "+91 •••••• 4417";  "9876544417" -> "•••••• 4417".
 *
 * Last four and nothing else — the same last-4 convention maskTailId()
 * above already sets for passport and PAN, because it is what lets a
 * person on a call confirm "yes, that's my number" without the number
 * ever being on the screen in front of the agent.
 *
 * A leading country code is kept when the value carries one explicitly
 * (a `+` prefix). It is not an identifier, it is a country, and dropping
 * it would make two numbers from different countries look identical.
 * A number with fewer than five digits is masked whole: there is nothing
 * left to hide behind the last four.
 */
export function maskPhoneNumber(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const str = String(value).trim();
  const digits = str.replace(/\D/g, "");
  if (digits.length <= 4) return "••••";

  // A `+` means the caller wrote the country code; anything else is a
  // bare national number and gets no invented prefix.
  let cc = "";
  let rest = digits;
  if (str.startsWith("+")) {
    // India is the only market this surface has today, so +91 is split
    // exactly. Any other code falls back to leaving the whole number
    // after the `+` masked-but-for-the-last-four, which is still correct
    // — just without the country broken out.
    if (digits.startsWith("91") && digits.length > 10) {
      cc = "+91 ";
      rest = digits.slice(2);
    } else {
      cc = "+";
    }
  }
  return `${cc}${"•".repeat(Math.max(2, rest.length - 4))} ${rest.slice(-4)}`;
}

/**
 * A date of birth, hidden but not erased: "••••-••-••" when one is on
 * file, null when none is.
 *
 * Returning null for both would collapse "we are not showing you this"
 * into "there is nothing here", and an agent would go and ask a consumer
 * for a date of birth we already hold. The mask says which it is.
 */
export function maskDateOfBirth(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return "••••-••-••";
}

/* ─────────────────────────────────────────────────────────────────────
 * MASKED-VALUE DETECTION AND DEEP IDENTITY WITHHOLDING (2026-12-24)
 *
 * A masked value handed to a client can come straight back on a save:
 * an edit form re-posts "****4567" for a passport it was never shown, or
 * "••••-••-••" for a DOB. Every write path that accepts a passport number
 * or DOB must treat such a value as "leave unchanged", never store it.
 * maskTailId pads with "*" and the DOB / contact masks use U+2022; a real
 * passport number or "YYYY-MM-DD" date contains neither.
 * ───────────────────────────────────────────────────────────────────── */
export function isMaskedIdentityValue(value: unknown): boolean {
  return typeof value === "string" && /[*\u2022]/.test(value);
}

/**
 * Which identity field a key names, in any spelling our models, forms and the
 * suppliers use: passportNo / PassportNo / passport_number / documentNumber,
 * dob / DateOfBirth / birthDate, PAN / panNumber / GuardianPAN, Aadhaar,
 * visaNumber. Keys are compared lower-case with separators removed.
 */
export type IdentityKeyKind = "passport" | "dob" | "pan" | "aadhaar" | "visaNumber";
const IDENTITY_KEYS: Record<string, IdentityKeyKind> = {};
for (const k of ["passportno", "passportnumber", "passportnum", "passport", "documentnumber", "docnumber", "ppno"]) IDENTITY_KEYS[k] = "passport";
for (const k of ["dob", "dateofbirth", "birthdate", "dateofbirthdate"]) IDENTITY_KEYS[k] = "dob";
for (const k of ["pan", "panno", "pannumber", "pancard", "pancardnumber", "pancardno", "corporatepan", "guardianpan", "leadpan", "heldleadpan", "paxpan"]) IDENTITY_KEYS[k] = "pan";
for (const k of ["aadhaar", "aadhaarno", "aadhaarnumber", "aadhar", "aadharno", "aadharnumber"]) IDENTITY_KEYS[k] = "aadhaar";
for (const k of ["visanumber", "visano"]) IDENTITY_KEYS[k] = "visaNumber";

export function identityKeyKind(key: string): IdentityKeyKind | null {
  return IDENTITY_KEYS[String(key).toLowerCase().replace(/[^a-z0-9]/g, "")] ?? null;
}

/**
 * OUR mask formats, exactly: maskTailId ("****4567" — stars then at most the
 * last 4; all stars when 4 or shorter) and maskDateOfBirth ("••••-••-••").
 * A supplier's own masking ("XXXXXX1234") is not ours and never matches.
 */
export function isOurIdentityMask(value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (value === "••••-••-••") return true;
  return /^(\*{1,4}|\*+[^*]{4})$/.test(value);
}

/**
 * Keys holding a supplier's stored reply (TBO / Bonton echo, voucher, booking
 * detail). Never walked: what a supplier sends back — its own masks included —
 * is not passenger input, and must never stop a booking being saved.
 */
const SUPPLIER_REPLY_KEYS = new Set([
  "raw", "rawresponse", "response", "bookingdetails", "bookingdetailraw", "tbovoucherdata",
  "returnticketresult", "supplierresponse", "supplierresponses", "flightitinerary", "result",
]);

/**
 * Every path in `value` where a passenger identity field (identityKeyKind)
 * holds one of OUR masks — "Passengers[0].PassportNo", "pan.number". Paths
 * only, never the values. Stored supplier replies are skipped. Used to stop a
 * mask reaching a supplier, a payment or the database.
 */
export function findMaskedIdentityFields(value: unknown, max = 20): string[] {
  return walkMaskedIdentity(value, max, false);
}

/**
 * Removes every field findMaskedIdentityFields would report, in place, and
 * returns their paths. For a save AFTER the supplier booked: the booking is
 * always recorded — without the hidden value — and the caller flags it.
 */
export function stripMaskedIdentityFields(value: unknown, max = 200): string[] {
  return walkMaskedIdentity(value, max, true);
}

function walkMaskedIdentity(value: unknown, max: number, strip: boolean): string[] {
  const found: string[] = [];
  const seen = new WeakSet<object>();
  const walk = (node: any, path: string, parentKind: IdentityKeyKind | null, depth: number) => {
    if (found.length >= max || depth > 40 || node === null || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    const entries: Array<[string, any]> = Array.isArray(node) ? node.map((v, i) => [String(i), v]) : Object.entries(node);
    for (const [k, v] of entries) {
      if (!Array.isArray(node) && SUPPLIER_REPLY_KEYS.has(k.toLowerCase())) continue;
      const childPath = Array.isArray(node) ? `${path}[${k}]` : path ? `${path}.${k}` : k;
      // { pan: { number: "****" } } — the stored shape of PAN / Aadhaar.
      const kind = Array.isArray(node) ? parentKind : identityKeyKind(k) ?? (parentKind && k === "number" ? parentKind : null);
      if (kind && isOurIdentityMask(v)) {
        found.push(childPath);
        if (strip && !Array.isArray(node)) delete node[k];
      } else if (v && typeof v === "object") walk(v, childPath, Array.isArray(node) ? parentKind : identityKeyKind(k), depth + 1);
    }
  };
  walk(value, "", null, 0);
  return found;
}

/**
 * TD3 line 2 with BOTH the document number (0–8, check 9) and the date of
 * birth (13–18, check 19) masked. maskMrzLine2 only covers the first.
 */
export function maskMrzLine2Identity(line: unknown): unknown {
  const head = maskMrzLine2(line);
  if (typeof head !== "string" || head.length < 20) return head;
  return head.slice(0, 13) + "*".repeat(7) + head.slice(20);
}

/**
 * Deep copy with every passport number last-4 masked and every DOB replaced
 * by the DOB mask, at any depth — for payloads whose shape is not ours to
 * enumerate (stored supplier responses, the passport vault, approval
 * requests). Comparison rows ({ field: "documentNumber" | "dateOfBirth",
 * ...values }) are masked too, and so is MRZ line 2.
 */
export function withholdIdentityDeep<T>(value: T): T {
  const seen = new WeakSet<object>();
  const walk = (node: any): any => {
    if (node === null || typeof node !== "object") return node;
    if (node instanceof Date) return node;
    // Only plain objects and arrays are walked: an ObjectId, Buffer or other
    // class instance passes through as itself (copying it would break JSON).
    if (!Array.isArray(node)) {
      const proto = Object.getPrototypeOf(node);
      if (proto !== Object.prototype && proto !== null) return node;
    }
    if (seen.has(node)) return node;
    seen.add(node);
    if (Array.isArray(node)) return node.map(walk);
    const out: Record<string, any> = {};
    const rowField = String(node.field ?? "");
    const isDocRow = rowField === "documentNumber" || rowField === "passportNo";
    const isDobRow = rowField === "dateOfBirth" || rowField === "dob";
    for (const [k, v] of Object.entries(node)) {
      if (k === "line2" && typeof v === "string") out[k] = maskMrzLine2Identity(v);
      else if (identityKeyKind(k) === "dob" && v !== null && v !== undefined && v !== "" && typeof v !== "object") out[k] = maskDateOfBirth(v);
      else if (identityKeyKind(k) === "dob" && v instanceof Date) out[k] = maskDateOfBirth(v);
      else if (identityKeyKind(k) && (typeof v === "string" || typeof v === "number")) out[k] = v === "" ? v : maskTailId(v);
      // { pan: { number }, aadhaar: { number } } — the stored identity-number shape.
      else if (identityKeyKind(k) && v && typeof v === "object" && !Array.isArray(v) && typeof (v as any).number === "string") {
        out[k] = { ...walk(v), number: maskTailId((v as any).number) };
      }
      else if ((isDocRow || isDobRow) && VALUE_KEYS_MASKED_FOR_DOC_NUMBER.has(k) && typeof v === "string") {
        out[k] = isDocRow ? maskTailId(v) : maskDateOfBirth(v);
      } else if ((isDocRow || isDobRow) && ALWAYS_MASK_KEYS.has(k) && typeof v === "string") {
        out[k] = isDocRow ? maskTailId(v) : maskDateOfBirth(v);
      } else out[k] = walk(v);
    }
    return out;
  };
  return walk(value) as T;
}

/**
 * VisaDocument.extractedFields ([{ key, value }]) with the passport number and
 * DOB values masked: documentNumber / dateOfBirth themselves and their
 * mismatch_<field>_mrz|viz and identity_mismatch_<field>_passport|profile
 * rows. check_* (passed / failed) and every other field are left as they are.
 */
export function withholdExtractedFields<T extends { key?: string; value?: unknown }>(fields: T[] | null | undefined): T[] {
  if (!Array.isArray(fields)) return [];
  return fields.map((f) => {
    const key = String(f?.key ?? "");
    if (/_severity$/.test(key)) return f;
    const core = key.replace(/^(identity_)?mismatch_/, "").replace(/_(mrz|viz|passport|profile)$/, "");
    const kind = identityKeyKind(core);
    if (!kind || typeof f?.value !== "string" || !f.value) return f;
    return { ...f, value: kind === "dob" ? maskDateOfBirth(f.value) : maskTailId(f.value) } as T;
  });
}
