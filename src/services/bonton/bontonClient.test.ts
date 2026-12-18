// apps/backend/src/services/bonton/bontonClient.test.ts
//
// The Bonton client, its error map and its shape converters, against replies
// shaped exactly like Bonton's docs (docs-flight.bontonholidays.com) — all
// data fictional. fetch is stubbed: no request leaves the process.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from "vitest";
import { constants, createGzip, gzipSync } from "node:zlib";

process.env.NODE_ENV = "test";
// Fictional hosts and keys (dead port): the stubbed fetch answers everything.
process.env.BONTON_AUTH_BASE_URL = "http://127.0.0.1:9/api";
process.env.BONTON_FLIGHT_BASE_URL = "http://127.0.0.1:9/api";
process.env.BONTON_API_KEY = "fictional-api-key";
process.env.BONTON_SECRET_KEY = "fictional-secret";

const {
  bontonSearch, newSearchStats, mergeSearchLines, bontonFareQuote, bontonSsrMealBaggage, bontonBook, bontonRetrieve,
  bontonAmendmentInitiate, bontonWalletBalance, clearBontonToken, bontonTokenStatus,
  fareQuoteRefusalCode,
} = await import("./bontonClient.js");
const { BontonError, BONTON_ERROR_CODES, classifyBookError, refusalBeforeMoney, bookingStateOf, amendmentStateOf } =
  await import("./bontonErrors.js");
const { tboResultOfFlight, tboQuoteResults, tboSsrOfMealBaggage, bontonSessionTtlMs, bontonPaxProblem, bontonPax, bontonFigures } =
  await import("./bontonShape.js");
const { runInTestContext } = await import("../houseSbt.js");

/* ── docs-shaped fixtures (fictional) ── */
const SEARCH_FLT = {
  fltseg: [{
    adtbag: "15", adtcbag: "7", cabcls: "ECONOMY", trpin: "1", segin: "0", airco: "ZZ", airna: "Example Air", fltno: "101",
    farcls: "SAVER", opcar: "ZZ", seatavl: 9, orgapco: "DEL", orgapna: "Delhi Intl", orgctco: "DEL", orgctna: "Delhi", orgter: "3",
    laymin: 0.0, deptm: "2027-02-10T06:00:00", desapco: "BOM", desapna: "Mumbai Intl", desctco: "BOM", desctna: "Mumbai", dester: "1",
    arrtm: "2027-02-10T08:10:00", dur: "02h 10m", durtj: 130, mulstp: 0, isrf: true, isreturn: false, stopov: false,
  }],
  id: "FX-FLIGHT-0001", isret: false, islcc: true, isrf: true, cur: "INR", isdom: true,
  purpr: 4800.0, tax: 700.0, salpr: 5000.0, stdt: "2027-02-10T06:00:00", tId: "FX-TRACE-0001",
};
const QUOTE_DATA = {
  seg: [{
    adtbag: "15", adtcbg: "7", cbcls: "ECONOMY", trpin: 1, segin: 0, airco: "ZZ", airnm: "Example Air", fltno: "101", frcls: "SAVER",
    opcr: "ZZ", orgapc: "DEL", orgapn: "Delhi Intl", orgtrm: "3", orgctc: "DEL", orgctn: "Delhi", orgcoc: "IN", orgcon: "India",
    deptm: "2027-02-10T06:00:00", desapc: "BOM", desapn: "Mumbai Intl", destrm: "1", desctc: "BOM", desctn: "Mumbai", descoc: "IN",
    descon: "India", arrtm: "2027-02-10T08:10:00", ttldur: "02h 10m", ttldurtj: 130, lyovm: 0, lcc: true, isrf: true, stov: false, isr: false, stpt: "",
  }],
  adt: 1, chd: 0, inf: 0, err: "",
  far: [{ cur: "INR", prpr: 4850.0, tax: 700.0, comm: 0.0, tds: 0.0, slpr: 5050.0 }],
  ow: { islcc: true, isrf: true },
  isr: false, isg: true, isgm: false, isp: false, ispcd: false, isrf: true, isadr: false, isd: true, isprc: true,
  sstm: 29, prpr: 4850.0, tax: 700.0, slpr: 5050.0, cur: "INR", dId: "FX-DETAIL-0001", nts: { rmk: "SAVER" },
};
const ok = (data: unknown) => ({ success: true, message: "Success", errorCode: null, data });
const fail = (errorCode: string, message = "fail") => ({ success: false, message, errorCode, data: null });

