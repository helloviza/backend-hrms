// apps/backend/src/services/bookingEmails/relationshipManager.test.ts
//
// The "Your Relationship Manager" line in the ticket email's support card comes
// from the company's Customer.accountTeam.accountManager (send.ts
// relationshipManagerOf): saved name / email / phone; a saved userId fills a
// missing name or email; no manager → null (no line).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";

const { relationshipManagerOf } = await import("./send.js");

let mongod: MongoMemoryServer;
beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("booking-email-rm-test"));
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

const customers = () => mongoose.connection.db!.collection("customers");
const users = () => mongoose.connection.db!.collection("users");

describe("relationshipManagerOf", () => {
  it("the saved account manager", async () => {
    const _id = new mongoose.Types.ObjectId();
    await customers().insertOne({ _id, accountTeam: { accountManager: { name: "Priya Menon", email: "priya@plumtrips.example", phone: "+91 98000 00000" } } });
    expect(await relationshipManagerOf(_id)).toEqual({ name: "Priya Menon", email: "priya@plumtrips.example", phone: "+91 98000 00000" });
  });

  it("a userId fills a missing name / email from the User; phone stays as saved (empty)", async () => {
    const uid = new mongoose.Types.ObjectId();
    await users().insertOne({ _id: uid, firstName: "Rahul", lastName: "Verma", email: "rahul@plumtrips.example" });
    const _id = new mongoose.Types.ObjectId();
    await customers().insertOne({ _id, accountTeam: { accountManager: { userId: uid } } });
    expect(await relationshipManagerOf(_id)).toEqual({ name: "Rahul Verma", email: "rahul@plumtrips.example", phone: "" });
  });

  it("no account manager, no company, or a bad id → null", async () => {
    const _id = new mongoose.Types.ObjectId();
    await customers().insertOne({ _id, accountTeam: { escalationManager: { name: "Not the RM" } } });
    expect(await relationshipManagerOf(_id)).toBeNull();
    expect(await relationshipManagerOf(new mongoose.Types.ObjectId())).toBeNull();
    expect(await relationshipManagerOf("not-an-id")).toBeNull();
    expect(await relationshipManagerOf("")).toBeNull();
  });
});
