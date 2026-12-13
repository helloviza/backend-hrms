// Chat: who you can start a conversation with, and who can post in one
// (security fix 2026-12-13).
//
// POST /api/chat/conversations accepted any user id, from any company, as a
// participant. Now every other participant must be someone GET /api/chat/users
// shows the caller: an active user of the caller's own workspace (a client
// login therefore only its own company; house staff as before), and nobody
// for a client login sitting in the Plumtrips HOUSE workspace.
// Posting to / reading a conversation already required being a participant in
// the caller's workspace — pinned here so it stays that way.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import express from "express";
import request from "supertest";

process.env.MONGO_URI ||= "mongodb://127.0.0.1:27017/chat-participants-test";
process.env.JWT_SECRET ||= "test-secret";
process.env.JWT_REFRESH_SECRET ||= "test-refresh-secret";
process.env.FRONTEND_ORIGIN ||= "http://localhost:5173";
process.env.S3_BUCKET ||= "test-bucket";
process.env.GEMINI_API_KEY ||= "test-gemini-key";

const HOUSE = "69679a7628330a58d29f2254";
const WS_A = "66e0000000000000000000aa";
const WS_B = "66e0000000000000000000bb";

const ids = vi.hoisted(() => ({
  staff1: "66e000000000000000000001",
  staff2: "66e000000000000000000002",
  staff3: "66e000000000000000000003",
  a1: "66e000000000000000000011", // client A, leader
  a2: "66e000000000000000000012", // client A, requester
  aGone: "66e000000000000000000013", // client A, inactive
  b1: "66e000000000000000000021", // client B
  houseCustomer: "66e000000000000000000031", // customer-role login resolved into HOUSE
}));
type Caller = keyof typeof ids;

const who = vi.hoisted(() => {
  const H = "69679a7628330a58d29f2254";
  const A = "66e0000000000000000000aa";
  const B = "66e0000000000000000000bb";
  return {
    current: "staff1" as string,
    table: {
      staff1: { roles: ["EMPLOYEE"], ws: H },
      staff2: { roles: ["MANAGER"], ws: H },
      staff3: { roles: ["EMPLOYEE"], ws: H },
      a1: { roles: ["CUSTOMER", "WORKSPACE_LEADER"], ws: A },
      a2: { roles: ["CUSTOMER", "REQUESTER"], ws: A },
      aGone: { roles: ["CUSTOMER", "REQUESTER"], ws: A },
      b1: { roles: ["CUSTOMER", "WORKSPACE_LEADER"], ws: B },
      houseCustomer: { roles: ["CUSTOMER", "WORKSPACE_LEADER"], ws: H },
    } as Record<string, { roles: string[]; ws: string }>,
  };
});

vi.mock("../middleware/auth.js", () => {
  const inject = (req: any, _res: any, next: any) => {
    const id = (ids as any)[who.current];
    req.user = { id, _id: id, sub: id, roles: who.table[who.current].roles, email: `${who.current}@test.local` };
    next();
  };
  return { requireAuth: inject, default: inject };
});
vi.mock("../middleware/requireWorkspace.js", async (importOriginal) => {
  const orig: any = await importOriginal();
  return {
    ...orig,
    requireWorkspace: (req: any, _res: any, next: any) => {
      const ws = who.table[who.current].ws;
      req.workspaceId = ws;
      req.workspaceObjectId = new mongoose.Types.ObjectId(ws);
      next();
    },
  };
});

const { default: User } = await import("../models/User.js");
const { default: Conversation } = await import("../models/Conversation.js");
const { default: Message } = await import("../models/Message.js");
const { default: chatRouter } = await import("./chat.js");

let mongod: MongoMemoryServer;
const oid = (s: string) => new mongoose.Types.ObjectId(s);