type Reply = { status?: number; json?: unknown; raw?: Buffer | string; headers?: Record<string, string> };
const routes: Array<{ match: (url: string, init: any) => boolean; reply: (url: string, init: any) => Reply }> = [];
const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: any }> = [];
let tokenSeq = 0;

function respond(r: Reply): Response {
  const body = r.raw ?? JSON.stringify(r.json ?? null);
  return new Response(body as any, { status: r.status ?? 200, headers: r.headers ?? {} });
}
const fetchBase = async (url: string, init: any = {}) => {
  const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  calls.push({ url, method: init.method, headers, body: init.body ? JSON.parse(init.body) : undefined });
  if (url.endsWith("/auth/v2/auth")) {
    return respond({ json: { status: true, token: `tok-${++tokenSeq}`, expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString() } });
  }
  const route = routes.find((r) => r.match(url, init));
  if (!route) return respond({ status: 404, json: null });
  return respond(route.reply(url, init));
};
const fetchStub = vi.fn(fetchBase);
vi.stubGlobal("fetch", fetchStub);
afterAll(() => vi.unstubAllGlobals());

const on = (path: string, reply: Reply | ((url: string, init: any) => Reply)) =>
  routes.push({ match: (u) => u.endsWith(path), reply: typeof reply === "function" ? reply : () => reply });
const apiCalls = () => calls.filter((c) => !c.url.endsWith("/auth/v2/auth"));
const tokenCalls = () => calls.filter((c) => c.url.endsWith("/auth/v2/auth"));

beforeEach(() => {
  routes.length = 0;
  calls.length = 0;
  fetchStub.mockClear();
  clearBontonToken();
});

describe("token", () => {
  it("is fetched once and reused (24 h), sent as a Bearer header; keys only in the token call", async () => {
    on("/flightapi/fare-quote", { json: ok(QUOTE_DATA) });
    await bontonFareQuote({ id: "a", rId: "", sId: "s", owtId: "t", rwtId: "" });
    await bontonFareQuote({ id: "a", rId: "", sId: "s", owtId: "t", rwtId: "" });
    expect(tokenCalls()).toHaveLength(1);
    expect(tokenCalls()[0].body).toEqual({ apiKey: "fictional-api-key", secretKey: "fictional-secret" });
    expect(apiCalls().every((c) => c.headers.authorization === `Bearer tok-${tokenSeq}`)).toBe(true);
    expect(apiCalls().every((c) => !JSON.stringify(c.body || {}).includes("fictional-secret"))).toBe(true);
    expect(bontonTokenStatus().cached).toBe(true);
  });

  it("AUTH003 (token expired): a new token, the same request once more", async () => {
    let n = 0;
    on("/flightapi/fare-quote", () => (++n === 1 ? { status: 401, json: fail("AUTH003", "Token expired") } : { json: ok(QUOTE_DATA) }));
    const d = await bontonFareQuote({ id: "a", rId: "", sId: "s", owtId: "t", rwtId: "" });
    expect(d.dId).toBe("FX-DETAIL-0001");
    expect(tokenCalls()).toHaveLength(2);
    const [first, second] = apiCalls().map((c) => c.headers.authorization);
    expect(first).not.toBe(second);
    expect(second).toBe(`Bearer tok-${tokenSeq}`);
  });

  it("AUTH003 twice: refused, never a loop", async () => {
    on("/flightapi/fare-quote", { status: 401, json: fail("AUTH003") });
    await expect(bontonFareQuote({ id: "a", rId: "", sId: "s", owtId: "t", rwtId: "" })).rejects.toMatchObject({ code: "AUTH003" });
    expect(apiCalls()).toHaveLength(2);
  });
});

