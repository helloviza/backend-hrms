// Bonton replies reshaped into the flight shapes the booking pages already
// read (TBO's), and our passengers reshaped into Bonton's. Pure functions only.
//
// Nothing here names the supplier: a Bonton result reaches the browser as an
// ordinary flight with an opaque ResultIndex ("X2~<key>"). Bonton's ids and
// its purchase price stay on the server (models/SBTBontonOffer.ts).

type AnyObj = Record<string, any>;

export const BONTON_RI_PREFIX = "X2~";
export const isBontonResultIndex = (ri: unknown) => typeof ri === "string" && ri.startsWith(BONTON_RI_PREFIX);
export const bontonResultIndex = (key: string) => `${BONTON_RI_PREFIX}${key}`;
export const offerKeyOf = (ri: unknown) => (isBontonResultIndex(ri) ? String(ri).slice(BONTON_RI_PREFIX.length) : "");

const n = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
const s = (v: unknown) => (v == null ? "" : String(v));
/** First defined of several spellings (search segments and quote segments differ). */
const pick = (o: AnyObj, ...keys: string[]) => {
  for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== "") return o[k];
  return undefined;
};
const round2 = (v: number) => Math.round(v * 100) / 100;

/** "02h 15m" → 135; a number passes through. */
export function minutesOf(v: unknown): number {
  if (typeof v === "number") return v;
  const m = /(\d+)\s*h\D*(\d+)?\s*m?/i.exec(s(v));
  if (m) return n(m[1]) * 60 + n(m[2]);
  return n(v);
}

/** One Bonton segment (search `fltseg` or quote `seg`) as a TBO segment. */
export function tboSegment(seg: AnyObj, tripIndicator = 1): AnyObj {
  const airline = s(pick(seg, "airco", "aircd"));
  const dep = s(pick(seg, "deptm", "dptm"));
  const arr = s(pick(seg, "arrtm", "artm"));
  return {
    Baggage: s(pick(seg, "adtbag")) ? `${s(seg.adtbag).replace(/\s*kg$/i, "")} Kg` : "",
    CabinBaggage: s(pick(seg, "adtcbag", "adtcbg")) ? `${s(pick(seg, "adtcbag", "adtcbg")).replace(/\s*kg$/i, "")} Kg` : "",
    CabinClass: cabinClassCode(s(pick(seg, "cabcls", "cbcls"))),
    TripIndicator: tripIndicator,
    SegmentIndicator: n(pick(seg, "segin")) + 1,
    Airline: {
      AirlineCode: airline,
      AirlineName: s(pick(seg, "airna", "airnm")),
      FlightNumber: s(pick(seg, "fltno")),
      FareClass: s(pick(seg, "farcls", "frcls")),
      OperatingCarrier: s(pick(seg, "opcar", "opcr")) || airline,
    },
    NoOfSeatAvailable: n(pick(seg, "seatavl")) || undefined,
    Origin: {
      Airport: {
        AirportCode: s(pick(seg, "orgapco", "orgapc")),
        AirportName: s(pick(seg, "orgapna", "orgapn")),
        Terminal: s(pick(seg, "orgter", "orgtrm")),
        CityCode: s(pick(seg, "orgctco", "orgctc")),
        CityName: s(pick(seg, "orgctna", "orgctn")),
        CountryCode: s(pick(seg, "orgcoc")) || undefined,
        CountryName: s(pick(seg, "orgcon")) || undefined,
      },
      DepTime: dep,
    },
    Destination: {
      Airport: {
        AirportCode: s(pick(seg, "desapco", "desapc")),
        AirportName: s(pick(seg, "desapna", "desapn")),
        Terminal: s(pick(seg, "dester", "destrm")),
        CityCode: s(pick(seg, "desctco", "desctc")),
        CityName: s(pick(seg, "desctna", "desctn")),
        CountryCode: s(pick(seg, "descoc")) || undefined,
        CountryName: s(pick(seg, "descon")) || undefined,
      },
      ArrTime: arr,
    },
    Duration: minutesOf(pick(seg, "durtj", "ttldurtj", "dur", "ttldur")),
    GroundTime: n(pick(seg, "laymin", "lyovm")),
    Mile: 0,
    StopOver: pick(seg, "stopov", "stov") === true,
    StopPoint: s(pick(seg, "stpt")),
    Craft: "",
    IsETicketEligible: true,
    FlightStatus: "Confirmed",
    Status: "",
  };
}

