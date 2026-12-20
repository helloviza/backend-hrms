// apps/backend/src/routes/cstep.flightSearchFix.test.ts
//
// CSTEP flight-options search fixes (2026-12-21):
//   1. Pre-fill — the Desk's search gets the request's route; a request with
//      no "From" starts at the traveller's base (TravellerProfile.workLocation).
//   2. Margin — every fare is the workspace SELLING fare (the SBT margin,
//      +% and −%), and that same figure is what is sent, acknowledged,
//      pre-filled onto the flight line and compared at booking.
//   3. A past travel date is refused plainly (TBO answers ErrorCode 3,
//      "Departure Date can not less than today date", which the search used
//      to report as a bare supplier failure).
//
// Real: cstep router, models, flight-options service, the SBT margin resolver
//   (SBT_MARGINS_LOCAL=1 + an sbtconfigs "margins" row / an override row), the
//   bundled mock TBO search (TBO_ENV=mock), in-memory Mongo REPLICA SET on a
//   fresh database, cstep_qc_flightsearchfix.
// Stubbed: mail, S3 + PDF helpers, auth (x-test-user), workspace resolver, notifyCstep.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/cstep_qc_flightsearchfix";
process.env.JWT_SECRET ||= "qc";
process.env.FRONTEND_ORIGIN = "http://localhost:5173";
process.env.S3_BUCKET ||= "qc-unused";
process.env.GEMINI_API_KEY ||= "qc-unused";
process.env.TBO_ENV = "mock";
process.env.SBT_MARGINS_LOCAL = "1"; // margins resolve against THIS test database only

vi.mock("../utils/mailer.js", () => ({ sendMail: vi.fn(async () => ({ ok: true })) }));
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: vi.fn(async () => ({ key: "qc" })),
  getObjectBuffer: vi.fn(async () => Buffer.from("")),
}));
vi.mock("../utils/s3Presign.js", () => ({ presignGetObject: vi.fn(async () => "http://qc/presigned") }));
vi.mock("../utils/cstepEventRequestPdf.js", () => ({ uploadCstepEventRequestPdf: vi.fn(async () => ({})) }));
vi.mock("../utils/cstepPacketPdf.js", () => ({ uploadCstepPacketPdf: vi.fn(async () => ({})) }));
vi.mock("../services/cstepNotifications.js", async (orig) => ({ ...(await orig<any>()), notifyCstep: vi.fn(async () => ({ status: "SKIPPED" })) }));

const { default: cstepRouter } = await import("./cstep.js");
const { flightSearchDefaults, optionFromTboResult } = await import("../services/cstepFlightOptions.js");
const { applyMargin, invalidateMarginCache } = await import("../utils/margin.js");
const { invalidateOverrideCache } = await import("../services/sbtMargin.js");
const { default: SBTMarginOverride } = await import("../models/SBTMarginOverride.js");
const { mockFlightSearch } = await import("../data/mock-flights.js");

const DB = "cstep_qc_flightsearchfix";
const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.db!.collection(n);
const WS = oid();
const QC_PROJECT = oid();
const U = { traveller: oid(), based: oid(), approver: oid(), official: oid() };
const TP = { traveller: oid(), based: oid() };

const app = express();
app.use(express.json());
app.use(
  "/api/cstep",
  (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    req.workspaceObjectId = WS;
    next();
  },
  cstepRouter,
);
const who = (id: mongoose.Types.ObjectId, roles = ["REQUESTER"]) => ({ _id: String(id), id: String(id), sub: String(id), roles, workspaceId: String(WS) });
const ACT = { traveller: who(U.traveller), based: who(U.based), approver: who(U.approver, ["APPROVER"]), official: who(U.official) };
const call = (m: "get" | "post" | "patch", as: any, path: string, body?: any) => {
  const r = request(app)[m](`/api/cstep${path}`).set("x-test-user", JSON.stringify(as));
  return m === "get" ? r : r.send(path === "/requests" ? { projectId: String(QC_PROJECT), ...body } : body || {});
};
const ok = (r: request.Response) => {
  if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r;
};

async function setMargins(domesticPct: number, enabled = true) {
  await col("sbtconfigs").deleteMany({ key: "margins" });
  await col("sbtconfigs").insertOne({
    key: "margins",
    value: { enabled, flight: { domestic: domesticPct, international: domesticPct }, hotel: { domestic: 0, international: 0 }, version: 1 },
  } as any);
  invalidateMarginCache();
}
async function setOverride(domesticPct: number | null) {
  await SBTMarginOverride.deleteMany({ workspaceId: WS });
  if (domesticPct !== null) {
    await SBTMarginOverride.create({ workspaceId: WS, flight: { domestic: domesticPct, international: domesticPct }, hotel: { domestic: null, international: null }, reason: "QC −5% override", setBy: "qc" } as any);
  }
  invalidateOverrideCache();
}

