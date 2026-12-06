// apps/backend/src/scripts/repair-unlinked-self-profiles.ts
//
// One-off repair for profiles that belong to a login but were never linked to
// it (docs/audits/request-workflow-audit.md §27, 5b). Until the self-profile
// fix, a Workspace Leader or approver who set up their own profile got an
// unlinked one (no claimedBy, no email, a fresh traveller id), so My Profile
// and the request form could not find it.
//
// Two kinds, non-CSTEP and non-demo workspaces only:
//   S  self-made — an active, unlinked profile created BY a login of this
//      company that claims no profile in the workspace, whose email is empty
//      or that login's. Linked to the login (claimedBy), email filled from the
//      login, linked to the person's member record, and it takes the member's
//      traveller id (one id per person) — unless that id is held by another
//      profile, or the profile's current id is used ANYWHERE else in the
//      database; then the id is kept and the profile is only linked.
//   E  exact email — an active, unlinked profile whose email is exactly one
//      login's of this company, that login claiming no profile in the
//      workspace. Linked only; its id never changes.
//   Either way: one profile per login (two candidates for one login, or two
//   logins for one profile → nothing, listed under SKIPPED). A member record
//   with a blank id takes the profile's id when nobody else holds it.
//   Never changed: a linked profile, a CSTEP or demo workspace, any login.
//
// Before an id changes, every place it appears is listed: every collection
// except the static reference data (hotels, cities, airports), exact id match
// in the stored document, the profile itself excluded.
//
// Dry run by default: prints the plan and a plan id. --apply needs
// --confirm=<plan id> (a database that changed in between gives a different
// id and is refused) and writes a backup of every touched document first.
// Writes are guarded on the values the plan saw. Running it again after an
// apply finds nothing to do.
//
// Usage:
//   pnpm -C apps/backend tsx src/scripts/repair-unlinked-self-profiles.ts --expect-db=<db>
//   pnpm -C apps/backend tsx src/scripts/repair-unlinked-self-profiles.ts --expect-db=<db> --apply --confirm=<planId> [--backup-dir=<dir>]
import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";

export interface UsageHit {
  collection: string;
  count: number;
}
export interface RepairChange {
  kind: "S" | "E";
  company: string;
  workspaceId: string;
  profileId: string;
  loginId: string;
  /** the login's role in the company (member record), for the reader */
  role: string;
  fromId: string;
  toId: string;
  fillEmail?: string;
  linkMember?: string;
  /** member record whose blank id takes the profile's final id */
  fillMemberId?: string;
  reason: string;
  usage?: UsageHit[];
  keptBecause?: string;
}
export interface RepairPlan {
  changes: RepairChange[];
  skipped: { company: string; why: string }[];
  planId: string;
}

const str = (v: unknown) => String(v ?? "").trim();
const em = (v: unknown) => str(v).toLowerCase();
const short = (id: any) => String(id).slice(-6);
const INACTIVE_LOGIN = /^(disabled|inactive|suspended|deleted|blocked)$/i;
const unclaimed = (p: any) => !p.claimedBy;
const REFERENCE_DATA = /^(tbohotelmasters|tbocities|airports|system\.)/;

/** Every place `id` appears, outside the profile itself. Reads only. */
export async function scanEverywhere(id: string, profileId: any): Promise<UsageHit[]> {
  const db = mongoose.connection.db!;
  const names = (await db.listCollections({}, { nameOnly: true }).toArray())
    .map((c: any) => c.name as string)
    .filter((n) => !REFERENCE_DATA.test(n))
    .sort();
  const re = new RegExp(`(^|[^A-Za-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^0-9]|$)`);
  const hits: UsageHit[] = [];
  for (const name of names) {
    const filter = name === "travellerprofiles" ? { _id: { $ne: profileId } } : {};
    let count = 0;
    for await (const doc of db.collection(name).find(filter)) {
      if (re.test(JSON.stringify(doc))) count++;
    }
    if (count) hits.push({ collection: name, count });
  }
  return hits;
}

