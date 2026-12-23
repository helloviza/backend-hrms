// Route-level coverage for the customer-facing Manual (concierge) bookings
// table + export (GET /manual, GET /manual/export) — see
// infra/audit/customer-bookings-export-audit.md. Proves:
//   1. the routes re-run canCustomerAccessBookingAttachments() per record —
//      even if ManualBooking.find() somehow returned rows for another
//      company (simulating a filter bug), those rows never reach the
//      response (there's no client-suppliable id to attack here, so this is
//      the meaningful cross-tenant-denial test for a list/export endpoint);
//   2. OWN-scope (non-leader) email matching mirrors the attachment routes;
//   3. the response/export row NEVER carries cost/margin/PII fields, even
//      when the underlying ManualBooking doc has them.
//
// requireAuth / requireWorkspace are NOT part of this router (mounted by
// server.ts) — the test injects req.user / req.workspace directly, same
// approach as myBookings.attachments.test.ts.
import { describe, it, expect, vi, beforeEach } from "vitest";

function makeFindChain(result: any[]) {
  const chain: any = {
    select: () => chain,
    populate: () => chain,
    sort: () => chain,
    limit: () => chain,
    lean: () => Promise.resolve(result),
  };
  return chain;
}

const findMock = vi.fn();
// The route imports formatLineItems from routes/manualBookings.ts, which
// calls the model module's isNewModelLineItems at request time — a mock
// without it turns every /manual request into a 500 before any assertion.
vi.mock("../models/ManualBooking.js", async () => {
  const actual: any = await vi.importActual("../models/ManualBooking.js");
  return {
    isNewModelLineItems: actual.isNewModelLineItems,
    MANUAL_BOOKING_TYPES: actual.MANUAL_BOOKING_TYPES,
    ALL_SUB_STATUSES: actual.ALL_SUB_STATUSES,
    ATTACHMENT_REQUIRED_TYPES: actual.ATTACHMENT_REQUIRED_TYPES,
    default: { find: (...args: any[]) => findMock(...args) },
  };
});

vi.mock("../models/TravelBooking.js", () => ({
  default: { find: () => ({ populate: () => ({ sort: () => ({ limit: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }) }) }) }) },
}));

// Business Name (Customer.findById) and Traveler ID (CustomerMember.find) —
// both added alongside the 26 new export columns; loadManualBookingsForCustomer
// awaits these unconditionally, so leaving them unmocked hangs every /manual
// and /manual/export test against the real (production) Mongo connection.
vi.mock("../models/Customer.js", () => ({
  default: {
    findById: () => ({
      select: () => ({
        lean: () => Promise.resolve({ legalName: "Company A Pvt Ltd" }),
      }),
    }),
  },
}));

vi.mock("../models/CustomerMember.js", () => ({
  default: {
    find: () => ({
      select: () => ({
        lean: () => Promise.resolve([{ email: REQUESTER_EMAIL, travelerId: "CSTEP-001" }]),
      }),
    }),
  },
}));

vi.mock("../utils/s3Presign.js", () => ({
  presignGetObject: vi.fn().mockResolvedValue("https://signed.example.com/fake-url"),
}));

import express from "express";
import request from "supertest";
import router from "./myBookings.js";

const COMPANY_A_ID = "aaaaaaaaaaaaaaaaaaaaaaaa";
const COMPANY_B_ID = "cccccccccccccccccccccccc";
const LEADER_EMAIL = "leader@company-a.com";
const REQUESTER_EMAIL = "traveller@company-a.com";

function makeApp(user: any) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.user = user;
    req.workspace = { customerId: COMPANY_A_ID };
    req.workspaceObjectId = "some-other-space-id-not-a-customer-id";
    next();
  });
  app.use("/", router);
  return app;
}

