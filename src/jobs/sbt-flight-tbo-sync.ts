// SBT flight bookings vs TBO — every 30 minutes the run picks the bookings due a
// look (services/sbtFlightTboSync.ts runTboStatusSync): every 4 h for flights in
// the next 30 days, daily for later ones, and once just after departure. It
// reads TBO GetBookingDetails only (never a change / cancel call) and records a
// cancellation made outside Plumbox (TBO portal / airline) without refunding it.
// TBO has no push / webhook for status changes, so this is how we hear of them.
// A run makes at most SBT_TBO_SYNC_BATCH calls, one at a time, and stops after
// three TBO errors in a row; a failing booking backs off (30 min → 24 h).
import cron from "node-cron";
import logger from "../utils/logger.js";
import { runTboStatusSync } from "../services/sbtFlightTboSync.js";

let running = false;

export async function runSbtFlightTboSync(): Promise<void> {
  if (running) return;
  if (process.env.SBT_TBO_SYNC_ENABLED === "false") return; // kill switch, no deploy needed
  running = true;
  try {
    const r = await runTboStatusSync();
    if (Object.keys(r).length) logger.info("[SBTFlightTboSync] synced", r);
  } catch (err: any) {
    logger.error("[SBTFlightTboSync] run failed", { error: err?.message });
  } finally {
    running = false;
  }
}

export function startSbtFlightTboSyncCron(): void {
  cron.schedule("7,37 * * * *", () => { void runSbtFlightTboSync(); });
  logger.info("[SBTFlightTboSync] Cron scheduled — every 30 minutes (per-booking 4 h / 24 h / after departure)");
}
