// apps/backend/src/models/ApprovalRequest.ts
import mongoose, { Schema, type Document, type Model } from "mongoose";
import { workspaceScopePlugin } from "../plugins/workspaceScope.plugin.js";
import { ITEM_KEY_RX, newItemKey } from "../services/requestItems.js";

/**
 * Legacy fields kept for backward compatibility with current UI/routes
 */
export type ApprovalStatus = "pending" | "approved" | "declined" | "on_hold";
export type AdminState =
  | "pending"
  | "assigned"
  | "in_progress"
  | "done"
  | "on_hold"
  | "cancelled"
  /** Approval workflow travel desk: approved, waiting for the client's travel admin — not in the ops queue. */
  | "client_desk";

/**
 * Lifecycle stage (legacy + workflow marker)
 *
 * NOTE:
 * - You are migrating to a new FSM truth-source, but stage is still used heavily by current UI/routes.
 * - Keep it compatible during transition.
 */
export type ApprovalStage =
  | "REQUEST_RAISED"
  | "REQUEST_APPROVED"
  | "REQUEST_DECLINED"
  | "REQUEST_ON_HOLD"
  | "REQUEST_NEEDS_CLARIFICATION"
  | "PROPOSAL_PENDING"
  | "PROPOSAL_SUBMITTED"
  | "PROPOSAL_APPROVED"
  | "PROPOSAL_DECLINED"
  | "PROPOSAL_CHANGES_REQUESTED"
  | "BOOKING_IN_PROGRESS"
  | "BOOKING_ON_HOLD"
  | "BOOKING_DONE"
  | "BOOKING_CANCELLED"
  | "COMPLETED"
  | "CANCELLED";

/**
 * ✅ NEW truth-source FSM (parallel tracks)
 */
export type RequestStage =
  | "REQUEST_SUBMITTED"
  | "AWAITING_L2_REQUEST_APPROVAL"
  | "REQUEST_APPROVED_BY_L2"
  | "REQUEST_DECLINED_BY_L2";

export type ProposalStage =
  | "PROPOSAL_NONE"
  | "PROPOSAL_POSTED"
  | "AWAITING_PROPOSAL_APPROVAL_L2_L0"
  | "PROPOSAL_APPROVED"
  | "PROPOSAL_DECLINED"
  | "PROPOSAL_EXPIRED";

export type BookingStage =
  | "BOOKING_NOT_STARTED"
  | "BOOKING_IN_PROGRESS"
  | "BOOKING_DONE"
  | "COMPLETED"
  | "CANCELLED";

export interface ApprovalFSM {
  current:
    | RequestStage
    | ProposalStage
    | BookingStage
    | "REQUEST_DECLINED_BY_L2"
    | "PROPOSAL_DECLINED"
    | "PROPOSAL_EXPIRED"
    | "CANCELLED"
    | "COMPLETED";

  request: { stage: RequestStage };
  proposal: { stage: ProposalStage };
  booking: { stage: BookingStage };

  updatedAt?: Date;
  version?: number;
}

export interface ApprovalCartItem {
  type: string; // flight/hotel/visa/...
  /** Stable key of this requested service (services/requestItems.ts); old requests: none ("i<n>"). */
  itemKey?: string;
  title?: string;
  description?: string;
  qty?: number;
  price?: number;
  meta?: any;
}

export interface PassportRevealEntry {
  at: Date;
  byUserId?: string;
  byEmail?: string;
  byName?: string;
  itemIndex: number;
  travellerIndex: number;
  travellerName?: string;
  /** What was opened — names only, never values: ["passportNumber", "dob"]. Absent on older rows (passport only). */
  fields?: string[];
  /** "TRAVEL_DESK" when the client travel desk opened it; absent = the Plumtrips ops queue. */
  via?: string;
}

export interface ApprovalHistoryItem {
  action: string;
  at?: Date;

  /**
   * Existing field you use across routes.
   * Keep it for backward compatibility (string id/email etc).
   */
  by: string;

