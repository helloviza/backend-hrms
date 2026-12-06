// apps/backend/src/services/approvalEmails/map.ts
//
// THE EMAIL MAP for the approval flows (Flow 2: request → approval → proposal
// → approval → booking; Flow 3: request → approval → booking). Every email
// those flows send is one row here, and services/approvalEmails/dispatch.ts
// routes from these rows, so this file is the whole routing in one place.
// docs/approval-emails.md is generated from it
// (src/scripts/gen-approval-emails-doc.ts; a test fails if the doc is stale).
//
// Rules applied to EVERY event by the dispatcher:
//   - A deactivated person (User.status INACTIVE, or a customer membership
//     that is no longer active) is never emailed or copied.
//   - One person gets at most one copy of an event (To wins over CC).
//   - Customer-facing emails: Reply-To is the ops desk (DESK_EMAIL), staff
//     show as "Plumtrips Travel Desk", people are named (never ids) and the
//     content is price-free.
//   - Every email with a decision link says when the link expires
//     (APPROVAL_LINK_EXPIRY_HOURS, 72h). Links are single-use and the
//     recipient is re-checked when they click.
//   - Every send goes through the outbox (services/emailOutbox.ts): retried,
//     and a permanent failure is listed for staff and alerted to the desk.
//
// Roles:
//   requester      who raised the request (ApprovalRequest.frontlinerEmail)
//   approver       the request's assigned approver (managerEmail)
//   leaders        the workspace's active Workspace Leaders
//   deciders       who may decide now: approver (while still an approver)
//                  + active Workspace Leaders, never the requester — except a
//                  Workspace Leader requester who is the only possible
//                  proposal decider (approvalDecisions.ts)
//   asker          whoever asked the open clarification question
//   agent          the Travel Desk agent the case is assigned to
//   proposalStaff  the staff who drafted / submitted the proposal
//   desk           the ops desk mailbox, DESK_EMAIL (ops@plumtrips.com)
//   watchers       approval workflow only: the WATCHER steps' people (e.g.
//                  the reporting manager), for the events their step lists
//                  (D9); never a decision link
//   travelAdmins   approval workflow only: the workspace's travel admins
//                  (email.travelAdminEmails, D1)
//   closureWatchers approval workflow only: the WATCHER steps' people whose
//                  step lists booking_done (e.g. the reporting manager) — they
//                  get the full closure email with the documents (§24.3 c)
//   deskAdmins     approval workflow travel desk only: the travel admins
//                  snapshotted on the request (workflow.travelDesk.adminEmails)
//                  who may book it or send it to Plumtrips (§24.3 b)
//   pendingApprover approval workflow only: the approver the request was
//                  waiting on when it was withdrawn or cancelled before a
//                  decision (managerEmail); nobody once it was decided
//   reportingManager approval workflow only: the people on a WATCHING
//                  reporting-manager step, whatever events that step lists

export type EmailRole =
  | "requester"
  | "approver"
  | "leaders"
  | "deciders"
  | "asker"
  | "agent"
  | "proposalStaff"
  | "desk"
  | "watchers"
  | "travelAdmins"
  | "deskAdmins"
  | "closureWatchers"
  | "pendingApprover"
  | "reportingManager";

export type LinkType = "decision-request" | "decision-proposal" | "login" | "staff-login" | "none";

export type FlowName = "Flow 2" | "Flow 3";

export type EmailEventSpec = {
  /** Short human name. */
  label: string;
  flows: FlowName[];
  /** What sends it. null = no such action exists today (documented, never sent). */
  trigger: string | null;
  to: EmailRole[];
  cc: EmailRole[];
  /** Removed from the recipients (e.g. leaders who already got the approver copy). */
  exclude: EmailRole[];
  /** The person who just acted is dropped (no FYI about your own decision). */
  excludeActor: boolean;
  replyTo: "desk" | "none";
  audience: "customer" | "staff";
  /** One email per To recipient — needed when each carries their own decision link. */
  perRecipient: boolean;
  /** Which decision the "deciders" role means for this event. */
  decidersOf?: "request" | "proposal";
  link: LinkType;
  /** Template function in templates.ts. */
  template: string;
  subject: string;
  notes?: string;
};

const BOTH: FlowName[] = ["Flow 2", "Flow 3"];
const F2: FlowName[] = ["Flow 2"];

