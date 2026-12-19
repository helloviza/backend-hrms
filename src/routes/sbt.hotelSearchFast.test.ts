// apps/backend/src/routes/sbt.hotelSearchFast.test.ts
//
// perf/hotel-search-fast:
//   - TBO is asked in calls of 50 hotels (was 100), ResponseTime 8 (was 23)
//   - a slow call: the first reply comes at the budget with what is priced and
//     moreComing; the late hotels come through POST /search/more, priced,
//     recorded on the SAME session clock, and go through PreBook as any other
//   - a call that times out is retried once; twice = its hotels are left out
//     quietly (no error to the user)
//   - 3-min cache of TBO's raw reply: a repeat search makes no TBO call, each
//     workspace still gets its own margin, the session clock starts at the
//     cached reply's time; different dates miss; expiry after 3 min
//   - without a budget (approvals, Pluto, concierge) everything comes at once
//   - F22 price floor: margin on max(TotalFare, NetAmount − TDS)
//
// Real: hotels router, search service, session-age records, in-memory Mongo.
// Stubbed: auth / workspace (headers), TBO over fetch, the margin percent per workspace.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
delete process.env.TBO_ENV;
delete process.env.SBT_SEARCH_BATCH_SIZE;
delete process.env.SBT_SEARCH_TBO_RESPONSE_S;
delete process.env.SBT_HOTEL_AREA_SEARCH_ENABLED;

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
vi.mock("../services/tbo.auth.service.js", async (orig) => ({ ...(await orig<any>()), getTBOToken: async () => "tok" }));
vi.mock("../services/tbo.hotel.shared.js", async (orig) => ({ ...(await orig<any>()), hotelAuthHeader: () => "Basic test" }));
vi.mock("../services/tbo.session.helper.js", () => ({
  withTBOSessionRetry: async (fn: (t: string) => Promise<unknown>) => fn("tok"),
}));
vi.mock("../jobs/static-data-refresh.js", async (orig) => {
  const real = await orig<any>();
  return {
    normalizeSearch: real.normalizeSearch,
    resolveCityCodeAgainstCatalog: () => null,
    resolveCityCode: () => null,
    TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }), limit: () => ({ lean: async () => [] }) }) },
    TBOCity: { find: () => ({ select: () => ({ lean: async () => [] }), lean: async () => [] }), findOne: () => ({ select: () => ({ lean: async () => null }) }) },
    TBOCountry: { find: () => ({ lean: async () => [] }) },
  };
});
// The workspace's hotel margin, by workspace id (domestic; every hotel here is in India).
const margins = vi.hoisted(() => ({ byWs: new Map<string, number>() }));
vi.mock("../services/sbtMargin.js", async (orig) => {
  const real = await orig<any>();
  return {
    ...real,
    resolveMargin: async (ws: unknown, _p: string, international: boolean) => ({
      pct: margins.byWs.get(String(ws)) ?? 0, source: "OVERRIDE", overrideId: null, defaultsVersion: 1, international,
    }),
    hotelCountries: async (codes: string[]) => new Map(codes.map((c) => [String(c), "IN"])),
  };
});

