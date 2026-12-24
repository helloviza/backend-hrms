// apps/backend/src/routes/approvals.ts
import { Router } from "express";
import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import { requireAuth as verifyToken } from "../middleware/auth.js";
import { requireWorkspace, resolveWorkspaceForUser } from "../middleware/requireWorkspace.js";
import { requireTravelMode } from "../middleware/travelModeGuard.js";
import { requireAnyFeature } from "../middleware/requireFeature.js";

import ApprovalRequest from "../models/ApprovalRequest.js";
import MasterData from "../models/MasterData.js";
import User from "../models/User.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import Proposal from "../models/Proposal.js";

import {
  applyRequestDecision,
  enterOpsQueue,
  DecisionError,
} from "../services/approvalDecisions.js";
import { performRequestAction, passableLeads, canPassToLead, type RequestAction } from "../services/requestActions.js";
import {
  enterTravelDesk,
  isDeskAdmin,
  staffQueueFilter,
  CLIENT_DESK,
} from "../services/travelDeskPhase.js";
import { liveDeskList, emailsOf as deskEmailsOf } from "../services/travelDeskList.js";
import { deskUploadMiddleware, deskSplitUploadMiddleware, storeDeskFiles, splitBody } from "../services/travelDeskUploads.js";
import { checkSplit } from "../services/travelDeskEdits.js";
import { withItemKeys } from "../services/requestItems.js";
import { notifySafely } from "../services/approvalEmails/dispatch.js";
import { listEmailFailures } from "../services/emailOutbox.js";

import { scopedFindById } from "../middleware/scopedFindById.js";

import {
  AnyObj,
  EmailAction,
  DISABLE_EMAILS,
  applyLeaderScopeIfNeeded,
  exactIRegex,
  escapeRegExp,
  frontendBaseUrl,
  getEmailDomain,
  hydrateUserFromDb,
  isManagerOrLeaderOfRequest,
  isOwnerOfRequest,
  isValidObjectId,
  adminQueueAccess,
  stampAdminQueueAccess,
  hasQueueView,
  hasQueueWork,
  queueCaseScope,
  caseInQueueScope,
  normEmail,
  normStr,
  normalizeAction,
  normalizeList,
  parseBool,
  requireApprovalsAdminRead,
  requireApprovalsAdminWrite,
  setNoStore,
  collectRoles,
  sanitizeApprovalForViewer,
  maskPassportsForStaff,
  stripPriceText,
  checkCanRaiseRequest,
} from "./approvals.security.js";

import { revealRequestTraveller } from "../services/requestReveal.js";
import { assertDeskPerson, deskRevealOpen, deskRevealRow, deskRevealScope, DeskRevealRefusal } from "../services/travelDeskReveal.js";
import { resolveIdentityViewer, identityBasisFor, recordIdentityAccess } from "../services/identityPiiAccess.js";
import approvalSearchRouter from "./approvals.search.js";
import { actorNamesOnResponse, actorStamp, hydrateActorName, SYSTEM_ACTOR, isPlaceholderName, personName, userNames } from "../services/actorNames.js";
import travelDeskRouter from "./approvals.travelDesk.js";
import { assignCase, TravelDeskError, flagNeedsReassignment } from "../services/travelDesk.js";
import ApprovalSelectionSnapshot from "../models/ApprovalSelectionSnapshot.js";
import { markRequestDone, notifyRequesterProgress, latestProposalsFor, closedCaseRefusal } from "../services/approvalProgress.js";
import { FinishError, finishPartlyBooked, markDoneRefusal, requestDocumentsVisibleTo, sendRequestDocument } from "../services/bookingDocuments.js";
import { actsAsWorkspaceLeader, getActiveMembership } from "../services/activeMembership.js";
import { travelRequestInboxQuery, TRAVEL_INBOX_SORT, type TravelInboxScope } from "../services/approvalInbox.service.js";
import {
  prepareCartSelections,
  writeSelectionSnapshots,
  cartHasOptionRefs,
  SelectionError,
} from "../services/approvalSearch/cartSelections.js";
import { todayIST } from "../services/approvalItemRules.js";
import {
  prepareCartTravellers,
  loadSelfTraveller,
  fillSelfTravellerGaps,
  TravellerError,
} from "../services/approvalTravellers.js";
import { checkCartItems, CartItemError } from "../services/approvalCartItems.js";
import { inboxBucket, requesterProfiles } from "../services/approvalInbox.js";
import { dateRangeOr400, withDateRange } from "../utils/dateRange.js";
import { withRequestBookings } from "../services/requestBookings.js";
import { CLOSE_REASONS } from "../services/closeReasons.js";
import { activeWorkflowFor } from "../services/approvalWorkflow/store.js";
import { checkPurpose } from "../services/approvalWorkflow/config.js";
import { checkProjectPick, projectHistoryText, projectOptionsFor, type RequestProjectSnapshot } from "../services/workspaceProjects.js";
import {
  buildWorkflowSnapshot,
  WorkflowRoutingError,
  hasWorkflow,
  isWorkflowParticipant,
  resubmitReset,
  stopWorkflowSet,
  workflowViewFor,
} from "../services/approvalWorkflow/engine.js";

import {
  sumBookingAmount,
  pickTripSummary,
  getItemBookingAmount,
  getItemEstimate,
  moneyINR,
  escapeHtml,
} from "./approvals.email.js";

async function syncProposalBookingStatus(proposalId: string, status: "IN_PROGRESS" | "DONE") {
  try {
    const proposal: any = await Proposal.findById(proposalId);
    if (!proposal) return;
    proposal.booking = proposal.booking || {};
    proposal.booking.status = status;
    await proposal.save();
  } catch {
    // non-blocking
  }
}

function sendSelectionError(res: any, e: SelectionError) {
  return res.status(e.status).json({ error: e.message, code: e.code, itemIndex: e.itemIndex });
}

function sendCartItemError(res: any, e: CartItemError) {
  const missing = e.issues[0]?.missing;
  return res.status(e.status).json({ error: e.message, code: e.code, itemIndex: e.itemIndex, field: e.field, missing, issues: e.issues });
}

function sendTravellerError(res: any, e: TravellerError) {
  return res.status(e.status).json({ error: e.message, code: e.code, missing: e.missing });
}

/**
 * Lookup for one request. Plumtrips staff work every tenant's requests from
 * one ops queue (the queue lists are already cross-tenant), but their token
 * carries the HOUSE workspace — scoping their lookups to it 404'd every
 * customer request (7ea09c05 fixed this once; 9d16b4e5 re-scoped it). Staff
 * look up by id; anyone else stays inside their own workspace.
 */
function requestFilterFor(req: AnyObj, id: string) {
  if (!hasQueueView(req)) return { _id: id, workspaceId: req.workspaceObjectId };
  const scope = queueCaseScope(req);
  if (!Object.keys(scope).length) return { _id: id };
  // OWN grant: the caller's cases, plus (as for anyone) their own workspace's.
  return { _id: id, $or: [scope, { workspaceId: req.workspaceObjectId }] };
}

/**
 * Lookup for one request on an /admin (queue) route: staff are held to their
 * queue scope (queueCaseScope — an OWN grant reaches only cases assigned to
 * them; anything else is "not found"). Workspace Leaders on the read routes
 * stay inside their own workspace.
 */
function queueCaseFilter(req: AnyObj, id: string) {
  return hasQueueView(req) ? { _id: id, ...queueCaseScope(req) } : { _id: id, workspaceId: req.workspaceObjectId };
}

/**
 * What this router returns for a request: customers through the one
 * sanitiser (no prices, passport last 4); staff keep prices but also get
 * passport last 4 — the full number only via the audited passport-reveal.
 */
function forViewer(doc: any, req: AnyObj, opts: { releaseDob?: boolean } = {}) {
  return hasQueueView(req) ? maskPassportsForStaff(doc) : sanitizeApprovalForViewer(doc, req.user, opts);
}

/**
 * Customer side, ONE request opened: a Workspace Leader (or staff with the
 * identity grant) gets every traveller's DOB in full — after one
 * IdentityAccessLog row. Lists and every other reader keep the masks
 * (approvals.security.ts maskCustomerDobs); the requester always sees their
 * own. If the log write fails, the DOBs stay masked.
 */
async function customerDobRelease(req: AnyObj, doc: any): Promise<boolean> {
  if (hasQueueView(req)) return false;
  const travellers = (Array.isArray(doc?.cartItems) ? doc.cartItems : []).flatMap((it: any) =>
    Array.isArray(it?.meta?.travellers) ? it.meta.travellers : [],
  );
  if (!travellers.some((t: any) => t?.dob)) return false;
  const viewer = await resolveIdentityViewer(req);
  const basis = identityBasisFor(viewer, null, "view");
  if (!basis || basis === "SELF") return false;
  return recordIdentityAccess(viewer, [
    {
      basis,
      subjectType: "APPROVAL_REQUEST",
      subjectId: String(doc._id),
      workspaceId: doc.workspaceId ?? null,
      surface: "GET /api/approvals/requests/:id",
      fields: ["dob"],
      contextId: String(doc._id),
    },
  ]);
}

/** Ops rows carry their Book Now bookings (`_bookings`: the queue buttons); nobody else gets them. */
const staffBookings = <T extends AnyObj>(req: AnyObj, rows: T[]) => (hasQueueView(req) ? withRequestBookings(rows) : Promise.resolve(rows));

// The access token carries no name: every auth on this router (router-level
// and per-route — each one re-reads the token) fills req.user.name, so writes
// name the person who clicked.
const requireAuth = (req: any, res: any, next: any) => verifyToken(req, res, () => hydrateActorName(req, res, next));

const router = Router();
router.use(requireAuth);
router.use(requireWorkspace);
// Ops queue access (Access Console "Admin Queue" grant, or SUPERADMIN / HOUSE
// ADMIN for oversight), resolved once for every route below.
router.use(stampAdminQueueAccess);
// Activity rows name people (profile name), never ids; customers see staff as
// "Plumtrips Travel Desk" (services/actorNames.ts).
router.use(actorNamesOnResponse((req) => hasQueueView(req)));
// Flow 2 (approvalFlowEnabled) and Flow 3 (approvalDirectEnabled) share this
// router: request form, search, my requests, inbox, booking history. Which
// flow a route serves is decided per-route by requireTravelMode.
router.use(requireAnyFeature("approvalFlowEnabled", "approvalDirectEnabled"));

// Live TBO search for the request form (price-free). Own gates inside.
// Approval workflow requestOnlyMode: no search at all for this workspace.
router.use("/search", async (req: AnyObj, res, next) => {
  try {
    const wf = await activeWorkflowFor(req.workspaceObjectId);
    if (wf?.requestOnlyMode) {
      return res.status(403).json({
        error: "Your company raises requests without searching. Describe what you need and the travel desk books it.",
        code: "REQUEST_ONLY_MODE",
      });
    }
    next();
  } catch (err) {
    next(err);
  }
}, approvalSearchRouter);
// Travel Desk team settings + Assign picker (staff only, own guard inside).
router.use("/travel-desk", travelDeskRouter);

/**
 * The caller's ops-queue access — the ONE rule the queue page, its nav link
 * and every queue API share (adminQueueAccess in approvals.security.ts), so
 * page and API can never disagree. Customers get { view: false, work: false }.
 */
router.get("/queue-access", async (req: AnyObj, res) => {
  setNoStore(res);
  const a = await adminQueueAccess(req);
  res.json({ ok: true, view: a.view, work: a.work, via: a.via, scope: a.scope });
});

/* ───────────────────────── old queue uploads (read only) ───────────────────────── */

const approvalsUploadRoot = path.join(process.cwd(), "uploads", "approvals");
if (!fs.existsSync(approvalsUploadRoot)) {
  fs.mkdirSync(approvalsUploadRoot, { recursive: true });
}

/* ────────────────────────────────────────────────────────────────
 * Workspace helpers
 * ──────────────────────────────────────────────────────────────── */

async function resolveCustomerWorkspaceByAnyId(customerId: string) {
  const raw = String(customerId || "").trim();
  if (!raw) return null;

  const byCustomerId = await CustomerWorkspace.findOne({ customerId: raw }).lean().exec();
  if (byCustomerId) return byCustomerId as any;

  if (isValidObjectId(raw)) {
    const byId = await CustomerWorkspace.findById(raw).lean().exec();
    if (byId) return byId as any;
  }

  return null;
}

async function resolveCustomerNameFromMasterData(customerId: string) {
  const raw = String(customerId || "").trim();
  if (!raw) return null;

  if (isValidObjectId(raw)) {
    const doc = await MasterData.findById(raw).lean().exec();
    if (doc) {
      const name =
        normStr((doc as any).businessName) ||
        normStr((doc as any).name) ||
        normStr((doc as any).companyName) ||
        normStr((doc as any)?.payload?.businessName) ||
        normStr((doc as any)?.payload?.name) ||
        "Workspace";
      return { doc, name };
    }
  }
  return null;
}


