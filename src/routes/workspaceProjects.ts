// apps/backend/src/routes/workspaceProjects.ts
//
// Workspace projects (docs/audits/cstep-config-audit.md §6.1, §8) — one
// handler set, two entry points, as the Travel Policy module:
//
//   Client  /api/workspace/projects/*              (requireAuth + requireWorkspace)
//     • the caller's own workspace only; Workspace Leaders only (P9). A member
//       the company deactivated is refused whatever their token says.
//     • config.features.projectsEnabled must be on (default off; Workspace
//       Manager toggle). Off = 403 FEATURE_OFF, even for the Workspace Leader.
//   Staff   /api/admin/workspace-projects/workspaces          (picker)
//           /api/admin/workspace-projects/w/:workspaceId/*    (requireAuth)
//     • SUPERADMIN, or a HOUSE user with ADMIN or Admin Queue WRITE.
//     • any client workspace, switch on or off; the list also reports the
//       switch and the published workflow's project.mode (staff page note).
//
// Everyone else reads projects only through the request form
// (GET /api/approvals/request-context). Every write is audited
// (WorkspaceProjectAudit), including the APPROVER grant for a new lead.
import express, { type Response } from "express";
import mongoose from "mongoose";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { HOUSE_WORKSPACE_ID, isHouseUser } from "../middleware/requirePlatformAdmin.js";
import { holdsCapability } from "../services/capabilityProbe.js";
import { actsAsWorkspaceLeader } from "../services/activeMembership.js";
import { activeLeaderEmails } from "../services/approvalDeciders.js";
import { activeWorkflowFor } from "../services/approvalWorkflow/store.js";
import { forEachSheetRow, readUploadedSheet, sendSheet, sheetUpload } from "../utils/sheetImport.js";
import logger from "../utils/logger.js";
import {
  IMPORT_MAX_ROWS,
  PROJECT_COLUMNS,
  PROJECT_HEADER_MAP,
  ProjectError,
  exportRows,
  getProject,
  importProjects,
  listProjectAudit,
  listProjects,
  saveProject,
  type ProjectActor,
} from "../services/workspaceProjects.js";

type Ctx = { workspaceId: mongoose.Types.ObjectId; actor: ProjectActor; entry: "CLIENT" | "STAFF" };
const ctx = (res: Response) => res.locals.wp as Ctx;
const str = (v: any) => String(v ?? "").trim();
const norm = (v: any) => str(v).toLowerCase();