  comment?: string;
  userName?: string;
  userEmail?: string;
  tokenHash?: string;
  /** Staff only (stripped for customers): e.g. who a case was assigned to and why. */
  staffNote?: string;
  /** Who did it (services/actorNames.ts): user id, profile name, customer | staff | system. */
  actorId?: string;
  actorName?: string;
  actorKind?: "customer" | "staff" | "system";
  /** Travel Desk rows (staff only): who the case went to / came from. */
  assigneeName?: string;
  assigneeEmail?: string;
  /**
   * "booking_status" rows (partner lead cases only, services/partnerLeadBooking.ts):
   * a linked manual booking's Status / Sub Status after a change.
   */
  bookingStatus?: string;
  bookingSubStatus?: string;
  manualBookingId?: string;
  bookingRef?: string;
}

export interface RequestProject {
  projectId: Schema.Types.ObjectId | string;
  code: string;
  name: string;
  /** The project's lead the request is with now (chosen on the form, or passed to). Empty = none chosen. */
  leadUserId: string;
  leadName: string;
  leadLocation: string;
}

export interface ApprovalRequestDocument extends Document {
  ticketId?: string;

  workspaceId: Schema.Types.ObjectId;
  customerId: string;
  customerName?: string;
  customerEmailDomain?: string;

  frontlinerId: string;
  frontlinerEmail: string;
  frontlinerName?: string;

  managerId?: string;
  managerEmail: string;
  managerName?: string;

  status: ApprovalStatus;
  adminState?: AdminState;

  /**
   * ✅ legacy workflow marker
   */
  stage: ApprovalStage;

  /**
   * ✅ NEW FSM truth-source (kept in parallel with legacy stage during migration)
   */
  fsm?: ApprovalFSM;

  comments?: string;
  cartItems: ApprovalCartItem[];

  approvedByName?: string;
  approvedByEmail?: string;

  history?: ApprovalHistoryItem[];
  clarifications?: Array<{
    kind: "question" | "reply";
    text: string;
    at: Date;
    byEmail?: string;
    byName?: string;
    edited?: boolean;
  }>;
  /** Staff only (select:false): every full-passport reveal in the ops drawer. */
  passportReveals?: PassportRevealEntry[];
  meta?: any;
  /** Approval-workflow snapshot (services/approvalWorkflow/engine.ts WorkflowSnapshot); absent = today's routing. */
  workflow?: any;
  /**
   * The workspace project picked on the form (docs/audits/cstep-config-audit.md §8),
   * a snapshot: a later rename never rewrites it. Locked after submit; the lead
   * changes only through "Pass to another lead". Absent = no project.
   */
  project?: RequestProject;

  // pricing (admin write; viewer sanitization happens in routes)
  bookingAmount?: number; // customer-facing amount
  actualBookingPrice?: number; // admin-only

  createdAt?: Date;
  updatedAt?: Date;
}

/* ────────────────────────────────────────────────────────────────
 * Enums (schema validation)
 * ──────────────────────────────────────────────────────────────── */

const STATUS_ENUM: ApprovalStatus[] = ["pending", "approved", "declined", "on_hold"];
const ADMIN_STATE_ENUM: AdminState[] = [
  "pending",
  "assigned",
  "in_progress",
  "done",
  "on_hold",
  "cancelled",
  "client_desk",
];

const STAGE_ENUM: ApprovalStage[] = [
  "REQUEST_RAISED",
  "REQUEST_APPROVED",
  "REQUEST_DECLINED",
  "REQUEST_ON_HOLD",
  "REQUEST_NEEDS_CLARIFICATION",

  "PROPOSAL_PENDING",
  "PROPOSAL_SUBMITTED",
  "PROPOSAL_APPROVED",
  "PROPOSAL_DECLINED",
  "PROPOSAL_CHANGES_REQUESTED",

  "BOOKING_IN_PROGRESS",
  "BOOKING_ON_HOLD",
  "BOOKING_DONE",
  "BOOKING_CANCELLED",

  "COMPLETED",
  "CANCELLED",
];

const REQUEST_STAGES = new Set<ApprovalStage>([
  "REQUEST_RAISED",
  "REQUEST_APPROVED",
  "REQUEST_DECLINED",
  "REQUEST_ON_HOLD",
  "REQUEST_NEEDS_CLARIFICATION",
]);

const ADVANCED_STAGES = new Set<ApprovalStage>([
  "PROPOSAL_PENDING",
  "PROPOSAL_SUBMITTED",
  "PROPOSAL_APPROVED",
  "PROPOSAL_DECLINED",
  "PROPOSAL_CHANGES_REQUESTED",
  "BOOKING_IN_PROGRESS",
  "BOOKING_ON_HOLD",
  "BOOKING_DONE",
  "BOOKING_CANCELLED",
  "COMPLETED",
  "CANCELLED",
]);

