// apps/backend/src/utils/travelerId.test.ts
//
// One atomic number series per company, one id per person
// (docs/audits/request-workflow-audit.md §22.9). Real models on an in-memory
// Mongo; nothing stubbed.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import CustomerMember from "../models/CustomerMember.js";
import TravellerProfile from "../models/TravellerProfile.js";
import Counter from "../models/Counter.js";
import {
  TravellerIdError,
  assignNewProfileTravellerId,
  ensureMemberTravellerId,
  highestTravellerNumberInUse,
  resolveTravellerId,
  travellerIdCounterKey,
  travellerIdPrefix,
} from "./travelerId.js";

let mongod: MongoMemoryServer;
const oid = () => new mongoose.Types.ObjectId();
const col = (n: string) => mongoose.connection.collection(n);

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri(), { dbName: "travellerid_unit" });
  await TravellerProfile.init();
  await CustomerMember.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});
beforeEach(async () => {
  for (const n of ["customers", "customerworkspaces", "customermembers", "travellerprofiles", "counters"]) {
    await col(n).deleteMany({});
  }
});

async function company(legalName: string, opts: { cstep?: boolean; workspaceCode?: string } = {}) {
  const customerId = oid();
  const workspaceId = oid();
  await col("customers").insertOne({ _id: customerId, legalName, ...(opts.workspaceCode ? { workspaceCode: opts.workspaceCode } : {}) } as any);
  await col("customerworkspaces").insertOne({
    _id: workspaceId,
    customerId: String(customerId),
    config: { features: { cstepEnabled: opts.cstep === true } },
  } as any);
  return { customerId: String(customerId), workspaceId };
}
const member = (customerId: string, email: string, travelerId = "") =>
  col("customermembers").insertOne({ customerId, email, role: "REQUESTER", isActive: true, travelerId } as any).then((r) => r.insertedId);
const profile = (workspaceId: any, email: string | undefined, travelerId: string) =>
  col("travellerprofiles").insertOne({ workspaceId, firstName: "F", lastName: "L", ...(email ? { email } : {}), travelerId, isActive: true } as any).then((r) => r.insertedId);
const seq = async (customerId: string) => ((await Counter.findById(travellerIdCounterKey(customerId)).lean()) as any)?.seq;

describe("the company prefix fails loudly", () => {
  it("refuses an unknown or invalid company, and one with no name and no code", async () => {
    await expect(travellerIdPrefix("")).rejects.toBeInstanceOf(TravellerIdError);
    await expect(travellerIdPrefix("not-an-id")).rejects.toBeInstanceOf(TravellerIdError);
    await expect(travellerIdPrefix(String(oid()))).rejects.toBeInstanceOf(TravellerIdError);
    const bare = oid();
    await col("customers").insertOne({ _id: bare } as any);
    await expect(travellerIdPrefix(String(bare))).rejects.toThrow(/no name and no workspace code/);
    await expect(assignNewProfileTravellerId({ workspaceId: oid() })).rejects.toBeInstanceOf(TravellerIdError);
  });
  it("uses the workspace code, else the name", async () => {
    const a = await company("StatusNeo Technology Consulting Pvt Ltd");
    const b = await company("Whatever", { workspaceCode: "zz" });
    expect(await travellerIdPrefix(a.customerId)).toBe("ST-");
    expect(await travellerIdPrefix(b.customerId)).toBe("ZZ-");
  });
});

describe("the counter", () => {
  it("is seeded from the highest number across member records AND profiles", async () => {
    const c = await company("StatusNeo Technology Consulting");
    for (let i = 1; i <= 11; i++) await member(c.customerId, `m${i}@x.qc`, `ST-${String(i).padStart(3, "0")}`);
    for (let i = 1; i <= 7; i++) await profile(c.workspaceId, `m${i + 1}@x.qc`, `ST-${String(i).padStart(3, "0")}`);
    await profile(c.workspaceId, undefined, "ST-014"); // a profile ahead of every member
    expect(await highestTravellerNumberInUse(c.customerId, "ST-")).toBe(14);
    expect(await resolveTravellerId({ customerId: c.customerId, target: { kind: "profile" } })).toBe("ST-015");
    expect(await seq(c.customerId)).toBe(15);
  });

  it("$max seeding never lowers a counter that is already further on", async () => {
    const c = await company("Acme Rockets");
    await member(c.customerId, "a@x.qc", "AR-003");
    await col("counters").insertOne({ _id: travellerIdCounterKey(c.customerId), seq: 50 } as any);
    expect(await resolveTravellerId({ customerId: c.customerId, target: { kind: "profile" } })).toBe("AR-051");
  });

  it("skips a number written outside the counter", async () => {
    const c = await company("Acme Rockets");
    await member(c.customerId, "a@x.qc", "AR-001");
    expect(await resolveTravellerId({ customerId: c.customerId, target: { kind: "profile" } })).toBe("AR-002");
    await profile(c.workspaceId, "z@x.qc", "AR-003"); // written by hand, ahead of the counter
    expect(await resolveTravellerId({ customerId: c.customerId, target: { kind: "profile" } })).toBe("AR-004");
  });

  it("20 parallel draws — profiles and members mixed — never share an id", async () => {
    const c = await company("Parallel Works");
    const memberIds = await Promise.all(Array.from({ length: 10 }, (_, i) => member(c.customerId, `p${i}@x.qc`)));
    const out = await Promise.all([
      ...memberIds.map((id) => ensureMemberTravellerId(id)),
      ...Array.from({ length: 10 }, () => resolveTravellerId({ customerId: c.customerId, target: { kind: "profile" } })),
    ]);
    expect(new Set(out).size).toBe(20);
    expect(out.every((id) => /^PW-\d{3}$/.test(id))).toBe(true);
    expect(await seq(c.customerId)).toBe(20);
  });

  it("parallel first use of a brand-new company seeds once and still hands out distinct numbers", async () => {
    const c = await company("Fresh Start");
    await member(c.customerId, "lead@x.qc", "FS-004");
    const out = await Promise.all(Array.from({ length: 8 }, () => resolveTravellerId({ customerId: c.customerId, target: { kind: "profile" } })));
    expect([...out].sort()).toEqual(["FS-005", "FS-006", "FS-007", "FS-008", "FS-009", "FS-010", "FS-011", "FS-012"]);
  });
});

