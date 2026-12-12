// apps/backend/src/scripts/backfill-sbt-flight-cancel-rules.ts
//
// SBT flight bookings saved before 2026-12-13 carry no fare rules, so their
// Cancel preview cannot show the airline's charge ("As per fare rules"). TBO's
// GetBookingDetails does not return the rules for them either (checked on
// R6Z6NS: MiniFareRules [], FareRuleDetail an empty HTML shell). The only copy
// is the booking's own FareQuote / FareRule replies in the prod application log
// (one "[TBO] {…}" line per call, utils/tboFileLogger.ts).
//
// WHAT IT DOES
//   For each ticketed, not-yet-departed, non-demo / non-test SBT flight booking
//   with no fare-rule bands: reads the [TBO] lines for its TraceId (aws logs
//   filter-log-events, read-only), picks the FareQuote that priced its flight
//   (services/sbtFlightCancelRulesFromLog.ts) and the FareRule of the same
//   result, and — with --apply — stores them as booking.cancelRules
//   { source: "TBO_LOG", fetchedAt, miniFareRules, fareRules }. The Cancel
//   preview then reads them like any stored rules.
//
// DRY RUN by default: every driver write is blocked for the whole run.
//
// REQUIRED                 --expect-db=<name>   must equal the connected database
// OPTIONAL                 --booking=<TBO BookingId>  only this booking
// REQUIRED WITH --apply    --expect-count=<n>   must equal the rows that would be written
//
//   MONGO_URI=… npx tsx src/scripts/backfill-sbt-flight-cancel-rules.ts --expect-db=<db> [--booking=<id>]
//   MONGO_URI=… npx tsx src/scripts/backfill-sbt-flight-cancel-rules.ts --expect-db=<db> [--booking=<id>] --expect-count=<n> --apply
//
// Needs the aws CLI signed in to the prod account (log group below). Reads
// MONGO_URI from the shell only. Prints masked booking ids, routes and the
// rules — no passenger names, emails, phones or PNRs. Never calls TBO.
import mongoose from "mongoose";
import { spawnSync } from "node:child_process";
import SBTBooking from "../models/SBTBooking.js";
import { bookingBands, hoursBeforeDeparture } from "../services/sbtFlightCancel.js";
import { rulesFromTboLogLines } from "../services/sbtFlightCancelRulesFromLog.js";
import { blockDriverWrites } from "./resync-travel-booking-mirrors.js";

const LOG_GROUP = process.env.SBT_TBO_LOG_GROUP
  || "/aws/apprunner/plumtrips-hrms-backend/b148bf0b19c244e7ac990f38e0d6311b/application";
const REGION = process.env.AWS_REGION || "ap-south-1";

const arg = (name: string) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const mask = (id: unknown) => `…${String(id).slice(-6)}`;

/** The [TBO] log lines for one TraceId, from 3 h before the booking was saved to 15 min after. */
function tboLogLines(traceId: string, savedAt: Date): string[] {
  const start = savedAt.getTime() - 3 * 3600_000;
  const end = savedAt.getTime() + 15 * 60_000;
  const lines: string[] = [];
  let token: string | undefined;
  for (let page = 0; page < 20; page++) {
    const args = ["logs", "filter-log-events", "--region", REGION, "--log-group-name", LOG_GROUP,
      "--start-time", String(start), "--end-time", String(end),
      "--filter-pattern", `"[TBO]" "${traceId}"`, "--output", "json",
      ...(token ? ["--next-token", token] : [])];
    const r = spawnSync("aws", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
    if (r.status !== 0) throw new Error(`aws logs failed: ${String(r.stderr).slice(0, 300)}`);
    const out = JSON.parse(r.stdout || "{}");
    for (const e of out.events ?? []) lines.push(String(e.message));
    token = out.nextToken;
    if (!token) break;
  }
  return lines;
}

async function main() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error("MONGO_URI not set");
  const apply = process.argv.includes("--apply");
  const expectDb = arg("expect-db");
  if (!expectDb) throw new Error("--expect-db=<name> is required");
  await mongoose.connect(uri);
  const db = mongoose.connection.db!.databaseName;
  console.log(`TARGET host=${mongoose.connection.host} db=${db} mode=${apply ? "APPLY" : "DRY RUN"} logGroup=${LOG_GROUP}`);
  if (db !== expectDb) throw new Error(`connected to ${db}, expected ${expectDb}`);
  if (!apply) blockDriverWrites();

  const only = arg("booking");
  const now = new Date();
  const docs = await SBTBooking.find({
    status: { $ne: "CANCELLED" }, ticketingStatus: "TICKETED",
    isDemo: { $ne: true }, isTest: { $ne: true }, testSimulated: { $ne: true },
    traceId: { $nin: [null, ""] },
    ...(only ? { bookingId: only } : { bookingId: { $nin: [null, "", "0"] } }),
  }).select("bookingId traceId createdAt departureTime origin destination airlineCode flightNumber raw cancelPolicies cancelRules").lean();

  const todo: Array<{ _id: unknown; cancelRules: Record<string, unknown>; label: string }> = [];
  let departed = 0, hasRules = 0, notFound = 0;
  for (const b of docs as any[]) {
    const h = hoursBeforeDeparture(b.departureTime, b.origin, now);
    if (h != null && h <= 0) { departed++; continue; }
    if (bookingBands(b, "Cancellation").length) { hasRules++; continue; }
    const label = `${mask(b._id)} ${b.origin?.code}-${b.destination?.code} ${b.airlineCode} ${b.flightNumber} dep ${String(b.departureTime).slice(0, 16)}`;
    const found = rulesFromTboLogLines(tboLogLines(String(b.traceId), new Date(b.createdAt)), b);
    if (!found) { notFound++; console.log(`  NOT FOUND  ${label}`); continue; }
    const cancelRules = { fetchedAt: now, source: "TBO_LOG", miniFareRules: found.miniFareRules, fareRules: found.fareRules };
    const check = bookingBands({ ...b, cancelRules }, "Cancellation");
    console.log(`  FOUND      ${label} — quoted ${found.quotedAt}; ${check.map((x) => `${x.journey} ${x.window}: ${x.text}`).join("; ")}`);
    todo.push({ _id: b._id, cancelRules, label });
  }
  console.log(`\nselected ${docs.length}: departed ${departed}, already have rules ${hasRules}, not in the log ${notFound}, to write ${todo.length}`);

  if (apply) {
    const expect = Number(arg("expect-count"));
    if (!Number.isFinite(expect) || expect !== todo.length) throw new Error(`--expect-count=${arg("expect-count")} but ${todo.length} to write — nothing written`);
    let written = 0;
    for (const t of todo) {
      // Only a booking that still has no kept rules from the log.
      const r = await SBTBooking.updateOne({ _id: t._id, "cancelRules.source": { $ne: "TBO_LOG" } }, { $set: { cancelRules: t.cancelRules } });
      written += r.modifiedCount;
    }
    console.log(`written ${written}`);
  }
  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error(e?.message ?? e);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
