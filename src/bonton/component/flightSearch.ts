// apps/backend/src/component/flight/flightSearch.ts
//
// Bonton takes ONE search call for one-way, return, AND multicity — the
// trip type is inferred from `rdt` (return date) and `mcty` (multi-city
// legs), there's no separate JourneyType enum like TBO had.

import { upper, rawSearch } from "./utilsFlight.js";
import type {
  BontonSearchRequest,
  BontonSearchData,
  MultiCityLeg,
  SearchInput,
  BontonCabinClass,
} from "./flightComponent.js";

const DEFAULT_CABIN: BontonCabinClass = "Economy";

function normalizeCabinForBonton(cabin?: string): BontonCabinClass {
  const normalized = (cabin ?? DEFAULT_CABIN).trim();
  if (normalized === "First Class" || normalized === "First class") return "First";
  if (normalized === "Premium Economy" || normalized === "PremiumEconomy") return "Premium Economy";
  if (normalized === "Business") return "Business";
  if (normalized === "Economy") return "Economy";
  if (normalized === "First") return "First";
  return DEFAULT_CABIN;
}

/* ------------------------------------------------------------------ */
/* Build the Bonton request body from our internal SearchInput          */
/* ------------------------------------------------------------------ */

/** True if the body is already in Bonton's native wire shape (org/dst/ddt/mcty/tid). */
export function isNativeBontonShape(
  input: SearchInput | Partial<BontonSearchRequest>,
): input is Partial<BontonSearchRequest> {
  const nativeInput = input as Partial<BontonSearchRequest>;
  return typeof nativeInput.org === "string"
    && typeof nativeInput.dst === "string"
    && typeof nativeInput.ddt === "string";
}

export function buildBontonRequest(input: SearchInput | Partial<BontonSearchRequest>): BontonSearchRequest {
  // Body already looks like a raw Bonton request (e.g. sent directly from
  // the API docs example, or a caller that already speaks Bonton's wire
  // format) — pass it through with sane defaults instead of forcing it
  // through the origin/destination/departDate mapping below.
  if (isNativeBontonShape(input)) {
    const mcty = Array.isArray(input.mcty) ? input.mcty : [];
    return {
      org: upper(input.org!),
      dst: upper(input.dst!),
      ddt: input.ddt!,
      rdt: input.rdt || "",
      cbcls: normalizeCabinForBonton(input.cbcls as string),
      fartyp: (input.fartyp as any) || "Regular",
      adt: Number(input.adt ?? 1),
      chd: Number(input.chd ?? 0),
      inf: Number(input.inf ?? 0),
      mcty: mcty.map((leg) => ({ org: upper(leg.org), dst: upper(leg.dst), ddt: leg.ddt })),
      tid: input.tid || "",
    };
  }

  const {
    origin, destination, departDate, returnDate,
    tripType, segments,
    cabinClass = DEFAULT_CABIN,
    adults = 1, children = 0, infants = 0,
    fareType = "Regular",
    tid = "",
  } = input as SearchInput;

  const isMultiCity =
    tripType === "multiCity" &&
    Array.isArray(segments) &&
    segments.length >= 2;

  if (isMultiCity) {
    const mcty: MultiCityLeg[] = segments!.map((s) => ({
      org: upper(s.origin),
      dst: upper(s.destination),
      ddt: s.departDate,
    }));

    return {
      org: mcty[0].org,
      dst: mcty[mcty.length - 1].dst,
      ddt: mcty[0].ddt,
      rdt: "",
      cbcls: normalizeCabinForBonton(cabinClass),
      fartyp: fareType,
      adt: Number(adults),
      chd: Number(children),
      inf: Number(infants),
      mcty,
      tid,
    };
  }

  if (!origin || !destination || !departDate) {
    throw new Error("origin, destination, departDate are required");
  }

  return {
    org: upper(origin),
    dst: upper(destination),
    ddt: departDate,
    rdt: returnDate || "",
    cbcls: normalizeCabinForBonton(cabinClass),
    fartyp: fareType,
    adt: Number(adults),
    chd: Number(children),
    inf: Number(infants),
    mcty: [],
    tid,
  };
}

/* ------------------------------------------------------------------ */
/* Public entry point — one-way, return, or multicity                   */
/* ------------------------------------------------------------------ */

export async function searchFlights(input: SearchInput | Partial<BontonSearchRequest>): Promise<BontonSearchData> {
  const body = buildBontonRequest(input);
  const { merged } = await rawSearch(body);

  if (!merged) {
    // No chunks at all (or every chunk was empty/null) — treat as zero results
    // rather than throwing, matching the old TBO "no flights found" behavior.
    return {
      org: body.org,
      dst: body.dst,
      cnt: 0,
      onwcnt: 0,
      retcnt: 0,
      isdom: false,
      iscmp: true,
      adt: body.adt,
      chd: body.chd,
      inf: body.inf,
      flt: [],
      sId: "",
      trip: body.mcty.length ? "MULTICITY" : body.rdt ? "RETURN" : "ONEWAY",
      stid: "",
      fltdata: {
        minp: 0, maxp: 0, ischp: false, isqck: false, isqckdep: false, isqckarr: false,
        isrf: false, isnrf: false, ishld: false, air: [], stp: [], rstp: [],
        laycty: [], depair: [], arrair: [], rdepair: [], rarrair: [],
        depairlst: [], arrairlst: [], rdepairlst: [], rarrairlst: [],
      },
      srchdt: new Date().toISOString(),
      stdt: "",
      retdt: "",
    };
  }

  return merged;
}