let replSet: MongoMemoryReplSet;
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri(DB);
  const host = new URL(uri.replace(/^mongodb:\/\//, "http://")).hostname;
  if (host !== "127.0.0.1") throw new Error(`Step 0: refusing to seed — host is ${host}, not 127.0.0.1`);
  await mongoose.connect(uri, { autoIndex: false });
  if (mongoose.connection.db!.databaseName !== DB) throw new Error("Step 0: wrong database");
  if ((await mongoose.connection.db!.listCollections().toArray()).length) throw new Error(`Step 0: ${DB} is not empty`);
  for (const m of Object.values(mongoose.models)) if (/^Cstep/.test(m.modelName)) await m.syncIndexes();
  await col("cstepprojects").insertOne({ _id: QC_PROJECT, workspaceId: WS, projectCode: "PRJ-QC", projectName: "QC Project", tallyProjectCC: "100 QC 01", isActive: true } as any);
  await col("customerworkspaces").insertOne({ _id: WS, customerId: String(oid()), companyName: "QC CSTEP", config: { features: { cstepEnabled: true } } } as any);
  await col("users").insertMany((Object.keys(U) as Array<keyof typeof U>).map((k) => ({ _id: U[k], email: `${k}@qc.local`, roles: ["REQUESTER"], workspaceId: WS })) as any[]);
  await col("travellerprofiles").insertMany([
    { _id: TP.traveller, workspaceId: WS, travelerId: "CSTEP-001", firstName: "Asha", lastName: "Rao", isActive: true, claimedBy: U.traveller, tourApproverId: U.approver, officialUserId: U.official },
    // Based in Bengaluru (work location) — files requests without a "From".
    { _id: TP.based, workspaceId: WS, travelerId: "CSTEP-002", firstName: "Bala", lastName: "K", isActive: true, workLocation: "Bengaluru", claimedBy: U.based, tourApproverId: U.approver, officialUserId: U.official },
  ] as any[]);
  await setMargins(10);
  await setOverride(null);
}, 180_000);
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

const TRIP = {
  type: "DOMESTIC",
  purpose: "Flight search fix QC",
  departureDate: "2027-02-10",
  returnDate: "2027-02-13",
  modesRequested: ["AIR"],
  transportRequired: false,
  accommodationRequired: false,
  sponsored: false,
};
async function approved(as: any, stations: any[]): Promise<string> {
  const r = ok(await call("post", as, "/requests", { ...TRIP, stations }));
  const id = String(r.body.request._id);
  ok(await call("post", ACT.approver, `/requests/${id}/approve`));
  return id;
}
const detail = async (id: string, as = ACT.official) => ok(await call("get", as, `/requests/${id}`)).body;
const search = (id: string, direction: "ONWARD" | "RETURN", date = direction === "ONWARD" ? "2027-02-10" : "2027-02-13") =>
  call("post", ACT.official, `/requests/${id}/flight-options/search`, {
    direction,
    origin: direction === "ONWARD" ? "DEL" : "BOM",
    destination: direction === "ONWARD" ? "BOM" : "DEL",
    date,
  });

/** The mock search's NET published fare per flight number — what the margin is applied to. */
const NET: Map<string, number> = new Map(
  ((mockFlightSearch as any).Response.Results as any[])
    .flat()
    .map((r: any) => [optionFromTboResult(r, "ONWARD")!.flightNo, Number(r.Fare.PublishedFare)] as [string, number]),
);
/** CSTEP's mock adds a dearer fare (+₹1,200 net) for the first mock flight — a real search's fare families. */
const FLEXI_FLIGHT = optionFromTboResult(((mockFlightSearch as any).Response.Results as any[]).flat()[0], "ONWARD")!.flightNo;
const netsOf = (flightNo: string) => [NET.get(flightNo)!, ...(flightNo === FLEXI_FLIGHT ? [NET.get(flightNo)! + 1200] : [])];

