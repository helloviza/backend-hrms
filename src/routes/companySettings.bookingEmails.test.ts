// Booking emails on Company Settings (docs/audits/booking-emails-plan.md §7.1-B):
// bookingEmailBcc (≤ 3, valid, cleaned) and whatsapp (digits, 8-15) are
// validated by the PUT; the BCC is never returned to a non-HOUSE caller; the
// global BCC reader in services/bookingEmails/settings.ts reads the stored list.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

vi.mock("../middleware/auth.js", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
}));
// The router-level gate passes in every test here; x-test-house decides what
// isPlatformStaff answers, so the response filter is tested on its own.
vi.mock("../middleware/requirePlatformAdmin.js", () => ({
  requirePlatformAdmin: (_req: any, _res: any, next: any) => next(),
  isPlatformStaff: (req: any) => req.headers["x-test-house"] === "1",
}));
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));

import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import router from "./companySettings.js";
import { globalBookingEmailBcc, setGlobalBookingEmailBccReader } from "../services/bookingEmails/settings.js";
import { cleanWhatsapp } from "../models/CompanySettings.js";

const col = (n: string) => mongoose.connection.db!.collection(n);
const a = express();
a.use(express.json());
a.use("/", router);

const put = (body: object, houseCaller = true) => {
  const r = request(a).put("/");
  return (houseCaller ? r.set("x-test-house", "1") : r).send(body);
};
const get = (houseCaller = true) => {
  const r = request(a).get("/");
  return houseCaller ? r.set("x-test-house", "1") : r;
};
const stored = async () => (await col("companysettings").findOne({})) as any;

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("company-settings-booking-emails-test"));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });
beforeEach(async () => {
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  await col("companysettings").insertOne({ companyName: "Plumtrips" } as any);
  setGlobalBookingEmailBccReader(null);
});

describe("bookingEmailBcc", () => {
  it("saves up to 3 addresses, cleaned and de-duplicated", async () => {
    const res = await put({ bookingEmailBcc: [" Ops@Plumtrips.com", "ops@plumtrips.com", "archive@plumtrips.com", "audit@plumtrips.com"] });
    expect(res.status).toBe(200);
    expect(res.body.settings.bookingEmailBcc).toEqual(["ops@plumtrips.com", "archive@plumtrips.com", "audit@plumtrips.com"]);
    expect((await stored()).bookingEmailBcc).toEqual(["ops@plumtrips.com", "archive@plumtrips.com", "audit@plumtrips.com"]);
    expect(await globalBookingEmailBcc()).toEqual(["ops@plumtrips.com", "archive@plumtrips.com", "audit@plumtrips.com"]);
  });

  it("refuses a 4th address, an invalid address and a non-list (400), nothing written", async () => {
    for (const bookingEmailBcc of [["a@x.com", "b@x.com", "c@x.com", "d@x.com"], ["ok@x.com", "bad-address"], "ops@plumtrips.com", [42]]) {
      const res = await put({ bookingEmailBcc });
      expect(res.status, JSON.stringify(bookingEmailBcc)).toBe(400);
    }
    expect((await stored()).bookingEmailBcc).toBeUndefined();
  });

  it("an empty list clears it", async () => {
    await put({ bookingEmailBcc: ["ops@plumtrips.com"] });
    const res = await put({ bookingEmailBcc: [] });
    expect(res.status).toBe(200);
    expect(await globalBookingEmailBcc()).toEqual([]);
  });

  it("is hidden from a non-HOUSE caller on GET and PUT; a HOUSE caller sees it", async () => {
    await put({ bookingEmailBcc: ["ops@plumtrips.com"] });
    const outsider = await get(false);
    expect(outsider.status).toBe(200);
    expect(outsider.body.settings).not.toHaveProperty("bookingEmailBcc");
    expect(JSON.stringify(outsider.body)).not.toContain("ops@plumtrips.com");
    const outsiderPut = await put({ companyName: "Plumtrips" }, false);
    expect(outsiderPut.body.settings).not.toHaveProperty("bookingEmailBcc");

    expect((await get(true)).body.settings.bookingEmailBcc).toEqual(["ops@plumtrips.com"]);
  });

  it("a settings document that never had it reads back as [] for HOUSE", async () => {
    expect((await get(true)).body.settings.bookingEmailBcc).toEqual([]);
    expect(await globalBookingEmailBcc()).toEqual([]);
  });
});

