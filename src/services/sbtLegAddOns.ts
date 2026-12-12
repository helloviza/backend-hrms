// apps/backend/src/services/sbtLegAddOns.ts
//
// Which seats / meals / bags belong to which flight of a multi-leg trip.
//
// A split round trip or a multi-city trip books each flight with its own TBO
// Ticket call. Each call must carry only that flight's add-ons: TBO refuses an
// entry for another flight ("Invalid Meal Data"), and the refusal can end the
// TraceId the next leg is booked on (incident 2026-12-12, checkout
// 6b1d2b7b…c727, docs/audits/round-trip-traceid-expiry.md).
//
// An entry belongs to a leg when its route touches the leg's own route (its
// Origin is the leg's origin, or its Destination is the leg's destination —
// this also covers each segment of a connecting flight) and touches no other
// leg's route. When two legs' routes both match, the entry's FlightNumber
// decides. An entry whose FlightNumber is another leg's flight is never kept.
// When a leg's route is unknown nothing is filtered (the old behaviour).
//
// Pure: no I/O, no model imports.

type AnyObj = Record<string, any>;

/** What identifies one leg's flight. */
export interface LegFlight {
  airlineCode?: string;
  flightNumber?: string;
  origin?: string;
  destination?: string;
}

const code = (v: unknown) => String(v ?? "").trim().toUpperCase();
const flightNo = (v: unknown) => code(v).replace(/^0+(?=\d)/, "");

/** The SSR keys TBO's LCC Ticket carries as lists of priced entries. */
const LEG_SSR_KEYS = ["MealDynamic", "Baggage", "SeatDynamic"] as const;

const known = (l: LegFlight | undefined) => !!l && !!code(l.origin) && !!code(l.destination);

/** Does this SSR entry belong to legs[idx]? */
export function entryBelongsToLeg(entry: AnyObj, legs: LegFlight[], idx: number): boolean {
  const own = legs[idx];
  const o = code(entry?.Origin);
  const d = code(entry?.Destination);
  const fn = flightNo(entry?.FlightNumber);
  const ownFn = flightNo(own?.flightNumber);
  const otherHasFn = (n: string) => legs.some((l, i) => i !== idx && !!n && flightNo(l.flightNumber) === n);

  if (!o && !d) {
    // No route on the entry: only its flight number can place it.
    return !!fn && fn === ownFn && !otherHasFn(fn);
  }
  const hit = (l: LegFlight) => known(l) && ((!!o && o === code(l.origin)) || (!!d && d === code(l.destination)));
  if (!hit(own)) return false;
  if (fn && fn !== ownFn && otherHasFn(fn)) return false; // another leg's flight
  const othersHit = legs.some((l, i) => i !== idx && hit(l));
  if (!othersHit) return true;
  return !!fn && fn === ownFn; // both routes match: the flight number decides
}

/** Keep, inside an SSR node (list / nested SegmentSeat→RowSeats→Seats), only
 *  the entries `keep` accepts. Containers left with nothing are dropped. */
function prune(node: unknown, keep: (e: AnyObj) => boolean): unknown {
  if (Array.isArray(node)) {
    return node.map((n) => prune(n, keep)).filter((n) => n !== undefined);
  }
  if (!node || typeof node !== "object") return node;
  const o = node as AnyObj;
  if ("Code" in o) return keep(o) ? o : undefined;
  let hadList = false;
  let anyLeft = false;
  const out: AnyObj = { ...o };
  for (const [k, v] of Object.entries(o)) {
    if (!Array.isArray(v)) continue;
    hadList = true;
    out[k] = prune(v, keep);
    if ((out[k] as unknown[]).length) anyLeft = true;
  }
  return hadList && !anyLeft ? undefined : out;
}

/**
 * The passenger list for legs[idx] with only that leg's seats, meals and bags.
 * Unchanged when any leg's route is unknown (nothing can be decided safely).
 */
export function ownLegAddOns(passengers: unknown, legs: LegFlight[], idx: number): AnyObj[] {
  const list = Array.isArray(passengers) ? (passengers as AnyObj[]) : [];
  if (!legs.length || !legs.every(known)) return list;
  const keep = (e: AnyObj) => entryBelongsToLeg(e, legs, idx);
  return list.map((p) => {
    if (!p || typeof p !== "object") return p;
    const out: AnyObj = { ...p };
    for (const k of LEG_SSR_KEYS) {
      if (!Array.isArray(out[k])) continue;
      const kept = prune(out[k], keep) as unknown[];
      if (kept.length) out[k] = kept;
      else delete out[k];
    }
    return out;
  });
}

/** Any entry with a price above zero under the leg SSR keys. */
export function hasPricedAddOns(passengers: unknown): boolean {
  const priced = (n: unknown): boolean => {
    if (Array.isArray(n)) return n.some(priced);
    if (!n || typeof n !== "object") return false;
    const o = n as AnyObj;
    if ("Code" in o) return Number(o.Price) > 0;
    return Object.values(o).some((v) => Array.isArray(v) && priced(v));
  };
  return (Array.isArray(passengers) ? passengers : []).some((p: AnyObj) =>
    LEG_SSR_KEYS.some((k) => priced(p?.[k])));
}

/** A leg's flight from a booking-details save ({ origin: { code }, … }). */
export function legFlightOfSave(save: AnyObj | undefined, fallback: LegFlight = {}): LegFlight {
  const s = save || {};
  return {
    airlineCode: code(s.airlineCode || fallback.airlineCode) || undefined,
    flightNumber: flightNo(s.flightNumber || fallback.flightNumber) || undefined,
    origin: code(s.origin?.code || fallback.origin) || undefined,
    destination: code(s.destination?.code || fallback.destination) || undefined,
  };
}
