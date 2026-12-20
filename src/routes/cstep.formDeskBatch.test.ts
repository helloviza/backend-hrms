// apps/backend/src/routes/cstep.formDeskBatch.test.ts
//
// CSTEP request-form + Travel Desk batch (2026-12-20):
//   - the Desk's arrangement seeding now pulls the RETURN leg as well as the
//     onward one (it used to seed one row per mode, so the Desk typed the
//     return flight in by hand), each with its own route + date;
//   - "Transport required" carries the cab's From / To / date / time onto the
//     request and into the seeded CAB arrangement;
//   - each destination row takes its own From / To date;
//   - the Desk edits a line's route, and report/start carries it to the leg;
//   - a booked flight's boarding pass is optional: no "not available" tick,
//     no declaration line, submit never blocked for it.
//
// Real: cstep router, models, in-memory Mongo REPLICA SET on a fresh
//   database, cstep_qc_formdeskbatch.
// Stubbed: mail, S3 + PDF helpers, auth (x-test-user), workspace resolver.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/cstep_qc_formdeskbatch";
process.env.JWT_SECRET ||= "qc";
process.env.FRONTEND_ORIGIN = "http://localhost:5173";
process.env.S3_BUCKET ||= "qc-unused";
process.env.GEMINI_API_KEY ||= "qc-unused";

vi.mock("../utils/mailer.js", () => ({ sendMail: vi.fn(async () => ({ ok: true })) }));
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: vi.fn(async () => ({ key: "qc" })),
  getObjectBuffer: vi.fn(async () => Buffer.from("")),
}));
vi.mock("../utils/s3Presign.js", () => ({ presignGetObject: vi.fn(async () => "http://qc/presigned") }));
vi.mock("../utils/cstepEventRequestPdf.js", () => ({ uploadCstepEventRequestPdf: vi.fn(async () => ({})) }));
vi.mock("../utils/cstepPacketPdf.js", () => ({ uploadCstepPacketPdf: vi.fn(async () => ({})) }));

const { default: cstepRouter } = await import("./cstep.js");
const { claimDeclarationItems } = await import("../utils/cstepClaimPdf.js");

