// Flight suppliers per workspace (services/flightSuppliers/): the Super Admin
// switches and their rules, the audit log, defaults for new workspaces, the
// migration from the old Bonton allow-list, and that "off" really means no
// call to that supplier — search, quote, checkout, sync and cancel.
// Real: routers, services, models, in-memory Mongo. Stubbed: auth / workspace
// middleware (headers), the TBO service, Bonton's search and client.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
process.env.SBT_BONTON_RULES_PREFETCH = "false";
delete process.env.TBO_ENV;
for (const k of ["BONTON_AUTH_BASE_URL", "BONTON_FLIGHT_BASE_URL"]) process.env[k] = "http://bonton.fictional.invalid/api";
for (const k of ["BONTON_API_KEY", "BONTON_SECRET_KEY"]) process.env[k] = "fictional";

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => { req.user = JSON.parse(String(req.headers["x-test-user"] || "{}")); next(); };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (req: any, _res: any, next: any) => {
    const id = String(req.headers["x-test-ws"] || "");
    req.workspaceId = id;
    req.workspaceObjectId = new mongoose.Types.ObjectId(id);
    req.workspace = { _id: req.workspaceObjectId, status: "ACTIVE", tenantType: "CORPORATE", config: { features: { sbtEnabled: true, flightBookingEnabled: true } } };
    next();
  },
}));
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));
vi.mock("../services/tbo.log.consolidator.js", () => ({ consolidateCertificationLogs: async () => {} }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: async () => ({}) }));

// Every function that reaches TBO's flight API.
const tbo = vi.hoisted(() => ({ calls: [] as string[], fns: {} as Record<string, any> }));
vi.mock("../services/tbo.flight.service.js", async (orig) => {
  const real = await orig<any>();
  const names = ["searchFlights", "searchMultiCity", "getCalendarFare", "getFareQuote", "getPriceRBD", "getFareRule", "getSSR", "bookFlight", "ticketFlight",
    "ticketLCC", "releasePNR", "getBookingDetails", "getBookingDetailsByPNR", "cancelFlight", "getCancellationCharges", "getChangeRequestStatus", "reissueSearch"];
  const out = { ...real };
  for (const n of names) {
    if (!(n in real)) throw new Error(`tbo.flight.service has no ${n}`);
    out[n] = async (...a: any[]) => { tbo.calls.push(n); return tbo.fns[n] ? tbo.fns[n](...a) : { Response: { ResponseStatus: 1, Results: [] } }; };
  }
  return out;
});
const tboAuth = vi.hoisted(() => ({ getAgencyBalance: vi.fn(async () => ({ CashBalance: 1e9 })) }));
vi.mock("../services/tbo.auth.service.js", async (orig) => ({ ...(await orig<any>()), ...tboAuth }));
const bonton = vi.hoisted(() => ({ search: vi.fn(), retrieve: vi.fn() }));
vi.mock("../services/bonton/bontonFlights.js", async (orig) => ({ ...(await orig<any>()), searchBontonOneWay: bonton.search }));
vi.mock("../services/bonton/bontonClient.js", async (orig) => ({
  ...(await orig<any>()), bontonRetrieve: bonton.retrieve, bontonWalletBalance: async () => ({ balance: 1e9, currency: "INR" }),
}));

const { default: flightsRouter } = await import("./sbt.flights.js");
const { default: walletRouter } = await import("./sbt.wallet.js");
const { default: superadminRouter } = await import("./superadmin.workspaces.js");
const { default: CustomerWorkspace } = await import("../models/CustomerWorkspace.js");
const { default: FlightSupplierAudit } = await import("../models/FlightSupplierAudit.js");
const { ensureCustomerWorkspace } = await import("../services/customerWorkspace.service.js");
const { runBontonSync } = await import("../services/bonton/bontonSync.js");
const { runTboStatusSync } = await import("../services/sbtFlightTboSync.js");
const { sweepPendingFlightCancellations } = await import("../services/sbtFlightCancel.js");
const { searchFlightsForApproval } = await import("../services/approvalSearch/search.js");
const { searchFlightsForChat } = await import("../utils/plutoFlightSearch.js");
const { planFlightSuppliers, applyFlightSuppliers, retireAllowList } = await import("../scripts/migrate-flight-suppliers.js");
const { resetSupplierBalanceCache } = await import("../services/supplierBalance.js");