describe("one id per person", () => {
  it("a new profile reuses its member's id, links it, and draws no number", async () => {
    const c = await company("Linked Co");
    const m = await member(c.customerId, "ann@x.qc", "LC-007");
    const r = await assignNewProfileTravellerId({ workspaceId: c.workspaceId, customerId: c.customerId, email: "ANN@x.qc " });
    expect(r).toMatchObject({ travelerId: "LC-007", customerId: c.customerId });
    expect(String(r.linkedMemberId)).toBe(String(m));
    expect(await seq(c.customerId)).toBeUndefined();
  });

  it("a new profile for a member with no id draws one number and writes it on BOTH records", async () => {
    const c = await company("Linked Co");
    await member(c.customerId, "lead@x.qc", "LC-001");
    const m = await member(c.customerId, "bob@x.qc", "");
    const r = await assignNewProfileTravellerId({ workspaceId: c.workspaceId, email: "bob@x.qc" }); // customerId from the workspace
    expect(r.travelerId).toBe("LC-002");
    expect(((await CustomerMember.findById(m).lean()) as any).travelerId).toBe("LC-002");
  });

  it("a member gets the id of an existing profile with the same email", async () => {
    const c = await company("Linked Co");
    await profile(c.workspaceId, "cara@x.qc", "LC-009");
    const m = await member(c.customerId, "cara@x.qc", "");
    expect(await ensureMemberTravellerId(m)).toBe("LC-009");
  });

  it("never reuses an id another person holds (the 3 Dec shape)", async () => {
    const c = await company("Split Co");
    await profile(c.workspaceId, "someone.else@x.qc", "SC-002"); // a profile carrying a different person's number
    const m = await member(c.customerId, "dana@x.qc", "SC-002");
    const r = await assignNewProfileTravellerId({ workspaceId: c.workspaceId, email: "dana@x.qc" });
    expect(r.travelerId).toBe("SC-003");
    expect(String(r.linkedMemberId)).toBe(String(m));
    // and a blank member is not handed a profile id that belongs to someone else
    const e = await member(c.customerId, "eve@x.qc", "");
    await profile(c.workspaceId, "eve@x.qc", "SC-001"); // eve's profile id…
    await member(c.customerId, "frank@x.qc", "SC-001"); // …is also frank's member id
    expect(await ensureMemberTravellerId(e)).toBe("SC-004");
  });

  it("a member that already has an id costs nothing (no draw)", async () => {
    const c = await company("Quiet Co");
    const m = await member(c.customerId, "q@x.qc", "QC-005");
    expect(await ensureMemberTravellerId(m)).toBe("QC-005");
    expect(await seq(c.customerId)).toBeUndefined();
  });
});

describe("CSTEP stays as it is", () => {
  it("CSTEP profiles (employee ids) are not counted and not treated as holders", async () => {
    const c = await company("Center For Study", { cstep: true, workspaceCode: "CSTEP" });
    await profile(c.workspaceId, "x@c.qc", "CSTEP-900");
    const m = await member(c.customerId, "y@c.qc", "");
    expect(await highestTravellerNumberInUse(c.customerId, "CSTEP-")).toBe(0);
    expect(await ensureMemberTravellerId(m, { keepBlankInCstep: true })).toBe("");
    expect(((await CustomerMember.findById(m).lean()) as any).travelerId).toBe("");
    expect(await ensureMemberTravellerId(m)).toBe("CSTEP-001"); // the paths that always minted keep minting
  });
});
