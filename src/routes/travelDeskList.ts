// apps/backend/src/routes/travelDeskList.ts
//
// Travel desk people (docs/audits/request-workflow-audit.md §28.4, §28.8) —
// one handler set, two entry points, as Workspace Projects:
//
//   Client  /api/workspace/travel-desk/*                     (requireAuth + requireWorkspace)
//     • the caller's own workspace only; Workspace Leaders only. A member the
//       company deactivated is refused whatever their token says.
//   Staff   /api/admin/travel-desk/workspaces                 (picker)
//           /api/admin/travel-desk/w/:workspaceId/*           (requireAuth)
//     • SUPERADMIN, or a HOUSE user with ADMIN or Admin Queue WRITE (the
//       Workspace Projects rule); any client workspace.
//
//   GET  /             the list, whether it is live, requests waiting
//   GET  /candidates   active logins of the company (?q=)
//   GET  /audit        DESK_* rows of ApprovalWorkflowAudit
//   POST /people               { email | userId }      add (no emails sent)
//   POST /people/:userId/remove { reason? }            remove (never the last)
//
// The list goes live through scripts/travel-desk-list-migrate.ts; until then
// the screens show the workflow's people read-only and refuse changes.
import express, { type Response } from "express";
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { HOUSE_WORKSPACE_ID } from "../middleware/requirePlatformAdmin.js";
import { actsAsWorkspaceLeader } from "../services/activeMembership.js";
import { activeLeaderEmails } from "../services/approvalDeciders.js";
import { activeWorkflowFor } from "../services/approvalWorkflow/store.js";
import { actorName as lookupActorName } from "../services/actorNames.js";
import type { WorkflowActor } from "../models/ApprovalWorkflowVersion.js";
import { canStaffManageProjects } from "./workspaceProjects.js";
import logger from "../utils/logger.js";
import { DeskListError, addDeskPerson, deskAudit, deskCandidates, deskListView, removeDeskPerson } from "../services/travelDeskList.js";

type Ctx = { workspaceId: mongoose.Types.ObjectId; actor: WorkflowActor; entry: "CLIENT" | "STAFF" };
const ctx = (res: Response) => res.locals.td as Ctx;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();

function sendError(res: Response, err: any, where: string) {
  if (err instanceof DeskListError) return res.status(err.status).json({ error: err.message, code: err.code || undefined });
  logger.error(`[travelDeskList] ${where} failed`, { message: err?.message });
  return res.status(500).json({ error: "Something went wrong. Please try again." });
}

const wrap =
  (where: string, fn: (req: any, res: Response) => Promise<any>) =>
  async (req: any, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      sendError(res, err, where);
    }
  };

async function actorOf(req: any, kind: WorkflowActor["kind"]): Promise<WorkflowActor> {
  const u = req.user || {};
  const email = norm(u.email);
  // The access token carries no name: read it from the User record.
  const name = (await lookupActorName({ id: str(u.sub || u._id || u.id), email }).catch(() => "")) || email;
  const roles = (Array.isArray(u.roles) ? u.roles : []).map((r: any) => str(r).toUpperCase());
  return { id: str(u.sub || u._id || u.id), name, email, kind, roles };
}

function coreRouter() {
  const r = express.Router({ mergeParams: true });

  r.get(
    "/",
    wrap("list", async (_req, res) => {
      const { workspaceId, entry } = ctx(res);
      res.json({ ...(await deskListView(workspaceId, await activeWorkflowFor(workspaceId))), entry });
    }),
  );

  r.get("/candidates", wrap("candidates", async (req, res) => res.json({ people: await deskCandidates(ctx(res).workspaceId, str(req.query.q)) })));

  r.get("/audit", wrap("audit", async (_req, res) => res.json({ rows: await deskAudit(ctx(res).workspaceId) })));

  r.post(
    "/people",
    wrap("add", async (req, res) => {
      const out = await addDeskPerson({ workspaceId: ctx(res).workspaceId, email: req.body?.email, userId: req.body?.userId, actor: ctx(res).actor });
      res.status(201).json({ ok: true, person: { userId: out.person.userId, email: out.person.email, name: out.person.name }, waiting: out.waiting });
    }),
  );

  r.post(
    "/people/:userId/remove",
    wrap("remove", async (req, res) => {
      const out = await removeDeskPerson({ workspaceId: ctx(res).workspaceId, userId: str(req.params.userId), reason: req.body?.reason, actor: ctx(res).actor });
      res.json({ ok: true, person: { userId: out.person.userId, email: out.person.email, name: out.person.name }, waiting: out.waiting });
    }),
  );

  return r;
}

