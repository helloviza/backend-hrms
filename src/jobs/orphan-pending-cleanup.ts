// BUCKET-C-3: Hourly cron for stale PENDING hotel bookings (older than 1 h).
// Each is reconciled from TBO's own record — by BookingId, or by the Book's
// TraceId when no BookingId came back (services/sbtHotelUncertain.ts). It is
// closed FAILED only when TBO says it failed / does not exist; when TBO
// cannot say, it stays PENDING and Ops are alerted. Nothing is written off blind.
import cron from "node-cron";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import { getTBOToken } from "../services/tbo.auth.service.js";
import { withTBOSessionRetry } from "../services/tbo.session.helper.js";
import { getBookingDetail } from "../services/tbo.hotel.service.js";
import { parseTBODate } from "../lib/tbo-date.js";
import logger from "../utils/logger.js";
import { runDeferredStatusCheckSweep } from "./deferred-status-check.js";
import { settleUncertainHotelBooking } from "../services/sbtHotelUncertain.js";
import { TBO_URLS } from "../config/tboUrls.js";

// Prevents overlapping sweeps if a tick runs slower than the cron interval.
let _deferredSweepRunning = false;

async function verifyWithTBO(bookingId: number): Promise<string | null> {
  try {
    const rawData = await withTBOSessionRetry(
      async (tokenId) => {
        const res = await fetch(
          TBO_URLS.GET_BOOKING_DETAIL,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${tokenId}`,
            },
            body: JSON.stringify({
              EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
              TokenId: tokenId,
              BookingId: bookingId,
            }),
            signal: AbortSignal.timeout(15_000),
          },
        );
        return (await res.json()) as any;
      },
      (r: any) => {
        const inner = r?.GetBookingDetailResult || r?.BookResult || r;
        return inner?.ResponseStatus === 4 || inner?.Error?.ErrorCode === 6;
      },
    );
    const detail = rawData?.GetBookingDetailResult || rawData?.BookResult || rawData;
    const status = (detail?.HotelBookingStatus || detail?.BookingStatus || "").toLowerCase();
    return status || null;
  } catch {
    return null;
  }
}

export async function runOrphanPendingCleanup(): Promise<void> {
  const cutoff = new Date(Date.now() - 60 * 60 * 1000); // 1 hour ago

  const candidates = await SBTHotelBooking.find({
    status: "PENDING",
    createdAt: { $lt: cutoff },
    isDemo: { $ne: true },
    isTest: { $ne: true }, // no supplier booking to look up (services/houseSbt.ts)
  }).lean();

  if (candidates.length === 0) {
    logger.info("[OrphanCleanup] No stale PENDING bookings found");
    return;
  }

  logger.info(`[OrphanCleanup] Found ${candidates.length} stale PENDING bookings`);

  let reconciled = 0;
  let cleaned = 0;
  let skipped = 0;

  for (const booking of candidates) {
    const id = String(booking._id);
    const numericBookingId = booking.bookingId ? Number(booking.bookingId) : 0;

    if (numericBookingId > 0) {
      // Spec line 1987 reconciliation — bookings created by /book's else-if branch where
      // IsVoucherBooking=true was sent but TBO returned VoucherStatus=false with Status=1.
      // Use GetBookingDetail (full response) to retrieve final state and persist invoice/confirmation.
      if (booking.status === "PENDING" && booking.voucherStatus === "PENDING") {
        try {
          const detail = await getBookingDetail([{ mode: "bookingId", bookingId: numericBookingId }]);
          if (!detail) {
            logger.warn("[OrphanCleanup] PENDING reconciliation — GetBookingDetail returned empty", {
              id, bookingId: numericBookingId,
            });
            skipped++;
            continue;
          }
          // Detail confirms vouchered → mark as CONFIRMED + GENERATED.
          if (detail?.VoucherStatus === true || detail?.HotelBookingStatus === "Confirmed") {
            await SBTHotelBooking.findByIdAndUpdate(id, {
              $set: {
                status: "CONFIRMED",
                isHeld: false,
                isVouchered: true,
                voucherStatus: "GENERATED",
                bookingDetailRaw: detail,
                bookingDetailFetched: true,
                bookingDetailFetchedAt: new Date(),
                ...(detail?.InvoiceNo ? { invoiceNumber: detail.InvoiceNo } : {}),
                ...(detail?.ConfirmationNo ? { confirmationNo: detail.ConfirmationNo } : {}),
                ...(detail?.TraceId ? { traceId: String(detail.TraceId) } : {}),
                ...(detail?.LastCancellationDate ? { lastCancellationDate: parseTBODate(detail.LastCancellationDate) } : {}),
                ...(detail?.LastVoucherDate ? { lastVoucherDate: parseTBODate(detail.LastVoucherDate) } : {}),
              },
            });
            reconciled++;
            logger.info("[OrphanCleanup] Reconciled PENDING → CONFIRMED via GetBookingDetail", {
              id, bookingId: numericBookingId,
            });
            continue;
          }
          // Detail says BookFailed or Cancelled → mark FAILED.
          if (detail?.HotelBookingStatus === "BookFailed" || detail?.Status === 0) {
            await SBTHotelBooking.findByIdAndUpdate(id, {
              $set: {
                status: "FAILED",
                isHeld: false,
                isVouchered: false,
                voucherStatus: "FAILED",
                bookingDetailRaw: detail,
                bookingDetailFetched: true,
                bookingDetailFetchedAt: new Date(),
                failureReason: "TBO returned BookFailed on PENDING reconciliation",
              },
            });
            reconciled++;
            logger.info("[OrphanCleanup] Reconciled PENDING → FAILED via GetBookingDetail", {
              id, bookingId: numericBookingId,
            });
            continue;
          }
          // Still pending at TBO — leave as PENDING for next cron tick.
          skipped++;
          logger.info("[OrphanCleanup] PENDING booking still pending at TBO; will retry next cron", {
            id, bookingId: numericBookingId,
            tboStatus: detail?.HotelBookingStatus,
          });
        } catch (err: any) {
          skipped++;
          logger.error("[OrphanCleanup] PENDING reconciliation failed", {
            id, bookingId: numericBookingId,
            err: err?.message,
          });
        }
        continue;
      }

      // Has a BookingId — try GetBookingDetail to reconcile
      const tboStatus = await verifyWithTBO(numericBookingId);
      if (tboStatus === "confirmed" || tboStatus === "vouchered") {
        await SBTHotelBooking.findByIdAndUpdate(id, {
          $set: { status: "CONFIRMED" },
        });
        reconciled++;
        logger.info("[OrphanCleanup] Reconciled booking", { id, bookingId: numericBookingId, tboStatus });
        continue;
      }
      if (tboStatus === "held") {
        // Defect 12 fix: status: 'HELD' must always be paired with isHeld: true.
        // Previously this cron wrote one without the other, causing the same inconsistency
        // we're fixing in the /book route.
        await SBTHotelBooking.findByIdAndUpdate(id, {
          $set: {
            status: "HELD",
            isHeld: true,
            isVouchered: false,
            voucherStatus: null,
          },
        });
        reconciled++;
        logger.info("[OrphanCleanup] Reconciled held booking", { id, bookingId: numericBookingId });
        continue;
      }
      if (tboStatus === null) {
        // Could not reach TBO — skip; will retry next hour
        skipped++;
        logger.warn("[OrphanCleanup] TBO unreachable for booking — skipping", { id });
        continue;
      }
      // TBO returned failed/cancelled/another status — settled below from TBO's record.
    }

    // No bookingId, or TBO returned no usable status. Never written off blind:
    // TBO is asked (by BookingId, else the Book's TraceId). Only TBO's own
    // "failed / no booking" closes it (FAILED, and a paid checkout is refunded);
    // a booking TBO has is confirmed; anything else stays PENDING for Ops.
    if ((Number((booking as any).uncertainChecks) || 0) >= 72) {
      skipped++; // asked TBO for days with no answer — Ops have it (alerted once)
      continue;
    }
    try {
      const r = await settleUncertainHotelBooking(id, { via: "orphan-cleanup", alertIfUnknown: true });
      if (r.outcome === "CONFIRMED" || r.outcome === "FAILED") {
        reconciled++;
        if (r.outcome === "FAILED") cleaned++;
      } else {
        skipped++;
      }
      logger.info("[OrphanCleanup] Stale PENDING checked with TBO", {
        id, clientReferenceId: booking.clientReferenceId, outcome: r.outcome, reason: r.reason, checkout: r.checkout,
      });
    } catch (err: any) {
      skipped++;
      logger.error("[OrphanCleanup] TBO check failed — left PENDING", { id, err: err?.message });
    }
  }

  logger.info(
    `[OrphanCleanup] Done — reconciled=${reconciled} cleaned=${cleaned} skipped=${skipped}`,
  );
}

export function startOrphanPendingCleanupCron(): void {
  // Run every hour at :30 (offset from hold-booking-reminder's :00)
  cron.schedule("30 * * * *", async () => {
    logger.info("[OrphanCleanup] Cron triggered");
    try {
      await runOrphanPendingCleanup();
    } catch (err: any) {
      logger.error("[OrphanCleanup] Cron run failed", { error: err?.message });
    }
  });
  logger.info("[OrphanCleanup] Cron scheduled — hourly at :30");

  // TBO cert Item 31 — durability backstop for the in-process 120s setTimeout
  // scheduled by /sbt/hotels/book. If the container restarts (App Runner cycle,
  // crash, deploy) before the timer fires, this sweep picks up the pending
  // booking via pendingStatusCheckAt index and runs GetBookingDetail.
  cron.schedule("* * * * *", async () => {
    if (_deferredSweepRunning) return;
    _deferredSweepRunning = true;
    try {
      await runDeferredStatusCheckSweep();
    } catch (err: any) {
      logger.error("[DeferredStatusCheck] Sweep failed", { error: err?.message });
    } finally {
      _deferredSweepRunning = false;
    }
  });
  logger.info("[DeferredStatusCheck] Cron scheduled — every 1 minute");
}
