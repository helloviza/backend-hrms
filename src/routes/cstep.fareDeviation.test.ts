// apps/backend/src/routes/cstep.fareDeviation.test.ts
//
// CSTEP Item 6 (2026-12-22) — the personal fare-deviation box, FLIGHTS only:
//   the Desk marks a FLIGHT line a personal deviation, sets the approved
//   official fare (APPROVED = the acknowledged option, SEARCHED = a live fare
//   from the official-route search, MANUAL = typed), the actual fare is the
//   line's booked amount, excess = max(0, actual − approved). Recorded on the
//   line, audited, shown to Finance — no settlement total changes.
//
// Real: cstep router, models, flight-options search (TBO_ENV=mock), in-memory
//   Mongo REPLICA SET on a fresh database, cstep_qc_fare_deviation.
// Stubbed: mail, S3 + PDF helpers, auth (x-test-user), workspace resolver,
//   notifyCstep.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/cstep_qc_fare_deviation";
process.env.JWT_SECRET ||= "qc";
process.env.FRONTEND_ORIGIN = "http://localhost:5173";
process.env.S3_BUCKET ||= "qc-unused";
process.env.GEMINI_API_KEY ||= "qc-unused";
process.env.TBO_ENV = "mock";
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
const { excessOf, treatmentLine, outcomeOf } = await import("../services/cstepFareDeviation.js");

const DB = "cstep_qc_fare_deviation";
const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.db!.collection(n);
const WS = oid();
const QC_PROJECT = oid();
const U = { traveller: oid(), approver: oid(), official: oid(), finance: oid(), stranger: oid() };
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
  finance: who(U.finance),
  stranger: who(U.stranger),
};
const call = (m: "get" | "post" | "patch" | "put" | "delete", as: any, path: string, body?: any) => {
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
  for (const m of Object.values(mongoose.models)) if (/^Cstep/.test(m.modelName)) await m.syncIndexes();
  await col("cstepprojects").insertOne({ _id: QC_PROJECT, workspaceId: WS, projectCode: "PRJ-QC", projectName: "QC Project", tallyProjectCC: "100 QC 01", isActive: true } as any);
  await col("customerworkspaces").insertOne({ _id: WS, customerId: String(oid()), companyName: "QC CSTEP", config: { features: { cstepEnabled: true } } } as any);
  await col("users").insertMany((Object.keys(U) as Array<keyof typeof U>).map((k) => ({ _id: U[k], email: `${k}@qc.local`, roles: ["REQUESTER"], workspaceId: WS })) as any[]);
  await col("travellerprofiles").insertOne({
    _id: TP, workspaceId: WS, travelerId: "CSTEP-001", firstName: "Asha", lastName: "Rao", isActive: true,
    claimedBy: U.traveller, tourApproverId: U.approver, officialUserId: U.official, financeUserId: U.finance,
  } as any);
}, 180_000);
afterAll(async () => {
  await mongoose.disconnect();
  await replSet?.stop();
});

// The official route: DEL ⇄ BLR. The traveller flies DEL → COK onward for personal reasons.
const TRIP = {
  type: "DOMESTIC",
  purpose: "Fare deviation QC",
  departureDate: "2027-03-10",
  returnDate: "2027-03-13",
  stations: [{ from: "Delhi", to: "Bengaluru" }],
  modesRequested: ["AIR"],
  transportRequired: false,
  accommodationRequired: false,
  sponsored: false,
  perDiemEligible: false,
};

async function approved(): Promise<string> {
  const id = String(ok(await call("post", ACT.traveller, "/requests", TRIP)).body.request._id);
  ok(await call("post", ACT.approver, `/requests/${id}/approve`));
  return id;
}
const search = (id: string, direction: "ONWARD" | "RETURN", extra: any = {}) =>
  call("post", ACT.official, `/requests/${id}/flight-options/search`, {
    direction,
    origin: direction === "ONWARD" ? "DEL" : "BLR",
    destination: direction === "ONWARD" ? "BLR" : "DEL",
    date: direction === "ONWARD" ? "2027-03-10" : "2027-03-13",
    ...extra,
  });