/* ── Client entry ─────────────────────────────────────────────────────── */

/** A Workspace Leader of the caller's own workspace, or null after sending the refusal. Exported for tests. */
export async function clientDeskAccess(req: any, res: Response): Promise<Ctx | null> {
  const wsId = str(req.workspaceObjectId || req.workspace?._id);
  if (!wsId || !mongoose.isValidObjectId(wsId)) {
    res.status(403).json({ error: "Workspace context required" });
    return null;
  }
  if (wsId === HOUSE_WORKSPACE_ID || isSuperAdmin(req)) {
    res.status(403).json({ error: "Plumtrips staff manage a client's travel desk from Admin → Travel desk.", code: "USE_STAFF_ENTRY" });
    return null;
  }
  const ws: any = await CustomerWorkspace.findById(wsId).select("customerId").lean();
  const email = norm(req.user?.email);
  const member: any =
    ws?.customerId && email ? await CustomerMember.findOne({ customerId: str(ws.customerId), email }).select("isActive").lean() : null;
  if (member && member.isActive === false) {
    res.status(403).json({ error: "Not a member of this workspace", code: "NOT_ALLOWED" });
    return null;
  }
  const leader = (await actsAsWorkspaceLeader(req)) || (await activeLeaderEmails(ws)).includes(email);
  if (!leader) {
    res.status(403).json({ error: "Only a Workspace Leader can change the travel desk.", code: "NOT_ALLOWED" });
    return null;
  }
  return { workspaceId: new mongoose.Types.ObjectId(wsId), actor: await actorOf(req, "CLIENT_ADMIN"), entry: "CLIENT" };
}

export const clientTravelDeskRouter = express.Router();
clientTravelDeskRouter.use(async (req: any, res, next) => {
  try {
    const c = await clientDeskAccess(req, res);
    if (!c) return;
    res.locals.td = c;
    next();
  } catch (err) {
    sendError(res, err, "client gate");
  }
});
clientTravelDeskRouter.use(coreRouter());

/* ── Staff entry ──────────────────────────────────────────────────────── */

export const staffTravelDeskRouter = express.Router();
staffTravelDeskRouter.use(async (req: any, res, next) => {
  try {
    if (await canStaffManageProjects(req)) return next();
    return res.status(403).json({ error: "Managing a client's travel desk needs Admin Queue write access.", code: "TRAVEL_DESK_ACCESS_REQUIRED" });
  } catch (err) {
    sendError(res, err, "staff gate");
  }
});

staffTravelDeskRouter.get(
  "/workspaces",
  wrap("workspace picker", async (req, res) => {
    const q = str(req.query.q);
    const filter: any = { _id: { $ne: new mongoose.Types.ObjectId(HOUSE_WORKSPACE_ID) }, status: { $ne: "DELETED" } };
    if (q) filter.companyName = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    const rows: any[] = await CustomerWorkspace.find(filter)
      .select("companyName status")
      .collation({ locale: "en", strength: 2 })
      .sort({ companyName: 1 })
      .limit(50)
      .lean();
    res.json({ workspaces: rows.filter((w) => w.companyName).map((w) => ({ _id: String(w._id), name: w.companyName, status: w.status })) });
  }),
);

staffTravelDeskRouter.use(
  "/w/:workspaceId",
  async (req: any, res, next) => {
    try {
      const id = str(req.params.workspaceId);
      if (!mongoose.isValidObjectId(id) || id === HOUSE_WORKSPACE_ID) return res.status(404).json({ error: "Workspace not found" });
      const ws: any = await CustomerWorkspace.findById(id).select("_id status").lean();
      if (!ws || ws.status === "DELETED") return res.status(404).json({ error: "Workspace not found" });
      res.locals.td = { workspaceId: new mongoose.Types.ObjectId(id), actor: await actorOf(req, "PLUMTRIPS_STAFF"), entry: "STAFF" } satisfies Ctx;
      next();
    } catch (err) {
      sendError(res, err, "staff workspace");
    }
  },
  coreRouter(),
);
