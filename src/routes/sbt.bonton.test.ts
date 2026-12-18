// apps/backend/src/routes/sbt.bonton.test.ts
//
// Bonton (second flight supplier) end to end through the real flight routes:
// search merge, fare quote, add-ons, checkout refusals before money, async
// book → retrieve, pending → sync, failure → refund, BOOK001 → never booked
// twice, test / demo → zero Bonton calls, quote-first cancellation settled
// once, Bonton bookings kept out of TBO sync / reissue / release, and the
// switch off = today's TBO behaviour with no Bonton call at all.
//
// Bonton is simulated at the HTTP level (global fetch) with replies shaped
// exactly like its docs; every figure and id is fictional.
// Real: flights router, sbtFulfil, sbtPaymentGate, houseSbt, bonton services, models, in-memory Mongo.
// Stubbed: auth / workspace middleware (headers), TBO flight service, Razorpay, mail.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { gzipSync } from "node:zlib";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
delete process.env.TBO_ENV;
const BONTON_BASE = "http://bonton.fictional.invalid/api";
process.env.BONTON_AUTH_BASE_URL = BONTON_BASE;
process.env.BONTON_FLIGHT_BASE_URL = BONTON_BASE;
process.env.BONTON_API_KEY = "fictional-api-key";
process.env.BONTON_SECRET_KEY = "fictional-secret";
process.env.SBT_BONTON_RULES_PREFETCH = "false"; // on in its own tests only
process.env.BONTON_BOOK_WAIT_MS = "60";
process.env.BONTON_BOOK_POLL_MS = "20";

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (req: any, _res: any, next: any) => {
    const id = String(req.headers["x-test-ws"] || "");
    req.workspaceId = id;
    req.workspaceObjectId = new mongoose.Types.ObjectId(id);
    req.workspace = {
      _id: req.workspaceObjectId, status: "ACTIVE", tenantType: "CORPORATE",
      config: { features: { sbtEnabled: true, flightBookingEnabled: true, hotelBookingEnabled: true } },
    };
    next();
  },
}));
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));
vi.mock("../services/tbo.log.consolidator.js", () => ({ consolidateCertificationLogs: async () => {} }));
vi.mock("../jobs/static-data-refresh.js", () => ({
  resolveCityCodeAgainstCatalog: () => null,
  resolveCityCode: () => null,
  TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }) }) },
}));
const tbo = vi.hoisted(() => ({
  searchFlights: vi.fn(),
  getFareQuote: vi.fn(),
  getSSR: vi.fn(),
  ticketLCC: vi.fn(),
  bookFlight: vi.fn(),
  ticketFlight: vi.fn(),
  releasePNR: vi.fn(async () => ({})),
  getBookingDetails: vi.fn(async () => null),
}));
vi.mock("../services/tbo.flight.service.js", async (orig) => ({ ...(await orig<any>()), ...tbo }));
// TBO's agency balance (search gating / checkout / wallet check): never the real API.
const tboAuth = vi.hoisted(() => ({ getAgencyBalance: vi.fn() }));
vi.mock("../services/tbo.auth.service.js", async (orig) => ({ ...(await orig<any>()), ...tboAuth }));
const rzp = vi.hoisted(() => ({
  createRazorpayOrder: vi.fn(),
  fetchRazorpayPayment: vi.fn(),
  captureRazorpayPayment: vi.fn(),
  refundRazorpayPayment: vi.fn(),
}));
vi.mock("../services/sbtRazorpay.js", async (orig) => ({ ...(await orig<any>()), ...rzp }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn(async () => ({})) }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: mail.sendMail }));
vi.mock("../utils/companySettings.js", async (orig) => ({
  ...(await orig<any>()),
  getCompanySettings: async () => ({ opsEmail: "ops@test", supportEmail: "support@test", accountManagerEmail: "" }),
}));

/* ───────────── simulated Bonton (HTTP), replies shaped like the docs ───────────── */
type Reply = { status?: number; json?: unknown; raw?: Buffer; stream?: (signal?: AbortSignal) => ReadableStream };
const ok = (data: unknown) => ({ success: true, message: "Success", errorCode: null, data });
const fail = (errorCode: string, message = "Failed") => ({ success: false, message, errorCode, data: null });
const bontonCalls: Array<{ path: string; method: string; body?: any; headers: Record<string, string> }> = [];
let handlers: Record<string, (body: any) => Reply | Promise<Reply>> = {};
const realFetch = globalThis.fetch;
vi.stubGlobal("fetch", async (url: any, init: any = {}) => {
  const u = String(url);
  if (!u.startsWith(BONTON_BASE)) return realFetch(url, init);
  const path = u.slice(BONTON_BASE.length);
  const body = init.body ? JSON.parse(init.body) : undefined;
  const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  bontonCalls.push({ path, method: init.method, body, headers });
  if (path === "/auth/v2/auth") {
    return new Response(JSON.stringify({ status: true, token: "fictional-token", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }));
  }
  const key = Object.keys(handlers).find((k) => path === k || path.startsWith(`${k}/`));
  if (!key) return new Response(JSON.stringify(null), { status: 404 });
  // Like the real fetch: an aborted request ends at once.
  const r = await Promise.race([handlers[key](body), new Promise<never>((_, no) =>
    init.signal?.addEventListener("abort", () => no(Object.assign(new Error("aborted"), { name: "AbortError" }))))]);
  if (r.stream) return new Response(r.stream(init.signal) as any, { status: 200 });
  return new Response((r.raw ?? JSON.stringify(r.json ?? null)) as any, { status: r.status ?? 200 });
});
const supplierCalls = () => bontonCalls.filter((c) => c.path !== "/auth/v2/auth");
const callsTo = (p: string) => bontonCalls.filter((c) => c.path === p || c.path.startsWith(`${p}/`));

const FLT = {
  fltseg: [{
    adtbag: "15", adtcbag: "7", cabcls: "ECONOMY", trpin: "1", segin: "0", airco: "ZZ", airna: "Example Air", fltno: "101",
    farcls: "SAVER", opcar: "ZZ", seatavl: 9, orgapco: "DEL", orgapna: "Delhi Intl", orgctco: "DEL", orgctna: "Delhi",
    deptm: "2027-02-10T06:00:00", desapco: "BOM", desapna: "Mumbai Intl", desctco: "BOM", desctna: "Mumbai",
    arrtm: "2027-02-10T08:10:00", dur: "02h 10m", durtj: 130, isrf: true, isreturn: false, stopov: false,
  }],
  id: "FX-FLIGHT-0001", islcc: true, isrf: true, cur: "INR", isdom: true,
  purpr: 4800.0, tax: 700.0, salpr: 5000.0, stdt: "2027-02-10T06:00:00", tId: "FX-TRACE-0001",
};
const QUOTE = {
  seg: [{
    adtbag: "15", adtcbg: "7", cbcls: "ECONOMY", trpin: 1, segin: 0, airco: "ZZ", airnm: "Example Air", fltno: "101", frcls: "SAVER",
    opcr: "ZZ", orgapc: "DEL", orgapn: "Delhi Intl", orgctc: "DEL", orgctn: "Delhi", orgcoc: "IN", deptm: "2027-02-10T06:00:00",
    desapc: "BOM", desapn: "Mumbai Intl", desctc: "BOM", desctn: "Mumbai", descoc: "IN", arrtm: "2027-02-10T08:10:00",
    ttldur: "02h 10m", ttldurtj: 130, lcc: true, isrf: true, stov: false, isr: false,
  }],
  adt: 1, chd: 0, inf: 0, err: "", far: [{ cur: "INR", prpr: 4800.0, tax: 700.0, slpr: 5000.0 }], ow: { islcc: true, isrf: true },
  isr: false, isg: false, isgm: false, isp: false, ispcd: false, isrf: true, isadr: false, isd: true, isprc: false,
  sstm: 29, prpr: 4800.0, tax: 700.0, slpr: 5000.0, cur: "INR", dId: "FX-DETAIL-0001",
};
const MEALS = { mealId: "FX-MEAL", isssr: true, dtl: [
  { typ: "Meal", trpt: "Oneway", frapc: "DEL", toapc: "BOM", mel: [{ des: "Veg Meal", amt: "350", cur: "INR", code: "FX-M1|FX-MEAL", disnm: "Veg Meal" }], ssrl: [] },
] };
const retrieved = (status: string, pnr = "ZZ9K1Q") => ok([{
  id: "FX-BOOKING-ID", brn: "FLT-FX-000123", pnr, gdsPnr: pnr, status, stxt: `Booking ${status}`, fartyp: "Refundable",
  segs: [{ id: "FX-SEG-1", orgcty: "Delhi", orgapc: "DEL", dstcty: "Mumbai", dstapc: "BOM", airnm: "Example Air", aircd: "ZZ", fltno: "101",
    trvtm: 130, dptm: "2027-02-10T06:00:00", artm: "2027-02-10T08:10:00" }],
  trv: [{ id: "FX-TRV-1", fnm: "Asha", lnm: "Verma", pfx: "Ms", tno: status === "Confirmed" ? "ZZ-TKT-001" : "", pxt: "Adult" }],
  prcd: { np: 4800 },
}]);

let bookingStatus = "Confirmed";
function bontonHappy() {
  bookingStatus = "Confirmed";
  handlers = {
    "/flightapi/search": () => ({ raw: gzipSync(Buffer.from([
      JSON.stringify({ org: "DEL", dst: "BOM", iscmp: false, flt: [], sId: "FX-SEARCH-1", stid: "fx-stid" }),
      "",
      JSON.stringify({ org: "DEL", dst: "BOM", iscmp: true, flt: [FLT], sId: "FX-SEARCH-1", stid: "fx-stid" }),
    ].join("\n"))) }),
    "/flightapi/fare-quote": () => ({ json: ok(QUOTE) }),
    "/flightapi/ssr-meal-baggage": () => ({ json: ok(MEALS) }),
    "/flightapi/getWalletBalance": () => ({ json: ok({ balance: 500000, currency: "INR" }) }),
    "/flightapi/book": () => ({ json: ok({ status: true, code: "FX-BOOK-CODE", reason: "", ispf: false }) }),
    "/flightapi/retrieve": () => ({ json: retrieved(bookingStatus) }),
  };
}

