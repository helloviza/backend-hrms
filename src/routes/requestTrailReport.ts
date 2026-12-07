// apps/backend/src/routes/requestTrailReport.ts
//
// §28 C: the travel request report (services/requestTrailReport.ts).
//
// Two doors, one core:
//   /api/workspace/request-report        Workspace Leader, their session company only
//   /api/admin/request-report/w/:id      Plumtrips staff, any company (Admin Queue view, all cases)
//   /api/admin/request-report/workspaces staff company picker
//
// Core (relative to the door):
//   GET /                    ?from&to&project&status&person → { rows, truncated, statuses, projects }
//   GET /requests/:id/trail  → { request, events, emails }
//   GET /export.xlsx         same filters → Requests / Trail / Emails sheets
//
// No money for anyone (§28.8 5): the builder shapes rows from a whitelist and
// strips currency figures from every text. Responses are no-store.
import express, { type Response } from "express";
import mongoose from "mongoose";
import rateLimit from "express-rate-limit";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import WorkspaceProject from "../models/WorkspaceProject.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { HOUSE_WORKSPACE_ID, isHouseUser } from "../middleware/requirePlatformAdmin.js";
import { userOrIpKey } from "../middleware/rateLimit.js";
import { actsAsWorkspaceLeader } from "../services/activeMembership.js";
import { activeLeaderEmails } from "../services/approvalDeciders.js";
import { readCapability } from "../services/capabilityProbe.js";
import { hasAccess } from "../models/UserPermission.js";
import { setNoStore } from "./approvals.security.js";
import { REPORT_STATUSES, reportRows, reportWorkbook, requestTrail, type ReportFilters, type Viewer } from "../services/requestTrailReport.js";
import logger from "../utils/logger.js";

type Ctx = { workspaceId: mongoose.Types.ObjectId; viewer: Viewer; companyName: string };
const ctx = (res: Response) => res.locals.rr as Ctx;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();

const wrap =
  (where: string, fn: (req: any, res: Response) => Promise<any>) =>
  async (req: any, res: Response) => {
    try {
      setNoStore(res);
      await fn(req, res);
    } catch (err: any) {
      logger.error(`[requestTrailReport] ${where} failed`, { message: err?.message });
      res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  };

const filtersOf = (q: any): ReportFilters => ({
  from: str(q.from).slice(0, 10) || undefined,
  to: str(q.to).slice(0, 10) || undefined,
  project: str(q.project) || undefined,
  status: str(q.status) || undefined,
  person: str(q.person).slice(0, 120) || undefined,
});

/** Excel exports: 20 per 15 minutes per user (each file reads every trail). */
export const reportExportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: userOrIpKey,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many exports. Please wait a few minutes and try again." },
});

const fileSafe = (s: string) => str(s).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "company";

function coreRouter() {
  const r = express.Router({ mergeParams: true });

  r.get(
    "/",
    wrap("list", async (req, res) => {
      const c = ctx(res);
      const { rows, truncated } = await reportRows(c.workspaceId, filtersOf(req.query), c.viewer);
      const projects: any[] = await WorkspaceProject.find({ workspaceId: c.workspaceId }).select("code name").sort({ code: 1 }).lean();
      res.json({
        company: c.companyName,
        rows,
        truncated,
        statuses: REPORT_STATUSES,
        projects: projects.map((p) => ({ id: String(p._id), code: str(p.code), name: str(p.name) })),
      });
    }),
  );

  r.get(
    "/requests/:id/trail",
    wrap("trail", async (req, res) => {
      const c = ctx(res);
      const t = await requestTrail(c.workspaceId, str(req.params.id), c.viewer);
      if (!t) return res.status(404).json({ error: "Request not found" });
      res.json(t);
    }),
  );

  r.get(
    "/export.xlsx",
    reportExportLimiter,
    wrap("export", async (req, res) => {
      const c = ctx(res);
      const f = filtersOf(req.query);
      const { buffer } = await reportWorkbook(c.workspaceId, f, c.viewer);
      const span = [f.from || "start", f.to || new Date().toISOString().slice(0, 10)].join("-to-");
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${fileSafe(c.companyName)}-travel-requests-${span}.xlsx"`);
      res.send(buffer);
    }),
  );
  return r;
}

/* ───────────────────────── Workspace Leader ───────────────────────── */

