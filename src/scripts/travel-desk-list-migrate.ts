// apps/backend/src/scripts/travel-desk-list-migrate.ts
//
// Move one company's travel desk from its published workflow to a live list
// (docs/audits/request-workflow-audit.md §28.4, decisions §28.8 1–2). Dry run
// by default: it prints the target and what it would do, and writes nothing.
//
//   npx tsx src/scripts/travel-desk-list-migrate.ts \
//     --workspace=<CustomerWorkspace _id> --expect-db=<db> --actor="<your name>" [--apply]
//
// - --expect-db must name the connected database (refuses otherwise).
// - The people: the published workflow's travelDesk.adminEmails plus
//   email.travelAdminEmails (one list from now on drives both). Every one must
//   be an active login of the company, never a Plumtrips address; any problem
//   refuses the whole run.
// - Refuses a company with no published workflow, or one that already has a
//   live list. With --apply also refuses until the deployed backend has built
//   the collection's unique index (run it after the backend deploy).
// - Writes: the WorkspaceTravelDesk row; workflow.travelAdminEmails,
//   workflow.travelDesk.adminEmails and workflow.deskListRev on the company's
//   open requests (closed ones keep their lists); one ApprovalWorkflowAudit row
//   (DESK_LIST_CREATED, actor kind SCRIPT). No emails, no history rows.
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import ApprovalRequest from "../models/ApprovalRequest.js";
import WorkspaceTravelDesk from "../models/WorkspaceTravelDesk.js";
import { activeWorkflowFor } from "../services/approvalWorkflow/store.js";
import { workspaceLoginByEmail } from "../services/workspaceProjects.js";
import { isStaffEmail } from "../services/actorNames.js";
import { OPEN_REQUEST, createDeskList, liveDeskList, waitingAtDesk } from "../services/travelDeskList.js";

const norm = (v: any) => String(v ?? "").trim().toLowerCase();

export type MigrateOpts = { workspaceId: string; expectDb?: string; actor?: string; apply?: boolean; log?: (s: string) => void };
export type MigrateReport = { outcome: "dry-run" | "applied"; people: string[]; openRequests: number; waiting: number; synced?: number };

export async function runDeskListMigration(opts: MigrateOpts): Promise<MigrateReport> {
  const log = opts.log || ((s: string) => console.log(s));
  const db = mongoose.connection.name;
  if (!opts.expectDb) throw new Error(`REFUSING: --expect-db=<name> is required (connected db: "${db}").`);
  if (opts.expectDb !== db) throw new Error(`REFUSING: --expect-db="${opts.expectDb}" but connected db is "${db}".`);
  if (!mongoose.Types.ObjectId.isValid(String(opts.workspaceId || ""))) throw new Error("REFUSING: --workspace must be a CustomerWorkspace _id.");
  const actor = String(opts.actor || "").trim();
  if (!actor) throw new Error('REFUSING: --actor="<your name>" is required (it goes on the audit row).');

  const ws: any = await CustomerWorkspace.findOne({ _id: opts.workspaceId }).select("companyName name").lean();
  if (!ws) throw new Error(`REFUSING: no workspace ${opts.workspaceId} in "${db}".`);
  const wsId: mongoose.Types.ObjectId = ws._id;
  log(`Workspace: ${String(ws.companyName || ws.name || "")} (${String(wsId)})`);

  if (await liveDeskList(wsId)) throw new Error("REFUSING: this company already has a live travel desk list.");
  const wf: any = await activeWorkflowFor(wsId);
  if (!wf) throw new Error("REFUSING: this company has no published approval workflow.");
  const desk = (wf.travelDesk?.adminEmails || []).map(norm);
  const fyi = (wf.email?.travelAdminEmails || []).map(norm);
  const emails = Array.from(new Set([...desk, ...fyi].filter(Boolean)));
  log(`Workflow v${wf.versionNumber}: travel desk ${wf.travelDesk?.enabled ? "ON" : "off"}; desk people [${desk.join(", ")}]; FYI copies [${fyi.join(", ")}]`);
  if (!emails.length) throw new Error("REFUSING: the workflow names nobody for the travel desk or the FYI copies.");

  const problems: string[] = [];
  for (const e of emails) {
    if (isStaffEmail(e)) {
      problems.push(`${e}: a Plumtrips address`);
      continue;
    }
    const login = await workspaceLoginByEmail(wsId, e);
    if (!login) problems.push(`${e}: not an active login in this company`);
    else log(`  person: ${login.name} <${login.email}> (user ${login.userId})`);
  }
  if (problems.length) throw new Error(`REFUSING: ${problems.join("; ")}`);

  const openRequests = await ApprovalRequest.countDocuments({ workspaceId: wsId, "workflow.steps": { $exists: true }, ...OPEN_REQUEST }).exec();
  const waiting = await waitingAtDesk(wsId);
  log(`Open requests that would follow the list: ${openRequests}; waiting at the desk now: ${waiting}`);

  if (!opts.apply) {
    log("DRY RUN — nothing written. Re-run with --apply to write.");
    return { outcome: "dry-run", people: emails, openRequests, waiting };
  }
  const indexes = await WorkspaceTravelDesk.collection.indexes().catch(() => [] as any[]);
  if (!indexes.some((i: any) => i.unique && i.key && i.key.workspaceId === 1)) {
    throw new Error("REFUSING: the WorkspaceTravelDesk unique index is missing — deploy the backend first (it builds the index at boot).");
  }
  const out = await createDeskList({
    workspaceId: wsId,
    emails,
    actor: { id: "", name: actor, email: "", kind: "SCRIPT", roles: [] },
    reason: `Moved from workflow v${wf.versionNumber} (scripts/travel-desk-list-migrate.ts)`,
  });
  log(`Applied: live list of ${out.people.length}; ${out.synced.open} open request(s) synced.`);
  return { outcome: "applied", people: emails, openRequests, waiting, synced: out.synced.open };
}

function arg(name: string): string | undefined {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
}

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI is not set");
  const host = uri.replace(/^mongodb(\+srv)?:\/\/([^@/]*@)?/, "").split(/[/?]/)[0];
  console.log(`Target: ${host}`);
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    console.log(`Database: ${mongoose.connection.name}`);
    await runDeskListMigration({
      workspaceId: String(arg("workspace") || ""),
      expectDb: arg("expect-db"),
      actor: arg("actor"),
      apply: process.argv.includes("--apply"),
    });
  } finally {
    await mongoose.disconnect();
  }
}

const invokedDirectly = process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/travel-desk-list-migrate.ts");
if (invokedDirectly) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
}