describe("fare-quote refusals: the text decides the code (Bonton Error Codes page: QUOTE001 = fare gone)", () => {
  it("provider null → SUP001 whatever code came with it; sold out / not available → QUOTE001", () => {
    expect(fareQuoteRefusalCode("Response from provider is null")).toBe("SUP001");
    expect(fareQuoteRefusalCode("Response from provider is null", "QUOTE001")).toBe("SUP001");
    expect(fareQuoteRefusalCode("Fare Sold Out")).toBe("QUOTE001");
    expect(fareQuoteRefusalCode("Your reprice request failed due to non-availability of your requested flight or class.")).toBe("QUOTE001");
    expect(fareQuoteRefusalCode("Fare has changed")).toBe("QUOTE002");
    expect(fareQuoteRefusalCode("anything else", "QUOTE003")).toBe("QUOTE003");
  });

  it("data.err: code from the text, supplierCode empty; wrapper refusal keeps Bonton's code", async () => {
    on("/flightapi/fare-quote", { json: ok({ ...QUOTE_DATA, err: "Response from provider is null", dId: "" }) });
    await expect(bontonFareQuote({ id: "a", rId: "", sId: "s", owtId: "t", rwtId: "" })).rejects.toMatchObject({ code: "SUP001", supplierCode: "" });
    routes.length = 0;
    on("/flightapi/fare-quote", { json: fail("QUOTE001", "Response from provider is null") });
    await expect(bontonFareQuote({ id: "a", rId: "", sId: "s", owtId: "t", rwtId: "" })).rejects.toMatchObject({ code: "SUP001", supplierCode: "QUOTE001" });
    routes.length = 0;
    on("/flightapi/fare-quote", { json: fail("QUOTE001", "Fare not available") });
    await expect(bontonFareQuote({ id: "a", rId: "", sId: "s", owtId: "t", rwtId: "" })).rejects.toMatchObject({ code: "QUOTE001" });
  });
});

