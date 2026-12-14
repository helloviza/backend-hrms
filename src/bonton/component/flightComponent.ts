// apps/backend/src/component/flight/flightComponent.ts

export type BontonCabinClass = "Economy" | "Premium Economy" | "Business" | "First";
export type BontonFareType   = "Regular" | "Student" | "ArmedForces" | "SeniorCitizen";

export type MultiCityLeg = {
  org: string;
  dst: string;
  ddt: string;
};

export type BontonSearchRequest = {
  org: string;
  dst: string;
  ddt: string;
  rdt: string;
  cbcls: BontonCabinClass;
  fartyp: BontonFareType;
  adt: number;
  chd: number;
  inf: number;
  mcty: MultiCityLeg[];
  tid: string;
  stid?: string;
};

export interface BontonSearchChunk {
  success: boolean;
  message: string;
  errorCode: any;
  data: BontonSearchData;
}

export interface BontonSearchData {
  org: string;
  dst: string;
  cnt: number;
  onwcnt: number;
  retcnt: number;
  isdom: boolean;
  iscmp: boolean;
  adt: number;
  chd: number;
  inf: number;
  flt: BontonFlightResult[];
  sId: string;
  trip: "ONEWAY" | "RETURN" | "MULTICITY" | string;
  stid: string;
  fltdata: BontonFltData;
  srchdt: string;
  stdt: string;
  retdt: string;
}

export interface BontonFltData {
  minp: number;
  maxp: number;
  ischp: boolean;
  isqck: boolean;
  isqckdep: boolean;
  isqckarr: boolean;
  isrf: boolean;
  isnrf: boolean;
  ishld: boolean;
  air: { name: string; airline_code?: string; airline_name?: string; count?: string; min_price?: string }[];
  stp: number[];
  rstp: number[];
  laycty: string[];
  depair: string[];
  arrair: string[];
  rdepair: string[];
  rarrair: string[];
  depairlst: { code: string; name: string }[];
  arrairlst: { code: string; name: string }[];
  rdepairlst: { code: string; name: string }[];
  rarrairlst: { code: string; name: string }[];
}

export interface BontonFlightSegment {
  adtbag?: string;
  adtcbag?: string;
  chdbag?: string;
  chdcbag?: string;
  cabcls: string;
  trpin: string;
  segin: string;
  airco: string;
  airna: string;
  fltno: string;
  farcls: string;
  opcar?: string;
  seatavl: number;
  orgapco: string;
  orgapna: string;
  orgctco: string;
  orgctna: string;
  orgter?: string;
  lay?: string;
  layat?: string;
  laymin: number;
  deptm: string;
  desapco: string;
  desapna: string;
  desctco: string;
  desctna: string;
  dester?: string;
  arrtm: string;
  dur: string;
  durtj: number;
  mulstp: number;
  isrf: boolean;
  isreturn: boolean;
  stopov: boolean;
  laydat?: any[];
  fid?: string;
  rem?: string;
}

export interface BontonFareRuleSummary {
  fare: string;
  cabinBaggage: string;
  checkinBaggage: string;
}

export interface BontonMorFlt {
  fltseg: any[];
  id: string;
  traid: string;
  can: string;
  tId: string;
  datchg: string;
  bag: string;
  meal: string;
  farcls: string;
  cabbag: string;
  chkbag: string;
  adtcnt: number;
  chdcnt: number;
  infcnt: number;
  sea: number;
  isdom: boolean;
  isret: boolean;
  isrfa: boolean;
  cabcls: string;
  srchdt: string;
  stdt: string;
  orgcty: string;
  descty: string;
  salpr: number;
  purpr: number;
  airrem: string;
  cur: string;
  isrf: boolean;
}

export interface BontonFlightResult {
  fltseg: BontonFlightSegment[];
  disseg: BontonFlightSegment[];
  fmr: BontonFareRuleSummary;
  id: string;
  rId?: string;
  rwtId?: string;
  isret: boolean;
  isdomret: boolean;
  islcc: boolean;
  ismcty: boolean;
  isrf: boolean;
  airrem: string;
  cur: string;
  cabcls: string;
  stp: number;
  rstp: number;
  isdom: boolean;
  purpr: number;
  tax: number;
  com: number;
  tds: number;
  salpr: number;
  traid: string;
  tottrv: string;
  stdt: string;
  edtm: string;
  org: string;
  orgcty: string;
  des: string;
  descty: string;
  retorg?: string;
  retorgcty?: string;
  retdes?: string;
  retdescty?: string;
  rettrv?: string;
  totdur: number;
  rettdur: number;
  tId: string;
  srchdt: string;
  adtcnt: number;
  chdcnt: number;
  infcnt: number;
  morflt: BontonMorFlt[];
  farcls: string;
  fartyp: string;
}

