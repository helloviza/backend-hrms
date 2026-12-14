// Payment-gateway charge on Bonton fares, percent of the published fare.
// A setting: SBT_BONTON_PG_CHARGE_PCT, default 0 (none). Added on top of the
// margined price, the same way in search (services/sbtFlightBalancer.ts) and
// fare quote (bontonRoutes.ts), so the price shown is the price charged.
export function bontonPgCharge(published: number): number {
  const pct = Number(process.env.SBT_BONTON_PG_CHARGE_PCT);
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  return Math.ceil((published * pct) / 100);
}
