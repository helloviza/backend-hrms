// apps/backend/src/routes/sbt.ticketFailure.test.ts
//
// A failed LCC Ticket at checkout. Incidents 2026-12-17 and 2026-12-23,
// checkouts 6b2b7c95 and 6b2b7cb5:
// IndiGo refused the Ticket ("Request rejected. Try again in N seconds",
// ErrorCode 2). post() logged in again and resent the Ticket; TBO answered "Your
// session (TraceId) is expired". The refund email showed only that answer, and
// the customer's second Pay on the same dead TraceId was charged and
// refunded a second time.
//
//   - The Ticket is sent once; the refund reason is IndiGo's own message.
//   - After a seat / meal retry, the FIRST TBO error leads the reason.
//   - The failed Ticket ends the TraceId: the next checkout on it is refused
//     ("search again", 410 FARE_EXPIRED) before any wallet debit.
//   - The ops email footer names the company, the booker and the travellers
//     (escaped), each id kept in brackets.
//
// Real: flights router, services/sbtFulfil + sbtPaymentGate + sbtSessionAge,
//   the TBO flight service's post() + ticketLCC, models, in-memory Mongo.
// Stubbed: requireAuth / requireWorkspace (headers), the TBO token, fetch,
//   FareQuote / SSR, Razorpay, mail.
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
const auth = vi.hoisted(() => ({
  getTBOToken: vi.fn(async (_o?: any) => "TEST-TOKEN"),
  getTokenAcquiredAt: () => new Date(),
  clearTBOToken: vi.fn(() => {}),
}));
vi.mock("../services/tbo.auth.service.js", () => auth);

// ticketLCC and post() stay REAL: the resend guard is under test.
const tbo = vi.hoisted(() => ({
  getFareQuote: vi.fn(),
  getSSR: vi.fn(),
  releasePNR: vi.fn(async () => ({})),
  getBookingDetails: vi.fn(async () => null),
}));
// hooks.beforeTicket: throw BEFORE the real ticketLCC runs (a pre-dispatch
// failure, as the missing-GST guard inside ticketLCC throws before post()).
const hooks = vi.hoisted(() => ({ beforeTicket: null as null | (() => void) }));
vi.mock("../services/tbo.flight.service.js", async (orig) => {
  const real = await orig<any>();
  return {
    ...real, ...tbo,
    ticketLCC: async (...args: any[]) => { hooks.beforeTicket?.(); return real.ticketLCC(...args); },
  };
});

const rzp = vi.hoisted(() => ({
  createRazorpayOrder: vi.fn(),
  fetchRazorpayPayment: vi.fn(),
  captureRazorpayPayment: vi.fn(),
  refundRazorpayPayment: vi.fn(),
}));
vi.mock("../services/sbtRazorpay.js", async (orig) => ({ ...(await orig<any>()), ...rzp }));
const mail = vi.hoisted(() => ({ sendMail: vi.fn(async (_m?: any) => ({})) }));
vi.mock("../utils/mailer.js", async (orig) => ({ ...(await orig<any>()), sendMail: mail.sendMail }));
vi.mock("../utils/companySettings.js", async (orig) => ({
  ...(await orig<any>()),
  getCompanySettings: async () => ({ opsEmail: "ops@test", supportEmail: "support@test", accountManagerEmail: "" }),
}));

