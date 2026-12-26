// apps/backend/src/routes/admin.sbt.offers.test.ts
//
// /api/admin/sbt/offers (booking emails P2): Plumtrips staff only
// (requirePlatformAdmin) — a customer company's admin gets 403 on every offer
// route; PUT checks the P2 fields (400 with the problems) and keeps old items
// working; the email preview renders the real email with the offers live now
// (saved, or the page's unsaved edits).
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
const EMPLOYEE = user(["EMPLOYEE"], HOUSE_WORKSPACE_ID);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("admin-sbt-offers-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.collection("sbtconfigs").deleteMany({});
});

const visas = { enabled: true, title: "", headline: "Helloviza visas", body: "Visas made simple", linkUrl: "https://helloviza.example/visa", surfaces: ["email"], emailTypes: ["flight_ticket", "hotel_voucher"], slot: 1 };

describe("/api/admin/sbt/offers", () => {
  it("403 for a customer company's admin and for non-admin staff on every offer route", async () => {
    for (const who of [CUSTOMER_ADMIN, EMPLOYEE]) {
      expect((await request(app).get("/api/admin/sbt/offers").set("x-test-user", who)).status).toBe(403);
      expect((await request(app).put("/api/admin/sbt/offers").set("x-test-user", who).send({ flight: [visas], hotel: [] })).status).toBe(403);
      expect((await request(app).post("/api/admin/sbt/offers/email-preview").set("x-test-user", who).send({ type: "flight" })).status).toBe(403);
      expect((await request(app).post("/api/admin/sbt/upload-offer").set("x-test-user", who)).status).toBe(403);
    }
    expect(await mongoose.connection.db!.collection("sbtconfigs").countDocuments()).toBe(0);
  });

  it("PUT: bad P2 fields → 400 with the problems, nothing stored", async () => {
    const res = await request(app).put("/api/admin/sbt/offers").set("x-test-user", HOUSE_ADMIN)
      .send({ flight: [{ ...visas, linkUrl: "http://insecure.example", headline: "x".repeat(61) }], hotel: [] });
    expect(res.status).toBe(400);
    expect(res.body.problems).toEqual(["Flight offer 1: Headline is longer than 60 characters.", "Flight offer 1: Link must be a full https:// address."]);
    expect(await mongoose.connection.db!.collection("sbtconfigs").countDocuments()).toBe(0);
  });

  it("PUT: stores ids + updatedAt; an old item keeps its fields; GET returns them", async () => {
    const old = { enabled: true, title: "Lounge", description: "d", ctaText: "Go", ctaUrl: "", bgColor: "#004080", imageUrl: "" };
    const res = await request(app).put("/api/admin/sbt/offers").set("x-test-user", SA).send({ flight: [old, visas], hotel: [] });
    expect(res.status).toBe(200);
    const got = await request(app).get("/api/admin/sbt/offers").set("x-test-user", SA);
    expect(got.body.flight).toHaveLength(2);
    expect(got.body.flight[0]).toMatchObject({ ...old, active: true });
    expect(got.body.flight[1]).toMatchObject({ headline: "Helloviza visas", slot: 1, active: true });
    for (const o of got.body.flight) expect(o.id).toBeTruthy();
  });

  it("email preview: the real email with the saved offers, or with the unsaved draft", async () => {
    await request(app).put("/api/admin/sbt/offers").set("x-test-user", SA).send({ flight: [visas], hotel: [] });
    const saved = await request(app).post("/api/admin/sbt/offers/email-preview").set("x-test-user", SA).send({ type: "hotel" });
    expect(saved.status).toBe(200);
    expect(saved.body.source).toBe("saved");
    expect(saved.body.offerIds).toHaveLength(1);
    expect(saved.body.html).toContain("Helloviza visas");
    expect(saved.body.html).toContain("Your Stay is Confirmed!");
    expect(saved.body.html).toContain("utm_campaign=hotel_voucher");

    const draft = await request(app).post("/api/admin/sbt/offers/email-preview").set("x-test-user", SA)
      .send({ type: "flight", offers: { flight: [{ ...visas, active: false }], hotel: [] } });
    expect(draft.body.source).toBe("draft");
    expect(draft.body.offerIds).toEqual([]);
    expect(draft.body.html).not.toContain('data-block="promo"');
    expect(draft.body.html).toContain("Your Flight is Confirmed!");
  });
});