function isRequestStage(v: any): v is ApprovalStage {
  return REQUEST_STAGES.has(String(v || "") as ApprovalStage);
}

function isAdvancedStage(v: any): v is ApprovalStage {
  return ADVANCED_STAGES.has(String(v || "") as ApprovalStage);
}

/**
 * Default stage resolver based on status
 * (so existing code paths that only set status still behave correctly)
 *
 * IMPORTANT:
 * - Your new routes use: on_hold => status:"pending" + stage:"REQUEST_ON_HOLD"
 * - So "pending" MUST NOT automatically mean "REQUEST_RAISED" if stage is already set.
 */
function defaultStageFromStatus(status: any): ApprovalStage {
  const s = String(status || "pending").toLowerCase();
  if (s === "approved") return "REQUEST_APPROVED";
  if (s === "declined") return "REQUEST_DECLINED";
  if (s === "on_hold") return "REQUEST_ON_HOLD";
  return "REQUEST_RAISED";
}

function normalizeApprovalStatus(input: any): ApprovalStatus {
  const s = String(input || "pending").trim().toLowerCase();
  if (s === "approved") return "approved";
  if (s === "declined") return "declined";
  if (s === "on_hold" || s === "hold" || s === "on-hold") return "on_hold";
  return "pending";
}

/**
 * Legacy stage/status -> FSM mapper.
 *
 * NOTE: status comes from many places as string; keep this tolerant.
 * This fixes your TS2345 ("string not assignable to ApprovalStatus").
 */
function fsmFromLegacy(stage: ApprovalStage | undefined, status: any): ApprovalFSM {
  const st = (stage || "") as ApprovalStage;
  const s = normalizeApprovalStatus(status);

  // baseline defaults
  let requestStage: RequestStage = "REQUEST_SUBMITTED";
  let proposalStage: ProposalStage = "PROPOSAL_NONE";
  let bookingStage: BookingStage = "BOOKING_NOT_STARTED";

  // map request
  if (st === "REQUEST_RAISED") {
    requestStage = "AWAITING_L2_REQUEST_APPROVAL";
  } else if (st === "REQUEST_DECLINED" || s === "declined") {
    requestStage = "REQUEST_DECLINED_BY_L2";
  } else if (st === "REQUEST_APPROVED" || s === "approved") {
    requestStage = "REQUEST_APPROVED_BY_L2";
  } else if (st === "REQUEST_ON_HOLD" || st === "REQUEST_NEEDS_CLARIFICATION" || s === "on_hold") {
    requestStage = "AWAITING_L2_REQUEST_APPROVAL";
  }

  // map proposal
  if (st === "PROPOSAL_PENDING") {
    proposalStage = "PROPOSAL_POSTED"; // effectively ready for proposal team
  } else if (st === "PROPOSAL_SUBMITTED") {
    proposalStage = "AWAITING_PROPOSAL_APPROVAL_L2_L0";
  } else if (st === "PROPOSAL_CHANGES_REQUESTED") {
    proposalStage = "PROPOSAL_POSTED"; // back with the proposal team
  } else if (st === "PROPOSAL_APPROVED") {
    proposalStage = "PROPOSAL_APPROVED";
  } else if (st === "PROPOSAL_DECLINED") {
    proposalStage = "PROPOSAL_DECLINED";
  }

  // map booking
  if (st === "BOOKING_IN_PROGRESS" || st === "BOOKING_ON_HOLD") {
    bookingStage = "BOOKING_IN_PROGRESS";
  } else if (st === "BOOKING_DONE") {
    bookingStage = "BOOKING_DONE";
  } else if (st === "BOOKING_CANCELLED" || st === "CANCELLED") {
    bookingStage = "CANCELLED";
  } else if (st === "COMPLETED") {
    bookingStage = "COMPLETED";
  }

  const fsm: ApprovalFSM = {
    current: "REQUEST_SUBMITTED",
    request: { stage: requestStage },
    proposal: { stage: proposalStage },
    booking: { stage: bookingStage },
    updatedAt: new Date(),
    version: 1,
  };

  return fsm;
}

