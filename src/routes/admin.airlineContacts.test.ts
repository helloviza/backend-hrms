// apps/backend/src/routes/admin.airlineContacts.test.ts
//
// Airline support contacts for the ticket email (/api/admin/sbt/airline-contacts):
// Plumtrips staff only (requirePlatformAdmin); the first read seeds five codes +
// names with EMPTY contact details; add / edit / disable; no delete; the
// email's lookup reads only active rows.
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

const { default: adminSbtRouter } = await import("./admin.sbt.js");
const { activeAirlineContacts } = await import("../models/AirlineContact.js");
const { HOUSE_WORKSPACE_ID } = await import("../middleware/requirePlatformAdmin.js");
const app = express();
app.use(express.json());
app.use("/api/admin/sbt", adminSbtRouter);

let mongod: MongoMemoryServer;
const ID = new mongoose.Types.ObjectId();
const user = (roles: string[], workspaceId?: string) =>
  JSON.stringify({ _id: String(ID), id: String(ID), sub: String(ID), email: "x@test", roles, ...(workspaceId ? { workspaceId } : {}) });
const SA = user(["SUPERADMIN"]);
const HOUSE_ADMIN = user(["ADMIN"], HOUSE_WORKSPACE_ID);
const CUSTOMER_ADMIN = user(["TENANT_ADMIN", "ADMIN"], String(new mongoose.Types.ObjectId()));
const URL = "/api/admin/sbt/airline-contacts";

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("admin-airline-contacts-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.collection("airline_contacts").deleteMany({});
});

describe("airline contacts admin", () => {
  it("a customer company's admin is refused", async () => {
    expect((await request(app).get(URL).set("x-test-user", CUSTOMER_ADMIN)).status).toBe(403);
    expect((await request(app).post(URL).set("x-test-user", CUSTOMER_ADMIN).send({ code: "EK", name: "Emirates" })).status).toBe(403);
    expect((await request(app).patch(`${URL}/6E`).set("x-test-user", CUSTOMER_ADMIN).send({ phone: "+91 00000 00000" })).status).toBe(403);
  });

  it("first read seeds 6E, AI, IX, QP, SG (no UK: Vistara merged into Air India) with code + name only; reading again adds nothing", async () => {
    const res = await request(app).get(URL).set("x-test-user", HOUSE_ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.contacts.map((c: any) => c.code)).toEqual(["6E", "AI", "IX", "QP", "SG"]);
    for (const c of res.body.contacts) expect(c).toMatchObject({ phone: "", email: "", website: "", active: true });
    await request(app).get(URL).set("x-test-user", SA);
    expect(await mongoose.connection.db!.collection("airline_contacts").countDocuments()).toBe(5);
  });

  it("a seed never overwrites what the team filled in", async () => {
    await request(app).get(URL).set("x-test-user", SA);
    await request(app).patch(`${URL}/6E`).set("x-test-user", SA).send({ phone: "+91 00000 00001" });
    const res = await request(app).get(URL).set("x-test-user", SA);
    expect(res.body.contacts.find((c: any) => c.code === "6E").phone).toBe("+91 00000 00001");
  });

  it("add: IATA code required, unique; edit; disable; the email lookup reads active rows only", async () => {
    await request(app).get(URL).set("x-test-user", SA);
    expect((await request(app).post(URL).set("x-test-user", SA).send({ code: "EMIRATES", name: "Emirates" })).status).toBe(400);
    expect((await request(app).post(URL).set("x-test-user", SA).send({ code: "ek" })).status).toBe(400); // no name
    const add = await request(app).post(URL).set("x-test-user", SA).send({ code: "ek", name: "Emirates", website: "https://airline.example" });
    expect(add.status).toBe(201);
    expect(add.body.contact).toMatchObject({ code: "EK", name: "Emirates", website: "https://airline.example", active: true });
    expect((await request(app).post(URL).set("x-test-user", SA).send({ code: "EK", name: "Again" })).status).toBe(409);

    expect((await request(app).patch(`${URL}/EK`).set("x-test-user", SA).send({ email: "not-an-email" })).status).toBe(400);
    const edit = await request(app).patch(`${URL}/EK`).set("x-test-user", SA).send({ email: "help@airline.example" });
    expect(edit.body.contact.email).toBe("help@airline.example");
    expect((await request(app).patch(`${URL}/ZZ`).set("x-test-user", SA).send({ phone: "" })).status).toBe(404);

    expect((await activeAirlineContacts()).some((c) => c.code === "EK")).toBe(true);
    await request(app).patch(`${URL}/EK`).set("x-test-user", SA).send({ active: false });
    expect((await activeAirlineContacts()).some((c) => c.code === "EK")).toBe(false);
    expect((await request(app).delete(`${URL}/EK`).set("x-test-user", SA)).status).toBe(404); // no delete route
  });
});