/** TBO cabin codes: 2 Economy, 3 Premium Economy, 4 Business, 6 First. */
export function cabinClassCode(c: string): number {
  const x = c.toLowerCase();
  if (x.includes("premium")) return 3;
  if (x.includes("business")) return 4;
  if (x.includes("first")) return 6;
  return 2;
}

export const bontonCabin = (code: unknown): "Economy" | "Premium Economy" | "Business" | "First" => {
  const c = Number(code);
  if (c === 3) return "Premium Economy";
  if (c === 4 || c === 5) return "Business";
  if (c === 6) return "First";
  return "Economy";
};

/** The net (what Bonton is paid) and the published figure the margin goes on. */
export function bontonFigures(purpr: unknown, salpr: unknown, tax: unknown) {
  const net = round2(n(purpr));
  const published = round2(Math.max(net, n(salpr)));
  const taxes = round2(n(tax));
  return { net, published, tax: taxes, base: round2(Math.max(0, published - taxes)) };
}

function tboFare(fig: ReturnType<typeof bontonFigures>, currency = "INR"): AnyObj {
  return {
    Currency: currency || "INR",
    BaseFare: fig.base,
    Tax: fig.tax,
    YQTax: 0,
    AdditionalTxnFeeOfrd: 0,
    AdditionalTxnFeePub: 0,
    PGCharge: 0,
    OtherCharges: 0,
    Discount: 0,
    PublishedFare: fig.published,
    OfferedFare: fig.net,
    TdsOnCommission: 0,
    TdsOnPLB: 0,
    TdsOnIncentive: 0,
    ServiceFee: 0,
  };
}

function tboFareBreakdown(fig: ReturnType<typeof bontonFigures>, adt: number, chd: number, inf: number, currency = "INR"): AnyObj[] {
  // Bonton quotes the trip total only; the whole fare is on the adult row
  // (the booking pages show totals; the per-type split is not used for money).
  const rows: AnyObj[] = [{ Currency: currency, PassengerType: 1, PassengerCount: Math.max(1, adt), BaseFare: fig.base, Tax: fig.tax, YQTax: 0 }];
  if (chd > 0) rows.push({ Currency: currency, PassengerType: 2, PassengerCount: chd, BaseFare: 0, Tax: 0, YQTax: 0 });
  if (inf > 0) rows.push({ Currency: currency, PassengerType: 3, PassengerCount: inf, BaseFare: 0, Tax: 0, YQTax: 0 });
  return rows;
}

/** One search `flt` as a TBO search result (net figures; the route applies the margin). */
export function tboResultOfFlight(flt: AnyObj, key: string, pax: { adt: number; chd: number; inf: number }): AnyObj {
  const segs: AnyObj[] = Array.isArray(flt?.fltseg) ? flt.fltseg : [];
  const fig = bontonFigures(flt?.purpr, flt?.salpr, flt?.tax);
  const segments = segs.filter((x) => x && x.isreturn !== true).map((x) => tboSegment(x, 1));
  const airline = segments[0]?.Airline?.AirlineCode || "";
  return {
    ResultIndex: bontonResultIndex(key),
    Source: 0,
    IsLCC: flt?.islcc === true,
    IsRefundable: flt?.isrf === true,
    // The pages' refundable filter reads NonRefundable (TBO results get it in
    // the browser; Bonton's carry it from here so every page sees it).
    NonRefundable: flt?.isrf !== true,
    IsPanRequiredAtBook: false,
    IsPassportRequiredAtBook: flt?.isdom === false,
    AirlineCode: airline,
    ValidatingAirline: airline,
    AirlineRemark: "",
    Fare: tboFare(fig, s(flt?.cur) || "INR"),
    FareBreakdown: tboFareBreakdown(fig, pax.adt, pax.chd, pax.inf, s(flt?.cur) || "INR"),
    Segments: [segments],
    MiniFareRules: [],
    LastTicketDate: null,
    TicketAdvisory: null,
    FareClassification: { Type: s(flt?.fartyp) || "" },
  };
}

