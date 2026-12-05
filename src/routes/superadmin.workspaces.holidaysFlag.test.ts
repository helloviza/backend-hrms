// apps/backend/src/routes/superadmin.workspaces.holidaysFlag.test.ts
//
// config.features.holidaysEnabled (audit §23.1 item 9): the request form's
// Holidays tab in an approval workspace. Unlike every other flag, MISSING
// MEANS ON — the tab was there for every workspace before the switch existed:
//   - no schema default: nothing is written to a workspace that never toggled
//   - Workspace Manager (list, detail, save response) reports a missing key as on
//   - the toggle stores an explicit false / true, audited like any flag
//   - GET /api/v1/workspace/config returns the stored value (legacy and
//     travelFlow workspaces), and leaves it out when never set (= on)
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET ||= "jwt-secret-for-tests";

vi.mock("../middleware/auth.js", () => {
  const requireAuth = (req: any, _res: any, next: any) => {
    req.user = JSON.parse(String(req.headers["x-test-user"] || "{}"));
    next();
  };
  return { requireAuth, default: requireAuth };
});
vi.mock("../utils/mailer.js", () => ({ sendMail: async () => ({ ok: true }) }));

const { default: superadminRouter, WORKSPACE_FEATURE_NAMES, MISSING_MEANS_ON } = await import("./superadmin.workspaces.js");
const { default: workspaceRouter } = await import("./workspace.js");
const { requireAuth } = await import("../middleware/auth.js");

const app = express();
app.use(express.json());
app.use("/api/superadmin", requireAuth, superadminRouter);
app.use("/api/v1/workspace", requireAuth, workspaceRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const WS = oid();
const CUST = "cust-holidays";
const SA_ID = oid();
const WL_ID = oid();
const SA = JSON.stringify({ _id: String(SA_ID), sub: String(SA_ID), email: "priya@plumtrips.com", roles: ["SUPERADMIN"] });
const WL = JSON.stringify({ _id: String(WL_ID), sub: String(WL_ID), email: "wl@statusneo.example", roles: ["WORKSPACE_LEADER"], customerId: CUST });

const stored = async () => ((await col("customerworkspaces").findOne({ _id: WS })) as any).config.features;
const toggle = (enabled: boolean) =>
  request(app).put(`/api/superadmin/workspaces/${WS}/features`).set("x-test-user", SA).send({ feature: "holidaysEnabled", enabled });
const cfg = () => request(app).get("/api/v1/workspace/config").set("x-test-user", WL);
const listed = async () =>
  (await request(app).get("/api/superadmin/workspaces").set("x-test-user", SA)).body.workspaces.find((w: any) => String(w._id) === String(WS)).features;
const detail = async () => (await request(app).get(`/api/superadmin/workspaces/${WS}`).set("x-test-user", SA)).body.workspace.features;

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("superadmin-holidays-flag-test"));
  await col("customerworkspaces").insertOne({
    _id: WS, customerId: CUST, companyName: "StatusNeo", status: "ACTIVE", tenantType: "CORPORATE",
    config: { travelFlow: "APPROVAL_DIRECT", features: { approvalDirectEnabled: true, visaEnabled: false } },
  } as any);
  await col("users").insertOne({ _id: SA_ID, email: "priya@plumtrips.com", name: "Priya Sharma", roles: ["SUPERADMIN"] } as any);
}, 120_000);

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("holidaysEnabled — missing means on", () => {
  it("is a toggleable flag, and the only one that reads on when missing", () => {
    expect(WORKSPACE_FEATURE_NAMES.has("holidaysEnabled")).toBe(true);
    expect([...MISSING_MEANS_ON]).toEqual(["holidaysEnabled"]);
  });

  it("never set: Workspace Manager shows it on, the config leaves it out, nothing is written", async () => {
    expect((await listed()).holidaysEnabled).toBe(true);
    expect((await detail()).holidaysEnabled).toBe(true);
    // Other missing flags still read off.
    expect((await detail()).miceEnabled).toBe(false);
    const c = await cfg();
    expect(c.status).toBe(200);
    expect(c.body.config.features.holidaysEnabled).toBeUndefined();
    expect(Object.keys(await stored()).sort()).toEqual(["approvalDirectEnabled", "visaEnabled"]);
  });

  it("toggled off: stored false, reported off everywhere, returned by the config; one audit row", async () => {
    const r = await toggle(false);
    expect(r.status).toBe(200);
    expect(r.body.workspace.config.features.holidaysEnabled).toBe(false);
    expect((await stored()).holidaysEnabled).toBe(false);
    expect((await listed()).holidaysEnabled).toBe(false);
    expect((await detail()).holidaysEnabled).toBe(false);
    expect((await cfg()).body.config.features.holidaysEnabled).toBe(false);
    const rows = await col("workspacefeatureaudits").find({ workspaceId: WS, feature: "holidaysEnabled" }).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ from: null, to: false });
  });

  it("toggled back on: stored true and returned", async () => {
    expect((await toggle(true)).status).toBe(200);
    expect((await stored()).holidaysEnabled).toBe(true);
    expect((await cfg()).body.config.features.holidaysEnabled).toBe(true);
  });

  it("a legacy workspace (no config.travelFlow) still returns a stored false", async () => {
    await col("customerworkspaces").updateOne({ _id: WS }, { $unset: { "config.travelFlow": 1 } });
    expect((await toggle(false)).status).toBe(200);
    expect((await cfg()).body.config.features.holidaysEnabled).toBe(false);
  });
});
