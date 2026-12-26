// apps/backend/src/routes/bookingEmailSettings.test.ts
//
// Booking ticket / voucher email settings, P1b (docs/audits/booking-emails-plan.md
// §7.1-A, §7.6):
//   - model: defaults, CC cleaned (lower-case, de-duplicated), ≤ 10, valid;
//   - staff GET / PUT /api/customers/:id/booking-email-settings: the PATCH
//     /customers/:id guard (ADMIN/SUPERADMIN/HR + HOUSE) — a Workspace Leader,
//     a HOUSE employee and a customer company's own ADMIN are refused 403;
//   - PUT validates, writes a history row on a change (none when nothing changed);
//   - WL GET /api/workspace/booking-email-settings: own company only, whatever
//     the client sends; non-leaders and HOUSE refused;
//   - no row = defaults, enabled:false (API and services/bookingEmails/settings.ts);
//   - recipients read a HOUSE "Booked for" booking's settings from bookedForCustomerId's row.
// Real routers, real role / platform-admin gates and models on in-memory Mongo;
// auth and workspace resolution stubbed by headers.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../middleware/requireWorkspace.js", async (orig) => ({
  ...(await orig<any>()),
  requireWorkspace: (req: any, _res: any, next: any) => {
    const id = String(req.headers["x-test-ws"] || "");
    req.workspaceId = id;
    req.workspaceObjectId = new mongoose.Types.ObjectId(id);
    req.workspace = { _id: req.workspaceObjectId, status: "ACTIVE" };
    next();
  },
}));

const { staffBookingEmailSettingsRouter, workspaceBookingEmailSettingsRouter } = await import("./bookingEmailSettings.js");
const { default: BookingEmailSettings } = await import("../models/BookingEmailSettings.js");
const { default: CustomerWorkspace } = await import("../models/CustomerWorkspace.js");
const { bookingEmailSettingsFor, setBookingEmailSettingsReader } = await import("../services/bookingEmails/settings.js");
const { resolveRecipients } = await import("../services/bookingEmails/recipients.js");

const app = express();
app.use(express.json());
app.use("/api/customers", staffBookingEmailSettingsRouter);
app.use("/api/workspace/booking-email-settings", workspaceBookingEmailSettingsRouter);

const HOUSE = "69679a7628330a58d29f2254";
const oid = () => new mongoose.Types.ObjectId();

type Who = { user: Record<string, unknown>; ws: string };
const house = (roles: string[]): Who => {
  const id = String(oid());
  return { user: { _id: id, id, sub: id, roles, workspaceId: HOUSE, email: `${id.slice(-6)}@plumtrips.com` }, ws: HOUSE };
};
const member = (co: { id: string; ws: string }, roles: string[], email: string): Who => {
  const id = String(oid());
  return { user: { _id: id, id, sub: id, roles, customerId: co.id, workspaceId: co.ws, email }, ws: co.ws };
};
const as = (who: Who, r: request.Test) => r.set("x-test-user", JSON.stringify(who.user)).set("x-test-ws", who.ws);

const staffGet = (who: Who, customerId: string) => as(who, request(app).get(`/api/customers/${customerId}/booking-email-settings`));
const staffPut = (who: Who, customerId: string, body: unknown) =>
  as(who, request(app).put(`/api/customers/${customerId}/booking-email-settings`)).send(body as object);
const wlGet = (who: Who, query = "") => as(who, request(app).get(`/api/workspace/booking-email-settings${query}`));

async function company(name: string) {
  const _id = oid();
  await mongoose.connection.db!.collection("customers").insertOne({ _id, name, legalName: name } as any);
  const ws: any = await CustomerWorkspace.create({ customerId: String(_id), slug: `ws-${_id}`, companyName: name, status: "ACTIVE" } as any);
  return { id: String(_id), ws: String(ws._id) };
}

let mongod: MongoMemoryServer;
let acme: { id: string; ws: string };
let globex: { id: string; ws: string };
const ADMIN = house(["ADMIN"]);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("booking-email-settings-test"));
  await BookingEmailSettings.init();
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  setBookingEmailSettingsReader(null); // the real model store
  acme = await company("Acme Travel");
  globex = await company("Globex");
});

/* ── Model ─────────────────────────────────────────────────────────────── */

