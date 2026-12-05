// apps/backend/src/migrations/2026-12-05-member-traveller-id-index.ts
//
// CustomerMember.travelerId → unique per company, non-blank ids only:
// { customerId: 1, travelerId: 1 }, partial { travelerId: { $gt: "" } }
// (docs/audits/request-workflow-audit.md §22.9). Replaces the plain
// travelerId_1 index prod has today (the schema's old global unique index
// never built there).
//
// ORDER on prod: the code (one counter per company) → the realign
// (scripts/realign-traveller-ids.ts: dry run, review, apply) → THIS.
//
// Dry run lists any company with two members on one id and the index change it
// would make. Both modes REFUSE while duplicates exist — run the realign first.
// --expect-db=<name> is required in every mode (the runner records a
// MigrationRun row even on a dry run). Idempotent: a finished index is reported
// and left alone.
//
// Usage:
//   pnpm -C apps/backend tsx src/migrations/2026-12-05-member-traveller-id-index.ts --expect-db=<db>           # dry-run
//   pnpm -C apps/backend tsx src/migrations/2026-12-05-member-traveller-id-index.ts --expect-db=<db> --apply   # write
import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { env } from "../config/env.js";
import { runMigration } from "./lib/migrationRunner.js";
import { migrateMemberTravellerIdIndex } from "../services/memberTravellerIdIndex.js";

export const MIGRATION_NAME = "2026-12-05-member-traveller-id-index";

async function main() {
  const dryRun = !process.argv.includes("--apply");
  const force = process.argv.includes("--force");
  const expectDb = process.argv.find((a) => a.startsWith("--expect-db="))?.split("=")[1] || "";
  console.log("=== CustomerMember travelerId → unique per company (partial) ===");
  console.log(`Mode: ${dryRun ? "DRY RUN" : "APPLY"}`);
  console.log("");

  await mongoose.connect(env.MONGO_URI, { autoIndex: false, autoCreate: false });
  console.log("Connected to:", env.MONGO_URI?.split("@").pop()?.split("?")[0]);
  console.log("");
  const db = mongoose.connection.db?.databaseName;
  if (!expectDb || db !== expectDb) {
    throw new Error(`connected database is "${db}", --expect-db is "${expectDb}" — refusing to run`);
  }

  try {
    await runMigration({
      migrationName: MIGRATION_NAME,
      mode: dryRun ? "DRY_RUN" : "APPLY",
      force,
      run: async () => {
        const r = await migrateMemberTravellerIdIndex(dryRun);
        console.log("travelerId indexes before:", JSON.stringify(r.before));
        if (r.duplicates.length) {
          console.log(`REFUSED: ${r.duplicates.length} id(s) held by more than one member of the same company:`);
          for (const d of r.duplicates) console.log(`  ${d.company} (${d.customerId}): ${d.travelerId} × ${d.count}`);
          console.log("Run scripts/realign-traveller-ids.ts first.");
          // The runner records a thrown run as FAILED.
          throw new Error(`refused: ${r.duplicates.length} duplicate traveller id(s) — nothing changed`);
        }
        console.log("travelerId indexes after: ", JSON.stringify(r.after));
        const summary = `state=${r.state}`;
        console.log(summary);
        if (dryRun && r.state === "would-migrate") {
          console.log("");
          console.log("No duplicates. Re-run with --apply to build the index and drop travelerId_1.");
        }
        return { outcome: "SUCCESS", summary };
      },
    });
  } finally {
    await mongoose.connection.close();
  }
}

// Auto-run only as the process entry point — see
// 2026-08-01-backfill-visa-request-customer-id.ts for why.
const isDirectRun = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch(async (err) => {
    console.error("Migration failed:", err);
    try {
      await mongoose.connection.close();
    } catch {
      /* ignore */
    }
    process.exit(1);
  });
}
