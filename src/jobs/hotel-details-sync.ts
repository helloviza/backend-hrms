// Hotel search Stage 2 — stored TBO hotel details (services/hotelDetailsSync.ts).
// Hourly at :15 from 23:15 to 05:15 IST (17:45–23:45 UTC), off-peak, 7 runs
// a night. Each run does a budgeted slice of the per-city queue and stops; the
// next run resumes. Never at boot. Switch SBT_HOTEL_DETAILS_SYNC_ENABLED
// (default OFF): with it off every tick returns at once, without a TBO call
// or a database write.
import cron from "node-cron";
import logger from "../utils/logger.js";
import { hotelDetailsSyncEnabled, runHotelDetailsSync } from "../services/hotelDetailsSync.js";

export function startHotelDetailsSyncCron(): void {
  cron.schedule("45 17-23 * * *", () => {
    if (!hotelDetailsSyncEnabled()) return;
    void runHotelDetailsSync({ triggeredBy: "cron" }).catch((err: any) =>
      logger.error("[HotelDetailsSync] cron run failed", { error: err?.message }));
  });
  logger.info(
    `[HotelDetailsSync] Cron scheduled — hourly 23:15–05:15 IST; switch ${hotelDetailsSyncEnabled() ? "ON" : "OFF"}`,
  );
}
