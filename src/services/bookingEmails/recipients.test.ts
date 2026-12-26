// apps/backend/src/services/bookingEmails/recipients.test.ts
//
// Booking emails P1a — who gets the email (docs/audits/booking-emails-plan.md
// §7.2, §10): travellers + booker in TO, settings CC and the traveller's
// manager in CC (only when ccTravellerManager), the global BCC; dedupe
// case-insensitive (TO > CC > BCC), invalid dropped, capped at 20 with TO
// first; a @plumtrips.com address never lands in TO from settings; a HOUSE
// "Booked for" booking reads the booked-for company's settings; hotel guest
// emails fall back to the payment row for old bookings.
//
// Real: recipients, hotelGuests, settings, models. Nothing external is called.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "jwt-secret-for-tests",
  JWT_REFRESH_SECRET: "refresh-secret-for-tests",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
})) process.env[k] ||= v;

import CustomerWorkspace from "../../models/CustomerWorkspace.js";
import TravellerProfile from "../../models/TravellerProfile.js";
import User from "../../models/User.js";
import SBTPayment from "../../models/SBTPayment.js";
import { resolveRecipients, normaliseRecipients, MAX_RECIPIENTS } from "./recipients.js";
import { setBookingEmailSettingsReader, setGlobalBookingEmailBccReader, DEFAULT_BOOKING_EMAIL_SETTINGS, type BookingEmailSettings } from "./settings.js";
import { guestsForSave, guestEmailsOfBookRequest, hotelGuestEmailsOf } from "./hotelGuests.js";

let mongod: MongoMemoryServer;
const id = () => new mongoose.Types.ObjectId();

const settingsByCustomer = new Map<string, Partial<BookingEmailSettings>>();
let globalBcc: string[] = [];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  setBookingEmailSettingsReader(async (customerId) => settingsByCustomer.get(customerId) ?? null);
  setGlobalBookingEmailBccReader(async () => globalBcc);
}, 120_000);

afterAll(async () => {
  setBookingEmailSettingsReader(null);
  setGlobalBookingEmailBccReader(null);
  await mongoose.disconnect();
  await mongod?.stop();
});

const wsId = id();
const custId = "cust-acme";
const bookerId = id();
const managerId = id();
const inactiveManagerId = id();

beforeEach(async () => {
  settingsByCustomer.clear();
  globalBcc = [];
  for (const M of [CustomerWorkspace, TravellerProfile, User, SBTPayment] as any[]) await M.collection.deleteMany({});
  await CustomerWorkspace.collection.insertOne({ _id: wsId, customerId: custId, name: "Acme" });
  await User.collection.insertMany([
    { _id: bookerId, email: "Booker@Acme.com", status: "ACTIVE" },
    { _id: managerId, email: "manager@acme.com", status: "ACTIVE" },
    { _id: inactiveManagerId, email: "gone@acme.com", status: "INACTIVE" },
  ]);
  await TravellerProfile.collection.insertMany([
    { workspaceId: wsId, email: "alice@acme.com", reportingManagerId: managerId },
    { workspaceId: wsId, email: "bob@acme.com", reportingManagerId: inactiveManagerId },
  ]);
});

const flight = (extra: Record<string, unknown> = {}) => ({
  _id: id(),
  workspaceId: wsId,
  userId: bookerId,
  passengers: [
    { firstName: "Bob", email: "bob@acme.com", isLead: false },
    { firstName: "Alice", email: "ALICE@acme.com", isLead: true },
  ],
  contactEmail: "alice@acme.com",
  ...extra,
});

