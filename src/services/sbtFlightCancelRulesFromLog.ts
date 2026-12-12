// Fare rules for SBT flight bookings saved before the rules were kept on the
// booking (before 2026-12-13). TBO's GetBookingDetails does not return them for
// these (MiniFareRules [], an empty FareRuleDetail); the only copy is the
// booking's own FareQuote / FareRule replies, which prod logs as one "[TBO] {…}"
// line per call (utils/tboFileLogger.ts). scripts/backfill-sbt-flight-cancel-rules.ts
// reads those lines and stores what this returns as booking.cancelRules.
import { bandsFor, bandsFromFareRules } from "./sbtFlightCancel.js";

type AnyObj = Record<string, any>;

export interface LoggedRules {
  miniFareRules: unknown[]; // FareQuote Results.MiniFareRules (flat, nested per journey)
  fareRules: unknown[]; // FareRule FareRules[] carrying MiniFareRules.Rules (structured)
  resultIndex: string;
  quotedAt: string;
}

function parseLine(line: string): AnyObj | null {
  const i = line.indexOf("{");
  if (i < 0) return null;
  try { return JSON.parse(line.slice(i)); } catch { return null; }
}

const flightNo = (v: unknown) => String(v ?? "").replace(/\D/g, "").replace(/^0+/, "");

/** The FareQuote that priced this booking's flight: same TraceId, same first
 *  flight (airline, number, origin), the last one before the booking was saved. */
export function rulesFromTboLogLines(lines: string[], booking: AnyObj): LoggedRules | null {
  const trace = String(booking?.traceId ?? "");
  if (!trace) return null;
  const savedAt = booking?.createdAt ? new Date(booking.createdAt).getTime() : Infinity;
  const calls = lines.map(parseLine).filter((p): p is AnyObj => !!p && p.traceId === trace);

  const quotes = calls.filter((p) => {
    if (p.method !== "FareQuote") return false;
    const res = p.response?.Response?.Results;
    const seg = (Array.isArray(res?.Segments) ? res.Segments.flat(2) : [])[0];
    return !!seg
      && String(seg?.Airline?.AirlineCode ?? "").toUpperCase() === String(booking?.airlineCode ?? "").toUpperCase()
      && flightNo(seg?.Airline?.FlightNumber) === flightNo(booking?.flightNumber)
      && String(seg?.Origin?.Airport?.AirportCode ?? "").toUpperCase() === String(booking?.origin?.code ?? "").toUpperCase()
      && new Date(p.timestamp).getTime() <= savedAt;
  }).sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  const q = quotes[0];
  if (!q) return null;
  const resultIndex = String(q.request?.ResultIndex ?? "");
  const mini = q.response?.Response?.Results?.MiniFareRules;
  const miniFareRules = Array.isArray(mini) && (bandsFor(mini, "Cancellation").length || bandsFor(mini, "Reissue").length) ? mini : [];

  const fr = calls
    .filter((p) => p.method === "FareRule" && String(p.request?.ResultIndex ?? "") === resultIndex && new Date(p.timestamp).getTime() <= savedAt)
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))[0];
  const rules = fr?.response?.Response?.FareRules;
  const fareRules = Array.isArray(rules)
    ? rules.filter((r: AnyObj) => bandsFromFareRules([r], "Cancellation").length || bandsFromFareRules([r], "Reissue").length)
        .map((r: AnyObj) => ({ Origin: r.Origin, Destination: r.Destination, Airline: r.Airline, FareBasisCode: r.FareBasisCode, MiniFareRules: r.MiniFareRules ?? r.MiniFarRules }))
    : [];

  if (!miniFareRules.length && !fareRules.length) return null;
  return { miniFareRules, fareRules, resultIndex, quotedAt: String(q.timestamp) };
}
