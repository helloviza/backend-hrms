// GET /api/my-bookings — the Traveller name on SBT rows (Travel Documents /
// Bookings cards). PNR X8KKNY: Shardul Gavaskar booked for Sakshi Singh and
// the card showed "Shardul Gavaskar" — the SBT mirror leaves travellerName
// unset and toSafeRow fell back to the populated userId, i.e. the BOOKER.
//
// Fix (display only): the Traveller is travellerName, else the lead passenger
// read from the SBT booking ("lead +N"), else "" (UI "—"). Never the booker.
// The SBT mirror itself is unchanged — travellerName stays unset there, so
// Travel Spend's traveller counting (keyed on userId for SBT rows) is not
// touched.
//
// Real models on mongodb-memory-server. Mirror rows are built by the live
// builders (buildSBTBookingMirror / buildSBTHotelBookingMirror) so they have
// the production shape.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";
import { formatTravellerName, sbtFlightTravellerName, sbtHotelTravellerName } from "../services/travellerDisplayName.js";

await import("../models/User.js"); // populate("userId") target
const { default: TravelBooking } = await import("../models/TravelBooking.js");
const { buildSBTBookingMirror } = await import("../models/SBTBooking.js");
const { buildSBTHotelBookingMirror } = await import("../models/SBTHotelBooking.js");
const { default: router, toSafeRow } = await import("./myBookings.js");

let mongod: MongoMemoryServer;
const oid = () => new mongoose.Types.ObjectId();
const custA = oid();
const wsA = oid();
const booker = oid();

const sbtFlightSolo = oid();
const sbtFlightMulti = oid();
const sbtHotelMulti = oid();
const sbtFlightNoPax = oid();
const conciergeRef = oid();

function appFor(user: any) {
  const app = express();
  app.use((req: any, _res, next) => {
    req.user = user;
    req.workspace = { customerId: String(custA) };
    next();
  });
  app.use("/", router);
  return app;
}
const leader = { _id: String(oid()), email: "lead@fdw.test", roles: ["CUSTOMER", "WORKSPACE_LEADER"], customerId: String(custA) };

