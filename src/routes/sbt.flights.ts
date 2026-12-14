import express from "express";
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
import SBTBooking from "../models/SBTBooking.js";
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
import UnifiedFlightSearchSession from "../models/UnifiedFlightSearchSession.js";
import SBTQuote from "../models/SBTQuote.js";
import { searchFlights as searchBontonFlights } from "../bonton/component/flightSearch.js";
import {
  getNextPage as getBontonNextPage,
} from "../bonton/component/flightService.js";
import { isBontonSearchExpiredError } from "../bonton/component/utilsFlight.js";
import {
  DEFAULT_RANKING_CRITERIA,
  bontonHasMoreResults,
  bontonResultIdentity,
  classifyBontonFailure,
  dedupeBontonResults,
  expandBontonFareOptions,
  normalizeBontonFlight,
  normalizeBontonFareQuote,
  normalizeTboFlight,
  parseRankingCriteria,
  rankUnifiedFlights,
  resolveUnifiedCabinClass,
  type UnifiedFlight,
} from "../services/unifiedFlightSearch.js";
import {
  getUnifiedFlightProviderAdapter,
  UnsupportedUnifiedProviderError,
} from "../services/unifiedFlightProviders.js";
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
} from "../services/tbo.flight.service.js";
import { consolidateCertificationLogs } from "../services/tbo.log.consolidator.js";
import { getCompanySettings } from "../utils/companySettings.js";
import { maybeRouteToDemoSimulator } from "../utils/demoSimulator.js";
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
  customerFlightBooking,
} from "../services/sbtQuote.js";
import {
  registerFulfilHandlers,
  createCheckoutHandler,
  payCheckoutHandler,
  retryCheckoutHandler,
  getCheckoutHandler,
} from "../services/sbtFulfil.js";
import { stripSbtGstIfUnregistered } from "../utils/customerGst.js";
import { personName } from "../services/actorNames.js";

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

/* ── TBO pre-booking validation (seat/meal/PAN/passport) ─────────────── */
function validateTBOBookingRequirements(
  fareResults: any,
  passengers: any[],
): string | null {
  // Seat mandatory (e.g. SpiceMax, Super6E)
  if (fareResults?.isseatmandatory && !passengers.some((p: any) => p.SeatDynamic?.length || p.SeatPreference?.length)) {
    return "Seat selection is mandatory for this fare type (e.g. SpiceMax/Super6E)";
  }
  // Meal mandatory
  if (fareResults?.ismealmandatory && !passengers.some((p: any) => p.MealDynamic?.length)) {
    return "Meal selection is mandatory for this fare type";
  }
  // PAN / Passport per passenger
  for (const pax of passengers) {
    const name = `${pax.FirstName || ""} ${pax.LastName || ""}`.trim();
    const paxType = Number(pax.PaxType) || 1;
    if (fareResults?.IsPanRequiredAtBook) {
      if (paxType === 1 && !pax.PAN) {
        return `PAN required for passenger: ${name}`;
      }
      if ((paxType === 2 || paxType === 3) && !pax.guardianDetails?.PAN) {
        return `Guardian PAN required for Child/Infant: ${name}`;
      }
    }
    if (fareResults?.IsPassportRequiredAtBook) {
      if (!pax.PassportNo && !(paxType !== 1 && pax.guardianDetails?.PassportNo)) {
        return `Passport required for passenger: ${name}`;
      }
    }
  }
  return null;
}