/** Builds the plan. Reads only. */
export async function planRepair(): Promise<RepairPlan> {
  const db = mongoose.connection.db!;
  const workspaces: any[] = await db
    .collection("customerworkspaces")
    .find({})
    .project({ customerId: 1, companyName: 1, name: 1, isDemo: 1, config: 1 })
    .sort({ _id: 1 })
    .toArray();
  const changes: RepairChange[] = [];
  const skipped: RepairPlan["skipped"] = [];

  for (const ws of workspaces) {
    const customerId = str(ws.customerId);
    const profiles: any[] = await db.collection("travellerprofiles").find({ workspaceId: ws._id, isActive: { $ne: false } }).toArray();
    const candidates = profiles.filter(unclaimed);
    if (!candidates.length) continue;
    const company = str(ws.companyName || ws.name) || `workspace …${short(ws._id)}`;
    if (ws?.config?.features?.cstepEnabled === true) {
      skipped.push({ company, why: `CSTEP — ${candidates.length} unlinked profile(s) left as they are` });
      continue;
    }
    if (ws.isDemo === true) {
      skipped.push({ company, why: `demo workspace — ${candidates.length} unlinked profile(s) left as they are` });
      continue;
    }

    const scope: any[] = [{ workspaceId: ws._id }];
    if (customerId) scope.push({ customerId }, { businessId: customerId });
    const logins: any[] = (await db.collection("users").find({ $or: scope }).project({ email: 1, officialEmail: 1, personalEmail: 1, status: 1 }).toArray())
      .filter((u) => !INACTIVE_LOGIN.test(str(u.status)));
    if (!logins.length) continue;
    const members: any[] = customerId ? await db.collection("customermembers").find({ customerId }).toArray() : [];
    const memberByEmail = new Map(members.map((m) => [em(m.email), m]));
    const claimedBy = new Set(profiles.filter((p) => p.claimedBy).map((p) => String(p.claimedBy)));
    const emailsOf = (u: any) => [...new Set([u.email, u.officialEmail, u.personalEmail].map(em).filter(Boolean))];
    const memberOf = (u: any) => emailsOf(u).map((e) => memberByEmail.get(e)).find(Boolean);
    const free = logins.filter((u) => !claimedBy.has(String(u._id)));

    // Which login each unlinked profile belongs to.
    const pairs: { p: any; u: any; kind: "S" | "E" }[] = [];
    for (const p of candidates) {
      const pe = em(p.email);
      const creator = p.createdBy ? free.find((u) => String(u._id) === String(p.createdBy)) : undefined;
      const creatorMember = creator ? memberOf(creator) : undefined;
      if (creator && creatorMember && creatorMember.isActive !== false && (!pe || emailsOf(creator).includes(pe))) {
        pairs.push({ p, u: creator, kind: "S" });
        continue;
      }
      if (!pe) continue;
      const byEmail = free.filter((u) => emailsOf(u).includes(pe));
      if (byEmail.length === 1) pairs.push({ p, u: byEmail[0], kind: "E" });
      else if (byEmail.length > 1) skipped.push({ company, why: `profile …${short(p._id)} (${str(p.travelerId) || "no id"}): ${byEmail.length} logins have its email — not linked` });
    }
    const perLogin = new Map<string, typeof pairs>();
    for (const x of pairs) perLogin.set(String(x.u._id), [...(perLogin.get(String(x.u._id)) || []), x]);

    for (const [loginId, list] of perLogin) {
      if (list.length > 1) {
        skipped.push({ company, why: `login …${short(loginId)}: ${list.length} unlinked profiles (${list.map((x) => str(x.p.travelerId) || "no id").join(", ")}) — none linked, sort out by hand` });
        continue;
      }
      const { p, u, kind } = list[0];
      const member = memberOf(u);
      const fromId = str(p.travelerId);
      const base: RepairChange = {
        kind, company, workspaceId: String(ws._id), profileId: String(p._id), loginId, role: str(member?.role) || "no member record",
        fromId, toId: fromId, reason: "",
      };
      if (!str(p.email)) base.fillEmail = em(u.email) || emailsOf(u)[0];
      if (member && str(p.linkedMemberId) !== String(member._id)) base.linkMember = String(member._id);

      if (kind === "E") {
        base.reason = "exact email — link only, id kept";
      } else {
        const memberId = str(member?.travelerId);
        if (!memberId || memberId === fromId) {
          base.reason = "made for themselves — link";
        } else {
          const holder = profiles.find((q) => q !== p && str(q.travelerId) === memberId);
          if (holder) {
            base.reason = `made for themselves — link only: ${memberId} is held by profile …${short(holder._id)}`;
          } else if (!fromId) {
            base.toId = memberId;
            base.reason = "made for themselves — link, take the member's id";
          } else {
            base.usage = await scanEverywhere(fromId, p._id);
            if (base.usage.length) {
              base.keptBecause = `${fromId} is used elsewhere`;
              base.reason = `made for themselves — link only, id kept (member id ${memberId})`;
            } else {
              base.toId = memberId;
              base.reason = "made for themselves — link, take the member's id";
            }
          }
        }
      }
      if (member && !str(member.travelerId) && base.toId) {
        const held = members.some((m) => m !== member && str(m.travelerId) === base.toId);
        if (!held) base.fillMemberId = String(member._id);
      }
      changes.push(base);
    }
  }

  const planId = crypto
    .createHash("sha256")
    .update(JSON.stringify({ changes: changes.map(({ usage, ...c }) => c), skipped }))
    .digest("hex")
    .slice(0, 16);
  return { changes, skipped, planId };
}

