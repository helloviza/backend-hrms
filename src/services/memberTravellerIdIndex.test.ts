// apps/backend/src/services/memberTravellerIdIndex.test.ts
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import CustomerMember from "../models/CustomerMember.js";
import { migrateMemberTravellerIdIndex, MEMBER_TRAVELLER_ID_INDEX } from "./memberTravellerIdIndex.js";

let mongod: MongoMemoryServer;
const coll = () => CustomerMember.collection;
const names = async () => (await coll().indexes()).map((i: any) => i.name).sort();
const row = (customerId: string, email: string, travelerId: string) => ({ customerId, email, role: "REQUESTER", isActive: true, travelerId });

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("member_index_qc"), { autoIndex: false });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  // prod today: a plain (non-unique) travelerId_1 index
  await coll().createIndex({ customerId: 1, email: 1 }, { unique: true });
  await coll().createIndex({ travelerId: 1 }, { name: "travelerId_1" });
});

describe("member traveller-id index migration", () => {
  it("dry run and apply refuse while a company has two members on one id, and list them", async () => {
    await coll().insertMany([row("c1", "a@x.qc", "AB-001"), row("c1", "b@x.qc", "AB-001"), row("c2", "c@x.qc", "AB-001")]);
    for (const dry of [true, false]) {
      const r = await migrateMemberTravellerIdIndex(dry);
      expect(r.state).toBe("refused-duplicates");
      expect(r.duplicates).toEqual([{ customerId: "c1", company: "(unknown)", travelerId: "AB-001", count: 2 }]);
    }
    expect(await names()).toEqual(["_id_", "customerId_1_email_1", "travelerId_1"]);
  });

  it("dry run changes nothing; apply builds the per-company partial index and drops travelerId_1; again is a no-op", async () => {
    // the same id in two companies, and many blanks in one: all allowed
    await coll().insertMany([row("c1", "a@x.qc", "AB-001"), row("c2", "c@x.qc", "AB-001"), row("c1", "d@x.qc", ""), row("c1", "e@x.qc", "")]);
    expect((await migrateMemberTravellerIdIndex(true)).state).toBe("would-migrate");
    expect(await names()).toEqual(["_id_", "customerId_1_email_1", "travelerId_1"]);

    const r = await migrateMemberTravellerIdIndex(false);
    expect(r.state).toBe("migrated");
    const idx: any = (await coll().indexes()).find((i: any) => i.name === MEMBER_TRAVELLER_ID_INDEX);
    expect(idx).toMatchObject({ key: { customerId: 1, travelerId: 1 }, unique: true, partialFilterExpression: { travelerId: { $gt: "" } } });
    expect(await names()).not.toContain("travelerId_1");
    expect((await migrateMemberTravellerIdIndex(false)).state).toBe("already-done");

    // enforced: a second AB-001 in c1 is refused, blanks and other companies are not
    await expect(coll().insertOne(row("c1", "f@x.qc", "AB-001"))).rejects.toMatchObject({ code: 11000 });
    await coll().insertOne(row("c1", "g@x.qc", ""));
    await coll().insertOne(row("c3", "h@x.qc", "AB-001"));
  });
});
