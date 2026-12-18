import express from "express";
import { requireAuth } from "../middleware/auth.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import User from "../models/User.js";
import { isHouseSbtMember } from "../services/houseSbt.js";
import { WALLET_ENTRY_TYPES, type WalletEntryType } from "../models/SBTWalletLedger.js";
import { getAgencyBalance } from "../services/tbo.auth.service.js";
import { sbtBookerGuards } from "../services/sbtPaymentGate.js";
import { walletState, statement, statementCsv, statementXlsx } from "../services/sbtWallet.js";
import { dateRangeOr400 } from "../utils/dateRange.js";
import { companyNameFor } from "../services/companyNames.js";
import { canManageWalletBilling, sbtBillingOf } from "../services/sbtWalletMode.js";
import { isBontonResultIndex } from "../services/bonton/bontonShape.js";
import { supplierOnForRequest } from "../services/flightSuppliers/settings.js";
import { loadOffer } from "../services/bonton/bontonFlights.js";
import { supplierBalance, supplierBuffer } from "../services/supplierBalance.js";

// The company's SBT Business Wallet — a credit line (services/sbtWallet.ts).
//   POST /check            can this booking be paid from the wallet? (fares in the body)
//   GET /check?amount=     the same, kept for tabs opened before POST existed
//   GET /summary           credit limit · used · available
//   GET /statement         the ledger as a statement (?from&to, ?types, ?q,
//                          ?format=csv|xlsx). Workspace Leaders (and Plumtrips
//                          admins) see the whole company; everyone else only
//                          their own bookings' entries. Selling amounts only —
//                          never our net, margin or commission.
const router = express.Router();

router.use(requireAuth, requireWorkspace);

async function requireSBT(req: any, res: any, next: any) {
  try {
    const roles = (req.user?.roles || []).map((r: string) => String(r).toUpperCase().replace(/[\s_-]/g, ""));
    if (roles.includes("SUPERADMIN") || roles.includes("ADMIN") || roles.includes("HR") ||
        roles.includes("WORKSPACELEADER") || req.user?.customerMemberRole === "WORKSPACE_LEADER") {
      return next();
    }
    const userId = req.user?.id || req.user?._id || req.user?.sub;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });
    // Rule A (services/houseSbt.ts): a HOUSE member has Travelbox, computed —
    // whatever User.sbtEnabled or their level template says.
    if (await isHouseSbtMember(req)) return next();
    const user = await User.findById(userId).select("sbtEnabled").lean();
    if (!user || !(user as any).sbtEnabled) {
      return res.status(403).json({ error: "SBT access not enabled for this account" });
    }
    next();
  } catch {
    return res.status(500).json({ error: "Authorization check failed" });
  }
}

/** Sees the whole company's statement: a Workspace Leader, or a Plumtrips admin on their own workspace. */
function seesWholeCompany(req: any): boolean {
  const roles = (req.user?.roles || []).map((r: string) => String(r).toUpperCase().replace(/[\s_-]/g, ""));
  return roles.includes("WORKSPACELEADER") || req.user?.customerMemberRole === "WORKSPACE_LEADER" ||
    roles.includes("SUPERADMIN") || roles.includes("ADMIN") || roles.includes("HRADMIN");
}

// Wallet check — read-only; the reservation itself happens at checkout
// (services/sbtPaymentGate.ts reserveOfficial, conditional on available).
//
//   POST /api/sbt/wallet/check  { amount, product: "flight"|"hotel",
//                                 legCount, legs: [{ resultIndex }] }
//     The chosen fares travel in the BODY: a TBO ResultIndex is 700–960 bytes,
//     so a multi-city list in the query string passes the WAF's 2,048-byte
//     limit (reference: WAF query-string limit, 2026-11-30). A flight must name
//     every leg — legCount must equal legs.length and no resultIndex may be
//     empty — or the answer is 400 incomplete_legs, never "sufficient".
//     A Bonton leg checks our Bonton float (unreadable → not sufficient); TBO
//     legs (and hotels) check TBO's agency balance exactly as before.
//
//   GET /api/sbt/wallet/check?amount=XXXX
//     Kept for tabs opened before POST existed — the same as main: the whole
//     amount against TBO's agency balance. A GET that carries ri= is refused
//     (400 legs_in_body): a query string can be cut, so it cannot prove it
//     named every leg. Money is still guarded at checkout (the float is
//     checked there before any payment).
//
// Balances never leave the server.
const MAX_LEGS = 6;
const MAX_RI_LENGTH = 4096;