const { default: flightsRouter } = await import("./sbt.flights.js");
const { sbtLogger } = await import("../utils/logger.js");
const { clearBontonToken } = await import("../services/bonton/bontonClient.js");
const { runBontonSync } = await import("../services/bonton/bontonSync.js");
const { runTboStatusSync } = await import("../services/sbtFlightTboSync.js");
const { sweepPendingFlightCancellations } = await import("../services/sbtFlightCancel.js");
const { sbtLinkPricing, mapSbtToManualBooking } = await import("../services/sbtManualLink.js");
const { ticketBookingOf } = await import("../services/sbtTicket.js");
const { default: walletRouter } = await import("./sbt.wallet.js");
const { supplierBalance, resetSupplierBalanceCache, tboSpendable, tboBalanceGateOn } = await import("../services/supplierBalance.js");
const { tboBalanceRefusal } = await import("../services/sbtFulfil.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);
app.use("/api/sbt/wallet", walletRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = "69679a7628330a58d29f2254";
const CUSTOMER = oid();
const CUST_WS = oid();
const OTHER_WS = oid(); // a customer workspace with Bonton off
const OTHER_CUSTOMER = oid();
const EMP = oid();
const EMP2 = oid();
const HOUSE_TEST = oid();
const DEMO = oid();

type Who = { user: mongoose.Types.ObjectId; ws: string; roles?: string[]; demo?: boolean };
const WHO = {
  employee: { user: EMP, ws: String(CUST_WS), roles: ["CUSTOMER"] },
  outsider: { user: EMP2, ws: String(OTHER_WS), roles: ["CUSTOMER"] },
  houseTest: { user: HOUSE_TEST, ws: HOUSE, roles: ["EMPLOYEE"] },
  demo: { user: DEMO, ws: String(CUST_WS), roles: ["CUSTOMER"], demo: true },
} satisfies Record<string, Who>;
const as = (r: request.Test, w: Who) =>
  r.set("x-test-user", JSON.stringify({
    _id: String(w.user), id: String(w.user), sub: String(w.user), email: `${w.user}@test`, roles: w.roles || ["CUSTOMER"],
    ...(w.demo ? { isDemoUser: true } : {}),
  })).set("x-test-ws", w.ws);
const used = async (ws: string | mongoose.Types.ObjectId) =>
  ((await col("customerworkspaces").findOne({ _id: new mongoose.Types.ObjectId(String(ws)) })) as any).sbtOfficialBooking.used;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-bonton-test"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
  await mongoose.model("SBTBontonOffer").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); vi.unstubAllGlobals(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtpayments", "sbtssrsnapshots", "sbtbookings", "sbt_bonton_offers",
    "sbtwalletledgers", "sbtrequests", "travelbookings", "userpermissions", "sbtconfigs"]) {
    await col(c).deleteMany({});
  }
  const house = new mongoose.Types.ObjectId(HOUSE);
  await col("users").insertMany([
    { _id: EMP, email: "asha@cust.test", customerId: CUSTOMER, sbtEnabled: true, sbtRole: null, roles: ["CUSTOMER"] },
    { _id: EMP2, email: "ravi@other.test", customerId: OTHER_CUSTOMER, sbtEnabled: true, sbtRole: null, roles: ["CUSTOMER"] },
    { _id: HOUSE_TEST, email: "t@plumtrips.test", sbtEnabled: true, workspaceId: house, roles: ["EMPLOYEE"] },
    { _id: DEMO, email: "demo@cust.test", customerId: CUSTOMER, sbtEnabled: true, roles: ["CUSTOMER"] },
  ] as any[]);
  // Bonton ON for CUST_WS and HOUSE only; OTHER_WS has no setting at all.
  await col("customerworkspaces").insertMany([
    { _id: house, flightSuppliers: { TBO: true, BONTON: true }, status: "ACTIVE", customerId: oid(), sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
    { _id: CUST_WS, flightSuppliers: { TBO: true, BONTON: true }, status: "ACTIVE", customerId: CUSTOMER, sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
    { _id: OTHER_WS, status: "ACTIVE", customerId: OTHER_CUSTOMER, sbtOfficialBooking: { enabled: true, creditLimit: 10000000, used: 0 } },
  ] as any[]);
  for (const m of [...Object.values(tbo), ...Object.values(rzp), ...Object.values(tboAuth), mail.sendMail]) (m as any).mockReset();
  resetSupplierBalanceCache();
  // TBO balance checks stay off unless a test configures TBO credentials AND
  // turns the gate on (SBT_TBO_BALANCE_GATE=true).
  delete process.env.TBO_UserName;
  delete process.env.TBO_Password;
  delete process.env.SBT_TBO_BALANCE_GATE;
  delete process.env.BONTON_SEARCH_GRACE_MS;
  delete process.env.SBT_BONTON_PG_CHARGE_PCT;
  delete process.env.TBO_BALANCE_BUFFER;
  delete process.env.BONTON_FLOAT_BUFFER;
  tbo.releasePNR.mockResolvedValue({});
  tbo.getBookingDetails.mockResolvedValue(null);
  mail.sendMail.mockResolvedValue({});
  // TBO: one domestic one-way result (a different flight from Bonton's).
  tbo.searchFlights.mockImplementation(async () => ({ Response: { ResponseStatus: 1, TraceId: "T-TBO-1", Results: [[{
    ResultIndex: "OB", IsLCC: true, IsRefundable: true,
    Fare: { PublishedFare: 7000, OfferedFare: 6500, BaseFare: 6000, Tax: 1000, Currency: "INR" },
    Segments: [[{ Airline: { AirlineCode: "YY", FlightNumber: "202" }, Origin: { Airport: { AirportCode: "DEL" }, DepTime: "2027-02-10T09:00:00" },
      Destination: { Airport: { AirportCode: "BOM" }, ArrTime: "2027-02-10T11:00:00" } }]],
  }]] } }));
  bontonCalls.length = 0;
  clearBontonToken();
  bontonHappy();
  process.env.SBT_BONTON_ENABLED = "true";
});

/* ── the booking pages' calls ── */
const SEARCH = { JourneyType: 1, origin: "DEL", destination: "BOM", departDate: "2027-02-10", adults: 1, children: 0, infants: 0, cabinClass: 2 };
const search = (w: Who) => as(request(app).post("/api/sbt/flights/search"), w).send(SEARCH);
const bontonResult = (r: request.Response) => (r.body.Response.Results[0] as any[]).find((x) => String(x.ResultIndex).startsWith("X2~"));

async function quoteBonton(w: Who) {
  const s = await search(w);
  expect(s.status).toBe(200);
  const res = bontonResult(s);
  expect(res).toBeTruthy();
  const fq = await as(request(app).post("/api/sbt/flights/farequote"), w).send({ TraceId: s.body.Response.TraceId, ResultIndex: res.ResultIndex });
  expect(fq.status).toBe(200);
  const ssr = await as(request(app).post("/api/sbt/flights/ssr"), w).send({ TraceId: s.body.Response.TraceId, ResultIndex: res.ResultIndex });
  expect(ssr.status).toBe(200);
  return { traceId: s.body.Response.TraceId as string, ri: res.ResultIndex as string, quoteId: fq.body.Response.Results.quoteId as string, fq, ssr, search: s };
}
const PAX = (extra: Record<string, unknown> = {}) => [{
  Title: "Ms", FirstName: "Asha", LastName: "Verma", PaxType: 1, IsLeadPax: true, Gender: 2,
  Email: "asha@cust.test", ContactNo: "9000000001", ...extra,
}];
async function checkout(w: Who, q: { traceId: string; ri: string; quoteId: string }, pax = PAX()) {
  return as(request(app).post("/api/sbt/flights/checkout"), w).send({
    kind: "FLIGHT_LCC", mode: "official", quoteIds: [q.quoteId],
    request: { TraceId: q.traceId, ResultIndex: q.ri, Passengers: pax, isLCC: true },
    save: {
      origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
      departureTime: "2027-02-10T06:00:00", arrivalTime: "2027-02-10T08:10:00",
      airlineCode: "ZZ", airlineName: "Example Air", flightNumber: "101", baseFare: 1, taxes: 0, totalFare: 1, extras: 0,
      passengers: [{ firstName: "Asha", lastName: "Verma", paxType: "adult", isLead: true }],
    },
  });
}
const bookings = async () => (await col("sbtbookings").find({}).toArray()) as any[];
const rows = async () => (await col("sbtpayments").find({}).toArray()) as any[];

/* ═════════════════════════ switch ═════════════════════════ */

describe("kill switch: off = today's TBO behaviour, zero Bonton calls", () => {
  it("SBT_BONTON_ENABLED off: TBO results only, no Bonton call (token included)", async () => {
    process.env.SBT_BONTON_ENABLED = "false";
    const s = await search(WHO.employee);
    expect(s.status).toBe(200);
    expect(s.body.Response.Results[0].map((x: any) => x.ResultIndex)).toEqual(["OB"]);
    expect(bontonCalls).toHaveLength(0);
  });

  it("off: a Bonton result index is refused before any call", async () => {
    process.env.SBT_BONTON_ENABLED = "false";
    const fq = await as(request(app).post("/api/sbt/flights/farequote"), WHO.employee).send({ TraceId: "T", ResultIndex: "X2~abc" });
    expect(fq.status).toBe(410);
    expect(bontonCalls).toHaveLength(0);
  });

  it("on, but the workspace has no Bonton setting: zero Bonton calls", async () => {
    const s = await search(WHO.outsider);
    expect(s.body.Response.Results[0].map((x: any) => x.ResultIndex)).toEqual(["OB"]);
    expect(bontonCalls).toHaveLength(0);
  });

  it("demo users never reach Bonton", async () => {
    const s = await search(WHO.demo);
    expect(s.status).toBe(200);
    expect(bontonCalls).toHaveLength(0);
  });
});

/* ═════════════════════════ search + quote ═════════════════════════ */

