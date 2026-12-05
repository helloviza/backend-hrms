// apps/backend/src/scripts/realign-traveller-ids.test.ts
//
// The realign (docs/audits/request-workflow-audit.md §22.10) on a database
// shaped like the 2026-12-05 prod findings: Inteletek (pair disagrees),
// Peachmint (profile carries another person's id, its own member blank),
// JANMA (profile carries another person's id, no member of its own), Peer
// Trip (blank members), StatusNeo Demo (blank members, SND-/SDDD- profiles),
// Rehan (TRAVEL- profiles — left alone), a CSTEP company (left alone),
// StatusNeo (already aligned) and a member whose company is unknown.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { runRealign } from "./realign-traveller-ids.js";

const DB = "realign_qc";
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
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongod.stop();
});

const C: Record<string, { cust: mongoose.Types.ObjectId; ws: mongoose.Types.ObjectId }> = {};
const pad = (n: number) => String(n).padStart(3, "0");

/** A database shaped like today's prod findings (counts, not people). */
export async function seedProdShape() {
  await mongoose.connection.db!.dropDatabase();
  await col("travellerprofiles").createIndex({ workspaceId: 1, travelerId: 1 }, { unique: true, partialFilterExpression: { travelerId: { $gt: "" } } });
  const company = async (key: string, legalName: string, extra: any = {}) => {
    const cust = oid();
    const ws = oid();
    C[key] = { cust, ws };
    await col("customers").insertOne({ _id: cust, legalName, ...(extra.workspaceCode ? { workspaceCode: extra.workspaceCode } : {}) } as any);
    await col("customerworkspaces").insertOne({
      _id: ws, customerId: String(cust), companyName: legalName, status: "ACTIVE", isDemo: !!extra.demo,
      config: { features: { cstepEnabled: !!extra.cstep } },
    } as any);
    return { cust: String(cust), ws };
  };
  const members = (cust: string, rows: [string, string][]) =>
    col("customermembers").insertMany(rows.map(([email, travelerId]) => ({ _id: oid(), customerId: cust, email, role: "REQUESTER", isActive: true, travelerId })) as any);
  const profile = (ws: any, email: string | null, travelerId: string, extra: any = {}) =>
    col("travellerprofiles").insertOne({ _id: oid(), workspaceId: ws, firstName: "F", lastName: "L", ...(email ? { email } : {}), travelerId, isActive: true, source: "MANUAL", ...extra } as any);
  const memberId = async (cust: string, email: string) => ((await col("customermembers").findOne({ customerId: cust, email })) as any)._id;

  // Inteletek AI (demo): profile of i4 carries i1's id, linked to i4.
  const it = await company("inteletek", "Inteletek AI", { demo: true });
  await members(it.cust, [["i1@it.qc", "IA-001"], ["i2@it.qc", "IA-002"], ["i3@it.qc", "IA-003"], ["i4@it.qc", "IA-004"]]);
  await profile(it.ws, "i4@it.qc", "IA-001", { linkedMemberId: await memberId(it.cust, "i4@it.qc") });

  // Peachmint: b's profile carries a's id, linked to b (blank).
  const pa = await company("peachmint", "Peachmint Advisor");
  await members(pa.cust, [["a@pa.qc", "PA-001"], ["b@pa.qc", ""]]);
  await profile(pa.ws, "b@pa.qc", "PA-001", { linkedMemberId: await memberId(pa.cust, "b@pa.qc") });

  // JANMA: x's profile carries j1's id; x has no member record.
  const jp = await company("janma", "JANMA PRECISION LLP");
  await members(jp.cust, [["j1@jp.qc", "JP-001"]]);
  await profile(jp.ws, "x@jp.qc", "JP-001");

  // Peer Trip: 2 blank members, no profiles.
  const pt = await company("peertrip", "Peer Trip");
  await members(pt.cust, [["p1@pt.qc", "PT-001"], ["p2@pt.qc", ""], ["p3@pt.qc", ""]]);

  // StatusNeo Demo (demo): 9 blank members; SND- seed profiles (7 with those emails) + SDDD- profiles.
  const sd = await company("snDemo", "StatusNeo Demo (demo data)", { demo: true });
  await members(sd.cust, Array.from({ length: 9 }, (_, i) => [`s${i + 1}@sd.qc`, ""] as [string, string]));
  for (let i = 1; i <= 40; i++) await profile(sd.ws, i <= 7 ? `s${i}@sd.qc` : null, `SND-${pad(i)}`, { source: "BULK_IMPORT" });
  for (let i = 1; i <= 3; i++) await profile(sd.ws, null, `SDDD-${pad(i)}`);

  // Rehan: TRAVEL- profiles stay as they are.
  const re = await company("rehan", "Rehan");
  await members(re.cust, [["r1@re.qc", "REHAN-001"], ["r2@re.qc", "REHAN-002"]]);
  for (let i = 1; i <= 6; i++) await profile(re.ws, null, `TRAVEL-${pad(i)}`);

  // CSTEP: blank members and employee-id profiles stay as they are.
  const cs = await company("cstep", "Center For Study", { cstep: true, workspaceCode: "CSTEP" });
  await members(cs.cust, [["c1@cs.qc", "CSTEP-001"], ["c2@cs.qc", "CSTEP-002"], ["c3@cs.qc", ""], ["c4@cs.qc", ""]]);
  await profile(cs.ws, "c9@cs.qc", "CSTEP-001");
  await profile(cs.ws, "c3@cs.qc", "0293");

  // StatusNeo Technology Consulting: aligned, profiles linked.
  const st = await company("statusneo", "StatusNeo Technology Consulting Pvt Ltd");
  await members(st.cust, Array.from({ length: 11 }, (_, i) => [`st${i + 1}@st.qc`, `ST-${pad(i + 1)}`] as [string, string]));
  for (let i = 2; i <= 8; i++) await profile(st.ws, `st${i}@st.qc`, `ST-${pad(i)}`, { linkedMemberId: await memberId(st.cust, `st${i}@st.qc`) });

  // A member whose company is unknown.
  await col("customermembers").insertOne({ customerId: "no-such-company", email: "ghost@x.qc", role: "REQUESTER", isActive: true, travelerId: "" } as any);
}

