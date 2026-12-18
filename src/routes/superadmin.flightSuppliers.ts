// Flight suppliers per workspace, and the defaults for new workspaces —
// Workspace Manager (Super Admin only). Mounted by routes/superadmin.workspaces.ts
// behind its SUPERADMIN check. Rules, storage and audit: services/flightSuppliers/settings.ts.
import { Router } from "express";
import { changeSupplierDefault, changeWorkspaceSupplier, supplierDefaultsView, workspaceSuppliersView, type Actor } from "../services/flightSuppliers/settings.js";
import logger from "../utils/logger.js";

const router = Router();

const actorOf = (req: any): Actor => ({ id: String(req.user?._id || req.user?.id || req.user?.sub || ""), email: req.user?.email });

const handle = (fn: (req: any, res: any) => Promise<unknown>) => async (req: any, res: any) => {
  try {
    await fn(req, res);
  } catch (err: any) {
    logger.error("flight suppliers request failed", { method: req.method, path: req.path, err: err?.message });
    res.status(500).json({ error: "Could not load or save the flight suppliers. Nothing was changed." });
  }
};

const badBody = (b: any) => typeof b?.supplier !== "string" || typeof b?.enabled !== "boolean";

router.get("/flight-suppliers/defaults", handle(async (_req, res) => res.json(await supplierDefaultsView())));

router.put("/flight-suppliers/defaults", handle(async (req, res) => {
  if (badBody(req.body)) return res.status(400).json({ error: "supplier (string) and enabled (boolean) are required" });
  const r = await changeSupplierDefault(req.body.supplier, req.body.enabled, actorOf(req));
  if (r.ok === false) return res.status(r.status).json({ error: r.error, code: r.code });
  res.json(await supplierDefaultsView());
}));

router.get("/workspaces/:workspaceId/flight-suppliers", handle(async (req, res) => {
  const view = await workspaceSuppliersView(req.params.workspaceId);
  if (!view) return res.status(404).json({ error: "Workspace not found" });
  res.json(view);
}));

router.put("/workspaces/:workspaceId/flight-suppliers", handle(async (req, res) => {
  if (badBody(req.body)) return res.status(400).json({ error: "supplier (string) and enabled (boolean) are required" });
  const r = await changeWorkspaceSupplier(req.params.workspaceId, req.body.supplier, req.body.enabled, actorOf(req));
  if (r.ok === false) return res.status(r.status).json({ error: r.error, code: r.code });
  res.json(await workspaceSuppliersView(req.params.workspaceId));
}));

export default router;