/** Did a search `flt` carry everything we need to quote it later? */
export const usableFlight = (flt: AnyObj | null | undefined) =>
  !!flt && !!s(flt.id) && Array.isArray(flt.fltseg) && flt.fltseg.length > 0 && n(flt.purpr) > 0;

/** The fare-quote `data` as a TBO FareQuote Results object. */
export function tboQuoteResults(d: AnyObj, resultIndex: string): AnyObj {
  const fig = bontonFigures(pick(d, "prpr"), pick(d, "slpr"), pick(d, "tax"));
  const segs: AnyObj[] = Array.isArray(d?.seg) && d.seg.length ? d.seg : Array.isArray(d?.dsg) ? d.dsg : [];
  const ow: AnyObj = d?.ow || {};
  const segments = segs.filter((x) => x && x.isr !== true).map((x) => tboSegment(x, 1));
  const airline = segments[0]?.Airline?.AirlineCode || "";
  return {
    ResultIndex: resultIndex,
    Source: 0,
    IsLCC: (ow.islcc ?? segs[0]?.lcc) === true,
    IsRefundable: (d?.isrf ?? ow.isrf) === true,
    NonRefundable: !((d?.isrf ?? ow.isrf) === true),
    IsPriceChanged: d?.isprc === true,
    IsTimeChanged: false,
    GSTAllowed: d?.isg === true,
    IsGSTMandatory: d?.isgm === true,
    IsPanRequiredAtBook: d?.ispcd === true,
    IsPassportRequiredAtBook: d?.isp === true || d?.isd === false,
    AirlineCode: airline,
    ValidatingAirline: airline,
    AirlineRemark: s(d?.nts?.rmk),
    Fare: tboFare(fig, s(d?.cur) || "INR"),
    FareBreakdown: tboFareBreakdown(fig, n(d?.adt) || 1, n(d?.chd), n(d?.inf), s(d?.cur) || "INR"),
    Segments: [segments],
    MiniFareRules: [],
  };
}

/** Bonton's session length from the quote's `sstm` (undocumented unit:
 *  read as minutes when 1–120), else BONTON_SESSION_TTL_MIN (default 15). */
export function bontonSessionTtlMs(sstm: unknown): number {
  const envMin = Number(process.env.BONTON_SESSION_TTL_MIN);
  const dflt = (Number.isFinite(envMin) && envMin > 0 ? envMin : 15) * 60 * 1000;
  const m = Number(sstm);
  if (Number.isFinite(m) && m >= 1 && m <= 120) return Math.min(dflt, m * 60 * 1000);
  return dflt;
}

/* ───────────────────────── add-ons ───────────────────────── */

const kgOf = (text: string) => {
  const m = /(\d+(?:\.\d+)?)\s*kg/i.exec(text);
  return m ? Number(m[1]) : 0;
};

/** ssr-meal-baggage `data` as TBO SSR: MealDynamic / Baggage per segment.
 *  Seats are not offered for these fares (Bonton's seat map needs the
 *  passengers' names, which the booking pages ask for after this step). */
export function tboSsrOfMealBaggage(d: AnyObj | null | undefined): AnyObj {
  const meals: AnyObj[][] = [];
  const bags: AnyObj[][] = [];
  for (const dtl of (Array.isArray(d?.dtl) ? d!.dtl : []) as AnyObj[]) {
    const origin = s(dtl?.frapc);
    const destination = s(dtl?.toapc);
    const isBagGroup = /bag|excess/i.test(s(dtl?.typ));
    const item = (x: AnyObj) => ({
      Code: s(x?.code),
      Price: n(x?.amt),
      Currency: s(x?.cur) || "INR",
      Origin: origin,
      Destination: destination,
      AirlineCode: s(dtl?.airco),
      FlightNumber: s(dtl?.fltno),
      WayType: 2,
      Quantity: 1,
    });
    const mealItems: AnyObj[] = [];
    const bagItems: AnyObj[] = [];
    for (const x of (Array.isArray(dtl?.mel) ? dtl.mel : []) as AnyObj[]) {
      if (!x?.code) continue;
      if (isBagGroup) bagItems.push({ ...item(x), Weight: kgOf(s(x.disnm || x.des)), Description: s(x.disnm || x.des) });
      else mealItems.push({ ...item(x), Description: 2, AirlineDescription: s(x.disnm || x.des) });
    }
    for (const x of (Array.isArray(dtl?.ssrl) ? dtl.ssrl : []) as AnyObj[]) {
      if (!x?.code) continue;
      const label = s(x.disnm || x.des);
      if (isBagGroup || kgOf(label) > 0) bagItems.push({ ...item(x), Weight: kgOf(label), Description: label });
      else mealItems.push({ ...item(x), Description: 2, AirlineDescription: label });
    }
    if (mealItems.length) meals.push(mealItems);
    if (bagItems.length) bags.push(bagItems);
  }
  return {
    Response: {
      ResponseStatus: 1,
      Error: { ErrorCode: 0, ErrorMessage: "" },
      MealDynamic: meals,
      Baggage: bags,
      SeatDynamic: [],
    },
  };
}

