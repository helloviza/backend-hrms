// apps/backend/src/bootstrap/ensureWebCheckinIndexes.ts
//
// Boot step for web check-in requests. Same reason as ensureTravelPolicyIndexes:
// Mongoose autoIndex is on but async and unawaited, and
// "webcheckin_one_open_per_leg" is a correctness guard (two open requests for
// one leg would split a booking's passengers across two Ops jobs). Building
// it before traffic means the first request is already protected.
// Idempotent, never drops an index, log-and-continue.
import WebCheckinRequest from "../models/WebCheckinRequest.js";

export async function ensureWebCheckinIndexes(log: Pick<Console, "warn" | "log"> = console): Promise<boolean> {
  try {
    await WebCheckinRequest.createCollection().catch((e: any) => {
      if (e?.code !== 48) throw e; // 48 = NamespaceExists
    });
    await WebCheckinRequest.createIndexes();
    log.log("[WEBCHECKIN INDEXES] ✓ ensured");
    return true;
  } catch (e: any) {
    log.warn(`[WEBCHECKIN INDEXES] ✖ WebCheckinRequest: ${e?.message || e}`);
    return false;
  }
}
