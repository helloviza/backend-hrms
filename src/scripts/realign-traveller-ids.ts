// apps/backend/src/scripts/realign-traveller-ids.ts
//
// One-off realign of traveller ids after the one-counter fix
// (docs/audits/request-workflow-audit.md §22.10). Non-CSTEP companies only —
// a CSTEP workspace's profile id is the employee id, and its member records
// stay as they are.
//
// What it changes:
//   - A profile whose email matches a member record of the same company but
//     carries a DIFFERENT id takes the member's id (the member id is the one
//     on billing, bookings and exports). Linked to that member.
//   - A profile carrying ANOTHER person's member id gets the company's next
//     number — unless the usage scan finds its id on an invoice or in a sent
//     export/mail; then it keeps its id and is only re-linked.
//   - A profile not linked to its own member record (same email) is linked.
//   - A member record with a BLANK id gets its profile's id (when nobody else
//     holds it), else the company's next number.
//   Never changed: an existing member id; a CSTEP company; a profile on a
//   prefix that differs from the company's (e.g. Rehan's TRAVEL-…).
//
// Before an id changes, every place it appears is listed: the company's
// bookings, approval requests, manual/travel bookings, invoices, travel forms,
// claims, exports and the mail outbox (exact id match in the stored document).
//
// Dry run by default: prints a before/after table and a plan id. --apply needs
// --confirm=<plan id> (a database that changed in between gives a different
// id and is refused) and writes a backup of every touched document first.
// Writes are guarded on the old value; a profile whose id moves is parked on
// a temporary value first, so no two profiles ever hold one id mid-way.
// Running it again after an apply finds nothing to do.
//
// Usage:
//   pnpm -C apps/backend tsx src/scripts/realign-traveller-ids.ts --expect-db=<db>
//   pnpm -C apps/backend tsx src/scripts/realign-traveller-ids.ts --expect-db=<db> --apply --confirm=<planId> [--backup-dir=<dir>]
import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import {
  formatTravellerId,
  highestTravellerNumberInUse,
  nextTravellerNumber,
  travellerIdCounterKey,
  travellerIdPrefix,
} from "../utils/travelerId.js";

type Kind = "profile" | "member";
export interface RealignChange {
  company: string;
  customerId: string;
  kind: Kind;
  recordId: string;
  from: string;
  /** final id; for a new number, "NEW:<n>" in the plan (n = order within the company) */
  to: string;
  /** what the dry run expects that new number to be */
  preview: string;
  link?: string; // member _id to link a profile to
  reason: string;
  usage?: UsageHit[];
  keptBecause?: string;
}
export interface UsageHit {
  collection: string;
  count: number;
  blocking: boolean;
}
export interface RealignPlan {
  changes: RealignChange[];
  skipped: { company: string; customerId: string; why: string }[];
  planId: string;
}

const BLANK = (v: unknown) => !String(v ?? "").trim();
const em = (v: unknown) => String(v ?? "").trim().toLowerCase();
const short = (id: any) => String(id).slice(-6);

const USAGE_COLLECTIONS = /booking|approval|invoice|travelform|claim|export|report|voucher|outbox|mail|ticket|itinerar|request/i;
const BLOCKING = /invoice|outbox|mail|export|dispatch/i;
const NEVER_SCAN = /^(travellerprofiles|customermembers|counters|system\.)/;

