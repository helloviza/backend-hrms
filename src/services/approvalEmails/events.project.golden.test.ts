// apps/backend/src/services/approvalEmails/events.project.golden.test.ts
//
// QC 2026-12-06 fix batch — the customer emails that follow a decision or a
// booking, recorded as READABLE text (To, Cc, From, Reply-To, subject, body
// text) so a change to their wording shows as a diff in review:
//   - request_approved / request_approved_fyi / request_declined /
//     request_declined_fyi / clarification_asked / booking_started /
//     booking_done / documents_ready,
//   - for an approval-workflow request WITH a workspace project (the project
//     and its lead are named, as in the approval-needed email) and the same
//     request WITHOUT one (unchanged: no project block),
//   - documents_ready / booking_done for a request with several services:
//     a partial booking ("Flight booked (1 of 2 services booked — more to
//     follow)") and the all-booked closure.
// Every other email stays covered by events.golden.test.ts (hashes, unchanged).
//
// Recorded with UPDATE_GOLDEN=1. Real: email map, dispatch, templates, outbox,
// sender. Stubbed: the mail transport only.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import { MongoMemoryServer } from "mongodb-memory-server";

process.env.NODE_ENV = "test";
for (const [k, v] of Object.entries({
  MONGO_URI: "mongodb://127.0.0.1:1/unused",
  JWT_SECRET: "jwt-secret-for-tests",
  JWT_REFRESH_SECRET: "refresh-secret-for-tests",
  FRONTEND_ORIGIN: "http://localhost:5173",
  AWS_REGION: "ap-south-1",
})) process.env[k] ||= v;

const { mails } = vi.hoisted(() => ({ mails: [] as any[] }));
vi.mock("../../utils/mailer.js", async (orig) => ({
  ...(await orig<any>()),
  sendMail: async (m: any) => {
    mails.push(m);
    return { messageId: "test" };
  },
}));

const { notifyApproval } = await import("./dispatch.js");
const { saveWorkflowDraft, publishWorkflowDraft } = await import("../approvalWorkflow/store.js");

const GOLDEN = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "events.project.golden.json");
let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const id = (hex: string) => new mongoose.Types.ObjectId(hex.padStart(24, "0"));

const WS = id("d3");
const REQ_PROJECT = id("e1");
const REQ_NO_PROJECT = id("e2");
const NOW = new Date("2026-12-07T04:30:00.000Z");
const PEOPLE: Array<[string, string, string]> = [
  ["emp@sn.test", "Esha", "Employee"],
  ["pl@sn.test", "Priya", "Lead"],
  ["rm@sn.test", "Mira", "Manager"],
  ["wl@sn.test", "Wes", "Leader"],
  ["ta@sn.test", "Tara", "Admin"],
];
const userId = (email: string) => id(`f${PEOPLE.findIndex((p) => p[0] === email) + 1}`);
const person = (email: string) => ({ userId: String(userId(email)), email, name: PEOPLE.find((p) => p[0] === email)!.slice(1).join(" ") });