async function pickApproverEmail(opts: { customerId: string; actorEmail: string }) {
  const { customerId, actorEmail } = opts;

  const ws = await resolveCustomerWorkspaceByAnyId(customerId);
  if (!ws) return { ws: null as any, approverEmail: "", leaderEmails: [] as string[] };

  const wsCustomerId = String(ws.customerId || "").trim() || customerId;

  const leaders = await CustomerMember.find({
    customerId: wsCustomerId,
    role: "WORKSPACE_LEADER",
    isActive: { $ne: false },
  })
    .lean()
    .exec();

  const leaderEmails = leaders.map((m: any) => normEmail(m.email)).filter(Boolean);

  const wsApprovers = (Array.isArray((ws as any).defaultApproverEmails)
    ? (ws as any).defaultApproverEmails
    : normalizeList((ws as any).defaultApproverEmails)
  )
    .map(normEmail)
    .filter(Boolean);

  let approverEmail = wsApprovers[0] || "";

  if (!approverEmail) {
    approverEmail = leaderEmails[0] || "";
  }

  if (!approverEmail && leaderEmails.includes(normEmail(actorEmail))) {
    approverEmail = normEmail(actorEmail);
  }

  return { ws, approverEmail, leaderEmails };
}

/**
 * Nobody approves their own request (Flow 2 and Flow 3 alike):
 *   - requester is a Workspace Leader → auto-approved, there is no one above
 *   - requester is the resolved approver → routed to a Workspace Leader
 *   - otherwise → the resolved approver
 * Returns approverEmail "" when the requester is the approver and the
 * workspace has no other leader to route to.
 */
function resolveSubmitRouting(opts: {
  approverEmail: string;
  leaderEmails: string[];
  actorEmail: string;
  actorIsLeader: boolean;
}) {
  const actor = normEmail(opts.actorEmail);
  if (opts.actorIsLeader) {
    return { approverEmail: actor, autoApprove: true, routedToLeader: false };
  }
  if (normEmail(opts.approverEmail) === actor) {
    const leader = opts.leaderEmails.map(normEmail).find((e) => e && e !== actor) || "";
    return { approverEmail: leader, autoApprove: false, routedToLeader: true };
  }
  return { approverEmail: normEmail(opts.approverEmail), autoApprove: false, routedToLeader: false };
}

const ACCOUNT_NOT_FOUND = { error: "We couldn't find your account. Please sign in again.", code: "ACCOUNT_NOT_FOUND" };


/* ────────────────────────────────────────────────────────────────
 * Admin queue query helpers
 * ──────────────────────────────────────────────────────────────── */

function adminStateIn(list: Array<string | null>) {
  return { $in: list };
}

/**
 * Staff queue lists. A request that never reached Plumtrips — waiting at the
 * client's travel desk, booked by the client, or withdrawn there (§24.3 b,
 * services/travelDeskPhase.ts) — is in none of them.
 */
export function adminQueueFilter(kind: "approved_active" | "pending" | "done" | "rejected") {
  return staffQueueFilter(adminQueueFilterRaw(kind));
}

function adminQueueFilterRaw(kind: "approved_active" | "pending" | "done" | "rejected") {
  if (kind === "pending") {
    return {
      status: "approved",
      adminState: adminStateIn([null, "", "pending"]),
    };
  }

  if (kind === "approved_active") {
    return {
      status: "approved",
      adminState: adminStateIn([null, "", "pending", "assigned", "in_progress", "on_hold"]),
    };
  }

  if (kind === "done") {
    return {
      status: "approved",
      $or: [{ adminState: "done" }, { "history.action": "admin_done" }],
    };
  }

  return {
    $or: [
      { status: "declined" },
      { adminState: "cancelled" },
      { "meta.revoked": true },
      { "history.action": "admin_cancelled" },
    ],
  };
}

function buildAdminApprovedQueryFromParams(req: AnyObj) {
  const includeClosed = parseBool(req.query?.includeClosed);
  const adminStateRaw = normStr(req.query?.adminState || "").toLowerCase();
  const q = normStr(req.query?.q || "");

  let filter: AnyObj = includeClosed
    ? {
        $or: [
          { status: "approved" },
          { status: "declined" },
          { adminState: "cancelled" },
          { "meta.revoked": true },
          { "history.action": "admin_cancelled" },
        ],
      }
    : { status: "approved" };

  if (adminStateRaw) {
    if (adminStateRaw === "done") {
      filter = {
        status: "approved",
        $or: [{ adminState: "done" }, { "history.action": "admin_done" }],
      };
    } else if (adminStateRaw === "pending") {
      filter = { status: "approved", adminState: adminStateIn([null, "", "pending"]) };
    } else if (adminStateRaw === "active" || adminStateRaw === "open") {
      filter = {
        status: "approved",
        adminState: adminStateIn([null, "", "pending", "assigned", "in_progress", "on_hold"]),
      };
    } else if (adminStateRaw === "assigned") {
      filter = { status: "approved", adminState: "assigned" };
    } else if (adminStateRaw === "in_progress") {
      filter = { status: "approved", adminState: "in_progress" };
    } else if (adminStateRaw === "on_hold" || adminStateRaw === "hold") {
      filter = { status: "approved", adminState: "on_hold" };
    } else if (adminStateRaw === "cancelled" || adminStateRaw === "canceled") {
      filter = {
        $or: [
          { status: "declined" },
          { adminState: "cancelled" },
          { "meta.revoked": true },
          { "history.action": "admin_cancelled" },
        ],
      };
    } else if (adminStateRaw === "any" || adminStateRaw === "all") {
      filter = includeClosed
        ? {
            $or: [
              { status: "approved" },
              { status: "declined" },
              { adminState: "cancelled" },
              { "meta.revoked": true },
              { "history.action": "admin_cancelled" },
            ],
          }
        : { status: "approved" };
    }
  } else if (!includeClosed) {
    filter = adminQueueFilter("approved_active");
  }

  if (q) {
    const rx = new RegExp(escapeRegExp(q), "i");
    filter = {
      $and: [
        filter,
        {
          $or: [
            { ticketId: rx },
            { customerName: rx },
            { customerId: rx },
            { frontlinerEmail: rx },
            { managerEmail: rx },
            { approvedByEmail: rx },
          ],
        },
      ],
    };
  }

  // Never a request that is only with the client's travel desk (§24.3 b).
  return { includeClosed, adminState: adminStateRaw, q, filter: staffQueueFilter(filter) };
}

/* ────────────────────────────────────────────────────────────────
 * L1: Submit approval request
 * POST /api/approvals/requests
 * ──────────────────────────────────────────────────────────────── */