async function scanUsage(id: string, customerId: string, wsIds: any[]): Promise<UsageHit[]> {
  const db = mongoose.connection.db!;
  const names = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c: any) => c.name as string)
    .filter((n) => USAGE_COLLECTIONS.test(n) && !NEVER_SCAN.test(n))
    .sort();
  const re = new RegExp(`(^|[^A-Za-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^0-9]|$)`);
  const cidObj = mongoose.isValidObjectId(customerId) ? new mongoose.Types.ObjectId(customerId) : null;
  const scope: any = {
    $or: [
      { customerId },
      ...(cidObj ? [{ customerId: cidObj }] : []),
      ...wsIds.flatMap((w) => [{ workspaceId: w }, { workspaceId: String(w) }]),
    ],
  };
  const hits: UsageHit[] = [];
  for (const name of names) {
    // Mail and exports may not carry the company: scan them whole.
    const filter = BLOCKING.test(name) ? {} : scope;
    let count = 0;
    for await (const doc of db.collection(name).find(filter)) {
      if (re.test(JSON.stringify(doc))) count++;
    }
    if (count) hits.push({ collection: name, count, blocking: BLOCKING.test(name) });
  }
  return hits;
}

/** Builds the plan. Reads only. */
export async function planRealign(): Promise<RealignPlan> {
  const db = mongoose.connection.db!;
  const workspaces: any[] = await db.collection("customerworkspaces").find({}).project({ customerId: 1, companyName: 1, name: 1, config: 1 }).toArray();
  const memberCustomerIds: string[] = (await db.collection("customermembers").distinct("customerId")).map(String);
  const customerIds = [...new Set([...workspaces.map((w) => String(w.customerId || "")), ...memberCustomerIds])].filter(Boolean).sort();

  const changes: RealignChange[] = [];
  const skipped: RealignPlan["skipped"] = [];

  for (const customerId of customerIds) {
    const wss = workspaces.filter((w) => String(w.customerId) === customerId);
    const members: any[] = await db.collection("customermembers").find({ customerId }).toArray();
    const wsIds = wss.map((w) => w._id);
    const profiles: any[] = wsIds.length ? await db.collection("travellerprofiles").find({ workspaceId: { $in: wsIds } }).toArray() : [];
    if (!members.length && !profiles.length) continue;

    const customer: any = mongoose.isValidObjectId(customerId)
      ? await db.collection("customers").findOne({ _id: new mongoose.Types.ObjectId(customerId) })
      : null;
    const company = String(customer?.legalName || customer?.name || wss[0]?.companyName || wss[0]?.name || `customer ${customerId}`);
    if (wss.some((w) => w?.config?.features?.cstepEnabled === true)) {
      skipped.push({ company, customerId, why: "CSTEP — left as it is" });
      continue;
    }
    let prefix: string;
    try {
      prefix = await travellerIdPrefix(customerId);
    } catch (e: any) {
      const blanks = members.filter((m) => BLANK(m.travelerId)).length;
      skipped.push({ company, customerId, why: `company unknown (${e?.message}); ${blanks} blank member id(s) not filled` });
      continue;
    }

    const counter: any = await db.collection("counters").findOne({ _id: travellerIdCounterKey(customerId) } as any);
    const start = Math.max(Number(counter?.seq || 0), await highestTravellerNumberInUse(customerId, prefix));
    let fresh = 0;
    const newNumber = () => {
      fresh++;
      return { to: `NEW:${fresh}`, preview: formatTravellerId(prefix, start + fresh) };
    };

    const memberByEmail = new Map(members.filter((m) => m.email).map((m) => [em(m.email), m]));
    const memberByTid = new Map(members.filter((m) => !BLANK(m.travelerId)).map((m) => [String(m.travelerId), m]));
    const profileFinal = new Map<string, { to: string; preview: string }>(); // profile _id → planned id

    // 1. Profiles — decide first, then check who holds what.
    type Decision = { p: any; kind: "pair" | "new" | "link"; target?: string; linkTo?: string; usage?: UsageHit[]; kept?: string };
    const decisions = new Map<string, Decision>();
    for (const p of profiles) {
      const from = String(p.travelerId || "");
      if (BLANK(from)) continue;
      const own = p.email ? memberByEmail.get(em(p.email)) : undefined;
      const holder = memberByTid.get(from);
      const linkTo = own && String(p.linkedMemberId || "") !== String(own._id) ? String(own._id) : undefined;
      let kind: Decision["kind"] | null = null;
      if (own && !BLANK(own.travelerId) && own.travelerId !== from) kind = "pair";
      else if (holder && (!own || String(holder._id) !== String(own._id))) kind = "new";
      else if (linkTo) kind = "link";
      if (!kind) continue;
      const d: Decision = { p, kind, ...(kind === "pair" ? { target: String(own!.travelerId) } : {}), ...(linkTo ? { linkTo } : {}) };
      if (kind !== "link") {
        d.usage = await scanUsage(from, customerId, wsIds);
        const blockingHit = d.usage.find((u) => u.blocking);
        if (blockingHit) d.kept = `on ${blockingHit.collection}`;
      }
      decisions.set(String(p._id), d);
    }
    const moves = (d?: Decision) => !!d && (d.kind === "pair" || d.kind === "new") && !d.kept;
    for (const d of decisions.values()) {
      const p = d.p;
      const from = String(p.travelerId);
      if (d.kind === "pair" && !d.kept) {
        const holderProfile = profiles.find((q) => q !== p && q.travelerId === d.target);
        if (holderProfile && !moves(decisions.get(String(holderProfile._id)))) {
          skipped.push({ company, customerId, why: `profile …${short(p._id)}: its member's id ${d.target} is held by profile …${short(holderProfile._id)}, which stays` });
          if (d.linkTo) changes.push({ company, customerId, kind: "profile", recordId: String(p._id), from, to: from, preview: from, link: d.linkTo, reason: "link only (its member's id is taken)" });
          continue;
        }
      }
      const base = { company, customerId, kind: "profile" as const, recordId: String(p._id), from, ...(d.linkTo ? { link: d.linkTo } : {}) };
      if (d.kind === "link") {
        changes.push({ ...base, to: from, preview: from, reason: "not linked to its member record — link" });
      } else if (d.kept) {
        changes.push({ ...base, to: from, preview: from, reason: "id kept — re-linked only", usage: d.usage, keptBecause: d.kept });
        profileFinal.set(String(p._id), { to: from, preview: from });
      } else if (d.kind === "pair") {
        changes.push({ ...base, to: d.target!, preview: d.target!, reason: "profile and member of the same person disagree — take the member's id", usage: d.usage });
        profileFinal.set(String(p._id), { to: d.target!, preview: d.target! });
      } else {
        const t = newNumber();
        changes.push({ ...base, ...t, reason: "profile carries another person's member id — new number", usage: d.usage });
        profileFinal.set(String(p._id), t);
      }
    }

    // 2. Blank member ids.
    for (const m of members) {
      if (!BLANK(m.travelerId)) continue;
      const p = m.email ? profiles.find((q) => q.email && em(q.email) === em(m.email) && !BLANK(q.travelerId)) : undefined;
      const planned = p ? profileFinal.get(String(p._id)) ?? { to: String(p.travelerId), preview: String(p.travelerId) } : null;
      let target: { to: string; preview: string };
      let reason: string;
      if (planned && (planned.to.startsWith("NEW:") || !memberByTid.has(planned.to))) {
        target = planned;
        reason = "blank member id — take the person's profile id";
      } else {
        target = newNumber();
        reason = p ? "blank member id — its profile's id belongs to someone else, new number" : "blank member id — new number";
      }
      changes.push({ company, customerId, kind: "member", recordId: String(m._id), from: "", to: target.to, preview: target.preview, reason });
      if (!target.to.startsWith("NEW:")) memberByTid.set(target.to, m);
    }
  }

  const planId = crypto
    .createHash("sha256")
    .update(JSON.stringify({ changes: changes.map(({ preview, usage, ...c }) => c), skipped }))
    .digest("hex")
    .slice(0, 16);
  return { changes, skipped, planId };
}