const { default: flightsRouter } = await import("./sbt.flights.js");
const { alertOps, travellerNamesOf } = await import("../services/sbtFulfil.js");
const app = express();
app.use(express.json());
app.use("/api/sbt/flights", flightsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const BOOKER = oid();

const as = (r: request.Test) =>
  r.set("x-test-user", JSON.stringify({ _id: String(BOOKER), id: String(BOOKER), sub: String(BOOKER), email: "booker@test", roles: ["CUSTOMER"] }))
    .set("x-test-ws", String(WS));

const INDIGO = "Error from supplier: Request rejected.  Try again in 23.86 seconds.Indigo Booking Failed.";
const SESSION_EXPIRED = { ResponseStatus: 4, Error: { ErrorCode: 5, ErrorMessage: "Your session (TraceId) is expired." } };
const ticketed = (traceId: string) => ({ ResponseStatus: 1, TraceId: traceId, Response: {
  BookingId: 700001, PNR: "PNR1", FlightItinerary: { BookingId: 700001, PNR: "PNR1", Passenger: [{ Ticket: { TicketId: 901 } }] },
} });

/* ── TBO over fetch: each /Ticket answers with the next scripted reply ── */
let tickets: any[] = [];
let ticketReplies: object[] = [];
let ticketThrows: Error | null = null;
function stubTboFetch() {
  vi.stubGlobal("fetch", async (url: any, init?: any) => {
    const path = new URL(String(url)).pathname.replace(/^.*\//, "/");
    const body = JSON.parse(String(init?.body || "{}"));
    if (path === "/Ticket") {
      tickets.push(body);
      if (ticketThrows) throw ticketThrows;
      const reply = ticketReplies[Math.min(tickets.length - 1, ticketReplies.length - 1)] ?? ticketed(body.TraceId);
      return new Response(JSON.stringify({ Response: reply }), { status: 200 });
    }
    return new Response(JSON.stringify({ Response: { ResponseStatus: 2, Error: { ErrorCode: 99, ErrorMessage: `unexpected ${path}` } } }), { status: 200 });
  });
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("sbt-ticket-failure-test"));
  await mongoose.model("SBTPayment").syncIndexes();
  await mongoose.model("SBTWalletLedger").syncIndexes();
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });

beforeEach(async () => {
  for (const c of ["users", "customerworkspaces", "sbtquotes", "sbtpayments", "sbtssrsnapshots", "sbtbookings",
    "sbtwalletledgers", "sbtsuppliersearches", "travelbookings", "userpermissions"]) {
    await col(c).deleteMany({});
  }
  await col("users").insertOne({ _id: BOOKER, email: "booker@test", name: "Ravi <Kumar>", sbtEnabled: true, sbtRole: null } as any);
  await col("customerworkspaces").insertOne({
    _id: WS, status: "ACTIVE", customerId: oid(), companyName: "Acme & <Sons>",
    sbtOfficialBooking: { enabled: true, creditLimit: 100000, used: 0 },
  } as any);
  for (const m of [...Object.values(tbo), ...Object.values(rzp), mail.sendMail, auth.clearTBOToken]) (m as any).mockReset();
  auth.getTBOToken.mockReset();
  auth.getTBOToken.mockImplementation(async (o?: any) => (o?.forceRefresh ? "FRESH-TOKEN" : "TEST-TOKEN"));
  tickets = [];
  ticketReplies = [];
  ticketThrows = null;
  hooks.beforeTicket = null;
  tbo.releasePNR.mockResolvedValue({});
  tbo.getBookingDetails.mockResolvedValue(null);
  mail.sendMail.mockResolvedValue({});
  tbo.getFareQuote.mockImplementation(async (b: any) => ({
    Response: { ResponseStatus: 1, TraceId: b.TraceId, Results: { ResultIndex: b.ResultIndex, IsLCC: true, Fare: { PublishedFare: 12000, OfferedFare: 11500 } } },
  }));
  tbo.getSSR.mockImplementation(async () => ({ Response: { ResponseStatus: 1 } }));
  stubTboFetch();
});
afterEach(() => vi.unstubAllGlobals());

async function quote(traceId = "T1") {
  const { recordSupplierSearch } = await import("../services/sbtSessionAge.js");
  await recordSupplierSearch("FLIGHT", [traceId], new Date());
  const fq = await as(request(app).post("/api/sbt/flights/farequote")).send({ TraceId: traceId, ResultIndex: "RI-1" });
  await as(request(app).post("/api/sbt/flights/ssr")).send({ TraceId: traceId, ResultIndex: "RI-1" });
  return fq.body.Response.Results.quoteId as string;
}

const lead = (extra: Record<string, any> = {}) => ({
  Title: "Mr", FirstName: "Asha", LastName: "Rao", PaxType: 1, Gender: 1, DateOfBirth: "",
  IsLeadPax: true, ContactNo: "9000000001", Email: "asha@test", ...extra,
});
const saveInfo = {
  origin: { code: "DEL", city: "Delhi" }, destination: { code: "BOM", city: "Mumbai" },
  departureTime: "2026-12-30T06:00:00", arrivalTime: "2026-12-30T08:00:00",
  airlineCode: "6E", airlineName: "IndiGo", flightNumber: "101", baseFare: 1, taxes: 0, totalFare: 1,
  passengers: [{ firstName: "Asha", lastName: "Rao", paxType: "adult", isLead: true }],
};
const checkout = (q: string, traceId = "T1", Passengers: any[] = [lead()]) =>
  as(request(app).post("/api/sbt/flights/checkout")).send({
    kind: "FLIGHT_LCC", mode: "official", quoteIds: [q],
    request: { TraceId: traceId, ResultIndex: "RI-1", Passengers },
    save: saveInfo,
  });

