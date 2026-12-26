// apps/backend/src/services/offerConfig.ts
//
// PUT /api/admin/sbt/offers — checks and tidies the offer lists before they
// are stored (booking emails P2, docs/audits/booking-emails-plan.md §7.1-D).
// One store for both surfaces: SBTConfig key "offers" = { flight[], hotel[] }.
//
// The pre-P2 fields (title, description, ctaText, ctaUrl, bgColor, imageUrl,
// enabled) are kept exactly as sent. The P2 fields are optional and checked:
//   headline ≤ 60, body ≤ 120, ctaLabel ≤ 24, linkUrl https only,
//   startsAt / endsAt ISO instants (end after start), surfaces ⊆ pdf|email,
//   emailTypes ⊆ flight_ticket|hotel_voucher, slot 1|2, active boolean.
// An offer shown on email needs a headline, at least one email type and a slot.
//
// Every item gets a stable `id` (the booking email log records the ids shown)
// and an `updatedAt` that moves only when the item changed — "newest updated
// wins" when two offers want the same slot.
import { randomUUID } from "node:crypto";
import {
  OFFER_SURFACES,
  EMAIL_PROMO_TYPES,
  OFFER_TEXT_LIMITS,
  offerDate,
} from "@plumtrips/shared/voucher-templates/voucherOffer";

type AnyObj = Record<string, any>;

export class OfferConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.join(" "));
  }
}

const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const str = (v: unknown) => (v == null ? "" : String(v).trim());

function isHttps(v: string): boolean {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
}

/** The item without its bookkeeping, to tell whether it changed. */
function contentKey(o: AnyObj): string {
  const { updatedAt: _u, ...rest } = o;
  return JSON.stringify(rest, Object.keys(rest).sort());
}

function normaliseItem(raw: unknown, where: string, problems: string[]): AnyObj {
  const o: AnyObj = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as AnyObj) } : {};
  const err = (m: string) => problems.push(`${where}: ${m}`);

  o.id = ID_RE.test(str(o.id)) ? str(o.id) : randomUUID();

  for (const [field, label] of [["headline", "Headline"], ["body", "Body"], ["ctaLabel", "Button label"]] as const) {
    if (o[field] == null || o[field] === "") {
      delete o[field];
      continue;
    }
    o[field] = str(o[field]);
    const max = OFFER_TEXT_LIMITS[field];
    if (o[field].length > max) err(`${label} is longer than ${max} characters.`);
    if (!o[field]) delete o[field];
  }

  if (o.linkUrl == null || str(o.linkUrl) === "") delete o.linkUrl;
  else {
    o.linkUrl = str(o.linkUrl);
    if (!isHttps(o.linkUrl)) err("Link must be a full https:// address.");
  }

  for (const [field, label] of [["startsAt", "Start"], ["endsAt", "End"]] as const) {
    if (o[field] == null || o[field] === "") {
      delete o[field];
      continue;
    }
    const d = offerDate(o[field]);
    if (!d) err(`${label} is not a valid date and time.`);
    else o[field] = d.toISOString();
  }
  if (o.startsAt && o.endsAt && new Date(o.endsAt) <= new Date(o.startsAt)) err("End must be after Start.");

  if (o.surfaces != null) {
    const list = Array.isArray(o.surfaces) ? o.surfaces : [];
    const bad = list.filter((x: unknown) => !(OFFER_SURFACES as readonly unknown[]).includes(x));
    if (bad.length) err(`"Show on" accepts only PDF and Email.`);
    o.surfaces = OFFER_SURFACES.filter((x) => list.includes(x));
    if (!o.surfaces.length) delete o.surfaces;
  }
  if (o.emailTypes != null) {
    const list = Array.isArray(o.emailTypes) ? o.emailTypes : [];
    const bad = list.filter((x: unknown) => !(EMAIL_PROMO_TYPES as readonly unknown[]).includes(x));
    if (bad.length) err("Email types accepts only Flight e-ticket and Hotel voucher.");
    o.emailTypes = EMAIL_PROMO_TYPES.filter((x) => list.includes(x));
  }
  if (o.slot == null || o.slot === "") delete o.slot;
  else if (o.slot === 1 || o.slot === 2 || o.slot === "1" || o.slot === "2") o.slot = Number(o.slot);
  else err("Slot must be 1 or 2.");

  if (o.active == null) o.active = true;
  else if (typeof o.active !== "boolean") err("Active must be on or off.");

  if (Array.isArray(o.surfaces) && o.surfaces.includes("email")) {
    if (!o.headline) err("An email offer needs a Headline.");
    if (!Array.isArray(o.emailTypes) || !o.emailTypes.length) err("An email offer needs at least one email type.");
    if (o.slot !== 1 && o.slot !== 2) err("An email offer needs Slot 1 or 2.");
  }
  return o;
}

/**
 * The value to store: both lists checked, ids kept / given, updatedAt kept for
 * an unchanged item (matched by id in `previous`) and set to `now` otherwise.
 * Throws OfferConfigError listing every problem.
 */
export function normaliseOffers(body: AnyObj, previous: AnyObj | null | undefined, now: Date): { flight: AnyObj[]; hotel: AnyObj[] } {
  const problems: string[] = [];
  const prevById = new Map<string, AnyObj>();
  for (const list of [previous?.flight, previous?.hotel]) {
    for (const p of Array.isArray(list) ? list : []) if (p && ID_RE.test(str(p.id))) prevById.set(str(p.id), p);
  }
  const seen = new Set<string>();
  const out = { flight: [] as AnyObj[], hotel: [] as AnyObj[] };
  for (const tab of ["flight", "hotel"] as const) {
    const list = Array.isArray(body?.[tab]) ? body[tab] : [];
    list.forEach((raw: unknown, i: number) => {
      const o = normaliseItem(raw, `${tab === "flight" ? "Flight" : "Hotel"} offer ${i + 1}`, problems);
      if (seen.has(o.id)) o.id = randomUUID(); // a copied row must not share an id
      seen.add(o.id);
      const prev = prevById.get(o.id);
      const prevAt = offerDate(prev?.updatedAt);
      o.updatedAt = prev && prevAt && contentKey(prev) === contentKey(o) ? prevAt.toISOString() : now.toISOString();
      out[tab].push(o);
    });
  }
  if (problems.length) throw new OfferConfigError(problems);
  return out;
}