describe("whatsapp", () => {
  it("saves a valid number (trimmed) and clears with an empty string", async () => {
    let res = await put({ whatsapp: "  +91 98765 43210 " });
    expect(res.status).toBe(200);
    expect(res.body.settings.whatsapp).toBe("+91 98765 43210");
    res = await put({ whatsapp: "" });
    expect(res.status).toBe(200);
    expect((await stored()).whatsapp).toBe("");
  });

  it("refuses letters, too few and too many digits (400)", async () => {
    for (const whatsapp of ["call me", "+91 98765", "+91 98765 43210 12345", 9876543210]) {
      const res = await put({ whatsapp });
      expect(res.status, String(whatsapp)).toBe(400);
    }
  });

  it("cleanWhatsapp accepts brackets / dashes", () => {
    expect(cleanWhatsapp("+1 (415) 555-0100")).toEqual({ ok: true, value: "+1 (415) 555-0100" });
    expect(cleanWhatsapp(undefined)).toEqual({ ok: true, value: "" });
  });
});

// P1d: the global automatic booking email switch — its own route; the page's
// ordinary save can never change it.
describe("bookingEmailsAuto (automatic booking emails, all companies)", () => {
  const toggle = (enabled: unknown) =>
    request(a).put("/booking-emails-auto").set("x-test-house", "1").send({ enabled });

  it("is off by default and reported with the kill flag", async () => {
    const res = await get();
    expect(res.body.settings.bookingEmailsAuto).toMatchObject({ enabled: false, since: null, killed: false });
  });

  it("ON sets since to the server's now; OFF keeps since; OFF→ON resets since", async () => {
    const before = Date.now();
    const on = await toggle(true);
    expect(on.status).toBe(200);
    expect(on.body.changed).toBe(true);
    const since1 = new Date((await stored()).bookingEmailsAuto.since).getTime();
    expect(since1).toBeGreaterThanOrEqual(before);
    expect((await stored()).bookingEmailsAuto.enabled).toBe(true);

    const off = await toggle(false);
    expect(off.body.changed).toBe(true);
    const s = (await stored()).bookingEmailsAuto;
    expect(s.enabled).toBe(false);
    expect(new Date(s.since).getTime()).toBe(since1);
    expect(s.offAt).toBeTruthy();

    await new Promise((r) => setTimeout(r, 5));
    await toggle(true);
    expect(new Date((await stored()).bookingEmailsAuto.since).getTime()).toBeGreaterThan(since1);
  });

  it("ON twice changes nothing the second time", async () => {
    await toggle(true);
    const since1 = (await stored()).bookingEmailsAuto.since;
    const again = await toggle(true);
    expect(again.body.changed).toBe(false);
    expect((await stored()).bookingEmailsAuto.since).toEqual(since1);
  });

  it("refuses a non-boolean (400)", async () => {
    for (const v of ["true", 1, null, undefined]) expect((await toggle(v)).status, String(v)).toBe(400);
  });

  it("the ordinary settings save ignores bookingEmailsAuto", async () => {
    const res = await put({ companyName: "Plumtrips", bookingEmailsAuto: { enabled: true, since: "2020-01-01T00:00:00Z" } });
    expect(res.status).toBe(200);
    expect((await stored()).bookingEmailsAuto?.enabled ?? false).toBe(false);
  });

  it("BOOKING_EMAILS_KILL=1 is reported to the page", async () => {
    process.env.BOOKING_EMAILS_KILL = "1";
    try {
      expect((await get()).body.settings.bookingEmailsAuto.killed).toBe(true);
    } finally {
      delete process.env.BOOKING_EMAILS_KILL;
    }
  });
});