const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);
app.use("/api/sbt/wallet", walletRouter);
app.use("/api/superadmin", superadminRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = "69679a7628330a58d29f2254";
const WS = oid();
const DEMO_WS = oid();
const CUSTOMER = oid();
const EMP = oid();
const SA_ID = oid();
const SA = JSON.stringify({ _id: String(SA_ID), email: "priya@plumtrips.com", roles: ["SUPERADMIN"] });
const ADMIN = JSON.stringify({ _id: String(oid()), email: "a@plumtrips.com", roles: ["ADMIN"] });
const EMPLOYEE = JSON.stringify({ _id: String(EMP), id: String(EMP), sub: String(EMP), email: "asha@cust.test", roles: ["CUSTOMER"] });

const base = "/api/superadmin";
const put = (ws: unknown, supplier: unknown, enabled: unknown, as = SA) =>
  request(app).put(`${base}/workspaces/${ws}/flight-suppliers`).set("x-test-user", as).send({ supplier, enabled });
const get = (ws: unknown, as = SA) => request(app).get(`${base}/workspaces/${ws}/flight-suppliers`).set("x-test-user", as);
const putDefault = (supplier: unknown, enabled: unknown, as = SA) =>
  request(app).put(`${base}/flight-suppliers/defaults`).set("x-test-user", as).send({ supplier, enabled });
const stored = async (id: unknown = WS) => ((await col("customerworkspaces").findOne({ _id: new mongoose.Types.ObjectId(String(id)) })) as any)?.flightSuppliers;
const audits = async (f: any = {}) => (await col("flightsupplieraudits").find(f).sort({ createdAt: 1, _id: 1 }).toArray()) as any[];
const setStored = (v: any, id: unknown = WS) => col("customerworkspaces").updateOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { $set: { flightSuppliers: v } });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("flight-suppliers-test"));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customers", "customerworkspaces", "sbtconfigs", "flightsupplieraudits", "workspacefeatureaudits", "sbtbookings", "sbtquotes", "sbtpayments"]) await col(c).deleteMany({});
  process.env.SBT_BONTON_ENABLED = "true";
  await col("users").insertMany([
    { _id: SA_ID, email: "priya@plumtrips.com", name: "Priya Sharma", roles: ["SUPERADMIN"] },
    { _id: EMP, email: "asha@cust.test", customerId: CUSTOMER, sbtEnabled: true, roles: ["CUSTOMER"] },
  ] as any[]);
  const ws = (o: any) => ({ status: "ACTIVE", config: { features: { sbtEnabled: true, flightBookingEnabled: true } }, sbtOfficialBooking: { enabled: true, creditLimit: 1e7, used: 0 }, ...o });
  await col("customerworkspaces").insertMany([
    ws({ _id: new mongoose.Types.ObjectId(HOUSE), customerId: "house", companyName: "House", config: {} }),
    ws({ _id: WS, customerId: CUSTOMER, companyName: "Example Co", flightSuppliers: { TBO: true, BONTON: false } }),
    ws({ _id: DEMO_WS, customerId: "demo", companyName: "Demo Co", isDemo: true, flightSuppliers: { TBO: true, BONTON: false } }),
  ] as any[]);
  tbo.calls.length = 0;
  tbo.fns = {};
  bonton.search.mockReset().mockResolvedValue([]);
  bonton.retrieve.mockReset().mockResolvedValue({ status: "Confirmed", pnr: "ZZ9K1Q", trv: [] });
  tboAuth.getAgencyBalance.mockClear();
  resetSupplierBalanceCache();
});

/* ═════════ the switches ═════════ */