describe("search and fare quote", () => {
  it("Bonton results join TBO's list; customers see the selling fare only — no supplier name, ids or net", async () => {
    const s = await search(WHO.employee);
    const list = s.body.Response.Results[0];
    expect(list).toHaveLength(2);
    const b = bontonResult(s);
    const text = JSON.stringify(s.body);
    expect(text).not.toMatch(/bonton/i);
    expect(text).not.toMatch(/FX-FLIGHT|FX-TRACE|FX-SEARCH|fx-stid/);
    expect(b.Fare.PublishedFare).toBeGreaterThanOrEqual(5000);
    expect(b.Fare.OfferedFare).not.toBe(4800); // our cost (Bonton's purchase price) never reaches the page
    expect(text).not.toMatch(/4800/);
    expect(await col("sbt_bonton_offers").countDocuments()).toBe(1);
  });

  it("TBO down: Bonton's results alone", async () => {
    tbo.searchFlights.mockRejectedValueOnce(new Error("TBO down"));
    const s = await search(WHO.employee);
    expect(s.status).toBe(200);
    expect(s.body.Response.Results[0]).toHaveLength(1);
    expect(s.body.Response.TraceId).toMatch(/^X2T-/);
  });

  it("Bonton down: TBO's results alone, the page never breaks", async () => {
    handlers["/flightapi/search"] = () => ({ status: 500, json: fail("SYS001") });
    const s = await search(WHO.employee);
    expect(s.status).toBe(200);
    expect(s.body.Response.Results[0].map((x: any) => x.ResultIndex)).toEqual(["OB"]);
  });

  it("fare quote: quote stored server-side (provider, dId), same margin as TBO, meals priced, no seat map", async () => {
    const q = await quoteBonton(WHO.employee);
    const quote = (await col("sbtquotes").findOne({ quoteId: q.quoteId })) as any;
    expect(quote).toMatchObject({ provider: "BONTON", bontonDId: "FX-DETAIL-0001", serverNetFare: 4800 });
    expect(quote.sellingFare).toBeGreaterThanOrEqual(5000);
    expect(q.fq.body.Response.Results.Fare.PublishedFare).toBe(quote.sellingFare);
    expect(JSON.stringify(q.fq.body)).not.toMatch(/bonton|FX-DETAIL/i);
    expect(q.ssr.body.Response.MealDynamic[0][0]).toMatchObject({ Code: "FX-M1|FX-MEAL", Price: 350 });
    expect(q.ssr.body.Response.SeatDynamic).toEqual([]);
  });

  it("fare rules: charges sent as flat rules, kept per fare, no supplier name; a failure is flagged and asked again", async () => {
    const rulesOf = async (ri: string) => as(request(app).post("/api/sbt/flights/farerule"), WHO.employee).send({ ResultIndex: ri });
    const ri = bontonResult(await search(WHO.employee)).ResultIndex;
    handlers["/flightapi/fare-rules"] = () => ({ json: fail("RULE001", "Failed") });
    const bad = await rulesOf(ri);
    expect(bad.status).toBe(200);
    expect(bad.body.Response).toMatchObject({ RulesUnavailable: true, MiniFareRules: [] });

    const row = (a: string, b: string) => `<tr><td>${a}</td><td>${b}</td></tr>`;
    handlers["/flightapi/fare-rules"] = () => ({ json: ok(`<p>Bonton Holidays rules</p><table><tr><td>Cancellation</td></tr>${row("Cancel before hours: 24HRS", "4360")}</table>`) });
    bontonCalls.length = 0;
    const [one, two] = await Promise.all([rulesOf(ri), rulesOf(ri)]);
    const again = await rulesOf(ri);
    for (const r of [one, two, again]) {
      expect(r.body.Response.RulesUnavailable).toBeUndefined();
      expect(r.body.Response.MiniFareRules).toEqual([[{ JourneyPoints: "DEL-BOM", Type: "Cancellation", From: "24", To: "", Unit: "Hours", Details: "INR 4,360" }]]);
      expect(JSON.stringify(r.body)).not.toMatch(/bonton/i);
    }
    expect(callsTo("/flightapi/fare-rules").length).toBeLessThanOrEqual(2); // kept after the first reply
  });

  it("fare rules with no charge named are kept too; only Retry asks again", async () => {
    const ask = async (ri: string, retry = false) => as(request(app).post("/api/sbt/flights/farerule"), WHO.employee).send({ ResultIndex: ri, ...(retry ? { retry } : {}) });
    const ri = bontonResult(await search(WHO.employee)).ResultIndex;
    handlers["/flightapi/fare-rules"] = () => ({ json: ok("<p>Connect us for charges</p>") });
    bontonCalls.length = 0;
    for (let i = 0; i < 2; i++) expect((await ask(ri)).body.Response.MiniFareRules).toEqual([]);
    expect(callsTo("/flightapi/fare-rules")).toHaveLength(1);
    await ask(ri, true);
    expect(callsTo("/flightapi/fare-rules")).toHaveLength(2);
  });

  describe("fare rules read ahead of the pop-up", () => {
    const RULES_HTML = "<table><tr><td>Cancellation</td></tr><tr><td>Cancel before hours: 24HRS</td><td>4360</td></tr></table>";
    const fares = (n: number) => Array.from({ length: n }, (_, i) => ({ ...FLT, id: `FX-P${i}`, purpr: 9000 - i * 100, salpr: 9200 - i * 100,
      fltseg: [{ ...FLT.fltseg[0], fltno: String(500 + i), airco: i % 2 ? "ZZ" : "YY" }] }));
    const sendFares = (n: number) => { handlers["/flightapi/search"] = () => ({ raw: gzipSync(Buffer.from(JSON.stringify({ iscmp: true, flt: fares(n), sId: "FX-SEARCH-1", stid: "" }))) }); };
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let info: any;
    const lines = (m: string) => info.mock.calls.filter((c: any[]) => c[0] === m).map((c: any[]) => c[1]);
    const summary = () => vi.waitFor(() => { const l = lines("[bonton] fare rules prefetched"); expect(l.length).toBeGreaterThan(0); return l; }, { timeout: 5000 });
    beforeEach(() => { process.env.SBT_BONTON_RULES_PREFETCH = "true"; process.env.BONTON_RULES_CONCURRENCY = "3"; info = vi.spyOn(sbtLogger, "info"); });
    afterEach(() => { process.env.SBT_BONTON_RULES_PREFETCH = "false"; info.mockRestore(); });

    it("cheapest first, few at a time, search not held up; the pop-up then reads the kept rules", async () => {
      sendFares(6);
      let now = 0, most = 0;
      handlers["/flightapi/fare-rules"] = async () => { most = Math.max(most, ++now); await pause(40); now--; return { json: ok(RULES_HTML) }; };
      const s = await search(WHO.employee);
      expect(callsTo("/flightapi/fare-rules").length).toBeLessThan(6);
      const [line] = await summary();
      expect(line).toMatchObject({ route: "DEL-BOM", fares: 6, calls: 6, read: 6, failed: 0, skipped: 0, byAirline: { YY: { calls: 3 }, ZZ: { calls: 3 } } });
      expect(line.maxMs).toBeGreaterThanOrEqual(line.avgMs);
      expect(most).toBe(2);
      const order = callsTo("/flightapi/fare-rules").map((c) => c.body.id);
      expect(order.slice(0, 2).sort()).toEqual(["FX-P4", "FX-P5"]);
      expect(order.slice(-2).sort()).toEqual(["FX-P0", "FX-P1"]);

      bontonCalls.length = 0;
      const r = await as(request(app).post("/api/sbt/flights/farerule"), WHO.employee).send({ ResultIndex: bontonResult(s).ResultIndex });
      expect(r.body.Response.MiniFareRules[0][0].Details).toBe("INR 4,360");
      expect(callsTo("/flightapi/fare-rules")).toHaveLength(0);
      expect(lines("[bonton] fare rules asked by a page")[0]).toMatchObject({ ready: true, outcome: "read", searchAsked: 1, searchReady: 1 });
      expect(JSON.stringify(info.mock.calls.filter((c: any[]) => /fare rules/.test(c[0])))).not.toContain(String(EMP));
    });

    it("an opened pop-up goes to the front, within the limit, and no fare is asked for twice", async () => {
      sendFares(10); // cheapest first: FX-P9 … FX-P0
      let now = 0, most = 0;
      handlers["/flightapi/fare-rules"] = async () => { most = Math.max(most, ++now); await pause(150); now--; return { json: ok(RULES_HTML) }; };
      const s = await search(WHO.employee);
      const ids = () => callsTo("/flightapi/fare-rules").map((c) => c.body.id);
      await vi.waitFor(() => expect(ids()).toHaveLength(2)); // the background leaves one of the 3 places free
      const riOf = (i: number) => s.body.Response.Results[0].find((f: any) => f.Segments[0][0].Airline.FlightNumber === String(500 + i)).ResultIndex;
      // The two dearest (last in the background), one of them twice, and one already under way.
      const open = [0, 1, 0, 9].map((i) => as(request(app).post("/api/sbt/flights/farerule"), WHO.employee).send({ ResultIndex: riOf(i) }).then((r) => r));
      for (const r of await Promise.all(open)) expect(r.body.Response.MiniFareRules).toHaveLength(1);
      expect(ids().slice(0, 4).sort()).toEqual(["FX-P0", "FX-P1", "FX-P8", "FX-P9"]);
      const [line] = await summary();
      expect(line).toMatchObject({ fares: 10, calls: 8, byPage: 2, skipped: 0 });
      expect(ids().sort()).toEqual(Array.from({ length: 10 }, (_, i) => `FX-P${i}`));
      expect(most).toBe(3);
    });

    it("a newer search by the same user ends the older one's", async () => {
      sendFares(6);
      handlers["/flightapi/fare-rules"] = async () => { await pause(120); return { json: ok(RULES_HTML) }; };
      await search(WHO.employee);
      await search(WHO.employee);
      await vi.waitFor(() => expect(lines("[bonton] fare rules prefetched")).toHaveLength(2), { timeout: 5000 });
      const all = lines("[bonton] fare rules prefetched");
      expect(all.find((l: any) => l.stopped === "newer_search").skipped).toBeGreaterThan(0);
      expect(all.find((l: any) => !l.stopped).read).toBe(6);
    });

    it("Bonton failing: the prefetch gives up early, the search is untouched", async () => {
      sendFares(10);
      handlers["/flightapi/fare-rules"] = () => ({ json: fail("RULE001") });
      expect((await search(WHO.employee)).status).toBe(200);
      const [line] = await summary();
      expect(line).toMatchObject({ stopped: "failures", read: 0, failures: { RULE001: line.failed } });
      expect(line.failed).toBeLessThanOrEqual(4);
    });

    it("switched off: no rules call", async () => {
      process.env.SBT_BONTON_RULES_PREFETCH = "false";
      await search(WHO.employee);
      await pause(50);
      expect(callsTo("/flightapi/fare-rules")).toHaveLength(0);
    });
  });

  it("QUOTE001 (fare gone) → 410, nothing stored", async () => {
    const s = await search(WHO.employee);
    handlers["/flightapi/fare-quote"] = () => ({ json: fail("QUOTE001", "Fare not available") });
    const fq = await as(request(app).post("/api/sbt/flights/farequote"), WHO.employee).send({ TraceId: s.body.Response.TraceId, ResultIndex: bontonResult(s).ResultIndex });
    expect(fq.status).toBe(410);
    expect(await col("sbtquotes").countDocuments()).toBe(0);
  });

  describe("price check refused by Bonton (seen live 16–18 Dec 2026)", () => {
    const quoteRefused = async (reply: () => any) => {
      const s = await search(WHO.employee);
      handlers["/flightapi/fare-quote"] = reply;
      const warn = vi.spyOn(sbtLogger, "warn");
      const fq = await as(request(app).post("/api/sbt/flights/farequote"), WHO.employee).send({ TraceId: s.body.Response.TraceId, ResultIndex: bontonResult(s).ResultIndex });
      const line: any = warn.mock.calls.filter((c: any[]) => c[0] === "[bonton] fare-quote refused").pop()?.[1];
      warn.mockRestore();
      return { fq, line };
    };
    const refusedOffers = () => col("sbt_bonton_offers").countDocuments({ "quoteRefused.at": { $exists: true } });
    afterEach(() => { delete process.env.BONTON_REFUSED_HIDE_MIN; delete process.env.BONTON_READ_TIMEOUT_MS; });

    it("\"Response from provider is null\" → choose another flight (503), not \"search again\"; the log names the fare", async () => {
      const { fq, line } = await quoteRefused(() => ({ json: ok({ ...QUOTE, err: "Response from provider is null", dId: "" }) }));
      expect(fq.status).toBe(503);
      expect(fq.body.code).toBe("FARE_UNAVAILABLE");
      expect(line).toMatchObject({
        code: "SUP001", supplierCode: "", err: "Response from provider is null",
        airline: "ZZ", flight: "ZZ 101", fareClass: "SAVER", route: "DEL-BOM", seats: 1,
        lcc: true, refundable: true, searchComplete: true, fromNext: false, quotedBefore: false,
      });
      expect(line.sinceSearchSec).toBeGreaterThanOrEqual(0);
      // No supplier ids in the log.
      expect(JSON.stringify(line)).not.toMatch(/FX-(FLIGHT|SEARCH|TRACE)/);
      expect(await refusedOffers()).toBe(1);
      expect(await col("sbtquotes").countDocuments()).toBe(0);
    });

    it("the same text under Bonton's own QUOTE001 is still a supplier error; Bonton's code is logged", async () => {
      const { fq, line } = await quoteRefused(() => ({ json: fail("QUOTE001", "Response from provider is null") }));
      expect(fq.status).toBe(503);
      expect(line).toMatchObject({ code: "SUP001", supplierCode: "QUOTE001" });
    });

    it("\"Fare Sold Out\" / class not available → fare gone (410)", async () => {
      const sold = await quoteRefused(() => ({ json: ok({ ...QUOTE, err: "Fare Sold Out", dId: "" }) }));
      expect(sold.fq.status).toBe(410);
      expect(sold.line.code).toBe("QUOTE001");
      process.env.BONTON_REFUSED_HIDE_MIN = "0"; // the sold-out fare would be left out of the next search
      const cls = await quoteRefused(() => ({ json: ok({ ...QUOTE, err: "Your reprice request failed due to non-availability of your requested flight or class.  Please search again to get the updated fare...   ", dId: "" }) }));
      expect(cls.fq.status).toBe(410);
    });

    it("a refused fare is left out of the next searches (same seats), and comes back when the window is 0", async () => {
      await quoteRefused(() => ({ json: ok({ ...QUOTE, err: "Fare Sold Out", dId: "" }) }));
      const info = vi.spyOn(sbtLogger, "info");
      const again = await search(WHO.employee);
      const line: any = info.mock.calls.filter((c: any[]) => c[0] === "[bonton] search" || c[0] === "[bonton] search: no flights").pop()?.[1];
      info.mockRestore();
      expect(bontonResult(again)).toBeUndefined();
      expect(line.hiddenRefused).toBe(1);
      // Another seat count is another product.
      const two = await as(request(app).post("/api/sbt/flights/search"), WHO.employee).send({ ...SEARCH, adults: 2 });
      expect(bontonResult(two)).toBeTruthy();
      process.env.BONTON_REFUSED_HIDE_MIN = "0";
      expect(bontonResult(await search(WHO.employee))).toBeTruthy();
    });

    it("a timeout is not a refusal: the fare is not hidden", async () => {
      process.env.BONTON_READ_TIMEOUT_MS = "50";
      const { fq, line } = await quoteRefused(async () => { await new Promise((r) => setTimeout(r, 300)); return { json: ok(QUOTE) }; });
      expect(fq.status).toBe(503);
      expect(line.code).toBe("TIMEOUT");
      expect(await refusedOffers()).toBe(0);
      delete process.env.BONTON_READ_TIMEOUT_MS;
      expect(bontonResult(await search(WHO.employee))).toBeTruthy();
    });
  });

  it("another user's result index is refused (offers are per user)", async () => {
    const s = await search(WHO.employee);
    bontonCalls.length = 0;
    const fq = await as(request(app).post("/api/sbt/flights/farequote"), { ...WHO.employee, user: oid() }).send({ TraceId: "T", ResultIndex: bontonResult(s).ResultIndex });
    expect([403, 410]).toContain(fq.status);
    expect(callsTo("/flightapi/fare-quote")).toHaveLength(0);
  });

  it("direct /book and /ticket-lcc refuse Bonton results (checkout only)", async () => {
    const r = await as(request(app).post("/api/sbt/flights/ticket-lcc"), WHO.employee).send({ ResultIndex: "X2~abc", TraceId: "T" });
    expect([400, 403]).toContain(r.status);
    expect(callsTo("/flightapi/book")).toHaveLength(0);
  });
});

