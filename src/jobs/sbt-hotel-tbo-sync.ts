// SBT hotel bookings vs TBO — the hotel twin of jobs/sbt-flight-tbo-sync.ts.
// Every 30 minutes:
//   1. the status sync (services/sbtHotelTboSync.ts runHotelTboStatusSync):
//      confirmed bookings due a look — every 4 h for stays in the next 30 days,
//      daily for later ones, once just after check-in. GetBookingDetail only
//      (never a change / cancel call); records a cancellation made outside
//      Plumbox (TBO portal / hotel) without refunding it. At most
//      SBT_HOTEL_TBO_SYNC_BATCH calls a run, one at a time, stopping after three
//      TBO errors in a row; a failing booking backs off (30 min → 24 h).
//      Kill switch: SBT_HOTEL_TBO_SYNC_ENABLED=false (no deploy needed).
//   2. following our own cancels and refund records with TBO
//      (followHotelCancellations, GetChangeRequestStatus — read-only).
// TBO has no push / webhook for hotel status changes.
import cron from "node-cron";
import logger from "../utils/logger.js";
import { followHotelCancellations, runHotelTboStatusSync } from "../services/sbtHotelTboSync.js";

let running = false;

export async function runSbtHotelTboSync(): Promise<void> {
  if (running) return;
  running = true;
  try {
    const followed = await followHotelCancellations();
    if (Object.keys(followed).length) logger.info("[SBTHotelTboSync] cancellations followed", followed);
    if (process.env.SBT_HOTEL_TBO_SYNC_ENABLED === "false") return; // kill switch for the status sync
    const r = await runHotelTboStatusSync();
    if (Object.keys(r).length) logger.info("[SBTHotelTboSync] synced", r);
  } catch (err: any) {
    logger.error("[SBTHotelTboSync] run failed", { error: err?.message });
  } finally {
    running = false;
  }
}

export function startSbtHotelTboSyncCron(): void {
  cron.schedule("22,52 * * * *", () => { void runSbtHotelTboSync(); });
  logger.info("[SBTHotelTboSync] Cron scheduled — every 30 minutes (per-booking 4 h / 24 h / after check-in)");
}
