// apps/backend/src/services/approvalEmails/events.golden.test.ts
//
// "Every existing approval email is unchanged" — per EVENT, per channel
// refactor (docs/audits/request-workflow-audit.md §24.7 item 2).
//
// The golden file (events.golden.json) was recorded with UPDATE_GOLDEN=1 on
// origin/main c941aaf8 BEFORE the event / channel split touched any code.
// Every event of the email map is fired through notifyApproval for:
//   - a request with NO workflow (Flow 2 tenant): today's emails;
//   - a request raised under an approval workflow whose workspace has a
//     sender (display name + reply-to), with a watcher step and travel admins;
//   - the same workflow request once approved and booked (closure events).
// Recorded per mail as the mail transport receives it: To, Cc, From,
// Reply-To, kind, subject and a hash of the whole HTML body (link tokens,
// ids and the expiry date normalised; clock frozen). The resolved recipient
// lists are recorded too.
//
// Real: email map, dispatch, templates, outbox, sender. Stubbed: the mail
// transport only.
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import mongoose from "mongoose";
import crypto from "crypto";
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

const { APPROVAL_EMAIL_MAP } = await import("./map.js");
const { notifyApproval, recipientsFor } = await import("./dispatch.js");
const { saveWorkflowDraft, publishWorkflowDraft } = await import("../approvalWorkflow/store.js");

const GOLDEN = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "events.golden.json");
let mongod: MongoMemoryServer;
const col = (n: string) => mongoose.connection.db!.collection(n);
const id = (hex: string) => new mongoose.Types.ObjectId(hex.padStart(24, "0"));

/* ── fixed world ── */
const WS_PLAIN = id("b2");
const WS_WF = id("b3");
const REQ_PLAIN = id("c1");
const REQ_WF = id("c2");
const REQ_WF_DONE = id("c3");
const PROPOSAL = id("c4");

const PEOPLE: Array<[string, string, string]> = [
  ["riya@plain.test", "Riya", "Rao"],
  ["approver@plain.test", "Arjun", "Approver"],
  ["leader@plain.test", "Lata", "Leader"],
  ["emp@sn.test", "Esha", "Employee"],
  ["pl@sn.test", "Priya", "Lead"],
  ["rm@sn.test", "Mira", "Manager"],
  ["wl@sn.test", "Wes", "Leader"],
  ["ta@sn.test", "Tara", "Admin"],
  ["agent@plumtrips.com", "Ajay", "Agent"],
];
const userId = (email: string) => id(`a${PEOPLE.findIndex((p) => p[0] === email) + 1}`);

const flight = {
  type: "flight", title: "BLR → BOM", qty: 1, price: 0,
  meta: { origin: "BLR", destination: "BOM", tripType: "oneway", departDate: "2027-03-12", travellers: [{ kind: "manual", firstName: "Asha", lastName: "Rao" }] },
};
const hotel = {
  type: "hotel", title: "Mumbai · 2 nights", qty: 1, price: 0,
  meta: { city: "Mumbai", checkIn: "2027-03-12", checkOut: "2027-03-14", rooms: 1, adults: 1, travellers: [{ kind: "manual", firstName: "Asha", lastName: "Rao" }] },
};
const NOW = new Date("2026-12-03T04:30:00.000Z");

const step = (over: any) => ({
  phase: "REQUEST", decisionRule: "ANY", resolvedVia: "", fallbackReason: null, routingNote: "",
  watcherEvents: [], routedAt: NOW, decidedAt: null, decidedBy: null, note: "", ...over,
});
const person = (email: string) => ({ userId: String(userId(email)), email, name: PEOPLE.find((p) => p[0] === email)!.slice(1).join(" ") });
const workflow = (over: any = {}) => ({
  versionId: "", versionNumber: 1, round: 1, leadersMayDecide: "OVERRIDE_WITH_REASON", completion: "FIRST_BOOKING",
  requestOnlyMode: true, currentStep: 1, pendingEmails: ["pl@sn.test"], watcherEmails: ["rm@sn.test"],
  travelAdminEmails: ["ta@sn.test"], purpose: { code: "Client visit", text: "" },
  steps: [
    step({ key: "rm", label: "Reporting manager (FYI)", type: "REPORTING_MANAGER", role: "WATCHER", status: "WATCHING", assignees: [person("rm@sn.test")], resolvedVia: "REPORTING_MANAGER", watcherEvents: ["submitted", "approved", "declined", "booking_done", "withdrawn", "cancelled"] }),
    step({ key: "pl", label: "Project lead approval", type: "DEFAULT_APPROVER", role: "APPROVER", status: "PENDING", assignees: [person("pl@sn.test")], resolvedVia: "DEFAULT_APPROVER" }),
  ],
  overrides: [],
  ...over,
});