function deriveFsmCurrent(fsm: ApprovalFSM, legacyStage: ApprovalStage | undefined) {
  const st = String(legacyStage || "").toUpperCase() as ApprovalStage;

  // booking terminal first
  if (st === "COMPLETED") return "COMPLETED";
  if (st === "CANCELLED" || st === "BOOKING_CANCELLED") return "CANCELLED";
  if (st === "BOOKING_DONE") return "BOOKING_DONE";
  if (st === "BOOKING_IN_PROGRESS" || st === "BOOKING_ON_HOLD") return "BOOKING_IN_PROGRESS";

  // proposal
  if (st === "PROPOSAL_DECLINED") return "PROPOSAL_DECLINED";
  if (st === "PROPOSAL_APPROVED") return "PROPOSAL_APPROVED";
  if (st === "PROPOSAL_SUBMITTED") return "AWAITING_PROPOSAL_APPROVAL_L2_L0";
  if (st === "PROPOSAL_PENDING" || st === "PROPOSAL_CHANGES_REQUESTED") return "PROPOSAL_POSTED";

  // request
  if (st === "REQUEST_DECLINED") return "REQUEST_DECLINED_BY_L2";
  if (st === "REQUEST_APPROVED") return "REQUEST_APPROVED_BY_L2";
  if (st === "REQUEST_ON_HOLD" || st === "REQUEST_RAISED" || st === "REQUEST_NEEDS_CLARIFICATION") return "AWAITING_L2_REQUEST_APPROVAL";

  // fallback
  return fsm.request?.stage || "REQUEST_SUBMITTED";

}

/* ────────────────────────────────────────────────────────────────
 * Schemas
 * ──────────────────────────────────────────────────────────────── */

const CartItemSchema = new Schema<ApprovalCartItem>(
  {
    type: { type: String, required: true },
    itemKey: { type: String },
    title: { type: String },
    description: { type: String },
    qty: { type: Number },
    price: { type: Number },

    // ✅ ensure nested writes always work
    meta: { type: Schema.Types.Mixed, default: {} },
  },
  { _id: false },
);

const HistorySchema = new Schema<ApprovalHistoryItem>(
  {
    action: { type: String, required: true },
    at: { type: Date },
    by: { type: String, required: true },
    comment: { type: String },
    userName: { type: String },
    userEmail: { type: String },
    tokenHash: { type: String, default: "" },
    staffNote: { type: String },
    actorId: { type: String },
    actorName: { type: String },
    actorKind: { type: String },
    assigneeName: { type: String },
    assigneeEmail: { type: String },
    bookingStatus: { type: String },
    bookingSubStatus: { type: String },
    manualBookingId: { type: String },
    bookingRef: { type: String },
  },
  { _id: false },
);

const PassportRevealSchema = new Schema<PassportRevealEntry>(
  {
    at: { type: Date, required: true },
    byUserId: { type: String },
    byEmail: { type: String },
    byName: { type: String },
    itemIndex: { type: Number, required: true },
    travellerIndex: { type: Number, required: true },
    travellerName: { type: String },
    fields: { type: [String], default: undefined },
    via: { type: String },
  },
  { _id: false },
);

/**
 * Approver ↔ requester questions at the request-approval step. A question
 * moves the request to REQUEST_NEEDS_CLARIFICATION; the reply returns it to
 * the same approver. Visible to the requester, the approver and ops.
 */
const ClarificationSchema = new Schema(
  {
    kind: { type: String, enum: ["question", "reply"], required: true },
    text: { type: String, required: true },
    at: { type: Date, required: true, default: () => new Date() },
    byEmail: { type: String, default: "" },
    byName: { type: String, default: "" },
    /** A reply that came with an edit to the request itself. */
    edited: { type: Boolean, default: false },
  },
  { _id: false },
);

const ApprovalFSMSchema = new Schema<ApprovalFSM>(
  {
    current: { type: String, required: true },

    request: {
      stage: { type: String, required: true },
    },

    proposal: {
      stage: { type: String, required: true },
    },

    booking: {
      stage: { type: String, required: true },
    },

    updatedAt: { type: Date },
    version: { type: Number },
  },
  { _id: false },
);