describe("normaliseRecipients (pure)", () => {
  it("cleans, dedupes case-insensitively TO > CC > BCC, drops invalid", () => {
    const r = normaliseRecipients({ to: [" A@x.com ", "not-an-email", "a@X.com"], cc: ["a@x.com", "b@x.com"], bcc: ["B@x.com", "c@x.com"] });
    expect(r.to).toEqual(["a@x.com"]);
    expect(r.cc).toEqual(["b@x.com"]);
    expect(r.bcc).toEqual(["c@x.com"]);
    expect(r.dropped).toEqual([
      { email: "not-an-email", reason: "INVALID" },
      { email: "a@x.com", reason: "DUPLICATE" },
      { email: "a@x.com", reason: "DUPLICATE" },
      { email: "b@x.com", reason: "DUPLICATE" },
    ]);
  });

  it(`caps at ${MAX_RECIPIENTS} with TO first`, () => {
    const to = Array.from({ length: 15 }, (_, i) => `t${i}@x.com`);
    const cc = Array.from({ length: 10 }, (_, i) => `c${i}@x.com`);
    const r = normaliseRecipients({ to, cc, bcc: ["z@x.com"] });
    expect(r.to).toHaveLength(15);
    expect(r.cc).toHaveLength(5);
    expect(r.bcc).toHaveLength(0);
    expect(r.dropped.filter((d) => d.reason === "CAP").map((d) => d.email)).toEqual(["c5@x.com", "c6@x.com", "c7@x.com", "c8@x.com", "c9@x.com", "z@x.com"]);
  });
});

describe("resolveRecipients", () => {
  it("defaults: travellers (lead first) + booker in TO; no CC; no manager", async () => {
    const r = await resolveRecipients("SBT_FLIGHT", flight());
    expect(r.to).toEqual(["alice@acme.com", "bob@acme.com", "booker@acme.com"]);
    expect(r.cc).toEqual([]);
    expect(r.bcc).toEqual([]);
    expect(r.customerId).toBe(custId);
    expect(r.workspaceId).toBe(String(wsId));
    expect(r.settings.enabled).toBe(false); // default off for every company
  });

  it("settings CC + ccTravellerManager: only active managers; global BCC", async () => {
    settingsByCustomer.set(custId, { ccEmails: ["travel@acme.com", "ALICE@acme.com"], ccTravellerManager: true });
    globalBcc = ["archive@plumtrips.com"];
    const r = await resolveRecipients("SBT_FLIGHT", flight());
    expect(r.cc).toEqual(["travel@acme.com", "manager@acme.com"]);
    expect(r.cc).not.toContain("gone@acme.com");
    expect(r.bcc).toEqual(["archive@plumtrips.com"]);
    expect(r.dropped).toContainEqual({ email: "alice@acme.com", reason: "DUPLICATE" });
  });

  it("sendToTraveller / sendToBooker off", async () => {
    settingsByCustomer.set(custId, { sendToTraveller: false });
    expect((await resolveRecipients("SBT_FLIGHT", flight())).to).toEqual(["booker@acme.com"]);
    settingsByCustomer.set(custId, { sendToBooker: false });
    expect((await resolveRecipients("SBT_FLIGHT", flight())).to).toEqual(["alice@acme.com", "bob@acme.com"]);
  });

  it("never a @plumtrips.com address in TO: staff traveller / settings go to CC", async () => {
    settingsByCustomer.set(custId, { ccEmails: ["ops@plumtrips.com"] });
    const b = flight({ passengers: [{ firstName: "Staff", email: "agent@plumtrips.com", isLead: true }], contactEmail: "" });
    const r = await resolveRecipients("SBT_FLIGHT", b);
    expect(r.to.some((e) => e.endsWith("@plumtrips.com"))).toBe(false);
    expect(r.cc).toEqual(expect.arrayContaining(["agent@plumtrips.com", "ops@plumtrips.com"]));
  });

  it("HOUSE 'Booked for': the booked-for company's settings; staff booker in CC", async () => {
    const staff = id();
    await User.collection.insertOne({ _id: staff, email: "desk.agent@plumtrips.com", status: "ACTIVE" });
    settingsByCustomer.set(custId, { ccEmails: ["wrong@acme.com"] });
    settingsByCustomer.set("cust-globex", { ccEmails: ["travel@globex.com"], enabled: true });
    const r = await resolveRecipients("SBT_FLIGHT", flight({ userId: staff, bookedForCustomerId: "cust-globex" }));
    expect(r.customerId).toBe("cust-globex");
    expect(r.settings.enabled).toBe(true);
    expect(r.cc).toEqual(["desk.agent@plumtrips.com", "travel@globex.com"]);
    expect(r.to).toEqual(["alice@acme.com", "bob@acme.com"]);
  });

  it("multi-city: every leg's travellers, each once", async () => {
    const legs = [flight(), flight({ passengers: [{ firstName: "Carol", email: "carol@acme.com", isLead: true }], contactEmail: "" })];
    const r = await resolveRecipients("SBT_FLIGHT", legs[0], legs);
    expect(r.to).toEqual(["alice@acme.com", "bob@acme.com", "carol@acme.com", "booker@acme.com"]);
  });

  it("Manual Booking: workspaceId is the Customer id; passengers only, no booker", async () => {
    const mb = { _id: id(), workspaceId: custId, passengers: [{ name: "Dee", email: "dee@acme.com" }, { name: "x", email: "bad" }] };
    const r = await resolveRecipients("MANUAL", mb);
    expect(r.customerId).toBe(custId);
    expect(r.workspaceId).toBe(String(wsId));
    expect(r.to).toEqual(["dee@acme.com"]);
  });
});