export function printPlan(plan: RepairPlan, log: (l: string) => void) {
  log("");
  log("kind | workspace | profile | login (role) | id old → new | also | why");
  for (const c of plan.changes) {
    const also = [c.fillEmail ? "email from login" : "", c.linkMember ? "link member" : "", c.fillMemberId ? "member blank id filled" : ""].filter(Boolean).join(", ") || "—";
    log(`${c.kind} | ${c.company} | …${short(c.profileId)} | …${short(c.loginId)} (${c.role}) | ${c.fromId || "(blank)"} → ${c.toId || "(blank)"} | ${also} | ${c.reason}`);
    for (const h of c.usage || []) log(`    ${c.fromId} used in ${h.collection}: ${h.count}`);
    if (c.usage && !c.usage.length) log(`    ${c.fromId} used in: nothing found`);
  }
  for (const s of plan.skipped) log(`SKIPPED ${s.company}: ${s.why}`);
  log("");
  log(
    `Profiles linked: ${plan.changes.length} (self-made ${plan.changes.filter((c) => c.kind === "S").length}, exact email ${plan.changes.filter((c) => c.kind === "E").length}); ` +
      `id changes: ${plan.changes.filter((c) => c.toId !== c.fromId).length}. Plan id: ${plan.planId}`,
  );
}

