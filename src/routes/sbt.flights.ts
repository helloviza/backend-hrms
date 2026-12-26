import express from "express";
import { sbtResendHandler, sbtResendPreviewHandler } from "../services/bookingEmails/sbtResend.js";
import { oldEmailRetired } from "../services/bookingEmails/autoSwitch.js";
import mongoose from "mongoose";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { requireAuth } from "../middleware/auth.js";
import { requirePlatformAdmin } from "../middleware/requirePlatformAdmin.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import { getActiveMembership } from "../services/activeMembership.js";
import { sbtLogger } from "../utils/logger.js";
import {
  canAskSupplier, flightCancelPreview, ticketSettlements, settlementState, applySettlement,
  estimateFromBands, bookingBands, bookingMiniFareRules, flagCancellation, hoursBeforeDeparture, GST_EXTRA_TEXT,
  structuredFareRules,
} from "../services/sbtFlightCancel.js";
import SBTFareRuleQuote from "../models/SBTFareRuleQuote.js";
import SBTBooking from "../models/SBTBooking.js";
import SBTQuote from "../models/SBTQuote.js";
import SBTPayment from "../models/SBTPayment.js";
import { reconcileQuoteShadow } from "../utils/priceRecon.js";
import SBTRequest from "../models/SBTRequest.js";
import SBTConfig from "../models/SBTConfig.js";
import User from "../models/User.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import Customer from "../models/Customer.js";
import { scopedFindById } from "../middleware/scopedFindById.js";
import { requireFeature } from "../middleware/requireFeature.js";
import { sendMail } from "../utils/mailer.js";
import { buildEmailShell, eRow, eCard, eBtn, eLabel, escapeHtml } from "./approvals.email.js";
import { clearTBOToken, logoutTBO, getTBOTokenStatus, getAgencyBalance } from "../services/tbo.auth.service.js";
import { applyMargin } from "../utils/margin.js";
import {
  resolveMargin,
  flightRouteMargins,
  isInternationalFlight,
  isInternationalRoute,
  marginRecord,
} from "../services/sbtMargin.js";
import { toCustomerSafeFlight } from "../utils/customerSafeBooking.js";
import { listTBOLogs, readTBOLog, logTBOCall } from "../utils/tboFileLogger.js";
import {
  searchFlights,
  searchMultiCity,
  getFareQuote,
  getFareRule,
  bookFlight,
  ticketFlight,
  ticketLCC,
  getBookingDetails,
  getBookingDetailsByPNR,
  getSSR,
  releasePNR,
  cancelFlight,
  getCancellationCharges,
  getPriceRBD,
  isNDCFlight,
  reissueSearch,
  ticketReissue,
  getCalendarFare,
  validateTBOBookingRequirements,
  validateTBOTicketRequirements,
  paxContactNos,
} from "../services/tbo.flight.service.js";
import { consolidateCertificationLogs } from "../services/tbo.log.consolidator.js";
import { getCompanySettings } from "../utils/companySettings.js";
import { maybeRouteToDemoSimulator } from "../utils/demoSimulator.js";
import { isHouseSbtMember, ownTestBookingsClause } from "../services/houseSbt.js";
import { bookedFareRefundable, sbtTicketHTML } from "../services/sbtTicket.js";
import { activeVoucherOffer } from "../services/voucherOffers.js";
import {
  callerScope,
  sbtBookerGuards,
  paymentGate,
  rememberSsr,
  createOrderHandler,
  verifyHandler,
  paymentFactsForSave,
  reserveOfficial,
  creditCancelledBooking,
  claimOfficial,
  refundPaymentRow,
  isRefusal,
  isTravelDeskCaller,
  isSBTStaff,
  requireSBTStaffDirect,
  rememberMultiCityTraces,
  isMultiCityTrace,
  reissueFareDifference,
  FARE_DIFFERENCE_MESSAGE,
  isDirectSplitReturn,
  RETURN_USE_CHECKOUT_BODY,
} from "../services/sbtPaymentGate.js";
import { bookableRequest, markRequestBooked } from "../services/sbtRequestBooking.js";
import { createRazorpayOrder, razorpayConfigured, razorpayKeyId } from "../services/sbtRazorpay.js";
import {
  sellingFlightResults,
  stripFlightBookingFares,
  loadFlightNet,
  applyQuoteFares,
  applyQuoteGst,
  keepSupplierResponse,
  supplierResponseFor,
  supplierGstFor,
  customerFlightBooking,
  customerFlightBookingUnmasked,
} from "../services/sbtQuote.js";
import {
  registerFulfilHandlers,
  createCheckoutHandler,
  payCheckoutHandler,
  retryCheckoutHandler,
  getCheckoutHandler,
} from "../services/sbtFulfil.js";
import { stripSbtGstIfUnregistered } from "../utils/customerGst.js";
import { supplierGstOf } from "../services/companyGst.js";
import { personName } from "../services/actorNames.js";
import { tboCancelGuard, confirmExternalRefund, externalRefundCalc, ALREADY_CANCELLED_TEXT, PARTLY_CANCELLED_TEXT } from "../services/sbtFlightTboSync.js";
import { flightExpectedRefund } from "../services/sbtRefundExpected.js";
import SBTFlightRefund from "../models/SBTFlightRefund.js";
import { searchedAtOfAny, sessionAgeMs } from "../services/sbtSessionAge.js";
import { isBontonResultIndex } from "../services/bonton/bontonShape.js";
import { bontonCancelPreview, bontonCancelHandler } from "../services/bonton/bontonCancel.js";
import {
  bontonFareQuoteHandler, bontonFareRuleHandler, bontonSsrHandler, mergeIntoOneWay, bontonTraceId,
} from "../services/bonton/bontonRoutes.js";
import { supplierOnFor, supplierOnForRequest, NOT_ONLINE } from "../services/flightSuppliers/settings.js";
import { searchBontonOneWay } from "../services/bonton/bontonFlights.js";
import { prefetchBontonRules } from "../services/bonton/bontonRules.js";
import { withholdIdentityDeep } from "../utils/piiMask.js";
import { resolveIdentityViewer, identityBasisFor, recordIdentityAccess, refuseMaskedIdentityBody } from "../services/identityPiiAccess.js";
import {
  searchBalances, gateList, gateResults, noneDropped, sellingPriceOf, balanceFlightLists, bontonPgByResultIndex,
  addPgToSelling, bontonGraceMs, withinGrace, withSupplierTags, logSearchMix, type SearchBalances,
} from "../services/sbtFlightBalancer.js";

const router = express.Router();

// TBO reported a fare change at Book/Ticket. Nothing was ticketed: the customer
// paid the quoted fare, so the booking stops here (checkout refunds and asks for
// a fresh search). Price changes are never auto-accepted — see
// services/tbo.flight.service.ts acceptPriceChange.
const FARE_CHANGED_BODY = {
  code: "FARE_CHANGED",
  error: "The fare changed before your ticket could be issued. Please search again for the latest fare.",
};

/** A successful Book / Ticket answer: the full supplier response is kept on the
 *  payment row (bookings/save reads TBO's fare from there); the customer gets
 *  it without fares, commission or TDS (services/sbtQuote.ts). */
async function sendBookingResponse(req: any, res: any, body: any) {
  const r = body?.Response?.Response ?? body?.Response ?? body;
  const bookingId = r?.BookingId ?? r?.FlightItinerary?.BookingId ?? body?.BookingId;
  await keepSupplierResponse(req, bookingId, body);
  return res.json(stripFlightBookingFares(body));
}

/** Corporate PAN for TBO: the company workspace's `pan`, else the Customer's
 *  `panNumber` (the field Business Master writes). `customerId` is the
 *  workspace's own Customer id (or the token's), so only that company's PAN. */
async function resolveCorporatePan(customerId: unknown): Promise<string> {
  const cid = String(customerId ?? "").trim();
  if (!cid) return "";
  const ws: any = await CustomerWorkspace.findOne({ customerId: cid }).select("pan").lean();
  const wsPan = String(ws?.pan ?? "").trim();
  if (wsPan) return wsPan;
  if (!/^[a-f0-9]{24}$/i.test(cid)) return "";
  const cust: any = await Customer.findById(cid).select("panNumber").lean();
  return String(cust?.panNumber ?? "").trim();
}

/* ── Duplicate booking prevention (24-hour window) ─────────────────────── */
async function checkDuplicateBooking(params: {
  userId: string;
  workspaceId: any;
  originCode: string;
  destinationCode: string;
  departureDate: string;
  airlineCode: string;
  flightNumber: string;
  passengerNames: string[];
}): Promise<string | null> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const existing = await SBTBooking.findOne({
    userId: params.userId,
    workspaceId: params.workspaceId,
    "origin.code": params.originCode,
    "destination.code": params.destinationCode,
    airlineCode: params.airlineCode,
    flightNumber: params.flightNumber,
    status: { $in: ["CONFIRMED", "PENDING"] },
    createdAt: { $gte: cutoff },
  }).lean();

  if (!existing) return null;

  // Check if at least one passenger name matches
  const existingNames = ((existing as any).passengers || []).map(
    (p: any) => `${(p.firstName || "").trim()} ${(p.lastName || "").trim()}`.toUpperCase()
  );
  const hasMatchingPax = params.passengerNames.some(
    name => existingNames.includes(name.toUpperCase())
  );
  if (!hasMatchingPax) return null;

  return `Potential duplicate booking detected — a ${(existing as any).status} booking for ${params.airlineCode} ${params.flightNumber} (${params.originCode}→${params.destinationCode}) was made within the last 24 hours (PNR: ${(existing as any).pnr || "pending"}). If this is intentional, cancel the previous booking first.`;
}

/* ── Timeout recovery: poll GetBookingDetails after TBO timeout ─────────── */
async function pollBookingOnTimeout(
  bookingId: string | undefined,
  traceId: string | undefined,
): Promise<{ found: boolean; data?: any }> {
  if (!bookingId) return { found: false };

  const MAX_POLLS = 5;
  const POLL_INTERVAL_MS = 15_000;
  const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  for (let i = 0; i < MAX_POLLS; i++) {
    if (i > 0) await delay(POLL_INTERVAL_MS);
    try {
      const details = await getBookingDetails({ bookingId: String(bookingId) }) as any;
      const status = details?.Response?.ResponseStatus;
      const innerStatus = details?.Response?.Response?.BookingStatus;

      logTBOCall({
        method: "GetBookingDetails_TimeoutPoll",
        traceId: traceId || "timeout-recovery",
        request: { BookingId: bookingId, pollAttempt: i + 1 },
        response: details,
      });

      // BookingStatus 1 = Confirmed
      if (status === 1 && innerStatus === 1) {
        sbtLogger.info("Timeout recovery: booking confirmed via polling", { bookingId, pollAttempt: i + 1 });
        return { found: true, data: details };
      }
    } catch (pollErr: any) {
      sbtLogger.warn("Timeout recovery poll failed", { bookingId, pollAttempt: i + 1, error: pollErr?.message });
    }
  }
  return { found: false };
}

function isTBOTimeoutError(err: any): boolean {
  return err?.name === "AbortError" || err?.message?.includes("aborted") || err?.code === "ABORT_ERR";
}

