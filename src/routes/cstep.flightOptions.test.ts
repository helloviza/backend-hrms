// apps/backend/src/routes/cstep.flightOptions.test.ts
//
// CSTEP flight-options acknowledgement loop (2026-12-21):
//   Desk searches (TBO_ENV=mock) and sends 2–4 options per direction
//   (search results keep their supplier, edited / typed ones are MANUAL) →
//   OPTIONS_SENT → the requestor picks one per direction and acknowledges →
//   ARRANGING with the picks pre-filled → the Desk books the pick or an
//   alternative → mark-arranged records acknowledged-vs-booked and flags a
//   deviation (soft notice when material, never a block).
//   Also: the direct path (no options) is unchanged, withdraw, and the gates.
//
// Real: cstep router, models, flight-options service, in-memory Mongo
//   REPLICA SET on a fresh database, cstep_qc_flightoptions.
// Stubbed: mail, S3 + PDF helpers, auth (x-test-user), workspace resolver,
//   notifyCstep (spied — the real one is dormant without a sender anyway).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/cstep_qc_flightoptions";
process.env.JWT_SECRET ||= "qc";
process.env.FRONTEND_ORIGIN = "http://localhost:5173";
process.env.S3_BUCKET ||= "qc-unused";
process.env.GEMINI_API_KEY ||= "qc-unused";
process.env.TBO_ENV = "mock";
// More searches than one Desk user may run in 10 minutes (30 by default).
process.env.CSTEP_FLIGHT_SEARCH_MAX = "500";

vi.mock("../utils/mailer.js", () => ({ sendMail: vi.fn(async () => ({ ok: true })) }));
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: vi.fn(async () => ({ key: "qc" })),
  getObjectBuffer: vi.fn(async () => Buffer.from("")),
}));
vi.mock("../utils/s3Presign.js", () => ({ presignGetObject: vi.fn(async () => "http://qc/presigned") }));
vi.mock("../utils/cstepEventRequestPdf.js", () => ({ uploadCstepEventRequestPdf: vi.fn(async () => ({})) }));
vi.mock("../utils/cstepPacketPdf.js", () => ({ uploadCstepPacketPdf: vi.fn(async () => ({})) }));
const notify = vi.fn(async () => ({ status: "SKIPPED", reason: "test" }));
vi.mock("../services/cstepNotifications.js", async (orig) => ({ ...(await orig<any>()), notifyCstep: notify }));

const { default: cstepRouter } = await import("./cstep.js");
const { compareBooking, normFlightNo } = await import("../services/cstepFlightOptions.js");

const DB = "cstep_qc_flightoptions";
const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.db!.collection(n);
const WS = oid();
const QC_PROJECT = oid();
const U = { traveller: oid(), approver: oid(), official: oid(), stranger: oid() };
const TP = oid();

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
const ACT = {
  traveller: who(U.traveller),
  approver: who(U.approver, ["APPROVER"]),
  official: who(U.official),
  stranger: who(U.stranger),
};
const call = (m: "get" | "post" | "patch", as: any, path: string, body?: any) => {
  const r = request(app)[m](`/api/cstep${path}`).set("x-test-user", JSON.stringify(as));
  return m === "get" ? r : r.send(path === "/requests" ? { projectId: String(QC_PROJECT), ...body } : body || {});
};
const ok = (r: request.Response) => {
  if (r.status >= 300) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return r;
};

