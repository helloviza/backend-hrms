// SBT Bonton bookings vs Bonton — every 5 minutes (services/bonton/bontonSync.ts):
// pending bookings confirmed or refunded, cancellation quotes and completions
// followed, cancellations made outside Plumbox recorded. Reads only.
// Off unless SBT_BONTON_ENABLED is "true"; SBT_BONTON_SYNC_ENABLED=false stops
// just this job.
import cron from "node-cron";
import logger from "../utils/logger.js";
import { runBontonSync } from "../services/bonton/bontonSync.js";

let running = false;

export async function runSbtBontonSync(): Promise<void> {
  if (running) return;
  if (process.env.SBT_BONTON_SYNC_ENABLED === "false") return;
  running = true;
  try {
    const r = await runBontonSync();
    if (Object.keys(r).length) logger.info("[SBTBontonSync] synced", r);
  } catch (err: any) {
    logger.error("[SBTBontonSync] run failed", { error: err?.message });
  } finally {
    running = false;
  }
}

export function startSbtBontonSyncCron(): void {
  cron.schedule("*/5 * * * *", () => { void runSbtBontonSync(); });
  logger.info("[SBTBontonSync] Cron scheduled — every 5 minutes (no-op while SBT_BONTON_ENABLED is off)");
}