router.post("/requests", requireAuth, requireWorkspace, requireTravelMode("APPROVAL_FLOW", "APPROVAL_DIRECT"), async (req: AnyObj, res, next) => {
  try {
    const user = req.user;
    const sub = String(user?.sub || user?._id || "");
    const email = normEmail(user?.email);
    // The requester's real name, from the profile (first + last, else the
    // claimed traveller profile) — never the token's name, which can be stale
    // or the "Workspace User" placeholder an account was created with.
    const profileNames = await userNames([sub, email]);
    const tokenName = normStr(user?.name || user?.firstName || "");
    const notEmail = (v: any) => (v && !String(v).includes("@") ? String(v) : "");
    const requesterDisplayName =
      notEmail(profileNames.get(sub)) ||
      notEmail(profileNames.get(email)) ||
      (tokenName && !isPlaceholderName(tokenName) ? tokenName : "") ||
      email?.split("@")[0] ||
      "User";
    const name = requesterDisplayName;

    // SBT users must book directly — block approval flow
    // WORKSPACE_LEADER always bypasses SBT/canRaiseRequest restrictions
    const refusal = await checkCanRaiseRequest(req);
    if (refusal) return res.status(refusal.status).json(refusal.body);

    const { customerId: bodyCustomerId, cartItems: rawCartItems, comments, ticketId } = req.body || {};

    // Customer + workspace come from the login, never the body: a body
    // customerId used to pick another company's approver, leaders and name.
    // (SUPERADMIN skips requireWorkspace's lookup, so resolve theirs here.)
    const loginWs: any = req.workspace?._id ? req.workspace : await resolveWorkspaceForUser(user);
    if (!loginWs?._id) {
      return res.status(400).json({
        error: "Your login isn't linked to a customer workspace. Ask your admin to link it.",
        code: "NO_CUSTOMER_WORKSPACE",
      });
    }
    const cid = String(loginWs.customerId || loginWs._id);

    // Staff have no raise-on-behalf path: a request naming another customer
    // (or another workspace) is refused rather than filed under the wrong one.
    // Anyone else's stray customerId is ignored.
    const otherCustomer = normStr(bodyCustomerId);
    const namesOther = Boolean(otherCustomer) && otherCustomer !== cid && otherCustomer !== String(loginWs._id);
    if (hasQueueView(req) && (namesOther || String(req.workspaceObjectId || "") !== String(loginWs._id))) {
      return res.status(403).json({
        error: "Requests can't be raised on behalf of a customer. The customer's own user must raise it.",
        code: "STAFF_ON_BEHALF_NOT_SUPPORTED",
      });
    }

    if (!Array.isArray(rawCartItems) || rawCartItems.length === 0) {
      return res.status(400).json({ error: "cartItems is required" });
    }

    // Client-sent meta.selection is dropped; meta.optionRef → server-built selection.
    // Self traveller comes from the requester's own profile, never the client.
    let prepared: Awaited<ReturnType<typeof prepareCartSelections>>;
    try {
      // Same per-service rules as the request form (approvalItemRules.ts).
      const checked = checkCartItems(
        await prepareCartTravellers({
          cartItems: rawCartItems,
          workspaceId: req.workspaceObjectId,
          ownerUserId: sub,
        }),
      );
      prepared = await prepareCartSelections({
        cartItems: checked,
        userId: sub,
        workspaceId: req.workspaceObjectId,
      });
    } catch (e) {
      if (e instanceof TravellerError) return sendTravellerError(res, e);
      if (e instanceof CartItemError) return sendCartItemError(res, e);
      if (e instanceof SelectionError) return sendSelectionError(res, e);
      throw e;
    }
    const { cartItems, snapshots } = prepared;

    const picked = await pickApproverEmail({
      customerId: cid,
      actorEmail: email,
    });
    const { ws, leaderEmails } = picked;

    // Approval workflow in force for this workspace (published + enabled)?
    // None = today's routing below, unchanged.
    const workflowVersion = await activeWorkflowFor(req.workspaceObjectId);
    let workflowBuilt: Awaited<ReturnType<typeof buildWorkflowSnapshot>> | null = null;
    let requestProject: RequestProjectSnapshot | null = null;
    if (workflowVersion) {
      // D8: the trip's purpose, from the workspace's list.
      const purpose = checkPurpose(workflowVersion, req.body?.purpose);
      if (purpose.ok === false) {
        const bad = purpose as Extract<typeof purpose, { ok: false }>;
        return res.status(400).json({ error: bad.error, code: "PURPOSE_REQUIRED", field: "purpose" });
      }
      // §8 (cstep-config-audit): the project and its lead, as the form offers them.
      const pick = await checkProjectPick(workflowVersion.project?.mode || "OFF", req.workspaceObjectId, { id: sub, email }, req.body?.project);
      if (pick.ok === false) {
        const bad = pick as Extract<typeof pick, { ok: false }>;
        return res.status(400).json({ error: bad.error, code: bad.code, field: "project" });
      }
      requestProject = pick.project;
      // Request-only mode: nothing was searched, so nothing can be picked.
      if (workflowVersion.requestOnlyMode && snapshots.length) {
        return res.status(400).json({ error: "Your company raises requests without picking a fare or hotel.", code: "REQUEST_ONLY_MODE" });
      }
      try {
        workflowBuilt = await buildWorkflowSnapshot({
          purpose: (purpose as any).purpose,
          project: requestProject ? { projectId: requestProject.projectId, leadUserId: requestProject.leadUserId } : null,
          version: workflowVersion,
          ws: ws || loginWs,
          workspaceId: req.workspaceObjectId,
          requester: { id: sub, email },
          leaderEmails,
          actorIsLeader: leaderEmails.includes(email) || (await actsAsWorkspaceLeader(req)),
        });
      } catch (e) {
        if (e instanceof WorkflowRoutingError) return res.status(e.status).json({ error: e.message, code: e.code });
        throw e;
      }
    }

    const routing = workflowBuilt
      ? {
          approverEmail: workflowBuilt.autoApprove ? email : workflowBuilt.approver?.email || "",
          autoApprove: workflowBuilt.autoApprove,
          routedToLeader: false,
        }
      : resolveSubmitRouting({
          approverEmail: picked.approverEmail,
          leaderEmails,
          actorEmail: email,
          actorIsLeader: leaderEmails.includes(email) || (await actsAsWorkspaceLeader(req)),
        });
    const approverEmail = routing.approverEmail;
    const isSelfApproval = routing.autoApprove;

    let customerName = "Workspace";
    let customerEmailDomain = "";
    let finalCustomerId = cid;
    let wsInternalId: string | null = null;

    if (ws) {
      customerName = normStr((ws as any).companyName || (ws as any).name || (ws as any).displayName || "") || "Workspace";
      customerEmailDomain = leaderEmails[0] ? getEmailDomain(leaderEmails[0]) : "";
      finalCustomerId = String((ws as any).customerId || cid);
      wsInternalId = String((ws as any)._id || "");
    } else {
      const legacy = await resolveCustomerNameFromMasterData(cid);
      if (legacy) {
        customerName = legacy.name;
        customerEmailDomain =
          getEmailDomain(normEmail((legacy.doc as any).email)) ||
          getEmailDomain(normEmail((legacy.doc as any)?.payload?.email));
      }
    }

    if (!approverEmail && routing.routedToLeader) {
      return res.status(400).json({
        error:
          "You are this workspace's approver and there is no Workspace Leader to approve your request. Ask your admin to add a Workspace Leader.",
        code: "NO_APPROVER_ABOVE_REQUESTER",
      });
    }

    if (!approverEmail) {
      return res.status(400).json({
        error:
          "Approver not configured. Please set defaultApproverEmails in customerworkspaces (or ensure a WORKSPACE_LEADER exists).",
        debug:
          process.env.NODE_ENV !== "production"
            ? {
                customerId: cid,
                resolvedWorkspace: Boolean(ws),
                workspaceId: wsInternalId,
                leaders: leaderEmails,
                defaultApproverEmails: ws ? (ws as any).defaultApproverEmails || [] : [],
              }
            : undefined,
      });
    }

    const mgrUser: any = await User.findOne({ email: exactIRegex(approverEmail) }).lean().exec();

    const managerId = String(mgrUser?.sub || mgrUser?._id || "");
    const managerName = personName(mgrUser) || "Approver";

    // Resolve workspace travel flow (requireTravelMode attaches req.workspace)
    const wsTravelFlow =
      (req as any).workspace?.config?.travelFlow ||
      (req as any).workspace?.travelMode ||
      "";
    const isDirectFlow = wsTravelFlow === "APPROVAL_DIRECT";
    // §24.3 b: a Workspace Leader's own (auto-approved) request goes to the
    // client's travel desk too when the workflow has one.
    const selfToDesk = isSelfApproval && !!workflowBuilt?.workflow?.travelDesk?.enabled;

    const doc: any = await ApprovalRequest.create({
      workspaceId: req.workspaceObjectId,
      ticketId: ticketId ? String(ticketId) : undefined,

      customerId: finalCustomerId,
      customerName,
      customerEmailDomain: customerEmailDomain || undefined,

      frontlinerId: sub,
      frontlinerEmail: email,
      frontlinerName: requesterDisplayName || undefined,

      managerId: managerId || undefined,
      managerEmail: approverEmail,
      managerName,

      status: isSelfApproval ? "approved" : "pending",
      adminState: isSelfApproval ? (selfToDesk ? "client_desk" : "pending") : undefined,
      stage: !isSelfApproval ? "REQUEST_RAISED" : isDirectFlow ? "REQUEST_APPROVED" : "PROPOSAL_PENDING",
      // Service keys only under an approval workflow; without one a service's key is its position.
      cartItems: workflowBuilt ? withItemKeys(cartItems) : cartItems,
      comments: comments ? String(comments) : undefined,

      ...(isSelfApproval
        ? { approvedByEmail: approverEmail, approvedByName: managerName }
        : {}),
      ...(workflowBuilt ? { workflow: workflowBuilt.workflow } : {}),
      ...(requestProject ? { project: requestProject } : {}),

      meta: {
        ...(wsInternalId ? { customerWorkspaceId: wsInternalId } : {}),
        ccLeaders: leaderEmails,
        travelFlow: wsTravelFlow || "APPROVAL_FLOW",
        ...(isSelfApproval ? { selfApproved: true, selfApprovedReason: "WL_IS_REQUESTER" } : {}),
        ...(routing.routedToLeader ? { routedToLeaderReason: "REQUESTER_IS_APPROVER" } : {}),
        ...(selfToDesk ? { travelDesk: { state: "WAITING", since: new Date() } } : {}),
      },

      history: [
        {
          action: "submitted",
          at: new Date(),
          by: sub || "unknown",
          comment: comments ? String(comments).trim() : undefined,
          userEmail: email,
          userName: name,
          ...actorStamp(req.user, hasQueueView(req) ? "staff" : "customer"),
          actorName: name,
        },
        ...(requestProject
          ? [
              {
                action: "project_selected",
                at: new Date(),
                by: sub || "unknown",
                comment: projectHistoryText(requestProject),
                userEmail: email,
                userName: name,
                ...actorStamp(req.user, "customer"),
                actorName: name,
              },
            ]
          : []),
        ...(isSelfApproval
          ? [
              {
                action: "approved",
                at: new Date(),
                by: sub || "unknown",
                comment: "Auto-approved — requester is a Workspace Leader (no one above to approve).",
                userEmail: email,
                userName: name,
                ...SYSTEM_ACTOR,
              },
            ]
          : []),
      ],
    });

    if (snapshots.length) {
      await writeSelectionSnapshots({
        requestId: doc._id,
        workspaceId: req.workspaceObjectId,
        userId: sub,
        snapshots,
        prune: false,
      });
    }

    // Who hears about a submit is the email map (services/approvalEmails/map.ts).
    if (isSelfApproval) {
      // Auto-approved (Workspace Leader is the requester): the requester is
      // told, and it goes straight into the ops queue (auto-allocation + the
      // desk hears). Leaders get no "approval needed" — nothing to decide.
      await notifySafely("request_auto_approved", { ar: doc });
      if (workflowBuilt) {
        // Approval workflow: the watchers (D9) and the client's travel admins (D1) hear it is approved.
        await Promise.all([
          notifySafely("request_watcher_fyi", { ar: doc, watcherEvent: "approved", actorName: managerName }),
          selfToDesk ? enterTravelDesk(doc, managerName) : notifySafely("request_travel_admin_fyi", { ar: doc, actorName: managerName }),
        ]);
      }
      if (!selfToDesk) await enterOpsQueue(doc, managerName);
    } else {
      await Promise.all([
        notifySafely("request_submitted_approver", { ar: doc }),
        notifySafely("request_submitted_leaders", { ar: doc }),
        notifySafely("request_submitted_confirmation", { ar: doc }),
        ...(workflowBuilt ? [notifySafely("request_watcher_fyi", { ar: doc, watcherEvent: "submitted" })] : []),
      ]);
    }
    if (DISABLE_EMAILS) {
      doc.history = Array.isArray(doc.history) ? doc.history : [];
      doc.history.push({
        action: "email_skipped",
        at: new Date(),
        by: sub || "unknown",
        comment: "DISABLE_EMAILS enabled — skipped sending emails.",
        userEmail: email,
        userName: name,
      });
      await doc.save();
    }

    res.json({ ok: true, request: forViewer(doc, req), message: "Submitted for approval" });
  } catch (err) {
    next(err);
  }
});

/**
 * GET /api/approvals/self-traveller — the caller's own traveller details for
 * the request form's read-only "You" card: their claimed profile (My Profile),
 * passport last 4 for customers, plus what is missing. Never the company
 * travellers list.
 */
router.get("/self-traveller", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    const sub = String(req.user?.sub || req.user?._id || "");
    const result = await loadSelfTraveller(req.workspaceObjectId, sub);
    setNoStore(res);
    res.json({
      ok: true,
      ...result,
      traveller: result.traveller ? forViewer(result.traveller, req) : null,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * PATCH /api/approvals/self-traveller — the request form's inline fields
 * (audit §27): fills what the caller's OWN profile is missing (date of birth,
 * nationality, passport number and expiry, phone). Empty fields only; the
 * profile claimed by this login only. Returns the refreshed "You" card.
 */
router.patch("/self-traveller", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    const sub = String(req.user?.sub || req.user?._id || "");
    const { filled } = await fillSelfTravellerGaps(req.workspaceObjectId, sub, req.body || {}, todayIST());
    const result = await loadSelfTraveller(req.workspaceObjectId, sub);
    setNoStore(res);
    res.json({ ok: true, filled, ...result, traveller: result.traveller ? forViewer(result.traveller, req) : null });
  } catch (err: any) {
    if (err instanceof TravellerError) {
      return res.status(err.status || 400).json({ ok: false, code: err.code, message: err.message, ...(err.missing ? { field: err.missing[0] } : {}) });
    }
    next(err);
  }
});

/**
 * GET /api/approvals/request-context — what the request form shows around the
 * cart: the company's name and who a new request goes to, resolved with the
 * same routing POST /requests uses. Names only: never an email or an id.
 *   approver.status  ok         — goes to approver.name
 *                    auto       — requester is a Workspace Leader; approved on submit
 *                    no_leader  — requester is the approver and no leader is above them
 *                    none       — no approver configured
 */
router.get("/request-context", requireAuth, requireWorkspace, requireTravelMode("APPROVAL_FLOW", "APPROVAL_DIRECT"), async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const user = req.user;
    const email = normEmail(user?.email);
    const loginWs: any = req.workspace?._id ? req.workspace : await resolveWorkspaceForUser(user);
    if (!loginWs?._id) return res.json({ ok: true, companyName: "", approver: { status: "none" } });

    const picked = await pickApproverEmail({ customerId: String(loginWs.customerId || loginWs._id), actorEmail: email });

    // Approval workflow in force: the same resolution the submit will run (nothing is written).
    const wfVersion = await activeWorkflowFor(req.workspaceObjectId);
    if (wfVersion) {
      const companyName = normStr((picked.ws as any)?.name || (picked.ws as any)?.displayName || loginWs.name || "");
      const requester = { id: String(req.user?.sub || req.user?._id || ""), email };
      const projectMode = wfVersion.project?.mode || "OFF";
      const form = {
        requestOnlyMode: !!wfVersion.requestOnlyMode,
        purpose: { required: !!wfVersion.purpose?.required, options: wfVersion.purpose?.options || [] },
        // §8: the projects this requester may pick, with their leads (names and locations only).
        // Absent when the workflow does not ask for a project (the response stays as before).
        ...(projectMode !== "OFF" ? { project: { mode: projectMode, options: await projectOptionsFor(req.workspaceObjectId, requester) } } : {}),
      };
      // The approver preview for the project / lead picked so far (an invalid pick previews without one).
      const pick =
        projectMode !== "OFF" && req.query?.projectId
          ? await checkProjectPick(projectMode, req.workspaceObjectId, requester, { projectId: req.query.projectId, leadUserId: req.query.leadUserId })
          : null;
      const chosen = pick?.ok ? (pick as any).project : null;
      try {
        const built = await buildWorkflowSnapshot({
          project: chosen ? { projectId: chosen.projectId, leadUserId: chosen.leadUserId } : null,
          version: wfVersion,
          ws: picked.ws || loginWs,
          workspaceId: req.workspaceObjectId,
          requester: { id: String(req.user?.sub || req.user?._id || ""), email },
          leaderEmails: picked.leaderEmails,
          actorIsLeader: picked.leaderEmails.includes(email) || (await actsAsWorkspaceLeader(req)),
        });
        const first = built.workflow.steps[built.workflow.currentStep];
        const approver = built.autoApprove
          ? { status: "auto" }
          : { status: "ok", name: built.approver?.name || "Your approver", step: first?.label, note: first?.routingNote || undefined };
        const watchers = built.workflow.steps
          .filter((s) => s.status === "WATCHING")
          .map((s) => ({ label: s.label, names: s.assignees.map((a) => a.name || "") }));
        return res.json({ ok: true, companyName, approver, workflow: { ...form, watchers } });
      } catch (e) {
        if (e instanceof WorkflowRoutingError) return res.json({ ok: true, companyName, approver: { status: "none", message: e.message }, workflow: form });
        throw e;
      }
    }

    const routing = resolveSubmitRouting({
      approverEmail: picked.approverEmail,
      leaderEmails: picked.leaderEmails,
      actorEmail: email,
      actorIsLeader: picked.leaderEmails.includes(email) || (await actsAsWorkspaceLeader(req)),
    });
    const companyName = normStr((picked.ws as any)?.name || (picked.ws as any)?.displayName || loginWs.name || "");

    let approver: { status: string; name?: string };
    if (routing.autoApprove) approver = { status: "auto" };
    else if (!routing.approverEmail) approver = { status: routing.routedToLeader ? "no_leader" : "none" };
    else {
      const u: any = await User.findOne({ email: exactIRegex(routing.approverEmail) }).select("name firstName lastName").lean();
      const name = normStr(u?.name) || normStr([u?.firstName, u?.lastName].filter(Boolean).join(" "));
      approver = { status: "ok", name: name || "Your approver" };
    }
    res.json({ ok: true, companyName, approver });
  } catch (err) {
    next(err);
  }
});

