// apps/backend/src/scripts/migrate-flight-suppliers.ts
//
// The old Bonton allow-list (SBTConfig "global".bontonWorkspaceIds) becomes a
// setting per workspace (CustomerWorkspace.flightSuppliers,
// services/flightSuppliers/settings.ts):
//   TBO     on for every workspace
//   BONTON  on only for the workspaces on today's list; never a demo workspace
// Platform defaults for new workspaces, if none are saved: TBO on, Bonton off.
// One FlightSupplierAudit row (source MIGRATION) per switch written.
//
// A workspace that already has a value keeps it, so a second run changes nothing.
// --bonton-off-all: the old list is ignored and Bonton is off for every
// workspace, HOUSE too (decided 2026-12-18); it is then switched on per
// workspace in Workspace Manager. --expect-bonton must then be empty.
//
// The old list itself is left alone by --apply (the previous release still
// reads it, for a rollback); --retire removes it afterwards, and refuses while
// any workspace has no setting.
//
// DRY RUN by default: every driver write is blocked for the whole run.
// REQUIRED               --expect-db=<name>   must equal the connected database
// REQUIRED WITH --apply  --expect-count=<n>   must equal the workspaces to write
//                        --expect-bonton=<id,…>  must equal the workspaces getting Bonton
//
//   MONGO_URI=… npx tsx src/scripts/migrate-flight-suppliers.ts --expect-db=<db>
//   MONGO_URI=… npx tsx src/scripts/migrate-flight-suppliers.ts --expect-db=<db> --expect-count=<n> --expect-bonton=<id> --apply
//   MONGO_URI=… npx tsx src/scripts/migrate-flight-suppliers.ts --expect-db=<db> --bonton-off-all [--expect-count=<n> --apply]
//   MONGO_URI=… npx tsx src/scripts/migrate-flight-suppliers.ts --expect-db=<db> --retire
//
// Reads MONGO_URI from the shell only (no dotenv).
import mongoose from "mongoose";
import { blockDriverWrites } from "./resync-travel-booking-mirrors.js";

type AnyObj = Record<string, any>;
const HOUSE = "69679a7628330a58d29f2254";
const CONFIG_KEY = "flightSuppliers";
const col = (n: string) => mongoose.connection.db!.collection(n);

export interface Plan {
  total: number;
  alreadySet: number;
  demo: number;
  flightBookingOn: number;
  write: Array<{ _id: mongoose.Types.ObjectId; name: string; set: { TBO: boolean; BONTON: boolean } }>;
  bonton: Array<{ id: string; name: string }>;
  /** On the list but not given Bonton: no such workspace, a demo one, or Bonton off for all. */
  skipped: Array<{ id: string; why: string }>;
  defaultsSaved: boolean;
  bontonOffAll: boolean;
}

export async function planFlightSuppliers(opts: { bontonOffAll?: boolean } = {}): Promise<Plan> {
  const offAll = opts.bontonOffAll === true;
  const cfg = (await col("sbtconfigs").findOne({ key: "global" }, { projection: { bontonWorkspaceIds: 1 } })) as AnyObj | null;
  const list = [...new Set(((cfg?.bontonWorkspaceIds || []) as unknown[]).map(String))];
  const rows = (await col("customerworkspaces").find({}, {
    projection: { companyName: 1, name: 1, isDemo: 1, flightSuppliers: 1, "config.features.flightBookingEnabled": 1 },
  }).toArray()) as AnyObj[];
  const nameOf = (w: AnyObj) => (String(w._id) === HOUSE ? "HOUSE (Plumtrips)" : String(w.companyName || w.name || "(unnamed)"));
  const plan: Plan = {
    total: rows.length, alreadySet: 0, demo: 0, flightBookingOn: 0, write: [], bonton: [], skipped: [],
    defaultsSaved: !!(await col("sbtconfigs").findOne({ key: CONFIG_KEY }, { projection: { _id: 1 } })),
    bontonOffAll: offAll,
  };
  for (const w of rows) {
    const id = String(w._id);
    if (w.isDemo === true) plan.demo++;
    if (id === HOUSE || w.config?.features?.flightBookingEnabled === true) plan.flightBookingOn++;
    if (w.flightSuppliers) { plan.alreadySet++; continue; }
    const BONTON = !offAll && list.includes(id) && w.isDemo !== true;
    plan.write.push({ _id: w._id, name: nameOf(w), set: { TBO: true, BONTON } });
    if (BONTON) plan.bonton.push({ id, name: nameOf(w) });
  }
  for (const id of list) {
    const w = rows.find((r) => String(r._id) === id);
    if (!w) plan.skipped.push({ id, why: "no such workspace" });
    else if (w.isDemo === true) plan.skipped.push({ id, why: "demo workspace" });
    else if (offAll) plan.skipped.push({ id, why: `${nameOf(w)}: Bonton off for all` });
  }
  return plan;
}