describe("BookingEmailSettings model", () => {
  it("defaults: off, traveller + booker on, no CC, no manager CC, both products", async () => {
    const d = new BookingEmailSettings({ customerId: oid() });
    await d.validate();
    expect(d.enabled).toBe(false);
    expect(d.sendToTraveller).toBe(true);
    expect(d.sendToBooker).toBe(true);
    expect(d.ccEmails).toEqual([]);
    expect(d.ccTravellerManager).toBe(false);
    expect(d.products).toMatchObject({ flight: true, hotel: true });
  });

  it("CC emails are trimmed, lower-cased and de-duplicated", async () => {
    const d = new BookingEmailSettings({ customerId: oid(), ccEmails: [" Travel@Acme.com ", "travel@acme.com", "OPS@acme.com"] });
    await d.validate();
    expect([...d.ccEmails]).toEqual(["travel@acme.com", "ops@acme.com"]);
  });

  it("refuses an invalid CC address", async () => {
    const d = new BookingEmailSettings({ customerId: oid(), ccEmails: ["good@acme.com", "not-an-email"] });
    await expect(d.validate()).rejects.toThrow(/not-an-email/);
  });

  it("refuses more than 10 CC addresses (after de-duplication)", async () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `p${i}@acme.com`);
    await expect(new BookingEmailSettings({ customerId: oid(), ccEmails: eleven }).validate()).rejects.toThrow(/at most 10/);
    const tenWithDupes = [...Array.from({ length: 10 }, (_, i) => `p${i}@acme.com`), "P0@ACME.COM"];
    await expect(new BookingEmailSettings({ customerId: oid(), ccEmails: tenWithDupes }).validate()).resolves.toBeUndefined();
  });

  it("one row per company (unique customerId)", async () => {
    const customerId = oid();
    await BookingEmailSettings.create({ customerId });
    await expect(BookingEmailSettings.create({ customerId })).rejects.toThrow(/duplicate key/);
  });
});

/* ── Staff entry ───────────────────────────────────────────────────────── */

describe("staff GET / PUT /api/customers/:id/booking-email-settings", () => {
  it("no row: GET returns the defaults with enabled=false", async () => {
    const res = await staffGet(ADMIN, acme.id);
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({
      enabled: false, sendToTraveller: true, sendToBooker: true, ccEmails: [], ccTravellerManager: false,
      products: { flight: true, hotel: true }, saved: false, updatedBy: null, history: [],
    });
  });

  it("staff ADMIN / HR / SUPERADMIN can save; the saved doc is returned and stored", async () => {
    const res = await staffPut(ADMIN, acme.id, { enabled: true, ccEmails: ["Travel@Acme.com"], products: { hotel: false } });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(true);
    expect(res.body.settings).toMatchObject({
      enabled: true, ccEmails: ["travel@acme.com"], products: { flight: true, hotel: false }, saved: true,
      updatedBy: { email: ADMIN.user.email },
    });
    expect(res.body.settings.updatedAt).toBeTruthy();
    const row: any = await BookingEmailSettings.findOne({ customerId: acme.id }).lean();
    expect(row.enabled).toBe(true);
    expect(String(row.workspaceId)).toBe(acme.ws);

    expect((await staffPut(house(["HR"]), acme.id, { sendToBooker: false })).status).toBe(200);
    expect((await staffPut(house(["SUPERADMIN"]), acme.id, { sendToTraveller: false })).status).toBe(200);
  });

  it("refuses a Workspace Leader (403), even for their own company, and writes nothing", async () => {
    const wl = member(acme, ["WORKSPACE_LEADER"], "leader@acme.com");
    expect((await staffPut(wl, acme.id, { enabled: true })).status).toBe(403);
    expect((await staffGet(wl, acme.id)).status).toBe(403);
    expect(await BookingEmailSettings.countDocuments()).toBe(0);
  });

  it("refuses a HOUSE employee without an admin role (403)", async () => {
    const emp = house(["EMPLOYEE"]);
    expect((await staffPut(emp, acme.id, { enabled: true })).status).toBe(403);
    expect((await staffGet(emp, acme.id)).status).toBe(403);
  });

  it("refuses a customer company's own ADMIN / TENANT_ADMIN (403): ADMIN role but not HOUSE", async () => {
    const tenant = member(acme, ["ADMIN", "TENANT_ADMIN"], "admin@acme.com");
    expect((await staffPut(tenant, acme.id, { enabled: true })).status).toBe(403);
    expect(await BookingEmailSettings.countDocuments()).toBe(0);
  });

  it("writes a history row {at, by, before, after} on each change, none when nothing changed", async () => {
    await staffPut(ADMIN, acme.id, { enabled: true });
    await staffPut(ADMIN, acme.id, { ccEmails: ["a@acme.com"] });
    const same = await staffPut(ADMIN, acme.id, { enabled: true, ccEmails: ["A@acme.com"] });
    expect(same.status).toBe(200);
    expect(same.body.changed).toBe(false);

    const row: any = await BookingEmailSettings.findOne({ customerId: acme.id }).lean();
    expect(row.history).toHaveLength(2);
    expect(row.history[0].before.enabled).toBe(false);
    expect(row.history[0].after.enabled).toBe(true);
    expect(row.history[0].by.email).toBe(ADMIN.user.email);
    expect(row.history[0].at).toBeInstanceOf(Date);
    expect(row.history[1].before.ccEmails).toEqual([]);
    expect(row.history[1].after.ccEmails).toEqual(["a@acme.com"]);
    // GET shows the newest first.
    const res = await staffGet(ADMIN, acme.id);
    expect(res.body.settings.history.map((h: any) => h.after.ccEmails.length)).toEqual([1, 0]);
  });

  it("validates: bad CC, too many CC, non-boolean, unknown field, unknown product → 400, nothing written", async () => {
    const bad = [
      { ccEmails: ["ok@acme.com", "nope"] },
      { ccEmails: Array.from({ length: 11 }, (_, i) => `p${i}@acme.com`) },
      { enabled: "yes" },
      { products: { flight: 1 } },
      { products: { train: true } },
      { customerId: globex.id },
      { history: [] },
    ];
    for (const body of bad) {
      const res = await staffPut(ADMIN, acme.id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await BookingEmailSettings.countDocuments()).toBe(0);
  });

  it("404 for a company that does not exist; 400 for a malformed id", async () => {
    expect((await staffPut(ADMIN, String(oid()), { enabled: true })).status).toBe(404);
    expect((await staffGet(ADMIN, "not-an-id")).status).toBe(400);
  });
});

/* ── Workspace Leader entry ────────────────────────────────────────────── */

describe("GET /api/workspace/booking-email-settings (Workspace Leader, read-only)", () => {
  beforeEach(async () => {
    await staffPut(ADMIN, acme.id, { enabled: true, ccEmails: ["travel@acme.com"] });
    await staffPut(ADMIN, globex.id, { enabled: false, ccEmails: ["secret@globex.com"] });
  });

  it("returns the leader's own company settings, without staff names or history", async () => {
    const res = await wlGet(member(acme, ["WORKSPACE_LEADER"], "leader@acme.com"));
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ enabled: true, ccEmails: ["travel@acme.com"], saved: true });
    expect(res.body.settings.history).toBeUndefined();
    expect(res.body.settings.updatedBy).toBeUndefined();
  });

  it("cross-tenant: a customerId sent by the client is ignored — still their own company", async () => {
    const wl = member(acme, ["WORKSPACE_LEADER"], "leader@acme.com");
    const res = await wlGet(wl, `?customerId=${globex.id}`);
    expect(res.status).toBe(200);
    expect(res.body.settings.ccEmails).toEqual(["travel@acme.com"]);
    expect(JSON.stringify(res.body)).not.toContain("globex");
    // …and the staff entry for the other company is refused outright.
    expect((await staffGet(wl, globex.id)).status).toBe(403);
  });

  it("a company with no row: defaults, enabled=false", async () => {
    const initech = await company("Initech");
    const res = await wlGet(member(initech, ["WORKSPACE_LEADER"], "leader@initech.com"));
    expect(res.status).toBe(200);
    expect(res.body.settings).toMatchObject({ enabled: false, sendToTraveller: true, sendToBooker: true, ccEmails: [], saved: false });
  });

  it("refuses a non-leader (approver / requester) and a HOUSE caller", async () => {
    expect((await wlGet(member(acme, ["APPROVER"], "appr@acme.com"))).status).toBe(403);
    expect((await wlGet(member(acme, ["REQUESTER"], "req@acme.com"))).status).toBe(403);
    const r = await wlGet(ADMIN);
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("USE_STAFF_ENTRY");
  });

  it("refuses a leader whose membership was deactivated", async () => {
    await mongoose.connection.db!.collection("customermembers").insertOne({ customerId: acme.id, email: "gone@acme.com", isActive: false } as any);
    expect((await wlGet(member(acme, ["WORKSPACE_LEADER"], "gone@acme.com"))).status).toBe(403);
  });
});