export interface BontonNextFilters {
  minp?: number;
  maxp?: number;
  ischp?: boolean;
  isqck?: boolean;
  isqckdep?: boolean;
  isqckarr?: boolean;
  isrf?: boolean;
  isnrf?: boolean;
  ishld?: boolean;
  air?: { airline_code: string; airline_name: string }[];
  stp?: number[];
  rstp?: number[];
  depairlst?: { code: string; name: string }[];
  arrairlst?: { code: string; name: string }[];
  rdepairlst?: { code: string; name: string }[];
  rarrairlst?: { code: string; name: string }[];
  deptm?: string[];
  rdeptm?: string[];
  arrtm?: string[];
  rarrtm?: string[];
  laydur?: string[];
  airstr?: string[];
  laycty?: string;
  depair?: string;
  arrair?: string;
  rdepair?: string;
  rarrair?: string;
}

export interface BontonNextRequest {
  stid: string;
  filters?: BontonNextFilters;
  skip: number;
  take: number;
  isdom: boolean;
  isret: boolean;
}

export interface BontonNextResponse {
  cnt: number;
  onwcnt: number;
  retcnt: number;
  isdom: boolean;
  iscmp: boolean;
  adt: number;
  chd: number;
  inf: number;
  flt: BontonFlightResult[];
  stid: string;
  sId?: string;
  srchdt: string;
  stdt: string;
  fltdata?: BontonFltData;
  success?: boolean;
  message?: string;
  errorCode?: any;
}

export interface BontonFareRuleRequest {
  id: string;
  sId: string;
  tId: string;
}

export interface BontonFareRuleResponse {
  success: boolean;
  message: string;
  errorCode: any;
  data: string;
}

export interface BontonFareQuoteRequest {
  id: string;
  rId: string;
  sId: string;
  owtId: string;
  rwtId: string;
}

export interface BontonFareQuoteData {
  seg: any[];
  dsg: any[];
  ffr: any[];
  adt: number;
  chd: number;
  inf: number;
  gstn: string;
  err: string;
  far: { cur: string; prpr: number; tax: number; comm: number; tds: number; slpr: number }[];
  ow: {
    islcc: boolean;
    isrf: boolean;
    sttm: string;
    entm: string;
    ttldur: number;
    stp: number;
    org: string;
    dst: string;
    ttltm: string;
    orgcty: string;
    orgapn: string;
    orgtrm: string;
    descty: string;
    desapn: string;
    destrm: string;
  };
  rw?: any;
  isr: boolean;
  isg: boolean;
  isgm: boolean;
  isp: boolean;
  ispcd: boolean;
  isrf: boolean;
  isadr: boolean;
  sdt: string;
  rdt: string;
  ddt: string;
  isd: boolean;
  isprc: boolean;
  sstm: number;
  prpr: number;
  tax: number;
  slpr: number;
  comm: number;
  tds: number;
  cur: string;
  dId: string;
  nts: { rmk: string; opcr: string; rtopcr: string; stp: any[] };
}

export interface BontonFareQuoteResponse {
  success: boolean;
  message: string;
  errorCode: any;
  data: BontonFareQuoteData;
}

export interface BontonSeatMapPax {
  pid: number;
  title: string;
  fn: string;
  ln: string;
}

export interface BontonSeatMapRequest {
  dId: string;
  pax: BontonSeatMapPax[];
}

export interface BontonSeatCell {
  sno: string;
  prc: string;
  avlt: number;
  isempty: boolean;
  seattyp: string;
  cur: string;
  code: string;
  isfree: boolean;
  crftyp: string;
  des: number;
  key: string;
  rowno: string;
  seatwt: number;
  comp: number;
  deck: number;
}

export interface BontonSeatMapResponse {
  success: boolean;
  message: string;
  errorCode: any;
  data: {
    dtl: { typ: string; trpt: string; frapc: string; toapc: string; airco: string; fltno: string; smseat: BontonSeatCell[][] }[];
    seatId: string;
    rsp?: string;
    err?: string;
  };
}

export interface BontonMealBaggageRequest {
  dId: string;
}

export interface BontonMealOption {
  des: string;
  amt: string;
  cur?: string;
  code: string;
  disnm: string;
}

export interface BontonMealBaggageResponse {
  success: boolean;
  message: string;
  errorCode: any;
  data: {
    mealId: string;
    isssr: boolean;
    dtl: { typ: string; trpt: string; frapc: string; toapc: string; mel: BontonMealOption[]; ssrl: any[]; airco?: string; fltno?: string }[];
    tid?: string;
    err?: any;
  };
}

