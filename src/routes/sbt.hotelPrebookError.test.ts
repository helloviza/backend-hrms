// apps/backend/src/routes/sbt.hotelPrebookError.test.ts
//
// fix/hotel-prebook-error — TBO PreBook replies that confirm no price
// (dry run 2026-12-20: HTTP 200 carrying Status {Code: 500, "Unexpected Error"}
// and no HotelResult became a 200 with a ₹0 quote). Now: PREBOOK_FAILED, one
// automatic retry on TBO 5xx / timeout / network, never on sold-out or price change.

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
delete process.env.TBO_ENV;
process.env.SBT_PREBOOK_RETRY_DELAY_MS = "0";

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
const logs = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }));
vi.mock("../utils/logger.js", async (orig) => {
  const real = await orig<any>();
  const wrap = (base: any) => new Proxy(base, { get: (t, k) => (k === "warn" || k === "info" || k === "error") ? (...a: any[]) => (logs as any)[k](...a) : t[k] });
  return { ...real, sbtLogger: wrap(real.sbtLogger) };
});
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
    // The hotel master lacks these hotels (as the 8 Goa hotels in QC).
    TBOHotelMaster: { find: () => ({ select: () => ({ lean: async () => [] }), limit: () => ({ lean: async () => [] }) }) },
    TBOCity: { find: () => ({ select: () => ({ lean: async () => [] }), lean: async () => [] }), findOne: () => ({ select: () => ({ lean: async () => null }) }) },
    TBOCountry: { find: () => ({ lean: async () => [] }) },
  };
});
const hotelSvc = vi.hoisted(() => ({ generateHotelVoucher: vi.fn(), getBookingDetail: vi.fn(async (): Promise<any> => null) }));
vi.mock("../services/tbo.hotel.service.js", async (orig) => ({ ...(await orig<any>()), ...hotelSvc }));
const rzp = vi.hoisted(() => ({
  createRazorpayOrder: vi.fn(), fetchRazorpayPayment: vi.fn(), captureRazorpayPayment: vi.fn(), refundRazorpayPayment: vi.fn(),
}));
vi.mock("../services/sbtRazorpay.js", async (orig) => ({ ...(await orig<any>()), ...rzp }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn(async () => ({})) }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: mail.sendMail }));
vi.mock("../utils/companySettings.js", async (orig) => ({
  ...(await orig<any>()),
  getCompanySettings: async () => ({ opsEmail: "ops@test", supportEmail: "support@test", accountManagerEmail: "" }),
}));

/* A real-shaped TBO BookingCode: its third part is the Book's TraceId. */
const TRACE = "42aba0ed-fba0-11f1-afbb-0e468eb22b1e";
const CODE = `H1!TB!1!TB!${TRACE}!TB!N!TB!AFF!`;
const HOTEL_ROOM = {
  Name: ["Deluxe"], BookingCode: CODE, TotalFare: 10000, TotalTax: 1200, NetAmount: 10000,
  DayRates: [[{ BasePrice: 4400 }, { BasePrice: 4400 }]], MealType: "Room_Only", IsRefundable: true,
};
const hotelBody = (code = CODE) => ({ Status: { Code: 200 }, HotelResult: [{ HotelCode: "H1", Currency: "INR", Rooms: [{ ...HOTEL_ROOM, BookingCode: code }] }] });

/** What each TBO PreBook call answers, in order; the last one repeats. */
type Step = { http?: number; body?: unknown } | "timeout" | "network" | "html";
let steps: Step[] = [];
let prebookCalls = 0;
const priced = (total: number, code = CODE) => ({
  Status: { Code: 200, Description: "Successful" },
  HotelResult: [{ HotelCode: "H1", Currency: "INR", Rooms: [{ ...HOTEL_ROOM, BookingCode: code, TotalFare: total, NetAmount: total }] }],
  ValidationInfo: {},
});
const OK = { body: priced(10000) };
const UNEXPECTED = { body: { Status: { Code: 500, Description: "Unexpected Error" } } };
function stubFetch() {
  vi.stubGlobal("fetch", async (url: any) => {
    const u = String(url);
    if (/PreBook/i.test(u)) {
      const step = steps[Math.min(prebookCalls, steps.length - 1)];
      prebookCalls++;
      if (step === "timeout") throw new DOMException("The operation was aborted.", "AbortError");
      if (step === "network") throw new TypeError("fetch failed");
      if (step === "html") return new Response("<html>502 Bad Gateway</html>", { status: 502 });
      return new Response(JSON.stringify(step.body), { status: step.http ?? 200 });
    }
    return new Response(JSON.stringify(hotelBody()), { status: 200 });
  });
}