// ── TBO over fetch ──────────────────────────────────────────────────────────
// Each Search call answers by its batch (first hotel code → batch index):
//   "ok" at once, a delay in ms, "hang" (until our timeout aborts it).
type Answer = "ok" | "hang" | number;
let plan: (batch: number, attempt: number) => Answer = () => "ok";
let searchCalls: Array<{ codes: string[]; responseTime: number; batch: number }> = [];
const attempts = new Map<number, number>();
const codeOf = (i: number) => `H${String(i).padStart(3, "0")}`;
const roomOf = (code: string, fare = 1000) => ({
  Name: ["Deluxe"], BookingCode: `${code}!TB!1!TB!trace-${code}!TB!N`, TotalFare: fare, TotalTax: 100,
  DayRates: [[{ BasePrice: fare - 100 }]], MealType: "Room_Only", IsRefundable: true,
});
function stubFetch() {
  vi.stubGlobal("fetch", async (url: any, init?: any) => {
    const u = String(url);
    const body = JSON.parse(String(init?.body || "{}"));
    if (/PreBook/i.test(u)) {
      const code = String(body.BookingCode || "");
      const hotelCode = code.split("!TB!")[0];
      return new Response(JSON.stringify({
        Status: { Code: 200 }, ResponseStatus: 1, ValidationInfo: {},
        HotelResult: [{ HotelCode: hotelCode, Currency: "INR", Rooms: [{ ...roomOf(hotelCode), BookingCode: code, NetAmount: 1000 }] }],
      }), { status: 200 });
    }
    // Search
    const codes = String(body.HotelCodes || "").split(",");
    const batch = Math.floor(Number(codes[0].slice(1)) / 50);
    const attempt = attempts.get(batch) ?? 0;
    attempts.set(batch, attempt + 1);
    searchCalls.push({ codes, responseTime: body.ResponseTime, batch });
    const answer = plan(batch, attempt);
    const reply = () => new Response(JSON.stringify({
      Status: { Code: 200 }, HotelResult: codes.map((c) => ({ HotelCode: c, Currency: "INR", Rooms: [roomOf(c)] })),
    }), { status: 200 });
    if (answer === "ok") return reply();
    return new Promise<Response>((resolve, reject) => {
      const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
      if (init?.signal?.aborted) return abort();
      init?.signal?.addEventListener("abort", abort);
      if (typeof answer === "number") setTimeout(() => resolve(reply()), answer);
    });
  });
}

const { default: hotelsRouter } = await import("./sbt.hotels.js");
const { default: SBTHotelSearchLate } = await import("../models/SBTHotelSearchLate.js");
const { searchHotels, clearHotelSearchCache, SEARCH_CACHE_TTL_MS } = await import("../services/tbo.hotel.search.service.js");
const { hotelMarginBase, applyMarginWithFloor } = await import("../utils/margin.js");
const session = await import("../services/sbtSessionAge.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const oid = () => new mongoose.Types.ObjectId();
const WS_A = String(oid());
const WS_B = String(oid());
const userOf = (id = String(oid())) => ({ _id: id, id, sub: id, email: "booker@example.test", roles: ["CUSTOMER"] });
const USER = userOf();
const codes = (n: number) => Array.from({ length: n }, (_, i) => codeOf(i));
const searchInput = (n = 400, extra: Record<string, unknown> = {}) => ({
  HotelCodes: codes(n), CityName: "Bengaluru", CountryCode: "IN",
  CheckIn: "2027-03-10", CheckOut: "2027-03-11", Rooms: [{ Adults: 2, Children: 0 }], GuestNationality: "IN", ...extra,
});
const post = (path: string, body: unknown, user: any = USER, ws = WS_A) =>
  request(app).post(`/api/sbt/hotels${path}`).set("x-test-user", JSON.stringify(user)).set("x-test-ws", ws).send(body);
/** Ask /search/more as the browser does (Cursor carried) until moreComing is false. */
async function drainMore(searchId: string, user: any = USER) {
  const late: any[] = [];
  let cursor = 0;
  let body: any;
  let calls = 0;
  do {
    body = (await post("/search/more", { SearchId: searchId, Cursor: cursor }, user)).body;
    calls++;
    late.push(...body.Hotels);
    cursor = body.Cursor;
  } while (body.moreComing && calls < 40);
  return { late, cursor, last: body, calls };
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const db = mongoose.connection.db!;
  await db.collection("users").insertOne({ _id: new mongoose.Types.ObjectId(USER.id), email: USER.email, sbtEnabled: true, sbtRole: null } as any);
  for (const ws of [WS_A, WS_B]) {
    await db.collection("customerworkspaces").insertOne({ _id: new mongoose.Types.ObjectId(ws), status: "ACTIVE", customerId: oid() } as any);
  }
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  plan = () => "ok";
  searchCalls = [];
  attempts.clear();
  clearHotelSearchCache();
  await SBTHotelSearchLate.deleteMany({});
  margins.byWs.clear();
  stubFetch();
  process.env.SBT_SEARCH_CALL_TIMEOUT_MS = "300";
  process.env.SBT_HOTEL_FIRST_RESULTS_MS = "150";
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.SBT_SEARCH_CALL_TIMEOUT_MS;
  delete process.env.SBT_HOTEL_FIRST_RESULTS_MS;
});