const base = (over: any) => ({
  cartItems: [flight, hotel], comments: "Client visit", history: [], createdAt: NOW, updatedAt: NOW,
  clarifications: [{ kind: "question", text: "Which hotel area?", at: NOW, byEmail: "approver@plain.test", byName: "Arjun Approver" }],
  ...over,
});

async function seed() {
  await col("users").insertMany(
    PEOPLE.map(([email, firstName, lastName]) => ({ _id: userId(email), email, firstName, lastName, name: `${firstName} ${lastName}`, status: "ACTIVE" })) as any[],
  );
  await col("customerworkspaces").insertMany([
    { _id: WS_PLAIN, customerId: "CP", companyName: "Plain Co", defaultApproverEmails: ["approver@plain.test"], config: { travelFlow: "APPROVAL_FLOW" } },
    { _id: WS_WF, customerId: "SN", companyName: "StatusNeo", defaultApproverEmails: ["pl@sn.test"], config: { travelFlow: "APPROVAL_DIRECT" } },
  ] as any[]);
  await col("customermembers").insertMany([
    { customerId: "CP", workspaceId: WS_PLAIN, email: "leader@plain.test", role: "WORKSPACE_LEADER", isActive: true },
    { customerId: "SN", workspaceId: WS_WF, email: "wl@sn.test", role: "WORKSPACE_LEADER", isActive: true },
  ] as any[]);
  const actor = { id: "", name: "test", email: "", kind: "SCRIPT" as const, roles: [] };
  await saveWorkflowDraft({
    workspaceId: WS_WF,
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
      email: { travelAdminEmails: ["ta@sn.test"], sender: { level: "A", displayName: "StatusNeo Travel via Plumtrips", replyTo: "ta@sn.test" } },
    },
  });
  await publishWorkflowDraft({ workspaceId: WS_WF, actor, changeSummary: "golden" });

  await col("approvalrequests").insertMany([
    base({
      _id: REQ_PLAIN, workspaceId: WS_PLAIN, customerId: "CP", customerName: "Plain Co", ticketId: "REQ-PLAIN1",
      frontlinerId: String(userId("riya@plain.test")), frontlinerEmail: "riya@plain.test", frontlinerName: "Riya Rao",
      managerEmail: "approver@plain.test", managerName: "Arjun Approver", status: "pending", stage: "REQUEST_RAISED",
      meta: { travelFlow: "APPROVAL_FLOW", ccLeaders: ["leader@plain.test"], adminAssigned: { agentEmail: "agent@plumtrips.com", agentName: "Ajay Agent" } },
    }),
    base({
      _id: REQ_WF, workspaceId: WS_WF, customerId: "SN", customerName: "StatusNeo", ticketId: "REQ-WFPEND",
      frontlinerId: String(userId("emp@sn.test")), frontlinerEmail: "emp@sn.test", frontlinerName: "Esha Employee",
      managerEmail: "pl@sn.test", managerName: "Priya Lead", status: "pending", stage: "REQUEST_RAISED",
      workflow: workflow(),
      meta: { travelFlow: "APPROVAL_DIRECT", ccLeaders: ["wl@sn.test"], adminAssigned: { agentEmail: "agent@plumtrips.com", agentName: "Ajay Agent" } },
    }),
    base({
      _id: REQ_WF_DONE, workspaceId: WS_WF, customerId: "SN", customerName: "StatusNeo", ticketId: "REQ-WFDONE",
      frontlinerId: String(userId("emp@sn.test")), frontlinerEmail: "emp@sn.test", frontlinerName: "Esha Employee",
      managerEmail: "pl@sn.test", managerName: "Priya Lead", status: "approved", stage: "COMPLETED", adminState: "done",
      approvedByEmail: "pl@sn.test", approvedByName: "Priya Lead",
      workflow: workflow({
        currentStep: -1, pendingEmails: [],
        steps: workflow().steps.map((s: any) => (s.key === "pl" ? { ...s, status: "APPROVED", decidedAt: NOW, decidedBy: { email: "pl@sn.test", name: "Priya Lead", via: "email", override: false } } : s)),
      }),
      meta: { travelFlow: "APPROVAL_DIRECT", ccLeaders: ["wl@sn.test"], adminAssigned: { agentEmail: "agent@plumtrips.com", agentName: "Ajay Agent" } },
    }),
  ] as any[]);
  await col("proposals").insertOne({
    _id: PROPOSAL, requestId: REQ_PLAIN, workspaceId: WS_PLAIN, version: 1, status: "SUBMITTED",
    options: [{ optionNo: 1, title: "IndiGo 6E 123 + Taj", notes: "Refundable", lineItems: [{ title: "6E 123", category: "flight", qty: 1 }] }],
    createdByEmail: "agent@plumtrips.com", submittedByEmail: "agent@plumtrips.com",
  } as any);
}

