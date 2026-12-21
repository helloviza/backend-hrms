// apps/backend/src/routes/cstep.hotelOptions.test.ts
//
// CSTEP travel-options loop — hotels (2026-12-21), in the same proposal as
// flights: the Desk searches a stay (TBO_ENV=mock), sends 1–4 rates of one
// hotel per stay alongside flights → OPTIONS_SENT → the requestor picks a
// flight per direction AND a rate per stay and acknowledges ONCE →
// ARRANGING with the hotel pre-filled on the HOTEL line → the Desk books the
// pick or an alternative → mark-arranged compares and flags a deviation.
// Previous header (the flight loop, which this file leaves to its own suite):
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
//   REPLICA SET on a fresh database, cstep_qc_hoteloptions.
// Stubbed: mail, S3 + PDF helpers, auth (x-test-user), workspace resolver,
//   notifyCstep (spied — the real one is dormant without a sender anyway).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.MONGO_URI = "mongodb://127.0.0.1:1/cstep_qc_hoteloptions";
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
const { resolveMargin } = await import("../services/sbtMargin.js");
const { applyMarginWithFloor } = await import("../utils/margin.js");

const DB = "cstep_qc_hoteloptions";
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
  purpose: "Hotel options QC",
  departureDate: "2027-02-10",
  returnDate: "2027-02-13",
  stations: [{ from: "Delhi", to: "Mumbai" }],
  modesRequested: ["AIR"],
  transportRequired: false,
  accommodationRequired: true,
  sponsored: false,
};
const STAY = { city: "Mumbai", checkIn: "2027-02-10", checkOut: "2027-02-13" };

async function approved(): Promise<string> {
  const r = ok(await call("post", ACT.traveller, "/requests", TRIP));
  const id = String(r.body.request._id);
  ok(await call("post", ACT.approver, `/requests/${id}/approve`));
  return id;
}
const hotelSearch = (id: string, as = ACT.official, stay: any = STAY) => call("post", as, `/requests/${id}/flight-options/hotel-search`, stay);
const flightSearch = (id: string, direction: "ONWARD" | "RETURN") =>
  call("post", ACT.official, `/requests/${id}/flight-options/search`, {
    direction,
    origin: direction === "ONWARD" ? "DEL" : "BOM",
    destination: direction === "ONWARD" ? "BOM" : "DEL",
    date: direction === "ONWARD" ? "2027-02-10" : "2027-02-13",
  });
const detail = async (id: string, as = ACT.official) => ok(await call("get", as, `/requests/${id}`)).body;
const trail = async (id: string, action: string) =>
  col("cstepapprovals").find({ entityId: new mongoose.Types.ObjectId(id), action }).sort({ _id: 1 }).toArray();
const events = () => notify.mock.calls.map((c: any[]) => c[0]);
const visible = (body: any) => JSON.stringify(body, (k, v) => (k === "ref" || k === "sig" ? undefined : v));
/** No supplier name, and none of TBO's own codes (hotel code, BookingCode). */
const SUPPLIER_NAME = /TBO|BONTON|Bonton|supplier|MOCKH\d|BookingCode|HotelCode/;
const grand = (hotels: any[]) => hotels.find((h: any) => /^Grand Residency/.test(h.hotelName));

/** Flights 2 + 2 and the Grand Residency at all three of its rates — one proposal. */
async function sentBoth(): Promise<{ id: string; options: any[] }> {
  const id = await approved();
  ok(await call("post", ACT.official, `/requests/${id}/start-arranging`));
  const onward = ok(await flightSearch(id, "ONWARD")).body.results;
  const ret = ok(await flightSearch(id, "RETURN")).body.results;
  const hotel = grand(ok(await hotelSearch(id)).body.hotels);
  ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [onward[0], onward[1], ret[0], ret[1], ...hotel.rates] }));
  return { id, options: (await detail(id)).request.flightOptions.options };
}