/* ── Dynamic TBO certification case label ─────────────────────────────── */
function resolveCaseLabel(params: {
  isLCC: boolean;
  isNDC: boolean;
  isReturn: boolean;
  isSpecialReturn: boolean;
  isMultiCity: boolean;
  isInternational: boolean;
  isCalendarFare: boolean;
  isPriceRBD: boolean;
}): string {
  const {
    isLCC, isNDC, isReturn, isSpecialReturn,
    isMultiCity, isInternational, isCalendarFare, isPriceRBD,
  } = params;

  if (isPriceRBD)                              return "Case10_GDS_PriceRBD";
  if (isNDC && isReturn)                       return "Case12_NDC_Intl_Return";
  if (isNDC && !isReturn)                      return "Case11_NDC_Intl_OneWay";
  if (isMultiCity)                             return "Case8_GDS_MultiCity";
  if (isCalendarFare)                          return "Case9_Calendar_OneWay";
  if (isSpecialReturn && !isLCC)               return "Case7_GDS_SpecialReturn";
  if (isSpecialReturn && isLCC)                return "Case6_LCC_SpecialReturn";
  if (!isLCC && isReturn && isInternational)   return "Case5_GDS_Intl_Return";
  if (isLCC && isReturn && !isInternational)   return "Case3_LCC_Domestic_Return";
  if (isLCC && !isReturn && isInternational)   return "Case4_LCC_Intl_SSR";
  if (isLCC && !isReturn && !isInternational)  return "Case2_LCC_Domestic_SSR";
  if (!isLCC && !isReturn && !isInternational) return "Case1_GDS_OneWay";
  return "Case_Unknown";
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function loadJson<T>(filename: string): T {
  const file = path.join(__dirname, "../data", filename);
  return JSON.parse(readFileSync(file, "utf-8")) as T;
}

type Airport = {
  code: string; name: string; city: string;
  cityCode: string; country: string; countryCode: string; label: string;
};

/* ── Public endpoints — no auth / workspace / feature gate ────────────── */

// GET /api/sbt/flights/airports?q=del
router.get("/airports", (req, res) => {
  try {
    const airports = loadJson<Airport[]>("airports.json");
    const q = (req.query.q as string || "").toLowerCase().trim();
    if (!q || q.length < 2) return res.json([]);
    const codeExact = airports.filter(a => a.code?.toLowerCase() === q);
    const cityStarts = airports.filter(a => a.city?.toLowerCase().startsWith(q) && a.code?.toLowerCase() !== q);
    const nameStarts = airports.filter(
      a => a.name?.toLowerCase().startsWith(q) &&
        !a.city?.toLowerCase().startsWith(q) &&
        a.code?.toLowerCase() !== q
    );
    const matches = [...codeExact, ...cityStarts, ...nameStarts];
    res.json(matches.slice(0, 10));
  } catch (err: any) {
    sbtLogger.error("Airport search failed", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/airlines
router.get("/airlines", (_req, res) => {
  try {
    const airlines = loadJson<Record<string, string>>("airlines.json");
    res.json(airlines);
  } catch (err: any) {
    sbtLogger.error("Airlines list failed", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

/* ── Auth + workspace + feature middleware (all subsequent routes) ─────── */
router.use(requireAuth);
// A masked passport / DOB / PAN ("****4567", "••••-••-••") is refused on
// every write of this router before anything else runs — before the payment
// gate, the checkout, the wallet and every supplier call
// (services/identityPiiAccess.ts refuseMaskedIdentityBody).
router.use(refuseMaskedIdentityBody);
router.use(requireWorkspace);
router.use(requireFeature("flightBookingEnabled"));

// ─── Privileged SBT user check ───────────────────────────────────────────────
// ADMIN / SUPERADMIN / HR / WORKSPACE_LEADER are never blocked by SBT guards.
function isPrivilegedSBTUser(req: any): boolean {
  const roles = (req.user?.roles || [])
    .map((r: string) => String(r).toUpperCase().replace(/[\s_-]/g, ""));
  return (
    roles.includes("SUPERADMIN") ||
    roles.includes("ADMIN") ||
    roles.includes("HR") ||
    roles.includes("WORKSPACELEADER") ||
    req.user?.customerMemberRole === "WORKSPACE_LEADER"
  );
}

// ─── SBT access guard ────────────────────────────────────────────────────────
// Verifies the user has sbtEnabled=true in the DB.
// Privileged users (ADMIN/SUPERADMIN/HR/WORKSPACE_LEADER) always bypass.
async function requireSBT(req: any, res: any, next: any) {
  try {
    if (isPrivilegedSBTUser(req)) return next();

    const userId = req.user?.id || req.user?._id;
    if (!userId) return res.status(401).json({ error: "Unauthorized" });

    // Rule A (services/houseSbt.ts): a HOUSE member has Travelbox, computed —
    // whatever User.sbtEnabled or their level template says.
    if (await isHouseSbtMember(req)) return next();

    // The caller in the session's company (services/activeMembership.ts).
    const am = await getActiveMembership(req);

    const wsCustomerId = req.workspace?.customerId?.toString();
    const userCustomerId = am?.customerId;
    if (wsCustomerId && userCustomerId && wsCustomerId !== userCustomerId) {
      return res.status(403).json({ error: "Access denied" });
    }

    if (!am || !am.flags.sbtEnabled) {
      return res.status(403).json({ error: "SBT access not enabled for this account" });
    }
    next();
  } catch {
    return res.status(500).json({ error: "Authorization check failed" });
  }
}

// ─── Travel-mode / booking-type guard for flights ────────────────────────────
async function requireFlightAccess(req: any, res: any, next: any) {
  try {
    if (isPrivilegedSBTUser(req)) return next();

    const am = await getActiveMembership(req);

    if (!am) return res.status(401).json({ error: "User not found" });

    // Check user-level sbtBookingType (in the session's company)
    if (am.flags.sbtBookingType &&
        am.flags.sbtBookingType !== "flight" &&
        am.flags.sbtBookingType !== "both") {
      return res.status(403).json({
        error: "Flight booking not permitted for your account",
        code: "FLIGHT_ACCESS_DENIED",
      });
    }

    // Check workspace-level travelMode
    if (am.customerId) {
      const workspace = await CustomerWorkspace.findOne({ customerId: am.customerId })
        .select("travelMode")
        .lean();

      if (workspace?.travelMode === "HOTELS_ONLY") {
        return res.status(403).json({
          error: "Flight booking not enabled for your company",
          code: "COMPANY_FLIGHT_ACCESS_DENIED",
        });
      }

      if (workspace?.travelMode === "APPROVAL_FLOW") {
        return res.status(403).json({
          error: "Direct booking not permitted. Please use the approval flow.",
          code: "APPROVAL_FLOW_REQUIRED",
        });
      }
    }

    next();
  } catch {
    return res.status(500).json({ error: "Access check failed" });
  }
}

/** TBO off for this workspace (services/flightSuppliers/): the route answers
 *  here and TBO is not called. Bonton fares have their own check. */
async function requireTbo(req: any, res: any, next: any) {
  try {
    if (isBontonResultIndex(req.body?.ResultIndex) || await supplierOnForRequest("TBO", req)) return next();
    return res.status(409).json(NOT_ONLINE);
  } catch (err) {
    next(err);
  }
}

// GET /api/sbt/flights/token/status — show current TBO token state (ADMIN only)
router.get("/token/status", requirePlatformAdmin, (_req: any, res: any) => {
  res.json({ ok: true, ...getTBOTokenStatus() });
});

// POST /api/sbt/flights/token/clear — clear in-memory cache (ADMIN only)
router.post("/token/clear", requirePlatformAdmin, (_req: any, res: any) => {
  clearTBOToken();
  res.json({ ok: true, message: "TBO token cache cleared. Will re-authenticate on next search." });
});

// POST /api/sbt/flights/token/logout — kill token on TBO side + clear cache (ADMIN only)
router.post("/token/logout", requirePlatformAdmin, async (_req: any, res: any) => {
  await logoutTBO();
  res.json({ ok: true, message: "TBO token logged out and cache cleared." });
});

// GET /api/sbt/flights/agency-balance — TBO wallet balance (ADMIN only)
router.get("/agency-balance", requirePlatformAdmin, async (_req: any, res: any) => {
  try {
    const data = await getAgencyBalance();
    res.json({ ok: true, ...(data as object) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Failed to fetch agency balance";
    res.status(500).json({ error: msg });
  }
});

// GET /api/sbt/flights/logs/:traceId — list TBO API logs for a session (ADMIN only)
router.get("/logs/:traceId", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const { traceId } = req.params;
    const logs = await listTBOLogs(traceId);
    res.json({ ok: true, traceId, count: logs.length, logs });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/logs/:traceId/:filename — read a single TBO log file (ADMIN only)
router.get("/logs/:traceId/:filename", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const { traceId, filename } = req.params;
    if (!filename.endsWith(".json")) {
      return res.status(400).json({ error: "Invalid filename" });
    }
    const data = await readTBOLog(traceId, filename);
    res.json({ ok: true, data });
  } catch (err: any) {
    res.status(404).json({ error: "Log file not found" });
  }
});

/** One one-way TBO search (JourneyType 1): its flights and its own TraceId. */
type OneWayLeg = { results: any[]; traceId: string; error?: string };
type OneWayPayload = Parameters<typeof searchFlights>[0];
async function searchOneWayLeg(payload: OneWayPayload): Promise<OneWayLeg> {
  try {
    const result: any = await searchFlights({ ...payload, JourneyType: 1 });
    const tboStatus = result?.Response?.ResponseStatus ?? result?.Response?.Status;
    if (tboStatus !== undefined && tboStatus !== 1) {
      const errMsg = result?.Response?.Error?.ErrorMessage || "Unknown TBO error";
      return { results: [] as any[], traceId: "", error: errMsg };
    }
    const rawResults = result?.Response?.Results ?? [];
    const flights: any[] = Array.isArray(rawResults)
      ? rawResults.flatMap((item: any) => (Array.isArray(item) ? item : [item]))
      : [];
    return { results: flights, traceId: result?.Response?.TraceId ?? "" };
  } catch (err: any) {
    return { results: [] as any[], traceId: "", error: err.message || "Search failed" };
  }
}

/**
 * Parallel one-way searches, one per leg, each with its OWN TraceId — used by
 * multi-city and by domestic round trips (two one-ways: TBO ends a TraceId
 * once a booking is made on it, so a return must never share the outbound's;
 * incident 2026-12-12, docs/audits/round-trip-traceid-expiry.md). A leg that
 * failed or came back empty is retried once after 2 s.
 */
async function searchOneWayLegs(payloads: OneWayPayload[]): Promise<OneWayLeg[]> {
  const legResults = await Promise.all(payloads.map(searchOneWayLeg));
  const failedIndexes = legResults
    .map((r, i) => (r.error || r.results.length === 0) ? i : -1)
    .filter((i) => i !== -1);
  if (failedIndexes.length > 0) {
    await new Promise<void>((r) => setTimeout(r, 2000));
    const retries = await Promise.all(failedIndexes.map((i) => searchOneWayLeg(payloads[i])));
    for (let j = 0; j < failedIndexes.length; j++) legResults[failedIndexes[j]] = retries[j];
  }
  return legResults;
}

/** Shown by a page from before a deploy it needs (it displays `error`). */
export const APP_UPDATED_MESSAGE =
  "Plumbox has been updated. Please reload this page (press F5 or Ctrl+R) and search again.";

/** The lists of flights in a search Results node (for the search log line). */
function resultLists(results: unknown): any[][] {
  if (!Array.isArray(results)) return [];
  if (results.every((r) => Array.isArray(r))) return results as any[][];
  return [results as any[]];
}

/** Results shaped [[outbound…], [return…]] — TBO's split (domestic) return. */
const isSplitReturnResults = (results: unknown) =>
  Array.isArray(results) && results.length >= 2 && Array.isArray(results[0]) && Array.isArray(results[1]);

// POST /api/sbt/flights/search-multi-city
// Fires N parallel one-way searches (one per leg) and returns per-leg results + traceIds
router.post("/search-multi-city", requireSBT, requireFlightAccess, requireTbo, async (req: any, res: any) => {
  try {
    const { legs } = req.body;
    if (!Array.isArray(legs) || legs.length < 2) {
      return res.status(400).json({ error: "At least 2 legs required" });
    }

    // Build payloads first for debug logging
    const tboPayloads = legs.map((leg: any) => ({
      origin: leg.Origin,
      destination: leg.Destination,
      departDate: leg.PreferredDepartureTime?.split("T")[0] || leg.departDate,
      adults: leg.AdultCount ?? leg.adults,
      children: leg.ChildCount ?? leg.children,
      infants: leg.InfantCount ?? leg.infants,
      JourneyType: 1 as const,
      cabinClass: leg.FlightCabinClass ?? leg.cabinClass,
    }));

    const mcBalances = searchBalances(false);
    const legResults = await searchOneWayLegs(tboPayloads);
    // Fares our TBO balance can't cover are dropped (unreadable balance: all kept).
    const mcBal = await mcBalances;
    const mcDropped = noneDropped();
    for (const r of legResults) r.results = gateList(r.results, mcBal, mcDropped);

    // Multi-city is Travel Desk only for self-service: remember these traces so
    // a booking on them is recognised without trusting the browser.
    await rememberMultiCityTraces(legResults.map((r) => r.traceId));

    // Selling prices only (services/sbtQuote.ts), with the margin each leg's
    // FareQuote will charge: this workspace's percent, domestic or international
    // by each result's own route (services/sbtMargin.ts).
    const mcMargins = await flightRouteMargins(req.workspaceObjectId);
    logSearchMix({ journey: "MULTI_CITY_LEGS", route: tboPayloads.map((p: any) => `${p.origin}-${p.destination}`).join(","),
      lists: legResults.map((r) => r.results), dropped: mcDropped, bontonOn: false }, sellingPriceOf(mcMargins));
    const mcLegs = legResults.map((r) => ({ ...r, results: sellingFlightResults(r.results, mcMargins) }));
    res.json(await withSupplierTags(req, { legs: mcLegs }));
  } catch (err: any) {
    sbtLogger.error("Multi-city parallel search failed", { userId: req.user?.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/calendar — GetCalendarFare (1 call = full month of lowest fares)
router.post("/calendar", requireSBT, requireFlightAccess, async (req: any, res: any) => {
  try {
    const { origin, destination, month, cabinClass } = req.body;
    if (!origin || !destination || !month) {
      return res.status(400).json({ error: "origin, destination, and month are required" });
    }
    // The month's fares come from TBO only: off for the workspace = no prices on the dates.
    if (!(await supplierOnForRequest("TBO", req))) return res.json({ fareMap: {}, month });

    // Routes through the shared post() wrapper in tbo.flight.service (inherits
    // ErrorCode-6 token retry, env-based host, JSON guards, timeout, real traceId).
    const data = await getCalendarFare({ origin, destination, month, cabinClass });

    // Transform SearchResults into a date-keyed map
    const body = data as { Response?: { SearchResults?: Array<{ DepartureDate?: string; Fare: number; IsLowestFareOfMonth?: boolean; AirlineCode: string; AirlineName: string }> } };
    const results = body?.Response?.SearchResults ?? [];
    const fareMap: Record<string, { fare: number; isLowest: boolean; airline: string; airlineName: string }> = {};

    // Calendar fares come back NET from TBO — apply the same flight margin as
    // /search so the date strip reflects selling price (it previously showed net).
    // DISPLAY-ONLY: clicking a date only sets the search date; the bookable fare
    // comes from /search + /farequote (which stash net for the TBO payload), so no
    // net-stash is needed here. Whole-rupee ceil to match the rest of the flight UI.
    // The workspace's percent; domestic when both airports are in India.
    const calMargin = await resolveMargin(req.workspaceObjectId, "flight", isInternationalRoute([origin, destination]));

    for (const r of results) {
      const dateKey = r.DepartureDate?.slice(0, 10);
      if (dateKey) {
        fareMap[dateKey] = {
          fare: applyMargin(Number(r.Fare) || 0, calMargin.pct),
          isLowest: r.IsLowestFareOfMonth === true,
          airline: r.AirlineCode,
          airlineName: r.AirlineName,
        };
      }
    }

    res.json({ fareMap, month });
  } catch (err: any) {
    sbtLogger.error("Calendar fare fetch failed", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/search
router.post("/search", requireSBT, requireFlightAccess, async (req: any, res: any) => {
  try {
    if (process.env.TBO_ENV === "mock") {
      const { mockFlightSearch } = await import("../data/mock-flights.js");
      return res.json(mockFlightSearch);
    }
    const { JourneyType, segments, Sources, ...rest } = req.body;
    // Which suppliers this workspace uses. Without TBO, only the trips the other
    // supplier sells can be searched (one-way, domestic return).
    const tboOn = await supplierOnForRequest("TBO", req);
    const onlyTbo = () => res.status(409).json(NOT_ONLINE);

    // Plumtrips-only feature gate: Advance Search (JT=4) and Special Return (JT=5)
    // are HOUSE Plumtrips operations. Reject for SaaS tenants regardless of role.
    const jtGate = Number(JourneyType);
    if ((jtGate === 4 || jtGate === 5) && req.workspace?.tenantType === "SAAS_HRMS") {
      const userRoles = (req.user?.roles || []).map((r: string) =>
        String(r).toUpperCase().replace(/[\s\-_]/g, "")
      );
      const isSuperAdmin = userRoles.includes("SUPERADMIN");
      if (!isSuperAdmin) {
        return res.status(403).json({
          success: false,
          error: "FEATURE_NOT_AVAILABLE",
          message: "Advance Search and Special Return are not available on your plan.",
        });
      }
    }

    if (JourneyType === 3 || JourneyType === "3") {
      if (!tboOn) return onlyTbo();
      const mcBalances = searchBalances(false);
      const result: any = await searchMultiCity({ segments, adults: rest.adults, children: rest.children, infants: rest.infants });
      const mcDropped = noneDropped();
      if (result?.Response?.Results) result.Response.Results = gateResults(result.Response.Results, await mcBalances, mcDropped);
      const mcStatus = result?.Response?.ResponseStatus ?? result?.Response?.Status;
      if (mcStatus !== undefined && mcStatus !== 1) {
        const errMsg = result?.Response?.Error?.ErrorMessage || "Unknown error";
        const errCode = result?.Response?.Error?.ErrorCode ?? "unknown";
        sbtLogger.error("TBO multi-city search failed", { errCode, errMsg });
        return res.status(502).json({
          error: "Flight search failed. Please try different dates or contact Plumtrips support.",
          tboStatus: mcStatus,
        });
      }
      const mcMargins = await flightRouteMargins(req.workspaceObjectId);
      logSearchMix({ journey: "MULTI_CITY", route: (Array.isArray(segments) ? segments : []).map((s: any) => `${s?.Origin ?? s?.origin}-${s?.Destination ?? s?.destination}`).join(","),
        lists: resultLists(result?.Response?.Results), dropped: mcDropped, bontonOn: false }, sellingPriceOf(mcMargins));
      return res.json(await withSupplierTags(req, sellingFlightResults(result, mcMargins)));
    }
    const jt = Number(JourneyType) || 1;
    // JT=4 (AdvanceSearch): don't force Sources — let TBO return all results,
    // frontend filters to GDS (IsLCC=false) client-side
    const resolvedSources = Sources ?? null;
    const tboSearchPayload = { ...rest, JourneyType: jt as 1 | 2 | 4 | 5, Sources: resolvedSources };
    console.log('[TBO SEARCH PAYLOAD]', JSON.stringify({ SearchType: tboSearchPayload.SearchType, Pnr: tboSearchPayload.Pnr, Bookingid: tboSearchPayload.Bookingid, BookingId: tboSearchPayload.BookingId }, null, 2));

    // ── Round trip = two one-ways (booking pages that send splitReturn) ──
    // A split return's two flights must sit on DIFFERENT TraceIds: TBO ends a
    // TraceId once a booking is made on it, so the return of a shared-TraceId
    // round trip was lost (incident 2026-12-12). Domestic routes: one one-way
    // search per direction, in parallel, each with its own TraceId (the
    // multi-city per-leg search). Other routes keep JourneyType 2 — an
    // international return is one combined fare and one ticket; should TBO
    // still answer with split lists, the return list is replaced by its own
    // one-way search. Response: Results [[outbound], [return]], TraceId (the
    // outbound's) and ReturnTraceId (the return's).
    const domesticReturn = () => !isInternationalRoute([rest.origin, rest.destination])
      || (String(rest.originCountry || "").toUpperCase() === "IN" && String(rest.destCountry || "").toUpperCase() === "IN");
    // Backstop for tabs opened before the two-search round trip: such a page
    // still searches a domestic round trip in one go (one TraceId) and would
    // only be refused at Payment Mode (RETURN_SEARCH_OUTDATED). Tell it now.
    if (jt === 2 && req.body?.splitReturn !== true && rest.returnDate && tboSearchPayload.SearchType == null && domesticReturn()) {
      sbtLogger.warn("[sbt-search] outdated page: round trip without splitReturn", { userId: req.user?.id });
      return res.status(409).json({ error: APP_UPDATED_MESSAGE, message: APP_UPDATED_MESSAGE, code: "APP_UPDATED" });
    }
    if (jt === 2 && req.body?.splitReturn === true && rest.returnDate && tboSearchPayload.SearchType == null) {
      const routeMargins = await flightRouteMargins(req.workspaceObjectId);
      const leg = (origin: string, destination: string, departDate: string): OneWayPayload => ({
        origin, destination, departDate,
        adults: rest.adults, children: rest.children, infants: rest.infants,
        cabinClass: rest.cabinClass, Sources: resolvedSources,
      });
      const outboundLeg = leg(rest.origin, rest.destination, rest.departDate);
      const returnLeg = leg(rest.destination, rest.origin, rest.returnDate);
      if (domesticReturn()) {
        // Bonton (when on for this workspace): one one-way search per
        // direction too, in parallel with TBO's, balanced into the same lists
        // (services/sbtFlightBalancer.ts). Bonton gets bontonGraceMs() once
        // TBO has answered; after that it is stopped and TBO's results go out
        // with the Bonton fares received so far.
        const bontonOn = await supplierOnForRequest("BONTON", req);
        if (!tboOn && !bontonOn) return onlyTbo();
        const pax = { adults: rest.adults, children: rest.children, infants: rest.infants, cabinClass: rest.cabinClass };
        const bontonStop = new AbortController();
        const balances = searchBalances(bontonOn, tboOn); // first: runs alongside the searches
        const bontonLegs: Promise<any[][]> = bontonOn
          ? Promise.all([
              searchBontonOneWay(req, { origin: rest.origin, destination: rest.destination, departDate: rest.departDate, ...pax }, bontonStop.signal),
              searchBontonOneWay(req, { origin: rest.destination, destination: rest.origin, departDate: rest.returnDate, ...pax }, bontonStop.signal),
            ])
          : Promise.resolve([[], []]);
        const [ob, ib]: OneWayLeg[] = tboOn ? await searchOneWayLegs([outboundLeg, returnLeg])
          : [{ results: [], traceId: bontonTraceId() }, { results: [], traceId: bontonTraceId() }];
        // Bonton alone: it has its own full search time, not the grace after TBO.
        const late = !tboOn ? { value: await bontonLegs, timedOut: false } : bontonOn ? await withinGrace(bontonLegs, bontonGraceMs(), [[], []] as any[][], bontonStop) : { value: [[], []] as any[][], timedOut: false };
        const bal: SearchBalances = await balances;
        const dropped = noneDropped();
        const [bOb, bIb] = late.value.map((l) => gateList(l, bal, dropped));
        const tOb = gateList(ob.results, bal, dropped);
        const tIb = gateList(ib.results, bal, dropped);
        if (!ob.traceId && !ib.traceId && !bOb.length && !bIb.length) {
          sbtLogger.error("Round-trip one-way searches failed", { obError: ob.error, ibError: ib.error });
          return res.status(502).json({ error: "Flight search failed. Please try different dates or contact Plumtrips support." });
        }
        const priceOf = sellingPriceOf(routeMargins);
        const mOb = balanceFlightLists(tOb, bOb, priceOf);
        const mIb = balanceFlightLists(tIb, bIb, priceOf);
        logSearchMix({
          journey: "RETURN_SPLIT", route: `${rest.origin}-${rest.destination}`, lists: [mOb.list, mIb.list],
          replaced: mOb.replaced + mIb.replaced, tboKept: mOb.tboKept + mIb.tboKept, dropped, balances: bal, bontonOn, bontonTimedOut: late.timedOut,
        }, priceOf);
        const pg = bontonPgByResultIndex([bOb, bIb]);
        if (bontonOn) void prefetchBontonRules(req, [mOb.list, mIb.list]); // in the background, never awaited
        return res.json(await withSupplierTags(req, addPgToSelling(sellingFlightResults({ Response: {
          ResponseStatus: 1,
          // Each direction keeps its own trace id. A made-up one only for a
          // direction that Bonton alone answered (switch off: exactly TBO's).
          TraceId: ob.traceId || (bOb.length ? bontonTraceId() : ob.traceId),
          ReturnTraceId: ib.traceId || (bIb.length ? bontonTraceId() : ib.traceId),
          Results: [mOb.list, mIb.list],
          ...(ob.error || ib.error ? { LegErrors: [ob.error || "", ib.error || ""] } : {}),
        } }, routeMargins), pg)));
      }
      if (!tboOn) return onlyTbo(); // an international return is one combined TBO fare
      const rtBalances = searchBalances(false);
      const rt: any = await searchFlights(tboSearchPayload);
      if (isSplitReturnResults(rt?.Response?.Results)) {
        const ib = await searchOneWayLeg(returnLeg);
        rt.Response.Results = [rt.Response.Results[0], ib.results];
        rt.Response.ReturnTraceId = ib.traceId;
        if (ib.error) rt.Response.LegErrors = ["", ib.error];
      }
      const rtDropped = noneDropped();
      if (rt?.Response?.Results) rt.Response.Results = gateResults(rt.Response.Results, await rtBalances, rtDropped);
      const rtStatus = rt?.Response?.ResponseStatus ?? rt?.Response?.Status;
      const rtHasResults = Array.isArray(rt?.Response?.Results) && rt.Response.Results.length > 0;
      if (rtStatus !== undefined && rtStatus !== 1 && !rtHasResults) {
        sbtLogger.error("TBO search failed", { errCode: rt?.Response?.Error?.ErrorCode ?? "unknown", errMsg: rt?.Response?.Error?.ErrorMessage });
        return res.status(502).json({ error: "Flight search failed. Please try different dates or contact Plumtrips support.", tboStatus: rtStatus });
      }
      logSearchMix({ journey: "RETURN", route: `${rest.origin}-${rest.destination}`, lists: resultLists(rt?.Response?.Results),
        dropped: rtDropped, bontonOn: false }, sellingPriceOf(routeMargins));
      return res.json(await withSupplierTags(req, sellingFlightResults(rt, routeMargins)));
    }

    // Bonton one-way (when on for this workspace), in parallel with TBO's.
    // Reissue searches, Advance Search and Special Return stay TBO-only.
    const isReissueSearch = tboSearchPayload.SearchType != null;
    const bontonOn = jt === 1 && !isReissueSearch && await supplierOnForRequest("BONTON", req);
    if (!tboOn && !bontonOn) return onlyTbo();
    // Balance gating (services/sbtFlightBalancer.ts); never on a reissue search
    // (its fares are differences, not what TBO takes from our balance).
    // Started first: it runs alongside the searches.
    const balances: Promise<SearchBalances> = isReissueSearch ? Promise.resolve({ tbo: null, bonton: null }) : searchBalances(bontonOn, tboOn);
    const bontonStop = new AbortController();
    const bontonOneWay: Promise<any[]> = bontonOn
      ? searchBontonOneWay(req, {
          origin: rest.origin, destination: rest.destination, departDate: rest.departDate,
          adults: rest.adults, children: rest.children, infants: rest.infants, cabinClass: rest.cabinClass,
        }, bontonStop.signal)
      : Promise.resolve([]);
    let result: any;
    let tboErr: unknown = null;
    try {
      result = tboOn ? await searchFlights(tboSearchPayload)
        : { Response: { ResponseStatus: 1, TraceId: bontonTraceId(), Results: [[]] } };
    } catch (err) {
      if (!bontonOn) throw err;
      tboErr = err;
    }
    // Bonton gets bontonGraceMs() once TBO has answered; then it is stopped and
    // TBO's results go out with the Bonton fares received so far.
    // Without TBO there is nothing to wait alongside: Bonton has its full search time.
    const late = !tboOn ? { value: await bontonOneWay, timedOut: false } : bontonOn ? await withinGrace(bontonOneWay, bontonGraceMs(), [] as any[], bontonStop) : { value: [] as any[], timedOut: false };
    const bal = await balances;
    const dropped = noneDropped();
    const bontonResults = gateList(late.value, bal, dropped);
    if (tboErr) {
      // TBO down: Bonton's results alone, if it has any.
      if (!bontonResults.length) throw tboErr;
      sbtLogger.warn("TBO search failed — Bonton results only", { error: (tboErr as Error)?.message });
      result = { Response: {} };
    }
    if (result?.Response?.Results) result.Response.Results = gateResults(result.Response.Results, bal, dropped);
    const margins = await flightRouteMargins(req.workspaceObjectId);
    const priceOf = sellingPriceOf(margins);
    const merged = mergeIntoOneWay(result, bontonResults, priceOf);
    const pg = bontonPgByResultIndex([bontonResults]);
    if (bontonOn) void prefetchBontonRules(req, resultLists(result?.Response?.Results)); // in the background, never awaited
    if (!isReissueSearch) {
      logSearchMix({
        journey: jt === 1 ? "ONE_WAY" : `JT${jt}`, route: `${rest.origin}-${rest.destination}`,
        lists: resultLists(result?.Response?.Results), replaced: merged.replaced, tboKept: merged.tboKept,
        dropped, balances: bal, bontonOn, bontonTimedOut: late.timedOut,
      }, priceOf);
    }

    // Temporary logging for Advance Search debugging
    if (jt === 4) {
      const tboResults = result?.Response?.Results;
      const flat = Array.isArray(tboResults?.[0]) ? tboResults[0] : (Array.isArray(tboResults) ? tboResults : []);
      const lccCount = flat.filter((f: any) => f?.IsLCC).length;
      const gdsCount = flat.filter((f: any) => f && !f.IsLCC).length;
      sbtLogger.info("[ADV-SEARCH] TBO raw result count", {
        total: flat.length,
        lcc: lccCount,
        gds: gdsCount,
        firstSource: flat[0]?.Source ?? "N/A",
        firstIsLCC: flat[0]?.IsLCC ?? "N/A",
      });
    }

    const tboStatus = result?.Response?.ResponseStatus ?? result?.Response?.Status;
    if (tboStatus !== undefined && tboStatus !== 1) {
      // If TBO returned results despite non-success status, pass them through
      const hasResults = Array.isArray(result?.Response?.Results) && result.Response.Results.length > 0;
      if (hasResults) {
        sbtLogger.warn("TBO search returned results with non-success status", { tboStatus });
        return res.json(await withSupplierTags(req, addPgToSelling(sellingFlightResults(result, margins), pg)));
      }
      const errMsg = result?.Response?.Error?.ErrorMessage || "Unknown error";
      const errCode = result?.Response?.Error?.ErrorCode ?? "unknown";
      sbtLogger.error("TBO search failed", { errCode, errMsg, isReissueSearch });
      const userMsg = isReissueSearch
        ? "Unable to find alternative flights for this booking. Please try different dates or contact Plumtrips support."
        : "Flight search failed. Please try different dates or contact Plumtrips support.";
      return res.status(502).json({
        error: userMsg,
        tboStatus,
      });
    }

    // Customer-facing: selling price only — no net, commission or margin fields
    // (services/sbtQuote.ts). The net is read again by /farequote and stored.
    // The workspace's percent, domestic or international by each result's route.
    res.json(await withSupplierTags(req, addPgToSelling(sellingFlightResults(result, margins), pg)));
    return;
  } catch (err: any) {
    sbtLogger.error("Flight search failed", { userId: req.user?.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/special-return-check
// Quick probe: does TBO have LCC Special Return (JT5) results for a given route/date?
router.post("/special-return-check", requireSBT, requireFlightAccess, async (req: any, res: any) => {
  try {
    const { origin, destination, departDate, returnDate } = req.body;
    if (!origin || !destination || !departDate || !returnDate) {
      return res.status(400).json({ error: "origin, destination, departDate, returnDate are required" });
    }
    if (!(await supplierOnForRequest("TBO", req))) {
      return res.json({ hasLCCResults: false, airlines: [], lccAirlines: [], totalResults: 0, obCount: 0, ibCount: 0, lccObCount: 0 });
    }

    const result: any = await searchFlights({
      origin,
      destination,
      departDate,
      returnDate,
      adults: 1,
      children: 0,
      infants: 0,
      JourneyType: 5,
      Sources: null,
    });

    const tboResults = result?.Response?.Results;
    const obArray: any[] = Array.isArray(tboResults?.[0]) ? tboResults[0] : [];
    const ibArray: any[] = Array.isArray(tboResults?.[1]) ? tboResults[1] : [];

    // Extract unique airline codes from ALL outbound results (full picture from TBO)
    const airlineSet = new Set<string>();
    const lccAirlineSet = new Set<string>();
    for (const flight of obArray) {
      const code = flight?.Segments?.[0]?.[0]?.Airline?.AirlineCode;
      if (code) {
        airlineSet.add(code);
        if (flight.IsLCC) lccAirlineSet.add(code);
      }
    }

    const lccCount = obArray.filter((f: any) => f.IsLCC).length;

    res.json({
      hasLCCResults: lccCount > 0,
      airlines: Array.from(airlineSet),
      lccAirlines: Array.from(lccAirlineSet),
      totalResults: obArray.length + ibArray.length,
      obCount: obArray.length,
      ibCount: ibArray.length,
      lccObCount: lccCount,
    });
  } catch (err: any) {
    sbtLogger.error("Special return check failed", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/farequote
router.post("/farequote", requireAuth, requireSBT, requireTbo, async (req: any, res: any) => {
  try {
    // A Bonton result (second supplier, services/bonton/): quoted by Bonton.
    if (isBontonResultIndex(req.body?.ResultIndex)) return await bontonFareQuoteHandler(req, res);
    if (process.env.TBO_ENV === "mock") {
      return res.json({
        Response: {
          ResponseStatus: 1,
          Results: {
            IsLCC: true,
            NonRefundable: false,
            ResultIndex: req.body.ResultIndex,
            IsPriceChanged: false,
            Fare: {
              BaseFare: 3500,
              Tax: 800,
              TotalFare: 4300,
              PublishedFare: 4300,
              Currency: "INR",
            },
            Segments: [],
          },
        },
      });
    }
    const result = await getFareQuote(req.body) as any;
    const fareResults = result?.Response?.Results;
    const corporateBookingAllowed = fareResults?.CorporateBookingAllowed || false;

    // The margin is applied here, at the authoritative quote: the customer gets
    // the selling price only (services/sbtQuote.ts sellingFlight); TBO's own
    // Fare + FareBreakdown — what Book / Ticket must send — stay on the SBTQuote
    // and are read back by the server at booking time, never from the browser.
    // The percent is this workspace's (services/sbtMargin.ts), domestic or
    // international by the quoted flight's own segments — and recorded on the quote.
    const margin = await resolveMargin(req.workspaceObjectId, "flight", isInternationalFlight(fareResults));
    const marginPct = margin.pct;
    const rawFare = fareResults?.Fare;
    let fqQuoteId: string | undefined;
    let fqSearchedAt: Date | null = null;
    if (rawFare) {
      fqQuoteId = randomUUID();
      const netPublished = Number(rawFare.PublishedFare) || 0;
      const netOffered = Number(rawFare.OfferedFare ?? rawFare.PublishedFare) || 0;
      const fqSelling = applyMargin(netPublished, marginPct);
      const fqSourceRef = `${req.body?.TraceId ?? ""}:${req.body?.ResultIndex ?? ""}`;
      try {
        const fqScope = callerScope(req);
        const fqIsMultiCity =
          req.body?.isMultiCity === true || (await isMultiCityTrace([req.body?.TraceId]));
        if (fqIsMultiCity) await rememberMultiCityTraces([result?.Response?.TraceId]);
        // When this TraceId's Search ran: checkout refuses past 12 min.
        fqSearchedAt = await searchedAtOfAny("FLIGHT", [req.body?.TraceId, result?.Response?.TraceId]);
        await SBTQuote.create({
          quoteId: fqQuoteId,
          product: "FLIGHT",
          serverDisplayFare: applyMargin(netOffered, marginPct),
          serverNetFare: netOffered,
          sourceRef: fqSourceRef,
          workspaceId: fqScope.workspaceId,
          userId: fqScope.userId,
          traceIds: [req.body?.TraceId, result?.Response?.TraceId].filter(Boolean).map(String),
          resultIndexes: [req.body?.ResultIndex, fareResults?.ResultIndex].filter(Boolean).map(String),
          // What the customer is charged for this leg (margined PublishedFare).
          sellingFare: fqSelling,
          // Which margin priced it (reports and invoices read this, never selling − net).
          ...marginRecord(margin, fqSelling - netPublished),
          isMultiCity: fqIsMultiCity,
          supplierReissueCharges:
            Number(rawFare.SupplierReissueCharges || fareResults?.FareBreakdown?.[0]?.SupplierReissueCharges) || 0,
          // Cancellation / reissue bands: TBO's Ticket reply has none, so the
          // booking takes them from here at save (services/sbtFlightCancel.ts).
          ...(Array.isArray(fareResults?.MiniFareRules) && fareResults.MiniFareRules.length
            ? { miniFareRules: fareResults.MiniFareRules } : {}),
          netFare: rawFare,
          netFareBreakdown: Array.isArray(fareResults?.FareBreakdown) ? fareResults.FareBreakdown : [],
          // Whether GST details may / must go to TBO (applyQuoteGst at Book / Ticket).
          ...(typeof fareResults?.GSTAllowed === "boolean" ? { gstAllowed: fareResults.GSTAllowed } : {}),
          ...(typeof fareResults?.IsGSTMandatory === "boolean" ? { isGstMandatory: fareResults.IsGSTMandatory } : {}),
          // LCC (ticket-lcc) or GDS (Book → Ticket): a round trip's return leg is booked by this.
          ...(typeof fareResults?.IsLCC === "boolean" ? { isLCC: fareResults.IsLCC } : {}),
          ...(fqSearchedAt ? { searchedAt: fqSearchedAt } : {}),
          // The supplier, recorded on every quote (Bonton quotes: services/bonton/bontonRoutes.ts).
          provider: "TBO",
        });
      } catch (qErr: any) {
        // Booking needs this quote (the net lives only here): no quote, no fare.
        sbtLogger.error("[sbt-quote] flight quote not stored — FareQuote refused", {
          sourceRef: fqSourceRef,
          err: qErr?.message,
        });
        return res.status(503).json({ error: "Could not confirm this fare. Please try again.", code: "QUOTE_UNAVAILABLE" });
      }
    }

    const customer = sellingFlightResults(result, marginPct);
    // Carried to the payment page inside the Results the frontend keeps.
    if (fqQuoteId && customer?.Response?.Results) customer.Response.Results.quoteId = fqQuoteId;
    res.json({
      ...customer,
      isPriceChanged: fareResults?.IsPriceChanged || false,
      isTimeChanged: fareResults?.IsTimeChanged || false,
      flightDetailChangeInfo: fareResults?.FlightDetailChangeInfo || null,
      isseatmandatory: fareResults?.isseatmandatory || false,
      ismealmandatory: fareResults?.ismealmandatory || false,
      corporateBookingAllowed,
      quoteId: fqQuoteId,
      // How long ago this TraceId's Search ran (ms, null if unknown): the page
      // starts its session timer from the Search, not from this FareQuote.
      sessionAgeMs: sessionAgeMs(fqSearchedAt),
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/price-rbd
router.post("/price-rbd", requireAuth, requireSBT, requireTbo, async (req: any, res: any) => {
  try {
    if ((req.body?.AirSearchResult || []).some((r: any) => isBontonResultIndex(r?.ResultIndex))) {
      return res.status(400).json({ error: "Fare re-pricing is not available for this flight.", code: "NOT_AVAILABLE" });
    }
    const segments = req.body?.AirSearchResult?.[0]?.Segments ?? [];
    const fareClasses = segments.flat().map((s: any) => s?.Airline?.FareClass);
    const result = await getPriceRBD(req.body);
    logTBOCall({
      method: "PriceRBD",
      traceId: req.body?.TraceId || "unknown",
      request: req.body,
      response: result,
    });
    res.json(sellingFlightResults(result, await flightRouteMargins(req.workspaceObjectId)));
  } catch (err: any) {
    sbtLogger.error("[PRICE-RBD] error", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/farerule
router.post("/farerule", requireAuth, requireSBT, requireTbo, async (req: any, res: any) => {
  try {
    if (isBontonResultIndex(req.body?.ResultIndex)) return await bontonFareRuleHandler(req, res);
    if (process.env.TBO_ENV === "mock") {
      return res.json({
        Response: {
          ResponseStatus: 1,
          FareRules: [
            {
              Origin: req.body.Origin || "DEL",
              Destination: req.body.Destination || "BOM",
              FareRuleDetail:
                "Cancellation: ₹3,500 fee applies 0-24 hrs before departure.\nDate Change: ₹2,000 fee + fare difference.\nNo-show: Non-refundable.",
            },
          ],
        },
      });
    }
    const result = await getFareRule(req.body);
    // Keep the structured rules for this fare: the booking takes them at save
    // (the Cancel preview reads them before the FareQuote's flat list).
    const fareRules = structuredFareRules(result);
    if (fareRules.length && req.body?.TraceId && req.body?.ResultIndex) {
      try {
        await SBTFareRuleQuote.create({ sourceRef: `${req.body.TraceId}:${req.body.ResultIndex}`, ...callerScope(req), fareRules });
      } catch (frErr: any) {
        sbtLogger.warn("[farerule] rules not kept", { traceId: req.body.TraceId, err: frErr?.message });
      }
    }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** A Bonton fare is booked through checkout only (services/bonton/bontonFulfil.ts):
 *  the staff direct TBO routes refuse it before any payment is claimed. */
function refuseBontonDirect(req: any, res: any, next: any) {
  const b = req.body || {};
  if (isBontonResultIndex(b.ResultIndex) || isBontonResultIndex(b.returnResultIndex)) {
    return res.status(400).json({ error: "Please book this flight through checkout.", code: "CHECKOUT_REQUIRED" });
  }
  next();
}

// POST /api/sbt/flights/book
router.post("/book", requireSBT, requireFlightAccess, ...sbtBookerGuards, requireSBTStaffDirect, refuseBontonDirect, requireTbo, paymentGate("flight-book"), async (req: any, res: any) => {
  try {
    if (isDirectSplitReturn(req.body)) return res.status(400).json(RETURN_USE_CHECKOUT_BODY);
    if (await maybeRouteToDemoSimulator(req, res, "flight-book")) return;
    // UNREGISTERED (B2C) company: no GST details go to TBO.
    await stripSbtGstIfUnregistered(req);
    // Guard: LCC flights must use /ticket-lcc, not /book
    if (req.body?.isLCC === true) {
      return res.status(400).json({
        error: "Use /ticket-lcc for LCC flights",
        isLCC: true,
        code: "LCC_USE_TICKET",
      });
    }

    // Validate seat/meal/PAN/passport requirements from stored FareQuote
    const bookFareResults = req.body?.fareQuoteResults || req.body?.fareResults;
    const bookPassengers: any[] = req.body?.Passengers ?? [];
    const bookValErr = validateTBOBookingRequirements(bookFareResults, bookPassengers);
    if (bookValErr) return res.status(400).json({ error: bookValErr });

    // NDC detection — primary signal is req.body.isNDC (set by frontend),
    // airlineCode is secondary insurance
    const bookAirlineCode = req.body?.airlineCode
      || req.body?.Passengers?.[0]?.Fare?.AirlineCode
      || "";
    const bookIsNDCFlag = req.body?.isNDC === true;
    const bookIsNDC = isNDCFlight(bookAirlineCode, bookIsNDCFlag);
    if (bookIsNDC) sbtLogger.info("[NDC BOOK]", { airlineCode: bookAirlineCode });

    // Duplicate booking prevention (24hr window)
    const userId = req.user?.id || req.user?._id;
    if (userId && bookAirlineCode && req.body?.flightNumber) {
      const paxNames = bookPassengers.map((p: any) => `${p.FirstName || ""} ${p.LastName || ""}`.trim());
      const dupErr = await checkDuplicateBooking({
        userId,
        workspaceId: req.workspaceObjectId,
        originCode: req.body?.originCode || "",
        destinationCode: req.body?.destinationCode || "",
        departureDate: req.body?.departureDate || "",
        airlineCode: bookAirlineCode,
        flightNumber: req.body.flightNumber,
        passengerNames: paxNames,
      });
      if (dupErr) return res.status(409).json({ error: dupErr, code: "DUPLICATE_BOOKING" });
    }

    // Resolve corporate PAN: the workspace's, else its Customer's panNumber.
    const bookCustomerId = (req as any).workspace?.customerId?.toString() || (req.user as any)?.customerId;
    const bookCorporatePAN = await resolveCorporatePan(bookCustomerId);
    const bookIsCorporate = req.body.corporateBookingAllowed === true && !!bookCorporatePAN;

    // The TBO net fare comes from the server's FareQuote (services/sbtQuote.ts),
    // never from the browser: any client Passengers[].Fare is replaced.
    const bookNet = await loadFlightNet(req, { resultIndex: req.body?.ResultIndex });
    if (isRefusal(bookNet)) return res.status(bookNet.status).json({ error: bookNet.error, code: bookNet.code });
    // GST details only where the stored FareQuote allows them (F4).
    const bookGst = applyQuoteGst(applyQuoteFares(bookPassengers, bookNet.ob), bookNet.ob);
    if (isRefusal(bookGst)) return res.status(bookGst.status).json({ error: bookGst.error, code: bookGst.code });
    const bookNetPassengers = bookGst.passengers;
    req.supplierGst = supplierGstOf(bookNetPassengers); // kept on the booking

    const data = await bookFlight({ ...req.body, Passengers: bookNetPassengers, IsGSTMandatory: bookGst.isGstMandatory, isNDC: bookIsNDC, airlineCode: bookAirlineCode, destinationCode: req.body?.destinationCode, isCorporate: bookIsCorporate, corporatePAN: bookCorporatePAN }) as any;

    // Check for TBO-level failure
    const responseStatus = data?.Response?.ResponseStatus;
    if (responseStatus !== undefined && responseStatus !== 1) {
      const tboErr = data?.Response?.Error?.ErrorMessage || "Booking failed from supplier side";
      const tboCode = data?.Response?.Error?.ErrorCode;
      sbtLogger.warn("TBO Book rejected", { responseStatus, tboCode, tboErr });
      return res.status(400).json({
        error: tboErr,
        tboStatus: responseStatus,
        tboErrorCode: tboCode,
      });
    }

    // Check if price changed during booking
    const bookIsPriceChanged = data?.Response?.IsPriceChanged === true
      || data?.Response?.Response?.IsPriceChanged === true;

    // TBO Book response is double-nested: { Response: { Response: { PNR, BookingId, ... } } }
    const inner = data?.Response?.Response;
    const pnr = inner?.PNR ?? "";
    const bookingId = inner?.BookingId ?? "";
    const bookedPassengers = inner?.FlightItinerary?.Passenger ?? [];

    sbtLogger.info("TBO Book result", { pnr, bookingId, passengerCount: bookedPassengers.length, isPriceChanged: bookIsPriceChanged });

    // Compute certification case label while full payload is available
    const bookLeadPax = (req.body?.Passengers ?? [])[0] ?? {};
    const bookIsIntl = !!(bookLeadPax.PassportNo && bookLeadPax.PassportNo.length > 3);
    const bookCaseLabel = resolveCaseLabel({
      isLCC: false,
      isNDC: bookIsNDC,
      isReturn: req.body?.isReturn === true,
      isSpecialReturn: req.body?.isSpecialReturn === true,
      isMultiCity: req.body?.isMultiCity === true,
      isInternational: bookIsIntl,
      isCalendarFare: req.body?.isCalendarFare === true,
      isPriceRBD: req.body?.isPriceRBD === true || req.body?.isAdvanceSearch === true,
    });

    const bookBody = {
      ...(data as object),
      // Surface extracted fields at top level for easy frontend access
      PNR: pnr,
      BookingId: bookingId,
      BookedPassengers: bookedPassengers,
      caseLabel: bookCaseLabel,
      isPriceChanged: bookIsPriceChanged,
    };
    await keepSupplierResponse(req, bookingId, bookBody);
    // Customer copy: no TBO Fare / FareBreakdown / commission (selling total is ours).
    res.json(stripFlightBookingFares(bookBody));
  } catch (err: any) {
    // Timeout recovery: poll GetBookingDetails to check if TBO processed it
    if (isTBOTimeoutError(err)) {
      sbtLogger.warn("TBO Book timeout — starting polling recovery", { traceId: req.body?.TraceId });
      const pollResult = await pollBookingOnTimeout(req.body?.lastKnownBookingId, req.body?.TraceId);
      if (pollResult.found) {
        return sendBookingResponse(req, res, { ...pollResult.data, recoveredFromTimeout: true });
      }
      return res.status(504).json({
        status: "timeout_unconfirmed",
        message: "Booking may be pending — check My Bookings",
        traceId: req.body?.TraceId,
      });
    }
    sbtLogger.error("[BOOK ERROR]", { error: err?.message });
    res.status(500).json({ error: err?.message || "Book failed" });
  }
});

// POST /api/sbt/flights/ticket
router.post("/ticket", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, requireSBTStaffDirect, requireTbo, paymentGate("flight-ticket"), async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "flight-ticket")) return;
    // Validate ticket-level PAN/passport requirements
    const ticketFareResults = req.body?.fareQuoteResults || req.body?.fareResults;
    if (ticketFareResults) {
      const ticketValErr = validateTBOTicketRequirements(ticketFareResults, req.body?.Passengers ?? []);
      if (ticketValErr) return res.status(400).json({ error: ticketValErr });
    }

    const result = await ticketFlight({
      TraceId: req.body?.TraceId,
      PNR: req.body?.PNR,
      BookingId: Number(req.body?.BookingId),
      acceptPriceChange: false,
    }) as any;
    if (result?._priceChanged) return res.status(409).json({ ...FARE_CHANGED_BODY, tboResponse: stripFlightBookingFares(result?.Response ?? null) });

    // TBO certification: call GetBookingDetails after successful Ticket
    const ticketStatus = result?.Response?.ResponseStatus;
    const traceId = result?.Response?.TraceId || req.body?.TraceId;
    const bookingId = result?.Response?.Response?.BookingId
      ?? result?.Response?.Response?.FlightItinerary?.BookingId;
    if (ticketStatus === 1 && bookingId) {
      const pnr = result?.Response?.Response?.PNR
        ?? result?.Response?.Response?.FlightItinerary?.PNR ?? "";
      const gdsCaseLabel = req.body?.caseLabel || "Case1_GDS_OneWay";
      let bookingDetails = null;
      try {
        const start = Date.now();
        bookingDetails = await getBookingDetails({ bookingId: String(bookingId) });
        logTBOCall({
          method: "GetBookingDetails",
          traceId,
          request: { EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1", TokenId: "***", BookingId: bookingId },
          response: bookingDetails,
          durationMs: Date.now() - start,
        });
      } catch (detailsErr: any) {
        sbtLogger.warn("GetBookingDetails after GDS Ticket failed", { bookingId, error: detailsErr?.message });
      } finally {
        consolidateCertificationLogs(traceId, bookingId, pnr, gdsCaseLabel).catch(() => {});
      }
      return sendBookingResponse(req, res, { ...result, BookingDetails: bookingDetails });
    }

    res.json(stripFlightBookingFares(result));
  } catch (err: any) {
    if (isTBOTimeoutError(err)) {
      sbtLogger.warn("TBO Ticket timeout — starting polling recovery", { bookingId: req.body?.BookingId });
      const pollResult = await pollBookingOnTimeout(req.body?.BookingId?.toString(), req.body?.TraceId);
      if (pollResult.found) {
        return sendBookingResponse(req, res, { ...pollResult.data, recoveredFromTimeout: true });
      }
      return res.status(504).json({
        status: "timeout_unconfirmed",
        message: "Booking may be pending — check My Bookings",
        bookingId: req.body?.BookingId,
        traceId: req.body?.TraceId,
      });
    }
    sbtLogger.error("[TICKET ERROR]", { error: err?.message });
    res.status(500).json({ error: err?.message || "Ticket failed" });
  }
});

// GET /api/sbt/flights/booking/:id
router.get("/booking/:id", requireAuth, requireSBT, requireTbo, async (req: any, res: any) => {
  try {
    const result = await getBookingDetails({ bookingId: req.params.id });
    res.json(stripFlightBookingFares(result));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/ssr
router.post("/ssr", requireSBT, requireTbo, async (req: any, res: any) => {
  try {
    if (isBontonResultIndex(req.body?.ResultIndex)) return await bontonSsrHandler(req, res);
    // Multi-city flights have no SSR support per TBO
    if (Number(req.body?.JourneyType) === 3) {
      return res.json({
        Response: {
          MealDynamic: [], SeatDynamic: [], Baggage: [],
          ResponseStatus: 1, Error: { ErrorCode: 0, ErrorMessage: "" },
        },
      });
    }
    if (process.env.TBO_ENV === "mock") {
      return res.json({
        Response: {
          ResponseStatus: 1,
          SeatDynamic: [],
          Baggage: [],
          MealDynamic: [],
        },
      });
    }
    const result = await getSSR(req.body);
    // Keep TBO's add-on prices server-side: create-order / ticket price seats,
    // meals and bags from this, not from the browser.
    await rememberSsr(req, req.body?.TraceId, req.body?.ResultIndex, result as any);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/ticket-lcc
router.post("/ticket-lcc", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, requireSBTStaffDirect, refuseBontonDirect, requireTbo, paymentGate("flight-ticket-lcc"), async (req: any, res: any) => {
  try {
    // A split round trip is booked through checkout only (both legs, own PNRs).
    if (isDirectSplitReturn(req.body)) return res.status(400).json(RETURN_USE_CHECKOUT_BODY);
    if (await maybeRouteToDemoSimulator(req, res, "flight-ticket-lcc")) return;
    // UNREGISTERED (B2C) company: no GST details go to TBO (both legs).
    await stripSbtGstIfUnregistered(req);

    // Every passenger's TBO net Fare comes from the server's FareQuote of its leg
    // (services/sbtQuote.ts) — any client Fare is replaced before anything reads it.
    {
      const b = req.body || {};
      const splitReturn = b.isReturn && !b.isSpecialReturn && b.returnResultIndex;
      const net = await loadFlightNet(req, {
        resultIndex: b.ResultIndex,
        returnResultIndex: splitReturn ? b.returnResultIndex : undefined,
      });
      if (isRefusal(net)) return res.status(net.status).json({ error: net.error, code: net.code });
      // GST details only where each leg's stored FareQuote allows them (F4);
      // IsGSTMandatory is the server's, never the browser's.
      const obGst = applyQuoteGst(applyQuoteFares(b.Passengers, net.ob), net.ob);
      if (isRefusal(obGst)) return res.status(obGst.status).json({ error: obGst.error, code: obGst.code });
      b.Passengers = obGst.passengers;
      req.supplierGst = supplierGstOf(obGst.passengers); // kept on the booking
      b.IsGSTMandatory = obGst.isGstMandatory;
      b.returnIsGSTMandatory = obGst.isGstMandatory;
      if (splitReturn && net.ib) {
        const ibGst = applyQuoteGst(applyQuoteFares(b.returnPassengers, net.ib), net.ib);
        if (isRefusal(ibGst)) return res.status(ibGst.status).json({ error: ibGst.error, code: ibGst.code });
        b.returnPassengers = ibGst.passengers;
        b.returnIsGSTMandatory = ibGst.isGstMandatory;
      }
    }
    const { isReturn, returnResultIndex, returnTraceId, returnPassengers, isSpecialReturn, isReturnGDS } = req.body;

    // NDC detection for ticket-lcc — primary signal is req.body.isNDC,
    // airlineCode is secondary insurance
    const ticketAirlineCode = req.body?.airlineCode
      || req.body?.Passengers?.[0]?.Fare?.AirlineCode
      || "";
    const ticketIsNDCFlag = req.body?.isNDC === true;
    const ticketIsNDC = isNDCFlight(ticketAirlineCode, ticketIsNDCFlag);
    if (ticketIsNDC) sbtLogger.info("[NDC TICKET-LCC]", { airlineCode: ticketAirlineCode });

    // Resolve dynamic certification case label
    const lccLeadPax = (req.body?.Passengers ?? [])[0] ?? {};
    const lccIsIntl = !!(lccLeadPax.PassportNo && lccLeadPax.PassportNo.length > 3);
    const lccCaseLabel = resolveCaseLabel({
      isLCC: true,
      isNDC: ticketIsNDC,
      isReturn: !!isReturn,
      isSpecialReturn: !!isSpecialReturn,
      isMultiCity: req.body?.isMultiCity === true,
      isInternational: lccIsIntl,
      isCalendarFare: req.body?.isCalendarFare === true,
      isPriceRBD: req.body?.isPriceRBD === true || req.body?.isAdvanceSearch === true,
    });

    sbtLogger.info('[TICKET-LCC ENTRY]', {
      passengerCount: req.body?.Passengers?.length,
      isReturn: !!isReturn,
      isNDC: ticketIsNDC,
    });

    // Validate seat/meal/PAN/passport requirements from stored FareQuote
    const lccFareResults = req.body?.fareQuoteResults || req.body?.fareResults;
    const lccPassengers: any[] = req.body?.Passengers ?? [];
    const lccValErr = validateTBOBookingRequirements(lccFareResults, lccPassengers);
    if (lccValErr) return res.status(400).json({ error: lccValErr });

    // Duplicate booking prevention (24hr window)
    const lccUserId = req.user?.id || req.user?._id;
    if (lccUserId && ticketAirlineCode && req.body?.flightNumber) {
      const paxNames = lccPassengers.map((p: any) => `${p.FirstName || ""} ${p.LastName || ""}`.trim());
      const dupErr = await checkDuplicateBooking({
        userId: lccUserId,
        workspaceId: req.workspaceObjectId,
        originCode: req.body?.originCode || "",
        destinationCode: req.body?.destinationCode || "",
        departureDate: req.body?.departureDate || "",
        airlineCode: ticketAirlineCode,
        flightNumber: req.body.flightNumber,
        passengerNames: paxNames,
      });
      if (dupErr) return res.status(409).json({ error: dupErr, code: "DUPLICATE_BOOKING" });
    }

    // Validate ticket-level PAN/passport requirements
    const lccTicketValErr = validateTBOTicketRequirements(lccFareResults, lccPassengers);
    if (lccTicketValErr) return res.status(400).json({ error: lccTicketValErr });

    // Resolve corporate PAN: the workspace's, else its Customer's panNumber.
    const lccCustomerId = (req as any).workspace?.customerId?.toString() || (req.user as any)?.customerId;
    const lccCorporatePAN = await resolveCorporatePan(lccCustomerId);
    const lccIsCorporate = req.body.corporateBookingAllowed === true && !!lccCorporatePAN;
    const corpParams = lccIsCorporate ? { isCorporate: true as const, corporatePAN: lccCorporatePAN } : {};

    const lccIsInternational = req.body.isInternational ?? lccIsIntl;
    const lccSegments = lccFareResults?.Segments ?? req.body.Segments ?? [];
    const lccFreeBaggage = (req.body.FreeBaggage ?? []).filter((b: any) => b.Price === 0);
    const lccAirlineCode = ticketAirlineCode || req.body?.airlineCode || "";
    const lccDestCode = req.body?.destinationCode || "";

    // Convert SeatPreference → SeatDynamic (flat array) if frontend sent old format
    function convertSeatPreferences(passengers: any[]) {
      for (const pax of passengers) {
        if (pax.SeatPreference && !pax.SeatDynamic) {
          const items = Array.isArray(pax.SeatPreference) ? pax.SeatPreference : [pax.SeatPreference];
          pax.SeatDynamic = items.map((sp: any) => ({
            AirlineCode: sp.AirlineCode || "",
            FlightNumber: sp.FlightNumber || "",
            CraftType: sp.CraftType || "",
            Origin: sp.Origin || "",
            Destination: sp.Destination || "",
            AvailablityType: sp.AvailablityType ?? 0,
            Description: Number(sp.Description) || 2,
            Code: sp.Code || "",
            RowNo: sp.RowNo || (sp.Code?.replace(/[A-Z]/gi, "") || "0"),
            SeatNo: sp.Code || "",
            SeatType: sp.SeatType ?? 0,
            SeatWayType: sp.WayType || sp.SeatWayType || 2,
            Compartment: sp.Compartment ?? 0,
            Deck: sp.Deck ?? 0,
            Currency: sp.Currency || "INR",
            Price: sp.Price || 0,
          }));
          delete pax.SeatPreference;
        }
      }
    }

    const obPassengers: any[] = req.body?.Passengers ?? [];
    convertSeatPreferences(obPassengers);

    // Log full payload for debugging before any ticketLCC call
    sbtLogger.info("[TBO TICKET PRE-CALL]", {
      module: "sbt",
      TraceId: req.body.TraceId,
      ResultIndex: req.body.ResultIndex?.substring(0, 30) + "...",
      isSpecialReturn,
      isReturn,
      isNDC: ticketIsNDC,
      isInternational: lccIsInternational,
      airlineCode: lccAirlineCode,
      passengers: obPassengers.map((p: any) => ({
        name: `${p.FirstName} ${p.LastName}`,
        PaxType: p.PaxType,
        SeatDynamic: p.SeatDynamic,
        MealDynamic: p.MealDynamic,
        Baggage: p.Baggage,
      })),
    });

    // ── Special Return: single ticketLCC call, TBO returns one PNR for both legs ──
    if (isSpecialReturn && isReturn) {

      const result = await ticketLCC({
        TraceId: req.body.TraceId,
        ResultIndex: req.body.ResultIndex,
        Passengers: obPassengers,
        IsPriceChangeAccepted: true,
        acceptPriceChange: false,
        isNDC: ticketIsNDC,
        isInternational: lccIsInternational,
        airlineCode: lccAirlineCode,
        destinationCode: lccDestCode,
        Segments: lccSegments,
        FreeBaggage: lccFreeBaggage,
        ...(req.body.GSTCompanyInfo ? { GSTCompanyInfo: req.body.GSTCompanyInfo } : {}),
        ...(req.body.IsGSTMandatory != null ? { IsGSTMandatory: req.body.IsGSTMandatory } : {}),
        ...corpParams,
      }) as any;
      if (result?._priceChanged) return res.status(409).json({ ...FARE_CHANGED_BODY, tboResponse: stripFlightBookingFares(result?.Response ?? null) });

      const ticketStatus = result?.Response?.ResponseStatus;
      const traceId = result?.Response?.TraceId || req.body?.TraceId;
      const bookingId = result?.Response?.Response?.BookingId
        ?? result?.Response?.Response?.FlightItinerary?.BookingId;
      const pnr = result?.Response?.Response?.PNR
        ?? result?.Response?.Response?.FlightItinerary?.PNR ?? "";

      if (ticketStatus === 1 && bookingId) {
        let bookingDetails = null;
        try {
          const start = Date.now();
          bookingDetails = await getBookingDetails({ bookingId: String(bookingId) });
          logTBOCall({
            method: "GetBookingDetails",
            traceId,
            request: { EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1", TokenId: "***", BookingId: bookingId },
            response: bookingDetails,
            durationMs: Date.now() - start,
          });
        } catch (detailsErr: any) {
          sbtLogger.warn("GetBookingDetails after Special Return LCC Ticket failed", { bookingId, error: detailsErr?.message });
        } finally {
          consolidateCertificationLogs(traceId, bookingId, pnr, lccCaseLabel).catch(() => {});
        }
        return sendBookingResponse(req, res, { ...result, isSpecialReturn: true, BookingDetails: bookingDetails });
      }
      return res.json(stripFlightBookingFares({ ...result, isSpecialReturn: true }));
    }

    // ── Return LCC: two separate ticketLCC calls (OB + IB) ──
    if (isReturn && returnResultIndex) {
      const ibPassengers: any[] = returnPassengers ?? [];
      convertSeatPreferences(ibPassengers);

      // 1. Ticket OB leg
      sbtLogger.info('[TICKET-LCC] Ticketing OB leg...');
      // Which add-ons TBO made us drop (seat / everything) — the checkout refunds them.
      let obSsrStripped = "";
      const obPayload = {
        TraceId: req.body.TraceId,
        ResultIndex: req.body.ResultIndex,
        Passengers: obPassengers,
        IsPriceChangeAccepted: true,
        acceptPriceChange: false,
        isNDC: ticketIsNDC,
        isInternational: lccIsInternational,
        airlineCode: lccAirlineCode,
        destinationCode: lccDestCode,
        Segments: lccSegments,
        FreeBaggage: lccFreeBaggage,
        ...(req.body.GSTCompanyInfo ? { GSTCompanyInfo: req.body.GSTCompanyInfo } : {}),
        ...(req.body.IsGSTMandatory != null ? { IsGSTMandatory: req.body.IsGSTMandatory } : {}),
        ...corpParams,
      };
      let obResult = await ticketLCC(obPayload) as any;

      // Retry 1: strip seat only, keep meal — TBO may accept meal without seat
      const obErr = obResult?.Response?.Error?.ErrorMessage
        ?? obResult?.Response?.Response?.Error?.ErrorMessage ?? "";
      if (obResult?.Response?.ResponseStatus !== 1 && (/invalid meal/i.test(obErr) || /meal.*mandatory/i.test(obErr) || /mandatory.*meal/i.test(obErr) || /seat/i.test(obErr))) {
        sbtLogger.info('[TICKET-LCC] OB SSR error — retry 1: strip seat, keep meal', { module: 'sbt', error: obErr });
        obSsrStripped = "seat";
        const obPassengersNoSeat = obPassengers.map((p: any) => ({ ...p, SeatDynamic: [] }));
        obResult = await ticketLCC({
          ...obPayload,
          Passengers: obPassengersNoSeat,
        }) as any;

        // Retry 2: strip both seat and meal if still failing
        const obErr2 = obResult?.Response?.Error?.ErrorMessage
          ?? obResult?.Response?.Response?.Error?.ErrorMessage ?? "";
        if (obResult?.Response?.ResponseStatus !== 1 && (/invalid meal/i.test(obErr2) || /meal.*mandatory/i.test(obErr2) || /mandatory.*meal/i.test(obErr2) || /seat/i.test(obErr2))) {
          sbtLogger.info('[TICKET-LCC] OB SSR error — retry 2: strip seat and meal', { module: 'sbt', error: obErr2 });
          obSsrStripped = "all";
          const obPassengersNoSSR = obPassengers.map((p: any) => ({
            ...p, SeatDynamic: [], MealDynamic: [], Baggage: [],
          }));
          obResult = await ticketLCC({
            ...obPayload,
            Passengers: obPassengersNoSSR,
            FreeBaggage: [],
          }) as any;
        }
      }

      if (obResult?._priceChanged) return res.status(409).json({ ...FARE_CHANGED_BODY, tboResponse: stripFlightBookingFares(obResult?.Response ?? null) });
      const obStatus = obResult?.Response?.ResponseStatus;
      const obBookingId = obResult?.Response?.Response?.BookingId
        ?? obResult?.Response?.Response?.FlightItinerary?.BookingId;
      const obPNR = obResult?.Response?.Response?.PNR
        ?? obResult?.Response?.Response?.FlightItinerary?.PNR ?? "";

      if (obStatus !== 1 || !obBookingId) {
        const obError = obResult?.Response?.Error?.ErrorMessage
          ?? obResult?.Response?.Response?.Error?.ErrorMessage ?? "OB ticketing failed";
        sbtLogger.error('[TICKET-LCC] OB leg failed', { error: obError });
        // After a seat / meal retry the first TBO error is the real reason
        // (the retry mostly gets only "TraceId expired"): services/sbtFulfil.ts reasonOf.
        return res.json({ ...stripFlightBookingFares(obResult), ...(obSsrStripped && obErr ? { firstTboError: obErr } : {}) });
      }
      sbtLogger.info('[TICKET-LCC] OB leg success');

      // 2. Ticket IB leg
      const ibTraceId = returnTraceId || req.body.TraceId;
      let ibResult: any;
      let ibBookingId: any;
      let ibPNR: string = "";
      let ibSsrStripped = "";

      if (isReturnGDS) {
        // ── Mixed carrier: IB is GDS → Book first, then Ticket ──
        sbtLogger.info('[TICKET-LCC] IB leg is GDS — using Book + Ticket flow');

        const ibBookResult = await bookFlight({
          TraceId: ibTraceId,
          ResultIndex: returnResultIndex,
          Passengers: ibPassengers,
          isNDC: ticketIsNDC,
          ...(req.body.returnIsGSTMandatory != null ? { IsGSTMandatory: req.body.returnIsGSTMandatory } : {}),
          ...(req.body.GSTCompanyInfo ? { GSTCompanyInfo: req.body.GSTCompanyInfo } : {}),
          ...corpParams,
        }) as any;

        ibPNR = ibBookResult?.Response?.Response?.PNR
          ?? ibBookResult?.Response?.PNR ?? "";
        ibBookingId = ibBookResult?.Response?.Response?.BookingId
          ?? ibBookResult?.Response?.BookingId;

        if (!ibPNR || !ibBookingId) {
          const ibBookError = ibBookResult?.Response?.Error?.ErrorMessage
            ?? ibBookResult?.Response?.Response?.Error?.ErrorMessage ?? "IB GDS Book failed";
          sbtLogger.error('[TICKET-LCC] IB GDS Book failed', { error: ibBookError });
          // OB succeeded but IB Book failed — return OB result with IB error
          return sendBookingResponse(req, res, {
            ...obResult,
            isReturn: true,
            returnPnr: "",
            returnBookingId: "",
            returnError: ibBookError,
            ibBookFailed: true,
          });
        }

        sbtLogger.info('[TICKET-LCC] IB GDS Book success');

        const ibTicketResult = await ticketFlight({
          TraceId: ibTraceId,
          PNR: ibPNR,
          BookingId: Number(ibBookingId),
          acceptPriceChange: false,
        }) as any;

        sbtLogger.info('[TICKET-LCC] IB GDS Ticket complete', {
          status: ibTicketResult?.Response?.ResponseStatus,
        });

        ibResult = ibTicketResult;
      } else {
        // ── Both legs LCC → ticketLCC for IB ──
        sbtLogger.info('[TICKET-LCC] Ticketing IB LCC leg...');
        const ibSegments = req.body.ReturnSegments ?? [];
        const ibFreeBaggage = (req.body.ReturnFreeBaggage ?? []).filter((b: any) => b.Price === 0);
        const ibPayload = {
          TraceId: ibTraceId,
          ResultIndex: returnResultIndex,
          Passengers: ibPassengers,
          IsPriceChangeAccepted: true,
          acceptPriceChange: false,
          isNDC: ticketIsNDC,
          isInternational: lccIsInternational,
          airlineCode: lccAirlineCode,
          destinationCode: req.body?.returnDestinationCode || lccDestCode,
          Segments: ibSegments,
          FreeBaggage: ibFreeBaggage,
          ...(req.body.GSTCompanyInfo ? { GSTCompanyInfo: req.body.GSTCompanyInfo } : {}),
          ...(req.body.returnIsGSTMandatory != null ? { IsGSTMandatory: req.body.returnIsGSTMandatory } : {}),
          ...corpParams,
        };
        ibResult = await ticketLCC(ibPayload) as any;

        // Retry 1: strip seat only, keep meal — TBO may accept meal without seat
        const ibErr = ibResult?.Response?.Error?.ErrorMessage
          ?? ibResult?.Response?.Response?.Error?.ErrorMessage ?? "";
        if (ibResult?.Response?.ResponseStatus !== 1 && (/invalid meal/i.test(ibErr) || /meal.*mandatory/i.test(ibErr) || /mandatory.*meal/i.test(ibErr) || /seat/i.test(ibErr))) {
          sbtLogger.info('[TICKET-LCC] IB SSR error — retry 1: strip seat, keep meal', { module: 'sbt', error: ibErr });
          ibSsrStripped = "seat";
          const ibPassengersNoSeat = ibPassengers.map((p: any) => ({ ...p, SeatDynamic: [] }));
          ibResult = await ticketLCC({
            ...ibPayload,
            Passengers: ibPassengersNoSeat,
          }) as any;

          // Retry 2: strip both seat and meal if still failing
          const ibErr2 = ibResult?.Response?.Error?.ErrorMessage
            ?? ibResult?.Response?.Response?.Error?.ErrorMessage ?? "";
          if (ibResult?.Response?.ResponseStatus !== 1 && (/invalid meal/i.test(ibErr2) || /meal.*mandatory/i.test(ibErr2) || /mandatory.*meal/i.test(ibErr2) || /seat/i.test(ibErr2))) {
            sbtLogger.info('[TICKET-LCC] IB SSR error — retry 2: strip seat and meal', { module: 'sbt', error: ibErr2 });
            ibSsrStripped = "all";
            const ibPassengersNoSSR = ibPassengers.map((p: any) => ({
              ...p, SeatDynamic: [], MealDynamic: [], Baggage: [],
            }));
            ibResult = await ticketLCC({
              ...ibPayload,
              Passengers: ibPassengersNoSSR,
              FreeBaggage: [],
            }) as any;
          }
        }

        ibBookingId = ibResult?.Response?.Response?.BookingId
          ?? ibResult?.Response?.Response?.FlightItinerary?.BookingId;
        ibPNR = ibResult?.Response?.Response?.PNR
          ?? ibResult?.Response?.Response?.FlightItinerary?.PNR ?? "";
      }

      // A fare change on the return leg: outbound is ticketed, return is not.
      const ibFareChanged = ibResult?._priceChanged === true;
      if (ibFareChanged) { ibBookingId = undefined; ibPNR = ""; }
      const ibStatus = ibResult?.Response?.ResponseStatus;
      sbtLogger.info('[TICKET-LCC] IB leg result', {
        ibStatus, isReturnGDS: !!isReturnGDS,
      });

      // 3. GetBookingDetails for both
      const endUserIp = process.env.TBO_EndUserIp || "1.1.1.1";
      let obDetails: any = null;
      let ibDetails: any = null;
      const obTraceId = obResult?.Response?.TraceId || req.body.TraceId;
      try {
        const start = Date.now();
        obDetails = await getBookingDetails({ bookingId: String(obBookingId) });
        logTBOCall({
          method: "GetBookingDetails",
          traceId: obTraceId,
          request: { EndUserIp: endUserIp, TokenId: "***", BookingId: obBookingId },
          response: obDetails,
          durationMs: Date.now() - start,
        });
      } catch (err: any) {
        sbtLogger.warn("GetBookingDetails after OB LCC Ticket failed", { obBookingId, error: err?.message });
      }
      if (ibBookingId) {
        try {
          const start = Date.now();
          ibDetails = await getBookingDetails({ bookingId: String(ibBookingId) });
          logTBOCall({
            method: "GetBookingDetails",
            traceId: ibTraceId,
            request: { EndUserIp: endUserIp, TokenId: "***", BookingId: ibBookingId },
            response: ibDetails,
            durationMs: Date.now() - start,
          });
        } catch (err: any) {
          sbtLogger.warn("GetBookingDetails after IB LCC Ticket failed", { ibBookingId, error: err?.message });
        }
      }

      // 4. Consolidate certification logs for both OB + IB legs
      consolidateCertificationLogs(
        obTraceId, obBookingId, obPNR, lccCaseLabel,
        { traceId: ibTraceId, bookingId: ibBookingId, pnr: ibPNR },
      ).catch(() => {});

      // Return combined response (kept under the OB BookingId; IB is inside)
      return sendBookingResponse(req, res, {
        ...obResult,
        isReturn: true,
        returnPnr: ibPNR,
        returnBookingId: ibBookingId,
        returnTraceId: ibTraceId,
        returnTicketResult: ibResult,
        BookingDetails: obDetails,
        ReturnBookingDetails: ibDetails,
        ssrStripped: obSsrStripped,
        returnSsrStripped: ibSsrStripped,
        ...(ibFareChanged ? { returnFareChanged: true, returnError: FARE_CHANGED_BODY.error } : {}),
      });
    }

    // ── One-way LCC (existing logic) ──
    let onewaySsrStripped = "";
    let result = await ticketLCC({
      ...req.body,
      acceptPriceChange: false,
      isInternational: lccIsInternational,
      airlineCode: lccAirlineCode,
      destinationCode: lccDestCode,
      Segments: lccSegments,
      FreeBaggage: lccFreeBaggage,
      ...corpParams,
    }) as any;

    // Retry 1: strip seat only, keep meal — TBO may accept meal without seat
    const onewayErr = result?.Response?.Error?.ErrorMessage
      ?? result?.Response?.Response?.Error?.ErrorMessage ?? "";
    if (
      result?.Response?.ResponseStatus !== 1 &&
      (/invalid meal/i.test(onewayErr) || /meal.*mandatory/i.test(onewayErr) || /mandatory.*meal/i.test(onewayErr) || /seat/i.test(onewayErr))
    ) {
      sbtLogger.info('[TICKET-LCC] One-way SSR error — retry 1: strip seat, keep meal', { module: 'sbt', error: onewayErr });
      onewaySsrStripped = "seat";
      const passengersNoSeat = obPassengers.map((p: any) => ({ ...p, SeatDynamic: [] }));
      result = await ticketLCC({
        ...req.body,
        acceptPriceChange: false,
        Passengers: passengersNoSeat,
        isInternational: lccIsInternational,
        airlineCode: lccAirlineCode,
        destinationCode: lccDestCode,
        Segments: lccSegments,
        FreeBaggage: lccFreeBaggage,
        ...corpParams,
      }) as any;

      // Retry 2: strip both seat and meal if still failing
      const onewayErr2 = result?.Response?.Error?.ErrorMessage
        ?? result?.Response?.Response?.Error?.ErrorMessage ?? "";
      if (
        result?.Response?.ResponseStatus !== 1 &&
        (/invalid meal/i.test(onewayErr2) || /meal.*mandatory/i.test(onewayErr2) || /mandatory.*meal/i.test(onewayErr2) || /seat/i.test(onewayErr2))
      ) {
        sbtLogger.info('[TICKET-LCC] One-way SSR error — retry 2: strip seat and meal', { module: 'sbt', error: onewayErr2 });
        onewaySsrStripped = "all";
        const passengersNoSSR = obPassengers.map((p: any) => ({
          ...p, SeatDynamic: [], MealDynamic: [], Baggage: [],
        }));
        result = await ticketLCC({
          ...req.body,
          acceptPriceChange: false,
          Passengers: passengersNoSSR,
          isInternational: lccIsInternational,
          airlineCode: lccAirlineCode,
          destinationCode: lccDestCode,
          Segments: lccSegments,
          FreeBaggage: [],
          ...corpParams,
        }) as any;
      }
    }

    if (result?._priceChanged) return res.status(409).json({ ...FARE_CHANGED_BODY, tboResponse: stripFlightBookingFares(result?.Response ?? null) });

    // TBO certification: call GetBookingDetails after successful LCC Ticket
    const ticketStatus = result?.Response?.ResponseStatus;
    const traceId = result?.Response?.TraceId || req.body?.TraceId;
    const bookingId = result?.Response?.Response?.BookingId
      ?? result?.Response?.Response?.FlightItinerary?.BookingId;
    if (ticketStatus === 1 && bookingId) {
      const pnr = result?.Response?.Response?.PNR
        ?? result?.Response?.Response?.FlightItinerary?.PNR ?? "";
      let bookingDetails = null;
      try {
        const start = Date.now();
        bookingDetails = await getBookingDetails({ bookingId: String(bookingId) });
        logTBOCall({
          method: "GetBookingDetails",
          traceId,
          request: { EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1", TokenId: "***", BookingId: bookingId },
          response: bookingDetails,
          durationMs: Date.now() - start,
        });
      } catch (detailsErr: any) {
        sbtLogger.warn("GetBookingDetails after LCC Ticket failed", { bookingId, error: detailsErr?.message });
      } finally {
        consolidateCertificationLogs(traceId, bookingId, pnr, lccCaseLabel).catch(() => {});
      }
      return sendBookingResponse(req, res, { ...result, BookingDetails: bookingDetails, ssrStripped: onewaySsrStripped });
    }

    // After a seat / meal retry the first TBO error is the real reason (the
    // retry mostly gets only "TraceId expired"): services/sbtFulfil.ts reasonOf.
    res.json({ ...stripFlightBookingFares(result), ...(onewaySsrStripped && onewayErr ? { firstTboError: onewayErr } : {}) });
  } catch (err: any) {
    if (isTBOTimeoutError(err)) {
      sbtLogger.warn("TBO TicketLCC timeout — starting polling recovery", { traceId: req.body?.TraceId });
      const pollResult = await pollBookingOnTimeout(req.body?.lastKnownBookingId, req.body?.TraceId);
      if (pollResult.found) {
        return sendBookingResponse(req, res, { ...pollResult.data, recoveredFromTimeout: true });
      }
      return res.status(504).json({
        status: "timeout_unconfirmed",
        message: "Booking may be pending — check My Bookings",
        traceId: req.body?.TraceId,
      });
    }
    sbtLogger.error("[TICKET-LCC ERROR]", { error: err?.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/release
// Supports both JSON and text/plain (sendBeacon from browser tab close)
router.post("/release", requireAuth, requireSBT, requireTbo, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "flight-release")) return;
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    // A Bonton booking is never released at TBO.
    if (body?.BookingId != null && String(body.BookingId) !== ""
      && await SBTBooking.exists({ bookingId: String(body.BookingId), provider: "BONTON" })) {
      return res.status(409).json({ error: "This booking can't be released here. Please contact the travel desk.", code: "TRAVEL_DESK" });
    }
    const result = await releasePNR(body);
    res.json(stripFlightBookingFares(result));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/booking/pnr/:pnr?firstName=X&lastName=Y
router.get("/booking/pnr/:pnr", requireAuth, requireTbo, async (req: any, res: any) => {
  try {
    const firstName = String(req.query.firstName || "").trim().slice(0, 50);
    const lastName = String(req.query.lastName || "").trim().slice(0, 50);
    if (!firstName || !lastName) {
      return res.status(400).json({ error: "firstName and lastName are required" });
    }
    const result = await getBookingDetailsByPNR({
      PNR: req.params.pnr,
      FirstName: firstName,
      LastName: lastName,
    });
    res.json(stripFlightBookingFares(result));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Booking persistence routes ──────────────────────────────────────────────

// POST /api/sbt/flights/bookings/save — persist a confirmed booking
router.post("/bookings/save", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, async (req: any, res: any) => {
  try {
    const rawId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (!rawId) return res.status(401).json({ error: "Not authenticated" });
    const bookerId = mongoose.Types.ObjectId.isValid(rawId)
      ? new mongoose.Types.ObjectId(String(rawId)) : rawId;

    const b = req.body;

    // Booking an L1's request: only its assigned booker / a Workspace Leader may,
    // only while PENDING (services/sbtRequestBooking.ts). Then the requester owns
    // the booking. Any other sbtRequestId is not linked — the ticket already
    // exists, so the booking is still saved, under the booker.
    let bookingUserId: any = bookerId;
    const linkedRequest = b.sbtRequestId ? await bookableRequest(req, b.sbtRequestId, "flight") : null;
    if (b.sbtRequestId && !linkedRequest) {
      sbtLogger.warn("[booking-save] sbtRequestId not bookable by this user — not linked", { sbtRequestId: String(b.sbtRequestId) });
    }
    if (linkedRequest?.requesterId) bookingUserId = linkedRequest.requesterId;

    // Demo Platform — the simulator already persisted the SBTBooking under the
    // synthetic PNR (see utils/demoSimulator.ts handleFlightBook / handleFlightTicketLCC).
    // The frontend follows /book → /bookings/save with richer metadata; mirror the
    // webhook-recovery pattern below to update the simulator-created doc in place
    // rather than creating a duplicate.
    if (req.user?.isDemoUser && b.pnr) {
      const existingDemo = await SBTBooking.findOne({ pnr: b.pnr, isDemo: true, userId: bookingUserId });
      if (existingDemo) {
        existingDemo.bookingId = b.bookingId || existingDemo.bookingId;
        existingDemo.ticketId = b.ticketId || existingDemo.ticketId;
        if (b.ticketId) {
          const tid = Number(b.ticketId);
          if (tid > 0) (existingDemo as any).ticketIds = [tid];
        }
        existingDemo.passengers = b.passengers?.length ? b.passengers : existingDemo.passengers;
        existingDemo.contactEmail = b.contactEmail || existingDemo.contactEmail;
        existingDemo.contactPhone = b.contactPhone || existingDemo.contactPhone;
        existingDemo.raw = b.raw ?? existingDemo.raw;
        existingDemo.fareBreakdown = b.fareBreakdown || existingDemo.fareBreakdown;
        await existingDemo.save();
        return res.json({ ok: true, booking: customerFlightBooking(existingDemo), demoRecovered: true });
      }
    }

    // Task 7: Check if webhook already created/confirmed this booking. Never
    // inside server fulfilment (services/sbtFulfil.ts): it saves exactly once
    // per ticketed leg, and every leg of a multi-leg checkout shares one
    // Razorpay order — this lookup would overwrite the first leg's booking.
    if (b.razorpayOrderId && !(req as any).sbtFulfil) {
      const existing = await SBTBooking.findOne({ razorpayOrderId: b.razorpayOrderId, userId: bookingUserId, workspaceId: req.workspaceObjectId });
      if (existing && existing.status === "CONFIRMED") {
        // Webhook beat the frontend — update with any missing details
        existing.pnr = b.pnr || existing.pnr;
        existing.bookingId = b.bookingId || existing.bookingId;
        existing.ticketId = b.ticketId || existing.ticketId;
        if (b.ticketId) {
          const tid = Number(b.ticketId);
          if (tid > 0) (existing as any).ticketIds = [tid];
        }
        (existing as any).traceId = b.traceId || (existing as any).traceId;
        existing.passengers = b.passengers?.length ? b.passengers : existing.passengers;
        existing.contactEmail = b.contactEmail || existing.contactEmail;
        existing.contactPhone = b.contactPhone || existing.contactPhone;
        existing.raw = existing.raw ?? b.raw;
        await existing.save();
        return res.json({ ok: true, booking: customerFlightBooking(existing), webhookRecovered: true });
      }
    }

    if (!b.pnr || !b.bookingId) {
      return res.status(400).json({ error: "Missing PNR or BookingId — booking not saved" });
    }

    // Price-recon step 2: SHADOW the customer-charged total against the server's
    // stored FareQuote. The save body now carries resultIndex alongside traceId, so
    // we match the exact quote sourceRef `${traceId}:${resultIndex}` — the same key
    // the /book net check uses — instead of a traceId-only prefix that could grab a
    // sibling ResultIndex's quote. A positive displayDelta is EXPECTED — totalFare
    // includes SSR/seat/meal ancillaries that the base-only serverDisplayFare
    // excludes. Log-only; never blocks the save.
    const reconResultIndex = b.resultIndex ?? b.ResultIndex ?? "";
    await reconcileQuoteShadow({
      product: "FLIGHT",
      sourceRef: `${b.traceId ?? ""}:${reconResultIndex}`,
      chargedTotal: typeof b.totalFare === "number" ? b.totalFare : undefined,
    });

    // The fare's cancellation / reissue bands from the caller's FareQuote of it
    // (TBO's Ticket reply carries none). Read-only; a miss saves without them.
    let quoteMiniFareRules: unknown[] = [];
    if (b.traceId && reconResultIndex) {
      try {
        const mq = await SBTQuote.findOne({
          product: "FLIGHT", sourceRef: `${b.traceId}:${reconResultIndex}`, ...callerScope(req),
        }).sort({ createdAt: -1 }).select("miniFareRules").lean();
        if (Array.isArray((mq as any)?.miniFareRules)) quoteMiniFareRules = (mq as any).miniFareRules;
      } catch (mqErr: any) {
        sbtLogger.warn("[booking-save] MiniFareRules lookup failed", { traceId: b.traceId, err: mqErr?.message });
      }
    }
    // The same fare's FareRule rules (per passenger type; read first by the
    // Cancel preview). Read-only; a miss saves without them.
    let fareRuleRules: unknown[] = [];
    if (b.traceId && reconResultIndex) {
      try {
        const fr = await SBTFareRuleQuote.findOne({
          sourceRef: `${b.traceId}:${reconResultIndex}`, ...callerScope(req),
        }).sort({ createdAt: -1 }).select("fareRules").lean();
        if (Array.isArray((fr as any)?.fareRules)) fareRuleRules = (fr as any).fareRules;
      } catch (frErr: any) {
        sbtLogger.warn("[booking-save] FareRule lookup failed", { traceId: b.traceId, err: frErr?.message });
      }
    }

    // Keystone: normalize the supplier net + margin onto the booking at save so the
    // flight Margin / NET-cost report columns have a DURABLE source. Today raw is a
    // Mixed blob (needs parsing) and the SBTQuote snapshot self-expires at 60 min —
    // neither is queryable at report time. Additive and fail-soft: a parse miss must
    // never block or fail the save (the TBO booking is already confirmed).
    //
    // ANCILLARY CAVEAT: the raw FlightItinerary.Fare net is air-fare-only (base+taxes),
    // while totalFare includes SSR seat/meal/baggage extras. When ancillaries are
    // present, marginAmount below absorbs them and OVERSTATES true margin — this is
    // flagged for review, NOT silently adjusted here.
    // Payment facts come from the server's payment row (services/sbtPaymentGate.ts),
    // never the body: the charged amount, mode and Razorpay ids.
    const payFacts = await paymentFactsForSave(req, "FLIGHT", {
      razorpayOrderId: b.razorpayOrderId,
      tboBookingId: b.bookingId,
    });
    // No server payment row (Razorpay claim or wallet reservation) → no booking:
    // the amount and "official" flag would otherwise come from the browser, and
    // a cancellation would credit them back to the monthly limit.
    if (!payFacts && req.user?.isDemoUser !== true) {
      return res.status(402).json({ error: "Payment is required before this booking can be saved", code: "PAYMENT_REQUIRED" });
    }
    // The supplier's own Book / Ticket response, kept server-side when it was
    // made (services/sbtQuote.ts keepSupplierResponse). The browser's copy has no
    // fares, so it is only a fallback for the demo simulator.
    const serverRaw = supplierResponseFor(payFacts?.supplierResponses, b.bookingId);
    const saveRaw: any = serverRaw ?? b.raw;
    // The company GST the supplier was sent: kept by /book or /ticket-lcc on the
    // payment row, or handed over in-process for a Bonton leg — never the body.
    const supplierGst = (req as any).sbtFulfil?.supplierGst ?? supplierGstFor(payFacts?.supplierResponses, b.bookingId);

    let normNetAmount = 0;
    let tboBaseFare: number | null = null;
    let tboTax: number | null = null;
    try {
      // GDS Ticket double-nests (Response.Response.FlightItinerary); LCC TicketLCC
      // single-nests (Response.FlightItinerary). Mirror the fix-zero-fares reader below.
      const fareOf = (r: any) =>
        r?.Response?.Response?.FlightItinerary?.Fare ??
        r?.Response?.FlightItinerary?.Fare ??
        r?.FlightItinerary?.Fare ??
        r?.Fare ??
        null;
      // Split return: the inbound ticket is inside the outbound's response.
      const fares = [fareOf(saveRaw), saveRaw?.returnTicketResult ? fareOf(saveRaw.returnTicketResult) : null].filter(Boolean);
      // OfferedFare is the net we actually pay TBO (Published − commission); prefer it.
      const rawNet = fares.reduce((sum: number, f: any) => sum + Number(f?.OfferedFare || f?.PublishedFare || f?.TotalFare || 0), 0);
      if (fares.length) {
        tboBaseFare = fares.reduce((sum: number, f: any) => sum + (Number(f?.BaseFare) || 0), 0);
        tboTax = fares.reduce((sum: number, f: any) => sum + (Number(f?.Tax) || 0), 0);
      }
      if (Number.isFinite(rawNet) && rawNet > 0) {
        normNetAmount = rawNet;
      } else if (b.traceId && reconResultIndex) {
        // Fallback: the SBTQuote snapshot persisted at FareQuote, by the exact key the
        // price-recon checks use. Still fresh at save time (TTL 60 min).
        const snap = await SBTQuote.findOne({
          product: "FLIGHT",
          sourceRef: `${b.traceId}:${reconResultIndex}`,
        })
          .sort({ createdAt: -1 })
          .lean();
        const snapNet = Number((snap as any)?.serverNetFare);
        if (Number.isFinite(snapNet) && snapNet > 0) normNetAmount = snapNet;
      }
    } catch (normErr: any) {
      // Fail-soft: never block the save on a normalization miss.
      sbtLogger.warn("[booking-save] supplier-net normalize failed", {
        traceId: b.traceId,
        err: normErr?.message,
      });
    }
    // Server-side fulfilment (services/sbtFulfil.ts) saves one booking per
    // multi-city leg, each with its share of the charge. Set only in-process.
    // One-way / return: legAmount is the fares it ticketed + add-ons kept, and
    // coveredResultIndexes names those fares (never the whole checkout).
    const fulfilCtx = (req as any).sbtFulfil as
      | { legAmount?: number; multiCityGroupId?: string; legIndex?: number; legCount?: number; coveredResultIndexes?: string[]; tripType?: string;
          provider?: "BONTON"; bonton?: Record<string, any> }
      | undefined;
    const chargedAmount = payFacts
      ? (typeof fulfilCtx?.legAmount === "number" ? fulfilCtx.legAmount : payFacts.amount)
      : Number(b.totalFare) || 0;
    const normTotalFare = chargedAmount;
    // The margin is the one the quote recorded (services/sbtMargin.ts), carried on
    // the payment row — never charged − net (that counted add-ons as margin). A
    // multi-city leg takes its own quote's record; one booking covering a return
    // takes the sum of its quotes.
    const recorded = payFacts?.margin ?? null;
    const covered = fulfilCtx?.coveredResultIndexes;
    const coveredLegs = recorded && covered?.length
      ? (recorded.legs || []).filter((l: any) => (l.resultIndexes || []).some((ri: string) => covered.includes(ri)))
      : [];
    const legMargin = coveredLegs.length
      ? { ...coveredLegs[0], marginAmount: Math.round(coveredLegs.reduce((s: number, l: any) => s + (Number(l.marginAmount) || 0), 0) * 100) / 100 }
      : recorded && typeof fulfilCtx?.legIndex === "number"
      ? (recorded.legs || []).find((l: any) => (l.resultIndexes || []).includes(String(reconResultIndex)))
        ?? recorded.legs?.[fulfilCtx.legIndex] ?? null
      : null;
    const marginRec = legMargin ?? recorded;
    // No record (a quote from before margins were recorded, or the demo
    // simulator): charged − net, as before, only when the net resolved.
    const normMarginAmount = marginRec
      ? marginRec.marginAmount
      : normNetAmount > 0 ? normTotalFare - normNetAmount : 0;
    const normMarginPercent = marginRec
      ? marginRec.marginPct
      : normNetAmount > 0 ? Math.round((normMarginAmount / normNetAmount) * 100 * 100) / 100 : 0;

    const doc = await SBTBooking.create({
      userId: bookingUserId,
      customerId: (req.user as any)?.customerId ?? undefined,
      sbtRequestId: linkedRequest ? linkedRequest._id : undefined,
      workspaceId: req.workspaceObjectId,
      traceId: b.traceId || "",
      pnr: b.pnr,
      bookingId: b.bookingId,
      ticketId: b.ticketId ?? "",
      ticketIds: b.ticketId ? [Number(b.ticketId)].filter((n: number) => n > 0) : [],
      status: b.status ?? "CONFIRMED",
      origin: b.origin,
      destination: b.destination,
      departureTime: b.departureTime,
      arrivalTime: b.arrivalTime,
      airlineCode: b.airlineCode,
      airlineName: b.airlineName,
      flightNumber: b.flightNumber,
      cabin: b.cabin ?? 2,
      passengers: b.passengers ?? [],
      contactEmail: b.contactEmail ?? "",
      contactPhone: b.contactPhone ?? "",
      // TBO's real BaseFare / Tax from the supplier response (the browser only
      // ever sees the selling base); the body is a fallback when none was kept.
      baseFare: tboBaseFare ?? b.baseFare,
      taxes: tboTax ?? b.taxes ?? 0,
      extras: b.extras ?? 0,
      totalFare: payFacts ? chargedAmount : b.totalFare,
      // Keystone normalize (see block above): durable supplier net + margin.
      netAmount: normNetAmount,
      displayAmount: normTotalFare,
      marginAmount: normMarginAmount,
      marginPercent: normMarginPercent,
      ...(marginRec ? {
        marginSource: marginRec.marginSource,
        marginOverrideId: marginRec.marginOverrideId ?? undefined,
        marginVersion: marginRec.marginVersion,
      } : {}),
      currency: b.currency ?? "INR",
      isLCC: b.isLCC ?? false,
      razorpayPaymentId: payFacts?.razorpayPaymentId ?? "",
      razorpayOrderId: payFacts?.razorpayOrderId ?? "",
      razorpayAmount: payFacts?.razorpayAmount ?? 0,
      paymentStatus: payFacts ? "paid" : "pending",
      paymentTimestamp: payFacts?.paidAt ? new Date(payFacts.paidAt) : undefined,
      paymentMode: payFacts?.paymentMode ?? (b.paymentMode === "official" ? "official" : "personal"),
      // Snapshots from the payment row (spec §3.6 / §3.7) — never from the body.
      ...(payFacts?.walletMode ? { walletMode: payFacts.walletMode } : {}),
      ...(payFacts?.billTo ? { billTo: payFacts.billTo } : {}),
      ...(payFacts?.bookedForCustomerId ? { bookedForCustomerId: payFacts.bookedForCustomerId } : {}),
      ...(supplierGst ? { supplierGst } : {}),
      fareBreakdown: b.fareBreakdown || undefined,
      ticketingStatus: b.ticketingStatus || "NOT_ATTEMPTED",
      bookedAt: new Date(),
      returnPnr: b.returnPnr || "",
      ...(Number(b.returnBookingId) > 0 ? { returnBookingId: Number(b.returnBookingId) } : {}),
      ...(fulfilCtx?.multiCityGroupId ? {
        multiCityGroupId: fulfilCtx.multiCityGroupId, legIndex: fulfilCtx.legIndex, legCount: fulfilCtx.legCount,
        ...(fulfilCtx.tripType === "RETURN" ? { tripType: "RETURN" } : {}),
      } : {}),
      // Demo Platform — defensive tagging if the simulator-created doc was lost.
      isDemo: req.user?.isDemoUser === true,
      createdByDemoUser: req.user?.isDemoUser === true,
      // TEST booking: from the server's payment row only (services/houseSbt.ts).
      ...(payFacts?.isTest === true ? { isTest: true, testSimulated: true } : {}),
      // Booked with Bonton (second supplier): set by server fulfilment only, never
      // from a request body. Keeps it out of TBO cancel / sync / reissue.
      ...(fulfilCtx?.provider === "BONTON" ? {
        provider: "BONTON",
        bonton: { ...(fulfilCtx.bonton || {}), sync: { nextCheckAt: new Date(Date.now() + 5 * 60 * 1000), errorCount: 0 } },
      } : { provider: "TBO" }),
      raw: (() => {
        const r = saveRaw as any;
        if (!r || typeof r !== 'object') return r;
        const fi = r?.Response?.Response?.FlightItinerary
          ?? r?.Response?.FlightItinerary
          ?? {};
        const own = fi.MiniFareRules ?? r?.MiniFareRules;
        return {
          ...r,
          // TBO sometimes sends one all-blank placeholder rule: use the quote's then.
          MiniFareRules: bookingMiniFareRules({ raw: { MiniFareRules: own } }).length ? own : quoteMiniFareRules,
          OnlineReissueAllowed: fi.OnlineReissueAllowed ?? r?.OnlineReissueAllowed,
        };
      })(),
      cancelPolicies: (() => {
        const raw = saveRaw as any;
        return raw?.Response?.Response?.FlightItinerary?.FareRules
          ?? raw?.Response?.FlightItinerary?.FareRules
          ?? [];
      })(),
      // The booked fare's refund status as TBO stated it: IsRefundable, else
      // the itinerary's NonRefundable (the Ticket reply carries only that one);
      // neither → unset (unknown). services/sbtTicket.ts.
      isRefundable: bookedFareRefundable(saveRaw),
      // The FareRule reply's structured rules (services/sbtFlightCancel.ts bookingBands).
      ...(fareRuleRules.length ? { cancelRules: { source: "FARE_RULE", fetchedAt: new Date(), fareRules: fareRuleRules, miniFareRules: [] } } : {}),
    });

    // Official (business wallet) spend is reserved by the payment gate before TBO
    // is called (services/sbtPaymentGate.ts reserveOfficial) — never counted here.

    // A paid booking for an L1's request: notify the requester (once per
    // checkout — multi-city saves one booking per leg). The request moves to
    // BOOKED when the whole checkout is ticketed (services/sbtFulfil.ts); a
    // booking saved outside a checkout (staff direct route, demo) moves it here.
    if (linkedRequest && (payFacts || req.user?.isDemoUser === true)) {
      if (!fulfilCtx) await markRequestBooked(linkedRequest._id, req.workspaceObjectId, { bookingId: doc._id }, doc.toObject());
      // Retired when the automatic ticket email covers this booking (global switch
      // on, company on for flights, not TEST / demo — services/bookingEmails/autoSwitch.ts):
      // nobody gets two. Otherwise this email goes exactly as before.
      if (!fulfilCtx?.legIndex && !(await oldEmailRetired("flight", doc.toObject()))) {
        try {
          const requester = await User.findById(linkedRequest.requesterId)
            .select("name email customerId").lean() as any;
          if (requester?.email) {
            const frontendUrl = process.env.FRONTEND_ORIGIN || "http://localhost:5173";
            const confirmedBody = `
              ${eLabel('Booking Confirmed')}
              ${eCard(`
                <table cellpadding="0" cellspacing="0" width="100%">
                  ${eRow('PNR', escapeHtml(doc.pnr || b.pnr || '—'))}
                  ${eRow('Route', escapeHtml(`${b.origin?.city || b.searchParams?.origin || '?'} → ${b.destination?.city || b.searchParams?.destination || '?'}`))}
                  ${eRow('Departure', escapeHtml(b.departureTime || b.searchParams?.departDate || '—'))}
                  ${eRow('Passenger', escapeHtml(personName(requester) || requester?.email || '—'))}
                  ${eRow('Booked by', escapeHtml(req.user?.email || '—'))}
                </table>
              `)}
              ${eBtn(
                'View My Requests',
                frontendUrl + '/sbt/my-requests',
                '#4f46e5', '#ffffff'
              )}
            `;
            const html = buildEmailShell(confirmedBody, {
              title: 'Your Trip is Confirmed',
              subtitle: 'Your flight has been booked successfully',
              badgeText: 'CONFIRMED',
              badgeColor: '#10b981',
            });
            await sendMail({
              template: "sbt.flight.booked",
              to: requester.email,
              subject: `Your flight has been booked — PNR ${doc.pnr}`,
              kind: "CONFIRMATIONS",
              html,
            }).catch((e: any) => sbtLogger.error("[SBT EMAIL FAILED]", { event: "booking_saved", recipient: requester.email, error: e?.message || e }));
          }
        } catch (reqErr: any) {
          sbtLogger.warn("Failed to notify the SBT requester after booking", { error: reqErr?.message });
        }
      }
    }

    res.json({ ok: true, booking: customerFlightBooking(doc) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Failed to save booking";
    res.status(500).json({ error: msg });
  }
});

// GET /api/sbt/flights/bookings — list current user's bookings
// GET /api/sbt/flights/my-bookings — lightweight endpoint for any authenticated
// user to fetch their own bookings (used by MyProfile dashboard widget).
// Does NOT require SBT access so non-SBT users get an empty list instead of 403.
router.get("/my-bookings", requireAuth, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const { limit, status } = req.query;
    const filter: any = { userId };
    if (status) filter.status = String(status).toUpperCase();

    // Demo Platform — demo users see only their demo bookings; real users see real bookings.
    // Internal test data never appears in history — except the caller's own
    // TEST-mode bookings (services/houseSbt.ts), shown with a TEST badge.
    Object.assign(filter, ownTestBookingsClause(userId));
    if (req.user?.isDemoUser) {
      filter.isDemo = true;
    } else {
      filter.isDemo = { $ne: true };
    }

    const lim = Math.min(50, Math.max(1, parseInt(limit as string, 10) || 10));
    const bookings = await SBTBooking.find(filter).sort({ createdAt: -1 }).limit(lim).lean();
    // Customer-facing path: strip supplier cost/margin before responding.
    res.json({ ok: true, bookings: bookings.map(toCustomerSafeFlight) });
  } catch (err: any) {
    sbtLogger.error("my-bookings failed", { userId: req.user?.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

router.get("/bookings", requireSBT, async (req: any, res: any) => {
  try {
    const rawId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (!rawId) return res.status(401).json({ error: "Not authenticated" });

    const isWL = (req.user?.roles || [])
      .map((r: string) => String(r).toUpperCase().replace(/[\s_-]/g, ''))
      .includes('WORKSPACELEADER') ||
      req.user?.customerMemberRole === 'WORKSPACE_LEADER';

    // Demo Platform — demo users see only their demo bookings; real users see real bookings.
    // Internal test bookings (scripts/mark-sbt-test-data.ts) never appear in booking history.
    // …except the caller's own TEST-mode bookings (services/houseSbt.ts), shown with a TEST badge.
    const demoClause = { ...(req.user?.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } }), ...ownTestBookingsClause(rawId) };

    let bookings;
    if (isWL) {
      const customerId = (req as any).workspace?.customerId || req.user?.customerId;
      bookings = await SBTBooking.find({ customerId, ...demoClause }).sort({ createdAt: -1 }).lean();
    } else {
      const userId = mongoose.Types.ObjectId.isValid(rawId)
        ? new mongoose.Types.ObjectId(rawId)
        : rawId;
      bookings = await SBTBooking.find({ userId, ...demoClause }).sort({ createdAt: -1 }).lean();
    }

    const bookingsWithReissue = bookings.map((booking: any) => {
      const miniFareRules = (booking.raw as any)?.MiniFareRules || [];
      const onlineReissueAllowed = miniFareRules.some(
        (ruleSet: any) => Array.isArray(ruleSet) &&
          ruleSet.some((r: any) => r.OnlineReissueAllowed === true)
      );
      const hasOpenRescheduleRequest = booking.changeRequests?.some(
        (cr: any) => cr.requestType === "reissue" && cr.status === "submitted"
      ) ?? false;
      return { ...booking, onlineReissueAllowed, hasOpenRescheduleRequest };
    });

    res.json({ ok: true, bookings: bookingsWithReissue.map(customerFlightBooking) });
  } catch (err: any) {
    sbtLogger.error("Bookings list failed", { userId: req.user?.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/bookings/fix-zero-fares — one-time admin backfill for ₹0 bookings
// Must be registered BEFORE /bookings/:id to avoid ":id" catching "fix-zero-fares"
router.get("/bookings/fix-zero-fares", requireAuth, requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const docs = await SBTBooking.find({ totalFare: 0 }).lean();
    let fixed = 0;
    let skipped = 0;

    for (const doc of docs) {
      const raw = doc.raw as any;
      const tboFare =
        raw?.Response?.Response?.FlightItinerary?.Fare ??
        raw?.Response?.FlightItinerary?.Fare ??
        raw?.FlightItinerary?.Fare ??
        raw?.Fare ??
        null;

      const pubFare =
        tboFare?.PublishedFare ||
        tboFare?.OfferedFare ||
        tboFare?.TotalFare ||
        0;

      if (pubFare > 0) {
        await SBTBooking.updateOne(
          { _id: doc._id },
          {
            $set: {
              totalFare: pubFare,
              baseFare: tboFare?.BaseFare || 0,
              taxes: tboFare?.Tax || 0,
            },
          },
        );
        fixed++;
      } else {
        skipped++;
      }
    }

    res.json({ ok: true, fixed, skipped, total: fixed + skipped });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/bookings/orphaned — list orphaned flight bookings (ADMIN)
router.get("/bookings/orphaned", requireAuth, requirePlatformAdmin, async (_req: any, res: any) => {
  try {
    const docs = await SBTBooking.find({
      status: { $in: ["FAILED", "PENDING"] },
      razorpayPaymentId: { $ne: "" },
      razorpayAmount: { $gt: 0 },
      isDemo: { $ne: true },
      isTest: { $ne: true },
    }).sort({ createdAt: -1 }).lean();
    res.json({ ok: true, count: docs.length, bookings: docs });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/bookings/refund-orphaned — refund orphaned flight payments (ADMIN)
router.post("/bookings/refund-orphaned", requireAuth, requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      return res.status(503).json({ error: "Razorpay not configured" });
    }

    // Optionally target a single booking
    const { bookingId, razorpayPaymentId } = req.body || {};
    const filter: Record<string, any> = {
      status: { $in: ["FAILED", "PENDING"] },
      razorpayPaymentId: { $ne: "" },
      razorpayAmount: { $gt: 0 },
      isDemo: { $ne: true },
      isTest: { $ne: true },
    };
    if (bookingId) filter._id = bookingId;
    if (razorpayPaymentId) filter.razorpayPaymentId = razorpayPaymentId;

    const orphaned = await SBTBooking.find(filter);
    if (orphaned.length === 0) {
      return res.json({ ok: true, refunded: 0, failed: 0, details: [], message: "No orphaned bookings found" });
    }

    const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const details: { pnr: string; amount: number; refundId?: string; error?: string }[] = [];
    let refunded = 0;
    let failed = 0;

    for (const doc of orphaned) {
      try {
        const refundRes = await fetch(
          `https://api.razorpay.com/v1/payments/${doc.razorpayPaymentId}/refund`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Basic ${auth}`,
            },
            body: JSON.stringify({
              // razorpayAmount is already PAISE (the Razorpay order amount); only the
              // totalFare fallback is rupees. Multiplying both by 100 asked Razorpay
              // for 100× the payment, which it always refused.
              amount: Number(doc.razorpayAmount) > 0
                ? Math.round(Number(doc.razorpayAmount))
                : Math.round(Number(doc.totalFare) * 100),
            }),
          },
        );
        const refundData = (await refundRes.json()) as any;

        if (refundData?.id) {
          await SBTBooking.findByIdAndUpdate(doc._id, {
            status: "CANCELLED",
            refundId: refundData.id,
            refundStatus: "initiated",
            refundProcessedAt: new Date(),
            failureReason: `Payment refunded: ${refundData.id}`,
          });
          details.push({ pnr: doc.pnr, amount: Number(doc.razorpayAmount) > 0 ? Number(doc.razorpayAmount) / 100 : doc.totalFare, refundId: refundData.id });
          refunded++;
          sbtLogger.info("Flight orphan refund OK", { pnr: doc.pnr, refundId: refundData.id });
        } else {
          const errMsg = refundData?.error?.description || JSON.stringify(refundData);
          await SBTBooking.findByIdAndUpdate(doc._id, {
            failureReason: `Refund attempt failed: ${errMsg}`,
          });
          details.push({ pnr: doc.pnr, amount: Number(doc.razorpayAmount) > 0 ? Number(doc.razorpayAmount) / 100 : doc.totalFare, error: errMsg });
          failed++;
          sbtLogger.warn("Flight orphan refund failed", { pnr: doc.pnr, error: errMsg });
        }
      } catch (e: any) {
        details.push({ pnr: doc.pnr, amount: Number(doc.razorpayAmount) > 0 ? Number(doc.razorpayAmount) / 100 : doc.totalFare, error: e.message });
        failed++;
        sbtLogger.error("Flight orphan refund error", { pnr: doc.pnr, error: e.message });
      }
    }

    res.json({ ok: true, refunded, failed, details });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/bookings/:id — single booking detail
router.get("/bookings/:id", requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const doc = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    // Passengers' full passport numbers and DOBs — on the passenger rows AND
    // inside the stored supplier replies (raw / rawResponse / bookingDetails
    // carry TBO's FlightItinerary.Passenger[]) — only under the identity rule
    // (services/identityPiiAccess.ts): a Workspace Leader or staff with the
    // identity grant, logged first. A passenger row is not a claimed profile,
    // so the booker reading it back gets the masks like anyone else.
    const booking = customerFlightBookingUnmasked(doc);
    const viewer = await resolveIdentityViewer(req);
    const basis = identityBasisFor(viewer, null, "view");
    const released =
      !!basis &&
      basis !== "SELF" &&
      (await recordIdentityAccess(viewer, [
        {
          basis,
          subjectType: "SBT_FLIGHT_BOOKING",
          subjectId: String(doc._id),
          workspaceId: (doc as any).workspaceId,
          surface: "GET /api/sbt/flights/bookings/:id",
          fields: ["passportNo", "dob", "pan"],
        },
      ]));
    res.json({ ok: true, booking: released ? booking : withholdIdentityDeep(booking) });
  } catch (err: any) {
    sbtLogger.error("Booking detail failed", { userId: req.user?.id, bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/bookings/:id/ticket — the e-ticket (shared v3 design)
// for the booking's whole trip: a round trip / multi-city leg brings every leg
// of its trip, one document. Same visibility as GET /bookings (a workspace
// leader sees the company's bookings, anyone else their own; demo / test rules
// as the list). Selling prices only. Returns { html }.
router.get("/bookings/:id/ticket", requireSBT, async (req: any, res: any) => {
  try {
    const rawId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (!rawId) return res.status(401).json({ error: "Not authenticated" });
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) return res.status(404).json({ error: "Booking not found" });
    const isWL = (req.user?.roles || [])
      .map((r: string) => String(r).toUpperCase().replace(/[\s_-]/g, ""))
      .includes("WORKSPACELEADER") || req.user?.customerMemberRole === "WORKSPACE_LEADER";
    const demoClause = { ...(req.user?.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } }), ...ownTestBookingsClause(rawId) };
    const owner = isWL
      ? { customerId: (req as any).workspace?.customerId || req.user?.customerId }
      : { userId: mongoose.Types.ObjectId.isValid(rawId) ? new mongoose.Types.ObjectId(rawId) : rawId };
    if (isWL && !owner.customerId) return res.status(404).json({ error: "Booking not found" });
    const scope = { ...owner, ...demoClause };
    const doc: any = await SBTBooking.findOne({ _id: req.params.id, ...scope }).lean();
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    const legs: any[] = doc.multiCityGroupId
      ? await SBTBooking.find({ multiCityGroupId: doc.multiCityGroupId, ...scope }).lean()
      : [doc];
    const html = await sbtTicketHTML(legs.length ? legs : [doc], { offer: await activeVoucherOffer("flight") });
    res.json({ ok: true, html });
  } catch (err: any) {
    sbtLogger.error("E-ticket failed", { userId: req.user?.id, bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: "Could not generate the e-ticket. Please try again." });
  }
});

// Email the e-ticket / voucher again (booking emails plan §7.5): RESEND to the
// recipients in the company's settings, no free-text TO. The booker, the
// company's Workspace Leader, or HOUSE desk staff (services/bookingEmails/sbtResend.ts).
router.get("/bookings/:id/ticket-email", requireSBT, sbtResendPreviewHandler("SBT_FLIGHT"));
router.post("/bookings/:id/ticket-email", requireSBT, sbtResendHandler("SBT_FLIGHT"));

const CANCEL_AT_DESK = { error: "Please contact the Plumtrips travel desk to cancel this booking.", code: "TRAVEL_DESK" };

// GET /api/sbt/flights/bookings/:id/cancel-preview — preview cancellation charges
router.get("/bookings/:id/cancel-preview", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.status === "CANCELLED") return res.status(400).json({ error: "Already cancelled" });
    // Bonton booking: cancelled through a Bonton amendment quote (services/bonton/bontonCancel.ts).
    if ((booking as any).provider === "BONTON") return res.json(await bontonCancelPreview(booking as any));
    // A passenger / leg already cancelled with the airline outside Plumbox:
    // the rest is not cancelled online (services/sbtFlightTboSync.ts).
    if ((booking as any).externalCancellation?.state === "PARTIAL") {
      return res.json({ canCancel: false, reason: PARTLY_CANCELLED_TEXT });
    }

    // Departure read in its airport's own time zone (services/sbtFlightCancel.ts).
    const hoursLeft = hoursBeforeDeparture(booking.departureTime, (booking as any).origin, new Date());
    const isPast = hoursLeft != null
      ? hoursLeft <= 0
      : booking.departureTime ? new Date(booking.departureTime) < new Date() : false;

    if (isPast) {
      return res.json({ canCancel: false, reason: "Flight has already departed" });
    }

    // TBO off for this workspace: TBO is not asked; the travel desk cancels it.
    if (canAskSupplier(booking as any) && !(await supplierOnFor("TBO", (booking as any).workspaceId))) {
      return res.json({ canCancel: false, reason: CANCEL_AT_DESK.error });
    }

    // TBO's live charge, else the stored fare-rule band, else no number
    // (services/sbtFlightCancel.ts). Never a fixed estimate.
    const totalFare = booking.totalFare || 0;
    const preview = await flightCancelPreview(booking as any);

    return res.json({
      canCancel: true,
      ...preview,
      totalFare,
      isPast,
      currency: booking.currency || "INR",
      ticketingStatus: booking.ticketingStatus,
      pnr: booking.pnr,
      airlineName: booking.airlineName,
    });
  } catch (err: any) {
    sbtLogger.error("Flight cancel-preview failed", { userId: req.user?.id, bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/bookings/:id/cancel — cancel a booking
router.post("/bookings/:id/cancel", requireSBT, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "flight-cancel")) return;
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const doc = await SBTBooking.findOne({ _id: req.params.id, userId });
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    if (doc.status === "CANCELLED") return res.status(400).json({ error: "Already cancelled" });
    // Bonton booking: never TBO — a Bonton amendment (quote → accept → refund once).
    if ((doc as any).provider === "BONTON") return await bontonCancelHandler(req, res, doc.toObject(), customerFlightBooking);

    // TBO off for this workspace: never sent to TBO; the travel desk cancels it.
    if (canAskSupplier(doc.toObject()) && !(await supplierOnFor("TBO", (doc as any).workspaceId))) {
      return res.status(409).json(CANCEL_AT_DESK);
    }

    const totalFare = doc.totalFare || 0;

    // Build TicketId array — prefer the typed numeric array, fall back to string field
    const ticketIdArray: number[] =
      (doc as any).ticketIds?.length > 0
        ? ((doc as any).ticketIds as number[]).filter((n: number) => n > 0)
        : String(doc.ticketId || "")
            .split(",")
            .map((t: string) => Number(t.trim()))
            .filter((n: number) => Number.isFinite(n) && n > 0);

    // Already cancelled at TBO (TBO portal, or the passenger with the airline)?
    // Then no change request and nothing credited: the booking is marked
    // cancelled outside Plumbox and its refund waits for TBO's confirmation
    // (services/sbtFlightTboSync.ts). A passenger / leg cancelled there stops
    // the online cancel of the rest — ops handle it.
    if (doc.pnr && doc.bookingId && doc.ticketingStatus === "TICKETED") {
      const guardResult = await tboCancelGuard(doc.toObject());
      if (guardResult.proceed === false) {
        const guard = guardResult as Extract<typeof guardResult, { proceed: false }>;
        const fresh = await SBTBooking.findById(doc._id).lean();
        if (guard.state === "FULL") {
          return res.json({ ok: true, alreadyCancelled: true, message: ALREADY_CANCELLED_TEXT, booking: customerFlightBooking(fresh ?? doc) });
        }
        return res.status(409).json({ error: guard.message, code: "PARTLY_CANCELLED_WITH_AIRLINE", booking: customerFlightBooking(fresh ?? doc) });
      }
    }

    // Call TBO SendChangeRequest if the booking has a real PNR and was ticketed
    if (doc.pnr && doc.bookingId && doc.ticketingStatus === "TICKETED") {
      // TicketId is only required for partial cancellations (RequestType !== 1).
      // Full cancellation (RequestType=1, the default here) does not need it.
      const cancelRequestType = req.body?.requestType ?? 1;
      if (cancelRequestType !== 1 && ticketIdArray.length === 0) {
        return res.status(400).json({
          error: "This booking cannot be cancelled online — ticket reference not found. Please contact Plumtrips support.",
        });
      }

      // GDS/NDC: TBO requires GetCancellationCharges before the request. Its
      // figure is a quote — kept for reference, never settled on.
      let quotedCharge: number | null = null;
      if (!doc.isLCC) {
        try {
          const chargesResult = await getCancellationCharges({
            BookingId: Number(doc.bookingId),
          });
          if (chargesResult.ok && Number.isFinite(Number(chargesResult.cancellationCharge))) {
            quotedCharge = Number(chargesResult.cancellationCharge);
          } else if (!chargesResult.ok) {
            sbtLogger.warn("[CancelFlight] GetCancellationCharges failed", {
              bookingId: doc._id, error: chargesResult.error,
            });
          }
        } catch (chargesErr: any) {
          sbtLogger.warn("[CancelFlight] GetCancellationCharges threw", {
            bookingId: doc._id, error: chargesErr?.message,
          });
        }
      }

      const t0 = Date.now();
      let cancelResult: any;
      try {
        cancelResult = await cancelFlight({
          BookingId: Number(doc.bookingId),
          TicketId: ticketIdArray,
          RequestType: 1,
          CancellationType: 3,
          Remarks: req.body?.remarks || "Cancelled by passenger",
        });
        logTBOCall({
          method: "SendChangeRequest",
          traceId: (doc as any).traceId || doc.bookingId,
          request: { BookingId: doc.bookingId, TicketId: ticketIdArray },
          response: cancelResult,
          durationMs: Date.now() - t0,
        });
      } catch (tboErr: any) {
        sbtLogger.error("[CancelFlight] SendChangeRequest threw", { bookingId: doc._id, error: tboErr?.message });
        return res.status(502).json({
          error: "Cancellation could not be processed. Please try again or contact Plumtrips support.",
        });
      }

      const cancelStatus = cancelResult?.Response?.ResponseStatus;
      const tboError = cancelResult?.Response?.Error?.ErrorMessage;

      if (cancelStatus !== 1) {
        sbtLogger.error("[CancelFlight] Supplier returned non-success", { bookingId: doc._id, cancelStatus, tboError });
        return res.status(409).json({
          error: tboError || "Cancellation could not be processed. Please try again or contact Plumtrips support.",
        });
      }

      const tickets = ticketSettlements(cancelResult?.Response?.TicketCRInfo);
      const firstCr = tickets.find((t) => Number(t.changeRequestId) > 0)?.changeRequestId;
      if (firstCr) (doc as any).changeRequestId = String(firstCr);

      sbtLogger.info("[CancelFlight] SendChangeRequest success", {
        bookingId: doc._id, pnr: doc.pnr, changeRequestIds: tickets.map((t) => t.changeRequestId),
      });

      // The refund is what TBO settles (services/sbtFlightCancel.ts): settled
      // now if TBO completed every ticket in this reply, else PENDING until
      // GetChangeRequestStatus says so (jobs/sbt-flight-cancel-sweep.ts).
      // Nothing is credited on an estimate.
      const state = settlementState(tickets);
      doc.status = "CANCELLED";
      doc.cancelledAt = new Date();
      (doc as any).cancellationCharge = undefined;
      (doc as any).refundedAmount = undefined;
      (doc as any).cancellation = {
        refundStatus: state === "SETTLED" ? "PENDING" : state,
        requestedAt: new Date(),
        quotedCharge,
        tickets,
        checkCount: 0,
        ...(state === "REJECTED" ? { note: "TBO rejected the cancellation request" } : {}),
        ...(state === "NEEDS_OPS" ? { note: "TBO sent no change request id to follow" } : {}),
      };
      await doc.save();
      if (state === "SETTLED") {
        await applySettlement(doc._id, tickets, String(req.user?._id ?? req.user?.id ?? ""));
      } else if (state !== "PENDING") {
        await flagCancellation(doc.toObject(), state, state === "REJECTED" ? "TBO rejected the cancellation request" : "TBO sent no change request id to follow");
      }
    } else {
      sbtLogger.info("[CancelFlight] Skipping supplier call — not ticketed or missing PNR", {
        bookingId: doc._id, ticketingStatus: doc.ticketingStatus, pnr: doc.pnr,
      });

      // No ticket was issued, so no airline charge: nothing is deducted (this
      // used to record the same fixed estimate as the preview).
      doc.status = "CANCELLED";
      doc.cancelledAt = new Date();
      (doc as any).cancellationCharge = 0;
      (doc as any).refundedAmount = totalFare;
      (doc as any).cancellation = {
        refundStatus: "SETTLED", requestedAt: new Date(), settledAt: new Date(),
        supplierCharge: 0, serviceTaxOnRAF: 0, plumtripsFee: 0, serviceFee: 0, airlineCharge: 0, farePaid: totalFare, refundDue: totalFare, tickets: [],
        note: "not ticketed — no supplier cancellation",
      };
      await doc.save();

      // Give the business-wallet spend back — only what the server reserved for this
      // booking on the ledger (an earlier month's counter was already reset), never
      // the booking's own totalFare/paymentMode. Once per booking.
      if ((doc as any).workspaceId) {
        try {
          const { credited, paymentRowId } = await creditCancelledBooking("FLIGHT", doc.toObject(), String(req.user?._id ?? req.user?.id ?? ""));
          await SBTBooking.updateOne({ _id: doc._id }, { $set: {
            "cancellation.credited": credited, "cancellation.payoutMode": paymentRowId ? "WALLET" : "MANUAL",
          } });
          sbtLogger.info("[OfficialBooking] Spend reversed on cancellation", {
            bookingId: doc._id, credited, paymentRowId, workspaceId: (doc as any).workspaceId,
          });
        } catch (err) {
          sbtLogger.error("[OfficialBooking] Failed to reverse spend on cancellation", { bookingId: doc._id, error: err });
        }
      }
    }

    const fresh = await SBTBooking.findById(doc._id).lean();
    res.json({ ok: true, booking: customerFlightBooking(fresh ?? doc) });
  } catch (err: any) {
    sbtLogger.error("Booking cancel failed", { userId: req.user?.id, bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ─── Cancellations made outside Plumbox: refund records (ops) ────────────────
// services/sbtFlightTboSync.ts. Plumtrips staff only (another company's
// bookings) — requirePlatformAdmin, same as the Ops screen's route guard.
// Screen: frontend pages/admin/AdminFlightRefunds.tsx.

const refundRow = (r: any, d: any) => ({
  _id: String(r._id), unitKey: r.unitKey, kind: r.kind, label: r.label, status: r.status, source: r.source,
  detectedVia: r.detectedVia, detectedAt: r.detectedAt, supplierCharge: r.supplierCharge ?? null,
  supplierRefunded: r.supplierRefunded ?? null, refundDue: r.refundDue ?? null, credited: r.credited ?? null,
  payoutMode: r.payoutMode ?? null, creditNoteNo: r.creditNoteNo ?? null, opsNote: r.opsNote ?? null,
  confirmedBy: r.confirmedBy ?? null, confirmedByName: r.confirmedByName ?? null, confirmedAt: r.confirmedAt ?? null,
  changeRequestIds: r.changeRequestIds ?? [],
  booking: d ? {
    _id: String(d._id), pnr: d.pnr ?? null, tboBookingId: d.bookingId ?? null, totalFare: d.totalFare ?? null,
    paidBy: d.paymentMode === "official" ? "WALLET" : "CARD", status: d.status,
    route: [d.origin?.code, d.destination?.code].filter(Boolean).join("-") || null, departureTime: d.departureTime ?? null,
  } : null,
});

// GET /api/sbt/flights/admin/flight-refunds?view=pending|done
router.get("/admin/flight-refunds", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const done = String(req.query.view || "pending") === "done";
    const rows = await SBTFlightRefund.find(done ? { status: { $ne: "AWAITING_SUPPLIER" } } : { status: "AWAITING_SUPPLIER" })
      .sort(done ? { confirmedAt: -1, updatedAt: -1 } : { detectedAt: 1 }).limit(200).lean();
    const ids = [...new Set(rows.map((r: any) => String(r.bookingDocId)))];
    // Whole bookings: the expected refund reads their stored fare rules.
    const docs = await SBTBooking.find({ _id: { $in: ids } }).lean();
    const byId = new Map(docs.map((d: any) => [String(d._id), d]));
    const out = [];
    for (const r of rows as any[]) {
      const d = byId.get(String(r.bookingDocId));
      // Pending rows: what TBO is expected to refund us (stored fare rule only),
      // pre-filled on the Ops screen as "expected — check against TBO credit note".
      const expected = r.status === "AWAITING_SUPPLIER" && d ? await flightExpectedRefund(r, d).catch(() => null) : null;
      out.push({ ...refundRow(r, d), expectedSupplierRefund: expected?.amount ?? null, expectedBasis: expected?.basis ?? null });
    }
    res.json({ ok: true, refunds: out });
  } catch (err: any) {
    sbtLogger.error("Flight refund list failed", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

const readAmount = (v: unknown) => (v == null || v === "" ? NaN : Number(v));

// POST /api/sbt/flights/admin/flight-refunds/:id/preview { supplierRefunded }
// What the customer would get — the same calculation the confirmation uses.
router.post("/admin/flight-refunds/:id/preview", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) return res.status(404).json({ error: "Refund record not found" });
    const amount = readAmount(req.body?.supplierRefunded);
    if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: "Enter the amount TBO refunded us (₹0 or more)" });
    const rec = await SBTFlightRefund.findById(req.params.id).lean();
    if (!rec) return res.status(404).json({ error: "Refund record not found" });
    const doc = await SBTBooking.findById((rec as any).bookingDocId).lean();
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    res.json({ ok: true, awaiting: (rec as any).status === "AWAITING_SUPPLIER", ...(await externalRefundCalc(rec, doc, amount)) });
  } catch (err: any) {
    sbtLogger.error("Flight refund preview failed", { refundId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/admin/flight-refunds/:id/confirm
// { supplierRefunded, supplierCharge?, creditNoteNo?, note? } — what TBO
// refunded us for this cancelled booking / passenger / leg. Refunds the
// customer once (business wallet credit, else an ops email with the amount to
// pay by hand). Records who confirmed and when.
router.post("/admin/flight-refunds/:id/confirm", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) return res.status(404).json({ error: "Refund record not found" });
    const b = req.body || {};
    const amount = readAmount(b.supplierRefunded);
    if (!Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ error: "supplierRefunded (what TBO refunded us, ₹0 or more) is required" });
    }
    const actorId = String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? "");
    const actorDoc = actorId && mongoose.Types.ObjectId.isValid(actorId) ? await User.findById(actorId).lean() : null;
    const actorName = personName(actorDoc ?? req.user) || String((actorDoc as any)?.email ?? req.user?.email ?? "") || "Plumtrips staff";
    const r = await confirmExternalRefund(req.params.id, {
      supplierRefunded: amount,
      ...(b.supplierCharge != null && b.supplierCharge !== "" ? { supplierCharge: Number(b.supplierCharge) } : {}),
      ...(b.creditNoteNo ? { creditNoteNo: String(b.creditNoteNo).slice(0, 100) } : {}),
      ...(b.note ? { opsNote: String(b.note) } : {}),
    }, "OPS", actorId, { name: actorName });
    if (!r.ok && !r.status) return res.status(409).json({ error: r.reason });
    const rec = await SBTFlightRefund.findById(req.params.id).lean();
    const doc = rec ? await SBTBooking.findById((rec as any).bookingDocId).lean() : null;
    res.json({ ...r, refund: rec ? refundRow(rec, doc) : null });
  } catch (err: any) {
    sbtLogger.error("Flight refund confirm failed", { refundId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ─── Re-Issuance (Reschedule) ────────────────────────────────────────────────

// A Bonton booking is never reissued at TBO, and neither is a TBO booking of a
// workspace that has TBO off: date changes go to the travel desk.
router.all(/^\/bookings\/([^/]+)\/(reissue|manual-reissue)/, async (req: any, res: any, next: any) => {
  try {
    const id = String(req.params?.[0] || "");
    const b: any = mongoose.Types.ObjectId.isValid(id) ? await SBTBooking.findById(id).select("provider workspaceId").lean() : null;
    if (b && (b.provider === "BONTON" || !(await supplierOnFor("TBO", b.workspaceId)))) {
      return res.status(409).json({ error: "Date changes for this booking are handled by the travel desk. Please contact Plumtrips support.", code: "TRAVEL_DESK" });
    }
    next();
  } catch (err) {
    next(err);
  }
});

// GET /api/sbt/flights/bookings/:id/reissue-charges — preview reissue charges from stored MiniFareRules
router.get("/bookings/:id/reissue-charges", requireAuth, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!booking.isLCC) return res.status(400).json({ error: "Reissue is only supported for LCC bookings" });

    const miniFareRules: any[] = bookingMiniFareRules(booking as any);

    const reissueRules = miniFareRules
      .flat()
      .filter((r: any) => r?.Type?.toLowerCase()?.includes("reissue") || r?.Type?.toLowerCase()?.includes("date change"));

    return res.json({
      pnr: booking.pnr,
      bookingId: booking.bookingId,
      totalFare: booking.totalFare,
      currency: booking.currency || "INR",
      reissueRules,
      hasRules: reissueRules.length > 0,
    });
  } catch (err: any) {
    sbtLogger.error("Reissue-charges failed", { bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/bookings/:id/reissue-search — initiate reissue search for new date
router.get("/bookings/:id/reissue-search", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "flight-reissue-search")) return;
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!booking.isLCC) return res.status(400).json({ error: "Reissue is only supported for LCC bookings" });
    if (!["CONFIRMED"].includes(booking.status)) {
      return res.status(400).json({ error: "Only confirmed bookings can be reissued" });
    }
    if (booking.ticketingStatus !== "TICKETED") {
      return res.status(400).json({ error: "Booking must be ticketed before reissue" });
    }

    const departDate = (req.query.departDate as string) || "";
    if (!departDate) return res.status(400).json({ error: "departDate query param is required (YYYY-MM-DD)" });

    // Derive pax counts from stored passengers
    const passengers = (booking as any).passengers ?? [];
    let adults = 0; let children = 0; let infants = 0;
    for (const p of passengers) {
      const pt = String(p.paxType || "").toUpperCase();
      if (pt === "ADT" || pt === "1") adults++;
      else if (pt === "CHD" || pt === "2") children++;
      else if (pt === "INF" || pt === "3") infants++;
      else adults++; // default to adult
    }
    if (adults === 0) adults = 1;

    const rawData: any = (booking as any).rawResponse || (booking as any).raw || {};
    const miniFareRules = rawData?.MiniFareRules || rawData?.Results?.MiniFareRules || [];
    const reissueAllowed = miniFareRules.some((ruleSet: any[]) =>
      Array.isArray(ruleSet) && ruleSet.some((rule: any) =>
        rule?.Type === "Reissue" || rule?.OnlineReissueAllowed === true
      )
    );
    const onlineReissueAllowed = rawData?.OnlineReissueAllowed || rawData?.Results?.OnlineReissueAllowed;
    if (!reissueAllowed && !onlineReissueAllowed) {
      console.log('[REISSUE] OnlineReissueAllowed not found in raw data');
    }

    if (!booking.pnr) {
      return res.status(400).json({ error: "PNR not available for this booking. Please contact Plumtrips support." });
    }
    const hasPendingReschedule = (booking as any).changeRequests?.some(
      (cr: any) => cr.requestType === "reissue" && cr.status === "submitted"
    );
    if (hasPendingReschedule) {
      const settings = await getCompanySettings();
      return res.status(200).json({
        reissueUnavailable: true,
        pendingReschedule: true,
        supportEmail: settings.supportEmail,
        message: "A reschedule request is already pending for this booking. Our team will contact you shortly.",
      });
    }

    const numericBookingId = Number(booking.bookingId);
    if (!Number.isFinite(numericBookingId) || numericBookingId <= 0) {
      return res.status(400).json({ error: "Booking reference not found. Please contact Plumtrips support." });
    }

    // A TEST booking (services/houseSbt.ts) has no supplier booking to reissue:
    // it searches the new date normally (read-only); its /reissue is simulated.
    const searchParams = {
      origin: booking.origin.code,
      destination: booking.destination.code,
      departDate,
      adults,
      children,
      infants,
      cabinClass: booking.cabin || 2,
    };
    const searchResult = (booking as any).testSimulated === true
      ? await searchFlights(searchParams)
      : await reissueSearch({ ...searchParams, Pnr: booking.pnr, BookingId: booking.bookingId });

    const tboResponse = (searchResult as any)?.Response ?? searchResult;
    const tboStatus = (tboResponse as any)?.ResponseStatus;
    const tboErrorCode = (tboResponse as any)?.Error?.ErrorCode ?? 0;
    const tboErrorMsg = (tboResponse as any)?.Error?.ErrorMessage ?? "";
    const hasResults = Array.isArray((tboResponse as any)?.Results) && (tboResponse as any).Results.length > 0;

    if (tboStatus !== 1 || tboErrorCode !== 0 || !hasResults) {
      sbtLogger.warn("Reissue search returned no results", {
        bookingId: booking._id,
        pnr: booking.pnr,
        tboStatus,
        tboErrorCode,
        tboErrorMsg,
      });
      const csettings = await getCompanySettings();
      return res.status(200).json({
        searchResult: null,
        originalBooking: {
          pnr: booking.pnr,
          route: `${booking.origin.code}→${booking.destination.code}`,
        },
        reissueUnavailable: true,
        supportEmail: csettings.supportEmail,
        message: "Online rescheduling is not available for this booking. Please contact Plumtrips support to reschedule.",
      });
    }

    // Selling prices only, with the margin this route's FareQuote charges.
    return res.json(await withSupplierTags(req, {
      searchResult: sellingFlightResults(searchResult, await flightRouteMargins(req.workspaceObjectId)),
      originalBooking: {
        _id: booking._id,
        pnr: booking.pnr,
        bookingId: booking.bookingId,
        origin: booking.origin,
        destination: booking.destination,
        departureTime: booking.departureTime,
        totalFare: booking.totalFare,
        currency: booking.currency,
        cabin: booking.cabin,
        passengers: booking.passengers,
      },
      reissueUnavailable: false,
    }));
  } catch (err: any) {
    sbtLogger.error("Reissue-search failed", { bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: "Unable to search for alternative flights. Please try again or contact Plumtrips support." });
  }
});

// POST /api/sbt/flights/bookings/:id/manual-reissue — submit manual reschedule request via ops team
router.post("/bookings/:id/manual-reissue", requireSBT, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "flight-manual-reissue")) return;
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const doc = await SBTBooking.findOne({ _id: req.params.id, userId });
    if (!doc) return res.status(404).json({ error: "Booking not found." });

    const { newDate, remarks } = req.body;

    if (!newDate || typeof newDate !== "string") {
      return res.status(400).json({ error: "Please provide a new departure date." });
    }
    const parsedDate = new Date(newDate);
    if (isNaN(parsedDate.getTime())) {
      return res.status(400).json({ error: "Invalid date format. Use YYYY-MM-DD." });
    }
    if (parsedDate <= new Date()) {
      return res.status(400).json({ error: "Please select a future date." });
    }

    const cleanRemarks = remarks ? String(remarks).trim().slice(0, 500) : "";

    const numericBookingId = Number(doc.bookingId);
    if (!Number.isFinite(numericBookingId) || numericBookingId <= 0) {
      return res.status(400).json({
        error: "Booking reference not found. Please contact Plumtrips support.",
      });
    }

    const tboRemarks = `Passenger requests reschedule to ${newDate}` +
      (cleanRemarks ? `. ${cleanRemarks}` : "");

    let cancelResult: any;
    try {
      cancelResult = await cancelFlight({
        BookingId: numericBookingId,
        TicketId: [],
        RequestType: 3,
        CancellationType: 3,
        Remarks: tboRemarks,
      });
    } catch (tboErr: any) {
      sbtLogger.error("Manual reissue TBO call threw", { bookingId: doc._id, error: tboErr?.message });
      return res.status(502).json({
        error: "Unable to submit reschedule request. Please try again or contact Plumtrips support.",
      });
    }

    const tboStatus = cancelResult?.Response?.ResponseStatus;
    if (tboStatus !== 1) {
      sbtLogger.error("Manual reissue TBO call failed", {
        bookingId: doc._id,
        error: cancelResult?.Response?.Error?.ErrorMessage,
      });
      return res.status(502).json({
        error: "Unable to submit reschedule request. Please try again or contact Plumtrips support.",
      });
    }

    const changeRequestId =
      cancelResult?.Response?.TicketCRInfo?.[0]?.ChangeRequestId ?? null;

    if (!doc.changeRequests) doc.changeRequests = [];
    doc.changeRequests.push({
      changeRequestId: changeRequestId ?? undefined,
      requestType: "reissue",
      requestedNewDate: newDate,
      remarks: cleanRemarks,
      status: "submitted",
      raisedAt: new Date(),
      raisedBy: req.user?._id,
    });
    await doc.save();

    try {
      const settings = await getCompanySettings();

      const pax0 = doc.passengers?.[0];
      const passengerName = pax0
        ? `${pax0.title ? pax0.title + " " : ""}${pax0.firstName || ""} ${pax0.lastName || ""}`.trim()
        : "Passenger";

      const originalDate = doc.departureTime || "N/A";

      await sendMail({
        template: "sbt.flight.reschedule-request",
        to: settings.opsEmail,
        cc: settings.accountManagerEmail ? [settings.accountManagerEmail] : [],
        from: settings.supportEmail,
        subject: `Manual Reschedule Request — PNR: ${doc.pnr} — ${doc.origin?.code} → ${doc.destination?.code}`,
        html: `
          <h2 style="color:#00477f">Manual Reschedule Request</h2>
          <table style="border-collapse:collapse;width:100%;max-width:560px">
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">PNR</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${doc.pnr || "N/A"}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">Route</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${doc.origin?.code} → ${doc.destination?.code}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">Original Date</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${originalDate}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">Requested New Date</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${newDate}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">Passenger</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${passengerName}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">Remarks</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${cleanRemarks || "None"}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">Change Request ID</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${changeRequestId ?? "Pending"}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">MongoDB Booking ID</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${doc._id}</td></tr>
            <tr><td style="padding:8px;border:1px solid #e2e8f0;font-weight:600">Supplier Booking ID</td>
                <td style="padding:8px;border:1px solid #e2e8f0">${doc.bookingId}</td></tr>
          </table>
          <p style="margin-top:16px;color:#64748b;font-size:13px">
            Please process this reschedule request with the supplier ops team.
          </p>
        `,
      });
    } catch (emailErr: any) {
      sbtLogger.error("Manual reissue notification email failed", {
        bookingId: doc._id,
        error: emailErr?.message,
      });
    }

    return res.status(200).json({
      ok: true,
      changeRequestId,
      message: "Reschedule request submitted successfully. Our team will contact you within 4 business hours.",
    });
  } catch (err: any) {
    sbtLogger.error("Manual reissue failed", { bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: "Something went wrong. Please try again or contact Plumtrips support." });
  }
});

/**
 * A self-service reissue with a fare difference becomes a Travel Desk request:
 * a "reissue-fare-difference" entry on the booking's changeRequests (the Booking
 * Register shows these) + an email to ops. TBO is NOT called. One open request
 * per booking — a repeat attempt neither duplicates it nor re-emails.
 */
async function raiseReissueTravelDeskRequest(
  req: any,
  doc: any,
  info: { resultIndex: string; diff: number; newFare: number; reissueCharges: number; newFlightInfo?: any },
) {
  const open = (doc.changeRequests || []).some(
    (c: any) => c?.requestType === "reissue-fare-difference" && c?.status === "submitted",
  );
  if (open) return;
  const nf = info.newFlightInfo && typeof info.newFlightInfo === "object" ? info.newFlightInfo : {};
  const newFlight = [nf.airline, nf.flightNo].filter(Boolean).map(String).join(" ").slice(0, 40);
  const newDeparture = typeof nf.departure === "string" ? nf.departure.slice(0, 40) : "";
  const remarks =
    `Self-service reschedule stopped: fare difference ₹${info.diff} ` +
    `(new fare ₹${Math.ceil(info.newFare)}, reissue charges ₹${info.reissueCharges}). ` +
    `${newFlight ? `Requested flight ${newFlight}. ` : ""}Travel Desk to contact the customer.`;
  await SBTBooking.updateOne(
    { _id: doc._id },
    { $push: { changeRequests: {
      requestType: "reissue-fare-difference",
      requestedNewDate: newDeparture,
      remarks,
      status: "submitted",
      raisedAt: new Date(),
      raisedBy: req.user?._id ?? req.user?.id,
    } } },
  );
  try {
    const settings = await getCompanySettings();
    await sendMail({
      template: "sbt.flight.reschedule-desk",
      to: settings.opsEmail,
      cc: settings.accountManagerEmail ? [settings.accountManagerEmail] : [],
      from: settings.supportEmail,
      subject: `Reschedule needs Travel Desk — fare difference ₹${info.diff} — PNR: ${doc.pnr}`,
      html: `
        <h2 style="color:#00477f">Reschedule request — fare difference</h2>
        <p>A customer tried to reschedule online; the new fare costs more, so it was stopped for the Travel Desk.</p>
        <table style="border-collapse:collapse;width:100%;max-width:560px">
          ${eRow("PNR", escapeHtml(doc.pnr || "N/A"))}
          ${eRow("Route", escapeHtml(`${doc.origin?.code || "?"} → ${doc.destination?.code || "?"}`))}
          ${eRow("Original departure", escapeHtml(String(doc.departureTime || "N/A")))}
          ${eRow("Requested flight", escapeHtml(newFlight || "—"))}
          ${eRow("Requested departure", escapeHtml(newDeparture || "—"))}
          ${eRow("Fare difference", escapeHtml(`₹${info.diff}`))}
          ${eRow("Requested by", escapeHtml(req.user?.email || "—"))}
          ${eRow("Booking", escapeHtml(String(doc._id)))}
        </table>
        <p style="margin-top:16px;color:#64748b;font-size:13px">Please contact the customer to collect the difference and reschedule.</p>
      `,
    });
  } catch (emailErr: any) {
    sbtLogger.error("Reissue Travel Desk email failed", { bookingId: doc._id, error: emailErr?.message });
  }
}

// POST /api/sbt/flights/bookings/:id/reissue-farequote — farequote for a reissue result
router.post("/bookings/:id/reissue-farequote", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!booking.isLCC) return res.status(400).json({ error: "Reissue is only supported for LCC bookings" });
    if (booking.ticketingStatus !== "TICKETED") {
      return res.status(400).json({ error: "Booking must be ticketed before reissue" });
    }

    const { ResultIndex, TraceId } = req.body;
    if (!ResultIndex || !TraceId) {
      return res.status(400).json({ error: "ResultIndex and TraceId are required" });
    }

    const fareQuoteResult = await getFareQuote({ TraceId, ResultIndex });
    const rfqMargins = await flightRouteMargins(req.workspaceObjectId);
    return res.json({ fareQuoteResult: sellingFlightResults(fareQuoteResult, rfqMargins), originalBooking: { pnr: booking.pnr, bookingId: booking.bookingId } });
  } catch (err: any) {
    sbtLogger.error("Reissue-farequote failed", { bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/bookings/:id/reissue-preview — original booking info + estimated reissue charges
router.get("/bookings/:id/reissue-preview", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // The fare-rule reissue band for the time left before departure (the same
    // reading as the Cancel preview, services/sbtFlightCancel.ts). The amount
    // actually charged is TBO's SupplierReissueCharges on the new flight's
    // FareQuote (reissueFareDifference); this is only the rule. Before this it
    // summed fields TBO never sends, so it was always 0.
    const est = estimateFromBands({
      bands: bookingBands(booking as any, "Reissue"), origin: (booking as any).origin,
      departureTime: booking.departureTime, passengers: (booking as any).passengers, now: new Date(),
    });
    const reissueCharges = est.kind === "AMOUNT" ? est.charge : null;

    return res.json({
      originalBooking: {
        pnr: booking.pnr,
        paidFare: booking.totalFare,
        paymentMode: (booking as any).paymentMode === "official" ? "WALLET" : "GATEWAY",
        segments: [{
          originCode: booking.origin.code,
          origin: booking.origin.city,
          destCode: booking.destination.code,
          destination: booking.destination.city,
          departureTime: booking.departureTime,
        }],
        passengers: booking.passengers,
      },
      reissueCharges,
      reissueAllowed: est.kind !== "NOT_ALLOWED",
      reissueChargesNote: est.kind === "AMOUNT"
        ? `Airline change fee as per fare rule ${GST_EXTRA_TEXT}, plus any fare difference.`
        : "Change fee as per airline fare rules; confirmed with the new fare.",
      ...("ruleText" in est && est.ruleText ? { ruleText: est.ruleText } : {}),
    });
  } catch (err: any) {
    sbtLogger.error("Reissue-preview failed", { bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/bookings/:id/reissue-order — create Razorpay order for price difference
router.post("/bookings/:id/reissue-order", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    // A TEST booking's reissue charges nothing (utils/testSimulator.ts): no order.
    if ((booking as any).testSimulated === true) {
      return res.status(409).json({ error: "Test booking: nothing is charged — confirm the reschedule without paying.", code: "TEST_BOOKING_NO_PAYMENT" });
    }

    // Paying a fare difference online is Plumtrips staff only (Admin Queue grant
    // / SUPERADMIN); self-service reissues with a difference are raised to ops
    // from /reissue.
    if (!(await isSBTStaff(req))) {
      return res.status(409).json({ error: FARE_DIFFERENCE_MESSAGE, code: "FARE_DIFFERENCE_TRAVEL_DESK" });
    }

    // The amount is the SERVER's fare difference for the new flight (the
    // caller's FareQuote of it) — the browser's priceDiff is ignored.
    const { ResultIndex: reissueRI } = req.body || {};
    const orderDiff = await reissueFareDifference(req, booking, reissueRI);
    if (isRefusal(orderDiff)) return res.status(orderDiff.status).json({ error: orderDiff.error, code: orderDiff.code });
    if (!(orderDiff.diff > 0)) {
      return res.status(400).json({ error: "No fare difference to pay for this flight", code: "NO_DIFFERENCE" });
    }
    const priceDiff = orderDiff.diff;

    if (!razorpayConfigured()) return res.status(503).json({ error: "Payment gateway not configured" });
    const order = await createRazorpayOrder(Math.round(Number(priceDiff) * 100), `reissue_${req.params.id}_${Date.now()}`);
    const keyId = razorpayKeyId();
    // Recorded so /payment/verify checks it against Razorpay and /reissue can
    // claim it — for THIS booking and THIS new flight only (reissueOfBookingId is
    // never claimable for a new booking).
    await SBTPayment.create({
      product: "FLIGHT", mode: "RAZORPAY", status: "CREATED", ...callerScope(req),
      amount: Number(order.amount) / 100, amountPaise: Number(order.amount), baseAmount: Number(order.amount) / 100,
      razorpayOrderId: order.id, reissueOfBookingId: String(booking._id), resultIndexes: [String(reissueRI)],
    });
    res.json({ ok: true, orderId: order.id, amount: order.amount, currency: order.currency, keyId });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Reissue order creation failed";
    res.status(500).json({ error: msg });
  }
});

// POST /api/sbt/flights/bookings/:id/reissue — execute reissue (TicketReissue)
router.post("/bookings/:id/reissue", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "flight-reissue")) return;
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const workspaceId = (req as any).workspace?._id ?? (req.user as any)?.workspaceId;
    const doc = await SBTBooking.findOne({ _id: req.params.id, userId });
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    if (!doc.isLCC) return res.status(400).json({ error: "Reissue is only supported for LCC bookings" });
    if (!["CONFIRMED"].includes(doc.status)) {
      return res.status(400).json({ error: "Only confirmed bookings can be reissued" });
    }
    if (doc.ticketingStatus !== "TICKETED") {
      return res.status(400).json({ error: "Booking must be ticketed before reissue" });
    }

    const { ResultIndex, TraceId, paymentMode, razorpayPaymentId, razorpayOrderId, razorpaySignature, priceDiff } = req.body;
    if (!ResultIndex || !TraceId) {
      return res.status(400).json({ error: "ResultIndex and TraceId are required" });
    }

    // Use full passenger data from original booking (stored at ticket time)
    const fullPassengers: any[] = (doc as any).passengers || [];
    const leadPax = fullPassengers.find((p: any) => p.isLead) || fullPassengers[0];
    const leadEmail = leadPax?.email || doc.contactEmail || "";
    // ContactNo: own number, else the lead's (services/tbo.flight.service.ts
    // paxContactNos). Already ticketed: a booking with no stored number is not refused.
    const contactNos = paxContactNos(fullPassengers, {
      phone: (p: any) => p?.contactNo || p?.phone,
      isLead: (p: any) => p?.isLead === true,
      isAdult: (p: any) => ["adult", "1"].includes(String(p?.paxType || "adult").toLowerCase()),
    }, { leadFallback: doc.contactPhone, leadOptional: true });

    const tboPassengers = fullPassengers.map((p: any, i: number) => {
      const pt = String(p.paxType || "adult").toLowerCase();
      const paxTypeNum = pt === "adult" || pt === "1" ? 1 : pt === "child" || pt === "2" ? 2 : pt === "infant" || pt === "3" ? 3 : 1;
      return {
        Title: p.title || "Mr",
        FirstName: p.firstName || "",
        LastName: p.lastName || "",
        PaxType: paxTypeNum,
        IsLeadPax: p.isLead || false,
        ContactNo: contactNos[i],
        Email: p.email || leadEmail,
        DateOfBirth: p.dob || p.dateOfBirth || "",
        PassportNo: p.passportNo || "",
        PassportExpiry: p.passportExpiry || "",
        PassportIssueDate: p.passportIssueDate || "",
        Nationality: p.nationality || "IN",
        AddressLine1: p.address || "India",
        AddressLine2: "",
        City: p.city || "Delhi",
        CountryCode: p.countryCode || "IN",
        CountryName: p.countryName || "India",
        CellCountryCode: p.cellCountryCode || "+91",
        Fare: {
          BaseFare: p.fare?.BaseFare || 0,
          Tax: p.fare?.Tax || 0,
          YQTax: p.fare?.YQTax || 0,
          AdditionalTxnFeeOfrd: p.fare?.AdditionalTxnFeeOfrd || 0,
          AdditionalTxnFeePub: p.fare?.AdditionalTxnFeePub || 0,
          OtherCharges: p.fare?.OtherCharges || 0,
          SupplierReissueCharges: 0,
        },
        SSR_Meal: [],
        SSR_Baggage: [],
        SSR_MealDynamic: [],
        SSR_SeatPref: [],
        SeatDynamic: [],
      };
    });

    if (tboPassengers.length === 0) {
      return res.status(400).json({ error: "No passenger data found for this booking" });
    }

    // The fare difference is the server's (caller's FareQuote of the new flight),
    // never the browser's priceDiff. Self-service reissues that cost more go to the
    // Travel Desk; zero / negative differences stay self-service.
    const fareDiff = await reissueFareDifference(req, doc, ResultIndex);
    if (isRefusal(fareDiff)) return res.status(fareDiff.status).json({ error: fareDiff.error, code: fareDiff.code });
    if (fareDiff.diff > 0 && !isTravelDeskCaller(req)) {
      await raiseReissueTravelDeskRequest(req, doc, {
        resultIndex: String(ResultIndex), diff: fareDiff.diff, newFare: fareDiff.newFare,
        reissueCharges: fareDiff.reissueCharges, newFlightInfo: req.body?.newFlightInfo,
      });
      return res.status(409).json({
        error: FARE_DIFFERENCE_MESSAGE, code: "FARE_DIFFERENCE_TRAVEL_DESK", requestRaised: true,
      });
    }
    void priceDiff;
    const numericPriceDiff = Math.max(0, fareDiff.diff);
    // The money row backing this reissue (refunded if TBO does not reissue).
    let reissuePaymentRow: any = null;

    // ── Payment handling for reissue ──────────────────────────────────
    if (numericPriceDiff > 0) {
      if (paymentMode !== "GATEWAY" && paymentMode !== "WALLET") {
        return res.status(402).json({ error: "The fare difference must be paid before rescheduling", code: "PAYMENT_REQUIRED" });
      }
      if (paymentMode === "GATEWAY") {
        if (!razorpayPaymentId || !razorpayOrderId || !razorpaySignature) {
          return res.status(400).json({ error: "Payment details required for gateway payment" });
        }
        const keySecret = process.env.RAZORPAY_KEY_SECRET;
        if (!keySecret) return res.status(503).json({ error: "Payment gateway not configured" });
        const { createHmac } = await import("crypto");
        const expectedSig = createHmac("sha256", keySecret)
          .update(`${razorpayOrderId}|${razorpayPaymentId}`)
          .digest("hex");
        if (expectedSig !== razorpaySignature) {
          return res.status(400).json({ error: "Payment verification failed — signature mismatch" });
        }
        // One verified payment pays for one reissue of THIS booking onto THIS
        // flight, and must cover the server's difference (verify marked it PAID).
        reissuePaymentRow = await SBTPayment.findOneAndUpdate(
          {
            razorpayOrderId: String(razorpayOrderId), razorpayPaymentId: String(razorpayPaymentId),
            reissueOfBookingId: String(doc._id), resultIndexes: String(ResultIndex),
            amount: { $gte: numericPriceDiff }, status: "PAID", ...callerScope(req),
          },
          { $set: { status: "CLAIMED", claimedAt: new Date() } },
          { new: true },
        ).lean();
        if (!reissuePaymentRow) {
          return res.status(402).json({ error: "Payment not verified, already used, or less than the fare difference", code: "PAYMENT_REQUIRED" });
        }
      } else {
        // Business wallet: the difference reserved in one conditional update, with a ledger DEBIT.
        const claimed = await claimOfficial(req, callerScope(req), {
          product: "FLIGHT", reissueOfBookingId: String(doc._id), resultIndexes: [String(ResultIndex)],
          amount: numericPriceDiff, baseAmount: numericPriceDiff,
        });
        if (isRefusal(claimed)) return res.status(400).json({ error: claimed.error, code: claimed.code });
        reissuePaymentRow = claimed.row;
      }
    }

    // Extract TicketData from the original booking's raw TBO response if available
    const raw = doc.raw as any;
    const itinerary = raw?.Response?.Response?.FlightItinerary ?? raw?.Response?.FlightItinerary;
    const ticketData = {
      TourCode: itinerary?.TourCode || "",
      Endorsement: itinerary?.Endorsement || "",
      CorporateCode: itinerary?.CorporateCode || "",
      AgentDealCode: itinerary?.AgentDealCode || "",
    };

    if (!doc.pnr) {
      return res.status(400).json({
        error: "This booking cannot be rescheduled online — PNR reference not found. Please contact Plumtrips support.",
      });
    }

    const t0 = Date.now();
    const reissueResult = await ticketReissue({
      TraceId,
      ResultIndex,
      Passengers: tboPassengers,
      PNR: doc.pnr,
      BookingId: Number(doc.bookingId) || 0,
      TicketData: ticketData,
    }) as any;
    logTBOCall({
      method: "TicketReissue",
      traceId: TraceId,
      request: { TraceId, ResultIndex, BookingId: doc.bookingId, PNR: doc.pnr },
      response: reissueResult,
      durationMs: Date.now() - t0,
    });

    const respStatus = reissueResult?.Response?.ResponseStatus ?? reissueResult?.Response?.Response?.ResponseStatus;
    if (respStatus !== 1) {
      const tboErr = reissueResult?.Response?.Error?.ErrorMessage
        ?? reissueResult?.Response?.Response?.Error?.ErrorMessage
        ?? "Reissue failed";
      sbtLogger.error("TicketReissue TBO error", { bookingId: doc._id, tboErr });
      if (reissuePaymentRow) {
        const refunded = await refundPaymentRow(reissuePaymentRow, Number(reissuePaymentRow.amountPaise), "REISSUE_FAILED");
        await SBTPayment.updateOne({ _id: reissuePaymentRow._id }, { $set: {
          status: refunded.ok ? "REFUNDED" : "NEEDS_OPS", failureCode: "SUPPLIER_FAILED", failureReason: String(tboErr).slice(0, 300),
        } });
      }
      return res.status(502).json({
        error: "Online rescheduling is not available for this booking. Please contact Plumtrips support to reschedule.",
      });
    }

    const inner = reissueResult?.Response?.Response ?? reissueResult?.Response;
    const newPnr = inner?.PNR ?? inner?.FlightItinerary?.PNR ?? doc.pnr;
    const newBookingId = String(inner?.BookingId ?? inner?.FlightItinerary?.BookingId ?? "");
    const newItinerary = inner?.FlightItinerary ?? {};

    // Mark original booking as reissued
    const originalPNR = doc.pnr;
    doc.status = "REISSUED" as any;
    (doc as any).isReissued = true;
    await doc.save();

    // Create new booking record for the reissued ticket
    const newBookingData: Record<string, unknown> = {
      userId: doc.userId,
      workspaceId: workspaceId ?? (doc as any).workspaceId,
      traceId: TraceId,
      pnr: newPnr,
      bookingId: newBookingId,
      ticketId: newBookingId,
      isReturn: false,
      status: "CONFIRMED",
      origin: doc.origin,
      destination: doc.destination,
      departureTime: newItinerary.Segments?.[0]?.[0]?.Origin?.DepTime ?? doc.departureTime,
      arrivalTime: newItinerary.Segments?.[0]?.[0]?.Destination?.ArrTime ?? doc.arrivalTime,
      airlineCode: doc.airlineCode,
      airlineName: doc.airlineName,
      flightNumber: doc.flightNumber,
      cabin: doc.cabin,
      passengers: doc.passengers,
      contactEmail: doc.contactEmail,
      contactPhone: doc.contactPhone,
      baseFare: Number(inner?.Fare?.BaseFare ?? doc.baseFare),
      taxes: Number(inner?.Fare?.Tax ?? doc.taxes),
      extras: 0,
      // Selling total: what was paid for the fare before, plus the difference
      // collected now (TBO's TotalFare is our net cost, never the customer's price).
      totalFare: Math.max(0, (Number(doc.totalFare) || 0) - (Number((doc as any).extras) || 0)) + numericPriceDiff,
      currency: doc.currency,
      isLCC: true,
      ticketingStatus: "TICKETED",
      paymentMode: (doc as any).paymentMode || "personal",
      reissuePaymentMode: paymentMode === "GATEWAY" || paymentMode === "WALLET" ? paymentMode : undefined,
      reissuedFromBookingId: doc._id,
      isReissued: false,
      originalPNR,
      // Reissued at TBO (a Bonton booking is never reissued here).
      provider: "TBO",
      raw: reissueResult,
      bookedAt: new Date(),
    };

    const newBooking = new SBTBooking(newBookingData);
    await newBooking.save();
    if (reissuePaymentRow) {
      await SBTPayment.updateOne({ _id: reissuePaymentRow._id }, { $set: {
        status: "TICKETED", tboBookingId: newBookingId, bookingDocIds: [String(newBooking._id)], completedAt: new Date(),
      } });
    }

    sbtLogger.info("Reissue complete", {
      originalBookingId: doc._id, originalPNR, newPnr, newBookingId,
    });

    return res.json({ ok: true, newBooking: customerFlightBooking(newBooking), originalBookingId: doc._id });
  } catch (err: any) {
    sbtLogger.error("Reissue failed", { bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ─── Razorpay Payment ───────────────────────────────────────────────────────

// POST /api/sbt/flights/payment/create-order — Razorpay order for the SERVER
// price of the quoted fare(s) + add-ons (body: quoteIds, Passengers,
// returnPassengers). Any client amount is ignored. See services/sbtPaymentGate.ts.
router.post("/payment/create-order", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, requireSBTStaffDirect, createOrderHandler("FLIGHT"));

// POST /api/sbt/flights/payment/verify — signature + the payment fetched from
// Razorpay must be captured, on this order, for exactly the server amount.
router.post("/payment/verify", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, requireSBTStaffDirect, verifyHandler("FLIGHT"));

// ─── Checkout (server-side fulfilment) ─────────────────────────────────────
// The browser starts a checkout (server prices it), pays, and the SERVER books
// with TBO and saves — the same path the Razorpay webhook takes when the browser
// never comes back. Multi-city: every leg is quoted, priced and ticketed here.
// See services/sbtFulfil.ts.
const flightCheckoutGuards = [requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards];
router.post("/checkout", ...flightCheckoutGuards, createCheckoutHandler("FLIGHT"));
router.post("/checkout/:id/pay", ...flightCheckoutGuards, payCheckoutHandler("FLIGHT"));
router.post("/checkout/:id/fulfil", ...flightCheckoutGuards, retryCheckoutHandler("FLIGHT"));
router.get("/checkout/:id", ...flightCheckoutGuards, getCheckoutHandler("FLIGHT"));

// GET /api/sbt/flights/landing-config — auth-only: recents/promos slot mode + active flight promos
// Feeds the "Recent trips" landing slot. Reads the same SBTConfig "offers" doc that the
// admin SBTOfferManager writes (flight array), filtered to enabled offers.
router.get("/landing-config", requireAuth, async (_req: any, res: any) => {
  try {
    const [modeDoc, offersDoc] = await Promise.all([
      SBTConfig.findOne({ key: "landing-recents-mode" }).lean(),
      SBTConfig.findOne({ key: "offers" }).lean(),
    ]);
    const cfg = (modeDoc?.value as any) ?? {};
    const offers = (offersDoc?.value as any) ?? {};
    const promos = (Array.isArray(offers.flight) ? offers.flight : []).filter((o: any) => o?.enabled);
    res.json({ ok: true, enabled: cfg.enabled ?? true, mode: cfg.mode ?? "hybrid", promos });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/offer — public-ish (auth only, no admin) offer config for tickets
router.get("/offer", async (_req: any, res: any) => {
  try {
    const doc = await SBTConfig.findOne({ key: "offer" }).lean();
    if (!doc) return res.json({ ok: true, enabled: false });
    res.json({ ok: true, ...((doc.value as any) ?? {}), enabled: (doc.value as any)?.enabled ?? false });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Server-side fulfilment runs these exact route handlers (after their guards),
// so the certified TBO flow has one implementation. See services/sbtFulfil.ts.
function routeHandler(path: string, method: "post" | "get") {
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods?.[method]);
  const stack = layer?.route?.stack;
  const handle = stack?.[stack.length - 1]?.handle;
  if (!handle) throw new Error(`route handler not found: ${method.toUpperCase()} ${path}`);
  return handle;
}
registerFulfilHandlers({
  flightTicketLcc: routeHandler("/ticket-lcc", "post"),
  flightBook: routeHandler("/book", "post"),
  flightTicket: routeHandler("/ticket", "post"),
  flightSave: routeHandler("/bookings/save", "post"),
});

export default router;