function printPlan(plan: RealignPlan, log: (l: string) => void) {
  log("");
  log("workspace | record | old | new | why");
  for (const c of plan.changes) {
    const nu = c.to.startsWith("NEW:") ? `${c.preview} (new number)` : c.to;
    const link = c.link ? ` + link to member …${short(c.link)}` : "";
    log(`${c.company} | ${c.kind} …${short(c.recordId)} | ${c.from || "(blank)"} | ${nu}${link} | ${c.reason}${c.keptBecause ? ` (${c.keptBecause})` : ""}`);
    for (const u of c.usage || []) log(`    used in ${u.collection}: ${u.count}${u.blocking ? "  ← invoice / sent" : ""}`);
    if (c.usage && !c.usage.length) log("    used in: nothing found");
  }
  for (const s of plan.skipped) log(`SKIPPED ${s.company}: ${s.why}`);
  const by = (k: Kind) => plan.changes.filter((c) => c.kind === k);
  log("");
  log(`Profiles: ${by("profile").filter((c) => c.to !== c.from).length} id change(s), ${by("profile").filter((c) => c.link).length} link(s). Members: ${by("member").length} blank id(s) filled. Plan id: ${plan.planId}`);
}

/** Writes the plan. Draws real numbers from the company counters. */
async function applyPlan(plan: RealignPlan, backupDir: string, log: (l: string) => void) {
  const db = mongoose.connection.db!;
  const P = db.collection("travellerprofiles");
  const M = db.collection("customermembers");
  const oid = (id: string) => new mongoose.Types.ObjectId(id);

  // Backup first: every touched document as it is now, and the counters.
  fs.mkdirSync(backupDir, { recursive: true });
  const profIds = [...new Set(plan.changes.filter((c) => c.kind === "profile").map((c) => c.recordId))].map(oid);
  const memIds = [...new Set(plan.changes.filter((c) => c.kind === "member").map((c) => c.recordId))].map(oid);
  const customers = [...new Set(plan.changes.map((c) => c.customerId))];
  fs.writeFileSync(path.join(backupDir, "travellerprofiles.json"), JSON.stringify(await P.find({ _id: { $in: profIds } }).toArray(), null, 1));
  fs.writeFileSync(path.join(backupDir, "customermembers.json"), JSON.stringify(await M.find({ _id: { $in: memIds } }).toArray(), null, 1));
  fs.writeFileSync(path.join(backupDir, "counters.json"), JSON.stringify(await db.collection("counters").find({ _id: { $in: customers.map(travellerIdCounterKey) } as any }).toArray(), null, 1));
  fs.writeFileSync(path.join(backupDir, "plan.json"), JSON.stringify(plan, null, 1));
  log(`Backup written: ${backupDir}`);

  // Real numbers for every NEW:<n>, per company.
  const drawn = new Map<string, string>(); // `${customerId}|NEW:n` → id
  for (const c of plan.changes) {
    if (!c.to.startsWith("NEW:")) continue;
    const key = `${c.customerId}|${c.to}`;
    if (drawn.has(key)) continue;
    const prefix = await travellerIdPrefix(c.customerId);
    for (;;) {
      const id = formatTravellerId(prefix, await nextTravellerNumber(c.customerId, prefix));
      const wsIds = (await db.collection("customerworkspaces").find({ customerId: c.customerId }).project({ _id: 1 }).toArray()).map((w) => w._id);
      const held = (await M.countDocuments({ customerId: c.customerId, travelerId: id })) + (await P.countDocuments({ workspaceId: { $in: wsIds }, travelerId: id }));
      if (!held) {
        drawn.set(key, id);
        break;
      }
    }
  }
  const finalOf = (c: RealignChange) => (c.to.startsWith("NEW:") ? drawn.get(`${c.customerId}|${c.to}`)! : c.to);

  const results: { c: RealignChange; to: string; ok: boolean }[] = [];
  const moving = plan.changes.filter((c) => c.kind === "profile" && c.to !== c.from);
  // Park every moving profile on a temporary value (guarded on its old id).
  const parked = new Set<string>();
  for (const c of moving) {
    const r = await P.updateOne({ _id: oid(c.recordId), travelerId: c.from }, { $set: { travelerId: `TMP-${c.recordId}` } });
    if (r.modifiedCount === 1) parked.add(c.recordId);
  }
  for (const c of plan.changes.filter((x) => x.kind === "profile")) {
    const to = finalOf(c);
    const set: any = {};
    if (c.link) set.linkedMemberId = oid(c.link);
    let ok: boolean;
    if (c.to !== c.from) {
      if (!parked.has(c.recordId)) {
        results.push({ c, to, ok: false });
        continue;
      }
      set.travelerId = to;
      ok = (await P.updateOne({ _id: oid(c.recordId), travelerId: `TMP-${c.recordId}` }, { $set: set })).modifiedCount === 1;
    } else if (!Object.keys(set).length) {
      ok = true; // id kept and already linked: listed, nothing to write
    } else {
      ok = (await P.updateOne({ _id: oid(c.recordId), travelerId: c.from }, { $set: set })).modifiedCount === 1;
    }
    results.push({ c, to, ok });
  }
  for (const c of plan.changes.filter((x) => x.kind === "member")) {
    const to = finalOf(c);
    const r = await M.updateOne(
      { _id: oid(c.recordId), $or: [{ travelerId: "" }, { travelerId: null }, { travelerId: { $exists: false } }] },
      { $set: { travelerId: to } },
    );
    results.push({ c, to, ok: r.modifiedCount === 1 });
  }

  log("");
  log("APPLIED — workspace | record | old | new | result");
  for (const { c, to, ok } of results) {
    log(`${c.company} | ${c.kind} …${short(c.recordId)} | ${c.from || "(blank)"} | ${to}${c.link ? " + link" : ""} | ${ok ? "done" : "SKIPPED (changed since the plan)"}`);
  }
  return results;
}