const prof = async (key: string, email: string) => (await col("travellerprofiles").findOne({ workspaceId: C[key].ws, email })) as any;
const mem = async (key: string, email: string) => (await col("customermembers").findOne({ customerId: String(C[key].cust), email })) as any;
const snapshot = async () =>
  JSON.stringify({
    p: await col("travellerprofiles").find({}).sort({ _id: 1 }).toArray(),
    m: await col("customermembers").find({}).sort({ _id: 1 }).toArray(),
    c: await col("counters").find({}).toArray(),
  });

describe("realign traveller ids", () => {
  let backupDir: string;
  beforeEach(async () => {
    await seedProdShape();
    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), "realign-"));
  });

  it("refuses the wrong database", async () => {
    const q = quiet();
    expect((await runRealign({ apply: false, expectDb: "Plumtrips_hrms" }, q.log)).error).toBe("wrong database");
  });

  it("dry run: writes nothing, lists every change, same plan id twice", async () => {
    const before = await snapshot();
    const q = quiet();
    const r: any = await runRealign({ apply: false, expectDb: DB }, q.log);
    expect(await snapshot()).toBe(before);
    const again: any = await runRealign({ apply: false, expectDb: DB }, quiet().log);
    expect(again.plan.planId).toBe(r.plan.planId);

    const ch = r.plan.changes;
    const of = (company: RegExp) => ch.filter((c: any) => company.test(c.company));
    expect(of(/Inteletek/)).toEqual([expect.objectContaining({ kind: "profile", from: "IA-001", to: "IA-004" })]);
    expect(of(/Peachmint/).map((c: any) => [c.kind, c.from, c.preview])).toEqual([["profile", "PA-001", "PA-002"], ["member", "", "PA-002"]]);
    expect(of(/JANMA/).map((c: any) => [c.kind, c.from, c.preview])).toEqual([["profile", "JP-001", "JP-002"]]);
    expect(of(/Peer Trip/).map((c: any) => c.preview)).toEqual(["PT-002", "PT-003"]);
    const demo = of(/StatusNeo Demo/);
    expect(demo.filter((c: any) => c.kind === "member").map((c: any) => c.preview)).toEqual([
      "SND-001", "SND-002", "SND-003", "SND-004", "SND-005", "SND-006", "SND-007", "SDDD-004", "SDDD-005",
    ]);
    expect(of(/^Rehan$/)).toEqual([]);
    expect(of(/Center For Study/)).toEqual([]);
    expect(of(/StatusNeo Technology/)).toEqual([]);
    expect(r.plan.skipped.map((s: any) => s.why)).toEqual(
      expect.arrayContaining([expect.stringMatching(/CSTEP/), expect.stringMatching(/company unknown.*1 blank member/)]),
    );
    // every profile id that moves is checked for use
    for (const c of ch.filter((x: any) => x.kind === "profile" && x.to !== x.from)) expect(c.usage).toEqual([]);
    expect(q.lines.join("\n")).toMatch(/workspace \| record \| old \| new/);
  });

  it("apply: needs the plan id, backs up first, then writes exactly the plan; a second run finds nothing", async () => {
    const dry: any = await runRealign({ apply: false, expectDb: DB }, quiet().log);
    expect((await runRealign({ apply: true, confirm: "nope", expectDb: DB, backupDir }, quiet().log)).error).toBe("plan changed");

    const untouched = {
      rehan: await col("travellerprofiles").find({ workspaceId: C.rehan.ws }).toArray(),
      cstepP: await col("travellerprofiles").find({ workspaceId: C.cstep.ws }).toArray(),
      cstepM: await col("customermembers").find({ customerId: String(C.cstep.cust) }).toArray(),
      setMembers: await col("customermembers").find({ travelerId: { $gt: "" } }).toArray(),
    };
    const q = quiet();
    const r: any = await runRealign({ apply: true, confirm: dry.plan.planId, expectDb: DB, backupDir }, q.log);
    expect(r.applied).toBe(true);
    expect(r.results.every((x: any) => x.ok)).toBe(true);
    for (const f of ["travellerprofiles.json", "customermembers.json", "counters.json", "plan.json"]) expect(fs.existsSync(path.join(backupDir, f))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(backupDir, "customermembers.json"), "utf8"))).toHaveLength(12); // Peachmint 1 + Peer Trip 2 + Demo 9

    expect((await prof("inteletek", "i4@it.qc")).travelerId).toBe("IA-004");
    const pb = await prof("peachmint", "b@pa.qc");
    expect(pb.travelerId).toBe("PA-002");
    expect((await mem("peachmint", "b@pa.qc")).travelerId).toBe("PA-002");
    expect(String(pb.linkedMemberId)).toBe(String((await mem("peachmint", "b@pa.qc"))._id));
    expect((await prof("janma", "x@jp.qc")).travelerId).toBe("JP-002");
    expect([(await mem("peertrip", "p2@pt.qc")).travelerId, (await mem("peertrip", "p3@pt.qc")).travelerId]).toEqual(["PT-002", "PT-003"]);
    expect((await mem("snDemo", "s7@sd.qc")).travelerId).toBe("SND-007");
    expect((await mem("snDemo", "s9@sd.qc")).travelerId).toBe("SDDD-005");

    // never touched: Rehan, CSTEP, and every member id that was already set
    expect(await col("travellerprofiles").find({ workspaceId: C.rehan.ws }).toArray()).toEqual(untouched.rehan);
    expect(await col("travellerprofiles").find({ workspaceId: C.cstep.ws }).toArray()).toEqual(untouched.cstepP);
    expect(await col("customermembers").find({ customerId: String(C.cstep.cust) }).toArray()).toEqual(untouched.cstepM);
    for (const m of untouched.setMembers) expect(((await col("customermembers").findOne({ _id: m._id })) as any).travelerId).toBe(m.travelerId);
    // no temporary value left behind, and the counters carry on after the new numbers
    expect(await col("travellerprofiles").countDocuments({ travelerId: /^TMP-/ })).toBe(0);
    expect(((await col("counters").findOne({ _id: `travellerId:${C.peertrip.cust}` } as any)) as any).seq).toBe(3);

    const second: any = await runRealign({ apply: false, expectDb: DB }, quiet().log);
    expect(second.plan.changes).toEqual([]);
    expect(q.lines.join("\n")).toMatch(/APPLIED — workspace \| record \| old \| new \| result/);
  });

  it("an id on an invoice or in sent mail is kept: the profile is re-linked, not renumbered", async () => {
    await col("invoices").insertOne({ customerId: String(C.janma.cust), lines: [{ traveller: "x", travelerId: "JP-001" }] } as any);
    await col("emailoutboxes").insertOne({ to: "ops@x.qc", html: "Traveller PA-001 booked" } as any);
    await col("manualbookings").insertOne({ workspaceId: C.inteletek.ws, passengers: [{ travelerId: "IA-001" }] } as any);
    const dry: any = await runRealign({ apply: false, expectDb: DB }, quiet().log);
    const by = (re: RegExp) => dry.plan.changes.find((c: any) => re.test(c.company) && c.kind === "profile");
    expect(by(/JANMA/)).toMatchObject({ from: "JP-001", to: "JP-001", keptBecause: "on invoices" });
    expect(by(/Peachmint/)).toMatchObject({ from: "PA-001", to: "PA-001", keptBecause: "on emailoutboxes" });
    // a booking alone does not block, but is listed
    expect(by(/Inteletek/)).toMatchObject({ from: "IA-001", to: "IA-004", usage: [{ collection: "manualbookings", count: 1, blocking: false }] });
    // Peachmint's blank member then gets a new number of its own
    expect(dry.plan.changes.find((c: any) => /Peachmint/.test(c.company) && c.kind === "member")).toMatchObject({ preview: "PA-002" });

    const r: any = await runRealign({ apply: true, confirm: dry.plan.planId, expectDb: DB, backupDir }, quiet().log);
    expect(r.results.every((x: any) => x.ok)).toBe(true);
    expect((await prof("janma", "x@jp.qc")).travelerId).toBe("JP-001");
    expect((await prof("peachmint", "b@pa.qc")).travelerId).toBe("PA-001");
    expect((await mem("peachmint", "b@pa.qc")).travelerId).toBe("PA-002");
  });

  it("a record changed after the dry run makes a different plan: refused", async () => {
    const dry: any = await runRealign({ apply: false, expectDb: DB }, quiet().log);
    await col("customermembers").updateOne({ email: "p2@pt.qc" }, { $set: { travelerId: "PT-050" } });
    const r: any = await runRealign({ apply: true, confirm: dry.plan.planId, expectDb: DB, backupDir }, quiet().log);
    expect(r.error).toBe("plan changed");
    expect((await mem("peertrip", "p3@pt.qc")).travelerId).toBe("");
  });
});