/* ── TBO pre-ticket validation (PAN/passport at ticket time) ───────────── */
function validateTBOTicketRequirements(
  fareResults: any,
  passengers: any[],
): string | null {
  for (const pax of passengers) {
    const name = `${pax.FirstName || ""} ${pax.LastName || ""}`.trim();
    const paxType = Number(pax.PaxType) || 1;
    if (fareResults?.IsPanRequiredAtTicket) {
      if (paxType === 1 && !pax.PAN) {
        return `PAN required at ticketing for passenger: ${name}`;
      }
      if ((paxType === 2 || paxType === 3) && !pax.guardianDetails?.PAN) {
        return `Guardian PAN required at ticketing for Child/Infant: ${name}`;
      }
    }
    if (fareResults?.IsPassportRequiredAtTicket) {
      if (!pax.PassportNo && !(paxType !== 1 && pax.guardianDetails?.PassportNo)) {
        return `Passport required at ticketing for passenger: ${name}`;
      }
    }
  }
  return null;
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

// POST /api/sbt/flights/search-multi-city
// Fires N parallel one-way searches (one per leg) and returns per-leg results + traceIds
router.post("/search-multi-city", requireSBT, requireFlightAccess, async (req: any, res: any) => {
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

    const searchLeg = async (payload: typeof tboPayloads[number]) => {
      try {
        const result: any = await searchFlights(payload);
        const tboStatus = result?.Response?.ResponseStatus ?? result?.Response?.Status;
        if (tboStatus !== undefined && tboStatus !== 1) {
          const errMsg = result?.Response?.Error?.ErrorMessage || "Unknown TBO error";
          return { results: [] as any[], traceId: "", error: errMsg };
        }
        const rawResults = result?.Response?.Results ?? [];
        const flights: any[] = Array.isArray(rawResults)
          ? rawResults.flatMap((item: any) => (Array.isArray(item) ? item : [item]))
          : [];
        return {
          results: flights,
          traceId: result?.Response?.TraceId ?? "",
        };
      } catch (err: any) {
        return { results: [] as any[], traceId: "", error: err.message || "Search failed" };
      }
    };

    const legResults = await Promise.all(tboPayloads.map(searchLeg));

    // Single retry for any leg that failed or returned 0 results
    const failedIndexes = legResults
      .map((r, i) => (r.error || r.results.length === 0) ? i : -1)
      .filter((i) => i !== -1);

    if (failedIndexes.length > 0) {
      const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
      await delay(2000);

      const retries = await Promise.all(
        failedIndexes.map((i) => searchLeg(tboPayloads[i]))
      );

      for (let j = 0; j < failedIndexes.length; j++) {
        legResults[failedIndexes[j]] = retries[j];
      }
    }

    // Multi-city is Travel Desk only for self-service: remember these traces so
    // a booking on them is recognised without trusting the browser.
    await rememberMultiCityTraces(legResults.map((r) => r.traceId));

    // Selling prices only (services/sbtQuote.ts), with the margin each leg's
    // FareQuote will charge: this workspace's percent, domestic or international
    // by each result's own route (services/sbtMargin.ts).
    const mcMargins = await flightRouteMargins(req.workspaceObjectId);
    const mcLegs = legResults.map((r) => ({ ...r, results: sellingFlightResults(r.results, mcMargins) }));
    res.json({ legs: mcLegs });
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

// POST /api/sbt/flights/unified/search
// First-stage provider-neutral search; legacy /search remains TBO-only.
function customerUnifiedFlight(flight: UnifiedFlight | any) {
  const { provider, providerRef, legSource, _unified, ...safeFlight } = flight;
  const requiresUnifiedBooking = provider === "BONTON"
    || (provider == null && safeFlight.requiresUnifiedBooking === true);
  return {
    ...safeFlight,
    requiresUnifiedBooking,
    splitUnmarkedJourneys: provider === "BONTON"
      || (provider == null && safeFlight.splitUnmarkedJourneys === true),
  };
}

function customerUnifiedRanking(ranking: any) {
  const {
    provider,
    providerBalances: _providerBalances,
    providerCounts: _providerCounts,
    providers: _providers,
    ...safeRanking
  } = ranking || {};
  const criteria = Array.isArray(safeRanking.criteria) ? safeRanking.criteria.join(", ") : "price, duration, stops";
  return {
    ...safeRanking,
    basis: `leg, currency group, ${criteria}, stable itinerary, stable result id`,
  };
}

function customerUnifiedPage(page: any) {
  const { providers: _providers, ...safePage } = page || {};
  return {
    ...safePage,
    results: Array.isArray(safePage.results) ? safePage.results.map(customerUnifiedFlight) : [],
    ranking: customerUnifiedRanking(safePage.ranking),
  };
}

router.post("/unified/search", requireSBT, requireFlightAccess, async (req: any, res: any) => {
  const body = req.body ?? {};
  const rankingCriteria = parseRankingCriteria(body.rankingCriteria);
  if (!rankingCriteria) {
    return res.status(400).json({
      error: "rankingCriteria must contain unique values from price, duration, and stops.",
    });
  }
  const origin = String(body.origin ?? "").trim().toUpperCase();
  const destination = String(body.destination ?? "").trim().toUpperCase();
  const departDate = String(body.departDate ?? "").trim();
  const returnDate = String(body.returnDate ?? "").trim();
  const journeyType = body.JourneyType == null
    ? (returnDate ? 2 : 1)
    : Number(body.JourneyType);
  if ((Array.isArray(body.segments) && body.segments.length > 0)
    || ![1, 2].includes(journeyType)
    || (journeyType === 1 && returnDate)
    || (journeyType === 2 && !returnDate)) {
    return res.status(400).json({
      error: "Unified search currently supports one-way and standard return trips only.",
      supportedJourneyTypes: [1, 2],
    });
  }
  const cabinClass = resolveUnifiedCabinClass(body.cabinClass);
  const adults = Number(body.adults ?? 1);
  const children = Number(body.children ?? 0);
  const infants = Number(body.infants ?? 0);
  const validDate = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  };
  if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination) || origin === destination) {
    return res.status(400).json({ error: "Valid, different origin and destination IATA codes are required." });
  }
  if (!validDate(departDate) || (returnDate && !validDate(returnDate))) {
    return res.status(400).json({ error: "Departure and return dates must use YYYY-MM-DD format." });
  }
  if (returnDate && returnDate < departDate) {
    return res.status(400).json({ error: "Return date cannot be before departure date." });
  }
  if (![adults, children, infants].every(Number.isInteger)
    || adults < 1 || children < 0 || infants < 0
    || adults + children + infants > 9 || infants > adults) {
    return res.status(400).json({ error: "Passenger counts are invalid; provide 1 to 9 passengers and no more infants than adults." });
  }
  if (!cabinClass) {
    return res.status(400).json({
      error: "Unsupported cabin class. Use 1 (All Classes), 2 (Economy), 3 (Premium Economy), 4 (Business), or 6 (First).",
    });
  }

  const tboSearch = async () => {
    const raw: any = await searchFlights({
      origin,
      destination,
      departDate,
      ...(returnDate ? { returnDate } : {}),
      adults,
      children,
      infants,
      cabinClass: cabinClass.tbo,
      JourneyType: returnDate ? 2 : 1,
    });
    const response = raw?.Response ?? raw;
    const results = response?.Results;
    const splitReturnJourneys = journeyType === 2
      && Array.isArray(results)
      && results.length >= 2
      && Array.isArray(results[0])
      && Array.isArray(results[1]);
    const flights = Array.isArray(results)
      ? splitReturnJourneys
        ? results.flatMap((journey: any[], journeyIndex: number) =>
            journey.filter(Boolean).map((flight: any) => ({ ...flight, __unifiedJourneyIndex: journeyIndex })),
          )
        : results.flatMap((item: any) => Array.isArray(item) ? item : [item]).filter(Boolean)
      : results && typeof results === "object" ? [results] : [];
    const status = response?.ResponseStatus ?? response?.Status;
    if (status !== undefined && status !== 1 && flights.length === 0) {
      throw new Error("TBO search was unsuccessful");
    }
    return { traceId: String(response?.TraceId ?? ""), flights };
  };

  const bontonSearch = () => searchBontonFlights({
    origin,
    destination,
    departDate,
    ...(returnDate ? { returnDate } : {}),
    adults,
    children,
    infants,
    cabinClass: cabinClass.bonton,
    fareType: "Regular",
  });

  const [tboOutcome, bontonOutcome] = await Promise.all([
    tboSearch()
      .then((data) => ({ ok: true as const, data }))
      .catch(() => {
        sbtLogger.warn("Unified flight search provider failed", { provider: "TBO" });
        return { ok: false as const };
      }),
    bontonSearch()
      .then((data) => ({ ok: true as const, data }))
      .catch((error: any) => {
        sbtLogger.warn("Unified flight search provider failed", {
          provider: "BONTON",
          error: error?.message ?? error?.name ?? "Unknown error",
        });
        return { ok: false as const, errorCode: classifyBontonFailure(error) };
      }),
  ]);

  if (!tboOutcome.ok && !bontonOutcome.ok) {
    return res.status(502).json({
      error: "Flight search is temporarily unavailable.",
      code: "UNIFIED_ALL_PROVIDERS_FAILED",
    });
  }

  const searchId = randomUUID();
  const contexts: Array<{ resultId: string; provider: "TBO" | "BONTON"; context: Record<string, unknown> }> = [];
  const normalized: UnifiedFlight[] = [];
  let tboMoreAvailable = false;
  let bontonMoreAvailable = false;
  let bontonPagination: Record<string, any> | null = null;

  if (tboOutcome.ok) {
    let margins: Awaited<ReturnType<typeof flightRouteMargins>>;
    try {
      margins = await flightRouteMargins(req.workspaceObjectId);
    } catch (error: any) {
      sbtLogger.error("Unified flight search could not resolve workspace pricing", {
        error: error?.name ?? "Error",
      });
      return res.status(500).json({ error: "Unable to calculate workspace flight pricing." });
    }
    const soldResults: any = sellingFlightResults(tboOutcome.data.flights, margins);
    for (const flight of soldResults) {
      if (!flight?.ResultIndex) continue;
      const resultId = randomUUID();
      const journeyIndex = Number(flight.__unifiedJourneyIndex) || 0;
      normalized.push(normalizeTboFlight(flight, resultId, journeyIndex));
      const airSearchResult = Array.isArray(flight.Segments)
        ? flight.Segments.map((journey: any, tripIndicator: number) =>
            Array.isArray(journey)
              ? journey.map((segment: any, segmentIndicator: number) => ({
                  TripIndicator: tripIndicator,
                  SegmentIndicator: segmentIndicator,
                  Airline: {
                    AirlineCode: String(segment?.Airline?.AirlineCode ?? ""),
                    AirlineName: String(segment?.Airline?.AirlineName ?? ""),
                    FlightNumber: String(segment?.Airline?.FlightNumber ?? ""),
                    FareClass: String(segment?.Airline?.FareClass ?? ""),
                    OperatingCarrier: String(segment?.Airline?.OperatingCarrier ?? ""),
                  },
                }))
              : []
          ).flat()
        : [];
      contexts.push({
        resultId,
        provider: "TBO",
        context: {
          traceId: tboOutcome.data.traceId,
          resultIndex: String(flight.ResultIndex),
          journeyIndex,
          isLCC: flight.IsLCC === true,
          isNDC: flight.IsNDC === true,
          airSearchResult,
          source: flight.Source,
          isRefundable: flight.IsRefundable === true,
          airlineRemark: flight.AirlineRemark ?? "",
          adults,
          children,
          infants,
        },
      });
    }
  }

  if (bontonOutcome.ok) {
    const data = bontonOutcome.data;
    const flights = Array.isArray(data.flt) ? data.flt : [];
    const bontonReportedMore = bontonHasMoreResults(data, flights.length);
    bontonMoreAvailable = !!data.stid && bontonReportedMore;
    bontonPagination = {
      stid: data.stid,
      sId: data.sId,
      skip: flights.length,
      take: 20,
      isdom: data.isdom,
      isret: !!returnDate || data.trip === "RETURN",
      totalCount: Number(data.cnt) || 0,
      currentPage: 0,
      complete: !bontonMoreAvailable,
      lockId: null,
      pages: {},
    };
    const seenOffers = new Set<string>();
    for (const searchFlight of flights) {
      for (const expandedFlight of expandBontonFareOptions(searchFlight)) {
        const flight = expandedFlight;
        const offerKey = [
          bontonResultIdentity(flight),
          flight.farcls,
          flight.cabcls,
          flight.salpr,
        ].map((value: unknown) => String(value ?? "").trim()).join("|");
        if (seenOffers.has(offerKey)) continue;
        seenOffers.add(offerKey);
        const resultId = randomUUID();
        normalized.push(normalizeBontonFlight(flight, resultId));
        contexts.push({
          resultId,
          provider: "BONTON",
          context: {
            flight,
            sId: data.sId,
            stid: data.stid,
            providerFlightId: String(flight.id),
            isReturn: !!returnDate,
            tripType: data.trip,
          },
        });
      }
    }
  }

  const ranked = rankUnifiedFlights(normalized, rankingCriteria);
  const tboCount = tboOutcome.ok ? normalized.filter((flight) => flight.provider === "TBO").length : 0;
  const bontonCount = bontonOutcome.ok ? normalized.filter((flight) => flight.provider === "BONTON").length : 0;
  sbtLogger.info("Unified flight ranking", {
    searchId,
    criteria: rankingCriteria,
    basis: ranked.ranking.basis,
    currencies: ranked.ranking.currencies,
    provisional: ranked.ranking.provisional,
    providerCounts: { TBO: tboCount, BONTON: bontonCount },
    rankedResultCount: ranked.flights.length,
    topResults: ranked.flights.slice(0, 10).map((flight, index) => ({
      rank: index + 1,
      provider: flight.provider,
      amount: flight.payableAmount,
      currency: flight.currency,
      fareClass: flight.fareClass,
      flight: `${flight.airlineCode}${flight.flightNumber}`,
      departure: flight.departureTime,
      arrival: flight.arrivalTime,
    })),
  });
  const moreAvailable = tboMoreAvailable || bontonMoreAvailable;
  const userId = String(req.user?.id ?? req.user?._id ?? "");
  const workspaceId = String(req.workspaceObjectId ?? req.workspace?._id ?? "");
  if (!userId || !workspaceId) {
    sbtLogger.error("Unified flight search cannot persist provider references", {
      hasUserId: !!userId,
      hasWorkspaceId: !!workspaceId,
    });
    return res.status(500).json({ error: "Unable to start a flight search session." });
  }

  try {
    await UnifiedFlightSearchSession.create({
      searchId,
      userId,
      workspaceId,
      providerContexts: contexts,
      bontonPagination,
      rankingCriteria,
      expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    });
  } catch (error: any) {
    sbtLogger.error("Unified flight search session could not be stored", { error: error?.message });
    return res.status(500).json({ error: "Unable to preserve flight results for follow-up operations." });
  }

  return res.json({
    searchId,
    results: ranked.flights.map(customerUnifiedFlight),
    pagination: { moreAvailable, nextPage: moreAvailable ? 1 : null },
    ranking: customerUnifiedRanking({
      ...ranked.ranking,
      provisional: ranked.ranking.provisional || moreAvailable || !tboOutcome.ok || !bontonOutcome.ok,
    }),
  });
});