/* ── normalisation ── */
function normString(s: string): string {
  return s
    .replace(/token=[^&"'\s<]+/g, "token=<token>")
    .replace(/\b[0-9a-f]{24}\b/g, "<oid>");
}
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 24);
const list = (v: any) => [v].flat().filter(Boolean).map(String).sort();
function takeMails() {
  return mails
    .splice(0)
    .map((m) => ({
      to: list(m.to),
      cc: list(m.cc),
      from: String(m.from || ""),
      replyTo: String(m.replyTo || ""),
      kind: String(m.kind || ""),
      subject: normString(String(m.subject || "")),
      html: sha(normString(String(m.html || ""))),
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

const WATCHER_EVENTS = ["submitted", "approved", "declined", "booking_done", "withdrawn", "cancelled"] as const;
const DECISIONS = ["APPROVED", "DECLINED", "CHANGES_REQUESTED"] as const;

async function load(_id: mongoose.Types.ObjectId) {
  return (await col("approvalrequests").findOne({ _id })) as any;
}

async function runAll() {
  const rec: any[] = [];
  const proposal = await col("proposals").findOne({ _id: PROPOSAL });
  const fixtures: Array<[string, mongoose.Types.ObjectId, string]> = [
    ["plain", REQ_PLAIN, "approver@plain.test"],
    ["workflow", REQ_WF, "pl@sn.test"],
    ["workflowDone", REQ_WF_DONE, "pl@sn.test"],
  ];
  for (const event of Object.keys(APPROVAL_EMAIL_MAP) as Array<keyof typeof APPROVAL_EMAIL_MAP>) {
    for (const [label, rid, actorEmail] of fixtures) {
      const variants: any[] =
        event === "request_watcher_fyi"
          ? WATCHER_EVENTS.map((watcherEvent) => ({ watcherEvent }))
          : event === "proposal_decision_fyi" || event === "ops_proposal_outcome"
          ? DECISIONS.map((decision) => ({ decision }))
          : [{}];
      for (const v of variants) {
        const ar = await load(rid);
        const ctx: any = {
          ar,
          proposal,
          actorEmail,
          actorName: "Decider Person",
          reason: "Budget is fine",
          decision: "APPROVED",
          reminderNo: 2,
          asker: actorEmail,
          question: "Which hotel area?",
          reply: "Near the client office",
          edited: true,
          assignedToName: "Ajay Agent",
          agent: { name: "Ajay Agent", email: "agent@plumtrips.com" },
          assignWhy: "auto",
          assignNote: "Please book today",
          tripLines: ["BLR → BOM 12 Mar"],
          doneComment: "PNR ABC123",
          attachmentNames: ["ticket.pdf"],
          failure: { event: "booking_done", subject: "Booking processed", to: ["x@y.test"], cc: [], attempts: 3, error: "SMTP down" },
          now: NOW,
          stepLabel: "Project lead approval",
          wasPending: true,
          ...v,
        };
        const who = await recipientsFor(event, ctx);
        const out = await notifyApproval(event, ctx);
        rec.push({
          event,
          fixture: label,
          variant: v,
          recipients: who,
          skipped: out.skipped || null,
          mails: takeMails(),
        });
      }
    }
  }
  return rec;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri("approval-events-golden"));
  await seed();
}, 120_000);

afterAll(async () => {
  vi.useRealTimers();
  await mongoose.disconnect();
  await mongod?.stop();
});

describe("approval emails — every event, unchanged (golden)", () => {
  it("matches the record made before the event / channel split", async () => {
    const rec = await runAll();
    if (process.env.UPDATE_GOLDEN === "1") {
      fs.writeFileSync(GOLDEN, JSON.stringify(rec, null, 1) + "\n");
      return;
    }
    const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8"));
    // Events added to the map since the record are not in it; every recorded
    // event must still match exactly. Only these may be new:
    const recorded = new Set(golden.map((g: any) => g.event));
    const ADDED_SINCE = ["request_passed_to_lead", "request_passed_fyi"]; // workspace projects, cstep-config-audit §8
    expect(Array.from(new Set(rec.map((r) => r.event).filter((e) => !recorded.has(e))))).toEqual(ADDED_SINCE);
    const old = rec.filter((r) => recorded.has(r.event));
    expect(old.length).toBe(golden.length);
    for (let i = 0; i < golden.length; i++) {
      expect({ i, ...old[i] }).toEqual({ i, ...golden[i] });
    }
  }, 120_000);
});