/* ═════════════════════════ checkout + fulfil ═════════════════════════ */

describe("checkout and booking", () => {
  it("confirmed: one async book, retrieve → TICKETED; supplier hidden from the customer; MB cost = Bonton net", async () => {
    const q = await quoteBonton(WHO.employee);
    const r = await checkout(WHO.employee, q, PAX({ MealDynamic: [{ Code: "FX-M1|FX-MEAL", Price: 350, Origin: "DEL", Destination: "BOM" }] }));
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    const books = callsTo("/flightapi/book");
    expect(books).toHaveLength(1);
    expect(books[0].headers["x-async-booking"]).toBe("true");
    expect(books[0].body).toMatchObject({ dId: "FX-DETAIL-0001", email: "asha@cust.test", cno: "9000000001" });
    expect(books[0].body.pax[0]).toMatchObject({ fn: "Asha", ln: "Verma", pxt: "Adult" });
    expect(books[0].body.pax[0].ssr).toEqual([expect.objectContaining({ type: "Meal", code: "FX-M1|FX-MEAL" })]);
    expect(tbo.ticketLCC).not.toHaveBeenCalled();

    const [b] = await bookings();
    expect(b).toMatchObject({ provider: "BONTON", pnr: "ZZ9K1Q", bookingId: "FLT-FX-000123", ticketingStatus: "TICKETED", extras: 350 });
    expect(b.bonton.bookingCode).toBe("FX-BOOK-CODE");
    const quote = (await col("sbtquotes").findOne({ quoteId: q.quoteId })) as any;
    expect(b.totalFare).toBe(quote.sellingFare + 350);
    expect(await used(CUST_WS)).toBe(quote.sellingFare + 350);

    // Customer views: no supplier name, no encrypted codes, no cost.
    const list = await as(request(app).get("/api/sbt/flights/bookings"), WHO.employee);
    const one = await as(request(app).get(`/api/sbt/flights/bookings/${b._id}`), WHO.employee);
    for (const body of [list.body, one.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toMatch(/bonton/i);
      expect(text).not.toMatch(/FX-BOOK-CODE|FX-DETAIL/);
      expect(text).not.toMatch(/"OfferedFare"|"netAmount"/);
    }
    expect(one.body.booking.cancelFlow).toBe("QUOTE");
    expect(one.body.booking.onlineReissueAllowed).toBe(false);

    // Manual Booking link: supplier Bonton, cost = Bonton's fare + add-ons.
    expect(sbtLinkPricing(b)).toMatchObject({ actualPrice: 4800 + 350, basis: "SUPPLIER_NET" });
    const mb = mapSbtToManualBooking("SBTBooking", b, { customerId: String(CUSTOMER), user: null, via: "AUTO" });
    expect(mb.supplierName).toBe("Bonton");

    // v3 e-ticket reads the booking.
    const t = ticketBookingOf(b);
    expect(t).toMatchObject({ pnr: "ZZ9K1Q", airlineCode: "ZZ", flightNumber: "101", refundable: true });
  });

  it("the GST sent to Bonton is kept on the booking", async () => {
    const q = await quoteBonton(WHO.employee);
    const gst = { GSTNumber: "07AAHCM5991L1ZS", GSTCompanyName: "Kestrel Labs", GSTCompanyAddress: "New Delhi", GSTCompanyContactNumber: "9810000001", GSTCompanyEmail: "ap@cust.test" };
    expect((await checkout(WHO.employee, q, PAX(gst))).body.status).toBe("TICKETED");
    expect(callsTo("/flightapi/book")[0].body).toMatchObject({ gstno: gst.GSTNumber, gstcn: "Kestrel Labs", gstad: "New Delhi" });
    expect((await bookings())[0].supplierGst).toEqual({ gstin: gst.GSTNumber, companyName: "Kestrel Labs", address: "New Delhi", phone: "9810000001", email: "ap@cust.test" });
  });

  it("still pending after the wait: charged once, no refund, SUPPLIER_PENDING; the sync confirms it later", async () => {
    bookingStatus = "In Process";
    const q = await quoteBonton(WHO.employee);
    const r = await checkout(WHO.employee, q);
    expect(r.body.status).toBe("SUPPLIER_PENDING");
    expect(r.body.message).toMatch(/airline is confirming/);
    const [b] = await bookings();
    expect(b).toMatchObject({ provider: "BONTON", pnr: "PENDING", ticketingStatus: "PENDING" });
    const charged = await used(CUST_WS);
    expect(charged).toBeGreaterThan(0);
    expect(callsTo("/flightapi/book")).toHaveLength(1);

    bookingStatus = "Confirmed";
    await col("sbtbookings").updateOne({ _id: b._id }, { $set: { "bonton.sync.nextCheckAt": new Date(0) } });
    const tally = await runBontonSync({ now: new Date() });
    expect(tally["pending:CONFIRMED"]).toBe(1);
    const [after] = await bookings();
    expect(after).toMatchObject({ pnr: "ZZ9K1Q", ticketingStatus: "TICKETED", status: "CONFIRMED", bookingId: "FLT-FX-000123" });
    expect((await rows())[0].status).toBe("TICKETED");
    expect(await used(CUST_WS)).toBe(charged);
    expect(callsTo("/flightapi/book")).toHaveLength(1); // never booked again
  });

  it("pending that later fails: refunded once by the sync", async () => {
    bookingStatus = "In Process";
    const q = await quoteBonton(WHO.employee);
    await checkout(WHO.employee, q);
    const [b] = await bookings();
    bookingStatus = "Failed";
    await col("sbtbookings").updateOne({ _id: b._id }, { $set: { "bonton.sync.nextCheckAt": new Date(0) } });
    await runBontonSync({ now: new Date() });
    await runBontonSync({ now: new Date(Date.now() + 3600_000) });
    const [after] = await bookings();
    expect(after.ticketingStatus).toBe("FAILED");
    expect(await used(CUST_WS)).toBe(0);
  });

  it("supplier refusal (BOOK003): refunded, nothing booked", async () => {
    handlers["/flightapi/book"] = () => ({ status: 400, json: fail("BOOK003", "Supplier rejected") });
    const q = await quoteBonton(WHO.employee);
    const r = await checkout(WHO.employee, q);
    expect(["FAILED", "REFUNDED"]).toContain(r.body.status);
    expect(JSON.stringify(r.body)).not.toMatch(/bonton/i);
    expect(await used(CUST_WS)).toBe(0);
    expect(await bookings()).toHaveLength(0);
  });

  it("BOOK001 (identical booking in process): NEEDS_OPS, never booked twice, no blind refund", async () => {
    handlers["/flightapi/book"] = () => ({ status: 409, json: fail("BOOK001", "Already submitted") });
    const q = await quoteBonton(WHO.employee);
    const r = await checkout(WHO.employee, q);
    expect(r.body.status).toBe("NEEDS_OPS");
    expect(callsTo("/flightapi/book")).toHaveLength(1);
    expect(await used(CUST_WS)).toBeGreaterThan(0);
  });

  it("no answer from book (network): NEEDS_OPS, not retried", async () => {
    handlers["/flightapi/book"] = () => { throw new TypeError("socket hang up"); };
    const q = await quoteBonton(WHO.employee);
    const r = await checkout(WHO.employee, q);
    expect(r.body.status).toBe("NEEDS_OPS");
    expect(callsTo("/flightapi/book")).toHaveLength(1);
  });

  it("passenger check refuses before money (dummy name): no book, nothing charged", async () => {
    const q = await quoteBonton(WHO.employee);
    const r = await checkout(WHO.employee, q, PAX({ FirstName: "Test" }));
    expect(r.status).toBe(400);
    expect(r.body.code).toBe("PASSENGER_DETAILS_INVALID");
    expect(callsTo("/flightapi/book")).toHaveLength(0);
    expect(await used(CUST_WS)).toBe(0);
  });

  it("our float with Bonton too low: refused before money, the balance never shown", async () => {
    const q = await quoteBonton(WHO.employee);
    // The float drops after the search (a search hides fares the float can't cover).
    handlers["/flightapi/getWalletBalance"] = () => ({ json: ok({ balance: 1000, currency: "INR" }) });
    const r = await checkout(WHO.employee, q);
    expect(r.status).toBe(503);
    expect(JSON.stringify(r.body)).not.toMatch(/1000|bonton|balance/i);
    expect(callsTo("/flightapi/book")).toHaveLength(0);
    expect(await used(CUST_WS)).toBe(0);
  });

  it("switch turned off between quote and checkout: refused before money", async () => {
    const q = await quoteBonton(WHO.employee);
    process.env.SBT_BONTON_ENABLED = "false";
    const r = await checkout(WHO.employee, q);
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(callsTo("/flightapi/book")).toHaveLength(0);
    expect(await used(CUST_WS)).toBe(0);
  });

  it("house test checkout: simulated, ZERO Bonton calls after the quote (no book, no wallet, no retrieve)", async () => {
    const q = await quoteBonton(WHO.houseTest);
    bontonCalls.length = 0;
    const r = await checkout(WHO.houseTest, q);
    expect(r.body.status).toBe("TICKETED");
    expect(r.body.isTest).toBe(true);
    expect(bontonCalls).toHaveLength(0);
    const [b] = await bookings();
    expect(b.pnr).toMatch(/^TEST-/);
    expect(await used(HOUSE)).toBe(0);
    // ... and the sync never touches a test booking.
    await runBontonSync({ now: new Date(Date.now() + 86_400_000) });
    expect(bontonCalls).toHaveLength(0);
  });
});

/* ═════════════════════════ round trip ═════════════════════════ */

describe("round trip: main's two one-way searches kept; Bonton merged per direction", () => {
  it("Bonton outbound + TBO return: two trace ids, both booked, each on its own supplier", async () => {
    // TBO: one one-way search per direction, each with its own TraceId.
    tbo.searchFlights.mockImplementation(async (p: any) => {
      const ob = p.origin === "DEL";
      return { Response: { ResponseStatus: 1, TraceId: ob ? "T-OB" : "T-IB", Results: [[{
        ResultIndex: ob ? "OB" : "IB", IsLCC: true, IsRefundable: true,
        Fare: { PublishedFare: 6000, OfferedFare: 5600, BaseFare: 5000, Tax: 1000, Currency: "INR" },
        Segments: [[{ Airline: { AirlineCode: "YY", FlightNumber: ob ? "202" : "203" },
          Origin: { Airport: { AirportCode: ob ? "DEL" : "BOM" }, DepTime: ob ? "2027-02-10T09:00:00" : "2027-02-14T19:00:00" },
          Destination: { Airport: { AirportCode: ob ? "BOM" : "DEL" }, ArrTime: ob ? "2027-02-10T11:00:00" : "2027-02-14T21:00:00" } }]],
      }]] } };
    });
    tbo.getFareQuote.mockImplementation(async (b: any) => ({ Response: { ResponseStatus: 1, TraceId: b.TraceId, Results: {
      ResultIndex: b.ResultIndex, IsLCC: true, Fare: { PublishedFare: 6000, OfferedFare: 5600 } } } }));
    tbo.getSSR.mockResolvedValue({ Response: { ResponseStatus: 1 } });
    tbo.ticketLCC.mockImplementation(async (p: any) => ({ Response: { ResponseStatus: 1, TraceId: p.TraceId, Response: {
      BookingId: 770001, PNR: "TBOIB1", FlightItinerary: { Passenger: [{ Ticket: { TicketId: 991 } }] } } } }));

    const w = WHO.employee;
    const s = await as(request(app).post("/api/sbt/flights/search"), w).send({
      JourneyType: 2, splitReturn: true, origin: "DEL", destination: "BOM", departDate: "2027-02-10", returnDate: "2027-02-14",
      adults: 1, children: 0, infants: 0, cabinClass: 2,
    });
    expect(s.status).toBe(200);
    const { TraceId, ReturnTraceId, Results } = s.body.Response;
    expect(TraceId).not.toBe(ReturnTraceId);
    expect(Results[0].length).toBe(2);
    expect(Results[1].length).toBe(2);
    expect(JSON.stringify(s.body)).not.toMatch(/bonton/i);
    const obRi = Results[0].find((x: any) => String(x.ResultIndex).startsWith("X2~")).ResultIndex;
    // TBO records its search time inside searchFlights (mocked here).
    const { recordSupplierSearch } = await import("../services/sbtSessionAge.js");
    await recordSupplierSearch("FLIGHT", [TraceId, ReturnTraceId], new Date());

    const q1 = await as(request(app).post("/api/sbt/flights/farequote"), w).send({ TraceId, ResultIndex: obRi });
    const q2 = await as(request(app).post("/api/sbt/flights/farequote"), w).send({ TraceId: ReturnTraceId, ResultIndex: "IB" });
    expect([q1.status, q2.status]).toEqual([200, 200]);
    const passengers = PAX();
    const r = await as(request(app).post("/api/sbt/flights/checkout"), w).send({
      kind: "FLIGHT_LCC", mode: "official", quoteIds: [q1.body.Response.Results.quoteId, q2.body.Response.Results.quoteId],
      request: {
        TraceId, ResultIndex: obRi, Passengers: passengers, isLCC: true,
        isReturn: true, returnResultIndex: "IB", returnTraceId: ReturnTraceId, returnPassengers: passengers,
        returnIsLCC: true, returnAirlineCode: "YY", returnOriginCode: "BOM", returnDestinationCode: "DEL",
      },
      save: {
        origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
        departureTime: "2027-02-10T06:00:00", arrivalTime: "2027-02-10T08:10:00",
        airlineCode: "ZZ", airlineName: "Example Air", flightNumber: "101", baseFare: 1, taxes: 0, totalFare: 1, extras: 0,
        passengers: [{ firstName: "Asha", lastName: "Verma", paxType: "adult", isLead: true }],
        returnLeg: {
          origin: { code: "BOM", city: "Mumbai" }, destination: { code: "DEL", city: "Delhi" },
          departureTime: "2027-02-14T19:00:00", arrivalTime: "2027-02-14T21:00:00", airlineCode: "YY", airlineName: "Other Air", flightNumber: "203",
        },
      },
    });
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("TICKETED");
    expect(callsTo("/flightapi/book")).toHaveLength(1);
    expect(tbo.ticketLCC).toHaveBeenCalledTimes(1);
    expect(tbo.ticketLCC.mock.calls[0][0]).toMatchObject({ TraceId: ReturnTraceId, ResultIndex: "IB" });
    const legs = (await col("sbtbookings").find({}).sort({ legIndex: 1 }).toArray()) as any[];
    expect(legs.map((b) => [b.provider ?? "TBO", b.pnr, b.tripType])).toEqual([["BONTON", "ZZ9K1Q", "RETURN"], ["TBO", "TBOIB1", "RETURN"]]);
    expect(legs[0].multiCityGroupId).toBe(legs[1].multiCityGroupId);
  });
});

/* ═════════════════════════ cancel ═════════════════════════ */

describe("cancel: quote first, accept, refund on Bonton's confirmed figure — once", () => {
  async function booked() {
    const q = await quoteBonton(WHO.employee);
    const r = await checkout(WHO.employee, q);
    expect(r.body.status).toBe("TICKETED");
    const [b] = await bookings();
    return b;
  }
  let amsts = "Quotation Received";
  function amendmentHandlers() {
    amsts = "Quotation Received";
    handlers["/amendmentapi/amendment-initiate"] = () => ({ json: ok({ isscc: true, err: "", data: {
      id: "FX-BOOKING-ID", pnr: "ZZ9K1Q", segs: [{ id: "FX-SEG-1", trind: 1, isret: false }],
      trv: [{ id: "FX-TRV-1", fnm: "Asha", lnm: "Verma", pfx: "Ms", cnldt: null }],
      amtyps: ["Cancellation Quotation", "Reissue Quotation"], abks: [],
    } }) });
    handlers["/amendmentapi/amendment-raise"] = () => ({ json: ok({ status: true, msg: "", code: "FX-AMD-1" }) });
    handlers["/amendmentapi/amendment-retrieval"] = () => ({ json: ok({
      amtyp: "Cancellation Quotation", amsts, rjrsn: "", cur: "INR", ispay: false, isrf: true,
      chg: { chg: 0, rfd: 3600, cnchg: 1100, svchg: 100 },
    }) });
    handlers["/amendmentapi/accept"] = () => ({ json: ok({ status: true }) });
    handlers["/amendmentapi/cancel"] = () => ({ json: ok({ status: true }) });
  }

  it("request → quote shown → accept → settled once on Bonton's refund", async () => {
    const b = await booked();
    const charged = await used(CUST_WS);
    amendmentHandlers();

    const p1 = await as(request(app).get(`/api/sbt/flights/bookings/${b._id}/cancel-preview`), WHO.employee);
    expect(p1.body).toMatchObject({ canCancel: true, cancelStep: "REQUEST_QUOTE" });
    expect(JSON.stringify(p1.body)).not.toMatch(/bonton/i);

    const c1 = await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/cancel`), WHO.employee).send({});
    expect(c1.status).toBe(200);
    expect(c1.body.quoteRequested).toBe(true);
    expect(c1.body.preview).toMatchObject({ cancelStep: "ACCEPT_QUOTE" });
    const raise = callsTo("/amendmentapi/amendment-raise");
    expect(raise).toHaveLength(1);
    // bid = the encrypted booking id Initiate returns (docs: data.data.id).
    expect(raise[0].body).toMatchObject({ bid: "FX-BOOKING-ID", amtyp: "Cancellation Quotation" });
    expect(callsTo("/amendmentapi/amendment-initiate/FX-BOOK-CODE")).toHaveLength(1);
    expect(raise[0].body.trseg[0]).toMatchObject({ seg: "FX-SEG-1", pax: expect.objectContaining({ id: "FX-TRV-1" }) });
    expect(callsTo("/amendmentapi/accept")).toHaveLength(0); // nothing cancelled yet
    expect((await bookings())[0].status).toBe("CONFIRMED");

    // Accept: Bonton cancels; the booking then reads Cancelled.
    bookingStatus = "Cancelled";
    const c2 = await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/cancel`), WHO.employee).send({ acceptQuote: true });
    expect(c2.status).toBe(200);
    expect(callsTo("/amendmentapi/accept")).toHaveLength(1);
    const [after] = await bookings();
    expect(after.status).toBe("CANCELLED");
    expect(after.cancellation.refundStatus).toBe("SETTLED");
    expect(after.bonton.amendment.state).toBe("COMPLETED");
    const refunded = charged - (await used(CUST_WS));
    expect(refunded).toBeGreaterThan(0);
    expect(refunded).toBeLessThanOrEqual(3600);

    // Again (double click, the sync, the TBO sweep): no second accept, no second refund.
    await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/cancel`), WHO.employee).send({ acceptQuote: true });
    await runBontonSync({ now: new Date(Date.now() + 86_400_000) });
    await sweepPendingFlightCancellations();
    expect(callsTo("/amendmentapi/accept")).toHaveLength(1);
    expect(charged - (await used(CUST_WS))).toBe(refunded);
    expect(tbo.getBookingDetails).not.toHaveBeenCalled();
  });

  it("quote changed between showing and accepting: refused (409), nothing accepted", async () => {
    const b = await booked();
    amendmentHandlers();
    await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/cancel`), WHO.employee).send({});
    handlers["/amendmentapi/amendment-retrieval"] = () => ({ json: ok({
      amtyp: "Cancellation Quotation", amsts: "Quotation Received", chg: { chg: 0, rfd: 2000, cnchg: 2700, svchg: 100 },
    }) });
    const c2 = await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/cancel`), WHO.employee).send({ acceptQuote: true });
    expect(c2.status).toBe(409);
    expect(callsTo("/amendmentapi/accept")).toHaveLength(0);
  });

  it("keep booking: the quote is withdrawn, the booking stays", async () => {
    const b = await booked();
    amendmentHandlers();
    await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/cancel`), WHO.employee).send({});
    const d = await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/cancel`), WHO.employee).send({ declineQuote: true });
    expect(d.status).toBe(200);
    expect(callsTo("/amendmentapi/cancel")).toHaveLength(1);
    const [after] = await bookings();
    expect(after.status).toBe("CONFIRMED");
    expect(after.bonton.amendment.state).toBe("DECLINED");
  });

  it("a split-PNR booking goes to the travel desk, nothing raised", async () => {
    const b = await booked();
    amendmentHandlers();
    handlers["/amendmentapi/amendment-initiate"] = () => ({ json: ok({ isscc: true, err: "", data: {
      id: "x", segs: [{ id: "S" }], trv: [{ id: "T" }], amtyps: ["Cancellation Quotation"], abks: [{ id: "other", pnr: "ZZ2" }],
    } }) });
    const c = await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/cancel`), WHO.employee).send({});
    expect(c.status).toBeGreaterThanOrEqual(400);
    expect(callsTo("/amendmentapi/amendment-raise")).toHaveLength(0);
  });
});