/* ── settings.ts / recipients on the real store ───────────────────────── */

describe("services/bookingEmails/settings.ts reads the model", () => {
  it("no row → defaults with enabled=false; a saved row → its values", async () => {
    expect(await bookingEmailSettingsFor(acme.id)).toEqual({
      enabled: false, sendToTraveller: true, sendToBooker: true, ccEmails: [], ccTravellerManager: false,
      products: { flight: true, hotel: true },
    });
    await staffPut(ADMIN, acme.id, { enabled: true, sendToBooker: false, products: { flight: false } });
    expect(await bookingEmailSettingsFor(acme.id)).toMatchObject({ enabled: true, sendToBooker: false, products: { flight: false, hotel: true } });
    expect(await bookingEmailSettingsFor("not-an-id")).toMatchObject({ enabled: false });
  });

  it("HOUSE 'Booked for' booking resolves bookedForCustomerId's row, not the booking workspace's", async () => {
    const houseWs: any = await CustomerWorkspace.create({ customerId: String(oid()), slug: "house-ws", companyName: "Plumtrips", status: "ACTIVE" } as any);
    await BookingEmailSettings.create({ customerId: houseWs.customerId, enabled: false, ccEmails: ["wrong@plumtrips-house.com"] });
    await staffPut(ADMIN, globex.id, { enabled: true, ccEmails: ["travel@globex.com"] });

    const booking = {
      _id: oid(),
      workspaceId: houseWs._id,
      bookedForCustomerId: globex.id,
      userId: oid(),
      passengers: [{ firstName: "Gina", email: "gina@globex.com", isLead: true }],
      contactEmail: "",
    };
    const r = await resolveRecipients("SBT_FLIGHT", booking);
    expect(r.customerId).toBe(globex.id);
    expect(r.settings.enabled).toBe(true);
    expect(r.cc).toEqual(["travel@globex.com"]);
    expect(r.to).toEqual(["gina@globex.com"]);
  });
});