router.get("/requests/mine", requireAuth, requireWorkspace, requireTravelMode("APPROVAL_FLOW", "APPROVAL_DIRECT"), async (req: AnyObj, res, next) => {
  try {
    // SBT users must not access approval flow — sbtEnabled in the session's
    // company; an account that can't be read is refused, not let through.
    // Workspace Leaders (of the session's company) are exempt, as for raising.
    const am = await getActiveMembership(req);
    if (!am) return res.status(403).json(ACCOUNT_NOT_FOUND);
    if (am.flags.sbtEnabled === true && !(await actsAsWorkspaceLeader(req))) {
      return res.status(403).json({ error: "SBT users cannot access approval requests.", code: "SBT_USER_CANNOT_ACCESS_APPROVALS" });
    }

    const sub = String(req.user?.sub || req.user?._id || "");
    const email = normEmail(req.user?.email);
    // ?from&to&by — narrows only (utils/dateRange.ts).
    const range = dateRangeOr400(req, res);
    if (range === false) return;

    const rows = await ApprovalRequest.find(
      withDateRange(
        {
          $or: [{ frontlinerId: sub }, { frontlinerEmail: exactIRegex(email) }],
          workspaceId: req.workspaceObjectId,
        },
        range,
      ),
    )
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()
      .exec();

    // The latest submitted-or-later proposal per request, so My Requests can
    // link to the requester's read-only proposal view.
    const proposals = await latestProposalsFor(rows.map((r: any) => r._id));
    const safeRows = rows.map((r: any) => ({
      ...forViewer(r, req),
      _proposal: proposals.get(String(r._id)) || undefined,
    }));
    res.json({ rows: safeRows });
  } catch (err) {
    next(err);
  }
});

/**
 * Approval workflow: the requests this caller WATCHES (e.g. as the reporting
 * manager) — the inbox's FYI tab. View only: rows carry _workflow with
 * canDecide false, and no decision is accepted from a watcher anywhere.
 */
async function watcherFyiRows(req: AnyObj, email: string, range: any) {
  if (!email) return [];
  const rows = await ApprovalRequest.find(
    withDateRange(
      { workspaceId: req.workspaceObjectId, "workflow.watcherEmails": email, frontlinerEmail: { $not: exactIRegex(email) } },
      range,
    ),
  )
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(200)
    .lean()
    .exec();
  const profiles = await requesterProfiles(req.workspaceObjectId, rows);
  const out: AnyObj[] = [];
  for (const r of rows as AnyObj[]) {
    if (r?.meta?.revoked) continue;
    out.push({
      ...forViewer(r, req),
      _bucket: "fyi",
      _requester: profiles.get(String(r.frontlinerId || "")) || undefined,
      _workflow: await workflowViewFor(r, email),
    });
  }
  return out;
}

/**
 * Approval workflow travel desk (§24.3 b): the approved requests waiting for
 * this caller as one of the request's travel admins — the inbox's "Travel
 * desk" tab. Their own requests included (a travel admin is not an approver).
 */
async function travelDeskRows(req: AnyObj, email: string, range: any) {
  if (!email) return [];
  const booked = await deskBookedRows(req, email, range);
  const rows = await ApprovalRequest.find(
    withDateRange({ workspaceId: req.workspaceObjectId, status: "approved", adminState: CLIENT_DESK, "workflow.travelDesk.adminEmails": email }, range),
  )
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(200)
    .lean()
    .exec();
  const profiles = await requesterProfiles(req.workspaceObjectId, rows);
  const out: AnyObj[] = [];
  for (const r of rows as AnyObj[]) {
    out.push({
      ...forViewer(r, req),
      _bucket: "travel_desk",
      _requester: profiles.get(String(r.frontlinerId || "")) || undefined,
      _workflow: await workflowViewFor(r, email),
    });
  }
  return [...out, ...booked];
}

/**
 * The requests the caller's travel desk booked itself ("Booked by us", or
 * services kept in a split) whose details the desk may still show — until the
 * day after the last date of those services (services/travelDeskReveal.ts).
 * Only for someone on the company's desk list now. Tab "Booked by our desk".
 */
async function deskBookedRows(req: AnyObj, email: string, range: any): Promise<AnyObj[]> {
  try {
    await assertDeskPerson(req.workspace, email, String(req.user?.sub || req.user?._id || ""));
  } catch {
    return [];
  }
  const rows = await ApprovalRequest.find(
    withDateRange(
      {
        workspaceId: req.workspaceObjectId,
        status: "approved",
        adminState: { $ne: "cancelled" },
        "workflow.travelDesk.enabled": true,
        $or: [{ "meta.travelDesk.state": "BOOKED" }, { "meta.travelDesk.split": true }],
      },
      range,
    ),
  )
    .sort({ updatedAt: -1, createdAt: -1 })
    .limit(200)
    .lean()
    .exec();
  const open = (rows as AnyObj[]).filter((r) => deskRevealOpen(r));
  const profiles = await requesterProfiles(req.workspaceObjectId, open);
  const out: AnyObj[] = [];
  for (const r of open) {
    out.push({
      ...forViewer(r, req),
      _bucket: "desk_booked",
      _deskBooked: true,
      _requester: profiles.get(String(r.frontlinerId || "")) || undefined,
      _workflow: await workflowViewFor(r, email),
    });
  }
  return out;
}

/** Merge desk rows into an inbox list: "Travel desk" wins its row; a booked-by-desk row already listed keeps its tab and gains _deskBooked. */
function mergeDeskRows(list: AnyObj[], deskRows: AnyObj[]) {
  for (const row of deskRows) {
    const at = list.findIndex((r: AnyObj) => String(r._id) === String(row._id));
    if (at < 0) list.push(row);
    else if (row._bucket === "travel_desk") list[at] = row;
    else list[at] = { ...list[at], _deskBooked: true };
  }
}

router.get("/requests/inbox", requireAuth, requireWorkspace, requireTravelMode("APPROVAL_FLOW", "APPROVAL_DIRECT"), async (req: AnyObj, res, next) => {
  try {
    // Who sees what (SBT-user refusal, Workspace Leader = whole workspace,
    // otherwise managerEmail / meta.ccLeaders, never your own request) lives in
    // services/approvalInbox.service.ts — shared with My Space's
    // GET /api/my-approvals so its card lists exactly this inbox.
    const scope = await travelRequestInboxQuery(req);
    // (explicit narrowing — tsconfig has strictNullChecks off, so `!scope.ok`
    // alone does not narrow the union)
    if (scope.ok === false) {
      const denied = scope as Extract<TravelInboxScope, { ok: false }>;
      // A watcher whose membership has SBT on still sees what they are copied on
      // (FYI only), and a travel admin with SBT on still sees the requests
      // waiting at their travel desk (§28.3 item 5) — that tab wins.
      if (String(req.query?.view || "") === "all" && denied.body?.code === "SBT_USER_CANNOT_ACCESS_APPROVALS") {
        const range = dateRangeOr400(req, res);
        if (range === false) return;
        const me = normEmail(req.user?.email);
        const rows: AnyObj[] = await watcherFyiRows(req, me, range);
        mergeDeskRows(rows, await travelDeskRows(req, me, range));
        if (rows.length) return res.json({ rows });
      }
      return res.status(denied.status).json(denied.body);
    }
    const { email, isWL: isWLInbox, notOwn, query: inboxQuery } = scope as Extract<TravelInboxScope, { ok: true }>;

    // ?from&to&by — narrows every tab (utils/dateRange.ts).
    const range = dateRangeOr400(req, res);
    if (range === false) return;

    // ?view=all — the inbox page's tabs: also the requests waiting on the
    // requester's reply (same scope as pending) and the ones this approver
    // decided. Each row carries its tab (_bucket) and the requester's profile
    // line (_requester: designation / department / cost centre when set).
    if (String(req.query?.view || "") === "all") {
      const openStages = { status: "pending", stage: { $in: ["REQUEST_RAISED", "REQUEST_ON_HOLD", "REQUEST_NEEDS_CLARIFICATION"] } };
      const openQuery = isWLInbox
        ? { ...openStages, workspaceId: req.workspaceObjectId, ...notOwn }
        : {
            $and: [
              { ...openStages, workspaceId: req.workspaceObjectId, ...notOwn },
              { $or: [{ managerEmail: exactIRegex(email) }, { "meta.ccLeaders": exactIRegex(email) }, { "workflow.pendingEmails": email }] },
            ],
          };
      const [open, decided] = await Promise.all([
        ApprovalRequest.find(withDateRange(openQuery, range)).sort({ updatedAt: -1, createdAt: -1 }).lean().exec(),
        ApprovalRequest.find(
          withDateRange(
            {
              workspaceId: req.workspaceObjectId,
              approvedByEmail: exactIRegex(email),
              status: { $in: ["approved", "declined"] },
              // A Workspace Leader's own auto-approved request is not an approval.
              ...notOwn,
            },
            range,
          ),
        )
          .sort({ updatedAt: -1, createdAt: -1 })
          .limit(200)
          .lean()
          .exec(),
      ]);
      const seen = new Set<string>();
      const all = [...open, ...decided].filter((r: any) => {
        const k = String(r._id);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      const profiles = await requesterProfiles(req.workspaceObjectId, all);
      const out = all
        .map((r: any) => ({ r, bucket: inboxBucket(r, email) }))
        .filter((x) => x.bucket)
        .map(({ r, bucket }) => ({
          ...forViewer(r, req),
          _bucket: bucket,
          _requester: profiles.get(String(r.frontlinerId || "")) || undefined,
        }));
      // Approval workflow rows say what this viewer may do (decide / override / view only).
      for (let i = 0; i < out.length; i++) {
        if (!hasWorkflow(out[i])) continue;
        const view = await workflowViewFor(out[i], email);
        (out[i] as AnyObj)._workflow = view;
        if (view?.role === "WATCHER") (out[i] as AnyObj)._bucket = "fyi";
      }
      // ...and the requests this caller watches (FYI tab).
      for (const row of await watcherFyiRows(req, email, range)) {
        if (!seen.has(String(row._id))) out.push(row as any);
      }
      // ...and the approved requests waiting for this caller's travel desk (§24.3 b) — that tab wins.
      mergeDeskRows(out as AnyObj[], await travelDeskRows(req, email, range));
      return res.json({ rows: out });
    }

    const rows = await ApprovalRequest.find(withDateRange(inboxQuery, range))
      .sort(TRAVEL_INBOX_SORT)
      .lean()
      .exec();

    const safeRows = rows.map((r: any) => forViewer(r, req));
    res.json({ rows: safeRows });
  } catch (err) {
    next(err);
  }
});

router.get("/requests/:id", requireAuth, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid request id" });
    }

    const detailQuery = requestFilterFor(req, id);
    const doc: any = await ApprovalRequest.findOne(detailQuery).lean().exec();
    if (!doc) return res.status(404).json({ error: "Request not found" });

    const user = req.user;
    const canView =
      hasQueueView(req) ||
      isOwnerOfRequest(doc, user) ||
      isManagerOrLeaderOfRequest(doc, user) ||
      // Approval workflow: anyone on the chain (an approver of any step, or a watcher) may view.
      isWorkflowParticipant(doc, normEmail(user?.email)) ||
      // ...and the request's travel admins (§24.3 b).
      isDeskAdmin(doc, normEmail(user?.email));

    if (!canView) return res.status(403).json({ error: "Not allowed" });

    const releaseDob = await customerDobRelease(req, doc);
    if (!hasWorkflow(doc)) return res.json({ ok: true, request: forViewer(doc, req, { releaseDob }) });
    res.json({ ok: true, request: { ...forViewer(doc, req, { releaseDob }), _workflow: await workflowViewFor(doc, normEmail(user?.email)) } });
  } catch (err) {
    next(err);
  }
});