async function applyPlan(plan: RepairPlan, backupDir: string, log: (l: string) => void) {
  const db = mongoose.connection.db!;
  const P = db.collection("travellerprofiles");
  const M = db.collection("customermembers");
  const oid = (id: string) => new mongoose.Types.ObjectId(id);

  fs.mkdirSync(backupDir, { recursive: true });
  const memIds = plan.changes.flatMap((c) => [c.linkMember, c.fillMemberId]).filter(Boolean) as string[];
  fs.writeFileSync(path.join(backupDir, "travellerprofiles.json"), JSON.stringify(await P.find({ _id: { $in: plan.changes.map((c) => oid(c.profileId)) } }).toArray(), null, 1));
  fs.writeFileSync(path.join(backupDir, "customermembers.json"), JSON.stringify(await M.find({ _id: { $in: [...new Set(memIds)].map(oid) } }).toArray(), null, 1));
  fs.writeFileSync(path.join(backupDir, "plan.json"), JSON.stringify(plan, null, 1));
  log(`Backup written: ${backupDir}`);

  const results: { c: RepairChange; ok: boolean; note?: string }[] = [];
  for (const c of plan.changes) {
    // Still unlinked, still on the id the plan saw, and the login still claims nothing here.
    if (await P.findOne({ workspaceId: oid(c.workspaceId), claimedBy: oid(c.loginId), isActive: { $ne: false } })) {
      results.push({ c, ok: false, note: "the login claims a profile now" });
      continue;
    }
    if (c.toId !== c.fromId && (await P.findOne({ workspaceId: oid(c.workspaceId), travelerId: c.toId, _id: { $ne: oid(c.profileId) } }))) {
      results.push({ c, ok: false, note: `${c.toId} is held now` });
      continue;
    }
    const set: any = { claimedBy: oid(c.loginId), claimedAt: new Date() };
    if (c.fillEmail) set.email = c.fillEmail;
    if (c.linkMember) set.linkedMemberId = oid(c.linkMember);
    if (c.toId !== c.fromId) set.travelerId = c.toId;
    const guard: any = {
      _id: oid(c.profileId),
      $and: [
        { $or: [{ claimedBy: null }, { claimedBy: { $exists: false } }] },
        c.fromId ? { travelerId: c.fromId } : { $or: [{ travelerId: "" }, { travelerId: null }, { travelerId: { $exists: false } }] },
        ...(c.fillEmail ? [{ $or: [{ email: "" }, { email: null }, { email: { $exists: false } }] }] : []),
      ],
    };
    const ok = (await P.updateOne(guard, { $set: set })).modifiedCount === 1;
    let note: string | undefined;
    if (ok && c.fillMemberId) {
      const r = await M.updateOne(
        { _id: oid(c.fillMemberId), $or: [{ travelerId: "" }, { travelerId: null }, { travelerId: { $exists: false } }] },
        { $set: { travelerId: c.toId } },
      ).catch((e: any) => (e?.code === 11000 ? { modifiedCount: 0 } : Promise.reject(e)));
      if (!r.modifiedCount) note = "member id left blank (taken meanwhile)";
    }
    results.push({ c, ok, ...(ok ? (note ? { note } : {}) : { note: "changed since the plan" }) });
  }

  log("");
  log("APPLIED — kind | workspace | profile | id | result");
  for (const { c, ok, note } of results) {
    log(`${c.kind} | ${c.company} | …${short(c.profileId)} | ${c.fromId || "(blank)"} → ${c.toId || "(blank)"} | ${ok ? "done" : "SKIPPED"}${note ? ` (${note})` : ""}`);
  }
  return results;
}

export interface RepairArgs {
  apply: boolean;
  confirm?: string;
  expectDb: string;
  backupDir?: string;
}

export async function runRepair(args: RepairArgs, log: (l: string) => void = console.log) {
  const dbName = mongoose.connection.db?.databaseName;
  if (!args.expectDb || dbName !== args.expectDb) {
    log(`REFUSED: connected database is "${dbName}", --expect-db is "${args.expectDb || ""}"`);
    return { plan: null, applied: false, error: "wrong database" };
  }
  const plan = await planRepair();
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
  const backupDir = args.backupDir || `D:/plumtrips-data-backups/self-profile-repair-${new Date().toISOString().slice(0, 10)}`;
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
    const r = await runRepair({ apply: argv.includes("--apply"), confirm: arg("confirm"), expectDb: arg("expect-db") || "", backupDir: arg("backup-dir") });
    if ((r as any).error) process.exitCode = 1;
  } finally {
    await mongoose.connection.close();
  }
}

const isDirectRun = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch(async (err) => {
    console.error("Repair failed:", err?.message || err);
    try {
      await mongoose.connection.close();
    } catch {
      /* ignore */
    }
    process.exit(1);
  });
}
