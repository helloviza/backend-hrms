// Bonton (second flight supplier) — the env side of its kill switch:
// SBT_BONTON_ENABLED === "true" (default OFF — absent means off) and the
// Bonton credentials + hosts (BONTON_* env / the APP_SECRETS bundle — never
// git). Which WORKSPACES use it is a setting: services/flightSuppliers/.
// Off = exactly TBO's behaviour: no Bonton call of any kind; the status sync
// stops and a Bonton booking's Cancel goes to the travel desk.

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
