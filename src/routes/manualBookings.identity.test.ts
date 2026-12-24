// apps/backend/src/routes/manualBookings.identity.test.ts
//
// Manual Bookings passenger passport / PAN under the identity rule.
//
//
// Real: manual-bookings router, models, in-memory Mongo. Stubbed: the caller,
// requirePermission, mail, S3.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "jwt-secret-for-tests",
  JWT_REFRESH_SECRET: "refresh-secret-for-tests",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
  S3_BUCKET: "test-bucket",
  GEMINI_API_KEY: "test",
})) process.env[k] ||= v;

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (_req: any, _res: any, next: any) => next();
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../utils/mailer.js", () => ({ sendMail: async () => ({ messageId: "test" }) }));
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: async (o: any) => ({ bucket: "test-bucket", key: `${o.keyPrefix}/${o.originalName}`, url: "" }),
  getObjectBuffer: async (key: string) => Buffer.from(`BYTES:${key}`),
}));
vi.mock("../services/documentExtraction.service.js", async (orig) => ({ ...(await orig<any>()), enqueueExtraction: async () => undefined }));
vi.mock("../services/location.service.js", async (orig) => ({ ...(await orig<any>()), resolveActorFromRequest: async () => null }));

const { default: manualBookingsRouter } = await import("./manualBookings.js");


// Passenger passport / PAN (Travel Clearance step 1, 2026-12-24): masked on
// the detail read unless the caller holds travellerIdentityPII / SUPERADMIN
// (then logged); the edit form's untouched masks are put back on save, any
// other mask is refused; "Show" opens them through one audited log row.
// All values are made up.
const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const oid = () => new mongoose.Types.ObjectId();
const OPS_ID = String(oid());
let roles: string[] = ["ADMIN"];

const app = express();
app.use(express.json());
app.use("/api/admin/manual-bookings", (req: any, _res, next) => {
  req.user = { sub: OPS_ID, _id: OPS_ID, email: "ops@plumtrips.com", name: "Ops Person", roles };
  req.workspace = { customerId: "PLUMTRIPS-HOUSE" };
  req.workspaceObjectId = HOUSE;
  req.permissionScope = "ALL";
  next();
}, manualBookingsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const CLIENT = oid();
const PASSPORT = "Z1234567";
const PAN = "ABCDE1234F";

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("manual-bookings-identity-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  roles = ["ADMIN"];
});

const hotel = (over: any = {}) => ({
  workspaceId: String(CLIENT), type: "HOTEL", bookingDate: "2026-11-16", travelDate: "2027-01-18", status: "PENDING",
  supplierName: "TBO", givenBy: "Ops", passengers: [{ name: "Riya Sen", type: "ADULT", passportNo: PASSPORT, panNo: PAN }],
  pricing: { actualPrice: 100, quotedPrice: 120 },
  sector: "Goa",
  itinerary: { hotelName: "Test Hotel", destination: "Goa" },
  ...over,
});
async function seed() {
  roles = ["SUPERADMIN"];
  const res = await request(app).post("/api/admin/manual-bookings").send(hotel());
  if (res.status !== 201) throw new Error("seed " + res.status + " " + JSON.stringify(res.body));
  roles = ["ADMIN"];
  return String(res.body.booking._id);
}
const stored = async (id: string) => (await col("manualbookings").findOne({ _id: new mongoose.Types.ObjectId(id) }))!.passengers[0];

describe("manual booking passenger identity", () => {
  it("detail is masked without the identity grant, and writes no log row", async () => {
    const id = await seed();
    const res = await request(app).get(`/api/admin/manual-bookings/${id}`);
    expect(res.status).toBe(200);
    expect(res.body.identityWithheld).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain(PASSPORT);
    expect(JSON.stringify(res.body)).not.toContain(PAN);
    expect(await col("identityaccesslogs").countDocuments()).toBe(0);
  });

  it("SUPERADMIN sees the full values, with a log row naming the fields (never the values)", async () => {
    const id = await seed();
    roles = ["SUPERADMIN"];
    const res = await request(app).get(`/api/admin/manual-bookings/${id}`);
    expect(res.body.identityWithheld).toBe(false);
    expect(res.body.booking.passengers[0].passportNo).toBe(PASSPORT);
    const logs = await col("identityaccesslogs").find({}).toArray();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ subjectType: "MANUAL_BOOKING", basis: "SUPERADMIN", fields: ["passportNo", "panNo"] });
    expect(JSON.stringify(logs)).not.toContain(PASSPORT);
  });

  it("saving the form with its masks untouched keeps the stored values (and the response stays masked)", async () => {
    const id = await seed();
    const shown = (await request(app).get(`/api/admin/manual-bookings/${id}`)).body.booking.passengers;
    const res = await request(app).put(`/api/admin/manual-bookings/${id}`).send({ passengers: shown, remarks: "edited" });
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(PASSPORT);
    const p = await stored(id);
    expect(p.passportNo).toBe(PASSPORT);
    expect(p.panNo).toBe(PAN);
  });

  it("a mask that is not the stored value's (another passport, a new booking) is refused, nothing stored", async () => {
    const id = await seed();
    const res = await request(app)
      .put(`/api/admin/manual-bookings/${id}`)
      .send({ passengers: [{ name: "Riya Sen", type: "ADULT", passportNo: "****9999", panNo: PAN }] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("MASKED_IDENTITY_NOT_ACCEPTED");
    expect(res.body.fields).toEqual(["passengers[0].passportNo"]);
    expect((await stored(id)).passportNo).toBe(PASSPORT);

    roles = ["SUPERADMIN"];
    const created = await request(app).post("/api/admin/manual-bookings").send(hotel({ passengers: [{ name: "A B", type: "ADULT", passportNo: "****4567" }] }));
    expect(created.status).toBe(400);
    expect(created.body.code).toBe("MASKED_IDENTITY_NOT_ACCEPTED");
  });

  it("Show: full values after one AUDITED_REVEAL log row, no-store", async () => {
    const id = await seed();
    const res = await request(app).post(`/api/admin/manual-bookings/${id}/identity-reveal`).send({});
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.passengers).toEqual([{ index: 0, passportNo: PASSPORT, panNo: PAN }]);
    const logs = await col("identityaccesslogs").find({}).toArray();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ basis: "AUDITED_REVEAL", subjectType: "MANUAL_BOOKING", surface: "POST /api/admin/manual-bookings/:id/identity-reveal" });
  });

  it("the list is masked for everyone", async () => {
    await seed();
    roles = ["SUPERADMIN"];
    const res = await request(app).get(`/api/admin/manual-bookings`);
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body.docs)).not.toContain(PASSPORT);
  });
});