describe("search: gzip NDJSON stream", () => {
  const stream = (lines: unknown[]) => gzipSync(Buffer.from(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n")));

  it("reads every line until iscmp, skipping empty / null lines; bare or wrapped lines", async () => {
    on("/flightapi/search", { raw: stream([
      { org: "DEL", dst: "BOM", iscmp: false, flt: [], sId: "FX-SEARCH-1", stid: "fx-stid" },
      "",
      "null",
      ok({ org: "DEL", dst: "BOM", iscmp: false, flt: [SEARCH_FLT], sId: "FX-SEARCH-1" }),
      { org: "DEL", dst: "BOM", iscmp: true, flt: [{ ...SEARCH_FLT, id: "FX-FLIGHT-0002" }], sId: "FX-SEARCH-1", stid: "fx-stid" },
    ]), headers: { "content-type": "application/x-ndjson" } });
    const d = await bontonSearch({ org: "DEL", dst: "BOM", ddt: "2027-02-10", rdt: "", cbcls: "Economy", fartyp: "Regular", adt: 1, chd: 0, inf: 0, mcty: [], tid: "" });
    expect(d?.flt.map((f: any) => f.id)).toEqual(["FX-FLIGHT-0001", "FX-FLIGHT-0002"]);
    expect(d?.sId).toBe("FX-SEARCH-1");
  });

  it("an error line stops the read and refuses", () => {
    expect(() => mergeSearchLines([JSON.stringify({ iscmp: false, flt: [SEARCH_FLT] }), JSON.stringify({ type: "error", message: "Supplier down" })]))
      .toThrow(/Supplier down/);
  });

  // A reply that arrives over time. `signal` ends it like a real fetch does.
  const timed = (parts: Array<[number, Buffer]>, end: "close" | "hang" | "drop", signal?: AbortSignal) => new Response(new ReadableStream({
    async start(c) {
      let open = true;
      const fail = (e: Error) => { if (open) { open = false; c.error(e); } };
      signal?.addEventListener("abort", () => fail(Object.assign(new Error("aborted"), { name: "AbortError" })));
      for (const [ms, buf] of parts) {
        await new Promise((r) => setTimeout(r, ms));
        if (!open) return;
        try { c.enqueue(new Uint8Array(buf)); } catch { open = false; }
      }
      if (end === "close" && open) { open = false; c.close(); }
      if (end === "drop") fail(new TypeError("terminated"));
    },
  }) as any, { status: 200 });
  const line = (id: string, iscmp = false) => Buffer.from(JSON.stringify({ org: "DEL", dst: "BOM", iscmp, flt: id ? [{ ...SEARCH_FLT, id }] : [], sId: "FX-SEARCH-1", stid: "fx-stid" }) + "\n");
  /** The lines as ONE gzip stream, flushed after each line, as a streaming server sends them. */
  const gzipParts = async (lines: Buffer[]): Promise<Buffer[]> => {
    const gz = createGzip();
    const out: Buffer[] = [];
    let cur: Buffer[] = [];
    gz.on("data", (b) => cur.push(b));
    for (const l of lines) {
      gz.write(l);
      await new Promise<void>((r) => gz.flush(constants.Z_SYNC_FLUSH, () => setImmediate(r)));
      out.push(Buffer.concat(cur)); cur = [];
    }
    return out;
  };
  const ASK = { org: "DEL", dst: "BOM", ddt: "2027-02-10", rdt: "", cbcls: "Economy", fartyp: "Regular", adt: 1, chd: 0, inf: 0, mcty: [], tid: "" } as const;
  const ask = (opts?: any) => bontonSearch({ ...ASK, mcty: [] }, opts);
  const streamed = (make: (signal: AbortSignal) => Response) => {
    fetchStub.mockImplementation(async (url: string, init: any) => (url.endsWith("/flightapi/search") ? make(init.signal) : fetchBase(url, init)));
  };
  afterEach(() => { fetchStub.mockImplementation(fetchBase); delete process.env.BONTON_SEARCH_TIMEOUT_MS; });

  for (const enc of ["plain", "gzip"] as const) {
    const partsOf = async (ls: Buffer[]) => (enc === "gzip" ? gzipParts(ls) : ls);

    it(`${enc}: stops at the complete mark, without waiting for the connection to close`, async () => {
      const [a, b] = await partsOf([line("F1"), line("F2", true)]);
      streamed((sig) => timed([[0, a], [40, b]], "hang", sig));
      const stats = newSearchStats();
      const d = await ask({ stats });
      expect(d?.flt.map((f: any) => f.id)).toEqual(["F1", "F2"]);
      expect(stats).toMatchObject({ batches: 2, fares: 2, complete: true });
      expect(stats.lastBatchMs!).toBeGreaterThan(stats.firstBatchMs!);
    }, 5000);

    it(`${enc}: told to stop — the fares received so far are returned`, async () => {
      const [e, a, b, c] = await partsOf([line(""), line("F1"), line("F2"), line("F3", true)]);
      streamed((sig) => timed([[0, e], [0, a], [20, b], [5000, c]], "close", sig));
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 200);
      const stats = newSearchStats();
      const t0 = Date.now();
      const d = await ask({ stop: stop.signal, stats });
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(d?.flt.map((f: any) => f.id)).toEqual(["F1", "F2"]);
      expect(d?.sId).toBe("FX-SEARCH-1");
      expect(stats).toMatchObject({ batches: 3, fares: 2, complete: false });
      expect(stats.firstFaresMs).not.toBeNull();
    }, 5000);
  }

  it("the 25 s limit: fares so far are kept too; with none, a timeout", async () => {
    process.env.BONTON_SEARCH_TIMEOUT_MS = "120";
    streamed((sig) => timed([[0, line("F1")]], "hang", sig));
    expect((await ask())?.flt).toHaveLength(1);
    streamed((sig) => timed([[0, line("")]], "hang", sig));
    await expect(ask()).rejects.toMatchObject({ code: "TIMEOUT", timedOut: true });
  });

  it("a dropped connection, or an error line, after some fares: those fares are kept", async () => {
    // (The pause: a stream that errors discards what it has not handed over yet.)
    streamed((sig) => timed([[0, line("F1")], [30, Buffer.from("")]], "drop", sig));
    expect((await ask())?.flt).toHaveLength(1);
    streamed((sig) => timed([[0, line("F1")], [0, Buffer.from(JSON.stringify({ type: "error", message: "Supplier down" }) + "\n")]], "close", sig));
    expect((await ask())?.flt).toHaveLength(1);
    streamed((sig) => timed([[0, Buffer.from(JSON.stringify({ type: "error", message: "Supplier down" }) + "\n")]], "close", sig));
    await expect(ask()).rejects.toThrow(/Supplier down/);
  });

  it("a batch and a letter split across packets; a last line without a newline", async () => {
    const whole = Buffer.concat([line("F1"), Buffer.from(JSON.stringify({ iscmp: false, flt: [{ ...SEARCH_FLT, id: "F2", airna: "Zoë ₹" }] }))]);
    const inRupee = whole.indexOf(Buffer.from("₹")) + 1; // cut inside a 3-byte character
    streamed((sig) => timed([[0, whole.subarray(0, 50)], [5, whole.subarray(50, inRupee)], [5, whole.subarray(inRupee)]], "close", sig));
    const d = await ask();
    expect(d?.flt.map((f: any) => f.id)).toEqual(["F1", "F2"]);
    expect(d?.flt[1].airna).toBe("Zoë ₹");
  });

  it("the same flight in two chunks is kept once", () => {
    const { data } = mergeSearchLines([JSON.stringify({ flt: [SEARCH_FLT] }), JSON.stringify({ iscmp: true, flt: [SEARCH_FLT] })]);
    expect(data?.flt).toHaveLength(1);
  });
});

describe("documented path alternatives", () => {
  it("ssr-meal-baggage 404 → the docs' /flightapi/ssr", async () => {
    on("/flightapi/ssr", { json: ok({ mealId: "FX-MEAL", isssr: true, dtl: [] }) });
    const d = await bontonSsrMealBaggage("FX-DETAIL-0001");
    expect(d.mealId).toBe("FX-MEAL");
    expect(apiCalls().map((c) => c.url.replace(/^.*\/api/, ""))).toEqual(["/flightapi/ssr-meal-baggage", "/flightapi/ssr"]);
  });

  const walletReply = { json: ok({ balance: 125000.5, symbol: "₹", short_code: "INR" }) };
  const notOnHost = "API endpoint not available on this host";
  const paths = () => apiCalls().map((c) => c.url.replace(/^.*\/api/, ""));
  const WALLET = "/flightapi/getWalletBalance";
  const WALLET_DOCS = "/flightapi/wallet/balance";

  it("wallet balance: the Postman path first, one call, a number", async () => {
    on(WALLET, walletReply);
    expect(await bontonWalletBalance()).toEqual({ balance: 125000.5, currency: "INR" });
    expect(paths()).toEqual([WALLET]);
  });

  it.each([
    ["with ErrorCode AUTH008", fail("AUTH008", notOnHost)],
    ["with the message only", { success: false, message: notOnHost }],
  ])("403 not on this host (%s) → the other path", async (_n, json) => {
    on(WALLET, { status: 403, json });
    on(WALLET_DOCS, walletReply);
    expect((await bontonWalletBalance()).balance).toBe(125000.5);
    expect(paths()).toEqual([WALLET, WALLET_DOCS]);
    expect(tokenCalls()).toHaveLength(1);
  });

  it("every path refused: AUTH008 with Bonton's message, also when the last one is a 404", async () => {
    on(WALLET, { status: 403, json: { success: false, message: notOnHost } });
    await expect(bontonWalletBalance()).rejects.toMatchObject({ code: "AUTH008", httpStatus: 403, message: notOnHost });
    expect(paths()).toEqual([WALLET, WALLET_DOCS]);
  });

  it("any other 403 (IP, account) is not a path problem: no second path", async () => {
    on(WALLET, { status: 403, json: { success: false, message: "IP address not allowed" } });
    on(WALLET_DOCS, walletReply);
    await expect(bontonWalletBalance()).rejects.toMatchObject({ code: "HTTP_403", message: "IP address not allowed" });
    expect(paths()).toEqual([WALLET]);
  });

  it("first path refused, then an expired token on the second: a new token, both tried again", async () => {
    let n = 0;
    on(WALLET, { status: 403, json: fail("AUTH008", notOnHost) });
    on(WALLET_DOCS, () => (++n === 1 ? { status: 401, json: fail("AUTH003") } : walletReply));
    expect((await bontonWalletBalance()).balance).toBe(125000.5);
    expect(tokenCalls()).toHaveLength(2);
  });
});

describe("writes", () => {
  it("book refused with AUTH008: one call, no other path", async () => {
    on("/flightapi/book", { status: 403, json: fail("AUTH008", "API endpoint not available on this host") });
    await expect(bontonBook({ dId: "FX-DETAIL-0001", pax: [], gstad: "", gstcno: "", gstcn: "", gstno: "", gste: "", isg: false, email: "a@b.co", cno: "9000000000", cc: "+91" }))
      .rejects.toMatchObject({ code: "AUTH008" });
    expect(apiCalls()).toHaveLength(1);
  });

  it("book: async header, no retry on a timeout or network failure", async () => {
    on("/flightapi/book", () => { throw Object.assign(new Error("socket hang up"), { name: "TypeError" }); });
    await expect(bontonBook({ dId: "FX-DETAIL-0001", pax: [], gstad: "", gstcno: "", gstcn: "", gstno: "", gste: "", isg: false, email: "a@b.co", cno: "9000000000", cc: "+91" }))
      .rejects.toMatchObject({ code: "NETWORK", network: true });
    expect(apiCalls().filter((c) => c.url.endsWith("/flightapi/book"))).toHaveLength(1);
    expect(apiCalls()[0].headers["x-async-booking"]).toBe("true");
  });

  it("a test checkout never reaches Bonton: zero HTTP calls, token included", async () => {
    await expect(runInTestContext("fx-row", () => bontonBook({ dId: "x", pax: [], gstad: "", gstcno: "", gstcn: "", gstno: "", gste: "", isg: false, email: "", cno: "", cc: "" })))
      .rejects.toMatchObject({ code: "TEST_MODE_SUPPLIER_BLOCKED" });
    expect(calls).toHaveLength(0);
  });

  it("retrieve returns the first booking of data[]; initiate unwraps data.data", async () => {
    on("/flightapi/retrieve/FX-CODE", { json: ok([{ pnr: "ZZ1234", status: "Confirmed", brn: "FLT-FX-1" }]) });
    on("/amendmentapi/amendment-initiate/FX-CODE", { json: ok({ isscc: true, err: "", data: { id: "FX-CODE", segs: [{ id: "S1" }], trv: [{ id: "T1" }], amtyps: ["Cancellation Quotation"] } }) });
    expect((await bontonRetrieve("FX-CODE"))?.pnr).toBe("ZZ1234");
    expect((await bontonAmendmentInitiate("FX-CODE")).segs).toEqual([{ id: "S1" }]);
  });

  it("initiate isscc false → AMND001", async () => {
    on("/amendmentapi/amendment-initiate/FX-CODE", { json: ok({ isscc: false, err: "Not eligible", data: null }) });
    await expect(bontonAmendmentInitiate("FX-CODE")).rejects.toMatchObject({ code: "AMND001" });
  });
});

describe("error codes → outcome", () => {
  const e = (code: string, extra: Record<string, unknown> = {}) => new BontonError(code, { code, ...extra } as any);

  it("every documented code is known", () => {
    for (const c of ["AUTH001", "AUTH002", "AUTH003", "AUTH004", "AUTH005", "AUTH006", "AUTH007", "AUTH008", "REQ001", "REQ002", "REQ003",
      "SRCH001", "SRCH002", "QUOTE001", "QUOTE002", "QUOTE003", "BOOK001", "BOOK002", "BOOK003", "WALLET001", "WALLET002",
      "AMND001", "AMND002", "SUP001", "SUP002", "SYS001", "SYS002"]) expect(BONTON_ERROR_CODES[c]).toBeTruthy();
  });

  it("before money: refused with a clear code", () => {
    expect(refusalBeforeMoney(e("QUOTE001"))).toMatchObject({ status: 410, code: "FARE_EXPIRED" });
    expect(refusalBeforeMoney(e("QUOTE002"))).toMatchObject({ status: 409, code: "FARE_CHANGED" });
    expect(refusalBeforeMoney(e("REQ002"))).toMatchObject({ status: 400 });
    expect(refusalBeforeMoney(e("SUP001"))).toMatchObject({ status: 503 });
  });

  it("book: BOOK001 = already booking (never again); refusals = refund; unknown / no answer = NEEDS_OPS", () => {
    expect(classifyBookError(e("BOOK001")).cls).toBe("PENDING");
    for (const c of ["BOOK002", "BOOK003", "WALLET001", "QUOTE001", "AUTH005", "REQ001"]) expect(classifyBookError(e(c)).cls).toBe("FAILED");
    for (const c of ["SUP001", "SUP002", "SYS001", "SYS002", "WALLET002"]) expect(classifyBookError(e(c)).cls).toBe("UNCERTAIN");
    expect(classifyBookError(e("TIMEOUT", { network: true, timedOut: true })).cls).toBe("UNCERTAIN");
    expect(classifyBookError(new Error("boom")).cls).toBe("UNCERTAIN");
  });

  it("failure reasons never name the supplier", () => {
    for (const c of Object.keys(BONTON_ERROR_CODES)) expect(classifyBookError(e(c)).reason).not.toMatch(/bonton/i);
    expect(classifyBookError(new Error("Bonton internal")).reason).not.toMatch(/bonton/i);
  });

  it("booking and amendment states", () => {
    expect(bookingStateOf({ status: "Confirmed", pnr: "ZZ1" })).toBe("CONFIRMED");
    expect(bookingStateOf({ status: "Confirmed", pnr: "" })).not.toBe("CONFIRMED");
    expect(bookingStateOf({ status: "Failed" })).toBe("FAILED");
    expect(bookingStateOf({ status: "Cancelled", pnr: "ZZ1" })).toBe("CANCELLED");
    expect(amendmentStateOf({ amsts: "Quotation Received" })).toBe("QUOTED");
    // "Cancelled" may mean the amendment was withdrawn: never settled on that word
    // alone — an accepted cancellation settles once the booking reads cancelled.
    expect(amendmentStateOf({ amsts: "Cancelled" })).toBe("WITHDRAWN");
    expect(amendmentStateOf({ amsts: "Pending" })).toBe("IN_PROGRESS");
  });
});

describe("shapes", () => {
  it("a search flight → a TBO-shaped result with the net and the published fare", () => {
    const r = tboResultOfFlight(SEARCH_FLT, "k1", { adt: 1, chd: 0, inf: 0 });
    expect(r.ResultIndex).toBe("X2~k1");
    expect(r.Fare).toMatchObject({ OfferedFare: 4800, PublishedFare: 5000, Tax: 700 });
    expect(r.Segments[0][0]).toMatchObject({ Airline: { AirlineCode: "ZZ", FlightNumber: "101" }, Duration: 130 });
    expect(r.Segments[0][0].Origin.Airport.AirportCode).toBe("DEL");
    expect(JSON.stringify(r)).not.toMatch(/FX-FLIGHT|FX-TRACE/); // supplier ids stay server-side
  });

  it("a fare quote → TBO FareQuote Results (quote field spellings), price-changed flag", () => {
    const r = tboQuoteResults(QUOTE_DATA, "X2~k1");
    expect(r.Fare).toMatchObject({ OfferedFare: 4850, PublishedFare: 5050 });
    expect(r.IsPriceChanged).toBe(true);
    expect(r.Segments[0][0].Destination.Airport.AirportCode).toBe("BOM");
    expect(r.IsLCC).toBe(true);
  });

  it("published never below the net", () => {
    expect(bontonFigures(5000, 4900, 0)).toMatchObject({ net: 5000, published: 5000 });
  });

  it("session time: sstm minutes when sane, capped by the setting", () => {
    expect(bontonSessionTtlMs(29)).toBe(15 * 60_000);
    expect(bontonSessionTtlMs(10)).toBe(10 * 60_000);
    expect(bontonSessionTtlMs(1800)).toBe(15 * 60_000);
  });

  it("meals and bags → TBO SSR lists; no seats", () => {
    const ssr = tboSsrOfMealBaggage({ mealId: "FX-MEAL", dtl: [
      { typ: "Meal", trpt: "Oneway", frapc: "DEL", toapc: "BOM", mel: [{ des: "Veg Meal", amt: "350", cur: "INR", code: "FX-M1|FX-MEAL" }], ssrl: [] },
      { typ: "Baggage", trpt: "Oneway", frapc: "DEL", toapc: "BOM", mel: [], ssrl: [{ des: "Excess 5 Kg", amt: "1500", code: "FX-B5" }] },
    ] });
    expect(ssr.Response.MealDynamic[0][0]).toMatchObject({ Code: "FX-M1|FX-MEAL", Price: 350, Origin: "DEL" });
    expect(ssr.Response.Baggage[0][0]).toMatchObject({ Code: "FX-B5", Price: 1500, Weight: 5 });
    expect(ssr.Response.SeatDynamic).toEqual([]);
  });

  it("passenger → Book pax", () => {
    const p = bontonPax({ Title: "Ms", FirstName: "Asha", LastName: "Verma", PaxType: 1, DateOfBirth: "1990-04-02T00:00:00" },
      [{ kind: "meal", code: "FX-M1|FX-MEAL" }]);
    expect(p).toMatchObject({ ttl: "Ms", fn: "Asha", ln: "Verma", pxt: "Adult", dob: "1990-04-02T00:00:00" });
    expect(p.ssr[0]).toMatchObject({ type: "Meal", code: "FX-M1|FX-MEAL" });
  });
});

describe("passenger check before money", () => {
  const good = { Title: "Ms", FirstName: "Asha", LastName: "Verma", PaxType: 1, IsLeadPax: true, Email: "asha@example.test", ContactNo: "9000000001" };
  const check = (passengers: any[], extra: Partial<Parameters<typeof bontonPaxProblem>[0]> = {}) =>
    bontonPaxProblem({ passengers, departAt: "2027-02-10T06:00:00", international: false, ...extra });

  it("accepts a normal domestic adult", () => expect(check([good])).toBeNull());
  it("letters only", () => expect(check([{ ...good, FirstName: "Asha2" }])).toMatch(/letters/));
  it("no dummy names", () => expect(check([{ ...good, FirstName: "Test" }])).toMatch(/real name/));
  it("no duplicates", () => expect(check([good, { ...good, IsLeadPax: false }])).toMatch(/twice/));
  it("child age on the travel date", () =>
    expect(check([good, { ...good, FirstName: "Ravi", PaxType: 2, DateOfBirth: "2014-01-01T00:00:00", IsLeadPax: false }])).toMatch(/2–11/));
  it("international: passport valid 6 months after travel", () =>
    expect(check([{ ...good, PassportNo: "Z1234567", PassportExpiry: "2027-05-01T00:00:00", Nationality: "IN" }], { international: true })).toMatch(/6 months/));
  it("PAN when the fare asks", () => expect(check([good], { flags: { ispcd: true } })).toMatch(/PAN/));
  it("GST when the fare makes it mandatory", () => expect(check([good], { flags: { isgm: true } })).toMatch(/GST/));
  it("10-digit phone", () => expect(check([{ ...good, ContactNo: "12345" }])).toMatch(/phone/));
});