/* ═════════════════════════ kept out of TBO paths ═════════════════════════ */

describe("Bonton bookings never go to TBO", () => {
  it("TBO status sync skips them; reissue and release refuse them", async () => {
    const q = await quoteBonton(WHO.employee);
    await checkout(WHO.employee, q);
    const [b] = await bookings();
    await col("sbtbookings").updateOne({ _id: b._id }, { $set: { departureTime: new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 19) } });

    const details = vi.fn(async () => null);
    await runTboStatusSync({ now: new Date(), gapMs: 0, details });
    expect(details).not.toHaveBeenCalled();

    const re = await as(request(app).post(`/api/sbt/flights/bookings/${b._id}/reissue`), WHO.employee).send({});
    expect(re.status).toBe(409);
    expect(re.body.code).toBe("TRAVEL_DESK");

    const rel = await as(request(app).post("/api/sbt/flights/release"), WHO.employee).send({ BookingId: b.bookingId, Source: 1 });
    expect(rel.status).toBe(409);
    expect(tbo.releasePNR).not.toHaveBeenCalled();
  });

  it("the Bonton sync does nothing while the switch is off", async () => {
    process.env.SBT_BONTON_ENABLED = "false";
    bontonCalls.length = 0;
    await runBontonSync({ now: new Date() });
    expect(bontonCalls).toHaveLength(0);
  });
});

/* ═════════════════════════ balancer (re-review 2026-12-14) ═════════════════════════ */

/** A TBO fare for the SAME product as Bonton's FLT (ZZ 101 06:00, Economy, SAVER, 15 kg, refundable). */
const tboTwin = (published: number, over: Record<string, any> = {}, segOver: Record<string, any> = {}) => ({
  ResultIndex: `OB-TWIN-${published}-${Object.keys(over).join("")}${Object.keys(segOver).join("")}`, IsLCC: true, IsRefundable: true,
  Fare: { PublishedFare: published, OfferedFare: published - 200, BaseFare: published - 700, Tax: 700, Currency: "INR" },
  Segments: [[{
    Airline: { AirlineCode: "ZZ", FlightNumber: "101", FareClass: "SAVER" }, CabinClass: 2, Baggage: "15 KG",
    Origin: { Airport: { AirportCode: "DEL" }, DepTime: "2027-02-10T06:00:00" },
    Destination: { Airport: { AirportCode: "BOM" }, ArrTime: "2027-02-10T08:10:00" }, ...segOver,
  }]],
  ...over,
});
const tboList = (...list: any[]) => tbo.searchFlights.mockImplementation(async () => ({ Response: { ResponseStatus: 1, TraceId: "T-TBO-1", Results: [list] } }));
const ris = (r: request.Response, i = 0) => (r.body.Response.Results[i] as any[]).map((x) => String(x.ResultIndex));
const hasBonton = (r: request.Response, i = 0) => ris(r, i).some((x) => x.startsWith("X2~"));