let replSet: MongoMemoryReplSet;
beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  const uri = replSet.getUri(DB);
  const host = new URL(uri.replace(/^mongodb:\/\//, "http://")).hostname;
  if (host !== "127.0.0.1") throw new Error(`Step 0: refusing to seed — host is ${host}, not 127.0.0.1`);
  await mongoose.connect(uri, { autoIndex: false });
  if (mongoose.connection.db!.databaseName !== DB) throw new Error("Step 0: wrong database");
  if ((await mongoose.connection.db!.listCollections().toArray()).length) throw new Error(`Step 0: ${DB} is not empty`);
  // Only the CSTEP collections: this file also loads the SBT/Bonton models
  // (via the flight search), whose index definitions are not this test's.
  for (const m of Object.values(mongoose.models)) if (/^Cstep/.test(m.modelName)) await m.syncIndexes();
  await col("cstepprojects").insertOne({ _id: QC_PROJECT, workspaceId: WS, projectCode: "PRJ-QC", projectName: "QC Project", tallyProjectCC: "100 QC 01", isActive: true } as any);
  await col("customerworkspaces").insertOne({ _id: WS, customerId: String(oid()), companyName: "QC CSTEP", config: { features: { cstepEnabled: true } } } as any);
  await col("users").insertMany((Object.keys(U) as Array<keyof typeof U>).map((k) => ({ _id: U[k], email: `${k}@qc.local`, roles: ["REQUESTER"], workspaceId: WS })) as any[]);
  await col("travellerprofiles").insertOne({
    _id: TP, workspaceId: WS, travelerId: "CSTEP-001", firstName: "Asha", lastName: "Rao", isActive: true,
    claimedBy: U.traveller, tourApproverId: U.approver, officialUserId: U.official,
  } as any);
}, 180_000);
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});
beforeEach(() => notify.mockClear());

const TRIP = {
  type: "DOMESTIC",
  purpose: "Flight options QC",
  departureDate: "2027-02-10",
  returnDate: "2027-02-13",
  stations: [{ from: "Delhi", to: "Mumbai" }],
  modesRequested: ["AIR"],
  transportRequired: false,
  accommodationRequired: false,
  sponsored: false,
};

async function approved(): Promise<string> {
  const r = ok(await call("post", ACT.traveller, "/requests", TRIP));
  const id = String(r.body.request._id);
  ok(await call("post", ACT.approver, `/requests/${id}/approve`));
  return id;
}
const search = (id: string, direction: "ONWARD" | "RETURN", as = ACT.official) =>
  call("post", as, `/requests/${id}/flight-options/search`, {
    direction,
    origin: direction === "ONWARD" ? "DEL" : "BOM",
    destination: direction === "ONWARD" ? "BOM" : "DEL",
    date: direction === "ONWARD" ? "2027-02-10" : "2027-02-13",
  });
const detail = async (id: string, as = ACT.official) => ok(await call("get", as, `/requests/${id}`)).body;
const trail = async (id: string, action: string) =>
  col("cstepapprovals").find({ entityId: new mongoose.Types.ObjectId(id), action }).sort({ _id: 1 }).toArray();
const events = () => notify.mock.calls.map((c: any[]) => c[0]);
/** A response as text, minus the opaque ref / sig tokens (random base64). */
const visible = (body: any) => JSON.stringify(body, (k, v) => (k === "ref" || k === "sig" ? undefined : v));
const SUPPLIER_NAME = /TBO|BONTON|Bonton|supplier/;

/** Approve, open for arranging, search both ways, send 2 + 2 (one manual). */
async function sent(): Promise<{ id: string; options: any[] }> {
  const id = await approved();
  ok(await call("post", ACT.official, `/requests/${id}/start-arranging`));
  const onward = ok(await search(id, "ONWARD")).body.results;
  const ret = ok(await search(id, "RETURN")).body.results;
  const manual = { direction: "RETURN", airline: "Akasa Air", flightNo: "QP-1402", date: "2027-02-13", depTime: "19:10", arrTime: "21:20", fare: 4800 };
  ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [onward[0], onward[1], ret[2], manual], note: "Fares move fast" }));
  return { id, options: (await detail(id)).request.flightOptions.options };
}

describe("search (Desk only, TBO_ENV=mock)", () => {
  it("returns signed one-way results on the searched route and day; the traveller and a stranger get 403", async () => {
    const id = await approved();
    const r = ok(await search(id, "RETURN"));
    expect(r.body.results.length).toBeGreaterThanOrEqual(4);
    const f = r.body.results[0];
    expect(f).toMatchObject({ direction: "RETURN", fromCode: "BOM", toCode: "DEL", date: "2027-02-13", source: "LIVE" });
    expect(f.flightNo).toBeTruthy();
    expect(f.fare).toBeGreaterThan(0);
    expect(typeof f.sig).toBe("string");
    expect(typeof f.ref).toBe("string");
    // Nothing in the answer names a supplier — not the results, not the coverage.
    expect(visible(r.body)).not.toMatch(SUPPLIER_NAME);
    expect(r.body.coverage).toEqual({ sources: 1, failed: 0, timedOut: 0 });
    expect((await search(id, "ONWARD", ACT.traveller)).status).toBe(403);
    expect((await search(id, "ONWARD", ACT.stranger)).status).toBe(403);
  });

  it("refuses a missing airport code or date", async () => {
    const id = await approved();
    expect((await call("post", ACT.official, `/requests/${id}/flight-options/search`, { direction: "ONWARD", origin: "Delhi", destination: "BOM", date: "2027-02-10" })).status).toBe(400);
    expect((await call("post", ACT.official, `/requests/${id}/flight-options/search`, { direction: "ONWARD", origin: "DEL", destination: "BOM", date: "" })).status).toBe(400);
  });
});

