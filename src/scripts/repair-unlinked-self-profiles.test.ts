// apps/backend/src/scripts/repair-unlinked-self-profiles.test.ts
//
// The §27 repair on a database shaped like the 2026-12-06 prod findings:
// a StatusNeo-like company whose Workspace Leader made an unlinked, emailless
// profile for himself (ST-012 while his member id is ST-001), an SBT company
// whose TRAVEL- profiles match logins by email, a demo workspace and a CSTEP
// workspace (left alone), and the edge cases (id used elsewhere, id held,
// two candidates for one login, two logins for one email).
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { runRepair } from "./repair-unlinked-self-profiles.js";

const DB = "repair_self_qc";
let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const oid = () => new mongoose.Types.ObjectId();
const quiet = () => {
  const lines: string[] = [];
  return { log: (l: string) => lines.push(l), lines };
};

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri(DB), { autoIndex: false });
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

type Co = { cust: string; ws: mongoose.Types.ObjectId };
async function company(name: string, extra: any = {}): Promise<Co> {
  const cust = String(oid());
  const ws = oid();
  await col("customerworkspaces").insertOne({ _id: ws, customerId: cust, companyName: name, isDemo: !!extra.demo, config: { features: { cstepEnabled: !!extra.cstep } } } as any);
  return { cust, ws };
}
async function login(co: Co, email: string, role: string, travelerId = "") {
  const _id = oid();
  await col("users").insertOne({ _id, email, customerId: co.cust, workspaceId: co.ws, status: "ACTIVE" } as any);
  await col("customermembers").insertOne({ _id: oid(), customerId: co.cust, email, role, isActive: true, travelerId } as any);
  return _id;
}
const profile = async (co: Co, extra: any) => {
  const _id = oid();
  await col("travellerprofiles").insertOne({ _id, workspaceId: co.ws, firstName: "F", lastName: "L", isActive: true, source: "MANUAL", ...extra } as any);
  return _id;
};
const get = (id: any) => col("travellerprofiles").findOne({ _id: id }) as Promise<any>;

let SN: Co, SBT: Co, DEMO: Co, CSTEP: Co;
let bharat: mongoose.Types.ObjectId, st012: mongoose.Types.ObjectId;
let t4: mongoose.Types.ObjectId, t4Login: mongoose.Types.ObjectId;

beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  SN = await company("StatusNeo");
  bharat = await login(SN, "wl@sn.qc", "WORKSPACE_LEADER", "ST-001");
  const req = await login(SN, "rq@sn.qc", "REQUESTER", "ST-004");
  await profile(SN, { travelerId: "ST-004", email: "rq@sn.qc", claimedBy: req, createdBy: req });
  // Bharat shape: made by the WL for himself, no email, own fresh id, unlinked.
  st012 = await profile(SN, { travelerId: "ST-012", createdBy: bharat });
  // A colleague the WL added (not himself, other email): never his.
  await profile(SN, { travelerId: "ST-013", email: "guest@else.qc", createdBy: bharat });

  SBT = await company("SBT Travel");
  t4Login = await login(SBT, "a@sbt.qc", "REQUESTER", "");
  t4 = await profile(SBT, { travelerId: "TRAVEL-004", email: "a@sbt.qc", createdBy: oid() });

  DEMO = await company("StatusNeo Demo", { demo: true });
  const d = await login(DEMO, "d@demo.qc", "REQUESTER", "SDDD-001");
  await profile(DEMO, { travelerId: "SDDD-001", email: "d@demo.qc", createdBy: d });

  CSTEP = await company("Cstep Co", { cstep: true });
  const c = await login(CSTEP, "c@cstep.qc", "REQUESTER", "");
  await profile(CSTEP, { travelerId: "E100", email: "c@cstep.qc", createdBy: c });
}, 60_000);

describe("dry run", () => {
  it("lists the Bharat case (link + email + ST-001) and the exact-email link, skips demo and CSTEP, writes nothing", async () => {
    const before = JSON.stringify(await col("travellerprofiles").find({}).sort({ _id: 1 }).toArray());
    const q = quiet();
    const r: any = await runRepair({ apply: false, expectDb: DB }, q.log);
    expect(r.applied).toBe(false);
    const byProfile = new Map(r.plan.changes.map((c: any) => [c.profileId, c]));
    expect(byProfile.get(String(st012))).toMatchObject({ kind: "S", fromId: "ST-012", toId: "ST-001", fillEmail: "wl@sn.qc", role: "WORKSPACE_LEADER", usage: [] });
    expect(byProfile.get(String(t4))).toMatchObject({ kind: "E", fromId: "TRAVEL-004", toId: "TRAVEL-004", fillMemberId: expect.any(String) });
    expect(r.plan.changes).toHaveLength(2);
    expect(r.plan.skipped.map((s: any) => s.company).sort()).toEqual(["Cstep Co", "StatusNeo Demo"]);
    expect(q.lines.join("\n")).toMatch(/ST-012 used in: nothing found/);
    expect(JSON.stringify(await col("travellerprofiles").find({}).sort({ _id: 1 }).toArray())).toBe(before);
  });

  it("refuses the wrong database", async () => {
    const r: any = await runRepair({ apply: false, expectDb: "Plumtrips_hrms" }, quiet().log);
    expect(r.error).toBe("wrong database");
  });
});