describe("hotel search (Desk only, TBO_ENV=mock)", () => {
  it("hotels with their rates, cheapest first, margined, signed, instant attributes — no supplier, no supplier codes", async () => {
    const id = await approved();
    const r = ok(await hotelSearch(id));
    expect(r.body.nights).toBe(3);
    expect(r.body.hotels.length).toBe(3);
    // Cheapest stay first.
    const firsts = r.body.hotels.map((h: any) => h.rates[0].fare);
    expect([...firsts].sort((a, b) => a - b)).toEqual(firsts);
    const g = grand(r.body.hotels);
    expect(g).toMatchObject({ city: "Mumbai", starRating: 4, area: "MG Road, Mumbai" });
    expect(g.rates.map((x: any) => [x.roomType, x.board, x.refundable])).toEqual([
      ["Deluxe Room", "Room only", false],
      ["Deluxe Room", "Breakfast", true],
      ["Executive Suite", "Half board", true],
    ]);
    // The workspace's hotel margin on our net (mock net: ₹5,200 × 3 nights).
    const pct = (await resolveMargin(WS, "hotel", false)).pct;
    expect(g.rates[0].fare).toBe(Math.round(applyMarginWithFloor(15600, pct, null)));
    expect(g.rates[0].farePerNight).toBe(Math.round(g.rates[0].fare / 3));
    for (const x of g.rates) {
      expect(x).toMatchObject({ kind: "HOTEL", source: "LIVE", checkIn: "2027-02-10", checkOut: "2027-02-13", nights: 3, currency: "INR" });
      expect(typeof x.sig).toBe("string");
      expect(typeof x.ref).toBe("string");
      expect(x.hotelKey).toBe(g.hotelKey);
      // The policy is read on demand, never on the search.
      expect("fareRules" in x).toBe(false);
      expect("freeCancelUntil" in x).toBe(false);
    }
    expect(visible(r.body)).not.toMatch(SUPPLIER_NAME);
    // Photos (2026-12-22): an opaque token per hotel — never the supplier's code or a photo URL.
    const { hotelCodeOfToken } = await import("../services/cstepHotelPhotos.js");
    for (const h of r.body.hotels) {
      expect(typeof h.photo).toBe("string");
      expect(hotelCodeOfToken(h.photo)).toMatch(/^MOCKH\d$/);
    }
    expect(new Set(r.body.hotels.map((h: any) => h.photo)).size).toBe(3);
    expect(JSON.stringify(r.body)).not.toMatch(/MOCKH\d|https?:\/\/[^"]*\.(jpe?g|png|webp)/i);
  });

  it("refuses the traveller, a past check-in, a reversed stay", async () => {
    const id = await approved();
    expect((await hotelSearch(id, ACT.traveller)).status).toBe(403);
    expect((await hotelSearch(id, ACT.official, { ...STAY, checkIn: "2020-01-01", checkOut: "2020-01-03" })).body.code).toBe("PAST_DATE");
    expect((await hotelSearch(id, ACT.official, { ...STAY, checkOut: "2027-02-09" })).status).toBe(400);
    expect((await hotelSearch(id, ACT.official, { ...STAY, city: "" })).status).toBe(400);
  });

  it("See cancellation policy (Desk): read on demand — free-cancellation day + tiers, wording, no supplier", async () => {
    const id = await approved();
    const g = grand(ok(await hotelSearch(id)).body.hotels);
    const breakfast = g.rates[1];
    const r = ok(await call("post", ACT.official, `/requests/${id}/flight-options/rules`, { option: breakfast })).body.rules;
    // Mock tiers: free from today, 100% from 3 days before check-in (7 Feb).
    expect(r).toMatchObject({ status: "OK", freeCancelUntil: "2027-02-06", wording: "Cancellation policy as of search · confirmed at booking" });
    expect(r.cancellation.at(-1)).toEqual({ window: "From 7 Feb 2027", charge: "100% of the stay (non-refundable)" });
    expect(r.cancellation[0].charge).toBe("Free cancellation");
    const nonRef = ok(await call("post", ACT.official, `/requests/${id}/flight-options/rules`, { option: g.rates[0] })).body.rules;
    expect(nonRef.freeCancelUntil).toBeUndefined();
    expect(nonRef.cancellation.map((x: any) => x.charge)).toEqual(["100% of the stay (non-refundable)"]);
    // An edited rate is not a search rate.
    expect((await call("post", ACT.official, `/requests/${id}/flight-options/rules`, { option: { ...breakfast, fare: 1 } })).status).toBe(400);
    expect(visible(r)).not.toMatch(SUPPLIER_NAME);
  });
});

describe("send — flights and a hotel in one proposal", () => {
  it("one OPTIONS_SENT; hotel rates stored LIVE with their policy read at send; rate labels; supplier only server-side", async () => {
    const { id, options } = await sentBoth();
    const d = await detail(id);
    expect(d.request.status).toBe("OPTIONS_SENT");
    const hotels = options.filter((o: any) => o.kind === "HOTEL");
    expect(options.filter((o: any) => o.kind !== "HOTEL")).toHaveLength(4);
    expect(hotels.map((o: any) => [o.roomType, o.board, o.source])).toEqual([
      ["Deluxe Room", "Room only", "LIVE"],
      ["Deluxe Room", "Breakfast", "LIVE"],
      ["Executive Suite", "Half board", "LIVE"],
    ]);
    expect(hotels.every((o: any) => o.stayKey === "mumbai|2027-02-10|2027-02-13" && o.fareLabel === "Live fare · confirmed at booking")).toBe(true);
    // The policy was read at send and recorded on each rate.
    expect(hotels.every((o: any) => o.fareRules?.status === "OK" && o.fareRules.wording === "Cancellation policy as of search · confirmed at booking")).toBe(true);
    expect(hotels[1].freeCancelUntil).toBe("2027-02-06");
    expect(hotels[0].freeCancelUntil).toBeUndefined();
    // Each LIVE rate carries the hotel's photo token, set by the server from the sealed ref.
    const { hotelCodeOfToken } = await import("../services/cstepHotelPhotos.js");
    expect(hotels.every((o: any) => typeof o.photo === "string" && hotelCodeOfToken(o.photo) === hotelCodeOfToken(hotels[0].photo))).toBe(true);
    expect(JSON.stringify(await detail(id, ACT.traveller))).not.toMatch(/MOCKH\d/);
    expect(visible(d)).not.toMatch(SUPPLIER_NAME);
    expect(visible(await detail(id, ACT.traveller))).not.toMatch(SUPPLIER_NAME);
    const raw: any = await col(mongoose.model("CstepTravelRequest").collection.name).findOne({ _id: new mongoose.Types.ObjectId(id) });
    expect(raw.flightOptionSuppliers).toHaveLength(7);
    const [e] = await trail(id, "SEND_FLIGHT_OPTIONS");
    expect(e.comment).toContain("Sent 4 flight and 3 hotel option(s) — live fares, confirmed at booking");
    expect(e.comment).toContain("Hotel, Mumbai 2027-02-10 to 2027-02-13: Grand Residency Mumbai — Deluxe Room (rate option 1, Room only · Non-refundable)");
    expect(e.comment).toContain("Deluxe Room (rate option 2, Breakfast · Refundable · free cancellation until 6 Feb 2027)");
    expect(e.comment).not.toMatch(SUPPLIER_NAME);
    const sentCall: any = notify.mock.calls.find((c: any[]) => c[0] === "FLIGHT_OPTIONS_SENT");
    expect(sentCall[2]).toMatchObject({ optionCount: 7, optionKinds: { flight: true, hotel: true } });
  });

  it("hotel only: allowed with no flights; one hotel per stay; 1–4 rates; a typed hotel is MANUAL", async () => {
    const id = await approved();
    const hotels = ok(await hotelSearch(id)).body.hotels;
    const g = grand(hotels);
    const other = hotels.find((h: any) => h.hotelKey !== g.hotelKey);
    expect((await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [g.rates[0], other.rates[0]] })).body.error).toMatch(/One hotel per stay/);
    const five = [...g.rates, { ...g.rates[0], fare: 1 }, { ...g.rates[1], fare: 2 }];
    expect((await call("post", ACT.official, `/requests/${id}/flight-options`, { options: five })).body.error).toMatch(/1 to 4 rates/);
    // A client-supplied photo token is never trusted: a typed hotel has no photos.
    const manual = { kind: "HOTEL", hotelName: "Sea Breeze Inn", area: "Juhu", city: "Mumbai", starRating: 3, roomType: "Twin Room", board: "Breakfast", refundable: true, checkIn: "2027-02-10", checkOut: "2027-02-13", fare: 9000, photo: g.photo };
    ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [manual] }));
    const d = await detail(id);
    expect(d.request.status).toBe("OPTIONS_SENT");
    expect(d.request.flightOptions.options[0]).toMatchObject({ kind: "HOTEL", source: "MANUAL", nights: 3, fare: 9000, farePerNight: 3000, hotelName: "Sea Breeze Inn" });
    expect(d.request.flightOptions.options[0].photo).toBeUndefined();
    // The typed rate's policy: the Desk confirms it at booking.
    const r = ok(await call("get", ACT.traveller, `/requests/${id}/flight-options/${d.request.flightOptions.options[0]._id}/rules`)).body.rules;
    expect(r).toMatchObject({ status: "UNAVAILABLE" });
    expect(r.note).toMatch(/Added by the Travel Desk/);
    // Never searched, so never "as of search".
    expect(r.wording).toBe("Cancellation policy as entered by the Desk · confirmed at booking");
    expect(r.wording).not.toMatch(/as of search/);
    const sentCall: any = notify.mock.calls.find((c: any[]) => c[0] === "FLIGHT_OPTIONS_SENT");
    expect(sentCall[2].optionKinds).toEqual({ flight: false, hotel: true });
  });

  it("a flight already booked: flights refused, a hotel may still be sent", async () => {
    const id = await approved();
    const lines = ok(await call("post", ACT.official, `/requests/${id}/start-arranging`)).body.arrangements;
    const flightLine = lines.find((l: any) => l.arrangedType === "FLIGHT");
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${flightLine._id}`, { status: "ARRANGED", amount: 5000, currency: "INR" }));
    expect((await detail(id)).travelOptionKinds).toEqual({ flight: false, hotel: true });
    const onward = ok(await flightSearch(id, "ONWARD")).body.results;
    const g = grand(ok(await hotelSearch(id)).body.hotels);
    expect((await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [onward[0], onward[1], g.rates[0]] })).status).toBe(409);
    ok(await call("post", ACT.official, `/requests/${id}/flight-options`, { options: [g.rates[0], g.rates[1]] }));
    expect((await detail(id)).request.status).toBe("OPTIONS_SENT");
  });
});

describe("acknowledge once — flights and hotel", () => {
  it("needs a pick for every direction and every stay; then ARRANGING with the hotel pre-filled on the HOTEL line", async () => {
    const { id, options } = await sentBoth();
    const on = options.find((o: any) => o.direction === "ONWARD");
    const ret = options.find((o: any) => o.direction === "RETURN");
    const breakfast = options.find((o: any) => o.kind === "HOTEL" && o.board === "Breakfast");
    // Flights alone are not enough when a stay was offered.
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: on._id, returnOptionId: ret._id })).body.error).toMatch(/hotel rate for the stay in Mumbai/);
    // A flight option is not a hotel pick; two rates of one stay are not one pick.
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: on._id, returnOptionId: ret._id, hotelOptionIds: [on._id] })).status).toBe(400);
    const both = options.filter((o: any) => o.kind === "HOTEL").slice(0, 2).map((o: any) => o._id);
    expect((await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: on._id, returnOptionId: ret._id, hotelOptionIds: both })).status).toBe(400);
    expect((await call("post", ACT.official, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: on._id, returnOptionId: ret._id, hotelOptionIds: [breakfast._id] })).status).toBe(403);

    ok(await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: on._id, returnOptionId: ret._id, hotelOptionIds: [breakfast._id] }));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGING");
    expect(d.request.flightOptions.status).toBe("ACKNOWLEDGED");
    expect(d.request.flightOptions.selection.hotelOptionIds.map(String)).toEqual([String(breakfast._id)]);
    const hotelLines = d.arrangements.filter((a: any) => a.arrangedType === "HOTEL");
    expect(hotelLines).toHaveLength(1); // the seeded line, not a new one
    expect(hotelLines[0]).toMatchObject({
      source: "REQUESTED",
      hotelName: "Grand Residency Mumbai",
      travelDate: "2027-02-10",
      checkOutDate: "2027-02-13",
      toLocation: "Mumbai",
      amount: breakfast.fare,
      amountInr: breakfast.fare,
      status: "PENDING",
      ackOptionId: breakfast._id,
    });
    expect(hotelLines[0].details).toBe("Grand Residency Mumbai · Deluxe Room · 3 nights · Breakfast · Refundable · free cancellation until 6 Feb 2027");
    expect(hotelLines[0].ackFareTerms).toMatchObject({ roomType: "Deluxe Room", board: "Breakfast", refundable: true, freeCancelUntil: "2027-02-06", fareRules: { status: "OK" } });
    // The flights were pre-filled in the same acknowledgement.
    expect(d.arrangements.find((a: any) => a.arrangedType === "FLIGHT" && a.direction === "ONWARD").flightNo).toBe(on.flightNo);
    const [e] = await trail(id, "ACKNOWLEDGE_FLIGHT_OPTIONS");
    expect(e.comment).toContain(`Onward: ${on.flightNo}`);
    expect(e.comment).toContain(`Hotel, Mumbai: Grand Residency Mumbai — Deluxe Room, 2027-02-10→2027-02-13 (3 nights), ₹${breakfast.fare.toLocaleString("en-IN")} (live fare, confirmed at booking) · Breakfast · Refundable · free cancellation until 6 Feb 2027`);
    const ackCall: any = notify.mock.calls.find((c: any[]) => c[0] === "FLIGHT_OPTIONS_ACKNOWLEDGED");
    expect(ackCall[2].optionKinds).toEqual({ flight: true, hotel: true });
    expect(ackCall[2].flightLines).toHaveLength(3);
    expect(visible(d)).not.toMatch(SUPPLIER_NAME);
  });
});

/** sentBoth → acknowledged (first onward, first return, the breakfast rate). */
async function acknowledgedBoth() {
  const { id, options } = await sentBoth();
  const on = options.find((o: any) => o.direction === "ONWARD");
  const ret = options.find((o: any) => o.direction === "RETURN");
  const pick = options.find((o: any) => o.kind === "HOTEL" && o.board === "Breakfast");
  ok(await call("post", ACT.traveller, `/requests/${id}/flight-options/acknowledge`, { onwardOptionId: on._id, returnOptionId: ret._id, hotelOptionIds: [pick._id] }));
  const lines = (await detail(id)).arrangements;
  return {
    id,
    pick,
    flights: lines.filter((a: any) => a.arrangedType === "FLIGHT"),
    hotel: lines.find((a: any) => a.arrangedType === "HOTEL"),
  };
}
async function bookFlights(id: string, flights: any[]) {
  for (const f of flights) ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${f._id}`, { status: "ARRANGED" }));
}