const usedCredit = async () => ((await col("customerworkspaces").findOne({ _id: WS })) as any).sbtOfficialBooking.used;
const paymentRows = () => col("sbtpayments").find({}).sort({ _id: 1 }).toArray();
const opsMails = () => mail.sendMail.mock.calls.map((c: any[]) => c[0]).filter((m: any) => m?.template === "sbt.fulfil.ops-alert");

describe("IndiGo refuses the Ticket (ErrorCode 2)", () => {
  it("Ticket sent ONCE, no new login; refunded with IndiGo's reason, not \"TraceId expired\"", async () => {
    ticketReplies = [{ ResponseStatus: 2, Error: { ErrorCode: 2, ErrorMessage: INDIGO } }, SESSION_EXPIRED];
    const r = await checkout(await quote());
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("REFUNDED");
    expect(tickets).toHaveLength(1);
    expect(auth.clearTBOToken).not.toHaveBeenCalled();
    expect(auth.getTBOToken).not.toHaveBeenCalledWith({ forceRefresh: true });

    const [row] = await paymentRows();
    expect(row.status).toBe("REFUNDED");
    expect(row.failureReason).toBe(INDIGO);
    expect(await usedCredit()).toBe(0);
    const [alert] = opsMails();
    expect(alert.subject).toContain("Booking not completed");
    expect(alert.html).toContain("Indigo Booking Failed");
    expect(alert.html).not.toContain("TraceId) is expired");
  });

  it("the TraceId is then spent: a second Pay on it is refused (410, search again) before any debit or TBO call", async () => {
    ticketReplies = [{ ResponseStatus: 2, Error: { ErrorCode: 2, ErrorMessage: INDIGO } }];
    const q = await quote();
    expect((await checkout(q)).body.status).toBe("REFUNDED");
    const ledgerBefore = await col("sbtwalletledgers").countDocuments();

    const again = await checkout(q);
    expect(again.status).toBe(410);
    expect(again.body.code).toBe("FARE_EXPIRED");
    expect(again.body.error).toMatch(/search again/i);
    expect(await paymentRows()).toHaveLength(1);
    expect(await col("sbtwalletledgers").countDocuments()).toBe(ledgerBefore);
    expect(await usedCredit()).toBe(0);
    expect(tickets).toHaveLength(1);
  });

  it("a NEW search (new TraceId) books normally afterwards", async () => {
    ticketReplies = [{ ResponseStatus: 2, Error: { ErrorCode: 2, ErrorMessage: INDIGO } }, ticketed("T2")];
    expect((await checkout(await quote("T1"), "T1")).body.status).toBe("REFUNDED");
    const ok = await checkout(await quote("T2"), "T2");
    expect(ok.body.status).toBe("TICKETED");
  });

  it("a checkout our handler refuses before calling TBO does not spend the TraceId", async () => {
    const q = await quote();
    const bad = await checkout(q, "T1", [lead({ ContactNo: "" })]);
    expect(bad.status).toBe(400);
    ticketReplies = [ticketed("T1")];
    expect((await checkout(q)).body.status).toBe("TICKETED");
  });
});