describe("balancer 1 — only true twins merge; cheaper final price wins; tie → TBO", () => {
  it("Bonton cheaper than its TBO twin: one row, Bonton's", async () => {
    tboList(tboTwin(6000));
    const s = await search(WHO.employee);
    expect(s.status).toBe(200);
    expect(ris(s)).toHaveLength(1);
    expect(hasBonton(s)).toBe(true);
  });

  it("TBO cheaper: TBO's row kept, Bonton's twin dropped", async () => {
    tboList(tboTwin(4000));
    const s = await search(WHO.employee);
    expect(ris(s)).toEqual([tboTwin(4000).ResultIndex]);
  });

  it("same final price: TBO wins the tie", async () => {
    tboList(tboTwin(5000));
    const s = await search(WHO.employee);
    expect(ris(s)).toEqual([tboTwin(5000).ResultIndex]);
  });

  it("every TBO twin is indexed: Bonton must beat the cheapest of them", async () => {
    tboList(tboTwin(6000), tboTwin(4500, { Extra: 1 }));
    const s = await search(WHO.employee);
    expect(hasBonton(s)).toBe(false);
    expect(ris(s)).toHaveLength(2);
  });

  it("Bonton beating every TBO twin replaces all of them (one row for the product)", async () => {
    tboList(tboTwin(6000), tboTwin(6500, { Extra: 1 }));
    const s = await search(WHO.employee);
    expect(ris(s)).toHaveLength(1);
    expect(hasBonton(s)).toBe(true);
  });

  it.each([
    ["checked baggage", {}, { Baggage: "25 KG" }],
    ["fare class", {}, { Airline: { AirlineCode: "ZZ", FlightNumber: "101", FareClass: "FLEXI" } }],
    ["cabin", {}, { CabinClass: 4 }],
    ["refundability", { IsRefundable: false }, {}],
    ["fare family", { FareClassification: { Type: "Corporate" } }, {}],
    ["meal", { IsFreeMealAvailable: true }, {}],
    ["departure", {}, { Origin: { Airport: { AirportCode: "DEL" }, DepTime: "2027-02-10T07:00:00" } }],
  ])("a different %s is a different product: both shown side by side", async (_what, over, segOver) => {
    tboList(tboTwin(6000, over, segOver));
    const s = await search(WHO.employee);
    expect(ris(s)).toHaveLength(2);
    expect(hasBonton(s)).toBe(true);
  });

  it("Bonton results carry NonRefundable for the refundable filter", async () => {
    const s = await search(WHO.employee);
    expect(bontonResult(s).NonRefundable).toBe(false);
  });

  it("equal prices: departure time, then TBO first", async () => {
    // Different products at Bonton's selling price: TBO 06:00 (fare class differs) sorts before Bonton 06:00; 05:00 first.
    tboList(tboTwin(5000, {}, { Airline: { AirlineCode: "ZZ", FlightNumber: "101", FareClass: "FLEXI" } }),
      tboTwin(5000, { Early: 1 }, { Airline: { AirlineCode: "QQ", FlightNumber: "9" }, Origin: { Airport: { AirportCode: "DEL" }, DepTime: "2027-02-10T05:00:00" } }));
    const s = await search(WHO.employee);
    const order = ris(s);
    expect(order[0]).toContain("Early");
    expect(order[1].startsWith("OB-TWIN")).toBe(true);
    expect(order[2].startsWith("X2~")).toBe(true);
  });

  it("Bonton's Next is asked for more results up to the cap", async () => {
    handlers["/flightapi/next"] = () => ({ json: ok({ flt: [{ ...FLT, id: "FX-FLIGHT-0002", stdt: "2027-02-10T13:00:00",
      fltseg: [{ ...FLT.fltseg[0], fltno: "303", deptm: "2027-02-10T13:00:00" }] }] }) });
    const s = await search(WHO.employee);
    expect(ris(s).filter((x) => x.startsWith("X2~"))).toHaveLength(2);
    expect(callsTo("/flightapi/next")[0].body).toMatchObject({ stid: "fx-stid", skip: 1, take: 59, isret: false });
  });
});

describe("balancer 2 — supplier balances gate the search, the checkout and the wallet check", () => {
  const tboCreds = () => {
    process.env.TBO_UserName = "fictional-user"; process.env.TBO_Password = "fictional-pass";
    process.env.SBT_TBO_BALANCE_GATE = "true";
  };

  it("Bonton float below a fare's net: that Bonton fare is dropped; no balance in the reply", async () => {
    handlers["/flightapi/getWalletBalance"] = () => ({ json: ok({ balance: 3000, currency: "INR" }) });
    const s = await search(WHO.employee);
    expect(ris(s)).toEqual(["OB"]);
    expect(JSON.stringify(s.body)).not.toMatch(/3000|balance/i);
  });

  it("Bonton float unreadable: Bonton fares dropped (fail closed)", async () => {
    handlers["/flightapi/getWalletBalance"] = () => ({ status: 500, json: fail("SYS001") });
    const s = await search(WHO.employee);
    expect(s.status).toBe(200);
    expect(ris(s)).toEqual(["OB"]);
  });

  it("TBO balance below a fare's net: that TBO fare is dropped", async () => {
    tboCreds();
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 5000, CreditBalance: 0 });
    const s = await search(WHO.employee);
    expect(ris(s)).toHaveLength(1);
    expect(hasBonton(s)).toBe(true); // OB (net 6500) dropped; Bonton (net 4800, float 500000) kept
  });

  it("TBO balance unreadable: TBO fares shown (today's behaviour)", async () => {
    tboCreds();
    tboAuth.getAgencyBalance.mockRejectedValue(new Error("TBO down"));
    const s = await search(WHO.employee);
    expect(ris(s)).toContain("OB");
  });

  it("balances are cached 60 s: two searches, one read per supplier", async () => {
    tboCreds();
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 900000, CreditBalance: 0 });
    await search(WHO.employee);
    await search(WHO.employee);
    expect(tboAuth.getAgencyBalance).toHaveBeenCalledTimes(1);
    expect(callsTo("/flightapi/getWalletBalance")).toHaveLength(1);
  });

  it("switch off, no TBO credentials: no balance read at all", async () => {
    process.env.SBT_BONTON_ENABLED = "false";
    await search(WHO.employee);
    expect(tboAuth.getAgencyBalance).not.toHaveBeenCalled();
    expect(bontonCalls).toHaveLength(0);
  });

  const wallet = (balance: number, afterMs = 0) => async () => {
    if (afterMs) await new Promise((r) => setTimeout(r, afterMs));
    return { json: ok({ balance, currency: "INR" }) };
  };
  const walletDown = () => ({ status: 500, json: fail("SYS001") });
  /** The bontonBalance part of the last search's log line. */
  const loggedSearch = async (body?: () => Promise<any>) => {
    const info = vi.spyOn(sbtLogger, "info");
    const s = await (body ? body() : search(WHO.employee));
    const line: any = info.mock.calls.filter((c: any[]) => c[0] === "[sbt-search] suppliers").pop()![1];
    info.mockRestore();
    return { s, line };
  };
  /** Move the clock on, for the balance's age only (timers stay real). */
  const later = (ms: number) => { const real = Date.now; return vi.spyOn(Date, "now").mockImplementation(() => real.call(Date) + ms); };

  it("the wallet is asked before the Bonton search, and alongside it", async () => {
    handlers["/flightapi/getWalletBalance"] = wallet(500000, 300);
    let walletDone = false;
    const w = handlers["/flightapi/getWalletBalance"];
    handlers["/flightapi/getWalletBalance"] = async (b) => { const r = await w(b); walletDone = true; return r; };
    let searchedWhileWaiting = false;
    const flt = handlers["/flightapi/search"];
    handlers["/flightapi/search"] = (b) => { searchedWhileWaiting = !walletDone; return flt(b); };
    const { s, line } = await loggedSearch();
    const paths = bontonCalls.map((c) => c.path);
    expect(paths.indexOf("/flightapi/getWalletBalance")).toBeLessThan(paths.indexOf("/flightapi/search"));
    expect(searchedWhileWaiting).toBe(true);
    expect(hasBonton(s)).toBe(true);
    expect(line.bontonBalance).toMatchObject({ source: "read" });
    expect(line.bontonBalance.droppedBecause).toBeUndefined();
  });

  it("a slow wallet: the last good balance is used, with its age logged", async () => {
    process.env.BONTON_BALANCE_SEARCH_MS = "60";
    await search(WHO.employee);
    const clock = later(2 * 60_000);
    try {
      handlers["/flightapi/getWalletBalance"] = wallet(500000, 300);
      const { s, line } = await loggedSearch();
      expect(hasBonton(s)).toBe(true);
      expect(line.bontonBalance.source).toBe("last_good");
      expect(line.bontonBalance.ageMs).toBeGreaterThanOrEqual(2 * 60_000);
      await new Promise((r) => setTimeout(r, 400)); // the late answer lands …
      expect((await loggedSearch()).line.bontonBalance.source).toBe("cached"); // … and is kept
    } finally { clock.mockRestore(); delete process.env.BONTON_BALANCE_SEARCH_MS; }
  });

  it("a failed wallet: last good up to 5 min old; older than that, Bonton is hidden as unreadable", async () => {
    await search(WHO.employee);
    handlers["/flightapi/getWalletBalance"] = walletDown;
    let clock = later(4 * 60_000);
    try {
      const a = await loggedSearch();
      expect(hasBonton(a.s)).toBe(true);
      expect(a.line.bontonBalance.source).toBe("last_good");
    } finally { clock.mockRestore(); }
    clock = later(6 * 60_000);
    try {
      const b = await loggedSearch();
      expect(ris(b.s)).toEqual(["OB"]);
      expect(b.line.droppedForBalance).toEqual({ TBO: 0, BONTON: 1 });
      expect(b.line.bontonBalance).toEqual({ source: "none", ageMs: null, droppedBecause: "unreadable", cheapestDroppedNet: 4800 });
    } finally { clock.mockRestore(); }
  });

  it("a low balance is logged as low_balance with the cheapest net it could not cover", async () => {
    handlers["/flightapi/getWalletBalance"] = wallet(3000);
    const { line } = await loggedSearch();
    expect(line.bontonBalance).toMatchObject({ source: "read", droppedBecause: "low_balance", cheapestDroppedNet: 4800 });
    expect(JSON.stringify(line)).not.toContain("3000"); // the balance itself is not logged
  });

  it("money decisions never use the last good balance: wallet check and checkout refuse when it can't be read", async () => {
    const q = await quoteBonton(WHO.employee); // the search left a good 500000
    handlers["/flightapi/getWalletBalance"] = walletDown;
    const before = callsTo("/flightapi/getWalletBalance").length;
    expect(await supplierBalance("BONTON", { fresh: true })).toBeNull();
    const check = await postCheck(WHO.employee, { amount: 6000, product: "flight", legCount: 1, legs: [{ resultIndex: q.ri }] });
    expect(check.body.reason).toBe("low_balance");
    expect(callsTo("/flightapi/getWalletBalance").length).toBeGreaterThan(before);
    const r = await checkout(WHO.employee, q);
    expect(r.status).toBe(503);
    expect(callsTo("/flightapi/book")).toHaveLength(0);
    expect(await used(CUST_WS)).toBe(0);
  });

  it("wallet check on a Bonton fare reads the Bonton float, never TBO's; no figure returned", async () => {
    const q = await quoteBonton(WHO.employee);
    const check = (amount: number) => postCheck(WHO.employee, { amount, product: "flight", legCount: 1, legs: [{ resultIndex: q.ri }] });
    const okRes = await check(6000);
    expect(okRes.body).toEqual({ sufficient: true, bookingAmount: 6000 });
    handlers["/flightapi/getWalletBalance"] = () => ({ json: ok({ balance: 3000, currency: "INR" }) });
    const low = await check(6000);
    expect(low.body).toEqual({ sufficient: false, reason: "low_balance", bookingAmount: 6000 });
    handlers["/flightapi/getWalletBalance"] = () => ({ status: 500, json: fail("SYS001") });
    expect((await check(6000)).body.reason).toBe("low_balance");
    expect(tboAuth.getAgencyBalance).not.toHaveBeenCalled();
  });

  it("wallet check on a TBO fare reads TBO's balance, as today", async () => {
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 100, CreditBalance: 0 });
    const r = await postCheck(WHO.employee, { amount: 6000, product: "flight", legCount: 1, legs: [{ resultIndex: tboRi(1) }] });
    expect(r.body).toEqual({ sufficient: false, reason: "low_balance", bookingAmount: 6000 });
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 6000, CreditBalance: 0 });
    const r2 = await postCheck(WHO.employee, { amount: 6000, product: "flight", legCount: 1, legs: [{ resultIndex: tboRi(1) }] });
    expect(r2.body).toEqual({ sufficient: true, bookingAmount: 6000 });
    expect(tboAuth.getAgencyBalance).toHaveBeenCalledTimes(2);
  });

  it("TBO checkout: balance too low → refused before money; unreadable → allowed (fail open)", async () => {
    tboCreds();
    tbo.getFareQuote.mockImplementation(async (b: any) => ({ Response: { ResponseStatus: 1, TraceId: b.TraceId, Results: {
      ResultIndex: b.ResultIndex, IsLCC: true, Fare: { PublishedFare: 7000, OfferedFare: 6500 } } } }));
    tbo.ticketLCC.mockImplementation(async (p: any) => ({ Response: { ResponseStatus: 1, TraceId: p.TraceId, Response: {
      BookingId: 770002, PNR: "TBOOW1", FlightItinerary: { Passenger: [{ Ticket: { TicketId: 992 } }] } } } }));
    process.env.SBT_BONTON_ENABLED = "false";
    const w = WHO.employee;
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 900000, CreditBalance: 0 }); // search: shown
    const s = await search(w);
    const { recordSupplierSearch } = await import("../services/sbtSessionAge.js");
    await recordSupplierSearch("FLIGHT", ["T-TBO-1"], new Date());
    const fq = await as(request(app).post("/api/sbt/flights/farequote"), w).send({ TraceId: s.body.Response.TraceId, ResultIndex: "OB" });
    expect(fq.status).toBe(200);
    expect((await col("sbtquotes").findOne({}))!.provider).toBe("TBO");
    const q = { traceId: "T-TBO-1", ri: "OB", quoteId: fq.body.Response.Results.quoteId };

    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 6000, CreditBalance: 0 }); // < net 6500
    const refused = await checkout(w, q);
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe("FARE_UNAVAILABLE");
    expect(JSON.stringify(refused.body)).not.toMatch(/6000|6500/);
    expect(await rows()).toHaveLength(0);
    expect(await used(CUST_WS)).toBe(0);
    expect(tbo.ticketLCC).not.toHaveBeenCalled();

    tboAuth.getAgencyBalance.mockRejectedValue(new Error("TBO down"));
    const allowed = await checkout(w, q);
    expect(allowed.status).toBe(200);
    expect(allowed.body.status).toBe("TICKETED");
    expect((await bookings())[0].provider).toBe("TBO");
  });

  it("tboBalanceRefusal: off without TBO credentials; buffer kept in reserve", async () => {
    const legs = [{ resultIndexes: ["OB"], netFare: 6500 }];
    expect(await tboBalanceRefusal("FLIGHT_LCC", { ResultIndex: "OB" }, { addOnAmount: 0 }, legs)).toBeNull();
    expect(tboAuth.getAgencyBalance).not.toHaveBeenCalled();
    tboCreds();
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 7000, CreditBalance: 0 });
    expect(await tboBalanceRefusal("FLIGHT_LCC", { ResultIndex: "OB" }, { addOnAmount: 0 }, legs)).toBeNull();
    process.env.TBO_BALANCE_BUFFER = "1000";
    expect((await tboBalanceRefusal("FLIGHT_LCC", { ResultIndex: "OB" }, { addOnAmount: 0 }, legs))?.code).toBe("FARE_UNAVAILABLE");
    // add-ons booked with TBO count too
    delete process.env.TBO_BALANCE_BUFFER;
    expect((await tboBalanceRefusal("FLIGHT_LCC", { ResultIndex: "OB" }, { addOnAmount: 600 }, legs))?.code).toBe("FARE_UNAVAILABLE");
  });
});