const detail = async (id: string, as = ACT.official) => ok(await call("get", as, `/requests/${id}`)).body;
const flights = async (id: string) => (await detail(id)).arrangements.filter((a: any) => a.arrangedType === "FLIGHT");
const trail = async (id: string, action: string) =>
  col("cstepapprovals").find({ entityId: new mongoose.Types.ObjectId(id), action }).sort({ _id: 1 }).toArray();
const dev = (id: string, lineId: string, body: any, as = ACT.official) => call("put", as, `/requests/${id}/arrangements/${lineId}/fare-deviation`, body);
const visible = (body: any) => JSON.stringify(body, (k, v) => (k === "ref" || k === "sig" ? undefined : v));
const SUPPLIER_NAME = /TBO|BONTON|Bonton|supplier/;

/** Options sent and acknowledged (a live onward pick, a live return pick) — the case back with the Desk. */
async function acknowledged() {
  const id = await approved();
  ok(await call("post", ACT.official, `/requests/${id}/start-arranging`));
  const on = ok(await search(id, "ONWARD")).body.results;
  const ret = ok(await search(id, "RETURN")).body.results;
  ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [on[0], on[1], ret[0], ret[1]] }));
  const options = (await detail(id)).request.flightOptions.options;
  const pickOn = options.find((o: any) => o.direction === "ONWARD");
  const pickRet = options.find((o: any) => o.direction === "RETURN");
  ok(await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: pickOn._id, returnOptionId: pickRet._id }));
  const lines = await flights(id);
  return { id, pickOn, pickRet, on: lines.find((a: any) => a.direction === "ONWARD"), back: lines.find((a: any) => a.direction === "RETURN") };
}

describe("excess arithmetic", () => {
  it("max(0, actual − approved), never negative; unknown actual → 0 and ACTUAL_MISSING", () => {
    expect(excessOf(9800, 5400)).toBe(4400);
    expect(excessOf(5400, 5400)).toBe(0);
    expect(excessOf(4000, 5400)).toBe(0);
    expect(excessOf(undefined, 5400)).toBe(0);
    expect(excessOf(5400.75, 5400.5)).toBe(0.25);
    expect(outcomeOf({ benchmarkFareInr: 5400, excessInr: 0 })).toBe("ACTUAL_MISSING");
    expect(treatmentLine({ nature: "COMPANY_PAID", actualFareInr: 9800, benchmarkFareInr: 5400, excessInr: 4400 })).toBe("Excess ₹4,400 recoverable from the employee");
    expect(treatmentLine({ nature: "TRAVELLER_PAID", actualFareInr: 9800, benchmarkFareInr: 5400, excessInr: 4400 })).toBe(
      "Reimbursement to be capped at the approved fare (₹5,400); excess ₹4,400 borne by the traveller",
    );
  });
});