const flight = {
  type: "flight", title: "BLR → BOM", qty: 1, price: 0,
  meta: { origin: "BLR", destination: "BOM", tripType: "oneway", departDate: "2027-03-12", travellers: [{ kind: "self" }] },
};
const hotel = {
  type: "hotel", title: "Mumbai · 2 nights", qty: 1, price: 0,
  meta: { city: "Mumbai", checkIn: "2027-03-12", checkOut: "2027-03-14", rooms: 1, adults: 1, travellers: [{ kind: "self" }] },
};
const step = (over: any) => ({
  phase: "REQUEST", decisionRule: "ANY", resolvedVia: "", fallbackReason: null, routingNote: "",
  watcherEvents: [], routedAt: NOW, decidedAt: null, decidedBy: null, note: "", ...over,
});
const workflow = {
  versionId: "", versionNumber: 1, round: 1, leadersMayDecide: "OVERRIDE_WITH_REASON", completion: "ALL_SERVICES_BOOKED",
  requestOnlyMode: true, currentStep: -1, pendingEmails: [], watcherEmails: ["rm@sn.test"],
  travelAdminEmails: ["ta@sn.test"], purpose: { code: "Training", text: "" },
  steps: [
    step({ key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", status: "WATCHING", assignees: [person("rm@sn.test")], watcherEvents: ["submitted", "approved", "declined", "booking_done"] }),
    step({ key: "pl", label: "Project lead approval", type: "PROJECT_LEAD", role: "APPROVER", status: "APPROVED", assignees: [person("pl@sn.test")], decidedAt: NOW, decidedBy: { email: "pl@sn.test", name: "Priya Lead", via: "app", override: false } }),
  ],
  overrides: [],
};
const request = (over: any) => ({
  workspaceId: WS, customerId: "SN", customerName: "StatusNeo", cartItems: [flight, hotel], comments: "Solar plant training",
  frontlinerId: String(userId("emp@sn.test")), frontlinerEmail: "emp@sn.test", frontlinerName: "Esha Employee",
  managerEmail: "pl@sn.test", managerName: "Priya Lead", status: "approved", stage: "BOOKING_IN_PROGRESS", adminState: "in_progress",
  approvedByEmail: "pl@sn.test", approvedByName: "Priya Lead", workflow, history: [], createdAt: NOW, updatedAt: NOW,
  meta: { travelFlow: "APPROVAL_DIRECT", ccLeaders: ["wl@sn.test"] },
  ...over,
});

async function seed() {
  await col("users").insertMany(
    PEOPLE.map(([email, firstName, lastName]) => ({ _id: userId(email), email, firstName, lastName, name: `${firstName} ${lastName}`, status: "ACTIVE" })) as any[],
  );
  await col("customerworkspaces").insertOne({ _id: WS, customerId: "SN", companyName: "StatusNeo", defaultApproverEmails: ["pl@sn.test"], config: { travelFlow: "APPROVAL_DIRECT" } } as any);
  await col("customermembers").insertOne({ customerId: "SN", workspaceId: WS, email: "wl@sn.test", role: "WORKSPACE_LEADER", isActive: true } as any);
  const actor = { id: "", name: "test", email: "", kind: "SCRIPT" as const, roles: [] };
  await saveWorkflowDraft({
    workspaceId: WS,
    actor,
    config: {
      enabled: true,
      template: "CUSTOM",
      requestOnlyMode: true,
      leadersMayDecide: "OVERRIDE_WITH_REASON",
      steps: [
        { key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", fallback: "SKIP" },
        { key: "pl", label: "Project lead approval", type: "DEFAULT_APPROVER", role: "APPROVER", fallback: "REFUSE_SUBMIT" },
      ],
      email: { travelAdminEmails: ["ta@sn.test"], sender: { level: "A", mode: "ACTOR", displayName: "StatusNeo Travel via Plumtrips", replyTo: "ta@sn.test" } },
    },
  });
  await publishWorkflowDraft({ workspaceId: WS, actor, changeSummary: "golden" });
  await col("approvalrequests").insertMany([
    request({
      _id: REQ_PROJECT, ticketId: "REQ-PROJ01",
      project: { projectId: id("aa1"), code: "SOL-01", name: "Solar Training", leadUserId: String(userId("pl@sn.test")), leadName: "Priya Lead", leadLocation: "India" },
    }),
    request({ _id: REQ_NO_PROJECT, ticketId: "REQ-NOPROJ" }),
  ] as any[]);
}

/** The body as a reader sees it: tags dropped, entities decoded, one line per block, tokens and ids normalised. */
function text(html: string): string[] {
  return String(html || "")
    .replace(/<(style|script|title)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/(p|div|td|tr|h\d|li|table)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;|&#8199;|&#65279;|&#847;|&zwnj;/g, " ")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'")
    .replace(/&rarr;/g, "→").replace(/&mdash;/g, "—").replace(/&middot;/g, "·").replace(/&#10003;/g, "✓").replace(/&#10005;/g, "✕")
    .replace(/token=[^&"'\s<]+/g, "token=<token>")
    .replace(/\b[0-9a-f]{24}\b/g, "<oid>")
    .split("\n")
    .map((l) => l.replace(/[\s​-‍͏]+/g, " ").trim())
    .filter(Boolean);
}
const list = (v: any) => [v].flat().filter(Boolean).map(String).sort();
function takeMails() {
  return mails
    .splice(0)
    .map((m) => ({ to: list(m.to), cc: list(m.cc), from: String(m.from || ""), replyTo: String(m.replyTo || ""), subject: String(m.subject || ""), body: text(m.html) }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

const PARTIAL = { booked: ["Flight"], done: 1, total: 2, remaining: ["Hotel"] };
const ALL = { booked: ["Flight", "Hotel"], done: 2, total: 2, remaining: [] };

async function runAll() {
  const rec: any[] = [];
  const cases: Array<[string, any]> = [
    ["request_approved", {}],
    ["request_approved_fyi", {}],
    ["request_declined", {}],
    ["request_declined_fyi", {}],
    ["clarification_asked", {}],
    ["booking_started", {}],
    ["booking_done", {}],
    ["booking_done", { serviceProgress: ALL }],
    ["documents_ready", {}],
    ["documents_ready", { serviceProgress: PARTIAL }],
    ["documents_ready", { serviceProgress: ALL }],
  ];
  for (const [fixture, rid] of [["project", REQ_PROJECT], ["noProject", REQ_NO_PROJECT]] as const) {
    for (const [event, extra] of cases) {
      const ar = await col("approvalrequests").findOne({ _id: rid });
      const ctx: any = {
        ar,
        actorEmail: "pl@sn.test",
        actorName: "Priya Lead",
        reason: "Budget is fine",
        doneComment: "PNR ABC123",
        attachmentNames: ["ticket.pdf"],
        now: NOW,
        ...extra,
      };
      await notifyApproval(event as any, ctx);
      rec.push({ event, fixture, variant: extra.serviceProgress ? (extra.serviceProgress.done < extra.serviceProgress.total ? "partial" : "allBooked") : "", mails: takeMails() });
    }
  }
  return rec;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("approval-events-project-golden"));
  await seed();
}, 120_000);

afterAll(async () => {
  vi.useRealTimers();
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("approval emails after a decision or booking — project + services (golden, readable)", () => {
  it("match the record", async () => {
    const rec = await runAll();
    if (process.env.UPDATE_GOLDEN === "1") {
      fs.writeFileSync(GOLDEN, JSON.stringify(rec, null, 1) + "\n");
      return;
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
    expect(rec.length).toBe(golden.length);
    for (let i = 0; i < golden.length; i++) expect({ i, ...rec[i] }).toEqual({ i, ...golden[i] });
  }, 120_000);

  it("names the project and its lead only when the request has one", async () => {
    const rec = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
    for (const r of rec) {
      const customerMails = r.mails.filter((m: any) => !m.to.includes("ops@plumtrips.com"));
      for (const m of customerMails) {
        const named = m.body.some((l: string) => l.includes("SOL-01 — Solar Training · Project Lead: Priya Lead (India)"));
        expect({ event: r.event, fixture: r.fixture, to: m.to, named }).toEqual({ event: r.event, fixture: r.fixture, to: m.to, named: r.fixture === "project" });
      }
    }
  });

  it("several services: the partial documents email names the booked service and 'X of Y'; the closure says all booked", async () => {
    const rec = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
    const one = (event: string, variant: string) => rec.find((r: any) => r.event === event && r.variant === variant && r.fixture === "project").mails[0];
    const partial = one("documents_ready", "partial");
    expect(partial.subject).toBe("Your travel documents — Flight booked (1 of 2 services booked — more to follow) — StatusNeo (REQ-PROJ01)");
    expect(partial.body.join("\n")).toContain("1 of 2 services booked — more to follow. Still to book: Hotel.");
    expect(partial.body.join("\n")).toContain("Your flight is booked");
    const docsAll = one("documents_ready", "allBooked");
    expect(docsAll.subject).toBe("Your travel documents — all 2 services booked — StatusNeo (REQ-PROJ01)");
    const closure = one("booking_done", "allBooked");
    expect(closure.subject).toBe("Your Booking has been Processed — all 2 services booked — StatusNeo (REQ-PROJ01)");
    expect(closure.body.join("\n")).toContain("All 2 services booked.");
    // One service / no count given: the subjects read as before.
    expect(one("documents_ready", "").subject).toBe("Your travel documents — StatusNeo (REQ-PROJ01)");
    expect(one("booking_done", "").subject).toBe("Your Booking has been Processed — StatusNeo (REQ-PROJ01)");
  });
});