const DB = "cstep_qc_formdeskbatch";
const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.db!.collection(n);
const WS = oid();
const QC_PROJECT = oid();
const U = { traveller: oid(), approver: oid(), official: oid() };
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
const ACT = { traveller: who(U.traveller), approver: who(U.approver, ["APPROVER"]), official: who(U.official) };
const call = (m: "get" | "post" | "patch" | "delete", as: any, path: string, body?: any) => {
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
  await mongoose.connection.syncIndexes();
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

const BASE = {
  type: "DOMESTIC",
  purpose: "QC batch",
  departureDate: "2026-12-01",
  returnDate: "2026-12-04",
  transportRequired: false,
  accommodationRequired: false,
  sponsored: false,
};

/** Create → approve → start arranging. Returns the id and the seeded lines. */
async function arranging(body: any): Promise<{ id: string; lines: any[] }> {
  const r = ok(await call("post", ACT.traveller, "/requests", { ...BASE, ...body }));
  const id = String(r.body.request._id);
  ok(await call("post", ACT.approver, `/requests/${id}/approve`));
  const lines = ok(await call("post", ACT.official, `/requests/${id}/start-arranging`)).body.arrangements;
  return { id, lines };
}
const routeOf = (l: any) => ({ direction: l.direction, fromLocation: l.fromLocation, toLocation: l.toLocation, travelDate: l.travelDate, travelTime: l.travelTime });

describe("Desk seeding pulls the return leg", () => {
  it("AIR on a single-destination trip seeds Onward + Return flights, each with its route and date", async () => {
    const { lines } = await arranging({ stations: [{ from: "Bengaluru", to: "Delhi" }], modesRequested: ["AIR"] });
    const flights = lines.filter((l: any) => l.arrangedType === "FLIGHT");
    expect(flights).toHaveLength(2);
    expect(flights.map(routeOf)).toEqual([
      { direction: "ONWARD", fromLocation: "Bengaluru", toLocation: "Delhi", travelDate: "2026-12-01", travelTime: undefined },
      { direction: "RETURN", fromLocation: "Delhi", toLocation: "Bengaluru", travelDate: "2026-12-04", travelTime: undefined },
    ]);
    for (const f of flights) {
      expect(f.source).toBe("REQUESTED");
      expect(f.status).toBe("PENDING");
    }
  });

  it("multi-destination: the return comes back from the last destination to the start", async () => {
    const { lines } = await arranging({
      returnDate: "2026-12-09",
      stations: [{ from: "Bengaluru", to: "Delhi" }, { from: "Delhi", to: "Jaipur" }],
      modesRequested: ["RAIL"],
    });
    expect(lines.map(routeOf)).toEqual([
      { direction: "ONWARD", fromLocation: "Bengaluru", toLocation: "Delhi", travelDate: "2026-12-01", travelTime: undefined },
      { direction: "RETURN", fromLocation: "Jaipur", toLocation: "Bengaluru", travelDate: "2026-12-09", travelTime: undefined },
    ]);
  });

  it("OTHER mode stays a single row with no route", async () => {
    const { lines } = await arranging({ stations: [{ from: "Bengaluru", to: "Delhi" }], modesRequested: ["OTHER"], modeOther: "Ferry" });
    expect(lines).toHaveLength(1);
    expect(routeOf(lines[0])).toEqual({ direction: undefined, fromLocation: undefined, toLocation: undefined, travelDate: undefined, travelTime: undefined });
    expect(lines[0].details).toBe("Ferry");
  });

  it("the Desk edits the return's route; report/start carries the edited route and directions", async () => {
    const a = await arranging({ stations: [{ from: "Bengaluru", to: "Delhi" }], modesRequested: ["AIR"] });
    const [onward, ret] = a.lines;
    ok(await call("patch", ACT.official, `/requests/${a.id}/arrangements/${ret._id}`, { fromLocation: "Gurugram", travelDate: "2026-12-05", travelTime: "18:45" }));
    const bad = await call("patch", ACT.official, `/requests/${a.id}/arrangements/${ret._id}`, { travelTime: "25:00" });
    expect(bad.status).toBe(400);
    const badDir = await call("patch", ACT.official, `/requests/${a.id}/arrangements/${ret._id}`, { direction: "SIDEWAYS" });
    expect(badDir.status).toBe(400);
    for (const l of [onward, ret]) ok(await call("patch", ACT.official, `/requests/${a.id}/arrangements/${l._id}`, { amount: 5000, currency: "INR", status: "ARRANGED" }));
    ok(await call("post", ACT.official, `/requests/${a.id}/mark-arranged`));
    const legs = ok(await call("post", ACT.traveller, `/requests/${a.id}/report/start`)).body.legs as any[];
    expect(legs.map((l) => [l.direction, l.travelMode, l.fromLocation, l.toLocation, l.fromDate])).toEqual([
      ["ONWARD", "FLIGHT", "Bengaluru", "Delhi", "2026-12-01"],
      ["RETURN", "FLIGHT", "Gurugram", "Bengaluru", "2026-12-05"],
    ]);
  });

  it("a return the Desk never touches is dropped at mark-arranged (the seeded route is not a touch)", async () => {
    const a = await arranging({ stations: [{ from: "Bengaluru", to: "Delhi" }], modesRequested: ["AIR"] });
    const [onward] = a.lines;
    ok(await call("patch", ACT.official, `/requests/${a.id}/arrangements/${onward._id}`, { amount: 5000, currency: "INR", status: "ARRANGED" }));
    ok(await call("post", ACT.official, `/requests/${a.id}/mark-arranged`));
    const after = await col("csteparrangements").find({ requestId: new mongoose.Types.ObjectId(a.id) }).toArray();
    expect(after.map((l: any) => l.direction)).toEqual(["ONWARD"]);
  });

  it("a Desk-set direction wins over creation order when report legs are seeded", async () => {
    const a = await arranging({ stations: [{ from: "Bengaluru", to: "Delhi" }], modesRequested: ["AIR"] });
    const [onward, ret] = a.lines;
    // The Desk adds a connecting onward flight AFTER the seeded return.
    const extra = ok(await call("post", ACT.official, `/requests/${a.id}/arrangements`, { arrangedType: "FLIGHT", amount: 3000, currency: "INR" })).body.line;
    ok(await call("patch", ACT.official, `/requests/${a.id}/arrangements/${extra._id}`, { direction: "ONWARD", fromLocation: "Delhi", toLocation: "Agra" }));
    for (const l of [onward, ret]) ok(await call("patch", ACT.official, `/requests/${a.id}/arrangements/${l._id}`, { amount: 5000, currency: "INR", status: "ARRANGED" }));
    ok(await call("post", ACT.official, `/requests/${a.id}/mark-arranged`));
    const legs = ok(await call("post", ACT.traveller, `/requests/${a.id}/report/start`)).body.legs as any[];
    const dirOf = (arrId: string) => legs.find((l) => String(l.arrangementId) === String(arrId))?.direction;
    expect(dirOf(onward._id)).toBe("ONWARD");
    expect(dirOf(ret._id)).toBe("RETURN");
    expect(dirOf(extra._id)).toBe("ONWARD"); // last FLIGHT by creation, but the Desk said Onward
  });
});

describe("Cab From / To / date / time", () => {
  it("is stored on the request and carried into the seeded CAB arrangement", async () => {
    const { id, lines } = await arranging({
      stations: [{ from: "Bengaluru", to: "Delhi" }],
      transportRequired: true,
      transportRequiredNote: "Two bags",
      cabDetails: { from: "Delhi Airport T3", to: "India Habitat Centre", date: "2026-12-01", time: "09:30" },
    });
    const req = ok(await call("get", ACT.traveller, `/requests/${id}`)).body.request;
    expect(req.cabDetails).toEqual({ from: "Delhi Airport T3", to: "India Habitat Centre", date: "2026-12-01", time: "09:30" });
    const cab = lines.find((l: any) => l.arrangedType === "CAB");
    expect(routeOf(cab)).toEqual({ direction: undefined, fromLocation: "Delhi Airport T3", toLocation: "India Habitat Centre", travelDate: "2026-12-01", travelTime: "09:30" });
    expect(cab.details).toBe("Two bags");
  });

  it("rejects a bad cab time; switching transport off clears the stored cab", async () => {
    const bad = await call("post", ACT.traveller, "/requests", { ...BASE, stations: [{ from: "A", to: "B" }], transportRequired: true, cabDetails: { time: "9.30am" } });
    expect(bad.status).toBe(400);
    const r = ok(await call("post", ACT.traveller, "/requests", { ...BASE, saveDraft: true, stations: [{ from: "A", to: "B" }], transportRequired: true, cabDetails: { from: "A", time: "07:00" } }));
    const id = String(r.body.request._id);
    ok(await call("patch", ACT.traveller, `/requests/${id}`, { ...BASE, saveDraft: true, stations: [{ from: "A", to: "B" }], transportRequired: false, cabDetails: null }));
    const after = await col("csteptravelrequests").findOne({ _id: new mongoose.Types.ObjectId(id) });
    expect(after?.cabDetails ?? null).toBeNull();
    // An edit that doesn't send cabDetails keeps it.
    ok(await call("patch", ACT.traveller, `/requests/${id}`, { ...BASE, saveDraft: true, stations: [{ from: "A", to: "B" }], transportRequired: true, cabDetails: { from: "A" } }));
    ok(await call("patch", ACT.traveller, `/requests/${id}`, { ...BASE, saveDraft: true, purpose: "renamed", stations: [{ from: "A", to: "B" }], transportRequired: true }));
    expect((await col("csteptravelrequests").findOne({ _id: new mongoose.Types.ObjectId(id) }))?.cabDetails).toEqual({ from: "A" });
  });
});

describe("Per-destination From / To dates", () => {
  it("are stored per destination row", async () => {
    const r = ok(await call("post", ACT.traveller, "/requests", {
      ...BASE,
      stations: [{ from: "Bengaluru", to: "Delhi", fromDate: "2026-12-01", toDate: "2026-12-03", durationOfStay: "2" }, { from: "Delhi", to: "Agra", fromDate: "2026-12-03", toDate: "2026-12-04" }],
    }));
    const req = ok(await call("get", ACT.traveller, `/requests/${r.body.request._id}`)).body.request;
    expect(req.stations).toEqual([
      { from: "Bengaluru", to: "Delhi", durationOfStay: "2", fromDate: "2026-12-01", toDate: "2026-12-03" },
      { from: "Delhi", to: "Agra", fromDate: "2026-12-03", toDate: "2026-12-04" },
    ]);
  });

  it("refuse a To date before the From date", async () => {
    const bad = await call("post", ACT.traveller, "/requests", { ...BASE, stations: [{ from: "A", to: "B", fromDate: "2026-12-03", toDate: "2026-12-01" }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/Destination 1/);
  });
});

describe("A booked flight's boarding pass is optional", () => {
  it("submit goes through without one; the 'not available' tick is refused", async () => {
    const a = await arranging({ stations: [{ from: "Bengaluru", to: "Delhi" }], modesRequested: ["AIR"] });
    for (const l of a.lines) ok(await call("patch", ACT.official, `/requests/${a.id}/arrangements/${l._id}`, { amount: 5000, currency: "INR", status: "ARRANGED" }));
    ok(await call("post", ACT.official, `/requests/${a.id}/mark-arranged`));
    const legs = ok(await call("post", ACT.traveller, `/requests/${a.id}/report/start`)).body.legs as any[];
    expect(legs.every((l) => l.arrangementId)).toBe(true);
    const tick = await call("patch", ACT.traveller, `/requests/${a.id}/report/legs/${legs[0]._id}`, { boardingPassUnavailable: true });
    expect(tick.status).toBe(400);
    ok(await call("patch", ACT.traveller, `/requests/${a.id}/report/legs/${legs[0]._id}`, { boardingPassUnavailable: false }));
    const submit = await call("post", ACT.traveller, `/requests/${a.id}/report/submit`, { hardCopy: "NO" });
    expect(submit.body.missingLegs).toBeUndefined();
    expect(submit.status).toBe(200);
  });

  it("the self-declaration no longer lists a booked flight, even one ticked before the change", () => {
    const items = claimDeclarationItems({ formType: "TOUR_PROPOSAL" } as any, [
      { _id: "a", direction: "ONWARD", travelMode: "FLIGHT", arrangementId: "x", boardingPassUnavailable: true, boardingPassAttachmentIds: [], fare: 5000 } as any,
      { _id: "b", direction: "RETURN", travelMode: "CAB", noBill: true, fare: 400 } as any,
    ]);
    expect(items.map((i) => [i.lineId, i.kind])).toEqual([["b", "REPORT_LEG"]]);
  });
});