// POST /api/sbt/flights/unified/next
// The client supplies only the unified search id and sequential page number.
router.post("/unified/next", requireSBT, requireFlightAccess, async (req: any, res: any) => {
  let lockedSession: any = null;
  let lockId = "";
  const releaseLock = async () => {
    if (!lockedSession || !lockId) return;
    await UnifiedFlightSearchSession.updateOne(
      { _id: lockedSession._id, "bontonPagination.lockId": lockId },
      { $set: { "bontonPagination.lockId": null } },
    );
  };
  try {
  const searchId = typeof req.body?.searchId === "string" ? req.body.searchId.trim() : "";
  const page = Number(req.body?.page);
  if (!searchId || !Number.isSafeInteger(page) || page < 1 || page > 1000) {
    return res.status(400).json({ error: "searchId and a valid page number are required." });
  }

  const userId = String(req.user?.id ?? req.user?._id ?? "");
  const workspaceId = String(req.workspaceObjectId ?? req.workspace?._id ?? "");
  const sessionQuery = {
    searchId,
    userId,
    workspaceId,
    expiresAt: { $gt: new Date() },
  };
  const session: any = await UnifiedFlightSearchSession.findOne(sessionQuery).lean();
  if (!session) {
    return res.status(404).json({ error: "Flight search was not found or has expired." });
  }

  const rankingCriteria = parseRankingCriteria(session.rankingCriteria) ?? [...DEFAULT_RANKING_CRITERIA];
  const pagination = session.bontonPagination;
  if (!pagination?.stid) {
    return res.status(409).json({ error: "No further results are available for this search.", code: "NO_MORE_RESULTS" });
  }
  const cachedPage = pagination.pages?.[String(page)];
  if (cachedPage) return res.json(customerUnifiedPage(cachedPage));

  const currentPage = Number(pagination.currentPage) || 0;
  if (page !== currentPage + 1) {
    if (pagination.complete) {
      return res.status(409).json({ error: "No further results are available for this search.", code: "NO_MORE_RESULTS" });
    }
    return res.status(409).json({
      error: "Request the next sequential result page.",
      code: "PAGE_OUT_OF_SEQUENCE",
      nextPage: currentPage + 1,
    });
  }
  if (pagination.complete) {
    return res.json(customerUnifiedPage({
      searchId,
      page,
      results: [],
      pagination: { moreAvailable: false, nextPage: null },
      ranking: {
        basis: `currency group, ${rankingCriteria.join(", ")}, stable itinerary, stable result id`,
        criteria: rankingCriteria,
        scope: "current-response",
        comparable: false,
        currencies: [],
        globallyCheapestGuaranteed: false,
        payablePriceSemanticsVerified: true,
        provisional: true,
      },
    }));
  }

  lockId = randomUUID();
  const locked: any = await UnifiedFlightSearchSession.findOneAndUpdate(
    {
      ...sessionQuery,
      "bontonPagination.currentPage": currentPage,
      $or: [
        { "bontonPagination.lockId": null },
        { "bontonPagination.lockId": { $exists: false } },
      ],
    },
    { $set: { "bontonPagination.lockId": lockId } },
    { new: true },
  ).lean();

  if (!locked) {
    const refreshed: any = await UnifiedFlightSearchSession.findOne(sessionQuery).lean();
    const retryPage = refreshed?.bontonPagination?.pages?.[String(page)];
    if (retryPage) return res.json(customerUnifiedPage(retryPage));
    return res.status(409).json({
      error: "Another request is loading results for this search. Retry shortly.",
      code: "PAGE_IN_PROGRESS",
      nextPage: Number(refreshed?.bontonPagination?.currentPage ?? currentPage) + 1,
    });
  }
  lockedSession = locked;
  const skip = Number(locked.bontonPagination.skip) || 0;
  const take = Number(locked.bontonPagination.take) || 20;
  let providerPage: Awaited<ReturnType<typeof getBontonNextPage>>;
  try {
    providerPage = await getBontonNextPage({
      stid: String(locked.bontonPagination.stid),
      skip,
      take,
      isdom: locked.bontonPagination.isdom === true,
      isret: locked.bontonPagination.isret === true,
      filters: {},
    });
  } catch (error: any) {
    try {
      await releaseLock();
    } catch (unlockError: any) {
      sbtLogger.error("Unified Bonton pagination lock release failed", { error: unlockError?.name ?? "Error" });
    }
    sbtLogger.warn("Unified Bonton pagination failed", { error: error?.name ?? "Error" });
    return res.status(502).json({ error: "Unable to load additional flights right now." });
  }
  const providerFlights = Array.isArray(providerPage.flt) ? providerPage.flt : [];
  const seenIds = (locked.providerContexts ?? [])
    .filter((entry: any) => entry.provider === "BONTON")
    .map((entry: any) => entry.context?.flight
      ? bontonResultIdentity(entry.context.flight)
      : String(entry.context?.providerFlightId ?? ""))
    .filter(Boolean);
  const newFlights = dedupeBontonResults(providerFlights, seenIds)
    .flatMap((flight: any) => expandBontonFareOptions(flight));
  const nativeFlightByResultId = new Map<string, any>();
  const normalized = newFlights.map((flight: any) => {
    const result = normalizeBontonFlight(flight, randomUUID());
    nativeFlightByResultId.set(result.id, flight);
    return result;
  });
  const ranked = rankUnifiedFlights(normalized, rankingCriteria);
  const consumedCount = skip + providerFlights.length;
  const moreAvailable = bontonHasMoreResults(providerPage, consumedCount);
  if (providerFlights.length === 0 && moreAvailable) {
    try {
      await releaseLock();
    } catch (error: any) {
      sbtLogger.error("Unified Bonton pagination lock release failed", { error: error?.name ?? "Error" });
    }
    return res.status(502).json({ error: "Additional flight results are temporarily unavailable." });
  }
  const response = customerUnifiedPage({
    searchId,
    page,
    results: ranked.flights,
    pagination: { moreAvailable, nextPage: moreAvailable ? page + 1 : null },
    ranking: { ...ranked.ranking, provisional: ranked.ranking.provisional || moreAvailable },
  });
  const newContexts = ranked.flights.flatMap((result: UnifiedFlight) => {
    const flight = nativeFlightByResultId.get(result.id);
    if (!flight) return [];
    return [{
      resultId: result.id,
      provider: "BONTON" as const,
      context: {
        flight,
        sId: locked.bontonPagination.sId,
        stid: locked.bontonPagination.stid,
        providerFlightId: String(flight.id),
        isReturn: locked.bontonPagination.isret === true,
      },
    }];
  });

  const nextPagination = {
    ...locked.bontonPagination,
    stid: providerPage.stid || locked.bontonPagination.stid,
    sId: providerPage.sId || locked.bontonPagination.sId,
    totalCount: Number(providerPage.cnt) || locked.bontonPagination.totalCount,
    skip: consumedCount,
    currentPage: page,
    complete: !moreAvailable,
    lockId: null,
    pages: {
      ...(locked.bontonPagination.pages ?? {}),
      [String(page)]: response,
    },
  };
  const update = await UnifiedFlightSearchSession.updateOne(
    { _id: locked._id, "bontonPagination.lockId": lockId },
    {
      $set: {
        bontonPagination: nextPagination,
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      },
      ...(newContexts.length ? { $push: { providerContexts: { $each: newContexts } } } : {}),
    },
  );
  if (!update.modifiedCount) {
    return res.status(409).json({ error: "Search session changed; retry this result page.", code: "PAGE_STATE_CHANGED" });
  }
  return res.json(response);
  } catch (error: any) {
    try {
      await releaseLock();
    } catch (unlockError: any) {
      sbtLogger.error("Unified Bonton pagination lock release failed", { error: unlockError?.name ?? "Error" });
    }
    sbtLogger.error("Unified flight pagination request failed", { error: error?.name ?? "Error" });
    return res.status(500).json({ error: "Unable to process flight pagination request." });
  }
});