describe("send", () => {
  it("2 + 2 options: OPTIONS_SENT, search results are LIVE (supplier kept server-side only), a typed one is MANUAL, every fare a live fare", async () => {
    const { id, options } = await sent();
    const d = await detail(id);
    expect(d.request.status).toBe("OPTIONS_SENT");
    expect(d.request.flightOptions).toMatchObject({ status: "SENT", round: 1, resumeStatus: "ARRANGING", note: "Fares move fast" });
    expect(options.map((o: any) => [o.direction, o.source])).toEqual([
      ["ONWARD", "LIVE"],
      ["ONWARD", "LIVE"],
      ["RETURN", "LIVE"],
      ["RETURN", "MANUAL"],
    ]);
    expect(options.every((o: any) => o.fareLabel === "Live fare · confirmed at booking" && o.fareIndicative === undefined)).toBe(true);
    // Neither the Desk's nor the traveller's view names a supplier…
    expect(visible(d)).not.toMatch(SUPPLIER_NAME);
    expect(visible(await detail(id, ACT.traveller))).not.toMatch(SUPPLIER_NAME);
    // …but the case records it, for booking and records, against each LIVE option.
    const raw: any = await col(mongoose.model("CstepTravelRequest").collection.name).findOne({ _id: new mongoose.Types.ObjectId(id) });
    expect(raw.flightOptionSuppliers.map((s: any) => s.supplier)).toEqual(["TBO", "TBO", "TBO"]);
    const liveIds = raw.flightOptions.options.filter((o: any) => o.source === "LIVE").map((o: any) => String(o._id));
    expect(raw.flightOptionSuppliers.map((s: any) => String(s.optionId))).toEqual(liveIds);
    expect(d.canWithdrawFlightOptions).toBe(true);
    const [e] = await trail(id, "SEND_FLIGHT_OPTIONS");
    expect(e.comment).toContain("Sent 4 flight option(s) — live fares, confirmed at booking");
    expect(e.comment).toContain("QP-1402 (added by Desk)");
    // The mock's first flight comes at two fares — both sent, each labelled.
    expect(e.comment).toContain("Onward: 6E-2341 (fare option 1, Saver · Non-refundable · Check-in 15 kg · Cabin 7 kg), 6E-2341 (fare option 2, Flexi · Refundable · Check-in 20 kg · Cabin 7 kg)");
    expect(e.comment).not.toMatch(SUPPLIER_NAME);
    expect(events()).toContain("FLIGHT_OPTIONS_SENT");
    // The traveller sees the acknowledge action, the Desk does not.
    expect((await detail(id, ACT.traveller)).canAcknowledgeFlightOptions).toBe(true);
    expect(d.canAcknowledgeFlightOptions).toBe(false);
  });

  it("a search result edited before sending (fare lowered) is stored as MANUAL", async () => {
    const id = await approved();
    const [a, b] = ok(await search(id, "ONWARD")).body.results;
    ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [{ ...a, fare: 1 }, b] }));
    const opts = (await detail(id)).request.flightOptions.options;
    expect(opts.map((o: any) => o.source)).toEqual(["MANUAL", "LIVE"]);
  });

  it("needs 2 to 4 per direction; only the traveller's Travel Desk (or an Admin) may send", async () => {
    const id = await approved();
    const r = ok(await search(id, "ONWARD")).body.results;
    expect((await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [r[0]] })).body.error).toMatch(/2 to 4 onward/);
    expect((await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [...r.slice(0, 4), { direction: "ONWARD", flightNo: "QP-1" }] })).status).toBe(400);
    expect((await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [] })).status).toBe(400);
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options`, { options: r.slice(0, 2) })).status).toBe(403);
    expect((await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [{ direction: "ONWARD", flightNo: "AI-1", depTime: "25:00" }, r[0]] })).status).toBe(400);
  });

  it("is refused once a flight is booked", async () => {
    const id = await approved();
    const lines = ok(await call("post", ACT.official, `/requests/${id}/start-arranging`)).body.arrangements;
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${lines[0]._id}`, { status: "ARRANGED", amount: 5000, currency: "INR" }));
    const r = ok(await search(id, "ONWARD")).body.results;
    const res = await call("post", ACT.official, `/requests/${id}/flight-options`, { options: r.slice(0, 2) });
    expect(res.status).toBe(409);
    // Hotel options (2026-12-21) may still go out — the card stays for them,
    // flights are closed.
    const d = await detail(id);
    expect(d.travelOptionKinds).toEqual({ flight: false, hotel: true });
    expect(d.canSendFlightOptions).toBe(true);
  });
});