async function insertMirror(row: Record<string, any>) {
  // Collection insert, like the live upsert: the row exactly as built, no schema defaults added.
  await TravelBooking.collection.insertOne({ ...row, workspaceId: wsA, tenantId: String(custA), isActive: true });
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const db = mongoose.connection.db!;
  await db.collection("users").insertOne({ _id: booker, name: "Shardul Gavaskar", email: "shardul@booker.test" });

  const flight = (id: any, passengers: any[], pnr: string) => ({
    _id: id, userId: booker, customerId: String(custA), pnr, status: "CONFIRMED", totalFare: 5000,
    origin: { city: "Delhi", code: "DEL" }, destination: { city: "Mumbai", code: "BOM" },
    departureTime: "2026-12-30T06:00:00", arrivalTime: "2026-12-30T08:10:00",
    airlineCode: "6E", airlineName: "IndiGo", flightNumber: "101", cabin: 2,
    bookedAt: new Date("2026-12-23T07:42:25Z"), passengers,
  });
  const flights = [
    flight(sbtFlightSolo, [{ title: "Ms", firstName: "Sakshi", lastName: "Singh", paxType: "adult", isLead: true, email: "sakshi@pax.test", passportNo: "P1234567" }], "X8KKNY"),
    // Lead is flagged on the SECOND passenger — the name must follow the flag, not the index.
    flight(sbtFlightMulti, [
      { firstName: "Ravi", lastName: "Kumar", isLead: false },
      { firstName: "Asha", lastName: "Rao", isLead: true },
      { firstName: "Meera", lastName: "Iyer", isLead: false },
    ], "MULTI1"),
    flight(sbtFlightNoPax, [], "NOPAX1"),
  ];
  await db.collection("sbtbookings").insertMany(flights);
  const hotel = {
    _id: sbtHotelMulti, userId: booker, customerId: String(custA), status: "CONFIRMED", totalFare: 9000,
    cityName: "Goa", countryCode: "IN", hotelName: "Sea View", checkIn: "2027-01-05", checkOut: "2027-01-07",
    bookedAt: new Date("2026-12-22T10:00:00Z"),
    guests: [
      { Title: "Mr", FirstName: "Karan", LastName: "Mehta", PaxType: 1, LeadPassenger: true },
      { Title: "Mrs", FirstName: "Nina", LastName: "Mehta", PaxType: 1, LeadPassenger: false },
    ],
  };
  await db.collection("sbthotelbookings").insertOne(hotel);

  for (const f of flights) await insertMirror(await buildSBTBookingMirror(f));
  await insertMirror(await buildSBTHotelBookingMirror(hotel));
  // A concierge row: travellerName set by the ManualBooking mirror, userId = staff booker.
  await TravelBooking.collection.insertOne({
    workspaceId: wsA, tenantId: String(custA), isActive: true, service: "FLIGHT", amount: 4000, userId: booker,
    status: "CONFIRMED", source: "CONCIERGE", reference: conciergeRef, referenceModel: "ManualBooking",
    travellerName: "Mr Saurabh K Jha", travellerEmail: "", bookedAt: new Date("2026-12-06T23:05:05Z"),
    metadata: { bookingRef: "MB-2612-0139" },
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

describe("services/travellerDisplayName — the concierge 'lead +N' rule for SBT", () => {
  it("formatTravellerName: lead alone, lead +N, empty", () => {
    expect(formatTravellerName(["Sakshi Singh"])).toBe("Sakshi Singh");
    expect(formatTravellerName(["Asha Rao", "Ravi Kumar", "Meera Iyer"])).toBe("Asha Rao +2");
    expect(formatTravellerName([])).toBe("");
  });
  it("flight: firstName lastName of the isLead passenger, +N for the rest", () => {
    expect(sbtFlightTravellerName([{ firstName: "Sakshi", lastName: "Singh", isLead: true }])).toBe("Sakshi Singh");
    expect(sbtFlightTravellerName([{ firstName: "Ravi", lastName: "Kumar" }, { firstName: "Asha", lastName: "Rao", isLead: true }])).toBe("Asha Rao +1");
    // No flag → the first passenger leads.
    expect(sbtFlightTravellerName([{ firstName: "Ravi", lastName: "Kumar" }, { firstName: "Asha", lastName: "Rao" }])).toBe("Ravi Kumar +1");
    expect(sbtFlightTravellerName([])).toBe("");
    expect(sbtFlightTravellerName(undefined)).toBe("");
  });
  it("hotel: FirstName LastName of the LeadPassenger guest, +N for the rest", () => {
    expect(sbtHotelTravellerName([{ FirstName: "Nina", LastName: "Mehta" }, { FirstName: "Karan", LastName: "Mehta", LeadPassenger: true }])).toBe("Karan Mehta +1");
    expect(sbtHotelTravellerName([{ FirstName: "Karan", LastName: "Mehta" }])).toBe("Karan Mehta");
    expect(sbtHotelTravellerName(null)).toBe("");
  });
});

describe("toSafeRow — the Traveller is never the booker", () => {
  const popBooker = { _id: booker, name: "Shardul Gavaskar", email: "shardul@booker.test" };
  it("empty travellerName + populated booker → '' (UI '—'), not the booker's name", () => {
    const row = toSafeRow({ _id: oid(), service: "FLIGHT", travellerName: "", userId: popBooker });
    expect(row._user.name).toBe("");
    expect(row._user.name).not.toBe("Shardul Gavaskar");
  });
  it("missing travellerName + booker with first/last name only → still ''", () => {
    const row = toSafeRow({ _id: oid(), service: "HOTEL", userId: { _id: booker, firstName: "Shardul", lastName: "Gavaskar" } });
    expect(row._user.name).toBe("");
  });
  it("empty travellerName + a lead name → the lead", () => {
    expect(toSafeRow({ _id: oid(), service: "FLIGHT", travellerName: "", userId: popBooker }, "Sakshi Singh")._user.name).toBe("Sakshi Singh");
  });
  it("travellerName wins over a lead name (concierge rows unchanged)", () => {
    expect(toSafeRow({ _id: oid(), service: "FLIGHT", travellerName: "Nowshiba Malik +2", userId: popBooker }, "x")._user.name).toBe("Nowshiba Malik +2");
  });
  it("email is unchanged: travellerEmail, else the populated user's", () => {
    expect(toSafeRow({ _id: oid(), travellerEmail: "pax@a.test", userId: popBooker })._user.email).toBe("pax@a.test");
    expect(toSafeRow({ _id: oid(), userId: popBooker })._user.email).toBe("shardul@booker.test");
  });
});

describe("SBT mirror rows are not changed (counting stays on userId)", () => {
  it("buildSBTBookingMirror / buildSBTHotelBookingMirror still write no travellerName", async () => {
    const rows = await TravelBooking.collection.find({ referenceModel: { $in: ["SBTBooking", "SBTHotelBooking"] } }).toArray();
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r.travellerName).toBeUndefined();
      expect(String(r.userId)).toBe(String(booker));
    }
  });
});

describe("GET / — Traveller name per row", () => {
  it("SBT flight / hotel rows show the lead passenger (+N); concierge keeps travellerName; nobody shows the booker", async () => {
    const res = await request(appFor(leader)).get("/");
    expect(res.status).toBe(200);
    const byAmount = (n: number) => res.body.bookings.filter((b: any) => b.amount === n);
    const names = Object.fromEntries(res.body.bookings.map((b: any) => [b._id, b._user.name]));
    expect(res.body.bookings).toHaveLength(5);

    const rowFor = async (ref: any) => {
      const m = await TravelBooking.collection.findOne({ reference: ref });
      return res.body.bookings.find((b: any) => b._id === String(m!._id));
    };
    expect((await rowFor(sbtFlightSolo))._user.name).toBe("Sakshi Singh"); // X8KKNY
    expect((await rowFor(sbtFlightMulti))._user.name).toBe("Asha Rao +2");
    expect((await rowFor(sbtHotelMulti))._user.name).toBe("Karan Mehta +1");
    expect((await rowFor(sbtFlightNoPax))._user.name).toBe(""); // UI "—"
    expect((await rowFor(conciergeRef))._user.name).toBe("Mr Saurabh K Jha");

    expect(Object.values(names)).not.toContain("Shardul Gavaskar");
    // Email is not part of this fix: SBT rows still carry the populated user's.
    expect((await rowFor(sbtFlightSolo))._user.email).toBe("shardul@booker.test");
    expect(byAmount(9000)[0].type).toBe("hotel");
  });
});