export interface RealignArgs {
  apply: boolean;
  confirm?: string;
  expectDb: string;
  backupDir?: string;
}

export async function runRealign(args: RealignArgs, log: (l: string) => void = console.log) {
  const dbName = mongoose.connection.db?.databaseName;
  if (!args.expectDb || dbName !== args.expectDb) {
    log(`REFUSED: connected database is "${dbName}", --expect-db is "${args.expectDb || ""}"`);
    return { plan: null, applied: false, error: "wrong database" };
  }
  const plan = await planRealign();
  printPlan(plan, log);
  if (!args.apply) {
    log("DRY RUN — nothing written. To apply exactly this plan: --apply --confirm=" + plan.planId);
    return { plan, applied: false };
  }
  if (args.confirm !== plan.planId) {
    log(`REFUSED: --confirm=${args.confirm || ""} is not this plan (${plan.planId}). Review the new dry run.`);
    return { plan, applied: false, error: "plan changed" };
  }
  if (!plan.changes.length) {
    log("Nothing to change.");
    return { plan, applied: false };
  }
  const backupDir = args.backupDir || `D:/plumtrips-data-backups/traveller-id-realign-${new Date().toISOString().slice(0, 10)}`;
  const results = await applyPlan(plan, backupDir, log);
  return { plan, applied: true, results };
}

async function main() {
  const argv = process.argv.slice(2);
  const arg = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
  const { env } = await import("../config/env.js");
  console.log("Target:", env.MONGO_URI?.split("@").pop()?.split("?")[0]);
  await mongoose.connect(env.MONGO_URI, { autoIndex: false, autoCreate: false });
  try {
    const r = await runRealign({ apply: argv.includes("--apply"), confirm: arg("confirm"), expectDb: arg("expect-db") || "", backupDir: arg("backup-dir") });
    if ((r as any).error) process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
}

const isDirectRun = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch(async (err) => {
    console.error("Realign failed:", err?.message || err);
    try {
      await mongoose.connection.close();
    } catch {
      /* ignore */
    }
    process.exit(1);
  });
}
