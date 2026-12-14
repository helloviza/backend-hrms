// Bonton (second flight supplier) — the kill switch.
//
// Bonton is used for a request only when ALL of these hold:
//   1. SBT_BONTON_ENABLED === "true" (env; default OFF — absent means off),
//   2. the Bonton credentials and hosts are configured (BONTON_* env / the
//      APP_SECRETS bundle — never git),
//   3. the request's workspace is on the allow-list: SBTConfig "global"
//      bontonWorkspaceIds (Mongo — switched per workspace with no deploy) or
//      SBT_BONTON_WORKSPACES (env, comma-separated ids),
//   4. the caller is not a Demo Platform user (they never reach Bonton).
//
// Off = exactly today's TBO behaviour: no Bonton search, no Bonton call of
// any kind. Bookings already made with Bonton keep being served (status sync,
// cancel, e-ticket) while the master switch is on; with it off, the sync stops
// and a Bonton booking's Cancel goes to the travel desk.
import SBTConfig from "../../models/SBTConfig.js";
import { sbtLogger } from "../../utils/logger.js";

type AnyObj = Record<string, any>;

export const BONTON = "BONTON" as const;

/** Master switch (env). */
export function bontonMasterOn(): boolean {
  return String(process.env.SBT_BONTON_ENABLED || "").trim().toLowerCase() === "true";
}

/** Credentials + hosts present (values never logged). */
export function bontonConfigured(): boolean {
  return !!(process.env.BONTON_API_KEY?.trim() && process.env.BONTON_SECRET_KEY?.trim()
    && process.env.BONTON_AUTH_BASE_URL?.trim() && process.env.BONTON_FLIGHT_BASE_URL?.trim());
}

let cache: { at: number; ids: Set<string> } | null = null;
const CACHE_MS = 30_000;

/** The allow-list: SBTConfig global.bontonWorkspaceIds ∪ SBT_BONTON_WORKSPACES. */
export async function bontonAllowList(): Promise<Set<string>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.ids;
  const ids = new Set<string>(
    String(process.env.SBT_BONTON_WORKSPACES || "").split(",").map((s) => s.trim()).filter(Boolean),
  );
  try {
    const doc = (await SBTConfig.findOne({ key: "global" }).select("bontonWorkspaceIds").lean()) as AnyObj | null;
    for (const id of (doc?.bontonWorkspaceIds || []) as unknown[]) if (id) ids.add(String(id));
  } catch (err: any) {
    sbtLogger.warn("[bonton] allow-list not read — Bonton off for this request", { err: err?.message });
    return new Set(); // fail closed: never on by accident
  }
  cache = { at: Date.now(), ids };
  return ids;
}

export function resetBontonSwitchCache(): void {
  cache = null;
}

/** Is Bonton on for this request (search / quote / checkout)? */
export async function bontonEnabledFor(req: AnyObj): Promise<boolean> {
  if (!bontonMasterOn() || !bontonConfigured()) return false;
  const user = req?.user || {};
  if (user.isDemoUser === true || user._demoImpersonation) return false;
  const ws = String(req?.workspaceObjectId ?? req?.workspaceId ?? "");
  if (!ws) return false;
  return (await bontonAllowList()).has(ws);
}