type CheckLegs = { ok: true; ris: string[] } | { ok: false; error: string };

/** The POST body's legs: every leg named, or not usable at all. */
export function checkLegsFromBody(body: any): CheckLegs {
  const product = body?.product === "hotel" ? "hotel" : body?.product === "flight" ? "flight" : null;
  if (!product) return { ok: false, error: "invalid_product" };
  const legs = body?.legs ?? [];
  if (!Array.isArray(legs)) return { ok: false, error: "incomplete_legs" };
  if (product === "hotel") {
    return legs.length === 0 ? { ok: true, ris: [] } : { ok: false, error: "incomplete_legs" };
  }
  const legCount = Number(body?.legCount);
  if (!Number.isInteger(legCount) || legCount < 1 || legCount > MAX_LEGS || legs.length !== legCount) {
    return { ok: false, error: "incomplete_legs" };
  }
  const ris: string[] = [];
  for (const leg of legs) {
    const ri = leg?.resultIndex;
    if (typeof ri !== "string" || ri.trim() === "" || ri.length > MAX_RI_LENGTH) return { ok: false, error: "incomplete_legs" };
    ris.push(ri);
  }
  return { ok: true, ris };
}

async function walletCheck(req: any, res: any, amount: number, ris: string[]) {
  try {
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "Invalid amount" });
    }

    const roles = (req.user?.roles || []).map((r: string) => String(r).toUpperCase());
    const isAdminUser = roles.some((r: string) => ["ADMIN", "SUPERADMIN", "HR_ADMIN"].includes(r));
    const workspace = await CustomerWorkspace.findById(req.workspaceObjectId).select("sbtOfficialBooking").lean();
    const s = walletState(workspace as any);

    if (!isAdminUser && !s.enabled) {
      return res.json({ sufficient: false, reason: "wallet_disabled" });
    }

    if (amount > s.available) {
      return res.json({
        sufficient: false,
        reason: "limit_exceeded",
        // Prepaid (services/sbtWalletMode.ts): the advance is what is available.
        billingMode: s.billingMode,
        advance: s.advance,
        bookingAmount: amount,
        creditLimit: s.creditLimit,
        used: s.used,
        available: Math.max(0, s.available),
        // Old names, same numbers.
        currentSpend: s.used,
        limit: s.creditLimit,
        remaining: Math.max(0, s.available),
      });
    }

    // Demo users never reach TBO.
    if (req.user?.isDemoUser === true) return res.json({ sufficient: true, bookingAmount: amount, isDemo: true });

    const bontonRis = ris.filter((ri) => isBontonResultIndex(ri));
    let tboAmount = amount;
    if (bontonRis.length) {
      // Bonton float: what Bonton will take (its quoted purchase price, from our
      // own offer record — never the browser's figure). Fail closed.
      let need = 0;
      for (const ri of bontonRis) {
        const offer = await loadOffer(req, ri);
        if (!offer) return res.json({ sufficient: false, reason: "low_balance", bookingAmount: amount });
        need += Number(offer.quotedPurpr ?? offer.purpr) || 0;
      }
      const float = await supplierBalance("BONTON", { fresh: true });
      if (float == null || float - supplierBuffer("BONTON") < need) {
        return res.json({ sufficient: false, reason: "low_balance", bookingAmount: amount });
      }
      if (bontonRis.length === ris.length) return res.json({ sufficient: true, bookingAmount: amount });
      tboAmount = Math.max(0, amount - need);
    }

    // A TBO flight in a workspace with TBO off: not bookable, and TBO is not asked.
    // (No legs = a hotel / older page: the flight switch doesn't apply.)
    if (ris.length && !(await supplierOnForRequest("TBO", req))) {
      return res.json({ sufficient: false, reason: "low_balance", bookingAmount: amount });
    }

    // TBO agency balance — Plumtrips' own deposit with the supplier.
    const balanceRes = (await getAgencyBalance()) as any;
    const cashBalance: number = balanceRes?.CashBalance ?? 0;
    if (cashBalance < tboAmount) {
      return res.json({ sufficient: false, reason: "low_balance", bookingAmount: amount });
    }

    return res.json({ sufficient: true, bookingAmount: amount });
  } catch (err: any) {
    console.error("[SBT Wallet Check]", err.message);
    res.status(500).json({ error: err.message });
  }
}

