// apps/backend/src/routes/auth.register.test.ts
//
// POST /api/auth/register hardening: the workspace always comes from the
// caller's non-revoked permission row. A different workspaceId in the body
// is refused, the HOUSE workspace is never granted, there is no hard-coded
// email bypass, and the legitimate path still creates the login.
// Runs the real router on in-memory Mongo; only the mailer is replaced.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";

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

vi.mock("../utils/mailer.js", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  sendMail: vi.fn(async () => ({ messageId: "test" })),
}));

const { default: authRouter, REGISTER_HOUSE_WORKSPACE_ID } = await import("./auth.js");
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/api/auth", authRouter);
app.use((err: any, _req: any, res: any, _next: any) => res.status(500).json({ error: String(err?.message || err) }));

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const HOUSE = new mongoose.Types.ObjectId(REGISTER_HOUSE_WORKSPACE_ID);
const CLIENT_WS = oid();
const OTHER_WS = oid();
const D = "reg-qc.example";
const PW = "Reg-pass-12345";

async function grant(email: string, workspaceId: string, status = "active") {
  await col("userpermissions").insertOne({ userId: String(oid()), email, workspaceId, status, tier: 1, modules: {} } as any);
}
const register = (body: any) => request(app).post("/api/auth/register").send(body);
const userCount = (email: string) => col("users").countDocuments({ email });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri(), { dbName: "register_qc" });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await col("customerworkspaces").insertMany([
    { _id: HOUSE, customerId: "PLUMTRIPS-HOUSE", companyName: "House", status: "ACTIVE", config: { features: {} } },
    { _id: CLIENT_WS, customerId: "CLIENT-1", companyName: "Client One", status: "ACTIVE", config: { features: {} } },
    { _id: OTHER_WS, customerId: "CLIENT-2", companyName: "Client Two", status: "ACTIVE", config: { features: {} } },
  ] as any);
});

describe("POST /api/auth/register", () => {
  it("legitimate path: a granted email gets a CUSTOMER login in the grant's workspace", async () => {
    const email = `new@${D}`;
    await grant(email, String(CLIENT_WS));
    const r = await register({ email, password: PW, firstName: "New", lastName: "Person" });
    expect(r.status).toBe(200);
    const u: any = await col("users").findOne({ email });
    expect(String(u.workspaceId)).toBe(String(CLIENT_WS));
    expect(u.roles).toEqual(["CUSTOMER"]);
  });

  it("legitimate path: the body may repeat the grant's own workspace", async () => {
    const email = `same@${D}`;
    await grant(email, String(CLIENT_WS));
    const r = await register({ email, password: PW, workspaceId: String(CLIENT_WS) });
    expect(r.status).toBe(200);
    expect(String(((await col("users").findOne({ email })) as any).workspaceId)).toBe(String(CLIENT_WS));
  });

  it("tampering: another workspace in the body is refused, nothing created", async () => {
    const email = `tamper@${D}`;
    await grant(email, String(CLIENT_WS));
    const r = await register({ email, password: PW, workspaceId: String(OTHER_WS) });
    expect(r.status).toBe(403);
    expect(r.body.code).toBe("WORKSPACE_MISMATCH");
    expect(await userCount(email)).toBe(0);
  });

  it("HOUSE id in the body is refused", async () => {
    const email = `house-body@${D}`;
    await grant(email, String(CLIENT_WS));
    const r = await register({ email, password: PW, workspaceId: REGISTER_HOUSE_WORKSPACE_ID });
    expect(r.status).toBe(403);
    expect(await userCount(email)).toBe(0);
  });

  it("a grant on the HOUSE workspace is never turned into a login here", async () => {
    const email = `house-grant@${D}`;
    await grant(email, REGISTER_HOUSE_WORKSPACE_ID);
    for (const body of [{ email, password: PW }, { email, password: PW, workspaceId: REGISTER_HOUSE_WORKSPACE_ID }]) {
      const r = await register(body);
      expect(r.status).toBe(403);
    }
    expect(await userCount(email)).toBe(0);
  });

  it("no permission row → refused (any workspace in the body changes nothing)", async () => {
    const email = `nogrant@${D}`;
    for (const body of [{ email, password: PW }, { email, password: PW, workspaceId: String(CLIENT_WS) }]) {
      expect((await register(body)).status).toBe(403);
    }
    expect(await userCount(email)).toBe(0);
  });

  it("a revoked permission row → refused", async () => {
    const email = `revoked@${D}`;
    await grant(email, String(CLIENT_WS), "revoked");
    expect((await register({ email, password: PW })).status).toBe(403);
    expect(await userCount(email)).toBe(0);
  });

  it("no hard-coded email bypass: the former SuperAdmin emails need a grant like anyone else", async () => {
    for (const email of ["admin@plumtrips.com", "imran.ali@plumtrips.com"]) {
      const r = await register({ email, password: PW, workspaceId: REGISTER_HOUSE_WORKSPACE_ID });
      expect(r.status).toBe(403);
      expect(await userCount(email)).toBe(0);
    }
  });

  it("a Plumtrips staff email domain is refused even with a valid client grant (no HOUSE by domain)", async () => {
    for (const email of ["someone@plumtrips.com", "someone@HelloViza.com"]) {
      await grant(email.toLowerCase(), String(CLIENT_WS));
      const r = await register({ email, password: PW, workspaceId: String(CLIENT_WS) });
      expect(r.status).toBe(403);
      expect(await userCount(email.toLowerCase())).toBe(0);
    }
  });

  it("a grant whose workspace doesn't exist (e.g. 'global') → refused", async () => {
    for (const [i, ws] of ["global", String(oid())].entries()) {
      const email = `ghost${i}@${D}`;
      await grant(email, ws);
      expect((await register({ email, password: PW })).status).toBe(403);
      expect(await userCount(email)).toBe(0);
    }
  });

  it("an email that already has an account → 400, nothing changed", async () => {
    const email = `exists@${D}`;
    await grant(email, String(CLIENT_WS));
    await col("users").insertOne({ email, roles: ["CUSTOMER"], workspaceId: CLIENT_WS } as any);
    expect((await register({ email, password: PW })).status).toBe(400);
    expect(await userCount(email)).toBe(1);
  });

  it("missing email or password → 400", async () => {
    expect((await register({ email: `x@${D}` })).status).toBe(400);
    expect((await register({ password: PW })).status).toBe(400);
  });
});