const { default: hotelsRouter, prebookVerdict, PREBOOK_FAILED_MESSAGE } = await import("./sbt.hotels.js");
const session = await import("../services/sbtSessionAge.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/hotels", hotelsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const BOOKER = oid();
const as = (r: request.Test) =>
  r.set("x-test-user", JSON.stringify({ _id: String(BOOKER), id: String(BOOKER), sub: String(BOOKER), email: "u@test", roles: ["CUSTOMER"] }))
    .set("x-test-ws", String(WS));
/** searchPrice = what the list showed (selling); 10000 net at 0% margin sells for 10000. */
const prebook = (searchPrice = 10000) =>
  as(request(app).post("/api/sbt/hotels/prebook")).send({ BookingCode: CODE, searchPrice, countryCode: "IN" });
const quotes = () => col("sbtquotes").countDocuments({});
const failLogs = () => logs.warn.mock.calls.filter((c: any[]) => c[0] === "[PREBOOK] TBO PreBook failed — no price confirmed");
const retryLogs = () => logs.warn.mock.calls.filter((c: any[]) => c[0] === "[PREBOOK] TBO PreBook failed — retrying once");

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-hotel-prebook-error-test"));
  await mongoose.model("SBTSupplierSearch").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtsuppliersearches"]) await col(c).deleteMany({});
  await col("users").insertOne({ _id: BOOKER, email: "booker@test", sbtEnabled: true, sbtRole: null } as any);
  await col("customerworkspaces").insertOne({ _id: WS, status: "ACTIVE", customerId: oid() } as any);
  await session.recordSupplierSearch("HOTEL", [CODE], new Date(Date.now() - 60_000));
  logs.warn.mockReset(); logs.info.mockReset(); logs.error.mockReset();
  steps = [OK];
  prebookCalls = 0;
  stubFetch();
});
afterEach(() => vi.unstubAllGlobals());

const expectFailed = (r: request.Response, retryable: boolean) => {
  expect(r.status).toBe(502);
  expect(r.body).toMatchObject({ code: "PREBOOK_FAILED", error: PREBOOK_FAILED_MESSAGE, retryable });
  expect(r.body.displayTotalFare).toBeUndefined();
  expect(r.body.quoteId).toBeUndefined();
};

describe("PreBook — TBO did not confirm a price", () => {
  it("TBO 500 inside an HTTP 200 (the dry run), twice → PREBOOK_FAILED after one retry, no quote", async () => {
    steps = [UNEXPECTED];
    const r = await prebook();
    expectFailed(r, true);
    expect(prebookCalls).toBe(2);
    expect(await quotes()).toBe(0);
    expect(retryLogs()).toHaveLength(1);
    expect(failLogs()).toHaveLength(1);
    expect(failLogs()[0][1]).toMatchObject({ reason: "tbo_status", tboStatusCode: 500, tboMessage: "Unexpected Error", attempts: 2 });
  });

  it("retry then success → 200 with the confirmed price and a stored quote", async () => {
    steps = [UNEXPECTED, OK];
    const r = await prebook();
    expect(r.status).toBe(200);
    expect(r.body.displayTotalFare).toBe(10000);
    expect(r.body.priceChanged).toBe(false);
    expect(typeof r.body.quoteId).toBe("string");
    expect(prebookCalls).toBe(2);
    expect(await quotes()).toBe(1);
    expect(failLogs()).toHaveLength(0);
    expect(logs.info.mock.calls.some((c: any[]) => c[0] === "[PREBOOK] TBO PreBook succeeded on retry")).toBe(true);
  });

  it("timeout, then success → retried once, 200", async () => {
    steps = ["timeout", OK];
    const r = await prebook();
    expect(r.status).toBe(200);
    expect(prebookCalls).toBe(2);
  });

  it("network error / HTTP 502 page twice → retried once, then PREBOOK_FAILED", async () => {
    steps = ["network", "html"];
    const r = await prebook();
    expectFailed(r, true);
    expect(prebookCalls).toBe(2);
    expect(failLogs()[0][1]).toMatchObject({ reason: "unreadable", tboStatusCode: 502 });
  });

  it("no hotel in the reply (Status 200, empty HotelResult) → PREBOOK_FAILED, not retried", async () => {
    steps = [{ body: { Status: { Code: 200, Description: "Successful" }, HotelResult: [] } }];
    const r = await prebook();
    expectFailed(r, false);
    expect(prebookCalls).toBe(1);
    expect(await quotes()).toBe(0);
    expect(failLogs()[0][1]).toMatchObject({ reason: "no_room_in_reply" });
  });

  it("a hotel with no room → PREBOOK_FAILED", async () => {
    steps = [{ body: { Status: { Code: 200 }, HotelResult: [{ HotelCode: "H1", Rooms: [] }] } }];
    expectFailed(await prebook(), false);
    expect(prebookCalls).toBe(1);
  });

  it("zero price → PREBOOK_FAILED, not retried, no quote", async () => {
    steps = [{ body: priced(0) }];
    const r = await prebook();
    expectFailed(r, false);
    expect(prebookCalls).toBe(1);
    expect(await quotes()).toBe(0);
    expect(failLogs()[0][1]).toMatchObject({ reason: "no_price_in_reply" });
  });

  it("sold out (a non-5xx TBO status) → PREBOOK_FAILED, not retried", async () => {
    steps = [{ body: { Status: { Code: 400, Description: "Room is not available" } } }];
    const r = await prebook();
    expectFailed(r, false);
    expect(prebookCalls).toBe(1);
    expect(failLogs()[0][1]).toMatchObject({ tboStatusCode: 400, tboMessage: "Room is not available" });
  });

  it("the failure log carries TBO's status only — no guest data, no amounts", async () => {
    steps = [UNEXPECTED];
    await prebook();
    const logged = JSON.stringify(failLogs()[0][1]);
    expect(Object.keys(failLogs()[0][1]).sort()).toEqual(["attempts", "reason", "retryable", "tboMessage", "tboStatusCode", "traceId"]);
    expect(logged).not.toMatch(/Lata|Iyer|@example|98765/);
  });
});