const ApprovalRequestSchema = new Schema<ApprovalRequestDocument>(
  {
    ticketId: { type: String, index: true },

    workspaceId: { type: Schema.Types.ObjectId, ref: "CustomerWorkspace", required: true, index: true },
    customerId: { type: String, index: true }, // legacy — kept for migration
    customerName: { type: String },
    customerEmailDomain: { type: String, index: true },

    frontlinerId: { type: String, required: true, index: true },
    frontlinerEmail: { type: String, required: true, index: true },
    frontlinerName: { type: String },

    managerId: { type: String, index: true },
    managerEmail: { type: String, required: true, index: true },
    managerName: { type: String },

    status: { type: String, enum: STATUS_ENUM, default: "pending", index: true },
    adminState: { type: String, enum: ADMIN_STATE_ENUM, index: true },

    stage: {
      type: String,
      enum: STAGE_ENUM,
      index: true,
      default: function (this: any) {
        return defaultStageFromStatus(this?.status);
      },
    },

    // ✅ NEW FSM
    fsm: { type: ApprovalFSMSchema, default: undefined },

    comments: { type: String },
    cartItems: { type: [CartItemSchema], default: [] },

    approvedByName: { type: String },
    approvedByEmail: { type: String },

    history: { type: [HistorySchema], default: [] },

    clarifications: { type: [ClarificationSchema], default: [] },

    // Audit of full-passport reveals (POST /admin/requests/:id/passport-reveal).
    // A field of its own, not `history`: history's latest comment drives the
    // booking-history parse, and customers read history. select:false keeps it
    // out of every query that does not ask for it; no default, so requests
    // nobody revealed carry nothing.
    passportReveals: { type: [PassportRevealSchema], default: undefined, select: false },

    // ✅ CRITICAL: meta must always exist (attachments, ccLeaders, revoked, etc.)
    meta: { type: Schema.Types.Mixed, default: {} },

    // The approval-workflow snapshot, written once at submit when the
    // workspace has a workflow in force (services/approvalWorkflow/). Absent on
    // every other request — absent = today's routing.
    workflow: { type: Schema.Types.Mixed, default: undefined },
    project: {
      type: new Schema(
        {
          projectId: { type: Schema.Types.ObjectId, ref: "WorkspaceProject", required: true },
          code: { type: String, default: "" },
          name: { type: String, default: "" },
          leadUserId: { type: String, default: "" },
          leadName: { type: String, default: "" },
          leadLocation: { type: String, default: "" },
        },
        { _id: false },
      ),
      default: undefined,
    },

    // pricing
    bookingAmount: { type: Number },
    actualBookingPrice: { type: Number },
  },
  {
    timestamps: true,
    minimize: false,
  },
);

/**
 * Under an approval workflow every requested service has a stored key
 * (services/requestItems.ts): a new request gets fresh keys; an old one saved
 * again gets its position keys ("i<n>"), the keys it was matched by before.
 * Without a workflow nothing is stored — a service's key is its position.
 */
ApprovalRequestSchema.pre("save", function (this: any, next) {
  try {
    if (!this.workflow) return next();
    const items: any[] = Array.isArray(this.cartItems) ? this.cartItems : [];
    if (items.some((it) => !ITEM_KEY_RX.test(String(it?.itemKey ?? "")))) {
      items.forEach((it, i) => {
        if (!ITEM_KEY_RX.test(String(it?.itemKey ?? ""))) it.itemKey = this.isNew ? newItemKey() : `i${i}`;
      });
    }
    next();
  } catch (e: any) {
    next(e);
  }
});

/**
 * Keep stage consistent when status changes via legacy routes.
 * Also keep FSM backfilled so future routes can trust fsm (during transition).
 */
