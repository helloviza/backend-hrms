// apps/backend/src/scripts/report-house-sbt-members.ts
//
// READ-ONLY. Step 2 of the HOUSE Travelbox change (services/houseSbt.ts).
//
// Who gets Travelbox under rule A ("a HOUSE member → SBT on, computed"), and
// does any customer account qualify? Every user who could plausibly be HOUSE
// is examined: a stored HOUSE workspaceId, a HOUSE permission row, or a
// Plumtrips staff email domain (the domain is only a reason to LOOK — rule A
// never uses it). Each one is decided by the code's own predicates:
//   buildAuthSafeUserCore (staff vs customer path, as at login)
//   → resolveWorkspaceForUser (the session workspace, as requireWorkspace)
//   → isHouseSbtMemberDoc (rule A) and holdsRealBookings (rule C).
//
// Sections:
//   1. HOUSE members — Travelbox ON (computed). Level, stored sbtEnabled,
//      real bookings (rule C) — everyone without it is in TEST mode.
//   2. Looked at, NOT members — with the reason.
//   3. CHECK: customer / vendor accounts among the members — must be 0
//      (an @plumtrips.com customer demo login included).
//   4. Deployment risk: who made REAL HOUSE self-bookings through /checkout
//      in the last N days (default 90). Under rule B they switch to TEST mode
//      until a Super Admin grants "SBT real bookings".
//
// Writes nothing: finds only, no saves; connects with autoIndex and autoCreate
// off, so importing the models builds no index and creates no collection.
//
//   pnpm -C apps/backend tsx src/scripts/report-house-sbt-members.ts --expect-db=<db> [--days=90] [--csv=<file>]
import "../config/env.js";
import { writeFileSync } from "node:fs";
import mongoose from "mongoose";
import User from "../models/User.js";
import { UserPermission } from "../models/UserPermission.js";
import SBTPayment from "../models/SBTPayment.js";
import { resolveWorkspaceForUser } from "../middleware/requireWorkspace.js";
import { isExternalAccount } from "../middleware/requireBillingStaff.js";
import { buildAuthSafeUserCore } from "../routes/auth.js";
import { HOUSE_WORKSPACE_ID, holdsRealBookings, isHouseSbtMemberDoc } from "../services/houseSbt.js";

const STAFF_DOMAINS = /@(plumtrips|helloviza)\.com$/i;
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v).trim());

export type MemberRow = {
  name: string;
  email: string;
  level: string;
  permStatus: string;
  userStatus: string;
  storedSbtEnabled: boolean;
  travelbox: boolean;
  realBookings: boolean;
  customerAccount: boolean;
  reason: string;
  userId: string;
};

export type HouseSbtReport = {
  db: string;
  examined: number;
  members: MemberRow[];
  notMembers: MemberRow[];
  customerMembers: MemberRow[];
  recentRealSelfBookers: { email: string; name: string; bookings: number; lastAt: string; realBookingsHeld: boolean }[];
};

const nameOf = (u: any) => str(u.name) || [u.firstName, u.lastName].filter(Boolean).join(" ") || "";

/** Why rule A says no — for the report only (the decision is isHouseSbtMemberDoc). */
function whyNot(u: any, staffPath: boolean, resolvedWs: string): string {
  if (!staffPath) return "customer / vendor login (customer path at sign-in)";
  if (u.customerId || u.businessId || u.vendorId) return "customer / vendor account (customerId / businessId / vendorId)";
  if (isExternalAccount(u)) return "customer / vendor marker in roles";
  if (u.isDemoUser === true) return "Demo Platform user";
  if (str(u.workspaceId) !== HOUSE_WORKSPACE_ID) return u.workspaceId ? `stored workspace is not HOUSE (${str(u.workspaceId)})` : "no stored workspaceId (email domain is not used)";
  if (resolvedWs !== HOUSE_WORKSPACE_ID) return `session resolves to ${resolvedWs || "(none)"}`;
  return "not a member";
}