describe("approved benchmark (acknowledged option) → excess recorded + audited", () => {
  it("pre-fill offered, fare read from the case (not the body), excess recoverable, trail names both fares + source + who", async () => {
    const { id, pickOn, on } = await acknowledged();
    const d0 = await detail(id);
    expect(d0.canRecordFareDeviation).toBe(true);
    expect(d0.fareDeviationApproved.ONWARD).toMatchObject({ fareInr: pickOn.fare, from: "DEL", to: "BLR", date: "2027-03-10" });
    expect(d0.fareDeviationApproved.RETURN.fareInr).toBeGreaterThan(0);
    expect(d0.fareDeviationSummary).toBeNull();
    // The traveller doesn't get the Desk's pre-fill.
    const asTraveller = await detail(id, ACT.traveller);
    expect(asTraveller.canRecordFareDeviation).toBe(false);
    expect(asTraveller.fareDeviationApproved).toBeUndefined();

    // Booked off-route: DEL → COK at a higher fare.
    const actual = pickOn.fare + 4400;
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { toLocation: "Kochi", flightNo: "6E-555", amount: actual, currency: "INR", status: "ARRANGED" }));
    const r = ok(await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "APPROVED", benchmarkFareInr: 1, note: "Personal stop in Kochi" }));
    expect(r.body.line.fareDeviation).toMatchObject({
      nature: "COMPANY_PAID",
      benchmarkSource: "APPROVED",
      benchmarkFareInr: pickOn.fare, // the case's fare, not the 1 the body sent
      actualFareInr: actual,
      excessInr: 4400,
      officialFrom: "DEL",
      officialTo: "BLR",
      officialDate: "2027-03-10",
      markedBy: String(U.official),
    });
    const d = await detail(id);
    expect(d.fareDeviationSummary).toMatchObject({ recoverableInr: 4400, cappedExcessInr: 0 });
    expect(d.fareDeviationSummary.lines[0]).toMatchObject({ outcome: "EXCESS", treatment: "Excess ₹4,400 recoverable from the employee", benchmarkSource: "APPROVED" });
    const [e] = await trail(id, "FARE_DEVIATION_RECORDED");
    expect(String(e.actor)).toBe(String(U.official));
    expect(e.comment).toContain("Personal deviation marked — Onward Delhi → Kochi on 2027-03-10 (6E-555)");
    expect(e.comment).toContain(`actual fare ₹${actual.toLocaleString("en-IN")}`);
    expect(e.comment).toContain(`approved official fare ₹${pickOn.fare.toLocaleString("en-IN")} (DEL → BLR on 2027-03-10) — source: approved (acknowledged) fare`);
    expect(e.comment).toContain("Company-paid booking · Excess ₹4,400 recoverable from the employee · Note: Personal stop in Kochi");
    // The activity log carries it to everyone who reads the case.
    const act = ok(await call("get", ACT.traveller, `/requests/${id}/activity`)).body.activity;
    expect(act.some((a: any) => a.action === "FARE_DEVIATION_RECORDED")).toBe(true);
    expect(visible(d) + e.comment).not.toMatch(SUPPLIER_NAME);
  });

  it("a later change of the booked fare re-computes the excess (and says so in the trail)", async () => {
    const { id, pickOn, on } = await acknowledged();
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { amount: pickOn.fare + 1000, currency: "INR" }));
    ok(await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "APPROVED" }));
    const p = ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { amount: pickOn.fare + 2500, currency: "INR" }));
    expect(p.body.line.fareDeviation).toMatchObject({ actualFareInr: pickOn.fare + 2500, excessInr: 2500 });
    const arr = await trail(id, "ARRANGE_SERVICE");
    expect(arr[arr.length - 1].comment).toContain("Personal deviation re-computed");
    expect(arr[arr.length - 1].comment).toContain("Excess ₹2,500 recoverable from the employee");
  });

  it("gates: traveller/stranger 403, a non-flight line 409, a cancelled booking 409, nothing to clear 409", async () => {
    const { id, on } = await acknowledged();
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "APPROVED" }, ACT.traveller)).status).toBe(403);
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "APPROVED" }, ACT.stranger)).status).toBe(403);
    expect((await dev(id, on._id, { benchmarkSource: "APPROVED" })).status).toBe(400); // no nature
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "GUESS" })).status).toBe(400);
    const hotel = ok(await call("post", ACT.official, `/requests/${id}/arrangements`, { arrangedType: "HOTEL", details: "QC hotel" })).body.line;
    expect((await dev(id, hotel._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 5000 })).status).toBe(409);
    expect((await call("delete", ACT.official, `/requests/${id}/arrangements/${on._id}/fare-deviation`)).status).toBe(409);
    await mongoose.model("CstepArrangement").updateOne({ _id: on._id }, { $set: { cancelled: true } });
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 5000 })).status).toBe(409);
  });
});