describe("pre-fill — origin and destination from the request", () => {
  it("a request with no From starts at the traveller's base; return is reversed", async () => {
    const id = await approved(ACT.based, [{ to: "Mumbai" }]);
    expect((await detail(id)).flightSearchDefaults).toEqual({
      onward: { fromCity: "Bengaluru", toCity: "Mumbai", date: "2027-02-10" },
      return: { fromCity: "Mumbai", toCity: "Bengaluru", date: "2027-02-13" },
      originSource: "TRAVELLER_BASE",
    });
  });
  it("the request's own From wins over the base", async () => {
    const id = await approved(ACT.based, [{ from: "Delhi", to: "Mumbai" }]);
    const d = (await detail(id)).flightSearchDefaults;
    expect(d).toMatchObject({ onward: { fromCity: "Delhi", toCity: "Mumbai" }, return: { fromCity: "Mumbai", toCity: "Delhi" }, originSource: "REQUEST" });
  });
  it("only the Desk gets it (the requestor does not)", async () => {
    const id = await approved(ACT.based, [{ to: "Mumbai" }]);
    expect((await detail(id, ACT.based)).flightSearchDefaults).toBeUndefined();
  });
  it("multi-city, a trip that ends home, no base, and international", () => {
    const multi = flightSearchDefaults({ type: "DOMESTIC", departureDate: "d1", returnDate: "d2", stations: [{ to: "Mumbai" }, { from: "Mumbai", to: "Pune" }] }, "Delhi");
    expect(multi).toEqual({ onward: { fromCity: "Delhi", toCity: "Mumbai", date: "d1" }, return: { fromCity: "Pune", toCity: "Delhi", date: "d2" }, originSource: "TRAVELLER_BASE" });
    const home = flightSearchDefaults({ type: "DOMESTIC", departureDate: "d1", returnDate: "d2", stations: [{ from: "Delhi", to: "Goa" }, { from: "Goa", to: "Delhi" }] });
    expect(home.return).toEqual({ fromCity: "Goa", toCity: "Delhi", date: "d2" });
    const none = flightSearchDefaults({ type: "DOMESTIC", departureDate: "d1", stations: [{ to: "Mumbai" }] });
    expect(none).toEqual({ onward: { fromCity: undefined, toCity: "Mumbai", date: "d1" }, return: null, originSource: "NONE" });
    const intl = flightSearchDefaults({ type: "INTERNATIONAL", departureDate: "d1", returnDate: "d2", countries: [{ country: "Singapore" }] }, "Chennai");
    expect(intl).toEqual({ onward: { fromCity: "Chennai", date: "d1" }, return: { toCity: "Chennai", date: "d2" }, originSource: "TRAVELLER_BASE" });
  });
});

describe("past travel date", () => {
  it("is refused before any supplier is asked, with a plain message", async () => {
    const id = await approved(ACT.traveller, [{ from: "Delhi", to: "Mumbai" }]);
    const r = await search(id, "ONWARD", "2020-01-01");
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: "PAST_DATE" });
    expect(r.body.error).toMatch(/2020-01-01 has already passed/);
  });
});

describe("workspace margin on every fare — displayed = sent = acknowledged = booked", () => {
  async function fullLoop(pct: number) {
    const id = await approved(ACT.traveller, [{ from: "Delhi", to: "Mumbai" }]);
    ok(await call("post", ACT.official, `/requests/${id}/start-arranging`));
    const shown = ok(await search(id, "ONWARD")).body.results as any[];
    // Displayed: every result is the margined net, the same rounding SBT uses.
    for (const o of shown) expect(netsOf(o.flightNo).map((n) => applyMargin(n, pct))).toContain(o.fare);
    // The same flight twice, at two margined fares, cheapest first.
    const fam = shown.filter((o) => o.flightNo === FLEXI_FLIGHT).map((o) => o.fare);
    expect(fam).toEqual(netsOf(FLEXI_FLIGHT).map((n) => applyMargin(n, pct)));
    const [a, b] = shown;
    ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [a, b] }));
    const stored = (await detail(id)).request.flightOptions.options as any[];
    // Sent: the stored option carries exactly the displayed fare.
    expect(stored.map((o) => [o.flightNo, o.fare])).toEqual([[a.flightNo, a.fare], [b.flightNo, b.fare]]);
    const pick = stored[0];
    ok(await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: pick._id }));
    // Acknowledged → pre-filled onto the flight line at the same fare.
    const lines = (await detail(id)).arrangements as any[];
    const line = lines.find((l) => l.arrangedType === "FLIGHT" && l.direction === "ONWARD");
    expect(line).toMatchObject({ flightNo: pick.flightNo, amount: a.fare, amountInr: a.fare });
    // Booked as pre-filled → no fare deviation recorded.
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${line._id}`, { status: "ARRANGED" }));
    const ret = lines.find((l) => l.arrangedType === "FLIGHT" && l.direction === "RETURN");
    if (ret) ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${ret._id}`, { amount: 5000, currency: "INR", status: "ARRANGED" }));
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const cmp = (await detail(id)).request.flightOptions.comparison as any[];
    expect(cmp).toEqual([expect.objectContaining({ direction: "ONWARD", ackFare: a.fare, bookedFare: a.fare, fareDeviates: false, flightDeviates: false })]);
    return { a, net: NET.get(a.flightNo)! };
  }

  it("+10% (the workspace default): every fare is above net", async () => {
    await setMargins(10);
    await setOverride(null);
    const { a, net } = await fullLoop(10);
    expect(a.fare).toBeGreaterThan(net);
  });
  it("−5% (a company override below net): every fare is below net", async () => {
    await setMargins(10);
    await setOverride(-5);
    const { a, net } = await fullLoop(-5);
    expect(a.fare).toBeLessThan(net);
    await setOverride(null);
  });
  it("margins switched off: fares are the net, still consistent end to end", async () => {
    await setMargins(10, false);
    const { a, net } = await fullLoop(0);
    expect(a.fare).toBe(net);
    await setMargins(10);
  });
});