describe("batches of 50, TBO allowed 8 s", () => {
  it("400 hotels = 8 calls of 50, ResponseTime 8; every hotel back, once", async () => {
    const r: any = await searchHotels(searchInput(400) as any);
    expect(r.ok).toBe(true);
    expect(searchCalls).toHaveLength(8);
    expect(searchCalls.every((c) => c.codes.length === 50 && c.responseTime === 8)).toBe(true);
    expect(new Set(searchCalls.flatMap((c) => c.codes)).size).toBe(400);
    expect(r.hotels).toHaveLength(400);
    expect(r.pending ?? null).toBeNull();
  });

  it("no budget (approvals / Pluto / concierge): waits for a slow call — everything at once", async () => {
    plan = (b) => (b === 7 ? 200 : "ok");
    const r: any = await searchHotels(searchInput(400) as any);
    expect(r.hotels).toHaveLength(400);
    expect(r.pending ?? null).toBeNull();
  });
});

describe("a slow call: first page at the budget, the rest after", () => {
  it("service: 7 batches at the budget with `pending`; the late batch priced like the first page", async () => {
    margins.byWs.set(WS_A, 10);
    plan = (b) => (b === 7 ? 250 : "ok");
    const t0 = Date.now();
    const r: any = await searchHotels({ ...searchInput(400), workspaceId: WS_A } as any, { firstResultsMs: 100 });
    expect(Date.now() - t0).toBeLessThan(240);
    expect(r.hotels).toHaveLength(350);
    expect(r.pending.outstanding()).toBe(1);
    await r.pending.waitForMore(2000);
    const late = await r.pending.takeMore();
    expect(late).toHaveLength(50);
    expect(late.every((h: any) => h.Rooms[0]._displayTotalFare === 1100 && h._marginPercent === 10)).toBe(true);
    expect(r.pending.outstanding()).toBe(0);
    expect(await r.pending.takeMore()).toEqual([]);
  });

  it("everything in before the budget: no `pending`", async () => {
    const r: any = await searchHotels(searchInput(100) as any, { firstResultsMs: 1000 });
    expect(r.hotels).toHaveLength(100);
    expect(r.pending ?? null).toBeNull();
  });

  it("nothing priced by the budget: waits for the first batch — never an empty first page", async () => {
    plan = (b) => (b === 0 ? 200 : 400);
    const r: any = await searchHotels(searchInput(100) as any, { firstResultsMs: 50 });
    expect(r.hotels).toHaveLength(50);
    expect(r.pending.outstanding()).toBe(1);
  });

  it("route: moreComing, then /search/more brings the late hotels on the SAME session clock; one goes through PreBook", async () => {
    plan = (b) => (b === 7 ? 250 : "ok");
    const first = await post("/search", searchInput(400));
    expect(first.status).toBe(200);
    expect(first.body.moreComing).toBe(true);
    expect(first.body.Hotels).toHaveLength(350);
    const lateCode = codeOf(399);
    expect(first.body.Hotels.some((h: any) => h.HotelCode === lateCode)).toBe(false);

    const { late, cursor, last } = await drainMore(first.body.SearchId);
    expect(late).toHaveLength(50);
    expect(last.moreComing).toBe(false);
    // Customer shape: no net / cost keys, like the first page.
    expect(late[0].Rooms[0]).toHaveProperty("_displayTotalFare");
    expect(late[0].Rooms[0]).not.toHaveProperty("TotalFare");
    expect(late[0]).not.toHaveProperty("_marginPercent");

    // One clock: the late BookingCode is recorded at the first page's time.
    const firstCode = first.body.Hotels[0].Rooms[0].BookingCode;
    const lateBooking = late.find((h) => h.HotelCode === lateCode).Rooms[0].BookingCode;
    const a = await session.searchedAtOf("HOTEL", firstCode);
    const b = await session.searchedAtOf("HOTEL", lateBooking);
    expect(a).toBeTruthy();
    expect(b?.getTime()).toBe(a?.getTime());
    expect(new Date(first.body.sessionExpiresAt).getTime()).toBe(a!.getTime() + 40 * 60_000);

    // The late hotel books exactly as any other: PreBook finds its session.
    const pre = await post("/prebook", { BookingCode: lateBooking, searchPrice: late.find((h) => h.HotelCode === lateCode).Rooms[0]._displayTotalFare });
    expect(pre.status).toBe(200);
    expect(pre.body.priceChanged).toBe(false);
    expect(new Date(pre.body.sessionExpiresAt).getTime()).toBe(a!.getTime() + 40 * 60_000);

    // Done: asking again past the end answers "nothing more" at once.
    const t0 = Date.now();
    const after = await post("/search/more", { SearchId: first.body.SearchId, Cursor: cursor });
    expect(after.body).toMatchObject({ Hotels: [], moreComing: false });
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("route: another user's (or an unknown) SearchId → nothing, never an error", async () => {
    plan = (b) => (b === 1 ? 300 : "ok");
    const first = await post("/search", searchInput(100));
    expect(first.body.moreComing).toBe(true);
    const other = userOf();
    await mongoose.connection.db!.collection("users").insertOne({ _id: new mongoose.Types.ObjectId(other.id), email: "other@example.test", sbtEnabled: true } as any);
    const theirs = await post("/search/more", { SearchId: first.body.SearchId }, other);
    expect(theirs.status).toBe(200);
    expect(theirs.body).toMatchObject({ Hotels: [], moreComing: false });
    const unknown = await post("/search/more", { SearchId: "nope" });
    expect(unknown.body).toMatchObject({ Hotels: [], moreComing: false });
  });
});

describe("timeouts: one retry, then left out quietly", () => {
  it("a call that times out once is retried and its hotels shown", async () => {
    plan = (b, attempt) => (b === 2 && attempt === 0 ? "hang" : "ok");
    const r: any = await searchHotels(searchInput(200) as any);
    expect(r.hotels).toHaveLength(200);
    expect(searchCalls.filter((c) => c.batch === 2)).toHaveLength(2);
  });

  it("twice: those 50 hotels are left out, the rest shown, no error (service and route)", async () => {
    plan = (b) => (b === 3 ? "hang" : "ok");
    const warn = vi.spyOn((await import("../utils/logger.js")).sbtLogger, "warn");
    const r: any = await searchHotels(searchInput(200) as any);
    expect(r.ok).toBe(true);
    expect(r.hotels).toHaveLength(150);
    expect(searchCalls.filter((c) => c.batch === 3)).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("batch dropped after one retry"), expect.objectContaining({ batch: 3 }));

    attempts.clear();
    clearHotelSearchCache();
    const first = await post("/search", searchInput(200, { CheckIn: "2027-03-12", CheckOut: "2027-03-13" }));
    expect(first.status).toBe(200);
    const got = [...first.body.Hotels, ...(first.body.moreComing ? (await drainMore(first.body.SearchId)).late : [])];
    expect(got).toHaveLength(150);
  });

  it("every call fails twice: the same 'temporarily unavailable' as today", async () => {
    plan = () => "hang";
    const r: any = await searchHotels(searchInput(100) as any);
    expect(r).toMatchObject({ ok: false, status: 502, code: "HOTEL_API_ERROR" });
  });
});

describe("3-min cache of TBO's raw reply", () => {
  it("repeat search: no TBO call; each workspace gets its own margin; the session starts at the cached reply", async () => {
    margins.byWs.set(WS_A, 10);
    margins.byWs.set(WS_B, 20);
    const a: any = await searchHotels({ ...searchInput(100), workspaceId: WS_A } as any);
    expect(searchCalls).toHaveLength(2);
    expect(a.hotels[0].Rooms[0]._displayTotalFare).toBe(1100);

    await new Promise((r) => setTimeout(r, 20));
    const b: any = await searchHotels({ ...searchInput(100), workspaceId: WS_B } as any);
    expect(searchCalls).toHaveLength(2); // cache hit
    expect(b.hotels).toHaveLength(100);
    expect(b.hotels[0].Rooms[0]._displayTotalFare).toBe(1200);
    expect(b.hotels[0]._marginPercent).toBe(20);
    expect(b.searchTs).toBeLessThanOrEqual(a.searchTs); // never a longer session than TBO's codes
    // The cached copy was not changed by a search's pricing.
    const again: any = await searchHotels({ ...searchInput(100), workspaceId: WS_A } as any);
    expect(again.hotels[0].Rooms[0]._displayTotalFare).toBe(1100);
  });

  it("other dates / rooms / nationality: a miss", async () => {
    await searchHotels(searchInput(50) as any);
    await searchHotels(searchInput(50, { CheckOut: "2027-03-12" }) as any);
    await searchHotels(searchInput(50, { Rooms: [{ Adults: 1, Children: 0 }] }) as any);
    await searchHotels(searchInput(50, { GuestNationality: "AE" }) as any);
    expect(searchCalls).toHaveLength(4);
  });

  it("after 3 minutes: TBO is asked again", async () => {
    await searchHotels(searchInput(50) as any);
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: now + SEARCH_CACHE_TTL_MS + 1000 });
    await searchHotels(searchInput(50) as any);
    expect(searchCalls).toHaveLength(2);
  });

  it("a cache hit through the route still records the hotels, so PreBook accepts them", async () => {
    await searchHotels(searchInput(50) as any);
    const r = await post("/search", searchInput(50));
    expect(searchCalls).toHaveLength(1);
    expect(r.body.moreComing).toBe(false);
    const code = r.body.Hotels[0].Rooms[0].BookingCode;
    expect(await session.searchedAtOf("HOTEL", code)).toBeTruthy();
    expect((await post("/prebook", { BookingCode: code })).status).toBe(200);
  });
});