router.put("/requests/:id", requireAuth, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid request id" });
    }

    // Staff (Admin Queue) edit any tenant's request; everyone else their own.
    const doc: any = await ApprovalRequest.findOne(requestFilterFor(req, id));
    if (!doc) return res.status(404).json({ error: "Request not found" });

    const user = req.user;
    if (!isOwnerOfRequest(doc, user) && !hasQueueWork(req)) {
      return res.status(403).json({ error: "Only requester can edit this" });
    }

    const status = String(doc.status || "").toLowerCase();
    const stage = String(doc.stage || "").toUpperCase();

    // Also while the approver's question is open: the requester may fix the
    // request before replying (the reply sends it back to the approver).
    const editable =
      status === "pending" &&
      (stage === "REQUEST_RAISED" || stage === "REQUEST_ON_HOLD" || stage === "REQUEST_NEEDS_CLARIFICATION" || !stage);

    if (!editable) {
      return res.status(400).json({ error: "Only pending / on-hold requests can be edited" });
    }

    const { cartItems, comments } = req.body || {};
    if (!Array.isArray(cartItems) || cartItems.length === 0) {
      return res.status(400).json({ error: "cartItems is required" });
    }

    const email = normEmail(user?.email);
    const userName = normStr(user?.name || user?.firstName || "");
    const sub = String(user?.sub || user?._id || "");

    // Self = the request owner's profile (also when staff edit); masked
    // passports sent back by a customer are restored from the stored request.
    let prepared: Awaited<ReturnType<typeof prepareCartSelections>>;
    try {
      const existingCartItems = JSON.parse(JSON.stringify(doc.cartItems || []));
      const checked = checkCartItems(
        await prepareCartTravellers({
          cartItems,
          workspaceId: doc.workspaceId,
          ownerUserId: String(doc.frontlinerId || ""),
          existingCartItems,
        }),
        { existingCartItems },
      );
      prepared = await prepareCartSelections({
        cartItems: checked,
        userId: sub,
        workspaceId: doc.workspaceId,
        requestId: doc._id,
      });
    } catch (e) {
      if (e instanceof TravellerError) return sendTravellerError(res, e);
      if (e instanceof CartItemError) return sendCartItemError(res, e);
      if (e instanceof SelectionError) return sendSelectionError(res, e);
      throw e;
    }

    // Approval workflow: the purpose may be changed while the request is still editable (D8 rules).
    if (hasWorkflow(doc) && req.body?.purpose !== undefined) {
      const wfNow = await activeWorkflowFor(doc.workspaceId);
      const purposeRule = wfNow || { purpose: { required: false, options: [] as string[] } };
      const purpose = checkPurpose(purposeRule, req.body.purpose);
      if (purpose.ok === false) return res.status(400).json({ error: (purpose as any).error, code: "PURPOSE_REQUIRED", field: "purpose" });
      if ((purpose as any).purpose) {
        doc.workflow = { ...doc.workflow, purpose: (purpose as any).purpose };
        doc.markModified("workflow");
      }
    }

    const hadOptionRefs = cartHasOptionRefs(doc.cartItems);
    // Each service keeps its key (services/requestItems.ts) when the client sends it back.
    doc.cartItems = doc.workflow ? withItemKeys(prepared.cartItems, doc.cartItems || []) : prepared.cartItems;
    if (typeof comments === "string") doc.comments = comments;

    doc.history = Array.isArray(doc.history) ? doc.history : [];
    doc.history.push({
      action: "edited",
      at: new Date(),
      by: sub || "unknown",
      comment: comments ? String(comments).trim() : undefined,
      userEmail: email,
      userName,
    });

    await doc.save();
    if (hadOptionRefs || prepared.snapshots.length) {
      await writeSelectionSnapshots({
        requestId: doc._id,
        workspaceId: doc.workspaceId,
        userId: sub,
        snapshots: prepared.snapshots,
        prune: true,
      });
    }
    res.json({ ok: true, request: forViewer(doc, req), message: "Updated" });
  } catch (err) {
    next(err);
  }
});

router.put("/requests/:id/action", requireAuth, requireWorkspace, requireTravelMode("APPROVAL_FLOW", "APPROVAL_DIRECT"), async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    const sub = String(req.user?.sub || req.user?._id || "");
    const email = normEmail(req.user?.email);
    const userName = normStr(req.user?.name || req.user?.firstName || "");
    const rawAction = String(req.body?.action || "").trim().toLowerCase();
    const action: string = rawAction === "clarify" ? "clarify" : normalizeAction(req.body?.action);
    const comment = normStr(req.body?.comment || "") || undefined;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid request id" });
    }

    if (!["approved", "declined", "clarify", "on_hold", "resend_email"].includes(String(action))) {
      return res.status(400).json({ error: "Invalid action" });
    }

    const doc: any = await ApprovalRequest.findOne({ _id: id, workspaceId: req.workspaceObjectId });
    if (!doc) return res.status(404).json({ error: "Request not found" });

    // Resolve frontliner display name from DB if stored name is missing or was "User"
    let frontlinerDisplayName = normStr(doc.frontlinerName || "");
    if (!frontlinerDisplayName || frontlinerDisplayName === "User") {
      const dbFrontliner = doc.frontlinerId
        ? await User.findById(doc.frontlinerId).select("name firstName lastName").lean()
        : doc.frontlinerEmail
          ? await User.findOne({ email: exactIRegex(normEmail(doc.frontlinerEmail)) }).select("name firstName lastName").lean()
          : null;
      if (dbFrontliner) {
        frontlinerDisplayName = normStr(
          (dbFrontliner as any).name ||
          [(dbFrontliner as any).firstName || "", (dbFrontliner as any).lastName || ""]
            .filter(Boolean).join(" ")
        ) || frontlinerDisplayName;
      }
    }
    if (!frontlinerDisplayName) frontlinerDisplayName = normEmail(doc.frontlinerEmail)?.split("@")[0] || "User";

    // resend logic (unchanged)
    if (action === "resend_email") {
      if (!isOwnerOfRequest(doc, req.user) && !hasQueueWork(req)) {
        return res.status(403).json({ error: "Only requester can resend approval email" });
      }

      const st = String(doc.status || "").toLowerCase();
      const stageNow = String(doc.stage || "").toUpperCase();
      const canResend =
        st === "pending" && (stageNow === "REQUEST_RAISED" || stageNow === "REQUEST_ON_HOLD" || !stageNow);

      if (!canResend) {
        return res.status(400).json({ error: "Resend allowed only in Pending / On Hold stage" });
      }

      const approverEmail = normEmail(doc.managerEmail || "");
      if (!approverEmail) {
        return res.status(400).json({ error: "Approver email missing on this request" });
      }

      // Everyone who may decide NOW (recomputed — not the stored approver alone).
      let sent: Awaited<ReturnType<typeof notifySafely>> = null;
      if (!DISABLE_EMAILS) {
        sent = await notifySafely("request_resent", { ar: doc });
        if (!sent?.to.length) {
          return res.status(400).json({
            error: "Nobody can approve this request right now (the approver and Workspace Leaders are inactive or missing).",
            code: "NO_ACTIVE_APPROVER",
          });
        }
      }

      doc.history = Array.isArray(doc.history) ? doc.history : [];
      doc.history.push({
        action: "resend_email",
        at: new Date(),
        by: sub || "unknown",
        comment: comment || "Approval email resent by requester",
        userEmail: email,
        userName,
      });

      doc.meta = doc.meta || {};
      doc.meta.lastResentAt = new Date().toISOString();
      doc.meta.resendCount = Number(doc.meta.resendCount || 0) + 1;
      doc.markModified("meta");

      await doc.save();
      return res.json({
        ok: true,
        request: forViewer(doc, req),
        message: sent && !sent.delivered ? "Resend queued — the email will be retried" : "Resent approval email",
      });
    }

    // Approver decision — the one action service (services/requestActions.ts)
    // the email links use too: who may decide is re-checked now, first
    // decision wins, a decline needs a reason.
    const ACTION_OF: Record<string, RequestAction> = { approved: "approve", declined: "decline", clarify: "clarify" };
    let decided: any;
    try {
      decided =
        action === "on_hold"
          ? // Retired: the decision service refuses it with HOLD_REMOVED.
            await applyRequestDecision({ requestId: id, workspaceId: req.workspaceObjectId, actor: { email, name: userName, sub, via: "app" }, action: action as any })
          : (
              await performRequestAction({
                requestId: id,
                workspaceId: req.workspaceObjectId,
                action: ACTION_OF[action],
                actor: { userId: sub, email, name: userName, via: "app" },
                input: { reason: comment },
              })
            ).doc;
    } catch (e) {
      if (e instanceof DecisionError) {
        return res.status(e.status).json({ error: e.message, code: e.code, ...(e.extra || {}) });
      }
      throw e;
    }

    res.json({ ok: true, request: forViewer(decided, req), message: "Updated" });
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * Requester answers the approver's question
 * POST /requests/:id/clarification  { reply }
 * The request goes back to the same approver as pending. Edits made while the
 * question was open (PUT /requests/:id) are flagged on the reply.
 * ──────────────────────────────────────────────────────────────── */

router.post("/requests/:id/clarification", requireAuth, requireWorkspace, requireTravelMode("APPROVAL_FLOW", "APPROVAL_DIRECT"), async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });

    const doc: any = await ApprovalRequest.findOne({ _id: id, workspaceId: req.workspaceObjectId }).lean();
    const lastQuestionAt = [...(doc?.clarifications || [])].reverse().find((c: any) => c?.kind === "question")?.at;
    const edited = (doc?.history || []).some(
      (h: any) => h?.action === "edited" && lastQuestionAt && new Date(h.at) > new Date(lastQuestionAt),
    );

    try {
      // The one action service: only the requester may answer (checked there).
      const out = await performRequestAction({
        requestId: id,
        workspaceId: req.workspaceObjectId,
        action: "answer",
        actor: {
          userId: String(req.user?.sub || req.user?._id || ""),
          email: normEmail(req.user?.email),
          name: normStr(req.user?.name || req.user?.firstName || ""),
          via: "app",
        },
        input: { reason: req.body?.reply, edited },
      });
      return res.json({ ok: true, request: forViewer(out.doc, req), message: out.message });
    } catch (e) {
      if (e instanceof DecisionError) return res.status(e.status).json({ error: e.message, code: e.code || undefined });
      throw e;
    }
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * Watcher acknowledges ("Seen") — approval workflow requests only
 * PUT /requests/:id/acknowledge
 * History only; no state change, nobody emailed. Once per watcher.
 * ──────────────────────────────────────────────────────────────── */

router.put("/requests/:id/acknowledge", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    try {
      const out = await performRequestAction({
        requestId: id,
        workspaceId: req.workspaceObjectId,
        action: "acknowledge",
        actor: {
          userId: String(req.user?.sub || req.user?._id || ""),
          email: normEmail(req.user?.email),
          name: normStr(req.user?.name || req.user?.firstName || ""),
          via: "app",
        },
      });
      return res.json({ ok: true, request: forViewer(out.doc, req), message: out.message });
    } catch (e) {
      if (e instanceof DecisionError) return res.status(e.status).json({ error: e.message, code: e.code || undefined });
      throw e;
    }
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * "Pass to another lead of this project" (docs/audits/cstep-config-audit.md §8)
 *   GET /requests/:id/pass-leads   { canPass, leads: [{ userId, label }] } —
 *                                  names and locations only
 *   PUT /requests/:id/pass-to-lead { toLeadUserId, reason } → performRequestAction
 * ──────────────────────────────────────────────────────────────── */
router.get("/requests/:id/pass-leads", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    const ar: any = await ApprovalRequest.findOne({ _id: id, workspaceId: req.workspaceObjectId }).lean().exec();
    if (!ar) return res.status(404).json({ error: "Request not found" });
    if (!(await canPassToLead(ar, normEmail(req.user?.email)))) return res.json({ ok: true, canPass: false, leads: [] });
    const leads = (await passableLeads(ar)).map((l) => ({ userId: l.userId, label: l.label }));
    res.json({ ok: true, canPass: leads.length > 0, leads });
  } catch (err) {
    next(err);
  }
});