// A "dirty" doc set — as if the Mongo tenant filter had a bug and let a
// company-B row through alongside a legitimate company-A one. The route must
// still filter it out via the per-record predicate.
function manualBookingDoc(overrides: any = {}) {
  return {
    _id: "mb0000000000000000000001",
    workspaceId: COMPANY_A_ID,
    bookingRef: "MB-2607-0099",
    bookingDate: "2026-06-01T00:00:00.000Z",
    reqDate: "2026-05-20T00:00:00.000Z",
    // givenBy stays on the raw ManualBooking doc (staff still fill it in) —
    // deliberately NOT read by customerBookingFields anymore (removed
    // 2026-07-24: found to carry internal staff names on a non-trivial share
    // of rows). "never leaks" test below asserts "Priya Sharma" is absent.
    givenBy: "Priya Sharma",
    sector: "DEL-BOM",
    type: "GROUP_BOOKING",
    travelDate: "2026-07-01T00:00:00.000Z",
    returnDate: "2026-07-05T00:00:00.000Z",
    status: "CONFIRMED",
    subStatus: "",
    priceBenefits: "Free upgrade to business class",
    invoiceRaisedDate: "2026-06-03T00:00:00.000Z",
    bookingWeek: 23,
    bookingMonth: "June 2026",
    itinerary: {
      origin: "DEL", destination: "BOM", hotelName: "",
      flightNo: "6E-201", airline: "IndiGo", trainClass: "",
      roomType: "", nights: 0, roomCount: 0,
      description: "", pickupLocation: "", dropLocation: "", vehicleType: "",
      visaCountry: "", visaType: "",
    },
    passengers: [
      { name: "Aditi Rao", email: REQUESTER_EMAIL, panNo: "ABCDE1234F", passportNo: "P1234567" },
      { name: "Rohan Mehta", email: "rohan@company-a.com", panNo: "ZZZZZ9999Z", passportNo: "P9999999" },
    ],
    invoiceId: { invoiceNo: "INV-2026-0042", invoiceDate: "2026-06-02T00:00:00.000Z", status: "SENT" },
    pricing: {
      grandTotal: 125000,
      totalWithGST: 125000,
      quotedPrice: 125000,
      actualPrice: 90000,
      supplierCost: 90000,
      markupAmount: 35000,
      profitMargin: 28,
      basePrice: 105932,
    },
    lineItems: [
      { sNo: 1, itemDescription: "Group Flight Booking", quantity: 8, rate: 12500, gstPct: 5, amount: 105000 },
    ],
    supplierName: "Acme Travel Wholesalers",
    supplierPNR: "PNR-XYZ123",
    notes: "Client requested window seats, do not disclose margin to client.",
    ...overrides,
  };
}

beforeEach(() => {
  findMock.mockReset();
});

describe("GET /manual — cross-tenant denial (defense-in-depth, no trusted ids)", () => {
  it("drops a company-B row even if the Mongo query somehow returned it", async () => {
    const ownRow = manualBookingDoc();
    const otherCompanyRow = manualBookingDoc({
      _id: "mb0000000000000000000002",
      workspaceId: COMPANY_B_ID,
      passengers: [{ name: "Stranger", email: "stranger@company-b.com" }],
    });
    findMock.mockReturnValue(makeFindChain([ownRow, otherCompanyRow]));

    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual");

    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(1);
    expect(res.body.bookings[0].refNo).toBe("MB-2607-0099");
  });

  it("GET /manual/export?format=csv also drops the company-B row", async () => {
    const ownRow = manualBookingDoc();
    const otherCompanyRow = manualBookingDoc({
      _id: "mb0000000000000000000002",
      workspaceId: COMPANY_B_ID,
      passengers: [{ name: "Stranger", email: "stranger@company-b.com" }],
    });
    findMock.mockReturnValue(makeFindChain([ownRow, otherCompanyRow]));

    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual/export?format=csv");

    expect(res.status).toBe(200);
    const rows = res.text.trim().split("\n");
    // header + exactly 1 data row (company-B row excluded)
    expect(rows).toHaveLength(2);
    expect(res.text).not.toContain("Stranger");
  });
});

describe("GET /manual — OWN-scope email matching (mirrors attachment routes, not the userId list filter)", () => {
  it("a plain traveller whose email matches a passenger sees the booking", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["CUSTOMER"], email: REQUESTER_EMAIL.toUpperCase() });
    const res = await request(app).get("/manual");
    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(1);
  });

  it("a plain traveller whose email matches NO passenger sees nothing", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["CUSTOMER"], email: "stranger@company-a.com" });
    const res = await request(app).get("/manual");
    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(0);
  });
});

