// apps/backend/src/routes/auth.visibleNavGroups.test.ts
//
// User.visibleNavGroups must reach the session user on every path the
// frontend hydrates from: /auth/login, /auth/refresh and /auth/me. Runs the
// real auth router on in-memory Mongo.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import jwt from "jsonwebtoken";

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

const { default: authRouter } = await import("./auth.js");
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/api/auth", authRouter);

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const HOUSE = new mongoose.Types.ObjectId("69679a7628330a58d29f2254");
const PLUMBOX = new mongoose.Types.ObjectId();
const PLAIN = new mongoose.Types.ObjectId();
const LIST = ["travelAnalytics", "travelbox", "spendbox", "helloviza"];

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("auth-visible-nav-groups-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await col("customerworkspaces").insertOne({ _id: HOUSE, name: "Plumtrips", status: "ACTIVE" } as any);
  const sa = { roles: ["SUPERADMIN"], hrmsAccessRole: "SUPERADMIN", status: "ACTIVE", passwordHash: "x", workspaceId: HOUSE };
  await col("users").insertMany([
    { _id: PLUMBOX, email: "plumbox@plumtrips.com", firstName: "Plumbox", lastName: "Demo", visibleNavGroups: LIST, ...sa },
    { _id: PLAIN, email: "admin@plumtrips.com", firstName: "Admin", lastName: "User", ...sa },
  ] as any[]);
});

async function refresh(id: mongoose.Types.ObjectId) {
  const token = jwt.sign({ sub: String(id) }, process.env.JWT_REFRESH_SECRET!, { expiresIn: "1h" });
  const res = await request(app).post("/api/auth/refresh").set("Cookie", [`refreshToken=${token}`]);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

describe("visibleNavGroups on the session user", () => {
  it("/auth/refresh carries it", async () => {
    const body = await refresh(PLUMBOX);
    expect(body.user?.visibleNavGroups).toEqual(LIST);
  });

  it("/auth/me carries it (the Header re-hydrates from /me)", async () => {
    const { accessToken } = await refresh(PLUMBOX);
    const me = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${accessToken}`);
    expect(me.status, JSON.stringify(me.body)).toBe(200);
    expect(me.body.user?.visibleNavGroups).toEqual(LIST);
  });

  it("a user without the field gets none on /auth/me", async () => {
    const { accessToken } = await refresh(PLAIN);
    const me = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.user?.visibleNavGroups ?? null).toBeNull();
  });
});