router.put("/requests/:id/pass-to-lead", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    try {
      const out = await performRequestAction({
        requestId: id,
        workspaceId: req.workspaceObjectId,
        action: "pass_to_lead",
        actor: {
          userId: String(req.user?.sub || req.user?._id || ""),
          email: normEmail(req.user?.email),
          name: normStr(req.user?.name || req.user?.firstName || ""),
          via: "app",
        },
        input: { toLeadUserId: normStr(req.body?.toLeadUserId), reason: normStr(req.body?.reason) },
      });
      return res.json({ ok: true, request: forViewer(out.doc, req), message: out.message });
    } catch (e) {
      if (e instanceof DecisionError) return res.status(e.status).json({ error: e.message, code: e.code || undefined });
      throw e;
    }
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * Approval workflow travel desk (§24.3 b) — the client's travel admin
 *   GET  /client-desk/me                     { isTravelAdmin, waiting } (nav;
 *                                            /travel-desk is the ops allocation router)
 *   PUT  /requests/:id/travel-desk/send      Send to Plumtrips
 *   POST /requests/:id/travel-desk/booked    Booked by us: reference + files
 * Who may act and from which state: services/travelDeskPhase.ts, through the
 * one action service.
 * ──────────────────────────────────────────────────────────────── */

const deskActor = (req: AnyObj) => ({
  userId: String(req.user?.sub || req.user?._id || ""),
  email: normEmail(req.user?.email),
  name: normStr(req.user?.name || req.user?.firstName || ""),
  via: "app" as const,
});

/** §25 A: the travel admin's edits from a request body (the service validates them). */
const deskEditsOf = (b: AnyObj) => ({
  note: typeof b?.note === "string" ? b.note : undefined,
  changes: Array.isArray(b?.changes) ? b.changes : undefined,
  added: Array.isArray(b?.added) ? b.added : undefined,
  notNeeded: Array.isArray(b?.notNeeded) ? b.notNeeded : undefined,
});

const sendDecisionError = (res: any, e: any) => res.status(e.status).json({ error: e.message, code: e.code || undefined });

router.get("/client-desk/me", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const email = normEmail(req.user?.email);
    const wf: any = await activeWorkflowFor(req.workspaceObjectId);
    // §28 B: a live desk list replaces the workflow's list.
    const live = await liveDeskList(req.workspaceObjectId);
    const deskPeople = live ? deskEmailsOf(live) : (wf?.travelDesk?.adminEmails || []).map(normEmail);
    const listed = !!wf?.travelDesk?.enabled && deskPeople.includes(email);
    const waiting = email
      ? await ApprovalRequest.countDocuments({ workspaceId: req.workspaceObjectId, status: "approved", adminState: CLIENT_DESK, "workflow.travelDesk.adminEmails": email })
      : 0;
    res.json({ ok: true, isTravelAdmin: listed || waiting > 0, waiting });
  } catch (err) {
    next(err);
  }
});

/**
 * The client travel desk's audited "Show": one traveller's full passport
 * number and DOB from this request, for a person on the company's desk list
 * now, on a request at their desk or booked by their desk (until the day
 * after those services end). Who / where: services/travelDeskReveal.ts,
 * checked on every click. The reveal and its audit (written first; no audit,
 * no values): services/requestReveal.ts, shared with the ops queue.
 */
router.post("/requests/:id/travel-desk/passport-reveal", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    const itemIndex = Number(req.body?.itemIndex);
    const travellerIndex = Number(req.body?.travellerIndex);
    if (!Number.isInteger(itemIndex) || itemIndex < 0 || !Number.isInteger(travellerIndex) || travellerIndex < 0) {
      return res.status(400).json({ error: "itemIndex and travellerIndex are required" });
    }
    const base: AnyObj = { _id: id, workspaceId: req.workspaceObjectId };
    const ar: any = await ApprovalRequest.findOne(base).select("status stage adminState meta workflow cartItems workspaceId updatedAt").lean().exec();
    if (!ar) return res.status(404).json({ error: "Request not found", code: "NOT_FOUND" });
    const user = req.user || {};
    await assertDeskPerson(req.workspace, normEmail(user.email), String(user.sub || user._id || ""));
    const row = deskRevealRow(ar, deskRevealScope(ar), itemIndex, travellerIndex);
    // Unchanged since the check (a reveal never moves updatedAt).
    const filter = ar.updatedAt ? { ...base, updatedAt: ar.updatedAt } : base;
    const out = await revealRequestTraveller({
      filter,
      ...row,
      user,
      via: "TRAVEL_DESK",
      accessLog: { surface: "POST /api/approvals/requests/:id/travel-desk/passport-reveal", workspaceId: req.workspaceObjectId },
    });
    if (out.ok === false) {
      const no = out as Extract<typeof out, { ok: false }>;
      const error =
        no.code === "NOTHING_TO_SHOW"
          ? "There is no passport number or date of birth on this request for this traveller."
          : no.code === "NOT_FOUND"
            ? "This request changed. Reload it and try again."
            : no.error;
      return res.status(no.code === "NOT_FOUND" ? 409 : no.status).json({ error, code: no.code });
    }
    res.json({
      ok: true,
      passportNumber: out.passportNumber,
      dob: out.dob,
      travellerName: out.travellerName,
      ...(out.passportNumber ? {} : { passportMissing: true, message: "There is no passport number on this request for this traveller." }),
    });
  } catch (err) {
    if (err instanceof DeskRevealRefusal) return res.status(err.status).json({ error: err.message, code: err.code });
    next(err);
  }
});

router.put("/requests/:id/travel-desk/send", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    try {
      const out = await performRequestAction({ requestId: id, workspaceId: req.workspaceObjectId, action: "travel_desk_send", actor: deskActor(req), input: { desk: deskEditsOf(req.body) } });
      return res.json({ ok: true, request: forViewer(out.doc, req), message: out.message });
    } catch (e) {
      if (e instanceof DecisionError) return sendDecisionError(res, e);
      throw e;
    }
  } catch (err) {
    next(err);
  }
});

router.post(
  "/requests/:id/travel-desk/booked",
  requireAuth,
  requireWorkspace,
  deskUploadMiddleware,
  async (req: AnyObj, res, next) => {
    try {
      const id = String(req.params.id || "");
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
      const reference = normStr(req.body?.reference || "");
      const actor = deskActor(req);
      const input = { reference };
      // Refuse before storing any file: the same checks the action applies (who, state, reference).
      const ar: any = await ApprovalRequest.findOne({ _id: id, workspaceId: req.workspaceObjectId }).lean();
      if (!ar) return res.status(404).json({ error: "Request not found", code: "NOT_FOUND" });
      if (!reference || !isDeskAdmin(ar, actor.email) || String(ar.adminState) !== CLIENT_DESK) {
        try {
          await performRequestAction({ requestId: id, workspaceId: req.workspaceObjectId, action: "travel_desk_booked", actor, input });
        } catch (e) {
          if (e instanceof DecisionError) return sendDecisionError(res, e);
          throw e;
        }
      }
      const files = await storeDeskFiles(ar, req.files as any[], actor.userId);
      try {
        const out = await performRequestAction({ requestId: id, workspaceId: req.workspaceObjectId, action: "travel_desk_booked", actor, input: { reference, files } });
        return res.json({ ok: true, request: forViewer(out.doc, req), message: out.message });
      } catch (e) {
        if (e instanceof DecisionError) return sendDecisionError(res, e);
        throw e;
      }
    } catch (err) {
      next(err);
    }
  },
);

/**
 * §25 B: POST /requests/:id/travel-desk/split (multipart) — per service:
 * booked by us (reference + files), send to Plumtrips, or not needed.
 *   items     JSON [{ key, choice: "booked" | "send" | "not_needed", reference?, reason? }]
 *   fileKeys  JSON [key, …] — the service each uploaded file (files[i]) is for
 *   note      optional note for Plumtrips
 * Refused before any file is stored (who, state, every choice).
 */
router.post("/requests/:id/travel-desk/split", requireAuth, requireWorkspace, deskSplitUploadMiddleware, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    const parsed = splitBody(req.body);
    if (!parsed) return res.status(400).json({ error: "The choices could not be read", code: "INVALID_SPLIT" });
    const actor = deskActor(req);
    const base = { requestId: id, workspaceId: req.workspaceObjectId, action: "travel_desk_split" as const, actor };
    try {
      const ar: any = await ApprovalRequest.findOne({ _id: id, workspaceId: req.workspaceObjectId }).lean();
      if (!ar) return res.status(404).json({ error: "Request not found", code: "NOT_FOUND" });
      const uploads = Array.isArray(req.files) ? (req.files as any[]) : [];
      if (uploads.length !== parsed.fileKeys.length) return res.status(400).json({ error: "Say which service each file is for", code: "INVALID_SPLIT" });
      // Who / state refusals come from the action itself (no file stored); then every choice.
      if (!isDeskAdmin(ar, actor.email) || String(ar.adminState) !== CLIENT_DESK) {
        await performRequestAction({ ...base, input: { split: { items: parsed.items } } });
      }
      checkSplit(ar, parsed.items, parsed.fileKeys);
      const stored = await storeDeskFiles(ar, uploads, actor.userId);
      const files = stored.map((f, i) => ({ ...f, key: parsed.fileKeys[i] }));
      const out = await performRequestAction({ ...base, input: { split: { items: parsed.items, files, note: parsed.note } } });
      return res.json({ ok: true, request: forViewer(out.doc, req), message: out.message });
    } catch (e) {
      if (e instanceof DecisionError) return sendDecisionError(res, e);
      throw e;
    }
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * Admin: queues (READ)
 * ──────────────────────────────────────────────────────────────── */

router.get("/admin/pending", requireApprovalsAdminRead, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const baseFilter = adminQueueFilter("pending");
    const qsWs = String(req.query?.workspaceId || "").trim();
    if (qsWs && mongoose.Types.ObjectId.isValid(qsWs)) (baseFilter as any).workspaceId = new mongoose.Types.ObjectId(qsWs);
    const range = dateRangeOr400(req, res);
    if (range === false) return;
    const scoped = applyLeaderScopeIfNeeded(req, withDateRange(baseFilter, range));
    const rows = await ApprovalRequest.find(scoped)
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()
      .exec();
    if (hasQueueView(req)) await flagNeedsReassignment(rows as any[]);
    // Staff rows carry their Book Now bookings (the queue's booking buttons).
    res.json({ rows: await staffBookings(req, rows.map((r: any) => forViewer(r, req))) });
  } catch (err) {
    next(err);
  }
});

router.get("/admin/approved", requireApprovalsAdminRead, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);

    const { includeClosed, adminState, q, filter } = buildAdminApprovedQueryFromParams(req);
    const qsWs = String(req.query?.workspaceId || "").trim();
    if (qsWs && mongoose.Types.ObjectId.isValid(qsWs)) (filter as any).workspaceId = new mongoose.Types.ObjectId(qsWs);

    if (process.env.NODE_ENV !== "production") {
      // eslint-disable-next-line no-console

    }

    const range = dateRangeOr400(req, res);
    if (range === false) return;
    const scoped = applyLeaderScopeIfNeeded(req, withDateRange(filter, range));
    const rows = await ApprovalRequest.find(scoped)
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()
      .exec();
    if (hasQueueView(req)) await flagNeedsReassignment(rows as any[]);

    // Staff rows carry their Book Now bookings (the queue's booking buttons).
    res.json({ rows: await staffBookings(req, rows.map((r: any) => forViewer(r, req))) });
  } catch (err) {
    next(err);
  }
});

router.get("/admin/done", requireApprovalsAdminRead, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const doneFilter = adminQueueFilter("done");
    const qsWsDone = String(req.query?.workspaceId || "").trim();
    if (qsWsDone && mongoose.Types.ObjectId.isValid(qsWsDone)) (doneFilter as any).workspaceId = new mongoose.Types.ObjectId(qsWsDone);
    const range = dateRangeOr400(req, res);
    if (range === false) return;
    const scoped = applyLeaderScopeIfNeeded(req, withDateRange(doneFilter, range));
    const rows = await ApprovalRequest.find(scoped)
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()
      .exec();
    // Staff rows carry their Book Now bookings (the queue's booking buttons).
    res.json({ rows: await staffBookings(req, rows.map((r: any) => forViewer(r, req))) });
  } catch (err) {
    next(err);
  }
});

