// apps/backend/src/scripts/request-email-log-backfill.ts
//
// Copy one workspace's approval emails that are still in EmailOutbox (a
// delivered row is kept 30 days) into the permanent RequestEmailLog
// (docs/audits/request-workflow-audit.md §28.5 G1). Dry run by default: it
// prints the target and what it would write, and writes nothing.
//
//   npx tsx src/scripts/request-email-log-backfill.ts \
//     --workspace=<CustomerWorkspace _id> --expect-db=<db> [--apply]
//
// - --expect-db must name the connected database (refuses otherwise).
// - Only approval emails about this workspace's requests (the events the live
//   log records); CSTEP, payment-link and alert emails are left alone.
// - Idempotent: an outbox row that already has a log row (written live or by
//   an earlier run) is skipped, never overwritten.
// - The outbox does not keep the From it went out with: the sender is
//   resolved as the send-time rule would resolve it now, and the row is
//   marked source BACKFILL.
// - Reads and writes nothing else: no request, history or outbox change.
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import ApprovalRequest from "../models/ApprovalRequest.js";
import EmailOutbox from "../models/EmailOutbox.js";
import RequestEmailLog from "../models/RequestEmailLog.js";
import { isLoggedEmail, logFieldsOf } from "../services/requestEmailLog.js";
import { customerSenderFor } from "../services/approvalWorkflow/sender.js";
import { fromHeaderFor } from "../utils/mailer.js";

export type BackfillOpts = { workspaceId: string; expectDb?: string; apply?: boolean; log?: (s: string) => void };
export type BackfillReport = { outcome: "dry-run" | "applied"; requests: number; outboxRows: number; logged: number; alreadyLogged: number; skippedOther: number; written: number };

export async function runEmailLogBackfill(opts: BackfillOpts): Promise<BackfillReport> {
  const log = opts.log || ((s: string) => console.log(s));
  const db = mongoose.connection.name;
  if (!opts.expectDb) throw new Error(`REFUSING: --expect-db=<name> is required (connected db: "${db}").`);
  if (opts.expectDb !== db) throw new Error(`REFUSING: --expect-db="${opts.expectDb}" but connected db is "${db}".`);
  if (!mongoose.Types.ObjectId.isValid(String(opts.workspaceId || ""))) throw new Error("REFUSING: --workspace must be a CustomerWorkspace _id.");

  const ws: any = await CustomerWorkspace.findOne({ _id: opts.workspaceId }).lean();
  if (!ws) throw new Error(`REFUSING: no workspace ${opts.workspaceId} in "${db}".`);
  const wsId = ws._id;
  log(`Workspace: ${String(ws.companyName || ws.name || "")} (${String(wsId)})`);

  const ids = (await ApprovalRequest.find({ workspaceId: wsId }).select("_id").lean().exec()).map((r: any) => r._id);
  const rows: any[] = ids.length ? await EmailOutbox.find({ requestId: { $in: ids } }).sort({ createdAt: 1 }).lean().exec() : [];
  const ours = rows.filter((r) => isLoggedEmail(r));
  const existing = new Set(
    (await RequestEmailLog.find({ workspaceId: wsId, outboxId: { $in: ours.map((r) => r._id) } }).select("outboxId").lean().exec()).map((r: any) => String(r.outboxId)),
  );
  const todo = ours.filter((r) => !existing.has(String(r._id)));
  log(`Requests: ${ids.length}; outbox rows: ${rows.length}; approval emails: ${ours.length}; already logged: ${existing.size}; to write: ${todo.length}; other emails left alone: ${rows.length - ours.length}`);

  const docs: any[] = [];
  for (const r of todo) {
    const s = await customerSenderFor(r).catch(() => null);
    const fromHeader = fromHeaderFor(r.kind, s?.from || r.from || undefined);
    const replyTo = s?.replyTo || r.replyTo || "";
    const f = logFieldsOf(r, {
      status: r.status === "SENT" ? "SENT" : r.status === "FAILED" ? "FAILED" : "PENDING",
      attempts: Number(r.attempts || 0),
      fromHeader,
      replyTo,
      sentAt: r.sentAt || null,
      failedAt: r.failedAt || null,
      lastError: r.lastError || "",
      source: "BACKFILL",
    });
    docs.push({ ...f.insert, ...f.set, outboxId: r._id, workspaceId: wsId });
    log(`  ${new Date(r.createdAt).toISOString()} ${f.set.status.padEnd(7)} ${f.insert.event} → ${f.insert.to.length} to, ${f.insert.cc.length} cc; from "${f.set.fromName}"; ${f.insert.attachmentNames.length} file(s)`);
  }

  if (!opts.apply) {
    log("DRY RUN — nothing written. Re-run with --apply to write.");
    return { outcome: "dry-run", requests: ids.length, outboxRows: rows.length, logged: ours.length, alreadyLogged: existing.size, skippedOther: rows.length - ours.length, written: 0 };
  }
  let written = 0;
  for (const d of docs) {
    // $setOnInsert only: a row written meanwhile (live) is never overwritten.
    const r = await RequestEmailLog.updateOne({ outboxId: d.outboxId, workspaceId: wsId }, { $setOnInsert: d }, { upsert: true }).exec();
    written += r.upsertedCount || 0;
  }
  log(`Applied: ${written} log row(s) written.`);
  return { outcome: "applied", requests: ids.length, outboxRows: rows.length, logged: ours.length, alreadyLogged: existing.size, skippedOther: rows.length - ours.length, written };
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
  // No index builds from a script: the deployed backend builds RequestEmailLog's indexes on boot.
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    console.log(`Database: ${mongoose.connection.name}`);
    await runEmailLogBackfill({ workspaceId: String(arg("workspace") || ""), expectDb: arg("expect-db"), apply: process.argv.includes("--apply") });
  } finally {
    await mongoose.disconnect();
  }
}

const invokedDirectly = process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/request-email-log-backfill.ts");
if (invokedDirectly) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err?.message || err);
      process.exit(1);
    });
}
