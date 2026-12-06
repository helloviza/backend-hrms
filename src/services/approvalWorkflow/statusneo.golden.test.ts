// apps/backend/src/services/approvalWorkflow/statusneo.golden.test.ts
//
// GOLDEN: the StatusNeo v1 and v2 published configs
// (scripts/data/statusneo-approval-workflow*.json) resolve exactly as they did
// before workspace projects (docs/audits/cstep-config-audit.md §8, P12):
// leadSource defaults to PROFILE, so the PROJECT_LEAD step still reads the
// traveller profile's projectLeadId, and a project sent with the request
// changes nothing. statusneo.golden.json was generated on origin/main
// f179e0c3 (before this feature) with UPDATE_GOLDEN=1 and must not be
// regenerated to make a change pass.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "jwt-secret-for-tests",
  JWT_REFRESH_SECRET: "refresh-secret-for-tests",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
})) process.env[k] ||= v;

const { buildWorkflowSnapshot, WorkflowRoutingError } = await import("./engine.js");
const { sanitizeWorkflowConfig } = await import("./config.js");
const { checkProjectPick } = await import("../workspaceProjects.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = path.join(here, "statusneo.golden.json");
const V1 = JSON.parse(fs.readFileSync(path.join(here, "../../scripts/data/statusneo-approval-workflow.json"), "utf8"));
const V2 = JSON.parse(fs.readFileSync(path.join(here, "../../scripts/data/statusneo-approval-workflow-v2.json"), "utf8"));
const TA = "travel@sn.test";
// v2 as built before workspace projects (leadSource PROFILE, no project on the
// form): the golden pins that behaviour. The shipped v2 file now takes the lead
// from the request (REQUEST_THEN_PROFILE, project REQUIRED): the submit refuses
// a request without a project (checkProjectPick), and the engine itself, given
// none, still resolves exactly like the golden ("v2-file" below).
const V2_PROFILE = {
  ...V2,
  project: { mode: "OFF" },
  steps: V2.steps.map((s: any) => (s.type === "PROJECT_LEAD" ? { ...s, leadSource: "PROFILE" } : s)),
};
const CONFIGS: Record<string, any> = {
  v1: { ...V1, email: { ...V1.email, travelAdminEmails: [TA] } },
  v2: { ...V2_PROFILE, email: { ...V2.email, travelAdminEmails: [TA] } },
  "v2-file": { ...V2, email: { ...V2.email, travelAdminEmails: [TA] } },
};

let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
// Fixed ids: the golden file names people by email, never by id.
const id = (n: number) => new mongoose.Types.ObjectId(n.toString(16).padStart(24, "0"));
const WS = id(1);
const DEPT = id(2);
const P = {
  emp: { _id: id(10), email: "emp@sn.test", firstName: "Esha", lastName: "Employee" },
  head: { _id: id(11), email: "head@sn.test", firstName: "Hari", lastName: "Head" },
  rm: { _id: id(12), email: "rm@sn.test", firstName: "Mira", lastName: "Manager" },
  pl: { _id: id(13), email: "pl@sn.test", firstName: "Priya", lastName: "Lead" },
  def: { _id: id(14), email: "bharat@sn.test", firstName: "Bharat", lastName: "Default" },
  wl: { _id: id(15), email: "wl@sn.test", firstName: "Lata", lastName: "Leader" },
  gone: { _id: id(16), email: "gone@sn.test", firstName: "Gita", lastName: "Gone", status: "INACTIVE" },
  noprof: { _id: id(17), email: "noprof@sn.test", firstName: "Nora", lastName: "Noprofile" },
  nopl: { _id: id(18), email: "nopl@sn.test", firstName: "Nil", lastName: "Nolead" },
  plgone: { _id: id(19), email: "plgone@sn.test", firstName: "Pat", lastName: "Leadgone" },
};
const profile = (who: any, over: any = {}) => ({
  workspaceId: WS, firstName: who.firstName, lastName: who.lastName, email: who.email, isActive: true, claimedBy: who._id, departmentId: DEPT, ...over,
});

const CASES: Array<[string, any]> = [
  ["employee with head, RM and project lead", P.emp],
  ["no traveller profile", P.noprof],
  ["no project lead on the profile", P.nopl],
  ["project lead inactive", P.plgone],
  ["project lead raising their own request", P.pl],
  ["department head raising their own request", P.head],
  ["Workspace Leader requester", P.wl],
];

async function resolve(cfgName: string, who: any, withProject: boolean) {
  try {
    const r = await buildWorkflowSnapshot({
      version: sanitizeWorkflowConfig(CONFIGS[cfgName]) as any,
      ws: { _id: WS, defaultApproverEmails: [P.def.email] },
      workspaceId: WS,
      requester: { id: String(who._id), email: who.email },
      leaderEmails: [P.wl.email],
      actorIsLeader: who === P.wl,
      purpose: { code: "Training", text: "" },
      // A project on the request must not matter for a PROFILE step.
      ...(withProject ? { project: { projectId: String(id(99)), leadUserId: String(P.def._id) } } : {}),
      now: new Date("2027-01-01T00:00:00Z"),
    } as any);
    const wf = r.workflow;
    return {
      approver: r.approver?.email || null,
      autoApprove: r.autoApprove,
      currentStep: wf.currentStep,
      pendingEmails: wf.pendingEmails,
      watcherEmails: wf.watcherEmails,
      travelAdminEmails: wf.travelAdminEmails,
      travelDesk: wf.travelDesk || null,
      completion: wf.completion,
      leadersMayDecide: wf.leadersMayDecide,
      requestOnlyMode: wf.requestOnlyMode,
      steps: wf.steps.map((s: any) => ({
        key: s.key,
        type: s.type,
        role: s.role,
        status: s.status,
        assignees: s.assignees.map((a: any) => `${a.name} <${a.email}>`),
        resolvedVia: s.resolvedVia,
        fallbackReason: s.fallbackReason,
        routingNote: s.routingNote,
        watcherEvents: s.watcherEvents,
      })),
    };
  } catch (e) {
    if (e instanceof WorkflowRoutingError) return { error: e.code, message: e.message };
    throw e;
  }
}

beforeAll(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("statusneo-golden"));
  await col("users").insertMany(Object.values(P).map((p: any) => ({ status: "ACTIVE", workspaceId: WS, roles: ["CUSTOMER"], ...p })));
  await col("departments").insertOne({ _id: DEPT, workspaceId: WS, name: "Engineering", isActive: true, managerId: P.head._id });
  await col("travellerprofiles").insertMany([
    profile(P.emp, { reportingManagerId: P.rm._id, projectLeadId: P.pl._id }),
    profile(P.nopl, { reportingManagerId: P.rm._id }),
    profile(P.plgone, { reportingManagerId: P.rm._id, projectLeadId: P.gone._id }),
    profile(P.pl, { reportingManagerId: P.rm._id, projectLeadId: P.pl._id }),
    profile(P.head, { reportingManagerId: P.rm._id, projectLeadId: P.pl._id }),
    profile(P.wl, {}),
  ]);
}, 120_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("GOLDEN — StatusNeo v1 and v2 resolve exactly as before workspace projects", () => {
  it("every case, with and without a project on the request", async () => {
    const out: Record<string, any> = {};
    for (const cfg of ["v1", "v2"]) for (const [name, who] of CASES) out[`${cfg} · ${name}`] = await resolve(cfg, who, false);
    if (process.env.UPDATE_GOLDEN === "1") {
      fs.writeFileSync(GOLDEN, JSON.stringify(out, null, 2) + "\n");
      return;
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
    expect(out).toEqual(golden);
    // A project (and chosen lead) sent with the request changes nothing under leadSource PROFILE.
    for (const cfg of ["v1", "v2"]) for (const [name, who] of CASES) expect(await resolve(cfg, who, true)).toEqual(golden[`${cfg} · ${name}`]);
    // The shipped v2 file (REQUEST_THEN_PROFILE): no project on the request = the profile decides, as before.
    for (const [name, who] of CASES) expect(await resolve("v2-file", who, false)).toEqual(golden[`v2 · ${name}`]);
  });

  it("the shipped v2 file asks every request for a project and takes its lead from it", async () => {
    const cfg: any = sanitizeWorkflowConfig(V2);
    expect(cfg.project).toEqual({ mode: "REQUIRED" });
    expect(cfg.steps.find((s: any) => s.type === "PROJECT_LEAD").leadSource).toBe("REQUEST_THEN_PROFILE");
    expect(cfg.email.travelAdminEmails).toEqual(["bharat.bhardwaj@statusneo.com"]);
    expect(cfg.email.sender.replyTo).toBe("bharat.bhardwaj@statusneo.com");
    expect(cfg.travelDesk.adminEmails).toEqual(["bharat.bhardwaj@statusneo.com"]);
    // No project on the request: refused with a clear message, before any routing.
    for (const raw of [undefined, {}, { projectId: "" }]) {
      expect(await checkProjectPick(cfg.project.mode, WS, { id: String(P.emp._id), email: P.emp.email }, raw)).toEqual({
        ok: false,
        error: "Choose the project for this trip.",
        code: "PROJECT_REQUIRED",
      });
    }
  });
});