describe("PreBook — unchanged paths", () => {
  it("price changed → 200, priceChanged with the difference, NOT retried", async () => {
    steps = [{ body: priced(10500) }];
    const r = await prebook(10000);
    expect(r.status).toBe(200);
    expect(r.body.priceChanged).toBe(true);
    expect(r.body.priceDiff).toBe(500);
    expect(r.body.displayTotalFare).toBe(10500);
    expect(prebookCalls).toBe(1);
    expect(await quotes()).toBe(1);
  });

  it("a normal success → 200, one call, quote stored", async () => {
    const r = await prebook();
    expect(r.status).toBe(200);
    expect(r.body.displayTotalFare).toBe(10000);
    expect(prebookCalls).toBe(1);
    expect(await quotes()).toBe(1);
  });

  it("ResponseStatus 2 (old TBO shape) still → TBO_FAILED, not retried", async () => {
    steps = [{ body: { ResponseStatus: 2, Error: { ErrorCode: 2, ErrorMessage: "Booking failed" } } }];
    const r = await prebook();
    expect(r.status).toBe(502);
    expect(r.body.code).toBe("TBO_FAILED");
    expect(prebookCalls).toBe(1);
  });
});

describe("prebookVerdict", () => {
  const reply = (data: unknown, httpStatus = 200) => prebookVerdict({ kind: "reply", httpStatus, data } as any);
  it("success needs Status 200 (or none), a room and a positive price", () => {
    expect(reply(priced(10000)).ok).toBe(true);
    expect(reply({ HotelResult: priced(10000).HotelResult }).ok).toBe(true); // no Status node
    expect(reply({ ...priced(10000), Status: { Code: "200" } }).ok).toBe(true);
  });
  it("5xx is retryable; 4xx, empty and zero are not", () => {
    expect(reply({ Status: { Code: 500 } })).toMatchObject({ ok: false, retryable: true });
    expect(reply({ Status: { Code: 503 } })).toMatchObject({ ok: false, retryable: true });
    expect(reply({}, 500)).toMatchObject({ ok: false, retryable: true, reason: "tbo_http_5xx" });
    expect(reply({ Status: { Code: 201 } })).toMatchObject({ ok: false, retryable: false });
    expect(reply({ Status: { Code: 200 } })).toMatchObject({ ok: false, retryable: false, reason: "no_room_in_reply" });
    expect(reply(priced(-5))).toMatchObject({ ok: false, retryable: false, reason: "no_price_in_reply" });
  });
  it("a negative-margin room is still a success (price checks the supplier total, not the margin)", () => {
    // Margin is applied later; the verdict only needs TBO's own price > 0.
    expect(reply(priced(1)).ok).toBe(true);
  });
});