function sendError(res: Response, err: any, where: string) {
  if (err instanceof ProjectError) {
    return res.status(err.status).json({ error: err.message, code: err.code || undefined, errors: err.problems.length ? err.problems : undefined });
  }
  logger.error(`[workspaceProjects] ${where} failed`, { message: err?.message });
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

function actorOf(req: any, kind: ProjectActor["kind"]): ProjectActor {
  const u = req.user || {};
  const name = str(u.name) || str([u.firstName, u.lastName].filter(Boolean).join(" ")) || norm(u.email);
  return { id: str(u.sub || u._id || u.id), name, email: norm(u.email), kind };
}

function oneFile(req: any, res: Response, next: any) {
  sheetUpload.single("file")(req, res, (err: any) => {
    if (!err) return next();
    res.status(400).json({ error: err?.code === "LIMIT_FILE_SIZE" ? "The file is larger than 5 MB" : "The file could not be uploaded" });
  });
}

async function fileRows(req: any) {
  let sheet: Awaited<ReturnType<typeof readUploadedSheet>>;
  try {
    sheet = await readUploadedSheet(req.file, IMPORT_MAX_ROWS);
  } catch {
    throw new ProjectError(400, "The file could not be read. Use the CSV or XLSX template.");
  }
  if (sheet.error !== undefined) throw new ProjectError(400, sheet.error);
  const rows: Array<{ mapped: Record<string, string>; rowNumber: number }> = [];
  await forEachSheetRow(sheet.rows, PROJECT_HEADER_MAP, async (mapped, rowNumber) => {
    rows.push({ mapped, rowNumber });
  });
  return rows;
}

/**
 * For the staff page: is the client's Projects tab on, and does the published
 * workflow ask the request form for a project? A REQUEST_THEN_PROFILE lead
 * needs projects to exist whatever the switch says — with it off, staff keep
 * them. Exported for tests.
 */
export async function staffStatus(workspaceId: mongoose.Types.ObjectId, projectCount: number) {
  const ws: any = await CustomerWorkspace.findById(workspaceId).select("config.features.projectsEnabled").lean();
  const projectsEnabled = ws?.config?.features?.projectsEnabled === true;
  const wf: any = await activeWorkflowFor(workspaceId);
  const projectMode: string = wf?.project?.mode || "OFF";
  const requestLead = Array.isArray(wf?.steps) && wf.steps.some((s: any) => s?.leadSource === "REQUEST_THEN_PROFILE");
  return {
    projectsEnabled,
    projectMode,
    requestLead,
    // The form asks for a project but the client cannot manage the list.
    staffOnly: !projectsEnabled && projectMode !== "OFF",
    // ...and there is nothing to pick yet.
    noProjects: projectMode !== "OFF" && projectCount === 0,
  };
}

/* ── Shared handlers ──────────────────────────────────────────────────── */

function coreRouter() {
  const r = express.Router({ mergeParams: true });

  r.get(
    "/",
    wrap("list", async (_req, res) => {
      const { workspaceId, entry } = ctx(res);
      const projects = await listProjects(workspaceId);
      if (entry !== "STAFF") return res.json({ projects, entry });
      res.json({ projects, entry, status: await staffStatus(workspaceId, projects.length) });
    }),
  );

  r.get("/audit", wrap("audit", async (req, res) => res.json({ rows: await listProjectAudit(ctx(res).workspaceId, str(req.query.projectId)) })));

  r.get(
    "/template",
    wrap("template", async (req, res) =>
      sendSheet(res, {
        format: req.query.format === "csv" ? "csv" : "xlsx",
        filename: "projects-template",
        sheetName: "Projects",
        columns: PROJECT_COLUMNS,
        rows: [],
        textColumns: [0],
      }),
    ),
  );

  r.get(
    "/export",
    wrap("export", async (req, res) =>
      sendSheet(res, {
        format: req.query.format === "csv" ? "csv" : "xlsx",
        filename: "projects",
        sheetName: "Projects",
        columns: PROJECT_COLUMNS,
        rows: await exportRows(ctx(res).workspaceId),
        textColumns: [0],
      }),
    ),
  );

  r.post(
    "/import/preview",
    oneFile,
    wrap("import preview", async (req, res) =>
      res.json(await importProjects({ workspaceId: ctx(res).workspaceId, rows: await fileRows(req), actor: ctx(res).actor, dryRun: true })),
    ),
  );

  r.post(
    "/import/commit",
    oneFile,
    wrap("import commit", async (req, res) =>
      res.json(await importProjects({ workspaceId: ctx(res).workspaceId, rows: await fileRows(req), actor: ctx(res).actor, dryRun: false })),
    ),
  );

  r.get("/:id", wrap("get", async (req, res) => res.json({ project: await getProject(ctx(res).workspaceId, req.params.id) })));

  r.post(
    "/",
    wrap("create", async (req, res) => {
      const out = await saveProject({ workspaceId: ctx(res).workspaceId, input: req.body || {}, actor: ctx(res).actor });
      res.status(201).json({ project: await getProject(ctx(res).workspaceId, String(out.project._id)), granted: out.granted });
    }),
  );

  r.put(
    "/:id",
    wrap("update", async (req, res) => {
      const body = { ...(req.body || {}) };
      const out = await saveProject({ workspaceId: ctx(res).workspaceId, id: req.params.id, input: body, actor: ctx(res).actor });
      res.json({ project: await getProject(ctx(res).workspaceId, String(out.project._id)), granted: out.granted });
    }),
  );

  return r;
}

/* ── Client entry ─────────────────────────────────────────────────────── */

/** A Workspace Leader of the caller's own workspace, or null after sending the refusal. Exported for tests. */
export async function clientProjectAccess(req: any, res: Response): Promise<Ctx | null> {
  const wsId = str(req.workspaceObjectId || req.workspace?._id);
  if (!wsId || !mongoose.isValidObjectId(wsId)) {
    res.status(403).json({ error: "Workspace context required" });
    return null;
  }
  if (wsId === HOUSE_WORKSPACE_ID || isSuperAdmin(req)) {
    res.status(403).json({ error: "Plumtrips staff manage client projects from Admin → Projects.", code: "USE_STAFF_ENTRY" });
    return null;
  }
  const ws: any =
    req.workspace?.customerId !== undefined && req.workspace?.config?.features !== undefined
      ? req.workspace
      : await CustomerWorkspace.findById(wsId).select("customerId config.features.projectsEnabled").lean();
  if (ws?.config?.features?.projectsEnabled !== true) {
    res.status(403).json({ error: "Projects are not enabled for this workspace.", code: "FEATURE_OFF" });
    return null;
  }
  const email = norm(req.user?.email);
  const member: any =
    ws?.customerId && email ? await CustomerMember.findOne({ customerId: str(ws.customerId), email }).select("role isActive").lean() : null;
  if (member && member.isActive === false) {
    res.status(403).json({ error: "Not a member of this workspace", code: "NOT_ALLOWED" });
    return null;
  }
  const leader = (await actsAsWorkspaceLeader(req)) || (await activeLeaderEmails(ws)).includes(email);
  if (!leader) {
    res.status(403).json({ error: "Only a Workspace Leader can manage projects.", code: "NOT_ALLOWED" });
    return null;
  }
  return { workspaceId: new mongoose.Types.ObjectId(wsId), actor: actorOf(req, "CLIENT_ADMIN"), entry: "CLIENT" };
}

export const clientProjectsRouter = express.Router();
clientProjectsRouter.use(async (req: any, res, next) => {
  try {
    const c = await clientProjectAccess(req, res);
    if (!c) return;
    res.locals.wp = c;
    next();
  } catch (err) {
    sendError(res, err, "client gate");
  }
});
clientProjectsRouter.use(coreRouter());

/* ── Staff entry ──────────────────────────────────────────────────────── */

/** SUPERADMIN, or a HOUSE user with ADMIN or Admin Queue WRITE. Exported for tests. */
export async function canStaffManageProjects(req: any): Promise<boolean> {
  if (isSuperAdmin(req)) return true;
  const user = req?.user;
  if (!user || user._demoImpersonation || !isHouseUser(user)) return false;
  const roles = (Array.isArray(user.roles) ? user.roles : []).map((r: any) => str(r).toUpperCase());
  if (roles.includes("ADMIN")) return true;
  return holdsCapability(req, "adminQueue", "WRITE");
}

export const staffProjectsRouter = express.Router();
staffProjectsRouter.use(async (req: any, res, next) => {
  try {
    if (await canStaffManageProjects(req)) return next();
    return res.status(403).json({ error: "Managing client projects needs Admin Queue write access.", code: "PROJECTS_ACCESS_REQUIRED" });
  } catch (err) {
    sendError(res, err, "staff gate");
  }
});

staffProjectsRouter.get(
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

staffProjectsRouter.use(
  "/w/:workspaceId",
  async (req: any, res, next) => {
    try {
      const id = str(req.params.workspaceId);
      if (!mongoose.isValidObjectId(id) || id === HOUSE_WORKSPACE_ID) return res.status(404).json({ error: "Workspace not found" });
      const ws: any = await CustomerWorkspace.findById(id).select("_id status").lean();
      if (!ws || ws.status === "DELETED") return res.status(404).json({ error: "Workspace not found" });
      res.locals.wp = { workspaceId: new mongoose.Types.ObjectId(id), actor: actorOf(req, "PLUMTRIPS_STAFF"), entry: "STAFF" } satisfies Ctx;
      next();
    } catch (err) {
      sendError(res, err, "staff workspace");
    }
  },
  coreRouter(),
);