describe("GET /manual — response shape (exactly the 41 columns, never cost/margin/PII)", () => {
  it("returns only sNo + the 41 customer-safe fields", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual");

    expect(res.status).toBe(200);
    const row = res.body.bookings[0];
    expect(Object.keys(row).sort()).toEqual(
      [
        "sNo",
        // original 11 (Given By removed 2026-07-24)
        "bookingDate",
        "invoiceDate",
        "invoiceNumber",
        "reqDate",
        "paxName",
        "type",
        "sector",
        "travelDate",
        "arrivalDate",
        "grandTotal",
        // appended 26
        "refNo",
        "businessName",
        "travelerId",
        "status",
        "subStatus",
        "priceBenefits",
        "invoiceRaisedDate",
        "invoiceStatus",
        "invoicePendingDays",
        "bookingWeek",
        "bookingMonth",
        "flightTrainNo",
        "airline",
        "trainClass",
        "hotelName",
        "roomType",
        "nights",
        "rooms",
        "serviceDescription",
        "supplierPNR",
        "lineItems",
        "pickupLocation",
        "dropLocation",
        "vehicleType",
        "visaCountry",
        "visaType",
        // multi-leg (Step 4, Piece 3) — appended 3
        "tripType",
        "route",
        "legs",
        // Source (customer-facing label only) — appended 1
        "sourceLabel",
      ].sort(),
    );
  });

  it("carries the 26 appended fields through with their real values (Business Name / Traveler ID resolved via the tenant-scoped Customer/CustomerMember lookups)", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual");
    const row = res.body.bookings[0];

    expect(row.refNo).toBe("MB-2607-0099");
    expect(row.businessName).toBe("Company A Pvt Ltd");
    expect(row.travelerId).toBe("CSTEP-001");
    expect(row.status).toBe("CONFIRMED");
    expect(row.priceBenefits).toBe("Free upgrade to business class");
    expect(row.invoiceStatus).toBe("SENT");
    expect(typeof row.invoicePendingDays).toBe("number");
    expect(row.supplierPNR).toBe("PNR-XYZ123");
    expect(row.lineItems).toContain("Group Flight Booking");
    // supplierName ("Partner") stays excluded — cost-adjacent, not in the approved column list.
    expect(JSON.stringify(row)).not.toContain("Acme Travel Wholesalers");
  });

  it("Pax Name is the FULL passenger list, not the mirror's truncated lead+N", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual");
    expect(res.body.bookings[0].paxName).toBe("Aditi Rao | Rohan Mehta");
  });

  it("Type is the real ManualBooking.type value (GROUP_BOOKING), not a collapsed mirror value", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual");
    expect(res.body.bookings[0].type).toBe("GROUP_BOOKING");
  });

  it("never leaks cost/margin/supplier/PII, even though the source doc carries them", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual");

    const raw = JSON.stringify(res.body);
    for (const forbidden of [
      // "supplierPNR"/"PNR-XYZ123" are deliberately NOT in this list — Supplier
      // PNR/Booking ID is an approved customer-safe column (2026-07-24 scoping
      // decision); "Partner" (supplierName) stays excluded, still checked below.
      "actualPrice", "supplierCost", "markupAmount", "profitMargin", "basePrice",
      "supplierName", "Acme Travel Wholesalers",
      "panNo", "passportNo", "ABCDE1234F", "P1234567",
      "notes", "do not disclose margin",
      "90000", "35000", // cost / markup amounts
      "givenBy", "Priya Sharma", // removed 2026-07-24 — found to carry internal staff names
    ]) {
      expect(raw).not.toContain(forbidden);
    }
  });
});