// POST /api/sbt/flights/unified/quote
// Provider references are resolved from the owned search session, never from client input.
router.post("/unified/quote", requireSBT, requireFlightAccess, async (req: any, res: any) => {
  const searchId = typeof req.body?.searchId === "string" ? req.body.searchId.trim() : "";
  const resultId = typeof req.body?.resultId === "string" ? req.body.resultId.trim() : "";
  const returnResultId = typeof req.body?.returnResultId === "string" ? req.body.returnResultId.trim() : "";
  if (!searchId || !resultId) {
    return res.status(400).json({ error: "searchId and resultId are required." });
  }

  const userId = String(req.user?.id ?? req.user?._id ?? "");
  const workspaceId = String(req.workspaceObjectId ?? req.workspace?._id ?? "");
  const sessionQuery = { searchId, userId, workspaceId, expiresAt: { $gt: new Date() } };
  try {
    const session: any = await UnifiedFlightSearchSession.findOne(sessionQuery).lean();
    if (!session) {
      return res.status(404).json({ error: "Flight search was not found or has expired." });
    }

    const providerContext = (session.providerContexts ?? []).find(
      (entry: any) => entry.resultId === resultId,
    );
    if (!providerContext) {
      return res.status(404).json({ error: "Selected flight was not found in this search." });
    }

    let returnProviderContext: any = null;
    if (returnResultId) {
      returnProviderContext = (session.providerContexts ?? []).find(
        (entry: any) => entry.resultId === returnResultId,
      );
      if (!returnProviderContext) {
        return res.status(404).json({ error: "Return flight was not found in this search." });
      }
      if (returnProviderContext.provider !== providerContext.provider) {
        return res.status(409).json({ error: "Search result and return flight providers disagree.", code: "PROVIDER_MISMATCH" });
      }
    }

    let flight: UnifiedFlight;
    let quoteContext: Record<string, unknown>;
    let priceChanged: boolean | null = null;
    let quoted: Awaited<ReturnType<ReturnType<typeof getUnifiedFlightProviderAdapter>["quote"]>>;
    try {
      quoted = await getUnifiedFlightProviderAdapter(providerContext.provider).quote({
        resultId,
        providerContext,
        returnProviderContext,
        session,
        workspaceId: req.workspaceObjectId,
      });
    } catch (error: any) {
      if (error instanceof UnsupportedUnifiedProviderError) {
        return res.status(409).json({ error: "This fare cannot be confirmed. Please search again." });
      }
      if (isBontonSearchExpiredError(error)) {
        return res.status(409).json({
          error: "This fare is no longer available. Please search again.",
          code: "FARE_EXPIRED",
        });
      }
      if (error?.code === "BONTON_RETURN_QUOTE_UNAVAILABLE") {
        return res.status(409).json({ error: "This fare is no longer available. Please search again.", code: "FARE_UNAVAILABLE" });
      }
      if (/context is incomplete|Bonton return fare quote requires|Domestic return: select both/.test(error?.message || "")) {
        return res.status(409).json({ error: "This fare could not be confirmed. Please search again." });
      }
      sbtLogger.warn("Unified flight provider fare quote failed", {
        provider: providerContext.provider,
        error: error?.name ?? "Error",
        errorCode: error?.bontonErrorCode ?? error?.response?.data?.errorCode,
        reason: String(
          error?.response?.data?.message
            || error?.response?.data?.Message
            || error?.message
            || "Unknown quote failure",
        ).slice(0, 200),
        resultId,
        hasReturnProviderContext: !!returnProviderContext,
      });
      return res.status(502).json({ error: "Unable to confirm this fare. Please try again." });
    }
    flight = quoted.flight;
    quoteContext = quoted.quoteContext;
    priceChanged = quoted.priceChanged;

    const quoteId = randomUUID();
    const margin = await resolveMargin(req.workspaceObjectId, "flight", isInternationalFlight({
      Segments: flight.segments.map((segment) => ({
        Origin: { Airport: { AirportCode: segment.origin } },
        Destination: { Airport: { AirportCode: segment.destination } },
      })),
    }));
    try {
      await SBTQuote.create({
        quoteId,
        provider: providerContext.provider,
        product: "FLIGHT",
        serverDisplayFare: flight.payableAmount!,
        serverNetFare: providerContext.provider === "TBO"
          ? Number((quoted.netFare as any)?.PublishedFare || flight.payableAmount)
          : flight.payableAmount!,
        sourceRef: quoted.sourceRef,
        workspaceId: String(req.workspaceObjectId),
        userId: userId,
        traceIds: quoted.traceIds,
        resultIndexes: quoted.resultIndexes,
        sellingFare: flight.payableAmount!,
        netFare: quoted.netFare,
        netFareBreakdown: quoted.netFareBreakdown,
        isMultiCity: quoted.isMultiCity,
        ...marginRecord(margin, flight.payableAmount! - Number((quoted.netFare as any)?.PublishedFare || flight.payableAmount)),
      });
    } catch (error: any) {
      sbtLogger.error("Unified provider fare quote could not be stored", {
        provider: providerContext.provider,
        error: error?.message,
      });
      return res.status(503).json({ error: "Could not preserve this fare quote. Please search again." });
    }
    const update = await UnifiedFlightSearchSession.updateOne(
      { ...sessionQuery, _id: session._id },
      {
        $push: {
          quoteContexts: {
            $each: [{
              quoteId,
              resultId,
              provider: providerContext.provider,
              context: quoteContext,
              createdAt: new Date(),
            }],
            $slice: -10,
          },
        },
        $set: { expiresAt: new Date(Date.now() + 30 * 60 * 1000) },
      },
    );
    if (!update.modifiedCount) {
      sbtLogger.error("Unified fare quote could not be preserved in its search session", {
        provider: providerContext.provider,
      });
      return res.status(503).json({ error: "Could not preserve this fare quote. Please search again." });
    }

    return res.json({
      searchId,
      resultId,
      quoteId,
      provider: providerContext.provider,
      requiresUnifiedBooking: providerContext.provider === "BONTON",
      ...(providerContext.provider === "TBO" ? {
        tboCheckoutContext: {
          traceId: String(quoteContext.traceId ?? ""),
          resultIndex: String(quoteContext.resultIndex ?? ""),
          isLCC: providerContext.context?.isLCC === true,
          isNDC: providerContext.context?.isNDC === true,
          isPassportFullDetailRequired: quoteContext.isPassportFullDetailRequired === true,
          isPassportRequiredAtBook: quoteContext.isPassportRequiredAtBook === true,
          isPassportRequiredAtTicket: quoteContext.isPassportRequiredAtTicket === true,
          isPanRequiredAtBook: quoteContext.isPanRequiredAtBook === true,
          isPanRequiredAtTicket: quoteContext.isPanRequiredAtTicket === true,
          isSeatMandatory: quoteContext.isSeatMandatory === true,
          isMealMandatory: quoteContext.isMealMandatory === true,
          corporateBookingAllowed: quoteContext.corporateBookingAllowed === true,
        },
      } : {}),
      flight,
      quote: { amount: flight.payableAmount, currency: flight.currency },
      priceChanged,
    });
  } catch (error: any) {
    sbtLogger.error("Unified fare quote request failed", { error: error?.name ?? "Error" });
    return res.status(500).json({ error: "Unable to process this fare quote." });
  }
});

