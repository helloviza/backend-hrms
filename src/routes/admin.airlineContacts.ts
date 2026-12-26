// apps/backend/src/routes/admin.airlineContacts.ts
//
// Airline support contacts for the booking ticket email (models/AirlineContact.ts).
// Mounted inside routes/admin.sbt.ts at /api/admin/sbt/airline-contacts, behind
// requireAuth + requirePlatformAdmin (Plumtrips staff only).
//
//   GET    /            every row (the six seeds are added on first read)
//   POST   /            add { code, name, phone?, email?, website? }
//   PATCH  /:code       edit name / phone / email / website / active
// No delete: a row is disabled with active=false.
import express from "express";
import AirlineContact, { ensureAirlineContactSeed, IATA_CODE_RE } from "../models/AirlineContact.js";

const router = express.Router();

const str = (v: unknown) => (v == null ? "" : String(v).trim());
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Fields = { name?: string; phone?: string; email?: string; website?: string; active?: boolean };

/** Validates the editable fields present in body; returns them or an error message. */
export function cleanAirlineContactFields(body: any, opts: { requireName: boolean }): { fields: Fields } | { error: string } {
  const out: Fields = {};
  if ("name" in (body || {}) || opts.requireName) {
    const name = str(body?.name);
    if (!name) return { error: "Airline name is required" };
    if (name.length > 80) return { error: "Airline name is too long" };
    out.name = name;
  }
  if ("phone" in (body || {})) {
    const phone = str(body.phone);
    if (phone && (!/^[+\d][\d\s()\-/]{5,29}$/.test(phone) || phone.replace(/\D/g, "").length < 6)) return { error: "Phone must be a phone number (digits, spaces, + - ( ))" };
    out.phone = phone;
  }
  if ("email" in (body || {})) {
    const email = str(body.email).toLowerCase();
    if (email && !EMAIL_RE.test(email)) return { error: "Email is not a valid address" };
    out.email = email;
  }
  if ("website" in (body || {})) {
    const website = str(body.website);
    if (website && !/^https:\/\/[^\s]+\.[^\s]+$/i.test(website)) return { error: "Website must start with https://" };
    out.website = website;
  }
  if ("active" in (body || {})) {
    if (typeof body.active !== "boolean") return { error: "active must be true or false" };
    out.active = body.active;
  }
  return { fields: out };
}

const view = (r: any) => ({
  code: r.code,
  name: r.name,
  phone: r.phone || "",
  email: r.email || "",
  website: r.website || "",
  active: r.active !== false,
  updatedAt: r.updatedAt || null,
});

const actor = (req: any) => String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? "");

router.get("/", async (_req, res) => {
  try {
    await ensureAirlineContactSeed();
    const rows = await AirlineContact.find({}).sort({ code: 1 }).lean();
    res.json({ ok: true, contacts: rows.map(view) });
  } catch (err: any) {
    console.error("[airline-contacts] list:", err?.message);
    res.status(500).json({ ok: false, error: "Could not load airline contacts" });
  }
});

router.post("/", async (req: any, res) => {
  try {
    const code = str(req.body?.code).toUpperCase();
    if (!IATA_CODE_RE.test(code)) return res.status(400).json({ ok: false, error: "Code must be the 2-character IATA airline code (e.g. 6E)" });
    const cleaned = cleanAirlineContactFields(req.body, { requireName: true });
    if ("error" in cleaned) return res.status(400).json({ ok: false, error: cleaned.error });
    if (await AirlineContact.exists({ code })) return res.status(409).json({ ok: false, error: `${code} is already in the list` });
    const row = await AirlineContact.create({ code, ...cleaned.fields, active: cleaned.fields.active ?? true, updatedBy: actor(req) });
    res.status(201).json({ ok: true, contact: view(row.toObject()) });
  } catch (err: any) {
    if (err?.code === 11000) return res.status(409).json({ ok: false, error: "That code is already in the list" });
    console.error("[airline-contacts] add:", err?.message);
    res.status(500).json({ ok: false, error: "Could not add the airline" });
  }
});

router.patch("/:code", async (req: any, res) => {
  try {
    const code = str(req.params.code).toUpperCase();
    if (!IATA_CODE_RE.test(code)) return res.status(400).json({ ok: false, error: "Unknown airline code" });
    const cleaned = cleanAirlineContactFields(req.body, { requireName: false });
    if ("error" in cleaned) return res.status(400).json({ ok: false, error: cleaned.error });
    if (!Object.keys(cleaned.fields).length) return res.status(400).json({ ok: false, error: "Nothing to change" });
    const row = await AirlineContact.findOneAndUpdate({ code }, { $set: { ...cleaned.fields, updatedBy: actor(req) } }, { new: true }).lean();
    if (!row) return res.status(404).json({ ok: false, error: "Airline not found" });
    res.json({ ok: true, contact: view(row) });
  } catch (err: any) {
    console.error("[airline-contacts] edit:", err?.message);
    res.status(500).json({ ok: false, error: "Could not save the airline" });
  }
});

export default router;