export interface BontonWalletBalanceData {
  balance: number;
  symbol: string;
  short_code: string;
}

export interface BontonWalletBalanceResponse {
  success: boolean;
  message: string;
  errorCode: unknown;
  data: BontonWalletBalanceData;
}

/* ------------------------------------------------------------------ */
/* /flightapi/book — matches Bonton's documented schema exactly.        */
/* seatId/mealId are NOT valid top-level fields here — seat/meal codes  */
/* travel exclusively through each pax[].ssr[] entry.                   */
/* ------------------------------------------------------------------ */

export interface BontonSsrSelection {
  type: string;
  triptype: string;
  code: string;
}

export interface BontonBookPax {
  ttl: string;
  fn: string;
  ln: string;
  gender?: string;
  pxt: "Adult" | "Child" | "Infant";
  dob: string;
  pno?: string;
  panc?: string;
  pexp?: string;
  pcn?: string;
  nat: string;
  ffair?: string;
  ffno?: string;
  fdocid?: string;
  ssr?: BontonSsrSelection[];
}

export interface BontonBookRequest {
  dId: string;
  pax: BontonBookPax[];
  gstad: string;
  gstcno: string;
  gstcn: string;
  gstno: string;
  gste: string;
  isg: boolean;
  email: string;
  cno: string;
  cc: string;
}

export interface BontonBookResponse {
  success: boolean;
  message: string;
  errorCode: any;
  data: {
    status: boolean;
    code: string;
    reason?: string;
    ispf: boolean;
  };
}

export interface BontonRetrieveResponse {
  success: boolean;
  message: string;
  errorCode: any;
  data: any[];
}

export type SearchSegment = {
  origin: string;
  destination: string;
  departDate: string;
};

export type SearchInput = {
  origin?: string;
  destination?: string;
  departDate?: string;
  returnDate?: string;
  tripType?: string;
  segments?: SearchSegment[];
  cabinClass?: BontonCabinClass;
  adults?: number;
  children?: number;
  infants?: number;
  preferredAirlines?: string[];
  fareType?: BontonFareType;
  tid?: string;
};

export interface BontonAirportCombo {
  airport_code: string;
  airport_name: string;
  city: string;
  city_code: string;
  country: string;
  country_code: string;
  display_name: string;
}

export type BontonAirportComboResponse = BontonAirportCombo[];



export interface BontonCreateAmendmentPax {
  id: string;
  onm: string;   // original name, e.g. "Mr Yash Sharma"
  ttl: string;
  fnm: string;
  lnm: string;
  doc: Record<string, unknown>;
  iswhl: boolean;  // wheelchair
  isml: boolean;   // meal
  exbg: string;    // extra baggage
}

export interface BontonCreateAmendmentSeg {
  seg: string;   // segment id from initiate-amend
  oddt: string;  // old date
  nwdt: string;  // new date
  pax: BontonCreateAmendmentPax;
}

export interface BontonCreateAmendmentRequest {
  bid: string;     // booking id from initiate-amend (data.data.id)
  amtyp: string;   // one of amtyps[]
  agrmk: string;   // agent remark
  ismen: boolean;
  trseg: BontonCreateAmendmentSeg[];
}

export interface BontonCreateAmendmentData {
  status: boolean;
  msg: string;
  code: string;    // amendment reference
}

export interface BontonCreateAmendmentResponse {
  success: boolean;
  message: string;
  errorCode: unknown;
  data: BontonCreateAmendmentData;
}


// ── Accept Amendment ─────────────────────────────────────────
// Bonton: POST /amendmentapi/accept/{id}   (no request body)
export interface BontonAcceptAmendmentData {
  status: boolean;
}

export interface BontonAcceptAmendmentResponse {
  success: boolean;
  message: string;
  errorCode: unknown;
  data: BontonAcceptAmendmentData;
}

// ── Cancel Amendment ─────────────────────────────────────────
// Bonton: POST /amendmentapi/cancel   { id, rjrsn }
export interface BontonCancelAmendmentRequest {
  id: string;     // amendment id (our `referenceCode`)
  rjrsn: string;  // reject / cancel reason
}

export interface BontonCancelAmendmentData {
  status: boolean;
}

export interface BontonCancelAmendmentResponse {
  success: boolean;
  message: string;
  errorCode: unknown;
  data: BontonCancelAmendmentData;
}

// What OUR route/service accepts
export interface CancelAmendmentInput {
  referenceCode: string;
  rjrsn?: string;
}