// POST /api/sbt/flights/unified/book
// Resolves the selected search result and quoted fare first, then dispatches to
// the supplier adapter. Clients cannot override provider IDs or switch suppliers.
router.post(
  "/unified/book",
  requireSBT,
  requireFlightAccess,
  ...sbtBookerGuards,
  requireSBTStaffDirect,
  paymentGate("flight-book"),
  async (req: any, res: any) => {
    const searchId = typeof req.body?.searchId === "string" ? req.body.searchId.trim() : "";
    const resultId = typeof req.body?.resultId === "string" ? req.body.resultId.trim() : "";
    const quoteId = typeof req.body?.quoteId === "string" ? req.body.quoteId.trim() : "";
    if (!searchId || !resultId || !quoteId) {
      return res.status(400).json({ error: "searchId, resultId and quoteId are required." });
    }

    const userId = String(req.user?.id ?? req.user?._id ?? "");
    const workspaceId = String(req.workspaceObjectId ?? req.workspace?._id ?? "");
    try {
      const session: any = await UnifiedFlightSearchSession.findOne({
        searchId,
        userId,
        workspaceId,
        expiresAt: { $gt: new Date() },
      }).lean();
      if (!session) {
        return res.status(404).json({ error: "Flight search was not found or has expired." });
      }
      const providerContext = (session.providerContexts ?? []).find((entry: any) => entry.resultId === resultId);
      const quoteContext = (session.quoteContexts ?? []).find(
        (entry: any) => entry.quoteId === quoteId && entry.resultId === resultId,
      );
      if (!providerContext || !quoteContext) {
        return res.status(404).json({ error: "Selected quote was not found in this search." });
      }
      if (providerContext.provider !== quoteContext.provider) {
        return res.status(409).json({ error: "Search result and fare quote providers disagree.", code: "PROVIDER_MISMATCH" });
      }

      const adapter = getUnifiedFlightProviderAdapter(providerContext.provider);

      // Determine if this is an NDC flight (requires ticket+book)
      const isNDC = providerContext.context?.flight?.isNDC === true
        || quoteContext.context?.isNDC === true
        || req.body?.isNDC === true;

      // Resolve operation for TBO
      let operation: string;
      if (providerContext.provider === "BONTON") {
        operation = "book";
      } else if (providerContext.provider === "TBO") {
        if (isNDC) {
          operation = "ticket-and-book"; // NDC requires both ticket and book
        } else if (req.body?.operation === "ticket") {
          operation = "ticket";
        } else if (req.body?.operation === "ticket-lcc") {
          operation = "ticket-lcc";
        } else if (providerContext.context?.isLCC === true) {
          operation = "ticket-lcc";
        } else {
          operation = "book";
        }
      } else {
        operation = String(req.body?.operation || "book");
      }

      const providerBody = {
        ...req.body,
        dId: String(quoteContext.context?.detailId || ""),
        TraceId: String(quoteContext.context?.traceId || ""),
        ResultIndex: String(quoteContext.context?.resultIndex || ""),
        operation,
        isNDC, // Pass isNDC flag to adapter
      };
      const supplierResult = await adapter.book({
        providerContext,
        body: providerBody,
      });
      if (!supplierResult.ok) {
        return res.status(400).json({
          ok: false,
          error: "Unable to complete this booking. Please try again or contact the Travel Desk.",
          code: "PROVIDER_BOOKING_FAILED",
        });
      }

      return res.json({
        ok: true,
        provider: providerContext.provider,
        data: supplierResult,
      });
    } catch (error: any) {
      if (error instanceof UnsupportedUnifiedProviderError) {
        return res.status(409).json({
          error: "This booking option is unavailable. Please try again.",
          code: "UNSUPPORTED_PROVIDER",
        });
      }
      sbtLogger.error("Unified provider booking dispatch failed", {
        provider: req.body?.provider,
        error: error?.message,
      });
      return res.status(502).json({
        ok: false,
        error: "Unable to complete this booking. Please try again or contact the Travel Desk.",
        code: "PROVIDER_BOOKING_FAILED",
      });
    }
  },
);

