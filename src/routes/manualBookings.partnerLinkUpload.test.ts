// apps/backend/src/routes/manualBookings.partnerLinkUpload.test.ts
//
// Prod bug MB-2611-0321 (2026-12-14): Nowshiba's ticket upload on a booking
// made with "Book" from partner-link request PL-FNUSQ3 showed "Couldn't reach
// the server". The WAF log showed every attempt (26 Nov – 11 Dec) BLOCKED by
// the custom rule BlockBodyInjectionExceptCstepUploads, label
// GenericLFI_Body: a pattern in the PDF's own bytes, not in the booking. The
// request never reached this route (no App Runner log line for any of them).
//
// This file is the "throwaway DB shaped like the booking" half of that proof:
// the booking and its request are copied field-for-field in shape (ids, names
// and passport scrubbed), and the real route accepts the upload — with the
// same file name and with a plain one — exactly as it does for a normal
// manual booking. So nothing in the partner-link booking data blocks an
// upload; the fix is the scoped WAF exception (infra/waf/).
//
// Real: manual-bookings router, models, request sync, in-memory Mongo.
// Stubbed: the caller, requirePermission, mail, S3, extraction queue.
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
const uploads: any[] = [];
vi.mock("../utils/s3Upload.js", () => ({
  uploadBufferToS3: async (o: any) => {
    uploads.push(o);
    return { bucket: "test-bucket", key: `${o.keyPrefix}/${o.originalName}`, url: "" };
  },
  getObjectBuffer: async (key: string) => Buffer.from(`BYTES:${key}`),
}));
vi.mock("../services/documentExtraction.service.js", async (orig) => ({ ...(await orig<any>()), enqueueExtraction: async () => undefined }));
vi.mock("../services/location.service.js", async (orig) => ({ ...(await orig<any>()), resolveActorFromRequest: async () => null }));

const { default: manualBookingsRouter } = await import("./manualBookings.js");

const oid = () => new mongoose.Types.ObjectId();
// The real house workspace (utils/bookingAccess.ts HOUSE_WORKSPACE_ID): Nowshiba is house staff.
const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
// The uploader: a house staff member (EMPLOYEE), assigned to and creator of the booking.
const STAFF = { sub: String(oid()), email: "ops.staff@plumtrips.com", name: "Ops Staff", roles: ["EMPLOYEE"] };

const app = express();
app.use(express.json());
app.use("/api/admin/manual-bookings", (req: any, _res, next) => {
  req.user = { ...STAFF, _id: STAFF.sub };
  req.workspace = { customerId: "PLUMTRIPS-HOUSE" };
  req.workspaceObjectId = HOUSE;
  req.permissionScope = "ALL";
  next();
}, manualBookingsRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("manual-bookings-partner-link-upload-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  uploads.length = 0;
  await mongoose.connection.db!.dropDatabase();
});

const PARTNER_CUSTOMER = oid(); // the partner company = the booking's client
const PARTNER_WORKSPACE = oid(); // its CustomerWorkspace
const INTAKE_USER = oid(); // system-partner-intake

/** Same shape as prod PL-FNUSQ3: a partner-link request, approved, booking in progress. */
async function seedPartnerLinkRequest() {
  const _id = oid();
  await col("approvalrequests").insertOne({
    _id,
    ticketId: "PL-TEST01",
    workspaceId: PARTNER_WORKSPACE,
    customerId: String(PARTNER_CUSTOMER),
    customerName: "Partner Co Pvt Ltd",
    frontlinerId: INTAKE_USER,
    frontlinerEmail: "system-partner-intake@plumtrips.com",
    frontlinerName: "Partner Intake",
    managerId: INTAKE_USER,
    managerEmail: "system-partner-intake@plumtrips.com",
    managerName: "Partner Intake",
    status: "approved",
    adminState: "in_progress",
    stage: "BOOKING_IN_PROGRESS",
    cartItems: [{ type: "flight", title: "CCU → DRS", qty: 1, price: 0, meta: { tripType: "oneway", origin: "CCU", destination: "DRS" } }],
    meta: {
      customerWorkspaceId: String(PARTNER_WORKSPACE),
      travelFlow: "APPROVAL_DIRECT",
      source: "PARTNER_LINK",
      partnerLead: { caseNumber: "PL-TEST01", partnerWorkspaceId: String(PARTNER_WORKSPACE), partnerName: "Partner Co Pvt Ltd", embedMode: "direct" },
      adminAssigned: { agentType: "human", userId: STAFF.sub, agentName: STAFF.name, agentEmail: STAFF.email },
    },
    fsm: { current: "BOOKING_IN_PROGRESS", booking: { stage: "BOOKING_IN_PROGRESS" } },
    createdAt: new Date("2026-11-16T13:43:40Z"),
    updatedAt: new Date("2026-11-19T13:01:30Z"),
  });
  return _id;
}