describe("spent only once a booking call was dispatched to TBO", () => {
  const spentRows = () => col("sbtsuppliersearches").countDocuments({ product: "FLIGHT_SPENT" });
  const GST_ERR = "GST company details are mandatory for this fare. Please provide your company GSTIN.";

  it("a failure BEFORE the Ticket is sent (missing-GST throw) leaves the TraceId usable: the corrected retry books on it", async () => {
    hooks.beforeTicket = () => { throw new Error(GST_ERR); };
    const q = await quote();
    const first = await checkout(q);
    expect(first.body.status).toBe("REFUNDED");
    expect(tickets).toHaveLength(0); // nothing reached TBO
    const [row] = await paymentRows();
    expect(row.failureReason).toBe(GST_ERR);
    expect(await spentRows()).toBe(0);

    hooks.beforeTicket = null; // input corrected
    const again = await checkout(q);
    expect(again.status).toBe(200);
    expect(again.body.status).toBe("TICKETED");
    expect(tickets).toHaveLength(1);
    expect(tickets[0].TraceId).toBe("T1");
  });

  it("an UNCERTAIN Ticket (sent, then timed out) marks it spent: the next Pay is refused before money", async () => {
    ticketThrows = Object.assign(new Error("This operation was aborted"), { name: "AbortError" });
    const q = await quote();
    const first = await checkout(q);
    expect(first.body.status).toBe("NEEDS_OPS");
    expect(tickets).toHaveLength(1);
    expect(await spentRows()).toBe(1);

    ticketThrows = null;
    const usedBefore = await usedCredit();
    const again = await checkout(q);
    expect(again.status).toBe(410);
    expect(again.body.code).toBe("FARE_EXPIRED");
    expect(await paymentRows()).toHaveLength(1);
    expect(await usedCredit()).toBe(usedBefore);
    expect(tickets).toHaveLength(1);
  });
});

describe("seat / meal retry: the FIRST TBO error leads the reason", () => {
  it("first Ticket \"seat\" error, the retry gets TraceId expired → reason starts with the seat error", async () => {
    ticketReplies = [{ ResponseStatus: 2, Error: { ErrorCode: 3, ErrorMessage: "Selected seat is not available" } }, SESSION_EXPIRED];
    const r = await checkout(await quote());
    expect(r.body.status).toBe("REFUNDED");
    expect(tickets).toHaveLength(2); // the route's own seat retry, not post()
    const [row] = await paymentRows();
    expect(row.failureReason).toBe("Selected seat is not available (retried without seat / meal: Your session (TraceId) is expired.)");
  });
});

describe("ops email footer: names, escaped, ids in brackets", () => {
  const row = (extra: Record<string, any> = {}) => ({
    _id: oid(), product: "FLIGHT", mode: "OFFICIAL", amount: 26362, workspaceId: String(WS), userId: String(BOOKER),
    actor: { email: "booker@test" },
    fulfilment: { kind: "FLIGHT_LCC", request: { Passengers: [
      { Title: "Ms", FirstName: "Asha", LastName: "Rao" },
      { Title: "Mr", FirstName: "<b>Dev</b>", LastName: "O'Neil" },
    ] } },
    ...extra,
  });

  it("company, booker (name + email) and travellers, escaped; checkout / workspace / user ids kept", async () => {
    const r = row();
    await alertOps(r, "Booking not completed — refunded (SUPPLIER_FAILED)", ["Reason: x"]);
    const [m] = opsMails();
    expect(m.html).toContain(`Checkout ${String(r._id)}`);
    expect(m.html).toContain(`Company: Acme &amp; &lt;Sons&gt; [${String(WS)}]`);
    expect(m.html).toContain(`Booked by: Ravi &lt;Kumar&gt; &lt;booker@test&gt; [${String(BOOKER)}]`);
    expect(m.html).toContain("Travellers: Ms Asha Rao, Mr &lt;b&gt;Dev&lt;/b&gt; O&#39;Neil");
    expect(m.html).not.toContain("<b>Dev</b>");
    expect(m.html).not.toContain("<Sons>");
  });

  it("names it cannot find leave the bracketed ids; the alert is still sent", async () => {
    await alertOps(row({ workspaceId: String(oid()), userId: "not-an-id", actor: {}, fulfilment: { kind: "FLIGHT_LCC", request: {} } }), "s", ["l"]);
    const [m] = opsMails();
    expect(m.html).toMatch(/Company: \[[0-9a-f]{24}\]/);
    expect(m.html).toContain("Booked by: [not-an-id]");
    expect(m.html).not.toContain("Travellers:");
  });

  it("travellerNamesOf: FLIGHT_MULTI legs (each person once) and hotel rooms", () => {
    const pax = [{ Title: "Mr", FirstName: "A", LastName: "B" }];
    expect(travellerNamesOf({ request: { legs: [{ request: { Passengers: pax } }, { request: { Passengers: pax } }] } })).toEqual(["Mr A B"]);
    expect(travellerNamesOf({ request: { HotelRoomsDetails: [
      { Guests: [{ Title: "Ms", FirstName: "C", LastName: "D" }] },
      { HotelPassenger: [{ FirstName: "E", LastName: "F" }] },
    ] } })).toEqual(["Ms C D", "E F"]);
  });
});