describe("a workspace's switches", () => {
  it("each supplier turns on and off on its own; every change is audited: who, when, what", async () => {
    expect((await put(WS, "BONTON", true)).status).toBe(200);
    expect(await stored()).toEqual({ TBO: true, BONTON: true });
    expect((await put(WS, "TBO", false)).status).toBe(200);
    expect(await stored()).toEqual({ TBO: false, BONTON: true });
    const r = await put(WS, "TBO", true);
    expect(r.body.suppliers.map((s: any) => [s.id, s.enabled])).toEqual([["TBO", true], ["BONTON", true]]);

    const rows = await audits({ scope: "WORKSPACE" });
    expect(rows.map((a) => [a.supplier, a.from, a.to])).toEqual([["BONTON", false, true], ["TBO", true, false], ["TBO", false, true]]);
    for (const a of rows) {
      expect([String(a.workspaceId), String(a.actorId), a.actorEmail]).toEqual([String(WS), String(SA_ID), "priya@plumtrips.com"]);
      expect(a.createdAt).toBeInstanceOf(Date);
    }
    expect(r.body.history[0]).toMatchObject({ supplier: "TBO", from: false, to: true, by: "Priya Sharma" });
    // The other workspaces are untouched.
    expect(await stored(DEMO_WS)).toEqual({ TBO: true, BONTON: false });
  });

  it("a switch already in that position writes nothing", async () => {
    expect((await put(WS, "TBO", true)).status).toBe(200);
    expect(await audits()).toEqual([]);
  });

  it("no audit row, no change", async () => {
    const spy = vi.spyOn(FlightSupplierAudit, "create").mockRejectedValueOnce(new Error("audit down"));
    const r = await put(WS, "BONTON", true);
    spy.mockRestore();
    expect(r.status).toBe(500);
    expect(await stored()).toEqual({ TBO: true, BONTON: false });
  });

  it("Super Admin only, and only known suppliers", async () => {
    for (const r of [await put(WS, "BONTON", true, ADMIN), await get(WS, ADMIN), await putDefault("BONTON", true, ADMIN), await put(WS, "BONTON", true, EMPLOYEE)]) expect(r.status).toBe(403);
    for (const bad of ["SABRE", "bonton", "TBO.x", "__proto__", ""]) expect((await put(WS, bad, true)).status).toBe(400);
    expect((await put(WS, "BONTON", "yes")).status).toBe(400);
    expect((await put(oid(), "BONTON", true)).status).toBe(404);
    expect(await stored()).toEqual({ TBO: true, BONTON: false });
    expect(await audits()).toEqual([]);
  });

  it("is never in a normal read of the workspace (customers get whole workspaces and config)", async () => {
    const doc = await CustomerWorkspace.findById(WS).lean();
    expect(JSON.stringify(doc)).not.toMatch(/flightSuppliers|BONTON/);
    const list = await request(app).get(`${base}/workspaces`).set("x-test-user", SA);
    expect(JSON.stringify(list.body)).not.toMatch(/flightSuppliers/);
  });

  it("the general workspace update can't write it", async () => {
    await request(app).put(`${base}/workspaces/${WS}`).set("x-test-user", SA).send({ flightSuppliers: { TBO: false, BONTON: false }, phone: "1" });
    expect(await stored()).toEqual({ TBO: true, BONTON: false });
  });
});