describe("hotel guest emails", () => {
  it("guestsForSave keeps a cleaned Email and only the schema fields", () => {
    const g = guestsForSave([{ Title: "Ms", FirstName: "Alice", LastName: "A", PaxType: 1, LeadPassenger: true, Email: " Alice@Acme.com ", Phoneno: "999", PAN: "X" }, { FirstName: "B", Email: "nope" }]);
    expect(g[0]).toEqual({ Title: "Ms", FirstName: "Alice", LastName: "A", PaxType: 1, LeadPassenger: true, Email: "alice@acme.com" });
    expect(g[1]).not.toHaveProperty("Email");
    expect(g[0]).not.toHaveProperty("PAN");
  });

  it("guestEmailsOfBookRequest: lead guests first", () => {
    const req = { HotelRoomsDetails: [{ HotelPassenger: [{ Email: "b@x.com", LeadPassenger: false }, { Email: "a@x.com", LeadPassenger: true }] }] };
    expect(guestEmailsOfBookRequest(req)).toEqual(["a@x.com", "b@x.com"]);
  });

  it("the booking's own guests; old bookings fall back to the payment's fulfilment request", async () => {
    const withGuests = { _id: id(), guests: [{ FirstName: "A", LeadPassenger: true, Email: "a@x.com" }] };
    expect(await hotelGuestEmailsOf(withGuests)).toEqual(["a@x.com"]);
    const old = { _id: id(), guests: [{ FirstName: "A", LeadPassenger: true }] };
    await SBTPayment.collection.insertOne({
      bookingDocIds: [String(old._id)], // stored as strings (models/SBTPayment.ts)
      fulfilment: { request: { HotelRoomsDetails: [{ HotelPassenger: [{ Email: "Lead@X.com", LeadPassenger: true }] }] } },
    });
    expect(await hotelGuestEmailsOf(old)).toEqual(["lead@x.com"]);
    const r = await resolveRecipients("SBT_HOTEL", { ...old, workspaceId: wsId, userId: bookerId });
    expect(r.to).toEqual(["lead@x.com", "booker@acme.com"]);
  });
});

it("defaults are what the owner decided", () => {
  expect(DEFAULT_BOOKING_EMAIL_SETTINGS).toEqual({
    enabled: false,
    sendToTraveller: true,
    sendToBooker: true,
    ccEmails: [],
    ccTravellerManager: false,
    products: { flight: true, hotel: true },
  });
});