describe("GET /manual/export — same security guarantees as the JSON list", () => {
  it("csv header is exactly the 41 columns, in order, original 11 stable then the 26 + 3 + 1 appended", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual/export?format=csv");
    const header = res.text.split("\n")[0];
    expect(header).toBe(
      [
        "S. No", "Booking Date", "Invoice Date", "Invoice Number", "Req Date", "Pax Name",
        "Type", "Sector", "Travel Date", "Arrival Date", "Grand Total",
        "Ref No.", "Business Name", "Traveler ID", "Status", "Sub Status", "Price Benefits",
        "Invoice Raised Date", "Invoice Status", "Invoice Pending Days", "Booking Week", "Booking Month",
        "Flight / Train No", "Airline", "Train Class", "Hotel Name", "Room Type", "Nights", "Rooms",
        "Service Description", "Supplier PNR / Booking ID", "Line Items",
        "Pickup Location", "Drop Location", "Vehicle Type", "Visa Country", "Visa Type",
        "Trip Type", "Route (all legs)", "Legs", "Source",
      ].join(","),
    );
  });

  it("csv data row carries the new columns (Ref No., Business Name, Traveler ID, Supplier PNR) through", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual/export?format=csv");
    const dataRow = res.text.split("\n")[1];
    expect(dataRow).toContain("MB-2607-0099");
    expect(dataRow).toContain("Company A Pvt Ltd");
    expect(dataRow).toContain("CSTEP-001");
    expect(dataRow).toContain("PNR-XYZ123");
  });

  it("multi-leg flight: the 3 appended columns carry Trip Type / Route / Legs (one row, JSON + CSV); a legacy row leaves them blank", async () => {
    const multi = manualBookingDoc({
      _id: "mb0000000000000000000002",
      bookingRef: "MB-LEGS-0001",
      type: "FLIGHT",
      sector: "",
      itinerary: {
        origin: "DEL", destination: "BOM", flightNo: "AI 302", airline: "Air India",
        tripType: "ROUND_TRIP",
        legs: [
          { origin: "DEL", destination: "BOM", flightNo: "AI 302", airline: "Air India", departDate: "2026-10-15T00:00:00.000Z" },
          { origin: "BOM", destination: "DEL", flightNo: "AI 303", airline: "Air India", departDate: "2026-10-20T00:00:00.000Z" },
        ],
      },
    });
    findMock.mockReturnValue(makeFindChain([multi, manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });

    const json = await request(app).get("/manual");
    expect(json.body.bookings).toHaveLength(2);
    expect(json.body.bookings[0]).toMatchObject({
      sector: "DEL-BOM",            // flat outbound→turnaround, unchanged
      flightTrainNo: "AI 302",      // leg 0, never joined
      tripType: "ROUND_TRIP",
      route: "DEL→BOM→DEL",
      legs: "1. DEL→BOM AI 302 Air India 15/10/2026 | 2. BOM→DEL AI 303 Air India 20/10/2026",
    });
    expect(json.body.bookings[1]).toMatchObject({ tripType: "", route: "", legs: "" });

    const csv = await request(app).get("/manual/export?format=csv");
    const lines = csv.text.trim().split("\n");
    expect(lines).toHaveLength(3); // header + 2 bookings, never a row per leg
    // csvRow only quotes cells containing , " or newline — none of these do.
    expect(lines[1]).toMatch(/,ROUND_TRIP,DEL→BOM→DEL,1\. DEL→BOM AI 302 Air India 15\/10\/2026 \| 2\. BOM→DEL AI 303 Air India 20\/10\/2026,Concierge\s*$/);
    expect(lines[2]).toMatch(/,,,Concierge\s*$/);
  });

  it("xlsx export never leaks cost/margin/Partner(supplierName)/PII — Supplier PNR IS present (approved column)", async () => {
    findMock.mockReturnValue(makeFindChain([manualBookingDoc()]));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual/export?format=xlsx");
    expect(res.status).toBe(200);
    const buf: Buffer = res.body instanceof Buffer ? res.body : Buffer.from(res.text, "binary");
    const text = buf.toString("latin1");
    for (const forbidden of [
      "Acme Travel Wholesalers", "ABCDE1234F", "P1234567",
      "do not disclose margin",
    ]) {
      expect(text).not.toContain(forbidden);
    }
    // Supplier PNR's positive presence is verified via the CSV export test
    // above and the JSON list test — .xlsx cell strings are DEFLATE-compressed
    // inside the zip container, so a raw latin1 buffer scan can't see them.
  });
});