// Re-review blocker (2026-12-14): the payment page put every ResultIndex in the
// check's URL. Real TBO indexes are 700–960 bytes, so a multi-city URL passed
// the WAF's 2,048-byte query-string limit. The legs now travel in a POST body.
/** A TBO-shaped ResultIndex of real length (TBO sends ~700–960 bytes of base64-ish text). */
function tboRi(n: number, len = 960): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
  let out = `OB${n}[TBO]`;
  for (let i = 0; out.length < len; i++) out += alphabet[(i * 7 + n * 13) % alphabet.length];
  return out;
}
const postCheck = (w: Who, body: unknown) => as(request(app).post("/api/sbt/wallet/check"), w).send(body as object);

describe("wallet check — fares in the POST body, every leg seen", () => {
  it("multi-city, three real-length TBO indexes: the old URL would pass 2,048 B; the POST checks all three", async () => {
    const legs = [tboRi(1), tboRi(2), tboRi(3)];
    expect(legs.every((ri) => ri.length >= 700 && ri.length <= 960)).toBe(true);
    const oldUrl = `/api/sbt/wallet/check?amount=18000${legs.map((ri) => `&ri=${encodeURIComponent(ri)}`).join("")}`;
    expect(oldUrl.length).toBeGreaterThan(2048);

    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 50000, CreditBalance: 0 });
    const body = { amount: 18000, product: "flight", legCount: 3, legs: legs.map((resultIndex) => ({ resultIndex })) };
    const r = await postCheck(WHO.employee, body);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ sufficient: true, bookingAmount: 18000 });
    // TBO legs: today's behaviour — the whole amount against TBO's cash balance.
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 17999, CreditBalance: 0 });
    expect((await postCheck(WHO.employee, body)).body).toEqual({ sufficient: false, reason: "low_balance", bookingAmount: 18000 });
  });

  it("round trip: both legs named → checked; a missing return or a short list → 400, never sufficient", async () => {
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 50000, CreditBalance: 0 });
    const both = await postCheck(WHO.employee, { amount: 12000, product: "flight", legCount: 2, legs: [{ resultIndex: tboRi(1) }, { resultIndex: tboRi(2) }] });
    expect(both.body).toEqual({ sufficient: true, bookingAmount: 12000 });
    expect(tboAuth.getAgencyBalance).toHaveBeenCalledTimes(1);

    for (const bad of [
      { amount: 12000, product: "flight", legCount: 2, legs: [{ resultIndex: tboRi(1) }, { resultIndex: "" }] },
      { amount: 12000, product: "flight", legCount: 2, legs: [{ resultIndex: tboRi(1) }] },
      { amount: 12000, product: "flight", legCount: 1, legs: [{ resultIndex: tboRi(1) }, { resultIndex: tboRi(2) }] },
      { amount: 12000, product: "flight", legs: [{ resultIndex: tboRi(1) }] },
      { amount: 12000, product: "flight", legCount: 0, legs: [] },
      { amount: 12000, product: "flight", legCount: 7, legs: Array.from({ length: 7 }, (_, i) => ({ resultIndex: tboRi(i) })) },
      { amount: 12000, product: "flight", legCount: 1, legs: [{ resultIndex: 42 }] },
      { amount: 12000, legCount: 1, legs: [{ resultIndex: tboRi(1) }] },
      { amount: 12000, product: "hotel", legCount: 1, legs: [{ resultIndex: tboRi(1) }] },
    ]) {
      const r = await postCheck(WHO.employee, bad);
      expect(r.status).toBe(400);
      expect(r.body.sufficient).toBeUndefined();
    }
    expect(tboAuth.getAgencyBalance).toHaveBeenCalledTimes(1);
  });

  it("round trip, Bonton outbound + TBO return: float covers Bonton, TBO covers the rest", async () => {
    const q = await quoteBonton(WHO.employee);
    const body = { amount: 12000, product: "flight", legCount: 2, legs: [{ resultIndex: q.ri }, { resultIndex: tboRi(2) }] };
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 100000, CreditBalance: 0 });
    expect((await postCheck(WHO.employee, body)).body).toEqual({ sufficient: true, bookingAmount: 12000 });
    expect(tboAuth.getAgencyBalance).toHaveBeenCalledTimes(1);
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 100, CreditBalance: 0 });
    expect((await postCheck(WHO.employee, body)).body.reason).toBe("low_balance");
    // Bonton float too low: refused without asking TBO.
    tboAuth.getAgencyBalance.mockClear();
    handlers["/flightapi/getWalletBalance"] = () => ({ json: ok({ balance: 100, currency: "INR" }) });
    expect((await postCheck(WHO.employee, body)).body.reason).toBe("low_balance");
    expect(tboAuth.getAgencyBalance).not.toHaveBeenCalled();
  });

  it("hotel: no legs, TBO balance as today", async () => {
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 9000, CreditBalance: 0 });
    expect((await postCheck(WHO.employee, { amount: 8000, product: "hotel", legs: [] })).body).toEqual({ sufficient: true, bookingAmount: 8000 });
    expect((await postCheck(WHO.employee, { amount: 9500, product: "hotel" })).body.reason).toBe("low_balance");
  });

  it("TBO balance read fails: a 500 (the page says it couldn't check), never sufficient", async () => {
    tboAuth.getAgencyBalance.mockRejectedValue(new Error("socket hang up"));
    const r = await postCheck(WHO.employee, { amount: 6000, product: "flight", legCount: 1, legs: [{ resultIndex: tboRi(1) }] });
    expect(r.status).toBe(500);
    expect(r.body.sufficient).toBeUndefined();
  });

  it("GET for old open tabs: ?amount= alone works as on main; a GET carrying ri= is refused", async () => {
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 100, CreditBalance: 0 });
    const low = await as(request(app).get("/api/sbt/wallet/check?amount=6000"), WHO.employee);
    expect(low.body).toEqual({ sufficient: false, reason: "low_balance", bookingAmount: 6000 });
    tboAuth.getAgencyBalance.mockResolvedValue({ CashBalance: 6000, CreditBalance: 0 });
    const okRes = await as(request(app).get("/api/sbt/wallet/check?amount=6000"), WHO.employee);
    expect(okRes.body).toEqual({ sufficient: true, bookingAmount: 6000 });
    expect((await as(request(app).get("/api/sbt/wallet/check?amount=0"), WHO.employee)).status).toBe(400);
    const withRi = await as(request(app).get(`/api/sbt/wallet/check?amount=6000&ri=${encodeURIComponent(tboRi(1))}`), WHO.employee);
    expect(withRi.status).toBe(400);
    expect(withRi.body).toEqual({ error: "legs_in_body" });
    expect(tboAuth.getAgencyBalance).toHaveBeenCalledTimes(2);
  });

  it("wallet limit and demo answers are unchanged on POST", async () => {
    const limit = await postCheck(WHO.employee, { amount: 20000000, product: "flight", legCount: 1, legs: [{ resultIndex: tboRi(1) }] });
    expect(limit.body.reason).toBe("limit_exceeded");
    const demo = await postCheck(WHO.demo, { amount: 6000, product: "flight", legCount: 1, legs: [{ resultIndex: tboRi(1) }] });
    expect(demo.body).toEqual({ sufficient: true, bookingAmount: 6000, isDemo: true });
    expect(tboAuth.getAgencyBalance).not.toHaveBeenCalled();
  });
});

