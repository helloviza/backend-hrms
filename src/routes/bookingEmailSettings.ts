// apps/backend/src/routes/bookingEmailSettings.ts
//
// Ticket / voucher email settings per company (docs/audits/booking-emails-plan.md
// §7.1-A, §7.6). Two entries:
//
//   staffBookingEmailSettingsRouter  (mounted at /api/customers)
//     GET / PUT /:id/booking-email-settings
//     Plumtrips staff only — exactly the PATCH /customers/:id guard: roles
//     ADMIN / SUPERADMIN / HR, plus requirePlatformAdmin (requireRoles' ADMIN
//     alias also admits a customer company's own admins, who must not edit).
//     PUT validates every field, writes a history row when something changed,
//     and returns the saved settings.
//
//   workspaceBookingEmailSettingsRouter  (mounted at /api/workspace/booking-email-settings)
//     GET /  — read-only, for a Workspace Leader, ALWAYS their own company:
//     the company comes from the session's workspace (CustomerWorkspace.customerId),
//     never from anything the client sends.
import express, { type Response } from "express";
import mongoose from "mongoose";
import { requireAuth } from "../middleware/auth.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import { requireRoles } from "../middleware/roles.js";
import { requirePlatformAdmin, HOUSE_WORKSPACE_ID } from "../middleware/requirePlatformAdmin.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { validateObjectId } from "../middleware/validateObjectId.js";
import Customer from "../models/Customer.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import CustomerMember from "../models/CustomerMember.js";
import BookingEmailSettings, {
  MAX_BOOKING_EMAIL_CC,
  bookingEmailFieldsOf,
  type BookingEmailSettingsFields,
} from "../models/BookingEmailSettings.js";
import { cleanEmailList } from "../utils/emailList.js";
import { actorName } from "../services/actorNames.js";
import { actsAsWorkspaceLeader } from "../services/activeMembership.js";

const HISTORY_KEEP = 100;
const HISTORY_SHOWN = 20;

const str = (v: unknown) => (v == null ? "" : String(v));

/** What both entries return: the effective settings + who changed them last. */
function viewOf(row: any | null, opts: { staff: boolean }) {
  const view: Record<string, unknown> = {
    ...bookingEmailFieldsOf(row),
    saved: !!row,
    updatedAt: row?.updatedAt ?? null,
  };
  // Who changed it (a staff name / email) and the change history: staff only.
  if (opts.staff) {
    view.updatedBy = row?.updatedBy ? { name: str(row.updatedBy.name) || str(row.updatedBy.email), email: str(row.updatedBy.email) } : null;
    view.history = [...(row?.history || [])].slice(-HISTORY_SHOWN).reverse();
  }
  return view;
}

/* ── PUT body validation ─────────────────────────────────────────────── */

const BOOL_KEYS = ["enabled", "sendToTraveller", "sendToBooker", "ccTravellerManager"] as const;
const KNOWN_KEYS = new Set<string>([...BOOL_KEYS, "ccEmails", "products"]);

type Patch = Partial<BookingEmailSettingsFields>;

/** The fields a PUT changes, validated; or an error. Unknown keys are refused, never dropped. */
export function parseSettingsPatch(body: unknown): { ok: boolean; patch: Patch; error?: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, patch: {}, error: "Send the settings as a JSON object" };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => !KNOWN_KEYS.has(k));
  if (unknown.length) return { ok: false, patch: {}, error: `Unknown field(s): ${unknown.join(", ")}` };
  const patch: Patch = {};
  for (const k of BOOL_KEYS) {
    if (b[k] === undefined) continue;
    if (typeof b[k] !== "boolean") return { ok: false, patch: {}, error: `${k} must be true or false` };
    patch[k] = b[k] as boolean;
  }
  if (b.ccEmails !== undefined) {
    const r = cleanEmailList(b.ccEmails, MAX_BOOKING_EMAIL_CC, "CC emails");
    if (!r.ok) return { ok: false, patch: {}, error: r.error };
    patch.ccEmails = r.emails;
  }
  if (b.products !== undefined) {
    const p = b.products as Record<string, unknown>;
    if (!p || typeof p !== "object" || Array.isArray(p)) return { ok: false, patch: {}, error: "products must be { flight, hotel }" };
    const extra = Object.keys(p).filter((k) => k !== "flight" && k !== "hotel");
    if (extra.length) return { ok: false, patch: {}, error: `Unknown product(s): ${extra.join(", ")}` };
    for (const k of ["flight", "hotel"] as const) {
      if (p[k] !== undefined && typeof p[k] !== "boolean") return { ok: false, patch: {}, error: `products.${k} must be true or false` };
    }
    patch.products = p as BookingEmailSettingsFields["products"];
  }
  return { ok: true, patch };
}

function merge(before: BookingEmailSettingsFields, patch: Patch): BookingEmailSettingsFields {
  return {
    ...before,
    ...patch,
    ccEmails: patch.ccEmails ?? before.ccEmails,
    products: { ...before.products, ...(patch.products || {}) },
  };
}