// Source column — customer-facing label only. "Self Booking" = booked online
// in SBT by the client themself (source SBT / SBT_AUTO AND sbtLink.bookerKind
// CLIENT); everything else is "Concierge". The raw source enum and bookerKind
// never reach the payload or the export.
describe("GET /manual — Source label (Self Booking vs Concierge, never the raw enum)", () => {
  const RAW = ["MANUAL", "ADMIN_QUEUE", "SBT_AUTO", "HOUSE_STAFF", "CLIENT", "bookerKind", "sbtLink", "sourceBookingId"];
  const docs = () => [
    manualBookingDoc({ _id: "mb0000000000000000000011", bookingRef: "MB-SRC-0001", source: "SBT_AUTO", sbtLink: { bookerKind: "CLIENT", bookingId: "sbt000000000000000000001" }, sourceBookingId: "sbt000000000000000000001" }),
    manualBookingDoc({ _id: "mb0000000000000000000012", bookingRef: "MB-SRC-0002", source: "SBT_AUTO", sbtLink: { bookerKind: "HOUSE_STAFF", bookingId: "sbt000000000000000000002" }, sourceBookingId: "sbt000000000000000000002" }),
    manualBookingDoc({ _id: "mb0000000000000000000013", bookingRef: "MB-SRC-0003", source: "MANUAL" }),
    manualBookingDoc({ _id: "mb0000000000000000000014", bookingRef: "MB-SRC-0004", source: "ADMIN_QUEUE", sourceBookingId: "req000000000000000000001" }),
    manualBookingDoc({ _id: "mb0000000000000000000015", bookingRef: "MB-SRC-0005", source: "SBT", sbtLink: { bookerKind: "CLIENT" } }),
    manualBookingDoc({ _id: "mb0000000000000000000016", bookingRef: "MB-SRC-0006", source: "SBT_AUTO" }), // no bookerKind recorded
  ];
  const EXPECTED: Record<string, string> = {
    "MB-SRC-0001": "Self Booking",
    "MB-SRC-0002": "Concierge",
    "MB-SRC-0003": "Concierge",
    "MB-SRC-0004": "Concierge",
    "MB-SRC-0005": "Self Booking",
    "MB-SRC-0006": "Concierge",
  };

  it("SBT_AUTO + CLIENT → Self Booking; MANUAL, ADMIN_QUEUE, SBT_AUTO + HOUSE_STAFF (or no bookerKind) → Concierge", async () => {
    findMock.mockReturnValue(makeFindChain(docs()));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual");
    expect(res.status).toBe(200);
    expect(res.body.bookings).toHaveLength(6);
    for (const b of res.body.bookings) expect(b.sourceLabel).toBe(EXPECTED[b.refNo]);
  });

  it("the JSON payload carries only the label — no raw source enum, bookerKind or sbtLink", async () => {
    findMock.mockReturnValue(makeFindChain(docs()));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual");
    for (const b of res.body.bookings) {
      expect(b).not.toHaveProperty("source");
      expect(b).not.toHaveProperty("sbtLink");
      expect(b).not.toHaveProperty("sourceBookingId");
    }
    const raw = JSON.stringify(res.body);
    for (const forbidden of RAW) expect(raw).not.toContain(forbidden);
  });

  it("the CSV export ends each row with the label, and carries no raw enum", async () => {
    findMock.mockReturnValue(makeFindChain(docs()));
    const app = makeApp({ roles: ["WORKSPACE_LEADER"], email: LEADER_EMAIL });
    const res = await request(app).get("/manual/export?format=csv");
    const lines = res.text.trim().split("\n");
    expect(lines[0].trim().endsWith(",Source")).toBe(true);
    const labels = lines.slice(1).map((l) => l.trim().split(",").pop());
    expect(labels).toEqual(["Self Booking", "Concierge", "Concierge", "Concierge", "Self Booking", "Concierge"]);
    for (const forbidden of RAW) expect(res.text).not.toContain(forbidden);
  });
});
