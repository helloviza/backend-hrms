// apps/backend/src/services/voucherOffers.ts
//
// The offer strip on the redesigned /admin/vouchers PDFs: the first enabled
// offer of the voucher's type in /admin/sbt/offers (SBTConfig key "offers",
// a `hotel[]` and a `flight[]` list — no dates, no priority, list order is
// the ranking; one global list, no tenant scoping). Read at render time, so a
// PDF keeps the offer that was live when it was made. A read failure prints
// no strip rather than failing the render.
import SBTConfig from "../models/SBTConfig.js";
import { pickVoucherOffer, type VoucherOffer } from "@plumtrips/shared/voucher-templates/voucherOffer";
import logger from "../utils/logger.js";

export async function activeVoucherOffer(type: "hotel" | "flight"): Promise<VoucherOffer | null> {
  try {
    const doc = await SBTConfig.findOne({ key: "offers" }).lean();
    const value = (doc?.value ?? {}) as Record<string, unknown>;
    return pickVoucherOffer(value[type]);
  } catch (err: any) {
    logger.warn("[voucher-render] offers unreadable; printing no offer strip", { type, error: err?.message });
    return null;
  }
}