/** Same shape as prod MB-2611-0321: Book from the admin queue (ADMIN_QUEUE, sourceBookingId = the request). */
async function seedBookedFromRequest(requestId: mongoose.Types.ObjectId) {
  const _id = oid();
  await col("manualbookings").insertOne({
    _id,
    workspaceId: PARTNER_CUSTOMER,
    bookingRef: "MB-2611-9321",
    bookingDate: new Date("2026-11-19"),
    travelDate: new Date("2026-12-31"),
    returnDate: new Date("2027-01-01"),
    reqDate: new Date("2026-11-19"),
    givenBy: "Partner Co Pvt Ltd",
    sector: "CCU-DRS",
    type: "FLIGHT",
    status: "WIP",
    subStatus: "",
    source: "ADMIN_QUEUE",
    sourceBookingId: requestId,
    itinerary: {
      origin: "CCU", destination: "DRS", flightNo: "EK 573/ EK 43/ LH 3732", airline: "Emirates & Lufthansa", tripType: "ONE_WAY",
      legs: [{ origin: "CCU", destination: "DRS", flightNo: "EK 573/ EK 43/ LH 3732", airline: "Emirates & Lufthansa", departDate: new Date("2026-12-31"), departTime: "20:35", arriveDate: new Date("2027-01-01"), arriveTime: "15:42" }],
    },
    lineItems: [],
    passengers: [{ name: "Test Traveller", type: "ADULT" }],
    pricing: { actualPrice: 0, quotedPrice: 0, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR" },
    bookedBy: STAFF.sub,
    notes: "Booked for approval request PL-TEST01",
    isActive: true,
    createdBy: STAFF.sub,
    createdByEmail: STAFF.email,
    assignmentStatus: "ASSIGNED",
    assignPerson: STAFF.sub,
    assignPersonName: STAFF.name,
    attachments: [],
    supplierName: "TBO",
    supplierPNR: "ABC123",
    bookingMonth: "November 2026",
    createdAt: new Date("2026-11-19T12:37:45Z"),
    updatedAt: new Date("2026-12-11T12:04:38Z"),
  });
  await col("approvalrequests").updateOne({ _id: requestId }, { $set: { "meta.manualBookingId": String(_id) } });
  return _id;
}

/** A normal manual booking (MANUAL, no linked request) — the kind whose uploads always worked. */
async function seedNormalBooking() {
  const _id = oid();
  await col("manualbookings").insertOne({
    _id,
    workspaceId: oid(),
    bookingRef: "MB-2612-9319",
    bookingDate: new Date("2026-12-12"),
    travelDate: new Date("2026-12-20"),
    type: "FLIGHT",
    status: "WIP",
    source: "MANUAL",
    itinerary: { origin: "DEL", destination: "BOM" },
    passengers: [{ name: "Test Traveller", type: "ADULT" }],
    pricing: { actualPrice: 0, quotedPrice: 0, gstMode: "ON_MARKUP", gstPercent: 18, currency: "INR" },
    bookedBy: STAFF.sub,
    bookingMonth: "December 2026",
    isActive: true,
    createdBy: STAFF.sub,
    createdByEmail: STAFF.email,
    attachments: [],
  });
  return _id;
}

const PDF = Buffer.from("%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n");

function upload(bookingId: unknown, filename: string) {
  return request(app)
    .post(`/api/admin/manual-bookings/${bookingId}/attachments`)
    .field("type", "ticket")
    .attach("file", PDF, { filename, contentType: "application/pdf" });
}

describe("ticket upload — partner-link booking (shape of MB-2611-0321 / PL-FNUSQ3)", () => {
  for (const filename of ["- Ms Ishita.pdf", "ticket.pdf"]) {
    it(`accepts "${filename}": 201, stored on the booking under its own name`, async () => {
      const rid = await seedPartnerLinkRequest();
      const bid = await seedBookedFromRequest(rid);

      const res = await upload(bid, filename);
      expect(res.status).toBe(201);
      expect(res.body.attachment).toMatchObject({ type: "ticket", originalFilename: filename, mimeType: "application/pdf" });

      const saved: any = await col("manualbookings").findOne({ _id: bid });
      expect(saved.attachments).toHaveLength(1);
      expect(saved.attachments[0].originalFilename).toBe(filename);
      // S3 key is filed under the booking, tenant = the booking's client (the partner company).
      expect(uploads[0]).toMatchObject({ keyPrefix: `bookings/attachments/${bid}`, customerId: String(PARTNER_CUSTOMER) });

      // The linked partner-link request follows its booking's documents.
      const req: any = await col("approvalrequests").findOne({ _id: rid });
      expect(String(req.meta.manualBookingId)).toBe(String(bid));
    });
  }
});

describe("ticket upload — normal manual booking (the control)", () => {
  for (const filename of ["- Ms Ishita.pdf", "E-Ticket- Manish and Nimish.pdf"]) {
    it(`accepts "${filename}": 201`, async () => {
      const bid = await seedNormalBooking();
      const res = await upload(bid, filename);
      expect(res.status).toBe(201);
      const saved: any = await col("manualbookings").findOne({ _id: bid });
      expect(saved.attachments.map((a: any) => a.originalFilename)).toEqual([filename]);
    });
  }
});

describe("ticket upload — refusals carry a status and a reason the UI can show", () => {
  it("unknown booking → 404 with a message", async () => {
    const res = await upload(oid(), "ticket.pdf");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Booking not found");
  });

  it("missing type → 400 with a message", async () => {
    const bid = await seedNormalBooking();
    const res = await request(app)
      .post(`/api/admin/manual-bookings/${bid}/attachments`)
      .attach("file", PDF, { filename: "ticket.pdf", contentType: "application/pdf" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/type must be one of/);
  });
});