describe("F22 price floor: margin on max(TotalFare, NetAmount − TDS)", () => {
  it("published fare (Net = Total + TDS): TotalFare; net above it: net − TDS; no net: TotalFare", () => {
    const published = { TotalFare: 1356.48, NetAmount: 1359.69, PriceBreakUp: [{ AgentCommission: 160.52 }] };
    expect(hotelMarginBase(published)).toBe(1356.48); // 1359.69 − 3.21
    expect(hotelMarginBase({ TotalFare: 1000, NetAmount: 1100, PriceBreakUp: [{ AgentCommission: 100 }] })).toBe(1098);
    expect(hotelMarginBase({ TotalFare: 1000 })).toBe(1000);
    expect(hotelMarginBase({ NetAmount: 900 })).toBe(900);
    expect(applyMarginWithFloor(hotelMarginBase({ TotalFare: 1000, NetAmount: 1100 }), 0, null)).toBe(1100);
  });

  it("PreBook charges from the lifted base", async () => {
    const BC = "H900!TB!1!TB!trace-x!TB!N";
    await session.recordHotelSearch(new Date(), [{ bookingCode: BC, international: false }]);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({
      Status: { Code: 200 }, ResponseStatus: 1, ValidationInfo: {},
      HotelResult: [{ HotelCode: "H900", Currency: "INR", Rooms: [{ ...roomOf("H900"), BookingCode: BC, TotalFare: 1000, NetAmount: 1100 }] }],
    }), { status: 200 }));
    const r = await post("/prebook", { BookingCode: BC });
    expect(r.status).toBe(200);
    expect(r.body.displayTotalFare).toBe(1100);
  });
});