router.get("/admin/rejected", requireApprovalsAdminRead, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const rejFilter = adminQueueFilter("rejected");
    const qsWsRej = String(req.query?.workspaceId || "").trim();
    if (qsWsRej && mongoose.Types.ObjectId.isValid(qsWsRej)) (rejFilter as any).workspaceId = new mongoose.Types.ObjectId(qsWsRej);
    const range = dateRangeOr400(req, res);
    if (range === false) return;
    const scoped = applyLeaderScopeIfNeeded(req, withDateRange(rejFilter, range));
    const rows = await ApprovalRequest.find(scoped)
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()
      .exec();
    // Staff rows carry their Book Now bookings (the queue's booking buttons).
    res.json({ rows: await staffBookings(req, rows.map((r: any) => forViewer(r, req))) });
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * Admin: single request detail (READ)
 * ──────────────────────────────────────────────────────────────── */

router.get("/admin/requests/:id", requireApprovalsAdminRead, async (req: AnyObj, res, next) => {
  try {
    const doc = await ApprovalRequest
      .findOne(queueCaseFilter(req, String(req.params.id || "")))
      .populate("workspaceId", "name companyName config")
      .lean();

    if (!doc) return res.status(404).json({ error: "Request not found" });

    res.json((await staffBookings(req, [forViewer(doc, req)]))[0]);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * Staff only: the raw live-search option(s) attached to this request's items,
 * prices included. Deliberately NOT requireApprovalsAdminRead — that also
 * admits Workspace Leaders.
 */
router.get("/admin/requests/:id/selection-snapshot", async (req: AnyObj, res, next) => {
  try {
    if (!hasQueueView(req)) {
      return res.status(403).json({ error: "Admin Queue access required", reason: "NO_ADMIN_QUEUE_ACCESS" });
    }
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid request id" });
    }
    const found: any = await ApprovalRequest.findOne(queueCaseFilter(req, id)).select("workspaceId").lean();
    if (!found) return res.status(404).json({ error: "Request not found" });

    const rows = await ApprovalSelectionSnapshot.find({ requestId: id, workspaceId: found.workspaceId })
      .sort({ itemKey: 1 })
      .lean();
    setNoStore(res);
    res.json({ ok: true, snapshots: rows });
  } catch (err) {
    next(err);
  }
});

/**
 * Staff only: one traveller's full passport number on this request. Every
 * payload above masks it (last 4); this is the one way to read it, and each
 * read is recorded in passportReveals (who, which request, which traveller,
 * when) BEFORE the number is returned — no audit, no number. Customers and
 * Workspace Leaders get 403 (requireApprovalsAdminWrite = Admin Queue WRITE).
 */
router.post("/admin/requests/:id/passport-reveal", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid request id" });
    }
    const itemIndex = Number(req.body?.itemIndex);
    const travellerIndex = Number(req.body?.travellerIndex);
    if (!Number.isInteger(itemIndex) || itemIndex < 0 || !Number.isInteger(travellerIndex) || travellerIndex < 0) {
      return res.status(400).json({ error: "itemIndex and travellerIndex are required" });
    }

    const out = await revealRequestTraveller({ filter: queueCaseFilter(req, id), itemIndex, travellerIndex, user: req.user || {} });
    if (out.ok === false) {
      const no = out as Extract<typeof out, { ok: false }>;
      return res.status(no.status).json({ error: no.error });
    }
    setNoStore(res);
    res.json({ ok: true, passportNumber: out.passportNumber, dob: out.dob, travellerName: out.travellerName, reveal: out.entry });
  } catch (err) {
    next(err);
  }
});

/** Staff only: the passport-reveal audit for this request, newest first. */
router.get("/admin/requests/:id/passport-reveals", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid request id" });
    }
    const doc: any = await ApprovalRequest.findOne(queueCaseFilter(req, id))
      .select("+passportReveals")
      .lean();
    if (!doc) return res.status(404).json({ error: "Request not found" });
    const reveals = (Array.isArray(doc.passportReveals) ? doc.passportReveals : []).slice().reverse();
    setNoStore(res);
    res.json({ ok: true, reveals });
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * Admin: actions (WRITE — STAFF ONLY)
 * ──────────────────────────────────────────────────────────────── */

router.put("/admin/:id/start-booking", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    const doc: any = await ApprovalRequest.findOne(queueCaseFilter(req, String(req.params.id || "")));
    if (!doc) return res.status(404).json({ error: "Not found" });
    const wasInProgress = doc.stage === "BOOKING_IN_PROGRESS";
    // Idempotent: Book Now clicked again (or from another tab) changes nothing
    // and writes no second "Booking started".
    if (wasInProgress && doc.adminState === "in_progress") {
      return res.json({ success: true, doc: forViewer(doc, req) });
    }
    const closed = closedCaseRefusal(doc);
    if (closed || doc.stage === "COMPLETED") {
      return res.status(409).json(closed || { error: "This request is already booked.", code: "ALREADY_BOOKED" });
    }

    doc.adminState = "in_progress";
    doc.stage = "BOOKING_IN_PROGRESS";
    doc.history = [
      ...(doc.history || []),
      {
        action: "booking_started",
        by: (req as AnyObj).user?.email || "admin",
        at: new Date(),
        note: "Admin started direct booking via SBT",
        userEmail: normEmail(req.user?.email),
        ...actorStamp(req.user, "staff"),
      },
    ];
    await doc.save();
    if (!wasInProgress) await notifyRequesterProgress(doc, "booking_started");

    res.json({ success: true, doc: forViewer(doc, req) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

function sendTravelDeskError(res: any, e: TravelDeskError) {
  return res.status(e.status).json({ error: e.message, code: e.code });
}

/**
 * Assign (or reassign) a case to a Travel Desk agent. `agentUserId` must be an
 * eligible agent on the team (Away agents may be picked by hand; only
 * auto-allocation skips them). The assignee is emailed; the change is a
 * history row with a staff-only note.
 */
router.put("/admin/:id/assign", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    const agentUserId = String(req.body?.agentUserId || "").trim();
    if (!agentUserId) return res.status(400).json({ error: "Pick a Travel Desk agent", code: "AGENT_REQUIRED" });

    const exists = await ApprovalRequest.exists(queueCaseFilter(req, id));
    if (!exists) return res.status(404).json({ error: "Request not found" });

    const doc = await assignCase({
      requestId: id,
      agentUserId,
      actor: {
        sub: String(req.user?.sub || req.user?._id || ""),
        email: normEmail(req.user?.email),
        name: normStr(req.user?.name || req.user?.firstName || ""),
      },
      note: req.body?.comment,
      via: "manual",
    });
    res.json({ ok: true, request: forViewer(doc, req), message: "Assigned" });
  } catch (err) {
    if (err instanceof TravelDeskError) return sendTravelDeskError(res, err);
    next(err);
  }
});

/** Unassign: the case goes back to Unassigned (adminState assigned → pending). */
router.put("/admin/:id/unassign", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    const exists = await ApprovalRequest.exists(queueCaseFilter(req, id));
    if (!exists) return res.status(404).json({ error: "Request not found" });

    const doc = await assignCase({
      requestId: id,
      agentUserId: null,
      actor: {
        sub: String(req.user?.sub || req.user?._id || ""),
        email: normEmail(req.user?.email),
        name: normStr(req.user?.name || req.user?.firstName || ""),
      },
      note: req.body?.comment,
      via: "manual",
    });
    res.json({ ok: true, request: forViewer(doc, req), message: "Unassigned" });
  } catch (err) {
    if (err instanceof TravelDeskError) return sendTravelDeskError(res, err);
    next(err);
  }
});

router.put(
  "/admin/:id/under-process",
  requireApprovalsAdminWrite,
  async (req: AnyObj, res, next) => {
    try {
      setNoStore(res);

      const id = String(req.params.id || "");
      const { comment } = req.body || {};

      const doc: any = await ApprovalRequest.findOne(queueCaseFilter(req, id));
      if (!doc) return res.status(404).json({ error: "Request not found" });

      const st = String(doc.stage || "").toUpperCase();
      const legacyOk = !st && String(doc.status || "").toLowerCase() === "approved";

      if (!["APPROVED", "PROPOSAL_APPROVED", "REQUEST_APPROVED", "BOOKING_ON_HOLD", "PROPOSAL_ON_HOLD"].includes(st) && !legacyOk) {
        return res.status(400).json({ error: "Only proposal-approved requests can start booking" });
      }
      if (st === "PROPOSAL_ON_HOLD" && !legacyOk) {
        return res.status(400).json({
          error: "Cannot start booking while proposal is on hold. Approve proposal first.",
        });
      }

      const wasInProgress = st === "BOOKING_IN_PROGRESS";
      // Already in progress and nothing new to say: no repeat "Booking started".
      if (wasInProgress && doc.adminState === "in_progress" && !String(comment || "").trim()) {
        return res.json({ ok: true, request: forViewer(doc, req), message: "Already under process" });
      }
      doc.stage = "BOOKING_IN_PROGRESS";
      doc.adminState = "in_progress";

      doc.history = Array.isArray(doc.history) ? doc.history : [];
      doc.history.push({
        action: "admin_under_process",
        at: new Date(),
        by: String(req.user?.sub || req.user?._id || ""),
        comment: String(comment || "").trim() || undefined,
        userEmail: normEmail(req.user?.email),
        userName: req.user?.name || req.user?.firstName || "",
        ...actorStamp(req.user, "staff"),
      });

      await doc.save();
      if (!wasInProgress) await notifyRequesterProgress(doc, "booking_started");

      // Sync proposal booking status if a proposal is linked
      const linkedProposalUp = await Proposal.findOne({ requestId: doc._id }).select("_id").lean();
      if (linkedProposalUp) {
        await syncProposalBookingStatus(String((linkedProposalUp as any)._id), "IN_PROGRESS");
      }

      return res.json({ ok: true, request: forViewer(doc, req), message: "Marked as under process" });
    } catch (err) {
      next(err);
    }
  },
);

router.put("/admin/:id/done", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);

    const id = String(req.params.id || "");
    const { comment, notifyEmail, bookingAmount, actualBookingPrice } = req.body || {};

    const doc: any = await ApprovalRequest.findOne(queueCaseFilter(req, id));
    if (!doc) return res.status(404).json({ error: "Request not found" });

    if (doc.stage !== "BOOKING_IN_PROGRESS") {
      return res.status(400).json({ error: "Only in-progress bookings can be marked done" });
    }
    // Same rule as the queue UI (QC 2026-12-06): a request that completes when
    // every service is booked can't be marked done with services still to book
    // — 409; a partly booked one is finished with "Mark done (rest not needed)".
    const refusal = await markDoneRefusal(doc);
    if (refusal) return res.status(refusal.status).json({ error: refusal.error, code: refusal.code, missing: refusal.missing });

    // The one "booking done" path (also used by the proposal page's Done).
    const out = await markRequestDone({
      doc,
      admin: {
        sub: String(req.user?.sub || req.user?._id || ""),
        email: normEmail(req.user?.email),
        name: normStr(req.user?.name || req.user?.firstName || ""),
      },
      comment,
      notifyEmail,
      bookingAmount,
      actualBookingPrice,
    });
    return res.json({ ok: true, request: forViewer(out.doc, req), message: out.message });
  } catch (err) {
    next(err);
  }
});

/**
 * Mark done (rest not needed) — D11 / F1. A partly booked approval-workflow
 * request (completion ALL_SERVICES_BOOKED) whose remaining services the client
 * no longer needs: completes it with a required note. See
 * services/bookingDocuments.ts finishPartlyBooked.
 */
router.put("/admin/:id/finish-partly-booked", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    const doc: any = await ApprovalRequest.findOne(queueCaseFilter(req, id));
    if (!doc) return res.status(404).json({ error: "Request not found" });
    try {
      const out = await finishPartlyBooked(doc, req.user || {}, req.body?.note);
      return res.json({ ok: true, request: forViewer(out.doc, req), notNeeded: out.notNeeded, message: out.message });
    } catch (e: any) {
      if (e instanceof FinishError) return res.status(e.status).json({ error: e.message, code: e.code });
      throw e;
    }
  } catch (err) {
    next(err);
  }
});

/**
 * Mark Processed — outcomes WITHOUT a booking (cancelled by the client, not
 * available, duplicate, handled elsewhere). Reason + note only: no prices, no
 * upload. The request closes as Cancelled with that reason, and the requester
 * hears through the usual "cancelled" email. A booked outcome is never made
 * here: saving the manual booking as Done completes the request
 * (services/bookingDocuments.ts).
 */
export { CLOSE_REASONS }; // services/closeReasons.ts (the tracker reads them too)

router.put("/admin/:id/close", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(400).json({ error: "Invalid request id" });
    const reason = String(req.body?.reason || "").trim().toUpperCase();
    const note = String(req.body?.note || "").trim().slice(0, 1000);
    if (!CLOSE_REASONS[reason]) {
      return res.status(400).json({ error: "Pick a reason", code: "REASON_REQUIRED", reasons: Object.keys(CLOSE_REASONS) });
    }

    const doc: any = await ApprovalRequest.findOne(queueCaseFilter(req, id));
    if (!doc) return res.status(404).json({ error: "Request not found" });
    const closed = closedCaseRefusal(doc);
    if (closed) return res.status(409).json(closed);
    if (doc.stage === "COMPLETED" || doc.adminState === "done") {
      return res.status(409).json({ error: "This request is already booked.", code: "ALREADY_BOOKED" });
    }

    const text = [CLOSE_REASONS[reason], note].filter(Boolean).join(" — ");
    doc.adminState = "cancelled";
    doc.stage = "BOOKING_CANCELLED";
    doc.meta = doc.meta || {};
    doc.meta.closedReason = reason;
    doc.markModified("meta");
    doc.history = Array.isArray(doc.history) ? doc.history : [];
    doc.history.push({
      action: "admin_closed",
      at: new Date(),
      by: String(req.user?.sub || req.user?._id || ""),
      comment: text,
      userEmail: normEmail(req.user?.email),
      userName: req.user?.name || req.user?.firstName || "",
      ...actorStamp(req.user, "staff"),
    });
    await doc.save();
    await notifyRequesterProgress(doc, "cancelled", text);
    res.json({ ok: true, request: forViewer(doc, req), message: "Closed" });
  } catch (err) {
    next(err);
  }
});

