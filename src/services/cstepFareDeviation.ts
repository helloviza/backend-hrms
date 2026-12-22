// apps/backend/src/services/cstepFareDeviation.ts
/**
 * CSTEP Item 6 (2026-12-22) — the fare-deviation / recovery box, FLIGHTS only.
 *
 * A traveller approved for an official route (DEL→BLR return) flies another
 * one for personal reasons (DEL→COK). The Travel Desk marks that FLIGHT line
 * a "Personal deviation" and records the approved official fare (the
 * benchmark) next to the fare actually booked; the excess is
 *
 *     excess = max(0, actual − approved)     (never a negative recovery)
 *
 * Recorded only — v1 deducts nothing and leaves every settlement total as it
 * is. Finance reads the labelled amount and applies the recovery / cap in
 * its own process.
 *
 * Benchmark sources (CstepArrangement.fareDeviation.benchmarkSource):
 *   APPROVED — the traveller's acknowledged flight option for that direction
 *              (flightOptions.selection): the only per-leg approved fare the
 *              case carries. The request itself has the route, not a fare
 *              (estimatedCost is one figure for the whole trip).
 *   SEARCHED — a live fare the Desk picked from the official-route search
 *              (the options-loop search: margined, signed per case, never a
 *              supplier name). An edited result fails its signature.
 *   MANUAL   — typed / overridden by the Desk.
 *
 * Pure helpers here; the routes live in routes/cstep.ts.
 */

type AnyObj = Record<string, any>;

export type DeviationNature = "COMPANY_PAID" | "TRAVELLER_PAID";
export type BenchmarkSource = "APPROVED" | "SEARCHED" | "MANUAL";

/** The highest fare the Desk can type for one leg — a guard against a slipped zero. */
export const MAX_BENCHMARK_FARE_INR = 1_000_000;

export const NATURE_LABEL: Record<DeviationNature, string> = {
  COMPANY_PAID: "Company-paid booking",
  TRAVELLER_PAID: "Traveller-paid, reimbursable",
};

export const SOURCE_LABEL: Record<BenchmarkSource, string> = {
  APPROVED: "approved (acknowledged) fare",
  SEARCHED: "live fare searched on the official route",
  MANUAL: "entered by the Desk",
};

const round2 = (n: number) => Math.round(n * 100) / 100;
export const inr = (n?: number | null) =>
  n === undefined || n === null || !Number.isFinite(Number(n)) ? "—" : `₹${round2(Number(n)).toLocaleString("en-IN")}`;

/** The line's booked fare in INR, or undefined when none is recorded yet. */
export function actualFareOf(line: AnyObj): number | undefined {
  const v = Number(line?.amountInr);
  return v > 0 ? round2(v) : undefined;
}

/** max(0, actual − benchmark), to the paisa; 0 while the actual fare is unknown. */
export function excessOf(actual: number | undefined, benchmark: number): number {
  if (actual === undefined || !(benchmark > 0)) return 0;
  return Math.max(0, round2(actual - benchmark));
}

export type DeviationOutcome = "EXCESS" | "NO_EXCESS" | "ACTUAL_MISSING";
export function outcomeOf(dev: AnyObj): DeviationOutcome {
  if (!(Number(dev?.actualFareInr) > 0)) return "ACTUAL_MISSING";
  return Number(dev.excessInr) > 0 ? "EXCESS" : "NO_EXCESS";
}

/** What Finance does with the excess — the label on every surface. */
export function treatmentLine(dev: AnyObj): string {
  const outcome = outcomeOf(dev);
  if (outcome === "ACTUAL_MISSING") return "Excess not known yet — the booked fare isn't recorded on this flight";
  if (outcome === "NO_EXCESS") {
    return dev.nature === "TRAVELLER_PAID"
      ? "No excess — the deviation cost no more than the approved fare; reimburse as claimed"
      : "No excess — the deviation cost no more than the approved fare; nothing to recover";
  }
  return dev.nature === "TRAVELLER_PAID"
    ? `Reimbursement to be capped at the approved fare (${inr(dev.benchmarkFareInr)}); excess ${inr(dev.excessInr)} borne by the traveller`
    : `Excess ${inr(dev.excessInr)} recoverable from the employee`;
}

/** The acknowledged option for a direction — the APPROVED benchmark, or null. */
export function approvedBenchmarkFor(request: AnyObj, direction: string | undefined): AnyObj | null {
  const fo = request?.flightOptions;
  if (!fo || fo.status !== "ACKNOWLEDGED" || !fo.selection) return null;
  const dir = direction === "RETURN" ? "RETURN" : "ONWARD";
  const id = dir === "RETURN" ? fo.selection.returnOptionId : fo.selection.onwardOptionId;
  if (!id) return null;
  const o = (fo.options || []).find((x: AnyObj) => String(x._id) === String(id));
  if (!o || (o.kind && o.kind !== "FLIGHT")) return null;
  const fare = Number(o.fare);
  if (!(fare > 0) || String(o.currency || "INR").toUpperCase() !== "INR") return null;
  return {
    direction: dir,
    optionId: String(o._id),
    fareInr: round2(fare),
    flight: [o.flightNo, o.airline].filter(Boolean).join(" ") || undefined,
    from: o.fromCode || o.fromCity || undefined,
    to: o.toCode || o.toCity || undefined,
    date: o.date || undefined,
  };
}

