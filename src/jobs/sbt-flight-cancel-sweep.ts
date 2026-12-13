// SBT flight cancellations waiting on TBO — every 15 minutes
// (services/sbtFlightCancel.ts sweepPendingFlightCancellations): asks TBO
// GetChangeRequestStatus (read-only) for each PENDING cancellation and settles
// the refund from TBO's figures once every ticket is completed. A rejected or
// week-old request is flagged NEEDS_OPS / REJECTED and logged for ops.
// Also follows cancellations made outside Plumbox whose TBO change request is
// known (services/sbtFlightTboSync.ts followExternalRefunds) and refunds them
// once TBO completes it.
import cron from "node-cron";
import logger from "../utils/logger.js";
import { sweepPendingFlightCancellations } from "../services/sbtFlightCancel.js";
import { followExternalRefunds } from "../services/sbtFlightTboSync.js";

let running = false;

export async function runSbtFlightCancelSweep(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const r = await sweepPendingFlightCancellations();
    if (Object.keys(r).length) logger.info("[SBTFlightCancelSweep] swept", r);
    const ext = await followExternalRefunds();
    if (Object.keys(ext).length) logger.info("[SBTFlightCancelSweep] outside cancellations", ext);
  } catch (err: any) {
    logger.error("[SBTFlightCancelSweep] run failed", { error: err?.message });
  } finally {
    running = false;
  }
}

export function startSbtFlightCancelSweepCron(): void {
  cron.schedule("*/15 * * * *", () => { void runSbtFlightCancelSweep(); });
  logger.info("[SBTFlightCancelSweep] Cron scheduled — every 15 minutes");
}