/**
 * Booking documents (tickets, vouchers) of a request — the one permission-
 * checked download for customers: the requester, the approver, Workspace
 * Leaders of that company, and staff inside their queue scope. Anyone else,
 * an unknown document id, a proposal option PDF or an internal file: 404.
 */
router.get("/requests/:id/documents/:docId/download", requireAuth, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json({ error: "Document not found" });
    const doc: any = await ApprovalRequest.findById(id).lean();
    if (!doc || !(await requestDocumentsVisibleTo(req, doc))) return res.status(404).json({ error: "Document not found" });
    if (!(await sendRequestDocument(res, doc, String(req.params.docId || "")))) {
      return res.status(404).json({ error: "Document not found" });
    }
  } catch (err) {
    next(err);
  }
});

// The queue's old upload (POST /admin/:id/attachment, files on local disk) is
// gone: booking documents are uploaded on the Book Now booking (S3) and reach
// the request through services/bookingDocuments.ts. Files uploaded the old way
// (meta.attachments, kind "admin_pdf") are still listed and downloadable.

router.get("/attachments/:filename/download", requireAuth, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);

    const user0 = await hydrateUserFromDb(req.user);
    req.user = user0;

    const filenameRaw = String(req.params.filename || "").trim();
    if (!filenameRaw) return res.status(400).json({ error: "Missing filename" });

    const filename = path.basename(filenameRaw);
    if (filename !== filenameRaw) return res.status(400).json({ error: "Invalid filename" });

    const relativePath = `/uploads/approvals/${filename}`;

    const doc: any = await ApprovalRequest.findOne({
      "meta.attachments.path": relativePath,
    })
      .lean()
      .exec();

    if (!doc) return res.status(404).json({ error: "Attachment not found" });

    // The one booking-documents rule (services/bookingDocuments.ts).
    if (!(await requestDocumentsVisibleTo(req, doc))) return res.status(404).json({ error: "Attachment not found" });

    const filePath = path.join(approvalsUploadRoot, filename);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ error: "File missing on server" });
    }

    const atts = Array.isArray(doc?.meta?.attachments) ? doc.meta.attachments : [];
    const found = atts.find((a: any) => String(a?.path || "") === relativePath) || null;
    const downloadName = String(found?.filename || filename);

    res.setHeader("Content-Type", "application/pdf");
    return res.download(filePath, downloadName);
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * EMAIL DECISION LINKS live in routes/approvalLinks.ts (public, no login,
 * mounted at /api/public/approval-links). The old /email/action and
 * /email/consume pair sat behind requireAuth here, so emailed links never
 * worked for a logged-out approver.
 * ──────────────────────────────────────────────────────────────── */

/* ────────────────────────────────────────────────────────────────
 * Admin: on-hold
 * PUT /admin/:id/on-hold
 * ──────────────────────────────────────────────────────────────── */

router.put("/admin/:id/on-hold", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);

    const id = String(req.params.id || "");
    const { comment } = req.body || {};

    const doc: any = await ApprovalRequest.findOne(queueCaseFilter(req, id));
    if (!doc) return res.status(404).json({ error: "Request not found" });

    const wasOnHold = doc.adminState === "on_hold";
    doc.adminState = "on_hold";

    doc.history = Array.isArray(doc.history) ? doc.history : [];
    doc.history.push({
      action: "admin_on_hold",
      at: new Date(),
      by: String(req.user?.sub || req.user?._id || ""),
      comment: String(comment || "").trim() || undefined,
      userEmail: normEmail(req.user?.email),
      userName: req.user?.name || req.user?.firstName || "",
      ...actorStamp(req.user, "staff"),
    });

    await doc.save();
    if (!wasOnHold) await notifyRequesterProgress(doc, "ops_on_hold", comment);
    res.json({ ok: true, request: forViewer(doc, req), message: "Placed on hold" });
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * Admin: email failures — approval emails that failed every retry
 * GET /admin/email-failures (staff with queue access)
 * ──────────────────────────────────────────────────────────────── */

router.get("/admin/email-failures", requireApprovalsAdminRead, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);
    if (!hasQueueView(req)) return res.status(403).json({ error: "Not allowed" });
    const limit = Number(req.query?.limit) || 100;
    res.json({ ok: true, failures: await listEmailFailures(limit) });
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * Admin: cancel
 * PUT /admin/:id/cancel
 * ──────────────────────────────────────────────────────────────── */

router.put("/admin/:id/cancel", requireApprovalsAdminWrite, async (req: AnyObj, res, next) => {
  try {
    setNoStore(res);

    const id = String(req.params.id || "");
    const { comment } = req.body || {};

    const doc: any = await ApprovalRequest.findOne(queueCaseFilter(req, id));
    if (!doc) return res.status(404).json({ error: "Request not found" });

    // A case that is already closed is not cancelled (or emailed) again.
    const closed = closedCaseRefusal(doc);
    if (closed) return res.status(409).json(closed);

    doc.adminState = "cancelled";
    doc.stage = "BOOKING_CANCELLED";
    // Approval workflow (D13): a request cancelled while a step was still
    // waiting is no longer pending for anyone (inbox, reminders, Resend).
    const stop = stopWorkflowSet(doc.toObject ? doc.toObject() : doc, "CANCELLED");
    if (Object.keys(stop).length) {
      for (const [path, value] of Object.entries(stop)) doc.set(path, value);
      doc.markModified("workflow");
    }

    doc.history = Array.isArray(doc.history) ? doc.history : [];
    doc.history.push({
      action: "admin_cancelled",
      at: new Date(),
      by: String(req.user?.sub || req.user?._id || ""),
      comment: String(comment || "").trim() || undefined,
      userEmail: normEmail(req.user?.email),
      userName: req.user?.name || req.user?.firstName || "",
      ...actorStamp(req.user, "staff"),
    });

    await doc.save();
    await notifyRequesterProgress(doc, "cancelled", comment);
    res.json({ ok: true, request: forViewer(doc, req), message: "Cancelled" });
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * L1: Revoke (owner-only, pending requests)
 * PUT /requests/:id/revoke
 * ──────────────────────────────────────────────────────────────── */

router.put("/requests/:id/revoke", requireAuth, requireWorkspace, async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid request id" });
    }

    // The one action service (services/requestActions.ts "withdraw"): the
    // requester, or staff with queue work; pending only; a workflow request
    // tells the waiting approver and the watchers (D13).
    let out: Awaited<ReturnType<typeof performRequestAction>>;
    try {
      out = await performRequestAction({
        requestId: id,
        workspaceId: req.workspaceObjectId,
        action: "withdraw",
        actor: {
          userId: String(req.user?.sub || req.user?._id || ""),
          email: normEmail(req.user?.email),
          name: normStr(req.user?.name || req.user?.firstName || ""),
          via: "app",
          staff: hasQueueWork(req),
        },
        input: { reason: normStr(req.body?.comment || "") },
      });
    } catch (e) {
      if (e instanceof DecisionError) return res.status(e.status).json({ error: e.message, code: e.code || undefined });
      throw e;
    }

    res.json({ ok: true, request: forViewer(out.doc, req), message: out.message });
  } catch (err) {
    next(err);
  }
});

/* ────────────────────────────────────────────────────────────────
 * L1: Resubmit (owner-only, declined requests)
 * PUT /requests/:id/resubmit
 * ──────────────────────────────────────────────────────────────── */

router.put("/requests/:id/resubmit", requireAuth, requireWorkspace, requireTravelMode("APPROVAL_FLOW", "APPROVAL_DIRECT"), async (req: AnyObj, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: "Invalid request id" });
    }

    const doc: any = await ApprovalRequest.findOne({ _id: id, workspaceId: req.workspaceObjectId });
    if (!doc) return res.status(404).json({ error: "Request not found" });

    if (!isOwnerOfRequest(doc, req.user) && !hasQueueWork(req)) {
      return res.status(403).json({ error: "Only the requester can resubmit this request" });
    }

    const statusNow = String(doc.status || "").toLowerCase();
    if (statusNow !== "declined") {
      return res.status(400).json({ error: "Only declined requests can be resubmitted" });
    }

    const sub = String(req.user?.sub || req.user?._id || "");
    const email = normEmail(req.user?.email);
    const userName = normStr(req.user?.name || req.user?.firstName || "");
    const { cartItems, comment } = req.body || {};

    const approverEmail = normEmail(doc.managerEmail || "");
    if (!approverEmail) {
      return res.status(400).json({ error: "Approver email missing on this request" });
    }

    const setFields: AnyObj = {
      status: "pending",
      stage: "REQUEST_RAISED",
      "meta.revoked": false,
    };
    // Travellers are rebuilt on every resubmit — with the stored items when
    // none are sent — so self always reflects the owner's current profile.
    const storedCart = JSON.parse(JSON.stringify(doc.cartItems || []));
    let preparedResubmit: Awaited<ReturnType<typeof prepareCartSelections>> | null = null;
    try {
      // A resubmitted request meets today's rules too (no past dates).
      const withTravellers = checkCartItems(
        await prepareCartTravellers({
          cartItems: Array.isArray(cartItems) && cartItems.length > 0 ? cartItems : storedCart,
          workspaceId: req.workspaceObjectId,
          ownerUserId: String(doc.frontlinerId || ""),
          existingCartItems: storedCart,
        }),
        { existingCartItems: storedCart },
      );
      if (Array.isArray(cartItems) && cartItems.length > 0) {
        preparedResubmit = await prepareCartSelections({
          cartItems: withTravellers,
          userId: sub,
          workspaceId: req.workspaceObjectId,
          requestId: id,
        });
        setFields.cartItems = doc.workflow ? withItemKeys(preparedResubmit.cartItems, storedCart) : preparedResubmit.cartItems;
      } else {
        setFields.cartItems = doc.workflow ? withItemKeys(withTravellers, storedCart) : withTravellers;
      }
    } catch (e) {
      if (e instanceof TravellerError) return sendTravellerError(res, e);
      if (e instanceof CartItemError) return sendCartItemError(res, e);
      if (e instanceof SelectionError) return sendSelectionError(res, e);
      throw e;
    }

    // Approval workflow: the same chain (D5 — never re-resolved), from its first approver step, in a new round.
    if (hasWorkflow(doc)) {
      const wf = resubmitReset(doc.toObject ? doc.toObject() : doc);
      if (req.body?.purpose !== undefined) {
        const wfNow = await activeWorkflowFor(doc.workspaceId);
        const purpose = checkPurpose(wfNow || { purpose: { required: false, options: [] } }, req.body.purpose);
        if (purpose.ok === false) return res.status(400).json({ error: (purpose as any).error, code: "PURPOSE_REQUIRED", field: "purpose" });
        if ((purpose as any).purpose) wf.purpose = (purpose as any).purpose;
      }
      setFields.workflow = wf;
      const first = wf.currentStep >= 0 ? wf.steps[wf.currentStep].assignees[0] : null;
      if (first) Object.assign(setFields, { managerEmail: first.email, managerName: first.name || first.email, managerId: first.userId || undefined });
    }

    const updated: any = await ApprovalRequest.findOneAndUpdate(
      { _id: id, workspaceId: req.workspaceObjectId },
      {
        $set: setFields,
        $unset: { adminState: "" },
        $push: {
          history: {
            action: "resubmitted",
            at: new Date(),
            by: sub || "unknown",
            comment: String(comment || "").trim() || "Resubmitted by requester",
            userEmail: email,
            userName,
          },
        },
      },
      { new: true }
    );

    if (preparedResubmit && (preparedResubmit.snapshots.length || cartHasOptionRefs(doc.cartItems))) {
      await writeSelectionSnapshots({
        requestId: id,
        workspaceId: req.workspaceObjectId,
        userId: sub,
        snapshots: preparedResubmit.snapshots,
        prune: true,
      });
    }

    // Back to everyone who may decide now (recomputed, not the stored approver alone).
    await notifySafely("request_resubmitted", { ar: updated });

    res.json({ ok: true, request: forViewer(updated, req), message: "Resubmitted" });
  } catch (err) {
    next(err);
  }
});

export default router;