describe("search state in Mongo: any instance answers /search/more", () => {
  const until = async (fn: () => Promise<boolean>, ms = 5000) => {
    const end = Date.now() + ms;
    while (!(await fn()) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  };

  it("late hotels are stored customer-shaped with a 10-min TTL; one search = few reads and writes", async () => {
    const creates = vi.spyOn(SBTHotelSearchLate, "create");
    const finds = vi.spyOn(SBTHotelSearchLate, "find");
    plan = (b) => (b === 7 ? 250 : "ok");
    const first = await post("/search", searchInput(400));
    expect(first.body.moreComing).toBe(true);
    const { late, calls } = await drainMore(first.body.SearchId);
    expect(late).toHaveLength(50);
    await until(async () => (await SBTHotelSearchLate.countDocuments({ searchId: first.body.SearchId, kind: "end" })) === 1);

    const rows = await SBTHotelSearchLate.find({ searchId: first.body.SearchId }).sort({ seq: 1 }).lean();
    expect(rows.map((r) => r.kind)).toEqual(["start", "batch", "end"]);
    expect(rows.every((r) => r.userId === USER.id)).toBe(true);
    const stored = JSON.stringify(rows[1].hotels);
    for (const k of ['"TotalFare"', '"NetAmount"', '"_marginPercent"', '"RecommendedSellingRate"', '"AgentCommission"']) {
      expect(stored).not.toContain(k);
    }
    const ttl = (await SBTHotelSearchLate.collection.indexes()).find((i) => i.key?.createdAt === 1);
    expect(ttl?.expireAfterSeconds).toBe(600);

    // Writes: start + one per late group + end. Reads: one per /search/more poll.
    const mine = (c: any[]) => (c[0] as any)?.searchId === first.body.SearchId;
    expect(creates.mock.calls.filter(mine)).toHaveLength(3);
    const reads = finds.mock.calls.filter(mine).length;
    expect(reads).toBeGreaterThanOrEqual(calls);
    expect(reads).toBeLessThanOrEqual(calls * 7);
    creates.mockRestore();
    finds.mockRestore();
  });

  it("rows written by ANOTHER instance are served here; the Cursor makes repeats safe", async () => {
    const searchId = "from-another-instance";
    const hotel = (code: string) => ({ HotelCode: code, Rooms: [{ BookingCode: `${code}!TB!1`, _displayTotalFare: 1100 }] });
    await SBTHotelSearchLate.create([
      { searchId, seq: 0, kind: "start", userId: USER.id },
      { searchId, seq: 1, kind: "batch", userId: USER.id, hotels: [hotel("X1"), hotel("X2")] },
    ]);
    const a = (await post("/search/more", { SearchId: searchId, Cursor: 0 })).body;
    expect(a).toMatchObject({ Cursor: 1, moreComing: true });
    expect(a.Hotels.map((h: any) => h.HotelCode)).toEqual(["X1", "X2"]);
    // The same Cursor again (a retried request) gives the same hotels, no more.
    const again = (await post("/search/more", { SearchId: searchId, Cursor: 0 })).body;
    expect(again.Hotels).toHaveLength(2);

    await SBTHotelSearchLate.create([
      { searchId, seq: 2, kind: "batch", userId: USER.id, hotels: [hotel("X3")] },
      { searchId, seq: 3, kind: "end", userId: USER.id },
    ]);
    const b = (await post("/search/more", { SearchId: searchId, Cursor: 1 })).body;
    expect(b).toMatchObject({ Cursor: 3, moreComing: false });
    expect(b.Hotels.map((h: any) => h.HotelCode)).toEqual(["X3"]);
  });

  it("rows gone (expired / deleted) mid-search: nothing more, quietly", async () => {
    plan = (b) => (b === 1 ? 1500 : "ok");
    const first = await post("/search", searchInput(100));
    expect(first.body.moreComing).toBe(true);
    await SBTHotelSearchLate.deleteMany({ searchId: first.body.SearchId });
    const r = await post("/search/more", { SearchId: first.body.SearchId, Cursor: 0 });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ Hotels: [], moreComing: false });
  });

  it("the pricing instance went away (no end row): done once the search is 60 s old", async () => {
    const searchId = "abandoned";
    const old = new Date(Date.now() - 61_000);
    await SBTHotelSearchLate.create([
      { searchId, seq: 0, kind: "start", userId: USER.id, createdAt: old },
      { searchId, seq: 1, kind: "batch", userId: USER.id, hotels: [{ HotelCode: "Z1", Rooms: [] }], createdAt: old },
    ]);
    const t0 = Date.now();
    const r = (await post("/search/more", { SearchId: searchId, Cursor: 0 })).body;
    expect(r).toMatchObject({ Cursor: 1, moreComing: false });
    expect(r.Hotels).toHaveLength(1);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it("Mongo refuses the start row: the first page still comes back, with no 'more coming'", async () => {
    const real = SBTHotelSearchLate.create.bind(SBTHotelSearchLate);
    const spy = vi.spyOn(SBTHotelSearchLate, "create").mockImplementation(((doc: any, ...rest: any[]) =>
      doc?.kind === "start" ? Promise.reject(new Error("db down")) : (real as any)(doc, ...rest)) as any);
    plan = (b) => (b === 7 ? 250 : "ok");
    const first = await post("/search", searchInput(400));
    expect(first.status).toBe(200);
    expect(first.body.Hotels).toHaveLength(350);
    expect(first.body.moreComing).toBe(false);
    spy.mockRestore();
  });
});