describe("fare attributes + fare rules", () => {
  it("search: every result carries its fare's terms; the two same-flight fares differ (Saver vs Flexi)", async () => {
    const id = await approved();
    const r = ok(await search(id, "ONWARD")).body.results;
    const same = r.filter((o: any) => o.flightNo === "6E-2341");
    expect(same.map((o: any) => [o.fareType, o.refundable, o.baggageCheckIn, o.baggageCabin])).toEqual([
      ["Saver", false, "15 kg", "7 kg"],
      ["Flexi", true, "20 kg", "7 kg"],
    ]);
    expect(r.every((o: any) => typeof o.refundable === "boolean" && o.baggageCheckIn)).toBe(true);
    // No rules on the search itself — they are read on demand.
    expect(r.some((o: any) => "fareRules" in o)).toBe(false);
  });

  it("See fare rules (Desk): read on first ask, kept per fare, never names the supplier; the traveller can't ask", async () => {
    const { fareRuleFetchCount } = await import("../services/cstepFareRules.js");
    const id = await approved();
    const [saver, flexi] = ok(await search(id, "ONWARD")).body.results.filter((o: any) => o.flightNo === "6E-2341");
    const before = fareRuleFetchCount();
    const a = ok(await call("post", ACT.official, `/requests/${id}/flight-options/rules`, { option: flexi })).body.rules;
    expect(a).toMatchObject({ status: "OK", wording: "Fare rules as of search · confirmed at booking" });
    expect(a.cancellation).toEqual([
      { window: "3 days and above before departure", charge: "₹1,500" },
      { window: "up to 3 days before departure", charge: "₹3,000" },
    ]);
    expect(fareRuleFetchCount()).toBe(before + 1);
    // Asked again: from the cache, no second supplier call.
    const again = ok(await call("post", ACT.official, `/requests/${id}/flight-options/rules`, { option: flexi })).body.rules;
    expect(again.cancellation).toEqual(a.cancellation);
    expect(fareRuleFetchCount()).toBe(before + 1);
    const s = ok(await call("post", ACT.official, `/requests/${id}/flight-options/rules`, { option: saver })).body.rules;
    expect(s.cancellation).toEqual([{ window: "Any time before departure", charge: "Non-refundable" }]);
    expect(visible(a) + visible(s)).not.toMatch(SUPPLIER_NAME);
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options/rules`, { option: flexi })).status).toBe(403);
    // An edited result is no longer a search fare.
    expect((await call("post", ACT.official, `/requests/${id}/flight-options/rules`, { option: { ...flexi, refundable: false } })).status).toBe(400);
  });

  it("send: the attributes and the full rules are recorded on each LIVE option (rules read once — the Desk's earlier look counts)", async () => {
    const { fareRuleFetchCount } = await import("../services/cstepFareRules.js");
    const id = await approved();
    const [saver, flexi] = ok(await search(id, "ONWARD")).body.results.filter((o: any) => o.flightNo === "6E-2341");
    ok(await call("post", ACT.official, `/requests/${id}/flight-options/rules`, { option: flexi }));
    const before = fareRuleFetchCount();
    ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [saver, flexi] }));
    expect(fareRuleFetchCount()).toBe(before + 1); // only the saver was new
    const opts = (await detail(id, ACT.traveller)).request.flightOptions.options;
    expect(opts.map((o: any) => [o.fareType, o.refundable, o.baggageCheckIn, o.fareRules?.status])).toEqual([
      ["Saver", false, "15 kg", "OK"],
      ["Flexi", true, "20 kg", "OK"],
    ]);
    expect(opts[1].fareRules).toMatchObject({ wording: "Fare rules as of search · confirmed at booking", change: [{ window: "3 days and above before departure", charge: "₹1,250" }, { window: "up to 3 days before departure", charge: "₹2,250" }] });
    expect(typeof opts[1].fareRules.asOf).toBe("string");
    expect(visible(opts)).not.toMatch(SUPPLIER_NAME);
    // The sealed ref is kept server-side only, for a later read.
    const raw: any = await col(mongoose.model("CstepTravelRequest").collection.name).findOne({ _id: new mongoose.Types.ObjectId(id) });
    expect(raw.flightOptionSuppliers.every((s: any) => typeof s.ref === "string" && s.ref.length > 20)).toBe(true);
  });

  it("send never waits on a slow supplier: 4 fares, rules read in parallel, each capped — the late ones reach the traveller's GET from the cache", async () => {
    const { fareRuleFetchCount } = await import("../services/cstepFareRules.js");
    const id = await approved();
    const r = ok(await search(id, "ONWARD")).body.results.slice(0, 4);
    process.env.CSTEP_MOCK_FARE_RULES_DELAY_MS = "1500"; // every fare's rules take 1.5 s
    process.env.CSTEP_SEND_RULES_TIMEOUT_MS = "300";
    try {
      const before = fareRuleFetchCount();
      const t0 = Date.now();
      ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: r }));
      const took = Date.now() - t0;
      // In parallel and capped: one cap (300 ms) plus the send's own work —
      // not 4 × 1.5 s, not even one 1.5 s read.
      console.log(`[send timing] 4 fares, rules 1.5 s each, cap 300 ms -> send took ${took} ms`);
      expect(took).toBeLessThan(1200);
      expect(fareRuleFetchCount()).toBe(before + 4);
      const opts = (await detail(id, ACT.traveller)).request.flightOptions.options;
      expect(opts).toHaveLength(4);
      expect(opts.every((o: any) => o.source === "LIVE" && typeof o.refundable === "boolean")).toBe(true);
      expect(opts.some((o: any) => o.fareRules)).toBe(false); // went out without rules
      // The reads finish after the send; the traveller's "See fare rules" finds them — no new supplier call.
      await new Promise((res) => setTimeout(res, 1600));
      const g = ok(await call("get", ACT.traveller, `/requests/${id}/flight-options/${opts[0]._id}/rules`)).body.rules;
      expect(g.status).toBe("OK");
      expect(fareRuleFetchCount()).toBe(before + 4);
      expect((await detail(id)).request.flightOptions.options[0].fareRules.status).toBe("OK");
    } finally {
      delete process.env.CSTEP_MOCK_FARE_RULES_DELAY_MS;
      delete process.env.CSTEP_SEND_RULES_TIMEOUT_MS;
    }
  });

  it("a sent option's rules: GET for the traveller (stored), a typed option says it's confirmed at booking, a stranger gets 403", async () => {
    const { id, options } = await sent();
    const live = options.find((o: any) => o.source === "LIVE");
    const manual = options.find((o: any) => o.source === "MANUAL");
    const r = ok(await call("get", ACT.traveller, `/requests/${id}/flight-options/${live._id}/rules`)).body.rules;
    expect(r).toMatchObject({ status: "OK", wording: "Fare rules as of search · confirmed at booking" });
    const m = ok(await call("get", ACT.traveller, `/requests/${id}/flight-options/${manual._id}/rules`)).body.rules;
    expect(m).toMatchObject({ status: "UNAVAILABLE" });
    expect(m.note).toMatch(/Added by the Travel Desk/);
    expect((await call("get", ACT.stranger, `/requests/${id}/flight-options/${live._id}/rules`)).status).toBe(403);
  });

  it("a sent option with no rules yet reads them on first ask, from the ref kept on the case, and stores them", async () => {
    const { id, options } = await sent();
    const live = options.find((o: any) => o.source === "LIVE");
    const name = mongoose.model("CstepTravelRequest").collection.name;
    await col(name).updateOne({ _id: new mongoose.Types.ObjectId(id), "flightOptions.options._id": new mongoose.Types.ObjectId(live._id) }, { $unset: { "flightOptions.options.$.fareRules": "" } });
    const r = ok(await call("get", ACT.traveller, `/requests/${id}/flight-options/${live._id}/rules`)).body.rules;
    expect(r.status).toBe("OK");
    const stored = (await detail(id)).request.flightOptions.options.find((o: any) => o._id === live._id);
    expect(stored.fareRules.status).toBe("OK");
  });

  it("acknowledge: the pick's terms go onto the FLIGHT line (details + ackFareTerms) and into the trail", async () => {
    const { id, options } = await sent();
    const flexi = options.find((o: any) => o.fareType === "Flexi");
    const ret = options.find((o: any) => o.direction === "RETURN");
    ok(await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: flexi._id, returnOptionId: ret._id }));
    const d = await detail(id);
    const on = d.arrangements.find((a: any) => a.arrangedType === "FLIGHT" && a.direction === "ONWARD");
    expect(on.ackFareTerms).toMatchObject({ fareType: "Flexi", refundable: true, baggageCheckIn: "20 kg", baggageCabin: "7 kg", fareRules: { status: "OK" } });
    expect(on.ackFareTerms.fareRules.cancellation.length).toBeGreaterThan(0);
    const [e] = await trail(id, "ACKNOWLEDGE_FLIGHT_OPTIONS");
    expect(e.comment).toContain("· Flexi · Refundable · Check-in 20 kg · Cabin 7 kg");
    expect(visible(d)).not.toMatch(SUPPLIER_NAME);
  });
});

describe("acknowledge", () => {
  it("only the requestor / traveller; one pick per offered direction", async () => {
    const { id, options } = await sent();
    const onward = options.filter((o: any) => o.direction === "ONWARD");
    const ret = options.filter((o: any) => o.direction === "RETURN");
    expect((await call("post", ACT.official, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: onward[0]._id, returnOptionId: ret[0]._id })).status).toBe(403);
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: onward[0]._id })).body.error).toMatch(/return/);
    // An onward option offered as the return pick is not a return pick.
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: onward[0]._id, returnOptionId: onward[1]._id })).status).toBe(400);
    // The Desk can't mark the case arranged while the options are out.
    expect((await call("post", ACT.official, `/requests/${id}/mark-arranged`)).status).toBe(409);
  });

  it("returns the case to the Desk (ARRANGING) with each pick pre-filled on its direction's FLIGHT line", async () => {
    const { id, options } = await sent();
    const pickOn = options.find((o: any) => o.direction === "ONWARD");
    const pickRet = options.find((o: any) => o.direction === "RETURN" && o.source === "MANUAL");
    ok(await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: pickOn._id, returnOptionId: pickRet._id }));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGING");
    expect(d.request.flightOptions.status).toBe("ACKNOWLEDGED");
    expect(String(d.request.flightOptions.selection.onwardOptionId)).toBe(String(pickOn._id));
    const flights = d.arrangements.filter((a: any) => a.arrangedType === "FLIGHT");
    expect(flights).toHaveLength(2); // the seeded onward + return lines, not new ones
    const on = flights.find((a: any) => a.direction === "ONWARD");
    const back = flights.find((a: any) => a.direction === "RETURN");
    expect(on).toMatchObject({ flightNo: pickOn.flightNo, amount: pickOn.fare, amountInr: pickOn.fare, travelTime: pickOn.depTime, status: "PENDING" });
    expect(back).toMatchObject({ flightNo: "QP-1402", amount: 4800, travelTime: "19:10", travelDate: "2027-02-13", details: "Akasa Air QP-1402 19:10–21:20" });
    // The seeded lines keep their city names; the pick does not overwrite them with codes.
    expect(on).toMatchObject({ fromLocation: "Delhi", toLocation: "Mumbai" });
    expect(back).toMatchObject({ fromLocation: "Mumbai", toLocation: "Delhi" });
    const [e] = await trail(id, "ACKNOWLEDGE_FLIGHT_OPTIONS");
    expect(e.stage).toBe("TRAVELLER");
    expect(e.comment).toContain(`Onward: ${pickOn.flightNo}`);
    expect(e.comment).toContain("Return: QP-1402 Akasa Air on 2027-02-13 19:10→21:20, ₹4,800 (live fare, confirmed at booking)");
    expect(events()).toContain("FLIGHT_OPTIONS_ACKNOWLEDGED");
    // Acknowledging twice is refused.
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: pickOn._id, returnOptionId: pickRet._id })).status).toBe(409);
  });
});

/** sent → acknowledged (first onward, the manual return) → lines. */
async function acknowledged() {
  const { id, options } = await sent();
  const pickOn = options.find((o: any) => o.direction === "ONWARD");
  const pickRet = options.find((o: any) => o.direction === "RETURN" && o.source === "MANUAL");
  ok(await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: pickOn._id, returnOptionId: pickRet._id }));
  const flights = (await detail(id)).arrangements.filter((a: any) => a.arrangedType === "FLIGHT");
  return {
    id,
    pickOn,
    pickRet,
    on: flights.find((a: any) => a.direction === "ONWARD"),
    back: flights.find((a: any) => a.direction === "RETURN"),
  };
}

describe("book — decoupled from the pick", () => {
  it("booking exactly what was acknowledged: recorded, no deviation, no notice", async () => {
    const { id, on, back } = await acknowledged();
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { status: "ARRANGED" }));
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${back._id}`, { status: "ARRANGED" }));
    notify.mockClear();
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGED");
    expect(d.request.flightOptions.comparison.map((c: any) => [c.direction, c.flightDeviates, c.fareDeviates, c.material])).toEqual([
      ["ONWARD", false, false, false],
      ["RETURN", false, false, false],
    ]);
    const [e] = await trail(id, "FLIGHT_BOOKING_COMPARED");
    expect(e.comment).toMatch(/^Booked as acknowledged — /);
    expect(events()).toEqual(["ARRANGED"]);
  });

  it("booking an alternative (other flight + dearer fare): flagged in the trail, a soft notice, never a block", async () => {
    const { id, on, back, pickRet } = await acknowledged();
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { status: "ARRANGED" }));
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${back._id}`, { flightNo: "6E 5021", amount: 6100, currency: "INR", status: "ARRANGED" }));
    notify.mockClear();
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGED");
    const ret = d.request.flightOptions.comparison.find((c: any) => c.direction === "RETURN");
    expect(ret).toMatchObject({ ackFlightNo: pickRet.flightNo, ackFare: 4800, bookedFlightNo: "6E 5021", bookedFare: 6100, flightDeviates: true, fareDeviates: true, material: true });
    expect(d.request.flightOptions.comparison.find((c: any) => c.direction === "ONWARD").material).toBe(false);
    const [e] = await trail(id, "FLIGHT_BOOKING_COMPARED");
    expect(e.comment).toContain("DEVIATION from the acknowledged flights");
    expect(e.comment).toContain("Return: QP-1402 → 6E 5021 · fare ₹4,800 → ₹6,100");
    expect(events()).toEqual(["ARRANGED", "FLIGHT_BOOKING_DEVIATION"]);
    const devCall: any = notify.mock.calls.find((c: any[]) => c[0] === "FLIGHT_BOOKING_DEVIATION");
    expect(devCall[2].flightLines).toEqual(["Return: QP-1402 → 6E 5021 · fare ₹4,800 → ₹6,100"]);
  });

  it("same flight, fare up under 10%: flagged in the trail, but not material — no notice", async () => {
    const { id, on, back } = await acknowledged();
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { status: "ARRANGED" }));
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${back._id}`, { amount: 5000, currency: "INR", status: "ARRANGED" }));
    notify.mockClear();
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const ret = (await detail(id)).request.flightOptions.comparison.find((c: any) => c.direction === "RETURN");
    expect(ret).toMatchObject({ flightDeviates: false, fareDeviates: true, material: false });
    expect((await trail(id, "FLIGHT_BOOKING_COMPARED"))[0].comment).toContain("DEVIATION");
    expect(events()).toEqual(["ARRANGED"]);
  });

  it("a direction left unbooked counts as a deviation", async () => {
    const { id, on } = await acknowledged();
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { status: "ARRANGED" }));
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const ret = (await detail(id)).request.flightOptions.comparison.find((c: any) => c.direction === "RETURN");
    expect(ret).toMatchObject({ flightDeviates: true, material: true });
    expect((await trail(id, "FLIGHT_BOOKING_COMPARED"))[0].comment).toContain("Return: acknowledged QP-1402 — no flight booked for this direction");
  });
});