export const APPROVAL_EMAIL_MAP = {
  /* ───────────── request phase (Flow 2 and Flow 3) ───────────── */
  request_submitted_approver: {
    label: "Approval needed (approver)",
    flows: BOTH,
    trigger: "Requester submits a request (not auto-approved)",
    to: ["approver"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-request",
    template: "approverRequestHtml",
    subject: "Approval Needed — {customer} ({code})",
  },
  request_submitted_leaders: {
    label: "Approval needed (Workspace Leaders)",
    flows: BOTH,
    trigger: "Requester submits a request (not auto-approved)",
    to: ["leaders"], cc: [], exclude: ["approver", "requester"], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-request",
    template: "approverRequestHtml",
    subject: "Approval Needed — {customer} ({code})",
    notes: "Leaders may decide too (\"either\" rule), so they get their own decision links. Not sent for an auto-approved request.",
  },
  request_step_pending: {
    label: "Approval needed (next step of a workflow)",
    flows: BOTH,
    trigger: "An approver step of an approval workflow is approved and the chain has another approver step",
    to: ["deciders"], cc: [], exclude: [], excludeActor: true, decidersOf: "request",
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-request",
    template: "approverRequestHtml",
    subject: "Approval Needed — {customer} ({code})",
    notes: "Workflow requests only. Goes to the next step's assignees, each with their own step-bound links (a link for a step already decided is refused).",
  },
  request_submitted_confirmation: {
    label: "Request received (requester)",
    flows: BOTH,
    trigger: "Requester submits a request (not auto-approved)",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "submitConfirmationHtml",
    subject: "We've received your travel request — {code}",
  },
  request_auto_approved: {
    label: "Request auto-approved (requester)",
    flows: BOTH,
    trigger: "A Workspace Leader submits a request (no one above them to approve)",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "autoApprovedHtml",
    subject: "Request Approved — {code}",
  },
  request_resent: {
    label: "Approval needed (resent)",
    flows: BOTH,
    trigger: "Requester (or ops) presses Resend on a pending request",
    to: ["deciders"], cc: [], exclude: [], excludeActor: false, decidersOf: "request",
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-request",
    template: "approverRequestHtml",
    subject: "Approval Needed — {customer} ({code})",
    notes: "Recomputed deciders, not the stored approver email: someone who lost the role is not re-sent.",
  },
  request_resubmitted: {
    label: "Approval needed (resubmitted)",
    flows: BOTH,
    trigger: "Requester resubmits a declined request",
    to: ["deciders"], cc: [], exclude: [], excludeActor: false, decidersOf: "request",
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-request",
    template: "approverRequestHtml",
    subject: "Approval Needed (Resubmitted) — {customer} ({code})",
  },
  request_reminder: {
    label: "Reminder: approval pending",
    flows: BOTH,
    trigger: "Reminder job: request still awaiting a decision 24h, 48h, 72h after it reached the approver",
    to: ["deciders"], cc: [], exclude: [], excludeActor: false, decidersOf: "request",
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-request",
    template: "approverRequestHtml",
    subject: "Reminder {n} of 3: Approval Needed — {customer} ({code})",
    notes: "At most 3. Stops as soon as the request is decided, revoked, cancelled or waiting on the requester's reply.",
  },
  request_approved: {
    label: "Request approved (requester)",
    flows: BOTH,
    trigger: "Approver or Workspace Leader approves (app or email link)",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "requestApprovedHtml",
    subject: "Request approved — {customer} ({code})",
  },
  request_approved_fyi: {
    label: "Request approved (other deciders)",
    flows: BOTH,
    trigger: "Approver or Workspace Leader approves",
    to: ["deciders"], cc: [], exclude: ["requester"], excludeActor: true, decidersOf: "request",
    replyTo: "desk", audience: "customer", perRecipient: false, link: "none",
    template: "decisionFyiHtml",
    subject: "Request approved — {code}",
    notes: "Tells the approver and Workspace Leaders the outcome; never the person who decided.",
  },
  request_declined: {
    label: "Request declined (requester)",
    flows: BOTH,
    trigger: "Approver or Workspace Leader declines",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "requestDeclinedHtml",
    subject: "Your Travel Request Has Been Declined — {code}",
  },
  request_declined_fyi: {
    label: "Request declined (other deciders)",
    flows: BOTH,
    trigger: "Approver or Workspace Leader declines",
    to: ["deciders"], cc: [], exclude: ["requester"], excludeActor: true, decidersOf: "request",
    replyTo: "desk", audience: "customer", perRecipient: false, link: "none",
    template: "decisionFyiHtml",
    subject: "Request declined — {code}",
  },
  clarification_asked: {
    label: "Question for the requester",
    flows: BOTH,
    trigger: "Approver or Workspace Leader asks a clarification question",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "clarificationAskedHtml",
    subject: "Your approver has a question — {code}",
  },
  clarification_answered: {
    label: "Requester replied",
    flows: BOTH,
    trigger: "Requester answers the question",
    to: ["asker"], cc: [], exclude: [], excludeActor: false, decidersOf: "request",
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-request",
    template: "approverRequestHtml",
    subject: "Reply received — Approval Needed — {customer} ({code})",
    notes: "Goes back to whoever asked (a Workspace Leader or the approver); the assigned approver only if the asker can no longer decide.",
  },

  /* ───────────── ops queue ───────────── */
  request_watcher_fyi: {
    label: "For your information (watcher)",
    flows: BOTH,
    trigger: "Approval workflow requests: submitted, approved, declined, booking done, withdrawn, cancelled — each only if the watcher step lists it",
    to: ["watchers"], cc: [], exclude: ["requester"], excludeActor: true,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "workflowFyiHtml",
    subject: "FYI: {requester}'s travel request {state} — {code}",
    notes: "No decision links: a watcher can view the request but never decide it (in-app or by link).",
  },
  request_passed_to_lead: {
    label: "Approval needed (passed to another project lead)",
    flows: BOTH,
    trigger: "Approval workflow with workspace projects: the project lead the request waits on (or a Workspace Leader) passes it to another lead of the same project",
    to: ["approver"], cc: [], exclude: ["requester"], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-request",
    template: "approverRequestHtml",
    subject: "Approval Needed — {customer} ({code})",
    notes: "cstep-config-audit §8. The new lead gets their own step-bound decision links; the previous lead's links stop working (they are no longer the step's approver). Says who passed it on and why.",
  },
  request_passed_fyi: {
    label: "Passed to another project lead (requester, reporting manager)",
    flows: BOTH,
    trigger: "Approval workflow with workspace projects: a request is passed to another lead of its project",
    to: ["requester", "reportingManager"], cc: [], exclude: [], excludeActor: true,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "workflowFyiHtml",
    subject: "Passed to another project lead — {requester}'s travel request — {code}",
    notes: "cstep-config-audit §8. No decision links. The reporting manager is the reporting-manager watcher step, whatever events it lists.",
  },
  request_travel_admin_fyi: {
    label: "Request approved (client travel admins)",
    flows: BOTH,
    trigger: "Approval workflow requests: the request is approved (last step, or a Workspace Leader override)",
    to: ["travelAdmins"], cc: [], exclude: ["requester"], excludeActor: true,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "none",
    template: "workflowFyiHtml",
    subject: "Approved — {requester}'s travel request — {code}",
    notes: "D1: the workspace's email.travelAdminEmails. They are also copied on Booking processed and Documents ready.",
  },
  travel_desk_pending: {
    label: "Approved — ready for your travel desk (client travel admins)",
    flows: BOTH,
    trigger: "Approval workflow with the travel desk on: the request is approved (last step, a Workspace Leader override, or a Workspace Leader's own request)",
    to: ["deskAdmins"], cc: [], exclude: ["requester"], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: true, link: "login",
    template: "travelDeskPendingHtml",
    subject: "Ready for your travel desk — {requester}'s travel request — {code}",
    notes: "§24.3 b. Sent instead of \"Request approved (client travel admins)\". The request is NOT in the Plumtrips ops queue yet: a travel admin books it (\"Booked by us\") or sends it to Plumtrips. Each admin gets their own one-time action links.",
  },
  travel_desk_sent: {
    label: "Sent to Plumtrips by your travel desk (requester)",
    flows: BOTH,
    trigger: "Approval workflow travel desk: a travel admin presses Send to Plumtrips",
    to: ["requester"], cc: [], exclude: [], excludeActor: true,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "travelDeskSentHtml",
    subject: "Sent to Plumtrips for booking — {code}",
    notes: "§24.3 b. The watchers hear through \"For your information\" (sent_to_plumtrips); ops through \"New case\".",
  },
  travel_desk_sent_approver: {
    label: "Sent to Plumtrips by the travel desk (approver)",
    flows: BOTH,
    trigger: "Approval workflow travel desk with the per-service options on (§25 D): a travel admin sends it (or splits it) — the approver sees the note and the changes",
    to: ["approver"], cc: [], exclude: ["requester"], excludeActor: true,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "workflowFyiHtml",
    subject: "FYI: {requester}'s travel request was sent to Plumtrips — {code}",
    notes: "§25 D. Only when travelDesk.options edits / split is on. Carries the travel desk's note, preference changes, added services and services not needed.",
  },
  request_withdrawn: {
    label: "Request withdrawn (approver)",
    flows: BOTH,
    trigger: "Approval workflow requests: the requester withdraws (revokes) a request that is still waiting for a decision",
    to: ["pendingApprover", "deskAdmins"], cc: [], exclude: ["requester"], excludeActor: true,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "none",
    template: "workflowFyiHtml",
    subject: "Withdrawn — {requester}'s travel request — {code}",
    notes: "D13. The approver no longer needs to decide (or, withdrawn while with the travel desk, §24.3 b: the travel admins no longer need to book it); the watchers hear through \"For your information\" (withdrawn). Not sent for a request without a workflow.",
  },
  request_cancelled_fyi: {
    label: "Request cancelled (travel admins, approver)",
    flows: BOTH,
    trigger: "Approval workflow requests: ops cancel or close the case",
    to: ["travelAdmins", "pendingApprover"], cc: [], exclude: ["requester"], excludeActor: true,
    replyTo: "desk", audience: "customer", perRecipient: true, link: "none",
    template: "workflowFyiHtml",
    subject: "Cancelled — {requester}'s travel request — {code}",
    notes: "D13. The approver only when the request was still waiting for their decision. The requester hears through \"Request cancelled by ops\", the watchers through \"For your information\" (cancelled). Not sent for a request without a workflow.",
  },
  ops_new_case: {
    label: "New case in the ops queue",
    flows: BOTH,
    trigger: "Request approved or auto-approved (enters the ops queue)",
    to: ["desk"], cc: [], exclude: [], excludeActor: false,
    replyTo: "none", audience: "staff", perRecipient: false, link: "staff-login",
    template: "deskNewCaseHtml",
    subject: "New case — {code} — {customer}",
    notes: "Says who it was auto-assigned to, if anyone.",
  },
  ops_no_agent: {
    label: "New case — no agent available",
    flows: BOTH,
    trigger: "Request enters the ops queue and auto-allocation finds no available agent",
    to: ["desk"], cc: [], exclude: [], excludeActor: false,
    replyTo: "none", audience: "staff", perRecipient: false, link: "staff-login",
    template: "deskNewCaseHtml",
    subject: "Unassigned — no agent available — {code} — {customer}",
    notes: "Sent instead of ops_new_case for that case.",
  },
  case_assigned: {
    label: "Case assigned to you",
    flows: BOTH,
    trigger: "Case assigned to a Travel Desk agent (by hand or auto-allocation)",
    to: ["agent"], cc: [], exclude: [], excludeActor: false,
    replyTo: "none", audience: "staff", perRecipient: false, link: "staff-login",
    template: "assigneeHtml",
    subject: "Assigned to you — {code} — {customer}",
  },

  /* ───────────── proposal phase (Flow 2) ───────────── */
  proposal_submitted: {
    label: "Proposal approval needed",
    flows: F2,
    trigger: "Ops submit a proposal",
    to: ["deciders"], cc: [], exclude: [], excludeActor: false, decidersOf: "proposal",
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-proposal",
    template: "proposalApprovalHtml",
    subject: "Proposal Approval Needed — {code}",
    notes: "Option and line titles are price-stripped and HTML-escaped. No option PDFs (they carry prices).",
  },
  proposal_ready: {
    label: "Proposal ready (requester)",
    flows: F2,
    trigger: "Ops submit a proposal",
    to: ["requester"], cc: [], exclude: ["deciders"], excludeActor: false, decidersOf: "proposal",
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "proposalReadyHtml",
    subject: "Your travel proposal is ready — {code}",
    notes: "Not sent when the requester is a decider (a Workspace Leader who is the only decider gets the approval email instead).",
  },
  proposal_reminder: {
    label: "Reminder: proposal decision pending",
    flows: F2,
    trigger: "Reminder job: proposal still awaiting a decision 24h, 48h, 72h after it was submitted",
    to: ["deciders"], cc: [], exclude: [], excludeActor: false, decidersOf: "proposal",
    replyTo: "desk", audience: "customer", perRecipient: true, link: "decision-proposal",
    template: "proposalApprovalHtml",
    subject: "Reminder {n} of 3: Proposal Approval Needed — {code}",
    notes: "At most 3. Stops as soon as the proposal is decided or the request is cancelled or revoked.",
  },
  proposal_approved: {
    label: "Proposal approved (requester)",
    flows: F2,
    trigger: "Approver or Workspace Leader approves the proposal (or ops record it on the customer's behalf)",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "proposalApprovedHtml",
    subject: "Your Travel Proposal Has Been Approved — {code}",
  },
  proposal_declined: {
    label: "Proposal declined (requester)",
    flows: F2,
    trigger: "Approver or Workspace Leader declines the proposal (or ops record it)",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "proposalDeclinedHtml",
    subject: "Your Travel Proposal Has Been Declined — {code}",
  },
  proposal_changes_requested: {
    label: "Proposal changes requested (requester)",
    flows: F2,
    trigger: "Approver or Workspace Leader requests changes (or ops record it)",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "proposalChangesRequestedHtml",
    subject: "Changes requested on your travel proposal — {code}",
  },
  proposal_decision_fyi: {
    label: "Proposal decided (other deciders)",
    flows: F2,
    trigger: "Any proposal decision (approve, decline, request changes)",
    to: ["deciders"], cc: [], exclude: ["requester"], excludeActor: true, decidersOf: "proposal",
    replyTo: "desk", audience: "customer", perRecipient: false, link: "none",
    template: "decisionFyiHtml",
    subject: "Proposal {approved|declined|sent back for changes} — {code}",
    notes: "Recorded on the customer's behalf: the decider is shown as Plumtrips Travel Desk and nobody is the actor.",
  },
  ops_proposal_outcome: {
    label: "Proposal outcome (ops)",
    flows: F2,
    trigger: "Any proposal decision (approve, decline, request changes)",
    to: ["desk"], cc: ["agent", "proposalStaff"], exclude: [], excludeActor: true,
    replyTo: "none", audience: "staff", perRecipient: false, link: "staff-login",
    template: "deskProposalOutcomeHtml",
    subject: "Proposal {approved|declined|changes requested} — {code} — {customer}",
    notes: "CC: the assigned agent and the staff who drafted/submitted it (not the staff member who recorded the decision).",
  },

  /* ───────────── booking (Flow 2 and Flow 3) ───────────── */
  booking_started: {
    label: "Booking in progress",
    flows: BOTH,
    trigger: "Ops start booking (queue or proposal page)",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "progressHtml",
    subject: "Booking in progress — {code}",
  },
  booking_on_hold: {
    label: "Booking on hold",
    flows: BOTH,
    trigger: "Ops put the booking on hold",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "progressHtml",
    subject: "Your booking is on hold — {code}",
  },
  booking_cancelled: {
    label: "Request cancelled by ops",
    flows: BOTH,
    trigger: "Ops cancel the case (queue or proposal page) — refused if already cancelled or completed",
    to: ["requester"], cc: [], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "login",
    template: "progressHtml",
    subject: "Booking Update — Request Cancelled — {code}",
  },
  booking_done: {
    label: "Booking processed",
    flows: BOTH,
    trigger: "Ops mark the booking done (queue or proposal page)",
    to: ["requester"], cc: ["approver", "leaders", "travelAdmins", "closureWatchers"], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "none",
    template: "bookingDoneHtml",
    subject: "Your Booking has been Processed — {customer} ({code})",
    notes: "Carries the booking documents. The request records \"notified\" only once the send succeeds. Approval workflow: the watchers whose step lists booking_done (e.g. the reporting manager) are copied too and get no separate FYI (§24.3 c). A travel-desk request booked by the client's travel admin (\"Booked by us\") sends this same email with their reference and files. A request with several services (completion ALL_SERVICES_BOOKED) says \"all N services booked\" in the subject and body. Names the project and its lead when the request has a project.",
  },
  documents_ready: {
    label: "Documents ready",
    flows: BOTH,
    trigger: "A customer document (ticket / voucher / document) is added to a booking whose request is already booked — or, for a request with several services (completion ALL_SERVICES_BOOKED), a service is confirmed while others are still to book",
    to: ["requester"], cc: ["approver", "leaders", "travelAdmins", "closureWatchers"], exclude: [], excludeActor: false,
    replyTo: "desk", audience: "customer", perRecipient: false, link: "none",
    template: "documentsReadyHtml",
    subject: "Your travel documents — {customer} ({code})",
    notes: "Same recipients as \"Booking processed\" (a partner lead case: the student only). Carries only the documents not sent before — once per new set, never a file twice. No prices, no links. Several services: while some are still to book the subject and body name the service just booked and say \"X of Y services booked — more to follow\" (subject: \"Your travel documents — {service} booked (X of Y services booked — more to follow) — {customer} ({code})\"); once all are booked, \"all N services booked\". Names the project and its lead when the request has a project.",
  },
  ops_customer_cancelled: {
    label: "Customer cancelled after approval",
    flows: BOTH,
    trigger: null,
    to: ["desk"], cc: [], exclude: [], excludeActor: false,
    replyTo: "none", audience: "staff", perRecipient: false, link: "staff-login",
    template: "deskNewCaseHtml",
    subject: "Customer cancelled — {code} — {customer}",
    notes: "NOT SENT: customers have no cancel action after approval today (revoke is pending-only). Agreed recipient kept here for when one exists.",
  },

  /* ───────────── delivery ───────────── */
  email_send_failed_alert: {
    label: "Email not delivered",
    flows: BOTH,
    trigger: "Any email above fails its last retry (outbox)",
    to: ["desk"], cc: [], exclude: [], excludeActor: false,
    replyTo: "none", audience: "staff", perRecipient: false, link: "staff-login",
    template: "sendFailureAlertHtml",
    subject: "Email not delivered — {code} — {original subject}",
    notes: "Sent once (never retried or re-alerted). The failure is also listed for staff on the ops queue.",
  },
} satisfies Record<string, EmailEventSpec>;

export type ApprovalEmailEvent = keyof typeof APPROVAL_EMAIL_MAP;

export const ROLE_LABEL: Record<EmailRole, string> = {
  requester: "Requester",
  approver: "Approver",
  leaders: "Workspace Leaders",
  deciders: "Deciders (approver + Workspace Leaders)",
  asker: "Who asked the question",
  agent: "Assigned Travel Desk agent",
  proposalStaff: "Proposal drafter / submitter (staff)",
  desk: "Ops desk (ops@plumtrips.com)",
  watchers: "Watchers (approval workflow, e.g. the reporting manager)",
  travelAdmins: "Client travel admins (approval workflow)",
  deskAdmins: "Client travel admins on the request's travel desk (approval workflow)",
  closureWatchers: "Watchers whose step lists booking_done (approval workflow, e.g. the reporting manager)",
  pendingApprover: "The approver it was waiting on (approval workflow, withdrawn / cancelled before a decision)",
  reportingManager: "The requester's reporting manager (approval workflow, the reporting-manager watcher step)",
};

/** The five people/mailboxes the per-role tables are written for. */
export const ROLE_VIEWS: Array<{ title: string; roles: EmailRole[] }> = [
  { title: "Requester", roles: ["requester"] },
  { title: "Approver", roles: ["approver", "deciders", "asker", "pendingApprover"] },
  { title: "Workspace Leader", roles: ["leaders", "deciders", "asker"] },
  { title: "Assigned ops agent", roles: ["agent", "proposalStaff"] },
  { title: "Ops desk (ops@plumtrips.com)", roles: ["desk"] },
  { title: "Watcher (approval workflow)", roles: ["watchers", "closureWatchers", "reportingManager"] },
  { title: "Client travel admin (approval workflow)", roles: ["travelAdmins", "deskAdmins"] },
];