ApprovalRequestSchema.pre("save", function (next) {
  try {
    const doc: any = this;

    const statusNow = normalizeApprovalStatus(doc?.status);
    const currentStage = String(doc?.stage || "") as ApprovalStage;

    const statusModified =
      typeof doc.isModified === "function" ? doc.isModified("status") : false;

    // If caller explicitly set stage in this mutation, respect it (but still sync FSM)
    const stageModified =
      typeof doc.isModified === "function" ? doc.isModified("stage") : false;

    // If stage missing, compute from status (legacy safety)
    if (!currentStage) {
      doc.stage = defaultStageFromStatus(statusNow);
    } else {
      // If already in proposal/booking lifecycle, don't overwrite from status.
      if (!isAdvancedStage(currentStage)) {
        // If not request-stage, leave it (safe)
        if (isRequestStage(currentStage)) {
          // IMPORTANT: do not overwrite REQUEST_ON_HOLD when status is "pending"
          // (routes purposely keep status pending for on-hold)
          if (!(currentStage === "REQUEST_ON_HOLD" && statusNow === "pending")) {
            if (statusModified && !stageModified) {
              doc.stage = defaultStageFromStatus(statusNow);
            }
          }
        }
      }
    }

    // Backfill FSM only when missing OR when not explicitly edited
const fsmModified =
  typeof doc.isModified === "function" ? doc.isModified("fsm") : false;

const stageFinal = String(doc?.stage || "") as ApprovalStage;

if (!doc.fsm || !doc.fsm.request || !doc.fsm.proposal || !doc.fsm.booking || (!fsmModified && !stageModified && !statusModified)) {
  doc.fsm = fsmFromLegacy(stageFinal, statusNow);
}

doc.fsm.current = deriveFsmCurrent(doc.fsm, stageFinal);


    return next();
  } catch {
    return next();
  }
});

/**
 * meta.partnerLead is written once, when a partner lead case is created
 * (services/partnerIntake.create.ts), and never changes: it is the record of
 * where the lead came from and what the student consented to. A save that
 * would change, add or remove it on an existing request is refused, as is an
 * update query that names it. Requests without it are unaffected by both.
 */
export class PartnerLeadImmutableError extends Error {
  code = "PARTNER_LEAD_IMMUTABLE";
  constructor() {
    super("meta.partnerLead is set when a partner lead case is created and cannot be changed");
  }
}

const partnerLeadJson = (doc: any) => JSON.stringify(doc?.meta?.partnerLead ?? null);

ApprovalRequestSchema.post("init", function (this: any) {
  this.$locals.partnerLeadAtLoad = partnerLeadJson(this);
});

ApprovalRequestSchema.pre("save", function (this: any, next) {
  if (this.isNew) return next();
  const atLoad = this.$locals?.partnerLeadAtLoad;
  if (atLoad === undefined) return next(); // not loaded from the database (e.g. hydrated by hand)
  return partnerLeadJson(this) === atLoad ? next() : next(new PartnerLeadImmutableError());
});

/** Any update-operator path (or a whole `meta` replacement) that would touch meta.partnerLead. */
function updateTouchesPartnerLead(update: any): boolean {
  if (!update || typeof update !== "object") return false;
  const touches = (k: string) => k === "meta" || k === "meta.partnerLead" || k.startsWith("meta.partnerLead.");
  for (const [k, v] of Object.entries(update)) {
    if (k.startsWith("$")) {
      if (v && typeof v === "object" && Object.keys(v).some(touches)) return true;
    } else if (touches(k)) {
      return true;
    }
  }
  return false;
}

for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne"] as const) {
  ApprovalRequestSchema.pre(op, async function (this: any) {
    const update = this.getUpdate?.();
    if (op === "replaceOne" || (update && typeof update === "object" && "meta" in (update.$set || {}))) {
      // A whole-`meta` write is allowed only when no matched request carries partnerLead.
      const hit = await this.model.exists({ ...this.getFilter(), "meta.partnerLead": { $exists: true } });
      if (hit) throw new PartnerLeadImmutableError();
      return;
    }
    if (updateTouchesPartnerLead(update)) throw new PartnerLeadImmutableError();
  });
}

ApprovalRequestSchema.plugin(workspaceScopePlugin);
ApprovalRequestSchema.index({ workspaceId: 1, status: 1, updatedAt: -1 });
// Approval workflow (services/approvalWorkflow/engine.ts): the inbox reads the
// current step's assignees, the FYI bucket the watchers. Sparse: only
// requests raised under a workflow carry them.
ApprovalRequestSchema.index({ "workflow.pendingEmails": 1 }, { sparse: true });
ApprovalRequestSchema.index({ "workflow.watcherEmails": 1 }, { sparse: true });
ApprovalRequestSchema.index({ "project.projectId": 1 }, { sparse: true });

const ApprovalRequest: Model<ApprovalRequestDocument> =
  mongoose.models.ApprovalRequest ||
  mongoose.model<ApprovalRequestDocument>("ApprovalRequest", ApprovalRequestSchema);

export default ApprovalRequest;