describe("apply", () => {
  it("repairs the Bharat case and the exact-email link, with a backup; a second run finds nothing", async () => {
    const plan: any = (await runRepair({ apply: false, expectDb: DB }, quiet().log)).plan;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "repair-self-"));
    const r: any = await runRepair({ apply: true, confirm: plan.planId, expectDb: DB, backupDir: dir }, quiet().log);
    expect(r.results.every((x: any) => x.ok)).toBe(true);

    const p = await get(st012);
    expect(p).toMatchObject({ travelerId: "ST-001", email: "wl@sn.qc" });
    expect(String(p.claimedBy)).toBe(String(bharat));
    const snMember: any = await col("customermembers").findOne({ email: "wl@sn.qc" });
    expect(String(p.linkedMemberId)).toBe(String(snMember._id));
    expect(snMember.travelerId).toBe("ST-001");

    const s = await get(t4);
    expect(String(s.claimedBy)).toBe(String(t4Login));
    expect(s.travelerId).toBe("TRAVEL-004");
    expect(((await col("customermembers").findOne({ email: "a@sbt.qc" })) as any).travelerId).toBe("TRAVEL-004");

    // Untouched: the colleague's profile, demo, CSTEP.
    expect((await col("travellerprofiles").findOne({ travelerId: "ST-013" }) as any).claimedBy).toBeUndefined();
    expect((await col("travellerprofiles").findOne({ travelerId: "SDDD-001" }) as any).claimedBy).toBeUndefined();
    expect((await col("travellerprofiles").findOne({ travelerId: "E100" }) as any).claimedBy).toBeUndefined();

    const backup = JSON.parse(fs.readFileSync(path.join(dir, "travellerprofiles.json"), "utf8"));
    expect(backup.map((b: any) => b.travelerId).sort()).toEqual(["ST-012", "TRAVEL-004"]);

    const again: any = await runRepair({ apply: false, expectDb: DB }, quiet().log);
    expect(again.plan.changes).toEqual([]);
  });

  it("a plan id from before a change is refused", async () => {
    const plan: any = (await runRepair({ apply: false, expectDb: DB }, quiet().log)).plan;
    await profile(SBT, { travelerId: "TRAVEL-005", email: "b@sbt.qc" });
    await login(SBT, "b@sbt.qc", "REQUESTER");
    const r: any = await runRepair({ apply: true, confirm: plan.planId, expectDb: DB }, quiet().log);
    expect(r.error).toBe("plan changed");
    expect((await get(st012)).claimedBy).toBeUndefined();
  });
});

describe("ST-012 used anywhere: keep the id, only link", () => {
  it("an approval request carrying ST-012 keeps it; listed with where", async () => {
    await col("approvalrequests").insertOne({ workspaceId: SN.ws, cartItems: [{ meta: { travellers: [{ travelerId: "ST-012" }] } }] } as any);
    const q = quiet();
    const plan: any = (await runRepair({ apply: false, expectDb: DB }, q.log)).plan;
    const c = plan.changes.find((x: any) => x.profileId === String(st012));
    expect(c).toMatchObject({ fromId: "ST-012", toId: "ST-012", keptBecause: "ST-012 is used elsewhere", usage: [{ collection: "approvalrequests", count: 1 }] });
    expect(q.lines.join("\n")).toMatch(/ST-012 used in approvalrequests: 1/);
    await runRepair({ apply: true, confirm: plan.planId, expectDb: DB, backupDir: fs.mkdtempSync(path.join(os.tmpdir(), "repair-self-")) }, quiet().log);
    const p = await get(st012);
    expect(p.travelerId).toBe("ST-012");
    expect(String(p.claimedBy)).toBe(String(bharat));
  });

  it("ST-001 held by another profile: link only", async () => {
    await profile(SN, { travelerId: "ST-001", email: "old@sn.qc" });
    const plan: any = (await runRepair({ apply: false, expectDb: DB }, quiet().log)).plan;
    expect(plan.changes.find((x: any) => x.profileId === String(st012))).toMatchObject({ toId: "ST-012" });
  });
});

describe("ambiguous: nothing linked", () => {
  it("two self-made profiles for one login", async () => {
    await profile(SN, { travelerId: "ST-014", createdBy: bharat });
    const plan: any = (await runRepair({ apply: false, expectDb: DB }, quiet().log)).plan;
    expect(plan.changes.find((x: any) => x.loginId === String(bharat))).toBeUndefined();
    expect(plan.skipped.some((s: any) => /2 unlinked profiles \(ST-012, ST-014\)/.test(s.why))).toBe(true);
  });

  it("a login that already claims a profile is left alone", async () => {
    await profile(SN, { travelerId: "ST-020", email: "wl@sn.qc", claimedBy: bharat });
    const plan: any = (await runRepair({ apply: false, expectDb: DB }, quiet().log)).plan;
    expect(plan.changes.find((x: any) => x.profileId === String(st012))).toBeUndefined();
  });

  it("two logins with the profile's email", async () => {
    await col("users").insertOne({ _id: oid(), officialEmail: "a@sbt.qc", email: "a2@sbt.qc", customerId: SBT.cust, status: "ACTIVE" } as any);
    const plan: any = (await runRepair({ apply: false, expectDb: DB }, quiet().log)).plan;
    expect(plan.changes.find((x: any) => x.profileId === String(t4))).toBeUndefined();
    expect(plan.skipped.some((s: any) => /2 logins have its email/.test(s.why))).toBe(true);
  });

  it("a disabled login is never linked", async () => {
    await col("users").updateOne({ _id: t4Login }, { $set: { status: "DISABLED" } });
    const plan: any = (await runRepair({ apply: false, expectDb: DB }, quiet().log)).plan;
    expect(plan.changes.find((x: any) => x.profileId === String(t4))).toBeUndefined();
  });
});