// POST /api/sbt/flights/unified/ssr
// Resolves seat/meal/baggage from the selected search + quote. The provider
// adapter determines the native supplier call and response format.
router.post("/unified/ssr", requireSBT, requireFlightAccess, async (req: any, res: any) => {
  const searchId = typeof req.body?.searchId === "string" ? req.body.searchId.trim() : "";
  const resultId = typeof req.body?.resultId === "string" ? req.body.resultId.trim() : "";
  const quoteId = typeof req.body?.quoteId === "string" ? req.body.quoteId.trim() : "";
  const kind = req.body?.kind === "seat" || req.body?.kind === "meal-baggage"
    ? req.body.kind
    : "all";
  if (!searchId || !resultId || !quoteId) {
    return res.status(400).json({ error: "searchId, resultId and quoteId are required." });
  }

  const userId = String(req.user?.id ?? req.user?._id ?? "");
  const workspaceId = String(req.workspaceObjectId ?? req.workspace?._id ?? "");
  try {
    const session: any = await UnifiedFlightSearchSession.findOne({
      searchId,
      userId,
      workspaceId,
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!session) {
      return res.status(404).json({ error: "Flight search was not found or has expired." });
    }
    const providerContext = (session.providerContexts ?? []).find((entry: any) => entry.resultId === resultId);
    const quoteContext = (session.quoteContexts ?? []).find(
      (entry: any) => entry.quoteId === quoteId && entry.resultId === resultId,
    );
    if (!providerContext || !quoteContext) {
      return res.status(404).json({ error: "Selected quote was not found in this search." });
    }
    if (providerContext.provider !== quoteContext.provider) {
      return res.status(409).json({ error: "Search result and fare quote providers disagree.", code: "PROVIDER_MISMATCH" });
    }

    const adapter = getUnifiedFlightProviderAdapter(providerContext.provider);
    const ssr = await adapter.ssr({
      providerContext,
      quoteContext: quoteContext.context || {},
      kind,
      body: req.body,
    });
    if (providerContext.provider === "BONTON") {
      const detailId = String(quoteContext.context?.detailId || "");
      if (detailId) {
        await rememberSsr(req, providerContext.context?.sId, detailId, {
          SeatDynamic: ssr.data.seat,
          MealDynamic: ssr.data.meals,
          Baggage: ssr.data.baggage,
        });
      }
    }
    return res.json({
      ok: true,
      provider: providerContext.provider,
      kind: ssr.kind,
      data: ssr.data,
    });
  } catch (error: any) {
    if (error instanceof UnsupportedUnifiedProviderError) {
      return res.status(409).json({
        error: "This flight option is unavailable. Please search again.",
        code: "UNSUPPORTED_PROVIDER",
      });
    }
    sbtLogger.warn("Unified SSR request failed", {
      error: error?.message,
    });
    return res.status(502).json({
      ok: false,
      error: "Unable to fetch flight add-ons. Please try again.",
      code: "UNIFIED_SSR_FAILED",
    });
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
      const result: any = await searchMultiCity({ segments, adults: rest.adults, children: rest.children, infants: rest.infants });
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
      return res.json(sellingFlightResults(result, await flightRouteMargins(req.workspaceObjectId)));
    }
    const jt = Number(JourneyType) || 1;
    // JT=4 (AdvanceSearch): don't force Sources — let TBO return all results,
    // frontend filters to GDS (IsLCC=false) client-side
    const resolvedSources = Sources ?? null;
    const tboSearchPayload = { ...rest, JourneyType: jt as 1 | 2 | 4 | 5, Sources: resolvedSources };
    console.log('[TBO SEARCH PAYLOAD]', JSON.stringify({ SearchType: tboSearchPayload.SearchType, Pnr: tboSearchPayload.Pnr, Bookingid: tboSearchPayload.Bookingid, BookingId: tboSearchPayload.BookingId }, null, 2));
    const result: any = await searchFlights(tboSearchPayload);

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
        return res.json(sellingFlightResults(result, await flightRouteMargins(req.workspaceObjectId)));
      }
      const errMsg = result?.Response?.Error?.ErrorMessage || "Unknown error";
      const errCode = result?.Response?.Error?.ErrorCode ?? "unknown";
      const isReissueSearch = tboSearchPayload.SearchType != null;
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
    res.json(sellingFlightResults(result, await flightRouteMargins(req.workspaceObjectId)));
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
router.post("/farequote", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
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
          netFare: rawFare,
          netFareBreakdown: Array.isArray(fareResults?.FareBreakdown) ? fareResults.FareBreakdown : [],
          // Whether GST details may / must go to TBO (applyQuoteGst at Book / Ticket).
          ...(typeof fareResults?.GSTAllowed === "boolean" ? { gstAllowed: fareResults.GSTAllowed } : {}),
          ...(typeof fareResults?.IsGSTMandatory === "boolean" ? { isGstMandatory: fareResults.IsGSTMandatory } : {}),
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
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/price-rbd
router.post("/price-rbd", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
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
router.post("/farerule", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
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
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/book
router.post("/book", requireSBT, requireFlightAccess, ...sbtBookerGuards, requireSBTStaffDirect, paymentGate("flight-book"), async (req: any, res: any) => {
  try {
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
router.post("/ticket", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, requireSBTStaffDirect, paymentGate("flight-ticket"), async (req: any, res: any) => {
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
router.get("/booking/:id", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
    const result = await getBookingDetails({ bookingId: req.params.id });
    res.json(stripFlightBookingFares(result));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/flights/ssr
router.post("/ssr", requireSBT, async (req: any, res: any) => {
  try {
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
router.post("/ticket-lcc", requireAuth, requireSBT, requireFlightAccess, ...sbtBookerGuards, requireSBTStaffDirect, paymentGate("flight-ticket-lcc"), async (req: any, res: any) => {
  try {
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
        return res.json(stripFlightBookingFares(obResult));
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

    res.json(stripFlightBookingFares(result));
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
router.post("/release", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "flight-release")) return;
    const body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
    const result = await releasePNR(body);
    res.json(stripFlightBookingFares(result));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/booking/pnr/:pnr?firstName=X&lastName=Y
router.get("/booking/pnr/:pnr", requireAuth, async (req: any, res: any) => {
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

    // Task 7: Check if webhook already created/confirmed this booking
    if (b.razorpayOrderId) {
      const existing = await SBTBooking.findOne({ razorpayOrderId: b.razorpayOrderId, userId: bookingUserId, workspaceId: req.workspaceObjectId });
      if (existing && existing.status === "CONFIRMED") {
        // Webhook beat the frontend — update with any missing details
        existing.pnr = b.pnr || existing.pnr;
        existing.bookingId = b.bookingId || existing.bookingId;
        existing.bookingCode = b.bookingCode || existing.bookingCode;
        existing.provider = b.provider || existing.provider;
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

    const isBontonBooking = String(b.provider || "").toUpperCase() === "BONTON";
    if ((!b.pnr && !(isBontonBooking && b.bookingCode)) || !b.bookingId) {
      return res.status(400).json({ error: "Missing supplier booking reference — booking not saved" });
    }

    // Price-recon step 2: SHADOW the customer-charged total against the server's
    // stored FareQuote. The save body now carries resultIndex alongside traceId, so
    // we match the exact quote sourceRef `${traceId}:${resultIndex}` — the same key
    // the /book net check uses — instead of a traceId-only prefix that could grab a
    // sibling ResultIndex's quote. A positive displayDelta is EXPECTED — totalFare
    // includes SSR/seat/meal ancillaries that the base-only serverDisplayFare
    // excludes. Log-only; never blocks the save.
    const reconResultIndex = b.resultIndex ?? b.ResultIndex ?? "";
    if (!isBontonBooking) {
      await reconcileQuoteShadow({
        product: "FLIGHT",
        sourceRef: `${b.traceId ?? ""}:${reconResultIndex}`,
        chargedTotal: typeof b.totalFare === "number" ? b.totalFare : undefined,
      });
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
      } else if (reconResultIndex) {
        const snap = await SBTQuote.findOne({
          product: "FLIGHT",
          ...(isBontonBooking
            ? { provider: "BONTON", sourceRef: reconResultIndex }
            : { sourceRef: `${b.traceId}:${reconResultIndex}` }),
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
    const fulfilCtx = (req as any).sbtFulfil as
      | { legAmount?: number; multiCityGroupId?: string; legIndex?: number; legCount?: number }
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
    const legMargin = recorded && typeof fulfilCtx?.legIndex === "number"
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
      provider: isBontonBooking ? "BONTON" : "TBO",
      pnr: b.pnr || "",
      bookingId: b.bookingId,
      bookingCode: isBontonBooking ? String(b.bookingCode) : "",
      ticketId: b.ticketId ?? "",
      ticketIds: b.ticketId ? [Number(b.ticketId)].filter((n: number) => n > 0) : [],
      status: b.status ?? "CONFIRMED",
      isReturn: b.isReturn === true,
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
      fareBreakdown: b.fareBreakdown || undefined,
      ticketingStatus: b.ticketingStatus || "NOT_ATTEMPTED",
      bookedAt: new Date(),
      returnPnr: b.returnPnr || "",
      ...(Number(b.returnBookingId) > 0 ? { returnBookingId: Number(b.returnBookingId) } : {}),
      ...(fulfilCtx?.multiCityGroupId ? {
        multiCityGroupId: fulfilCtx.multiCityGroupId, legIndex: fulfilCtx.legIndex, legCount: fulfilCtx.legCount,
      } : {}),
      // Demo Platform — defensive tagging if the simulator-created doc was lost.
      isDemo: req.user?.isDemoUser === true,
      createdByDemoUser: req.user?.isDemoUser === true,
      raw: (() => {
        const r = saveRaw as any;
        if (!r || typeof r !== 'object') return r;
        const fi = r?.Response?.Response?.FlightItinerary
          ?? r?.Response?.FlightItinerary
          ?? {};
        return {
          ...r,
          MiniFareRules: fi.MiniFareRules ?? r?.MiniFareRules ?? [],
          OnlineReissueAllowed: fi.OnlineReissueAllowed ?? r?.OnlineReissueAllowed,
        };
      })(),
      cancelPolicies: (() => {
        const raw = saveRaw as any;
        return raw?.Response?.Response?.FlightItinerary?.FareRules
          ?? raw?.Response?.FlightItinerary?.FareRules
          ?? [];
      })(),
      isRefundable: (() => {
        const raw = saveRaw as any;
        const v = raw?.Response?.Response?.FlightItinerary?.IsRefundable
          ?? raw?.Response?.FlightItinerary?.IsRefundable;
        return v != null ? Boolean(v) : undefined;
      })(),
    });

    // Official (business wallet) spend is reserved by the payment gate before TBO
    // is called (services/sbtPaymentGate.ts reserveOfficial) — never counted here.

    // A paid booking for an L1's request: notify the requester (once per
    // checkout — multi-city saves one booking per leg). The request moves to
    // BOOKED when the whole checkout is ticketed (services/sbtFulfil.ts); a
    // booking saved outside a checkout (staff direct route, demo) moves it here.
    if (linkedRequest && (payFacts || req.user?.isDemoUser === true)) {
      if (!fulfilCtx) await markRequestBooked(linkedRequest._id, req.workspaceObjectId, { bookingId: doc._id }, doc.toObject());
      if (!fulfilCtx?.legIndex) {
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
    filter.isTest = { $ne: true }; // internal test bookings never appear in history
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
    const demoClause = { ...(req.user?.isDemoUser ? { isDemo: true } : { isDemo: { $ne: true } }), isTest: { $ne: true } };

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
    res.json({ ok: true, booking: customerFlightBooking(doc) });
  } catch (err: any) {
    sbtLogger.error("Booking detail failed", { userId: req.user?.id, bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// GET /api/sbt/flights/bookings/:id/cancel-preview — preview cancellation charges
router.get("/bookings/:id/cancel-preview", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.status === "CANCELLED") return res.status(400).json({ error: "Already cancelled" });

    const isPast = booking.departureTime
      ? new Date(booking.departureTime) < new Date()
      : false;

    if (isPast) {
      return res.json({ canCancel: false, reason: "Flight has already departed" });
    }

    // Read fare rules from the stored raw TBO response
    const raw = booking.raw as any;
    const fareRules: any[] =
      (booking as any).cancelPolicies?.length
        ? (booking as any).cancelPolicies
        : raw?.Response?.Response?.FlightItinerary?.FareRules
          ?? raw?.Response?.FlightItinerary?.FareRules
          ?? [];

    const totalFare = booking.totalFare || 0;
    let cancellationCharge = 0;
    let isRefundable = true;
    let policyText = "";

    const fareRuleText = fareRules
      .map((r: any) => r.FareRuleDetail || "")
      .join(" ")
      .toUpperCase();

    if (
      fareRuleText.includes("NON REFUNDABLE") ||
      fareRuleText.includes("NON-REFUNDABLE") ||
      fareRuleText.includes("NO REFUND") ||
      (booking as any).isRefundable === false
    ) {
      isRefundable = false;
      cancellationCharge = totalFare;
      policyText = "This fare is non-refundable";
    } else {
      const isLCC = booking.isLCC || false;
      cancellationCharge = isLCC
        ? Math.min(3000, totalFare)
        : Math.round(totalFare * 0.1);
      isRefundable = true;
      policyText = isLCC
        ? "LCC cancellation charges apply (approx)"
        : "Cancellation charges as per fare rules";
    }

    const refundAmount = Math.max(0, totalFare - cancellationCharge);

    return res.json({
      canCancel: true,
      isRefundable,
      cancellationCharge,
      refundAmount,
      totalFare,
      policyText,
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

    const totalFare = doc.totalFare || 0;

    // Build TicketId array — prefer the typed numeric array, fall back to string field
    const ticketIdArray: number[] =
      (doc as any).ticketIds?.length > 0
        ? ((doc as any).ticketIds as number[]).filter((n: number) => n > 0)
        : String(doc.ticketId || "")
            .split(",")
            .map((t: string) => Number(t.trim()))
            .filter((n: number) => Number.isFinite(n) && n > 0);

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

      // For GDS/NDC flights, fetch live cancellation charges from supplier first
      let tboRefundAmount: number | undefined;
      let tboCancellationCharge: number | undefined;
      if (!doc.isLCC) {
        try {
          const chargesResult = await getCancellationCharges({
            BookingId: Number(doc.bookingId),
          });
          if (chargesResult.ok) {
            tboRefundAmount = chargesResult.refundAmount;
            tboCancellationCharge = chargesResult.cancellationCharge;
          } else {
            sbtLogger.warn("[CancelFlight] GetCancellationCharges failed — using local estimate", {
              bookingId: doc._id, error: chargesResult.error,
            });
          }
        } catch (chargesErr: any) {
          sbtLogger.warn("[CancelFlight] GetCancellationCharges threw — using local estimate", {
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

      const crInfo = cancelResult?.Response?.TicketCRInfo?.[0];
      if (crInfo?.ChangeRequestId) {
        (doc as any).changeRequestId = String(crInfo.ChangeRequestId);
      }
      if (typeof crInfo?.CancellationCharge === "number") tboCancellationCharge = crInfo.CancellationCharge;
      if (typeof crInfo?.RefundedAmount === "number") tboRefundAmount = crInfo.RefundedAmount;

      sbtLogger.info("[CancelFlight] SendChangeRequest success", {
        bookingId: doc._id, pnr: doc.pnr, changeRequestId: crInfo?.ChangeRequestId,
      });

      // Resolve final charge/refund (supplier values take precedence over local estimate)
      const finalCharge = tboCancellationCharge ?? (() => {
        const raw = doc.raw as any;
        const fareRules: any[] =
          (doc as any).cancelPolicies?.length
            ? (doc as any).cancelPolicies
            : raw?.Response?.Response?.FlightItinerary?.FareRules
              ?? raw?.Response?.FlightItinerary?.FareRules
              ?? [];
        const fareRuleText = fareRules.map((r: any) => r.FareRuleDetail || "").join(" ").toUpperCase();
        const nonRefundable =
          fareRuleText.includes("NON REFUNDABLE") ||
          fareRuleText.includes("NON-REFUNDABLE") ||
          fareRuleText.includes("NO REFUND") ||
          (doc as any).isRefundable === false;
        return nonRefundable
          ? totalFare
          : doc.isLCC
            ? Math.min(3000, totalFare)
            : Math.round(totalFare * 0.1);
      })();
      const finalRefund = tboRefundAmount ?? Math.max(0, totalFare - finalCharge);

      doc.status = "CANCELLED";
      doc.cancelledAt = new Date();
      (doc as any).cancellationCharge = finalCharge;
      (doc as any).refundedAmount = finalRefund;
      await doc.save();
    } else {
      sbtLogger.info("[CancelFlight] Skipping supplier call — not ticketed or missing PNR", {
        bookingId: doc._id, ticketingStatus: doc.ticketingStatus, pnr: doc.pnr,
      });

      // Compute cancellation charge locally for non-ticketed bookings
      const raw = doc.raw as any;
      const fareRules: any[] =
        (doc as any).cancelPolicies?.length
          ? (doc as any).cancelPolicies
          : raw?.Response?.Response?.FlightItinerary?.FareRules
            ?? raw?.Response?.FlightItinerary?.FareRules
            ?? [];
      const fareRuleText = fareRules.map((r: any) => r.FareRuleDetail || "").join(" ").toUpperCase();
      const nonRefundable =
        fareRuleText.includes("NON REFUNDABLE") ||
        fareRuleText.includes("NON-REFUNDABLE") ||
        fareRuleText.includes("NO REFUND") ||
        (doc as any).isRefundable === false;
      const charge = nonRefundable
        ? totalFare
        : doc.isLCC
          ? Math.min(3000, totalFare)
          : Math.round(totalFare * 0.1);

      doc.status = "CANCELLED";
      doc.cancelledAt = new Date();
      (doc as any).cancellationCharge = charge;
      (doc as any).refundedAmount = Math.max(0, totalFare - charge);
      await doc.save();
    }

    // Give the business-wallet spend back — only what the server reserved for this
    // booking on the ledger (an earlier month's counter was already reset), never
    // the booking's own totalFare/paymentMode. Once per booking.
    if ((doc as any).workspaceId) {
      try {
        const { credited, paymentRowId } = await creditCancelledBooking("FLIGHT", doc.toObject(), String(req.user?._id ?? req.user?.id ?? ""));
        sbtLogger.info("[OfficialBooking] Spend reversed on cancellation", {
          bookingId: doc._id, credited, paymentRowId, workspaceId: (doc as any).workspaceId,
        });
      } catch (err) {
        sbtLogger.error("[OfficialBooking] Failed to reverse spend on cancellation", { bookingId: doc._id, error: err });
      }
    }

    res.json({ ok: true, booking: customerFlightBooking(doc) });
  } catch (err: any) {
    sbtLogger.error("Booking cancel failed", { userId: req.user?.id, bookingId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ─── Re-Issuance (Reschedule) ────────────────────────────────────────────────

// GET /api/sbt/flights/bookings/:id/reissue-charges — preview reissue charges from stored MiniFareRules
router.get("/bookings/:id/reissue-charges", requireAuth, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (!booking.isLCC) return res.status(400).json({ error: "Reissue is only supported for LCC bookings" });

    const raw = booking.raw as any;
    const miniFareRules: any[][] =
      raw?.Response?.Response?.FlightItinerary?.MiniFareRules
      ?? raw?.Response?.FlightItinerary?.MiniFareRules
      ?? [];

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

    const searchResult = await reissueSearch({
      origin: booking.origin.code,
      destination: booking.destination.code,
      departDate,
      adults,
      children,
      infants,
      cabinClass: booking.cabin || 2,
      Pnr: booking.pnr,
      BookingId: booking.bookingId,
    });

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
    return res.json({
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
    });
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

    const raw = booking.raw as any;
    const miniFareRules: any[][] =
      raw?.Response?.Response?.FlightItinerary?.MiniFareRules
      ?? raw?.Response?.FlightItinerary?.MiniFareRules
      ?? [];
    const reissueRules = miniFareRules
      .flat()
      .filter((r: any) => r?.Type?.toLowerCase()?.includes("reissue") || r?.Type?.toLowerCase()?.includes("date change"));

    const reissueCharges = reissueRules.reduce(
      (sum: number, r: any) => sum + Number(r?.StructuredFare?.Amount ?? r?.Amount ?? 0),
      0,
    );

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
    const leadContactNo = leadPax?.contactNo || leadPax?.phone || doc.contactPhone || "";
    const leadEmail = leadPax?.email || doc.contactEmail || "";

    const tboPassengers = fullPassengers.map((p: any) => {
      const pt = String(p.paxType || "adult").toLowerCase();
      const paxTypeNum = pt === "adult" || pt === "1" ? 1 : pt === "child" || pt === "2" ? 2 : pt === "infant" || pt === "3" ? 3 : 1;
      return {
        Title: p.title || "Mr",
        FirstName: p.firstName || "",
        LastName: p.lastName || "",
        PaxType: paxTypeNum,
        IsLeadPax: p.isLead || false,
        ContactNo: p.contactNo || p.phone || leadContactNo,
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
