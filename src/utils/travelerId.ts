// apps/backend/src/utils/travelerId.ts
//
// Traveller ids (<CODE>-NNN): ONE number series per company, ONE id per person.
//
// Every person can have two records: a member record (CustomerMember, keyed
// by customerId + email) and a traveller profile (TravellerProfile, keyed by
// workspaceId). They used to be numbered by two separate "highest in use + 1"
// reads, one per collection, with nothing locking the number between the read
// and the write. The profile series restarted at 1 while the member series was
// already further on, so a profile took a number that belonged to a different
// person's member record (StatusNeo, 3 Dec 2026 — docs/audits/
// request-workflow-audit.md §22).
//
// Now:
//   - The number comes from one atomic counter per company in `counters`
//     (_id "travellerId:<customerId>", $inc). On first use it is seeded with
//     $max from the highest number in use across BOTH collections, so a seed
//     can never lower a counter another request has already moved on.
//   - resolveTravellerId gives a person their id: the member record's id if it
//     has one, else (for a member) their profile's id, else the next number.
//     It never returns an id somebody else already holds.
//   - Member writers call ensureMemberTravellerId AFTER their upsert, so a
//     number is only drawn for a record that really lacks one (a login does
//     not use one up).
//   - Profile writers call assignNewProfileTravellerId, which also returns the
//     member record to link (found by email in the same company, server-side)
//     and writes the same id onto that member if it had none.
//   - A missing company (no customer, or no name and no workspace code) is an
//     error, never a "Traveller"/"PLUM" fallback prefix.
//
// CSTEP: a cstepEnabled workspace's PROFILE id is the employee id an admin
// enters (services/cstepTravellerIds.ts) — profile writers there never call
// this module, and CSTEP profiles are excluded from the seed and from the
// "held by" checks. Member records in a CSTEP company keep today's rules (see
// ensureMemberTravellerId's keepBlankInCstep).
import mongoose from "mongoose";
import Customer from "../models/Customer.js";
import CustomerMember from "../models/CustomerMember.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import TravellerProfile from "../models/TravellerProfile.js";
import Counter from "../models/Counter.js";
import logger from "./logger.js";

const STOP_WORDS = new Set([
  "for", "of", "and", "the", "a", "an", "in", "to", "by", "at", "or",
  "pvt", "ltd", "private", "limited", "llp", "inc", "corp", "company",
  "consulting", "services", "solutions", "technologies",
  "productions", "enterprises", "group",
]);

export function deriveWorkspaceCode(companyName: string, override?: string): string {
  if (override && override.trim().length >= 2) {
    return override.trim().toUpperCase().substring(0, 6);
  }

  const words = companyName
    .replace(/[^a-zA-Z0-9\s]/g, "")
    .split(/\s+/)
    .filter((w) => w.length > 0 && !STOP_WORDS.has(w.toLowerCase()));

  if (words.length === 0) {
    return companyName.replace(/\s/g, "").substring(0, 6).toUpperCase() || "PLUM";
  }

  if (words.length === 1) {
    return words[0].substring(0, 6).toUpperCase();
  }

  const acronym = words.map((w) => w[0].toUpperCase()).join("");
  return acronym.substring(0, 6);
}

/** Thrown when no traveller id can be issued (unknown company, no free number). */
export class TravellerIdError extends Error {
  code = "TRAVELLER_ID_UNAVAILABLE";
  constructor(message: string) {
    super(message);
    this.name = "TravellerIdError";
  }
}

const MAX_DRAWS = 20;
const BLANK = { $in: ["", null] };

export function travellerIdCounterKey(customerId: string): string {
  return `travellerId:${customerId}`;
}

export function formatTravellerId(prefix: string, n: number): string {
  return `${prefix}${n < 1000 ? String(n).padStart(3, "0") : String(n)}`;
}