const as = (c: Caller) => {
  who.current = c;
  const a = express();
  a.use(express.json());
  a.use("/api/chat", chatRouter);
  return request(a);
};
const startDirect = (c: Caller, other: string) =>
  as(c).post("/api/chat/conversations").send({ type: "direct", participantIds: [other] });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  const u = (id: string, name: string, ws: string, roles: string[], status = "ACTIVE") => ({
    _id: oid(id), name, email: `${name.toLowerCase().replace(/\s+/g, ".")}@test.local`, roles,
    workspaceId: oid(ws), passwordHash: "x", status,
  });
  await User.collection.insertMany([
    u(ids.staff1, "Sam Staff", HOUSE, ["EMPLOYEE"]),
    u(ids.staff2, "Mia Manager", HOUSE, ["MANAGER"]),
    u(ids.staff3, "Ola Other", HOUSE, ["EMPLOYEE"]),
    u(ids.a1, "Ann Alpha", WS_A, ["CUSTOMER", "WORKSPACE_LEADER"]),
    u(ids.a2, "Abe Alpha", WS_A, ["CUSTOMER", "REQUESTER"]),
    u(ids.aGone, "Ada Gone", WS_A, ["CUSTOMER", "REQUESTER"], "INACTIVE"),
    u(ids.b1, "Ben Beta", WS_B, ["CUSTOMER", "WORKSPACE_LEADER"]),
    u(ids.houseCustomer, "Hal House", HOUSE, ["CUSTOMER", "WORKSPACE_LEADER"]),
  ] as any[]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("POST /api/chat/conversations: participants", () => {
  it("house staff can still start a direct chat with a colleague, and reopening returns the same one", async () => {
    const r = await startDirect("staff1", ids.staff2);
    expect(r.status).toBe(200);
    expect(r.body.conversation.participants.map(String).sort()).toEqual([ids.staff1, ids.staff2].sort());
    const again = await startDirect("staff1", ids.staff2);
    expect(again.status).toBe(200);
    expect(again.body.existing).toBe(true);
    expect(String(again.body.conversation._id)).toBe(String(r.body.conversation._id));
  });

  it("a client login can chat with a colleague in its own company", async () => {
    const r = await startDirect("a1", ids.a2);
    expect(r.status).toBe(200);
    expect(String(r.body.conversation.workspaceId)).toBe(WS_A);
  });

  it("cross-company direct chats are refused and nothing is created", async () => {
    const before = await Conversation.countDocuments({});
    for (const [caller, target] of [
      ["a1", ids.b1], // client A → client B
      ["a1", ids.staff1], // client → house staff
      ["staff1", ids.a1], // house staff → a client user (not in the house workspace)
      ["b1", ids.a2],
    ] as [Caller, string][]) {
      const r = await startDirect(caller, target);
      expect(r.status, `${caller} → ${target}`).toBe(403);
      expect(r.body.code).toBe("CHAT_PARTICIPANT_NOT_ALLOWED");
    }
    expect(await Conversation.countDocuments({})).toBe(before);
  });

  it("a group with one outsider among colleagues is refused", async () => {
    const r = await as("a1").post("/api/chat/conversations").send({ type: "group", name: "Trip", participantIds: [ids.a2, ids.b1] });
    expect(r.status).toBe(403);
  });

  it("inactive users, unknown ids and non-ids are refused; an empty or self-only list is a 400", async () => {
    expect((await startDirect("a1", ids.aGone)).status).toBe(403);
    expect((await startDirect("a1", new mongoose.Types.ObjectId().toString())).status).toBe(403);
    expect((await startDirect("a1", "not-an-id")).status).toBe(403);
    expect((await startDirect("a1", ids.a1)).status).toBe(400);
    expect((await as("a1").post("/api/chat/conversations").send({ type: "direct" })).status).toBe(400);
  });

  it("a client login inside the house workspace can't start a chat with staff", async () => {
    const r = await startDirect("houseCustomer", ids.staff1);
    expect(r.status).toBe(403);
    expect((await as("houseCustomer").get("/api/chat/users")).status).toBe(403);
  });
});

describe("posting to and reading a conversation the caller isn't part of", () => {
  it("only participants in the caller's own workspace can post or read", async () => {
    const conv = (await startDirect("staff1", ids.staff3)).body.conversation;
    const id = String(conv._id);

    const ok = await as("staff3").post(`/api/chat/conversations/${id}/messages`).send({ text: "hello" });
    expect(ok.status).toBe(200);

    // Same workspace, not a participant.
    expect((await as("staff2").post(`/api/chat/conversations/${id}/messages`).send({ text: "hi" })).status).toBe(404);
    expect((await as("staff2").get(`/api/chat/conversations/${id}/messages`)).status).toBe(404);
    // Another company, not a participant.
    expect((await as("b1").post(`/api/chat/conversations/${id}/messages`).send({ text: "hi" })).status).toBe(404);
    expect((await as("b1").get(`/api/chat/conversations/${id}/messages`)).status).toBe(404);

    expect(await Message.countDocuments({ conversationId: id })).toBe(1);
  });
});
