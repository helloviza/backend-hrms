// SAC codes on Company Settings: the PUT validates sacCodes (known service
// types only, codes empty, 6 or 8 digits), keeps partial maps, and stays behind
// the platform-admin gate. Test codes are arbitrary 6/8-digit strings, not real
// SAC values.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

vi.mock("../middleware/auth.js", () => ({
  requireAuth: (_req: any, _res: any, next: any) => next(),
}));
// The real gate needs a staff token + HOUSE workspace. Stand it in with a
// header switch so the test proves the router still runs it on every route.
vi.mock("../middleware/requirePlatformAdmin.js", () => ({
  requirePlatformAdmin: (req: any, res: any, next: any) =>
    req.headers["x-test-platform-admin"] === "1"
      ? next()
      : res.status(403).json({ error: "Platform admin only" }),
  isPlatformStaff: (req: any) => req.headers["x-test-platform-admin"] === "1",
}));
vi.mock("../middleware/requirePermission.js", () => ({
  requirePermission: () => (_req: any, _res: any, next: any) => next(),
}));

import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import router from "./companySettings.js";

const col = (n: string) => mongoose.connection.db!.collection(n);

function app() {
  const a = express();
  a.use(express.json());
  a.use("/", router);
  return a;
}
const asAdmin = (r: request.Test) => r.set("x-test-platform-admin", "1");
const put = (body: object) => asAdmin(request(app()).put("/")).send(body);
const stored = async () => (await col("companysettings").findOne({})) as any;

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("company-settings-sac-codes-test"));
}, 120_000);
afterAll(async () => { await mongoose.disconnect(); await mongod?.stop(); });
beforeEach(async () => {
  for (const c of await mongoose.connection.db!.collections()) await c.deleteMany({});
  await col("companysettings").insertOne({ companyName: "Plumtrips" } as any);
});

describe("PUT sacCodes", () => {
  it("accepts a valid partial map and stores only the filled codes", async () => {
    const res = await put({ sacCodes: { byServiceType: { FLIGHT: "111111", HOTEL: "222222", VISA: "" }, serviceFeeSac: "333333" } });
    expect(res.status).toBe(200);
    expect(res.body.settings.sacCodes).toEqual({
      byServiceType: { FLIGHT: "111111", HOTEL: "222222" },
      serviceFeeSac: "333333",
    });
    const doc = await stored();
    expect(doc.sacCodes).toEqual({ byServiceType: { FLIGHT: "111111", HOTEL: "222222" }, serviceFeeSac: "333333" });
    expect(doc.companyName).toBe("Plumtrips");
  });

  it("accepts an empty map", async () => {
    const res = await put({ sacCodes: { byServiceType: {}, serviceFeeSac: "" } });
    expect(res.status).toBe(200);
    expect(res.body.settings.sacCodes).toEqual({ byServiceType: {}, serviceFeeSac: "" });
  });

  it("a settings document that never had sacCodes reads back as empty", async () => {
    const res = await asAdmin(request(app()).get("/"));
    expect(res.status).toBe(200);
    expect(res.body.settings.sacCodes).toEqual({ byServiceType: {}, serviceFeeSac: "" });
  });

  it("sending only serviceFeeSac leaves the per-type map alone", async () => {
    await put({ sacCodes: { byServiceType: { FLIGHT: "111111" }, serviceFeeSac: "333333" } });
    const res = await put({ sacCodes: { serviceFeeSac: "444444" } });
    expect(res.status).toBe(200);
    expect((await stored()).sacCodes).toEqual({ byServiceType: { FLIGHT: "111111" }, serviceFeeSac: "444444" });
  });

  it("clearing a code in the map removes it", async () => {
    await put({ sacCodes: { byServiceType: { FLIGHT: "111111", HOTEL: "222222" } } });
    await put({ sacCodes: { byServiceType: { FLIGHT: "", HOTEL: "222222" } } });
    expect((await stored()).sacCodes.byServiceType).toEqual({ HOTEL: "222222" });
  });

  it("accepts 8-digit codes alongside 6-digit ones", async () => {
    const res = await put({ sacCodes: { byServiceType: { FLIGHT: "111111", HOTEL: "22222222" }, serviceFeeSac: "33333333" } });
    expect(res.status).toBe(200);
    expect((await stored()).sacCodes).toEqual({ byServiceType: { FLIGHT: "111111", HOTEL: "22222222" }, serviceFeeSac: "33333333" });
  });

  it("rejects 5- and 7-digit codes and writes nothing", async () => {
    for (const bad of ["12345", "1234567"]) {
      let res = await put({ sacCodes: { byServiceType: { HOTEL: bad } } });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/6 or 8 digits/);
      res = await put({ sacCodes: { serviceFeeSac: bad } });
      expect(res.status).toBe(400);
    }
    expect((await stored()).sacCodes).toBeUndefined();
  });

  it("rejects an unknown service-type key and writes nothing", async () => {
    const res = await put({ sacCodes: { byServiceType: { FLIGHT: "111111", SPACESHIP: "222222" } } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/unknown service type "SPACESHIP"/);
    expect((await stored()).sacCodes).toBeUndefined();
  });

  it("rejects a malformed code (map or agent fee) and writes nothing", async () => {
    let res = await put({ sacCodes: { byServiceType: { HOTEL: "12345" } } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/6 or 8 digits/);
    res = await put({ sacCodes: { serviceFeeSac: "99855X" } });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/6 or 8 digits/);
    expect((await stored()).sacCodes).toBeUndefined();
  });

  it("dotted sacCodes.* keys cannot slip past validation", async () => {
    const res = await put({ "sacCodes.byServiceType": { SPACESHIP: "nope" }, "sacCodes.serviceFeeSac": "bad", companyName: "Plumtrips Two" });
    expect(res.status).toBe(200);
    const doc = await stored();
    expect(doc.sacCodes).toBeUndefined();
    expect(doc.companyName).toBe("Plumtrips Two");
  });
});

describe("platform-admin gate", () => {
  it("GET and PUT are refused without platform admin, and the PUT writes nothing", async () => {
    expect((await request(app()).get("/")).status).toBe(403);
    const res = await request(app()).put("/").send({ sacCodes: { serviceFeeSac: "333333" } });
    expect(res.status).toBe(403);
    expect((await stored()).sacCodes).toBeUndefined();
  });
});