describe("cheaper / equal deviation — no excess, no negative recovery", () => {
  it("equal → excess 0 (NO_EXCESS); cheaper → still 0, never negative", async () => {
    const { id, on, back } = await acknowledged();
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { amount: 5000, currency: "INR" }));
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${back._id}`, { amount: 3900, currency: "INR" }));
    const eq = ok(await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 5000 })).body.line.fareDeviation;
    expect(eq).toMatchObject({ actualFareInr: 5000, excessInr: 0 });
    const ch = ok(await dev(id, back._id, { nature: "TRAVELLER_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 5200 })).body.line.fareDeviation;
    expect(ch).toMatchObject({ actualFareInr: 3900, excessInr: 0 });
    const s = (await detail(id)).fareDeviationSummary;
    expect(s).toMatchObject({ recoverableInr: 0, cappedExcessInr: 0 });
    expect(s.lines.map((l: any) => [l.outcome, l.treatment])).toEqual([
      ["NO_EXCESS", "No excess — the deviation cost no more than the approved fare; nothing to recover"],
      ["NO_EXCESS", "No excess — the deviation cost no more than the approved fare; reimburse as claimed"],
    ]);
  });

  it("no booked fare yet → recorded, excess pending (ACTUAL_MISSING), filled in when the fare is entered", async () => {
    const id = await approved();
    ok(await call("post", ACT.official, `/requests/${id}/start-arranging`));
    const [on] = await flights(id);
    const r = ok(await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 5400 })).body.line.fareDeviation;
    expect(r.actualFareInr).toBeUndefined();
    expect(r.excessInr).toBe(0);
    expect((await detail(id)).fareDeviationSummary.lines[0].outcome).toBe("ACTUAL_MISSING");
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { amount: 9800, currency: "INR" }));
    expect((await detail(id)).fareDeviationSummary).toMatchObject({ recoverableInr: 4400 });
  });
});

describe("manual override", () => {
  it("replaces the approved benchmark; who first marked it stays, the edit is stamped and audited as an update", async () => {
    const { id, pickOn, on } = await acknowledged();
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { amount: pickOn.fare + 3000, currency: "INR" }));
    const first = ok(await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "APPROVED" })).body.line.fareDeviation;
    const r = ok(await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: pickOn.fare + 1000, benchmarkFlight: "Corporate fare" })).body.line.fareDeviation;
    expect(r).toMatchObject({ benchmarkSource: "MANUAL", benchmarkFareInr: pickOn.fare + 1000, excessInr: 2000, benchmarkFlight: "Corporate fare" });
    expect(r.markedAt).toBe(first.markedAt);
    expect(r.updatedBy).toBe(String(U.official));
    const t = await trail(id, "FARE_DEVIATION_RECORDED");
    expect(t).toHaveLength(2);
    expect(t[1].comment).toMatch(/^Personal deviation updated — /);
    expect(t[1].comment).toContain("source: entered by the Desk Corporate fare");
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 0 })).status).toBe(400);
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 5_000_000 })).status).toBe(400);
  });

  it("unmark → removed from the line and the summary, the trail keeps what it was", async () => {
    const { id, on } = await acknowledged();
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { amount: 9000, currency: "INR" }));
    ok(await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 6000 }));
    const r = ok(await call("delete", ACT.official, `/requests/${id}/arrangements/${on._id}/fare-deviation`));
    expect(r.body.line.fareDeviation).toBeUndefined();
    expect((await detail(id)).fareDeviationSummary).toBeNull();
    const [c] = await trail(id, "FARE_DEVIATION_CLEARED");
    expect(c.comment).toContain("was actual ₹9,000 vs approved ₹6,000");
  });
});

describe("no approved amount — search the official route or enter it", () => {
  it("no acknowledged fare: APPROVED refused; benchmark search after booking (ARRANGED), a signed live fare recorded as SEARCHED; an edited one refused", async () => {
    const id = await approved();
    ok(await call("post", ACT.official, `/requests/${id}/start-arranging`));
    const [on] = await flights(id);
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { toLocation: "Kochi", amount: 11000, currency: "INR", status: "ARRANGED" }));
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGED");
    expect(d.canRecordFareDeviation).toBe(true);
    expect(d.fareDeviationApproved).toEqual({});
    expect(d.flightSearchDefaults.onward).toMatchObject({ fromCity: "Delhi", toCity: "Bengaluru" });
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "APPROVED" })).status).toBe(409);

    // The options search is closed once flights are booked; the benchmark search is open.
    expect((await search(id, "ONWARD")).status).toBe(409);
    const s = ok(await search(id, "ONWARD", { purpose: "BENCHMARK" })).body;
    expect(s.results.length).toBeGreaterThan(0);
    expect(visible(s)).not.toMatch(SUPPLIER_NAME);
    const pick = s.results[0];
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "SEARCHED", option: { ...pick, fare: 100 } })).status).toBe(400);
    const r = ok(await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "SEARCHED", option: pick })).body.line.fareDeviation;
    expect(r).toMatchObject({ benchmarkSource: "SEARCHED", benchmarkFareInr: pick.fare, officialFrom: "DEL", officialTo: "BLR", officialDate: "2027-03-10", actualFareInr: 11000 });
    expect(r.excessInr).toBe(Math.max(0, Math.round((11000 - pick.fare) * 100) / 100));
    expect(r.benchmarkFlight).toContain(pick.flightNo);
    const [e] = await trail(id, "FARE_DEVIATION_RECORDED");
    expect(e.comment).toContain("source: live fare searched on the official route");
    expect(e.comment).not.toMatch(SUPPLIER_NAME);
    // A nature / note edit keeps the searched benchmark (it can't be re-signed later).
    const k = ok(await dev(id, on._id, { nature: "TRAVELLER_PAID", benchmarkSource: "SEARCHED", keepBenchmark: true, note: "Paid by the traveller" })).body.line.fareDeviation;
    expect(k).toMatchObject({ nature: "TRAVELLER_PAID", benchmarkSource: "SEARCHED", benchmarkFareInr: pick.fare, officialFrom: "DEL", officialTo: "BLR", note: "Paid by the traveller" });
    // keepBenchmark with another source is no shortcut: a MANUAL fare is still required.
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", keepBenchmark: true })).status).toBe(400);
  });
});

describe("Finance sees it; settlement totals unchanged", () => {
  it("on the case with Finance: summary visible to Finance (read-only), traveller-paid label, totals as before; closed to edits", async () => {
    const id = await approved();
    ok(await call("post", ACT.official, `/requests/${id}/start-arranging`));
    const [on] = await flights(id);
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${on._id}`, { toLocation: "Kochi", amount: 9800, currency: "INR", status: "ARRANGED" }));
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    ok(await call("post", ACT.traveller, `/requests/${id}/report/start`));
    ok(await call("post", ACT.traveller, `/requests/${id}/report/submit`));
    ok(await call("post", ACT.approver, `/requests/${id}/report/approve`));
    ok(await call("post", ACT.official, `/requests/${id}/settlement/start`));
    const before: any = await col("cstepsettlements").findOne({ requestId: new mongoose.Types.ObjectId(id) });

    // Recorded at REPORT_SUBMITTED, while the Desk verifies the settlement.
    ok(await dev(id, on._id, { nature: "TRAVELLER_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 5400 }));
    const after: any = await col("cstepsettlements").findOne({ requestId: new mongoose.Types.ObjectId(id) });
    expect([after.amountClaimed, after.totalCostOfTour, after.buckets]).toEqual([before.amountClaimed, before.totalCostOfTour, before.buckets]);

    ok(await call("post", ACT.official, `/requests/${id}/settlement/finalize`, { force: true }));
    const fin = await detail(id, ACT.finance);
    expect(["TRANSFERRED_TO_FINANCE", "SETTLED"]).toContain(fin.request.status);
    expect(fin.canRecordFareDeviation).toBe(false);
    expect(fin.fareDeviationSummary).toMatchObject({ recoverableInr: 0, cappedExcessInr: 4400 });
    expect(fin.fareDeviationSummary.lines[0].treatment).toBe("Reimbursement to be capped at the approved fare (₹5,400); excess ₹4,400 borne by the traveller");
    // Past the settlement, the Desk can't change it any more.
    expect((await dev(id, on._id, { nature: "COMPANY_PAID", benchmarkSource: "MANUAL", benchmarkFareInr: 9000 })).status).toBe(409);
    const final: any = await col("cstepsettlements").findOne({ requestId: new mongoose.Types.ObjectId(id) });
    expect(final.amountClaimed).toBe(before.amountClaimed);
  });
});