export async function applyFlightSuppliers(plan: Plan, now = new Date()): Promise<{ workspaces: number; auditRows: number; defaults: boolean }> {
  let workspaces = 0;
  let auditRows = 0;
  for (const w of plan.write) {
    const r = await col("customerworkspaces").updateOne({ _id: w._id, flightSuppliers: { $exists: false } }, { $set: { flightSuppliers: w.set } });
    if (r.modifiedCount !== 1) continue;
    workspaces++;
    const a = await col("flightsupplieraudits").insertMany(Object.entries(w.set).map(([supplier, to]) => ({
      scope: "WORKSPACE", workspaceId: w._id, supplier, from: null, to, source: "MIGRATION", createdAt: now,
    })));
    auditRows += a.insertedCount;
  }
  const d = await col("sbtconfigs").updateOne(
    { key: CONFIG_KEY },
    { $setOnInsert: { value: { defaults: { TBO: true, BONTON: false } }, updatedBy: "migrate-flight-suppliers", createdAt: now, updatedAt: now } },
    { upsert: true },
  );
  return { workspaces, auditRows, defaults: d.upsertedCount === 1 };
}

/** The old allow-list goes, once every workspace has its own setting. */
export async function retireAllowList(): Promise<boolean> {
  const left = await col("customerworkspaces").countDocuments({ flightSuppliers: { $exists: false } });
  if (left) throw new Error(`${left} workspace(s) have no flight supplier setting yet — run --apply first`);
  const r = await col("sbtconfigs").updateOne({ key: "global" }, { $unset: { bontonWorkspaceIds: 1 } });
  return r.modifiedCount === 1;
}

function print(p: Plan) {
  const tbo = p.write.filter((w) => w.set.TBO).length;
  console.log([
    `workspaces                     ${p.total}`,
    `  already have a setting       ${p.alreadySet}  (left as they are)`,
    `  will be written              ${p.write.length}`,
    `    TBO on                     ${tbo}`,
    `    Bonton on                  ${p.bonton.length}`,
    `    Bonton off                 ${p.write.length - p.bonton.length}`,
    `  demo workspaces              ${p.demo}  (Bonton off)`,
    `  flight booking on            ${p.flightBookingOn}`,
    `Bonton off for all:            ${p.bontonOffAll ? "YES (--bonton-off-all: the old list is ignored)" : "no (the old list decides)"}`,
    `Bonton on for:                 ${p.bonton.map((b) => `${b.name} [${b.id}]`).join(", ") || "none"}`,
    `on the old list, not given it: ${p.skipped.map((s) => `${s.id} (${s.why})`).join(", ") || "none"}`,
    `defaults for new workspaces:   ${p.defaultsSaved ? "already saved — left as they are" : "will be saved: TBO on, Bonton off"}`,
    `audit rows to write:           ${p.write.length * 2}`,
  ].join("\n"));
}

async function main() {
  const arg = (n: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split("=").slice(1).join("=");
  const apply = process.argv.includes("--apply");
  const retire = process.argv.includes("--retire");
  if (apply && retire) throw new Error("--apply and --retire are separate steps");
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI not set");
  console.log(`target host ${uri.replace(/^mongodb(\+srv)?:\/\/([^@]*@)?/, "").split("/")[0]}`);
  console.log(apply ? "APPLY" : retire ? "RETIRE the old allow-list" : "DRY RUN — nothing is written");
  if (!apply && !retire) blockDriverWrites();
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 15_000 });
  try {
    const db = mongoose.connection.db!.databaseName;
    if (arg("expect-db") !== db) throw new Error(`connected to "${db}", --expect-db says "${arg("expect-db") ?? ""}"`);
    if (retire) { console.log(`old allow-list removed: ${await retireAllowList()}`); return; }
    const plan = await planFlightSuppliers({ bontonOffAll: process.argv.includes("--bonton-off-all") });
    print(plan);
    if (!apply) return;
    if (Number(arg("expect-count")) !== plan.write.length) throw new Error("--expect-count does not match: nothing written");
    const want = (arg("expect-bonton") || "").split(",").filter(Boolean).sort().join();
    if (want !== plan.bonton.map((b) => b.id).sort().join()) throw new Error("--expect-bonton does not match: nothing written");
    console.log("written:", await applyFlightSuppliers(plan));
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && /migrate-flight-suppliers\.(ts|js)$/.test(process.argv[1].replace(/\\/g, "/"))) {
  main().catch((e) => { console.error(String(e?.message || e).replace(/mongodb(\+srv)?:\/\/\S+/g, "<uri>")); process.exit(1); });
}