describe("the loop is optional", () => {
  it("direct path: approve → arrange → mark arranged, exactly as before (no options, no comparison)", async () => {
    const id = await approved();
    const lines = ok(await call("post", ACT.official, `/requests/${id}/start-arranging`)).body.arrangements;
    for (const l of lines) ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${l._id}`, { status: "ARRANGED", amount: 5000, currency: "INR" }));
    notify.mockClear();
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGED");
    expect(d.request.flightOptions).toBeUndefined();
    expect(await trail(id, "FLIGHT_BOOKING_COMPARED")).toHaveLength(0);
    expect(events()).toEqual(["ARRANGED"]);
  });

  it("withdraw puts the case back where it was — ARRANGING, or APPROVED when the Desk had not opened it", async () => {
    const { id } = await sent();
    ok(await call("post", ACT.official, `/requests/${id}/flight-options/withdraw`));
    let d = await detail(id);
    expect(d.request.status).toBe("ARRANGING");
    expect(d.request.flightOptions.status).toBe("WITHDRAWN");
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, {})).status).toBe(409);

    const id2 = await approved();
    const r = ok(await search(id2, "ONWARD")).body.results;
    ok(await call("post", ACT.official, `/requests/${id2}/flight-options`, { options: r.slice(0, 3) }));
    expect((await call("post", ACT.traveller, `/requests/${id2}/flight-options/withdraw`)).status).toBe(403);
    ok(await call("post", ACT.official, `/requests/${id2}/flight-options/withdraw`));
    d = await detail(id2);
    expect(d.request.status).toBe("APPROVED");
    expect((await trail(id2, "WITHDRAW_FLIGHT_OPTIONS"))).toHaveLength(1);
  });

  it("an onward-only send from APPROVED: acknowledge seeds the lines and pre-fills the onward flight", async () => {
    const id = await approved();
    const r = ok(await search(id, "ONWARD")).body.results;
    ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: r.slice(0, 2) }));
    const opts = (await detail(id)).request.flightOptions.options;
    ok(await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: opts[1]._id }));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGING");
    const flights = d.arrangements.filter((a: any) => a.arrangedType === "FLIGHT");
    expect(flights.map((f: any) => [f.direction, f.flightNo || null])).toEqual([
      ["ONWARD", opts[1].flightNo],
      ["RETURN", null],
    ]);
  });
});

describe("compareBooking", () => {
  it("flight numbers match whatever their spacing / hyphen", () => {
    expect(normFlightNo("6e 2341")).toBe(normFlightNo("6E-2341"));
    const c = compareBooking({ direction: "ONWARD", flightNo: "6E-2341", fare: 4300 }, { _id: "x", flightNo: "6E 2341", amount: 4300 });
    expect(c).toMatchObject({ flightDeviates: false, fareDeviates: false, material: false });
  });
  it("a cheaper booking deviates on fare but is never material", () => {
    const c = compareBooking({ direction: "ONWARD", flightNo: "AI-864", fare: 6300 }, { _id: "x", flightNo: "AI-864", amount: 5100 });
    expect(c).toMatchObject({ fareDeviates: true, material: false });
  });
  it("exactly 10% higher is material (12000 × 1.1 is 13200.000000000002 in floating point); a rupee under is not", () => {
    const ack = { direction: "ONWARD", flightNo: "AI-864", fare: 12000 };
    expect(compareBooking(ack, { _id: "x", flightNo: "AI-864", amount: 13200 })).toMatchObject({ flightDeviates: false, fareDeviates: true, material: true });
    expect(compareBooking(ack, { _id: "x", flightNo: "AI-864", amount: 13199 })).toMatchObject({ flightDeviates: false, fareDeviates: true, material: false });
  });
});