router.post("/check", requireSBT, ...sbtBookerGuards, async (req: any, res: any) => {
  const legs = checkLegsFromBody(req.body);
  if ("error" in legs) return res.status(400).json({ error: legs.error });
  return walletCheck(req, res, Number(req.body?.amount), legs.ris);
});

router.get("/check", requireSBT, ...sbtBookerGuards, async (req: any, res: any) => {
  if (req.query.ri !== undefined) return res.status(400).json({ error: "legs_in_body" });
  return walletCheck(req, res, parseFloat(req.query.amount as string), []);
});

// GET /api/sbt/wallet/summary
router.get("/summary", requireSBT, async (req: any, res: any) => {
  try {
    const ws = (await CustomerWorkspace.findById(req.workspaceObjectId).select("sbtOfficialBooking sbtBilling companyName customerId slug").lean()) as any;
    const s = walletState(ws);
    // Staff with the walletBillingMode grant also get what the billing control needs (spec §3.6, D-7).
    const staff = ws && (await canManageWalletBilling(req))
      ? { workspaceId: String(ws._id), canManageBilling: true, prepaidSavedLimit: ws.sbtOfficialBooking?.prepaidSavedLimit ?? null, sbtBilling: sbtBillingOf(ws) }
      : undefined;
    res.json({
      ok: true,
      companyName: ws ? await companyNameFor(ws) : "",
      enabled: s.enabled,
      creditLimit: s.creditLimit,
      used: s.used,
      available: s.available,
      usagePct: s.usagePct,
      lastPaymentAt: s.lastPaymentAt,
      wholeCompany: seesWholeCompany(req),
      billingMode: s.billingMode,
      advance: s.advance,
      ...(staff ? { staff } : {}),
    });
  } catch (err: any) {
    console.error("[SBT Wallet Summary]", err.message);
    res.status(500).json({ error: "Could not load the wallet" });
  }
});

export function parseTypes(v: unknown): WalletEntryType[] {
  return String(v || "")
    .split(",")
    .map((t) => t.trim().toUpperCase())
    .filter((t): t is WalletEntryType => (WALLET_ENTRY_TYPES as string[]).includes(t));
}

// GET /api/sbt/wallet/statement
router.get("/statement", requireSBT, async (req: any, res: any) => {
  try {
    const range = dateRangeOr400(req, res);
    if (range === false) return;
    const whole = seesWholeCompany(req);
    const rows = await statement(req.workspaceObjectId, {
      from: range?.from,
      to: range?.to,
      types: parseTypes(req.query.types),
      q: String(req.query.q || ""),
      ownerUserId: whole ? null : String(req.user?.sub || req.user?._id || req.user?.id || "") || "none",
      staff: false,
    });
    const format = String(req.query.format || "");
    if (format === "csv" || format === "xlsx") {
      const ws = (await CustomerWorkspace.findById(req.workspaceObjectId).select("companyName customerId slug").lean()) as any;
      const base = `business-wallet-${new Date().toISOString().slice(0, 10)}`;
      if (format === "csv") {
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${base}.csv"`);
        return res.send(statementCsv(rows));
      }
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.setHeader("Content-Disposition", `attachment; filename="${base}.xlsx"`);
      return res.send(await statementXlsx(rows, `Business Wallet statement — ${await companyNameFor(ws)}`));
    }
    res.json({ ok: true, wholeCompany: whole, rows });
  } catch (err: any) {
    console.error("[SBT Wallet Statement]", err.message);
    res.status(500).json({ error: "Could not load the statement" });
  }
});

export default router;