export const clientRequestReportRouter = express.Router();
clientRequestReportRouter.use(async (req: any, res, next) => {
  try {
    setNoStore(res);
    const wsId = str(req.workspaceObjectId || req.workspace?._id);
    if (!wsId || !mongoose.isValidObjectId(wsId)) return res.status(403).json({ error: "Workspace context required" });
    if (wsId === HOUSE_WORKSPACE_ID || isSuperAdmin(req)) {
      return res.status(403).json({ error: "Plumtrips staff open a client's report from Admin → Request report.", code: "USE_STAFF_ENTRY" });
    }
    const ws: any = await CustomerWorkspace.findById(wsId).select("customerId companyName").lean();
    const email = norm(req.user?.email);
    const member: any = ws?.customerId && email ? await CustomerMember.findOne({ customerId: str(ws.customerId), email }).select("isActive").lean() : null;
    if (member && member.isActive === false) return res.status(403).json({ error: "Not a member of this workspace", code: "NOT_ALLOWED" });
    const leader = (await actsAsWorkspaceLeader(req)) || (await activeLeaderEmails(ws)).includes(email);
    if (!leader) return res.status(403).json({ error: "Only a Workspace Leader can see the travel request report.", code: "NOT_ALLOWED" });
    res.locals.rr = { workspaceId: new mongoose.Types.ObjectId(wsId), viewer: { staff: false }, companyName: str(ws?.companyName) } satisfies Ctx;
    next();
  } catch (err: any) {
    logger.error("[requestTrailReport] client gate failed", { message: err?.message });
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});
clientRequestReportRouter.use(coreRouter());

/* ───────────────────────── Plumtrips staff ───────────────────────── */

/** Superadmin, a house ADMIN, or the Admin Queue grant at view level over ALL cases. */
export async function canStaffSeeRequestReport(req: any): Promise<boolean> {
  if (isSuperAdmin(req)) return true;
  const user = req?.user;
  if (!user || user._demoImpersonation || !isHouseUser(user)) return false;
  const roles = (Array.isArray(user.roles) ? user.roles : []).map((r: any) => str(r).toUpperCase());
  if (roles.includes("ADMIN")) return true;
  const grant = await readCapability(req, "adminQueue");
  return hasAccess(grant.access, "READ") && grant.scope !== "OWN";
}

export const staffRequestReportRouter = express.Router();
staffRequestReportRouter.use(async (req: any, res, next) => {
  try {
    setNoStore(res);
    if (await canStaffSeeRequestReport(req)) return next();
    return res.status(403).json({ error: "The request report needs Admin Queue access to all cases.", code: "REPORT_ACCESS_REQUIRED" });
  } catch (err: any) {
    logger.error("[requestTrailReport] staff gate failed", { message: err?.message });
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

staffRequestReportRouter.get(
  "/workspaces",
  wrap("workspace picker", async (req, res) => {
    const q = str(req.query.q);
    const filter: any = { _id: { $ne: new mongoose.Types.ObjectId(HOUSE_WORKSPACE_ID) }, status: { $ne: "DELETED" } };
    if (q) filter.companyName = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
    const rows: any[] = await CustomerWorkspace.find(filter).select("companyName status").collation({ locale: "en", strength: 2 }).sort({ companyName: 1 }).limit(50).lean();
    res.json({ workspaces: rows.filter((w) => w.companyName).map((w) => ({ _id: String(w._id), name: w.companyName, status: w.status })) });
  }),
);

staffRequestReportRouter.use(
  "/w/:workspaceId",
  async (req: any, res, next) => {
    try {
      const id = str(req.params.workspaceId);
      if (!mongoose.isValidObjectId(id) || id === HOUSE_WORKSPACE_ID) return res.status(404).json({ error: "Workspace not found" });
      const ws: any = await CustomerWorkspace.findById(id).select("_id status companyName").lean();
      if (!ws || ws.status === "DELETED") return res.status(404).json({ error: "Workspace not found" });
      res.locals.rr = { workspaceId: new mongoose.Types.ObjectId(id), viewer: { staff: true }, companyName: str(ws.companyName) } satisfies Ctx;
      next();
    } catch (err: any) {
      logger.error("[requestTrailReport] staff workspace failed", { message: err?.message });
      res.status(500).json({ error: "Something went wrong. Please try again." });
    }
  },
  coreRouter(),
);