describe("balancer 5 — the TBO gate is OFF by default; spendable = cash + available credit", () => {
  const tboCredsOnly = () => { process.env.TBO_UserName = "fictional-user"; process.env.TBO_Password = "fictional-pass"; };
  // The prod reply shape (GetAgencyBalance, logged 2026-12-10), figures made up.
  const reply = (over: Record<string, unknown> = {}) => ({
    AgencyType: 2, CashBalance: -580000, CreditBalance: 3390000, IsOverrideCreditLimit: false,
    Error: { ErrorCode: 0, ErrorMessage: "" }, Status: 1, ...over,
  });

  it("gate unset, TBO credentials present: no balance read, fares shown, checkout check skipped", async () => {
    tboCredsOnly();
    tboAuth.getAgencyBalance.mockResolvedValue(reply({ CashBalance: 1, CreditBalance: 0 }));
    const s = await search(WHO.employee);
    expect(ris(s)).toContain("OB");
    expect(await tboBalanceRefusal("FLIGHT_LCC", { ResultIndex: "OB" }, { addOnAmount: 0 },
      [{ resultIndexes: ["OB"], netFare: 6500 }])).toBeNull();
    expect(tboAuth.getAgencyBalance).not.toHaveBeenCalled();
    for (const v of ["false", "", "1", "yes", "TRUE "]) {
      process.env.SBT_TBO_BALANCE_GATE = v;
      expect(tboBalanceGateOn()).toBe(v.trim().toLowerCase() === "true");
    }
  });

  it("tboSpendable: cash + credit; null whenever it can't be worked out", () => {
    expect(tboSpendable(reply())).toBe(-580000 + 3390000);
    expect(tboSpendable(reply({ CashBalance: 3941051.1341, CreditBalance: 2716560 }))).toBeCloseTo(6657611.1341, 4);
    expect(tboSpendable(reply({ CreditBalance: "3390000" }))).toBe(2810000);
    expect(tboSpendable(reply({ CreditBalance: 0 }))).toBe(-580000); // over the line, worked out
    // can't be worked out → null (fares stay shown)
    expect(tboSpendable(null)).toBeNull();
    expect(tboSpendable("oops")).toBeNull();
    expect(tboSpendable({ CashBalance: 5000 })).toBeNull(); // no credit figure
    expect(tboSpendable(reply({ CreditBalance: null }))).toBeNull();
    expect(tboSpendable(reply({ CashBalance: null }))).toBeNull();
    expect(tboSpendable(reply({ CashBalance: "n/a" }))).toBeNull();
    expect(tboSpendable(reply({ Status: 2 }))).toBeNull();
    expect(tboSpendable(reply({ Error: { ErrorCode: 6, ErrorMessage: "Invalid token" } }))).toBeNull();
    expect(tboSpendable(reply({ IsOverrideCreditLimit: true }))).toBeNull();
  });

  it("negative cash with a credit line: TBO fares shown and checkout allowed", async () => {
    tboCreds5();
    tboAuth.getAgencyBalance.mockResolvedValue(reply());
    const s = await search(WHO.employee);
    expect(ris(s)).toContain("OB");
    expect(await tboBalanceRefusal("FLIGHT_LCC", { ResultIndex: "OB" }, { addOnAmount: 0 },
      [{ resultIndexes: ["OB"], netFare: 6500 }])).toBeNull();
  });

  it("negative cash, credit used up: the fare is hidden and checkout refused", async () => {
    tboCreds5();
    tboAuth.getAgencyBalance.mockResolvedValue(reply({ CashBalance: -580000, CreditBalance: 584000 })); // spendable 4000
    const s = await search(WHO.employee);
    expect(ris(s)).not.toContain("OB");
    expect((await tboBalanceRefusal("FLIGHT_LCC", { ResultIndex: "OB" }, { addOnAmount: 0 },
      [{ resultIndexes: ["OB"], netFare: 6500 }]))?.code).toBe("FARE_UNAVAILABLE");
  });

  it("reply without a credit figure, or an error reply: fares shown (fail open)", async () => {
    tboCreds5();
    for (const r of [{ CashBalance: -580000 }, reply({ Status: 2, CashBalance: 0, CreditBalance: 0 }), {}]) {
      resetSupplierBalanceCache();
      tboAuth.getAgencyBalance.mockResolvedValue(r);
      expect(ris(await search(WHO.employee))).toContain("OB");
      expect(await tboBalanceRefusal("FLIGHT_LCC", { ResultIndex: "OB" }, { addOnAmount: 0 },
        [{ resultIndexes: ["OB"], netFare: 6500 }])).toBeNull();
    }
  });

  function tboCreds5() { tboCredsOnly(); process.env.SBT_TBO_BALANCE_GATE = "true"; }
});

describe("balancer 4 — switch off is exactly today's response", () => {
  it("round trip with TBO's outbound failing: no made-up trace id, TBO's lists untouched", async () => {
    process.env.SBT_BONTON_ENABLED = "false";
    tbo.searchFlights.mockImplementation(async (p: any) => {
      if (p.origin === "DEL") throw new Error("TBO outbound down");
      return { Response: { ResponseStatus: 1, TraceId: "T-IB", Results: [[{
        ResultIndex: "IB", IsLCC: true, IsRefundable: true, Fare: { PublishedFare: 6000, OfferedFare: 5600, BaseFare: 5000, Tax: 1000 },
        Segments: [[{ Airline: { AirlineCode: "YY", FlightNumber: "203" }, Origin: { Airport: { AirportCode: "BOM" }, DepTime: "2027-02-14T19:00:00" },
          Destination: { Airport: { AirportCode: "DEL" }, ArrTime: "2027-02-14T21:00:00" } }]],
      }]] } };
    });
    const s = await as(request(app).post("/api/sbt/flights/search"), WHO.employee).send({
      JourneyType: 2, splitReturn: true, origin: "DEL", destination: "BOM", departDate: "2027-02-10", returnDate: "2027-02-14",
      adults: 1, children: 0, infants: 0, cabinClass: 2,
    });
    expect(s.status).toBe(200);
    expect(s.body.Response.TraceId).toBe("");
    expect(s.body.Response.ReturnTraceId).toBe("T-IB");
    expect(s.body.Response.Results[0]).toEqual([]);
    expect(s.body.Response.Results[1].map((x: any) => x.ResultIndex)).toEqual(["IB"]);
    expect(s.body.Response.Results[1][0].NonRefundable).toBeUndefined();
    expect(bontonCalls).toHaveLength(0);
  }, 15_000);

  it("on, but Bonton returned nothing for a direction: that direction keeps TBO's (empty) trace id", async () => {
    handlers["/flightapi/search"] = () => ({ json: fail("SRCH001", "No flights") });
    tbo.searchFlights.mockImplementation(async (p: any) => {
      if (p.origin === "DEL") throw new Error("TBO outbound down");
      return { Response: { ResponseStatus: 1, TraceId: "T-IB", Results: [[{ ...tboTwin(6000), ResultIndex: "IB" }]] } };
    });
    const s = await as(request(app).post("/api/sbt/flights/search"), WHO.employee).send({
      JourneyType: 2, splitReturn: true, origin: "DEL", destination: "BOM", departDate: "2027-02-10", returnDate: "2027-02-14",
      adults: 1, children: 0, infants: 0, cabinClass: 2,
    });
    expect(s.status).toBe(200);
    expect(s.body.Response.TraceId).toBe("");
  }, 15_000);

  it("one-way, switch off: TBO's order and fares exactly as TBO sent them (priced)", async () => {
    process.env.SBT_BONTON_ENABLED = "false";
    tboList(tboTwin(9000), tboTwin(4000, { B: 1 }), tboTwin(4000, { A: 1 }));
    const s = await search(WHO.employee);
    expect(ris(s)).toEqual([tboTwin(9000).ResultIndex, tboTwin(4000, { B: 1 }).ResultIndex, tboTwin(4000, { A: 1 }).ResultIndex]);
  });
});

describe("balancer 5 — Bonton's time budget after TBO answers", () => {
  it("Bonton slower than the budget: TBO's results go out alone", async () => {
    process.env.BONTON_SEARCH_GRACE_MS = "50";
    const slow = handlers["/flightapi/search"];
    handlers["/flightapi/search"] = async (b) => { await new Promise((r) => setTimeout(r, 600)); return slow(b); };
    const t0 = Date.now();
    const s = await search(WHO.employee);
    expect(s.status).toBe(200);
    expect(ris(s)).toEqual(["OB"]);
    expect(Date.now() - t0).toBeLessThan(550);
    await new Promise((r) => setTimeout(r, 800)); // let the late Bonton search finish inside this test
  });

  it("Bonton still sending when the budget ends: the fares received so far are shown; timings logged, no personal data", async () => {
    process.env.BONTON_SEARCH_GRACE_MS = "150";
    const info = vi.spyOn(sbtLogger, "info");
    handlers["/flightapi/search"] = () => ({ stream: (signal) => new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`${JSON.stringify({ iscmp: false, flt: [FLT], sId: "FX-SEARCH-1", stid: "fx-stid" })}\n`));
      signal?.addEventListener("abort", () => c.error(Object.assign(new Error("aborted"), { name: "AbortError" })));
    } }) });
    const s = await search(WHO.employee);
    expect(hasBonton(s)).toBe(true);
    expect(callsTo("/flightapi/next")).toHaveLength(0); // out of time: no more pages asked for
    const of = (m: string) => info.mock.calls.filter((c: any[]) => c[0] === m).map((c: any[]) => c[1]);
    const [t] = of("[bonton] search");
    expect(Object.keys(t).sort()).toEqual(["batches", "complete", "fares", "firstBatchMs", "firstFaresMs", "lastBatchMs", "ms", "results", "route"]);
    expect(t).toMatchObject({ route: "DEL-BOM", batches: 1, fares: 1, results: 1, complete: false });
    expect(t.lastBatchMs).toBeGreaterThanOrEqual(t.firstBatchMs);
    expect(of("[sbt-search] suppliers")[0]).toMatchObject({ bontonTimedOut: true, results: { BONTON: 1, TBO: 1 } });
    info.mockRestore();
  });

  it("Bonton within the budget: merged as usual", async () => {
    process.env.BONTON_SEARCH_GRACE_MS = "2000";
    const slow = handlers["/flightapi/search"];
    handlers["/flightapi/search"] = async (b) => { await new Promise((r) => setTimeout(r, 100)); return slow(b); };
    const s = await search(WHO.employee);
    expect(hasBonton(s)).toBe(true);
  });
});

describe("supplier label (T / B) — Plumtrips staff only", () => {
  const hasTags = (r: request.Response) => JSON.stringify(r.body).includes("supplierTags");
  const superAdmin = (ws: string): Who => ({ user: HOUSE_TEST, ws, roles: ["SUPERADMIN"] });

  it("HOUSE staff and a Super Admin get the Bonton results' indexes, beside the results", async () => {
    for (const w of [WHO.houseTest, superAdmin(String(CUST_WS))]) {
      const s = await search(w);
      expect(s.status).toBe(200);
      expect(s.body.supplierTags).toEqual({ B: [bontonResult(s).ResultIndex] });
      expect(Object.keys(bontonResult(s)).join()).not.toMatch(/supplier/i); // never on the flight itself
    }
  });

  it("customers never get it: Bonton on, Bonton off, demo, or a customer login in HOUSE", async () => {
    for (const w of [WHO.employee, WHO.outsider, WHO.demo, { ...WHO.employee, ws: HOUSE }]) {
      const s = await search(w);
      expect(s.status).toBe(200);
      expect(hasTags(s)).toBe(false);
      expect(JSON.stringify(s.body)).not.toMatch(/bonton|supplier/i);
    }
  });

  it("switch off, staff: every result is T (no Bonton index)", async () => {
    process.env.SBT_BONTON_ENABLED = "false";
    expect((await search(WHO.houseTest)).body.supplierTags).toEqual({ B: [] });
  });

  it("round trip: both directions tagged for staff, nothing for a customer", async () => {
    const rt = (w: Who) => as(request(app).post("/api/sbt/flights/search"), w)
      .send({ ...SEARCH, JourneyType: 2, splitReturn: true, returnDate: "2027-02-14" });
    const staff = await rt(WHO.houseTest);
    expect(staff.status).toBe(200);
    expect(staff.body.supplierTags.B).toHaveLength(2);
    expect(hasTags(await rt(WHO.employee))).toBe(false);
  });
});

describe("balancer 7 — PG charge in search prices; one domestic/international rule", () => {
  it("with a PG charge set, the search price is the fare-quote price", async () => {
    process.env.SBT_BONTON_PG_CHARGE_PCT = "2";
    const q = await quoteBonton(WHO.employee);
    const listed = bontonResult(q.search).Fare.PublishedFare;
    expect(listed).toBe(q.fq.body.Response.Results.Fare.PublishedFare);
    const plain = (await col("sbtquotes").findOne({ provider: "BONTON" }))!;
    expect(plain.sellingFare).toBe(listed);
  });
});