const same = (a: BookingEmailSettingsFields, b: BookingEmailSettingsFields) => JSON.stringify(a) === JSON.stringify(b);

function sendError(res: Response, err: unknown, where: string) {
  console.error(`[bookingEmailSettings] ${where}:`, (err as any)?.message || err);
  if (!res.headersSent) res.status(500).json({ error: "Could not load or save the email settings" });
}

/* ── Staff entry ─────────────────────────────────────────────────────── */

export const staffBookingEmailSettingsRouter = express.Router();

const staffGate = [
  validateObjectId("id"),
  requireAuth,
  requireWorkspace,
  requireRoles("ADMIN", "SUPERADMIN", "HR") as any,
  // Edits ANY company's settings: Plumtrips staff only (see PATCH /customers/:id).
  requirePlatformAdmin as any,
];

staffBookingEmailSettingsRouter.get("/:id/booking-email-settings", ...staffGate, async (req: any, res: Response) => {
  try {
    const customer = await Customer.findById(req.params.id).select("_id").lean();
    if (!customer) return res.status(404).json({ error: "Company not found" });
    const row = await BookingEmailSettings.findOne({ customerId: req.params.id }).lean();
    res.json({ ok: true, settings: viewOf(row, { staff: true }) });
  } catch (err) {
    sendError(res, err, "staff GET");
  }
});

staffBookingEmailSettingsRouter.put("/:id/booking-email-settings", ...staffGate, async (req: any, res: Response) => {
  try {
    const parsed = parseSettingsPatch(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });

    const customerId = new mongoose.Types.ObjectId(String(req.params.id));
    const customer = await Customer.findById(customerId).select("_id").lean();
    if (!customer) return res.status(404).json({ error: "Company not found" });

    const existing = await BookingEmailSettings.findOne({ customerId }).lean();
    const before = bookingEmailFieldsOf(existing);
    const after = merge(before, parsed.patch);

    if (existing && same(before, after)) {
      return res.json({ ok: true, changed: false, settings: viewOf(existing, { staff: true }) });
    }

    const u = req.user || {};
    const userId = str(u.sub || u._id || u.id);
    const by = {
      userId: mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : null,
      name: (await actorName(u).catch(() => "")) || "",
      email: str(u.email).toLowerCase(),
    };
    const ws = (await CustomerWorkspace.findOne({ customerId: String(customerId) }).select("_id").lean()) as any;

    const saved = await BookingEmailSettings.findOneAndUpdate(
      { customerId },
      {
        $set: { ...after, workspaceId: ws?._id ?? null, updatedBy: by },
        $push: { history: { $each: [{ at: new Date(), by, before, after }], $slice: -HISTORY_KEEP } },
      },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
    ).lean();

    res.json({ ok: true, changed: true, settings: viewOf(saved, { staff: true }) });
  } catch (err: any) {
    if (err?.name === "ValidationError") return res.status(400).json({ error: err.message });
    sendError(res, err, "staff PUT");
  }
});

/* ── Workspace Leader entry (read-only) ──────────────────────────────── */

export const workspaceBookingEmailSettingsRouter = express.Router();

workspaceBookingEmailSettingsRouter.get("/", requireAuth, requireWorkspace, async (req: any, res: Response) => {
  try {
    // The session's own workspace — set by requireWorkspace (bound to the
    // membership for a second-company session). Query / body are ignored.
    const wsId = str(req.workspaceObjectId || req.workspace?._id);
    if (!wsId || !mongoose.isValidObjectId(wsId)) return res.status(403).json({ error: "Workspace context required" });
    if (wsId === HOUSE_WORKSPACE_ID || isSuperAdmin(req)) {
      return res.status(403).json({
        error: "Plumtrips staff see a company's email settings on its Business profile (Emails tab).",
        code: "USE_STAFF_ENTRY",
      });
    }
    const ws = (await CustomerWorkspace.findById(wsId).select("customerId").lean()) as any;
    const customerId = str(ws?.customerId);
    if (!customerId || !mongoose.isValidObjectId(customerId)) return res.status(404).json({ error: "No company for this workspace" });

    const email = str(req.user?.email).trim().toLowerCase();
    const member = email ? ((await CustomerMember.findOne({ customerId, email }).select("isActive").lean()) as any) : null;
    if (member && member.isActive === false) return res.status(403).json({ error: "Not a member of this workspace", code: "NOT_ALLOWED" });
    if (!(await actsAsWorkspaceLeader(req))) {
      return res.status(403).json({ error: "Only a Workspace Leader can see the company's email settings.", code: "NOT_ALLOWED" });
    }

    const row = await BookingEmailSettings.findOne({ customerId }).lean();
    res.json({ ok: true, settings: viewOf(row, { staff: false }) });
  } catch (err) {
    sendError(res, err, "workspace GET");
  }
});