/** Both directions' APPROVED benchmarks, for the Desk's pre-fill. */
export function approvedBenchmarks(request: AnyObj): { ONWARD?: AnyObj; RETURN?: AnyObj } {
  const out: { ONWARD?: AnyObj; RETURN?: AnyObj } = {};
  const on = approvedBenchmarkFor(request, "ONWARD");
  const ret = approvedBenchmarkFor(request, "RETURN");
  if (on) out.ONWARD = on;
  if (ret) out.RETURN = ret;
  return out;
}

/**
 * Re-read the line's booked fare into its deviation (after an amount
 * change). Mutates the line; returns an audit suffix when the excess moved,
 * else null.
 */
export function refreshDeviation(line: AnyObj): string | null {
  const dev = line?.fareDeviation;
  if (!dev) return null;
  const actual = actualFareOf(line);
  const excess = excessOf(actual, Number(dev.benchmarkFareInr));
  const changed = (dev.actualFareInr ?? undefined) !== actual || Number(dev.excessInr || 0) !== excess;
  if (!changed) return null;
  dev.actualFareInr = actual;
  dev.excessInr = excess;
  if (typeof line.markModified === "function") line.markModified("fareDeviation");
  return ` | Personal deviation re-computed: actual ${inr(actual)} vs approved ${inr(dev.benchmarkFareInr)} → ${treatmentLine(dev)}`;
}

/** The leg as the audit line names it: "Onward DEL → COK on 2026-12-30 (6E-555)". */
export function legLabel(line: AnyObj): string {
  const dir = line?.direction === "RETURN" ? "Return" : "Onward";
  const route = [line?.fromLocation, line?.toLocation].filter(Boolean).join(" → ");
  return `${dir}${route ? ` ${route}` : ""}${line?.travelDate ? ` on ${line.travelDate}` : ""}${line?.flightNo ? ` (${line.flightNo})` : ""}`;
}

/** The FARE_DEVIATION_RECORDED audit comment: both fares, the source, the nature, the outcome. */
export function deviationAuditLine(line: AnyObj, dev: AnyObj, edit = false): string {
  const official = [dev.officialFrom, dev.officialTo].filter(Boolean).join(" → ");
  const bench =
    `approved official fare ${inr(dev.benchmarkFareInr)}` +
    (official ? ` (${official}${dev.officialDate ? ` on ${dev.officialDate}` : ""})` : "") +
    ` — source: ${SOURCE_LABEL[dev.benchmarkSource as BenchmarkSource] || dev.benchmarkSource}` +
    (dev.benchmarkFlight ? ` ${dev.benchmarkFlight}` : "");
  return (
    `${edit ? "Personal deviation updated" : "Personal deviation marked"} — ${legLabel(line)}: ` +
    `actual fare ${inr(dev.actualFareInr)} vs ${bench} · ${NATURE_LABEL[dev.nature as DeviationNature] || dev.nature} · ${treatmentLine(dev)}` +
    (dev.note ? ` · Note: ${dev.note}` : "")
  );
}

export interface FareDeviationSummaryLine {
  lineId: string;
  leg: string;
  nature: DeviationNature;
  benchmarkFareInr: number;
  benchmarkSource: BenchmarkSource;
  actualFareInr?: number;
  excessInr: number;
  outcome: DeviationOutcome;
  treatment: string;
}
export interface FareDeviationSummary {
  lines: FareDeviationSummaryLine[];
  /** Company-paid deviations: excess recoverable from the employee. */
  recoverableInr: number;
  /** Traveller-paid deviations: excess above the approved fare the traveller bears (reimbursement capped). */
  cappedExcessInr: number;
}

/** The case's personal deviations, for the Desk and Finance (null when none). */
export function fareDeviationSummary(arrangements: AnyObj[]): FareDeviationSummary | null {
  const lines = (arrangements || [])
    .filter((a) => a && a.fareDeviation && a.arrangedType === "FLIGHT" && !a.cancelled)
    .map((a) => {
      const d = a.fareDeviation;
      return {
        lineId: String(a._id),
        leg: legLabel(a),
        nature: d.nature,
        benchmarkFareInr: Number(d.benchmarkFareInr),
        benchmarkSource: d.benchmarkSource,
        actualFareInr: d.actualFareInr ?? undefined,
        excessInr: Number(d.excessInr || 0),
        outcome: outcomeOf(d),
        treatment: treatmentLine(d),
      } as FareDeviationSummaryLine;
    });
  if (!lines.length) return null;
  const sum = (n: DeviationNature) => round2(lines.filter((l) => l.nature === n).reduce((s, l) => s + l.excessInr, 0));
  return { lines, recoverableInr: sum("COMPANY_PAID"), cappedExcessInr: sum("TRAVELLER_PAID") };
}