describe("book — decoupled, compared per stay", () => {
  it("the acknowledged hotel booked as picked: no deviation, no notice", async () => {
    const { id, flights, hotel } = await acknowledgedBoth();
    await bookFlights(id, flights);
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${hotel._id}`, { status: "ARRANGED" }));
    notify.mockClear();
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGED");
    const h = d.request.flightOptions.comparison.find((c: any) => c.kind === "HOTEL");
    expect(h).toMatchObject({ stayKey: "mumbai|2027-02-10|2027-02-13", ackHotelName: "Grand Residency Mumbai", bookedHotelName: "Grand Residency Mumbai", hotelDeviates: false, fareDeviates: false, material: false });
    expect(d.request.flightOptions.comparison).toHaveLength(3);
    const [e] = await trail(id, "FLIGHT_BOOKING_COMPARED");
    expect(e.comment).toMatch(/^Booked as acknowledged — /);
    expect(e.comment).toContain("Hotel, Mumbai: Grand Residency Mumbai as acknowledged");
    expect(events()).toEqual(["ARRANGED"]);
  });

  it("an alternative hotel at a dearer fare: flagged, audited, a soft notice — never a block", async () => {
    const { id, flights, hotel, pick } = await acknowledgedBoth();
    await bookFlights(id, flights);
    const dearer = Math.round(pick.fare * 1.25);
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${hotel._id}`, { hotelName: "Trident Bandra Kurla", amount: dearer, currency: "INR", status: "ARRANGED" }));
    const [edit] = (await trail(id, "ARRANGE_SERVICE")).slice(-1);
    expect(edit.comment).toContain("| Hotel: Trident Bandra Kurla 2027-02-10 to 2027-02-13");
    notify.mockClear();
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const d = await detail(id);
    expect(d.request.status).toBe("ARRANGED");
    const h = d.request.flightOptions.comparison.find((c: any) => c.kind === "HOTEL");
    expect(h).toMatchObject({ bookedHotelName: "Trident Bandra Kurla", ackFare: pick.fare, bookedFare: dearer, hotelDeviates: true, fareDeviates: true, material: true });
    const line = `Hotel, Mumbai: Grand Residency Mumbai → Trident Bandra Kurla · fare ₹${pick.fare.toLocaleString("en-IN")} → ₹${dearer.toLocaleString("en-IN")}`;
    const [e] = await trail(id, "FLIGHT_BOOKING_COMPARED");
    expect(e.comment).toContain("DEVIATION from the acknowledged flights and hotel");
    expect(e.comment).toContain(line);
    expect(events()).toEqual(["ARRANGED", "FLIGHT_BOOKING_DEVIATION"]);
    const devCall: any = notify.mock.calls.find((c: any[]) => c[0] === "FLIGHT_BOOKING_DEVIATION");
    expect(devCall[2].flightLines).toEqual([line]);
    expect(devCall[2].optionKinds).toEqual({ flight: false, hotel: true });
  });

  it("same hotel, fare up under 10%: recorded as a deviation, not material — no notice", async () => {
    const { id, flights, hotel, pick } = await acknowledgedBoth();
    await bookFlights(id, flights);
    ok(await call("patch", ACT.official, `/requests/${id}/arrangements/${hotel._id}`, { amount: Math.round(pick.fare * 1.05), currency: "INR", status: "ARRANGED" }));
    notify.mockClear();
    ok(await call("post", ACT.official, `/requests/${id}/mark-arranged`));
    const h = (await detail(id)).request.flightOptions.comparison.find((c: any) => c.kind === "HOTEL");
    expect(h).toMatchObject({ hotelDeviates: false, fareDeviates: true, material: false });
    expect(events()).toEqual(["ARRANGED"]);
  });
});