function normEmail(v: unknown): string {
  return String(v ?? "").trim().toLowerCase();
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** "<CODE>-" for the company. Throws — never falls back to a made-up prefix. */
export async function travellerIdPrefix(customerId: string): Promise<string> {
  const cid = String(customerId ?? "").trim();
  if (!cid || !mongoose.isValidObjectId(cid)) {
    throw new TravellerIdError(`Traveller id: no company for customerId "${cid}"`);
  }
  const customer: any = await Customer.findById(cid).select("legalName name workspaceCode").lean();
  if (!customer) throw new TravellerIdError(`Traveller id: company ${cid} not found`);
  const name = String(customer.legalName || customer.name || "").trim();
  const override = String(customer.workspaceCode || "").trim();
  if (!name && override.length < 2) {
    throw new TravellerIdError(`Traveller id: company ${cid} has no name and no workspace code`);
  }
  return `${deriveWorkspaceCode(name, override)}-`;
}

/** The company's workspaces whose profiles use this series (CSTEP ones excluded). */
async function seriesWorkspaceIds(customerId: string): Promise<any[]> {
  const rows: any[] = await CustomerWorkspace.find({ customerId: String(customerId) })
    .select("_id config.features.cstepEnabled")
    .lean();
  return rows.filter((w) => w?.config?.features?.cstepEnabled !== true).map((w) => w._id);
}

/** True when the company's workspace is a CSTEP workspace. */
export async function isCstepCustomer(customerId: string): Promise<boolean> {
  const ws: any = await CustomerWorkspace.findOne({ customerId: String(customerId) })
    .select("config.features.cstepEnabled")
    .lean();
  return ws?.config?.features?.cstepEnabled === true;
}

/** Highest number in use under `prefix`, over member records AND (non-CSTEP) profiles. */
export async function highestTravellerNumberInUse(customerId: string, prefix: string, wsIds?: any[]): Promise<number> {
  const re = new RegExp(`^${escapeRe(prefix)}(\\d+)$`);
  const workspaces = wsIds ?? (await seriesWorkspaceIds(customerId));
  const [members, profiles] = await Promise.all([
    CustomerMember.find({ customerId: String(customerId), travelerId: re }).select("travelerId").lean(),
    workspaces.length
      ? TravellerProfile.find({ workspaceId: { $in: workspaces }, travelerId: re }).select("travelerId").lean()
      : Promise.resolve([]),
  ]);
  let max = 0;
  for (const r of [...(members as any[]), ...(profiles as any[])]) {
    const m = re.exec(String(r.travelerId || ""));
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return max;
}

/** Seed the company's counter on first use. $max: never lowers a counter already in use. */
async function seedCounter(customerId: string, prefix: string, wsIds: any[]): Promise<void> {
  const _id = travellerIdCounterKey(customerId);
  if (await Counter.exists({ _id })) return;
  const max = await highestTravellerNumberInUse(customerId, prefix, wsIds);
  try {
    await Counter.updateOne({ _id }, { $max: { seq: max } }, { upsert: true });
  } catch (e: any) {
    if (e?.code !== 11000) throw e;
    // Two first users raced the upsert: the document exists now, apply $max to it.
    await Counter.updateOne({ _id }, { $max: { seq: max } });
  }
}

/** The next number in the company's series. Atomic: two callers never get the same one. */
export async function nextTravellerNumber(customerId: string, prefix: string, wsIds?: any[]): Promise<number> {
  const workspaces = wsIds ?? (await seriesWorkspaceIds(customerId));
  await seedCounter(String(customerId), prefix, workspaces);
  const doc: any = await Counter.findOneAndUpdate(
    { _id: travellerIdCounterKey(String(customerId)) },
    { $inc: { seq: 1 } },
    { upsert: true, new: true },
  ).lean();
  return doc.seq;
}

type Target = { kind: "member"; memberId?: any } | { kind: "profile"; profileId?: any };

/**
 * May the person (email) on `target` take `id`?
 *  - a new/updated MEMBER: no other member holds it, and no profile of a
 *    different person (another email, or none) holds it;
 *  - a new PROFILE: no other profile in the series holds it (the profile
 *    index is unique per workspace), and no member of a different person does.
 * `strict` (a freshly drawn number): any holder at all means taken.
 */
async function isFreeFor(
  customerId: string,
  wsIds: any[],
  id: string,
  email: string,
  target: Target,
  strict: boolean,
): Promise<boolean> {
  const [members, profiles] = await Promise.all([
    CustomerMember.find({ customerId: String(customerId), travelerId: id }).select("_id email").lean(),
    wsIds.length
      ? TravellerProfile.find({ workspaceId: { $in: wsIds }, travelerId: id }).select("_id email").lean()
      : Promise.resolve([]),
  ]);
  const same = (a: any, b: any) => a != null && b != null && String(a) === String(b);
  for (const m of members as any[]) {
    if (target.kind === "member" && same(m._id, target.memberId)) continue;
    if (strict || target.kind === "member") return false;
    if (!email || normEmail(m.email) !== email) return false;
  }
  for (const p of profiles as any[]) {
    if (target.kind === "profile" && same(p._id, target.profileId)) continue;
    if (strict || target.kind === "profile") return false;
    if (!email || normEmail(p.email) !== email) return false;
  }
  return true;
}

/**
 * The traveller id for one person in one company: the member record's id,
 * else (when assigning a member) their profile's id, else the next number.
 * Never an id somebody else holds. Throws TravellerIdError for an unknown
 * company. Writes nothing except the counter.
 */
export async function resolveTravellerId(params: {
  customerId: string;
  email?: string | null;
  target: Target;
  /** The member record already known to be this person's (skips the email lookup). */
  member?: { _id: any; travelerId?: string } | null;
}): Promise<string> {
  const customerId = String(params.customerId ?? "");
  const prefix = await travellerIdPrefix(customerId);
  const wsIds = await seriesWorkspaceIds(customerId);
  const email = normEmail(params.email);

  const candidates: string[] = [];
  const member: any =
    params.member !== undefined
      ? params.member
      : email
        ? await CustomerMember.findOne({ customerId, email }).select("_id travelerId").lean()
        : null;
  if (member?.travelerId) candidates.push(String(member.travelerId));
  if (params.target.kind === "member" && email && wsIds.length) {
    const prof: any = await TravellerProfile.findOne({ workspaceId: { $in: wsIds }, email, travelerId: { $gt: "" } })
      .sort({ createdAt: 1 })
      .select("travelerId")
      .lean();
    if (prof?.travelerId) candidates.push(String(prof.travelerId));
  }
  for (const c of candidates) {
    if (await isFreeFor(customerId, wsIds, c, email, params.target, false)) return c;
  }

  for (let i = 0; i < MAX_DRAWS; i++) {
    const id = formatTravellerId(prefix, await nextTravellerNumber(customerId, prefix, wsIds));
    if (await isFreeFor(customerId, wsIds, id, email, params.target, true)) return id;
    // held by an id written outside the counter — draw again
  }
  throw new TravellerIdError(`Traveller id: no free number for company ${customerId} after ${MAX_DRAWS} draws`);
}

/**
 * Give a member record an id if it has none. Call it AFTER the member upsert:
 * a member that already has an id costs one read and draws nothing.
 * keepBlankInCstep: leave a blank member blank in a CSTEP company (the paths
 * that have always left CSTEP members blank keep doing so).
 */
export async function ensureMemberTravellerId(
  memberId: any,
  opts: { keepBlankInCstep?: boolean } = {},
): Promise<string> {
  if (!memberId) return "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const m: any = await CustomerMember.findById(memberId).select("_id customerId email travelerId").lean();
    if (!m) return "";
    if (m.travelerId) return String(m.travelerId);
    if (opts.keepBlankInCstep && (await isCstepCustomer(m.customerId))) return "";
    const id = await resolveTravellerId({
      customerId: m.customerId,
      email: m.email,
      target: { kind: "member", memberId: m._id },
      member: null, // this member has no id to reuse; look at the profile next
    });
    try {
      await CustomerMember.updateOne(
        { _id: m._id, $or: [{ travelerId: BLANK }, { travelerId: { $exists: false } }] },
        { $set: { travelerId: id } },
      );
    } catch (e: any) {
      if (e?.code !== 11000) throw e;
      continue; // somebody took it between the check and the write — try again
    }
    // modifiedCount 0 = another request set it first; the re-read returns it.
  }
  const final: any = await CustomerMember.findById(memberId).select("travelerId").lean();
  if (final?.travelerId) return String(final.travelerId);
  throw new TravellerIdError(`Traveller id: could not set an id on member ${memberId}`);
}

/**
 * Login-safe wrapper: a member id problem must never fail a sign-in. It is
 * logged as an error (loud), and the member keeps no id until the next write.
 */
export async function ensureMemberTravellerIdLogged(
  memberId: any,
  where: string,
  opts: { keepBlankInCstep?: boolean } = {},
): Promise<string> {
  try {
    return await ensureMemberTravellerId(memberId, opts);
  } catch (err: any) {
    logger.error("[travellerId] member id not issued", { where, memberId: String(memberId), error: err?.message });
    return "";
  }
}

/**
 * The id and member link for a NEW non-CSTEP profile. The member record is
 * found server-side: `linkedMemberId` when the caller already knows it (a
 * self-create, an explicit link), else by email in the same company. When
 * that member has no id yet, it gets the same one now, so both records carry
 * one id. Throws TravellerIdError for an unknown company.
 */
export async function assignNewProfileTravellerId(params: {
  workspaceId: any;
  customerId?: any;
  email?: string | null;
  linkedMemberId?: any;
}): Promise<{ travelerId: string; linkedMemberId: any | null; customerId: string }> {
  let customerId = String(params.customerId ?? "").trim();
  if (!customerId) {
    const ws: any = params.workspaceId
      ? await CustomerWorkspace.findById(params.workspaceId).select("customerId").lean()
      : null;
    customerId = String(ws?.customerId ?? "").trim();
  }
  if (!customerId) throw new TravellerIdError(`Traveller id: workspace ${params.workspaceId} has no company`);

  const email = normEmail(params.email);
  let member: any = null;
  if (params.linkedMemberId) {
    member = await CustomerMember.findOne({ _id: params.linkedMemberId, customerId }).select("_id travelerId email").lean();
  }
  if (!member && email) {
    member = await CustomerMember.findOne({ customerId, email }).select("_id travelerId email").lean();
  }

  const travelerId = await resolveTravellerId({
    customerId,
    email: email || member?.email,
    target: { kind: "profile" },
    member,
  });

  if (member && !member.travelerId) {
    try {
      await CustomerMember.updateOne(
        { _id: member._id, $or: [{ travelerId: BLANK }, { travelerId: { $exists: false } }] },
        { $set: { travelerId } },
      );
    } catch (e: any) {
      if (e?.code !== 11000) throw e;
      // another member holds it after all: the member gets its own id later
    }
  }
  return { travelerId, linkedMemberId: member?._id ?? null, customerId };
}