export async function reportHouseSbtMembers(opts: {
  expectDb?: string;
  days?: number;
  log?: (line: string) => void;
  table?: (rows: unknown[]) => void;
}): Promise<HouseSbtReport> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const show = opts.table ?? ((rows: unknown[]) => console.table(rows));
  const db = mongoose.connection.name;
  if (!opts.expectDb) throw new Error(`REFUSING: --expect-db=<name> is required (connected db: "${db}").`);
  if (opts.expectDb !== db) throw new Error(`REFUSING: --expect-db="${opts.expectDb}" but connected db is "${db}".`);
  log(`target ${mongoose.connection.host}:${mongoose.connection.port} · db ${db} · READ ONLY`);

  const houseOid = new mongoose.Types.ObjectId(HOUSE_WORKSPACE_ID);
  const permRows: any[] = await UserPermission.find({ workspaceId: HOUSE_WORKSPACE_ID }).select("userId level status").lean();
  const permByUser = new Map(permRows.map((p) => [str(p.userId), p]));
  const permIds = permRows.map((p) => str(p.userId)).filter((id) => mongoose.isValidObjectId(id));

  const users: any[] = await User.find({
    $or: [
      { workspaceId: houseOid },
      { workspaceId: HOUSE_WORKSPACE_ID },
      { _id: { $in: permIds } },
      { email: STAFF_DOMAINS },
    ],
  })
    .select("_id email name firstName lastName roles role userType accountType customerId businessId vendorId workspaceId isDemoUser status sbtEnabled")
    .sort({ email: 1 })
    .lean();

  const report: HouseSbtReport = { db, examined: users.length, members: [], notMembers: [], customerMembers: [], recentRealSelfBookers: [] };

  for (const u of users) {
    const built: any = await buildAuthSafeUserCore(u);
    const ws: any = built.staff ? await resolveWorkspaceForUser(u, "_id") : null;
    const resolvedWs = str(ws?._id);
    const member = built.staff && isHouseSbtMemberDoc(u, resolvedWs);
    const perm = permByUser.get(str(u._id));
    const customerAccount = !built.staff || !!(u.customerId || u.businessId || u.vendorId) || isExternalAccount(u);
    const row: MemberRow = {
      name: nameOf(u),
      email: str(u.email),
      level: str(perm?.level?.code) || "-",
      permStatus: str(perm?.status) || "(no row)",
      userStatus: str(u.status) || "-",
      storedSbtEnabled: u.sbtEnabled === true,
      travelbox: member,
      realBookings: member ? await holdsRealBookings(u._id) : false,
      customerAccount,
      reason: member ? "" : whyNot(u, built.staff, resolvedWs),
      userId: str(u._id),
    };
    (member ? report.members : report.notMembers).push(row);
    if (member && customerAccount) report.customerMembers.push(row);
  }

  // 4. Real HOUSE self-bookings through /checkout (not a request booking, not a test).
  const days = opts.days ?? 90;
  const since = new Date(Date.now() - days * 86_400_000);
  const pays: any[] = await SBTPayment.find({
    workspaceId: HOUSE_WORKSPACE_ID,
    isTest: { $ne: true },
    createdAt: { $gte: since },
    status: { $in: ["TICKETED", "BOOKED"] },
  })
    .select("userId createdAt fulfilment.save.sbtRequestId fulfilment.save.common.sbtRequestId")
    .lean();
  const byUser = new Map<string, { n: number; last: Date }>();
  for (const p of pays) {
    const save = p.fulfilment?.save;
    if (save?.sbtRequestId || save?.common?.sbtRequestId) continue; // a request booking — always real
    const k = str(p.userId);
    const cur = byUser.get(k) ?? { n: 0, last: new Date(0) };
    cur.n += 1;
    if (p.createdAt > cur.last) cur.last = p.createdAt;
    byUser.set(k, cur);
  }
  const bookerDocs: any[] = await User.find({ _id: { $in: [...byUser.keys()].filter((id) => mongoose.isValidObjectId(id)) } })
    .select("_id email name firstName lastName")
    .lean();
  const bookerById = new Map(bookerDocs.map((d) => [str(d._id), d]));
  for (const [id, v] of byUser) {
    const d = bookerById.get(id);
    report.recentRealSelfBookers.push({
      email: str(d?.email) || id,
      name: d ? nameOf(d) : "",
      bookings: v.n,
      lastAt: v.last.toISOString().slice(0, 10),
      realBookingsHeld: await holdsRealBookings(id),
    });
  }
  report.recentRealSelfBookers.sort((a, b) => b.bookings - a.bookings);

  const view = (rows: MemberRow[], withReason = false) =>
    rows.map((r) => ({
      name: r.name, email: r.email, level: r.level, perm: r.permStatus, user: r.userStatus,
      storedSbt: r.storedSbtEnabled, ...(withReason ? { reason: r.reason } : { realBookings: r.realBookings, mode: r.realBookings ? "REAL" : "TEST" }),
    }));

  log(`\nexamined: ${report.examined} users (stored HOUSE workspace, HOUSE permission row, or a staff email domain)`);
  log(`\n1) HOUSE members — Travelbox ON (computed): ${report.members.length}` +
    ` · newly gaining it (stored sbtEnabled false): ${report.members.filter((r) => !r.storedSbtEnabled).length}` +
    ` · REAL bookings: ${report.members.filter((r) => r.realBookings).length} · TEST mode: ${report.members.filter((r) => !r.realBookings).length}`);
  if (report.members.length) show(view(report.members));
  log(`\n2) Examined, NOT HOUSE members (stored sbtEnabled unchanged): ${report.notMembers.length}`);
  if (report.notMembers.length) show(view(report.notMembers, true));
  const domainCustomers = report.notMembers.filter((r) => r.customerAccount && STAFF_DOMAINS.test(r.email));
  log(`\n3) CHECK — customer / vendor accounts that qualify: ${report.customerMembers.length} → ${report.customerMembers.length === 0 ? "PASS" : "FAIL"}`);
  log(`   customer / vendor accounts with an @plumtrips.com / @helloviza.com email examined and EXCLUDED: ${domainCustomers.length}` +
    (domainCustomers.length ? ` (${domainCustomers.map((r) => r.email).join(", ")})` : ""));
  if (report.customerMembers.length) show(view(report.customerMembers, true));
  log(`\n4) REAL HOUSE self-bookings via /checkout in the last ${days} days (they switch to TEST unless granted "SBT real bookings"): ${report.recentRealSelfBookers.length} people`);
  if (report.recentRealSelfBookers.length) show(report.recentRealSelfBookers);
  return report;
}

async function main() {
  const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=").slice(1).join("=");
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not set");
  const host = (() => { try { return new URL(uri.replace(/^mongodb(\+srv)?:/, "http:")).host; } catch { return "(unparsed)"; } })();
  console.log(`[report-house-sbt-members] MONGO host: ${host}`);
  // No index builds or collection creation on the target (read-only run).
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    const report = await reportHouseSbtMembers({ expectDb: arg("expect-db"), days: arg("days") ? Number(arg("days")) : undefined });
    const csv = arg("csv");
    if (csv) {
      const rows = [...report.members, ...report.notMembers];
      const head = "name,email,level,permStatus,userStatus,storedSbtEnabled,travelbox,realBookings,customerAccount,reason";
      const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      writeFileSync(csv, [head, ...rows.map((r) =>
        [r.name, r.email, r.level, r.permStatus, r.userStatus, r.storedSbtEnabled, r.travelbox, r.realBookings, r.customerAccount, r.reason].map(q).join(","))].join("\n"));
      console.log(`csv: ${csv}`);
    }
    if (report.customerMembers.length) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && /report-house-sbt-members\.(ts|js)$/.test(process.argv[1])) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}