/* ───────────────────────── passengers ───────────────────────── */

const PAX_TYPE: Record<number, "Adult" | "Child" | "Infant"> = { 1: "Adult", 2: "Child", 3: "Infant" };

/** "1990-04-01", "1990-04-01T00:00:00", "01/04/1990" → "1990-04-01T00:00:00"; "" when absent. */
export function bontonDate(v: unknown): string {
  const t = s(v).trim();
  if (!t) return "";
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}T00:00:00`;
  m = /^(\d{2})[/-](\d{2})[/-](\d{4})$/.exec(t);
  if (m) return `${m[3]}-${m[2]}-${m[1]}T00:00:00`;
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? "" : `${d.toISOString().slice(0, 10)}T00:00:00`;
}

const cleanTitle = (t: unknown) => {
  const x = s(t).replace(/\./g, "").trim();
  const map: Record<string, string> = { mr: "Mr", mrs: "Mrs", ms: "Ms", miss: "Miss", mstr: "Mstr", master: "Mstr" };
  return map[x.toLowerCase()] || x || "Mr";
};

export interface ChosenAddOn { kind: "seat" | "meal" | "baggage"; code: string }

/** A TBO-shaped passenger as Bonton's book passenger. `addOns` are the codes
 *  this passenger chose that Bonton offered (checked by the caller). */
export function bontonPax(p: AnyObj, addOns: ChosenAddOn[]) {
  const type: Record<ChosenAddOn["kind"], string> = { seat: "SeatDynamic", meal: "Meal", baggage: "Baggage" };
  return {
    ttl: cleanTitle(p?.Title),
    fn: s(p?.FirstName).trim(),
    ln: s(p?.LastName).trim(),
    pxt: PAX_TYPE[Number(p?.PaxType) || 1] || "Adult",
    dob: bontonDate(p?.DateOfBirth),
    pno: s(p?.PassportNo).trim(),
    panc: s(p?.PAN ?? p?.Pan ?? p?.panNo).trim().toUpperCase(),
    pexp: bontonDate(p?.PassportExpiry),
    pcn: s(p?.PassportIssueCountryCode || p?.Nationality || "").toUpperCase(),
    nat: s(p?.Nationality || "").toUpperCase(),
    ffair: "",
    ffno: "",
    fdocid: "",
    // Bonton's docs spell the trip key `triptype`, its collection `trpt`: both sent.
    ssr: addOns.map((a) => ({ type: type[a.kind], triptype: "Oneway", trpt: "Oneway", code: a.code })),
  };
}

/** Contact + GST block of the book request, from the lead passenger. */
export function bontonContact(passengers: AnyObj[]) {
  const lead = passengers.find((p) => p?.IsLeadPax) || passengers[0] || {};
  let phone = s(lead.ContactNo).replace(/\D/g, "");
  if (phone.length === 12 && phone.startsWith("91")) phone = phone.slice(2);
  const gstno = s(lead.GSTNumber).trim();
  return {
    email: s(lead.Email).trim(),
    cno: phone,
    cc: "+91",
    gstno,
    gstcn: gstno ? s(lead.GSTCompanyName).trim() : "",
    gstad: gstno ? s(lead.GSTCompanyAddress).trim() : "",
    gstcno: gstno ? s(lead.GSTCompanyContactNumber).replace(/\D/g, "") : "",
    gste: gstno ? s(lead.GSTCompanyEmail).trim() : "",
    isg: !!gstno,
  };
}

/* ───────────────────────── passenger check (before money) ───────────────────────── */

const ageOn = (dob: string, at: Date) => {
  const d = new Date(dob);
  if (Number.isNaN(d.getTime())) return NaN;
  let a = at.getUTCFullYear() - d.getUTCFullYear();
  const md = at.getUTCMonth() - d.getUTCMonth();
  if (md < 0 || (md === 0 && at.getUTCDate() < d.getUTCDate())) a--;
  return a;
};
const NAME_RE = /^[A-Za-z][A-Za-z ]*$/;
const DUMMY_RE = /^(test|testing|dummy|abc|xyz|asdf|qwerty|na|none|null|unknown|traveller|passenger)$/i;
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

export interface PaxCheckInput {
  passengers: AnyObj[];
  departAt: string;
  international: boolean;
  flags?: { isp?: boolean; ispcd?: boolean; isgm?: boolean } | null;
}

/**
 * The rules Bonton's Book page lists, checked before any money moves:
 * names (letters only, no duplicates, no dummy names), age against passenger
 * type, passport + 6 months' validity for international or when the fare asks,
 * PAN when the fare asks, GST when the fare makes it mandatory, a contact
 * email and phone. Returns the first problem in plain words, or null.
 */
export function bontonPaxProblem(input: PaxCheckInput): string | null {
  const { passengers, international, flags } = input;
  if (!Array.isArray(passengers) || passengers.length === 0) return "Passenger details are missing.";
  const depart = new Date(input.departAt || Date.now());
  const at = Number.isNaN(depart.getTime()) ? new Date() : depart;
  const seen = new Set<string>();
  for (let i = 0; i < passengers.length; i++) {
    const p = passengers[i] || {};
    const label = `Passenger ${i + 1}`;
    const fn = s(p.FirstName).trim();
    const ln = s(p.LastName).trim();
    if (!fn || !ln) return `${label}: first and last name are required.`;
    if (!NAME_RE.test(fn) || !NAME_RE.test(ln)) return `${label}: names may contain letters and spaces only.`;
    if (DUMMY_RE.test(fn) || DUMMY_RE.test(ln)) return `${label}: please enter the passenger's real name.`;
    if (ln.length < 2) return `${label}: last name needs at least 2 letters.`;
    const type = Number(p.PaxType) || 1;
    const dob = bontonDate(p.DateOfBirth);
    const key = `${fn.toLowerCase()}|${ln.toLowerCase()}|${dob}`;
    if (seen.has(key)) return `${label}: the same passenger is entered twice.`;
    seen.add(key);
    if (type !== 1 && !dob) return `${label}: date of birth is required for a child or infant.`;
    if (dob) {
      const age = ageOn(dob, at);
      if (!Number.isFinite(age) || age < 0) return `${label}: date of birth is not valid.`;
      if (type === 1 && age < 12) return `${label}: an adult must be 12 or older on the travel date.`;
      if (type === 2 && (age < 2 || age >= 12)) return `${label}: a child must be 2–11 years old on the travel date.`;
      if (type === 3 && age >= 2) return `${label}: an infant must be under 2 on the travel date.`;
    }
    if (international || flags?.isp) {
      const pno = s(p.PassportNo).trim();
      const pexp = bontonDate(p.PassportExpiry);
      if (!pno || !pexp) return `${label}: passport number and expiry are required for this flight.`;
      const sixMonths = new Date(at);
      sixMonths.setUTCMonth(sixMonths.getUTCMonth() + 6);
      if (new Date(pexp) < sixMonths) return `${label}: the passport must be valid for 6 months after travel.`;
      if (!s(p.Nationality).trim()) return `${label}: nationality is required for this flight.`;
    }
    if (flags?.ispcd && type === 1) {
      const pan = s(p.PAN ?? p.Pan ?? p.panNo).trim().toUpperCase();
      if (!PAN_RE.test(pan)) return "This fare needs each adult's PAN, which can't be collected here. Please choose another flight.";
    }
  }
  const c = bontonContact(passengers);
  if (!c.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email)) return "A valid contact email is required.";
  if (!/^\d{10}$/.test(c.cno)) return "A valid 10-digit contact phone number is required.";
  if (flags?.isgm && !c.gstno) return "This fare needs GST details. Please add your company's GST details.";
  return null;
}