describe("at least one supplier stays on", () => {
  it("refuses turning off the last one while flight booking is on; allows it when it is off", async () => {
    const r = await put(WS, "TBO", false);
    expect([r.status, r.body.code]).toEqual([409, "LAST_SUPPLIER"]);
    expect(await stored()).toEqual({ TBO: true, BONTON: false });
    await col("customerworkspaces").updateOne({ _id: WS }, { $set: { "config.features.flightBookingEnabled": false } });
    expect((await put(WS, "TBO", false)).status).toBe(200);
  });

  it("a supplier switched off everywhere doesn't count as the one left", async () => {
    await setStored({ TBO: true, BONTON: true });
    process.env.SBT_BONTON_ENABLED = "false";
    expect((await put(WS, "TBO", false)).body.code).toBe("LAST_SUPPLIER");
  });

  it("HOUSE always has flight booking, whatever its flag says", async () => {
    expect((await put(HOUSE, "TBO", false)).body.code).toBe("LAST_SUPPLIER");
  });

  it("both turned off at the same moment: one stays on", async () => {
    await setStored({ TBO: true, BONTON: true });
    const rs = await Promise.all([put(WS, "TBO", false), put(WS, "BONTON", false)]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(Object.values(await stored()).filter(Boolean)).toHaveLength(1);
  });

  it("flight booking can't be switched on with no supplier", async () => {
    await setStored({ TBO: false, BONTON: false });
    const on = () => request(app).put(`${base}/workspaces/${WS}/features`).set("x-test-user", SA).send({ feature: "flightBookingEnabled", enabled: true });
    expect([(await on()).status, (await on()).body.code]).toEqual([409, "NO_FLIGHT_SUPPLIER"]);
    await setStored({ TBO: true, BONTON: false });
    expect((await on()).status).toBe(200);
  });
});

describe("demo workspaces never get Bonton", () => {
  it("the switch is refused, and a value stored anyway is ignored", async () => {
    const r = await put(DEMO_WS, "BONTON", true);
    expect([r.status, r.body.code]).toEqual([409, "DEMO_WORKSPACE"]);
    await setStored({ TBO: true, BONTON: true }, DEMO_WS);
    await search(DEMO_WS);
    expect(bonton.search).not.toHaveBeenCalled();
    expect((await put(DEMO_WS, "TBO", false)).body.code).toBe("LAST_SUPPLIER");
  });
  it("nor does a demo login in a normal workspace", async () => {
    await setStored({ TBO: true, BONTON: true });
    await search(WS, {}, JSON.stringify({ ...JSON.parse(EMPLOYEE), isDemoUser: true }));
    expect(bonton.search).not.toHaveBeenCalled();
  });
});

/* ═════════ defaults for new workspaces ═════════ */

describe("defaults for new workspaces", () => {
  const create = (o: any = {}) => CustomerWorkspace.create({ customerId: String(oid()), companyName: "New Co", ...o });

  it("TBO on, Bonton off until a Super Admin changes them; changes are audited and leave existing workspaces alone", async () => {
    expect(await stored((await create())._id)).toEqual({ TBO: true, BONTON: false });
    const r = await putDefault("BONTON", true);
    expect(r.status).toBe(200);
    expect(r.body.suppliers.map((s: any) => s.enabled)).toEqual([true, true]);
    expect(r.body.history[0]).toMatchObject({ supplier: "BONTON", from: false, to: true, by: "Priya Sharma" });
    expect((await audits({ scope: "DEFAULT" })).map((a) => [a.supplier, a.from, a.to])).toEqual([["BONTON", false, true]]);
    expect(await stored((await create())._id)).toEqual({ TBO: true, BONTON: true });
    expect(await stored()).toEqual({ TBO: true, BONTON: false });
  });

  it("a new demo workspace never gets Bonton, and always has one supplier", async () => {
    await putDefault("BONTON", true);
    expect(await stored((await create({ isDemo: true }))._id)).toEqual({ TBO: true, BONTON: false });
    expect((await putDefault("TBO", false)).status).toBe(200);
    expect(await stored((await create({ isDemo: true }))._id)).toEqual({ TBO: true, BONTON: false });
    expect((await putDefault("BONTON", false)).body.code).toBe("LAST_SUPPLIER");
  });

  it("a workspace made by the customer upsert gets them too; an existing one is not changed", async () => {
    await putDefault("BONTON", true);
    const c = oid();
    const ws: any = await ensureCustomerWorkspace(String(c));
    expect(await stored(ws._id)).toEqual({ TBO: true, BONTON: true });
    await setStored({ TBO: true, BONTON: false }, ws._id);
    await ensureCustomerWorkspace(String(c));
    expect(await stored(ws._id)).toEqual({ TBO: true, BONTON: false });
  });
});

/* ═════════ off = no call ═════════ */

const DAY = { JourneyType: 1, origin: "DEL", destination: "BOM", departDate: "2027-02-10", adults: 1, children: 0, infants: 0, cabinClass: 2 };
const post = (path: string, body: any, ws: unknown = WS, user = EMPLOYEE) =>
  request(app).post(`/api/sbt/flights${path}`).set("x-test-user", user).set("x-test-ws", String(ws)).send(body);
const search = (ws: unknown = WS, extra: any = {}, user = EMPLOYEE) => post("/search", { ...DAY, ...extra }, ws, user);
const bontonFare = (ri: string) => ({
  ResultIndex: ri, IsLCC: true, IsRefundable: true, Fare: { PublishedFare: 5000, OfferedFare: 4800, BaseFare: 4300, Tax: 700, Currency: "INR" },
  Segments: [[{ Airline: { AirlineCode: "ZZ", FlightNumber: "101" }, Origin: { Airport: { AirportCode: "DEL" }, DepTime: "2027-02-10T06:00:00" },
    Destination: { Airport: { AirportCode: "BOM" }, ArrTime: "2027-02-10T08:10:00" } }]],
});

describe("search", () => {
  it("calls exactly the suppliers that are on", async () => {
    await search();
    expect([tbo.calls.length, bonton.search.mock.calls.length]).toEqual([1, 0]);
    await setStored({ TBO: true, BONTON: true });
    await search();
    expect([tbo.calls.length, bonton.search.mock.calls.length]).toEqual([2, 1]);
  });

  it("TBO off: one-way and domestic return come from Bonton alone, with no TBO call of any kind", async () => {
    await setStored({ TBO: false, BONTON: true });
    process.env.TBO_UserName = "x"; process.env.TBO_Password = "x"; process.env.SBT_TBO_BALANCE_GATE = "true";
    bonton.search.mockImplementation(async () => [bontonFare("X2~a")]);
    const ow = await search();
    expect(ow.status).toBe(200);
    expect(ow.body.Response.Results[0].map((f: any) => f.ResultIndex)).toEqual(["X2~a"]);
    expect(ow.body.Response.TraceId).toBeTruthy();
    const rt = await search(WS, { JourneyType: 2, returnDate: "2027-02-12", splitReturn: true });
    expect(rt.status).toBe(200);
    expect(rt.body.Response.Results.map((l: any[]) => l.length)).toEqual([1, 1]);
    expect(rt.body.Response.TraceId).not.toBe(rt.body.Response.ReturnTraceId);
    delete process.env.TBO_UserName; delete process.env.TBO_Password; delete process.env.SBT_TBO_BALANCE_GATE;
    expect(tbo.calls).toEqual([]);
    expect(tboAuth.getAgencyBalance).not.toHaveBeenCalled();
  });

  it("TBO off and nothing found: an empty list, not an error", async () => {
    await setStored({ TBO: false, BONTON: true });
    const r = await search();
    expect([r.status, r.body.Response.Results]).toEqual([200, [[]]]);
  });

  it("the env master switch turns Bonton off everywhere, whatever the workspace says", async () => {
    await setStored({ TBO: true, BONTON: true });
    process.env.SBT_BONTON_ENABLED = "false";
    await search();
    expect(bonton.search).not.toHaveBeenCalled();
    expect((await get(WS)).body.suppliers[1]).toMatchObject({ id: "BONTON", enabled: true, offEverywhere: true });
    await setStored({ TBO: false, BONTON: true });
    const r = await search();
    expect([r.status, r.body.code]).toEqual([409, "NOT_AVAILABLE"]);
    expect(r.body.error).not.toMatch(/tbo|bonton|supplier/i);
  });
});

describe("TBO off: no TBO call from any other flight route", () => {
  beforeEach(() => setStored({ TBO: false, BONTON: true }));

  it("trips only TBO sells, quotes, add-ons, calendar and probes", async () => {
    const refused = [
      await post("/search-multi-city", { legs: [{ Origin: "DEL", Destination: "BOM" }, { Origin: "BOM", Destination: "GOI" }] }),
      await search(WS, { JourneyType: 3, segments: [] }),
      await search(WS, { JourneyType: 4 }),
      await search(WS, { JourneyType: 2, destination: "DXB", returnDate: "2027-02-12", splitReturn: true }),
      await post("/farequote", { TraceId: "T", ResultIndex: "OB1" }),
      await post("/farerule", { TraceId: "T", ResultIndex: "OB1" }),
      await post("/ssr", { TraceId: "T", ResultIndex: "OB1" }),
      await post("/price-rbd", { TraceId: "T", AirSearchResult: [] }),
      await post("/release", { BookingId: 1 }),
    ];
    for (const r of refused) expect([r.status, r.body.code]).toEqual([409, "NOT_AVAILABLE"]);
    const cal = await post("/calendar", { origin: "DEL", destination: "BOM", month: "2027-02" });
    expect([cal.status, cal.body.fareMap]).toEqual([200, {}]);
    const probe = await post("/special-return-check", { origin: "DEL", destination: "BOM", departDate: "2027-02-10", returnDate: "2027-02-12" });
    expect([probe.status, probe.body.hasLCCResults]).toEqual([200, false]);
    expect(tbo.calls).toEqual([]);
  });

  it("approval search, Pluto and the wallet check", async () => {
    const a = await searchFlightsForApproval({ origin: "DEL", destination: "BOM", departDate: "2027-02-10" }, { userId: String(EMP), workspaceId: WS } as any);
    expect(a.status).toBe(503);
    expect(await searchFlightsForChat({ origin: "DEL", destination: "BOM", departDate: "2027-02-10", workspaceObjectId: WS })).toMatchObject({ ok: false, reason: "SUPPLIER_OFF" });
    const w = await request(app).post("/api/sbt/wallet/check").set("x-test-user", EMPLOYEE).set("x-test-ws", String(WS)).send({ product: "flight", amount: 100, legCount: 1, legs: [{ resultIndex: "OB1" }] });
    expect(w.body).toMatchObject({ sufficient: false });
    expect(tbo.calls).toEqual([]);
    expect(tboAuth.getAgencyBalance).not.toHaveBeenCalled();
  });

  it("a checkout priced before the switch is refused before any money moves", async () => {
    await col("sbtquotes").insertOne({
      quoteId: "Q1", product: "FLIGHT", provider: "TBO", serverDisplayFare: 5000, serverNetFare: 4800, sellingFare: 5000, sourceRef: "T:OB1",
      workspaceId: String(WS), userId: String(EMP), traceIds: ["T"], resultIndexes: ["OB1"], isLCC: true, isMultiCity: false, createdAt: new Date(), searchedAt: new Date(),
    } as any);
    const r = await post("/checkout", {
      kind: "FLIGHT_LCC", mode: "official", quoteIds: ["Q1"],
      request: { TraceId: "T", ResultIndex: "OB1", isLCC: true, Passengers: [{ Title: "Ms", FirstName: "Asha", LastName: "Verma", PaxType: 1, IsLeadPax: true, Gender: 2, Email: "asha@cust.test", ContactNo: "9000000001" }] },
      save: {},
    });
    expect([r.status, r.body.code]).toEqual([503, "FARE_UNAVAILABLE"]);
    expect(await col("sbtpayments").countDocuments({})).toBe(0);
    expect(((await col("customerworkspaces").findOne({ _id: WS })) as any).sbtOfficialBooking.used).toBe(0);
    expect(tbo.calls).toEqual([]);
  });
});

/* ═════════ bookings already made ═════════ */

describe("sync and cancel of bookings already made", () => {
  const booking = (o: any) => ({
    _id: oid(), userId: EMP, workspaceId: WS, customerId: String(CUSTOMER), status: "CONFIRMED", ticketingStatus: "TICKETED", pnr: "AB12CD", bookingId: "900001", isLCC: true,
    origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" }, departureTime: "2027-12-10T06:00:00", arrivalTime: "2027-12-10T08:00:00", totalFare: 5000, passengers: [], ...o,
  });

  it("TBO off: not synced, not swept, cancel and date change go to the travel desk; on again: both resume", async () => {
    const live = booking({});
    const cancelling = booking({ status: "CANCELLED", pnr: "EF34GH", bookingId: "900002", cancellation: { refundStatus: "PENDING", tickets: [{ changeRequestId: 7 }], checkCount: 0 } });
    await col("sbtbookings").insertMany([live, cancelling] as any[]);
    const view = (await get(WS)).body;
    expect(view.suppliers[0].open).toEqual({ upcoming: 1, waiting: 1 });
    await setStored({ TBO: false, BONTON: true });

    expect(await runTboStatusSync({ gapMs: 0 })).toEqual({});
    expect(await sweepPendingFlightCancellations()).toEqual({});
    const as = (r: request.Test) => r.set("x-test-user", EMPLOYEE).set("x-test-ws", String(WS));
    const preview = await as(request(app).get(`/api/sbt/flights/bookings/${live._id}/cancel-preview`));
    expect(preview.body).toMatchObject({ canCancel: false });
    expect(preview.body.reason).toMatch(/travel desk/i);
    const cancel = await as(request(app).post(`/api/sbt/flights/bookings/${live._id}/cancel`)).send({});
    expect([cancel.status, cancel.body.code]).toEqual([409, "TRAVEL_DESK"]);
    const move = await as(request(app).get(`/api/sbt/flights/bookings/${live._id}/reissue-search?departDate=2027-12-12`));
    expect([move.status, move.body.code]).toEqual([409, "TRAVEL_DESK"]);
    expect(tbo.calls).toEqual([]);
    expect(((await col("sbtbookings").findOne({ _id: live._id })) as any).status).toBe("CONFIRMED");

    await setStored({ TBO: true, BONTON: true });
    await runTboStatusSync({ gapMs: 0 });
    await sweepPendingFlightCancellations();
    expect(tbo.calls.sort()).toEqual(["getBookingDetails", "getChangeRequestStatus"]);
  });

  it("Bonton off: its bookings are not read or cancelled online; on again: the sync picks them up", async () => {
    const b = booking({ provider: "BONTON", ticketingStatus: "PENDING", bonton: { bookingCode: "C1", pendingSince: new Date() } });
    const t = booking({ provider: "BONTON", pnr: "IJ56KL", bonton: { bookingCode: "C2" } });
    await col("sbtbookings").insertMany([b, t] as any[]);
    expect(await runBontonSync()).toEqual({});
    const preview = await request(app).get(`/api/sbt/flights/bookings/${t._id}/cancel-preview`).set("x-test-user", EMPLOYEE).set("x-test-ws", String(WS));
    expect(preview.body.canCancel).toBe(false);
    expect(bonton.retrieve).not.toHaveBeenCalled();

    await setStored({ TBO: true, BONTON: true });
    expect(await runBontonSync()).toMatchObject({ "pending:CONFIRMED": 1 });
  });
});

/* ═════════ the migration ═════════ */

describe("migration from the old Bonton allow-list", () => {
  const wipe = () => col("customerworkspaces").updateMany({}, { $unset: { flightSuppliers: 1 } });

  it("plans without writing; applies TBO everywhere and Bonton only from the list, never demo; safe to run twice", async () => {
    await wipe();
    await col("sbtconfigs").insertOne({ key: "global", bontonWorkspaceIds: [HOUSE, String(DEMO_WS), String(oid())] } as any);
    const plan = await planFlightSuppliers();
    expect([plan.total, plan.write.length, plan.demo]).toEqual([3, 3, 1]);
    expect(plan.bonton.map((b) => b.id)).toEqual([HOUSE]);
    expect(plan.skipped.map((s) => s.why).sort()).toEqual(["demo workspace", "no such workspace"]);
    expect(await stored()).toBeUndefined();
    await expect(retireAllowList()).rejects.toThrow(/no flight supplier setting/);

    expect(await applyFlightSuppliers(plan)).toEqual({ workspaces: 3, auditRows: 6, defaults: true });
    expect(await stored(HOUSE)).toEqual({ TBO: true, BONTON: true });
    expect(await stored()).toEqual({ TBO: true, BONTON: false });
    expect(await stored(DEMO_WS)).toEqual({ TBO: true, BONTON: false });
    expect((await get(HOUSE)).body.history[0].by).toBe("Moved from the old list");

    expect((await planFlightSuppliers()).write).toEqual([]);
    expect(await applyFlightSuppliers(await planFlightSuppliers())).toEqual({ workspaces: 0, auditRows: 0, defaults: false });
    expect(await retireAllowList()).toBe(true);
    expect(((await col("sbtconfigs").findOne({ key: "global" })) as any).bontonWorkspaceIds).toBeUndefined();
  });

  it("--bonton-off-all: TBO on everywhere, Bonton off everywhere (HOUSE too); the list only reported", async () => {
    await wipe();
    await col("sbtconfigs").deleteMany({});
    await col("sbtconfigs").insertOne({ key: "global", bontonWorkspaceIds: [HOUSE] } as any);
    const plan = await planFlightSuppliers({ bontonOffAll: true });
    expect([plan.write.length, plan.bonton.length, plan.bontonOffAll]).toEqual([3, 0, true]);
    expect(plan.skipped.map((s) => s.why)).toEqual(["HOUSE (Plumtrips): Bonton off for all"]);
    expect(await applyFlightSuppliers(plan)).toEqual({ workspaces: 3, auditRows: 6, defaults: true });
    expect(await stored(HOUSE)).toEqual({ TBO: true, BONTON: false });
    expect(await stored()).toEqual({ TBO: true, BONTON: false });
    await search();
    expect(bonton.search.mock.calls.length).toBe(0);
  });

  it("before it runs: TBO works as today and Bonton is off", async () => {
    await wipe();
    await search();
    expect([tbo.calls.length, bonton.search.mock.calls.length]).toEqual([1, 0]);
  });
});
